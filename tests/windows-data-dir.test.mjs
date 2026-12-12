// 回归测试：主窗口菜单「设置」打不开（settings.html 独立窗口创建失败）
//
// 根因：lib.rs 里所有窗口创建时都显式传了 data_directory（exe 同级可写目录），
// 只有 window_show_settings() 漏传 —— Tauri 会用默认 %LOCALAPPDATA% EBWebView，
// 本机策略拦截未签名程序写该目录，build() 返回 Err(os error 5)，
// 前端只 console.error，用户看到的就是「点了没反应」。
//
// 本测试把「每个窗口都必须显式指定 WebView2 数据目录」钉成断言，
// 防止以后新增窗口时又漏掉。
//
// 运行：node syntax-check/windows-data-dir.test.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = __dirname;

function resolve(candidates, label) {
  for (const rel of candidates) {
    const p = path.resolve(HERE, rel);
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`找不到 ${label}，尝试过: ${candidates.join(' | ')}`);
}

const LIB_RS = resolve(
  ['../ViewStage/src-tauri/src/lib.rs', '../src-tauri/src/lib.rs'],
  'lib.rs',
);
const MAIN_JS = resolve(['../ViewStage/src/main.js', '../src/main.js'], 'main.js');
const LOCALES_DIR = resolve(
  ['../ViewStage/src/locales', '../src/locales'],
  'locales 目录',
);

let pass = 0;
const failures = [];

function check(name, fn) {
  try {
    const detail = fn();
    pass += 1;
    if (detail) console.log(`  ✓ ${name}  (${detail})`);
    else console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    console.log(`  ✗ ${name}: ${err.message}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const lib = fs.readFileSync(LIB_RS, 'utf8');
const mainJs = fs.readFileSync(MAIN_JS, 'utf8');

// 中文源码断言：文件本身必须是合法 UTF-8 且无 BOM，否则 Windows 上可能被当 GBK
function assertCleanUtf8(file) {
  const raw = fs.readFileSync(file);
  assert(!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf), `${file} 不应有 BOM`);
  const text = raw.toString('utf8');
  assert(!text.includes('\uFFFD'), `${file} 含替换字符（不是合法 UTF-8）`);
  return text;
}

console.log('=== 设置窗口（WebView2 数据目录）回归测试 ===');

// ---- 1. lib.rs：每个 WebviewWindowBuilder 构建链都必须带 data_directory ----
check('lib.rs 三个窗口构建点都显式指定 data_directory', () => {
  const text = assertCleanUtf8(LIB_RS);
  const re = /WebviewWindowBuilder::(?:new|from_config)/g;
  const sites = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    sites.push({ index: m.index, line: text.slice(0, m.index).split('\n').length, kind: m[0] });
  }
  assert(sites.length >= 3, `窗口构建点数量异常: ${sites.length}`);
  for (const site of sites) {
    // 构建链在 build() 结束；取到下一个 build() 之后一点即可
    const tail = text.slice(site.index, site.index + 1600);
    const buildIdx = tail.indexOf('.build()');
    assert(buildIdx > 0, `line ${site.line}: 找不到 .build()`);
    const chain = tail.slice(0, buildIdx);
    assert(
      chain.includes('.data_directory('),
      `line ${site.line} (${site.kind}) 的构建链缺少 .data_directory() —— 默认 %LOCALAPPDATA% EBWebView 在受限机器上创建会失败`,
    );
  }
  return `${sites.length} 处`;
});

check('webview2_data_dir 帮助函数存在且被 setup / 设置窗口共用', () => {
  const text = assertCleanUtf8(LIB_RS);
  const defs = text.match(/fn webview2_data_dir\s*\(/g) || [];
  assert(defs.length === 1, `webview2_data_dir 定义应恰好 1 处，实际 ${defs.length}`);
  const uses = text.match(/webview2_data_dir\s*\(&?app\.?h?andle/g) || [];
  const callSites = text.match(/webview2_data_dir\(/g) || [];
  assert(callSites.length >= 3, `调用点应 >= 3（定义1 + setup1 + 设置窗口1），实际 ${callSites.length}`);
  return `${callSites.length - 1} 个调用点`;
});

check('window_show_settings 显式传 data_directory 且失败写日志', () => {
  const text = assertCleanUtf8(LIB_RS);
  const start = text.indexOf('async fn window_show_settings');
  assert(start > 0, '找不到 window_show_settings');
  const body = text.slice(start, start + 2200);
  assert(body.includes('.data_directory(wv2_dir)'), 'window_show_settings 没传 data_directory');
  assert(body.includes('log::error!'), '窗口创建失败没有写日志（排障时看不到原因）');
  assert(body.includes('.build()'), '找不到 .build()');
  return 'ok';
});

check('window_show_settings 对已存在窗口先 show() 再 set_focus()', () => {
  const start = lib.indexOf('async fn window_show_settings');
  const body = lib.slice(start, start + 2200);
  const showIdx = body.indexOf('.show()');
  const focusIdx = body.indexOf('.set_focus()');
  assert(showIdx > 0, '已存在窗口分支没有 window.show()：窗口被 hide() 过后再点设置仍然看不见');
  assert(showIdx < focusIdx, '应先 show() 再 set_focus()');
  // 新建分支也要 show
  assert((body.match(/\.show\(\)/g) || []).length >= 2, '新建窗口后没有 show()');
  return '2 处 show()';
});

// ---- 2. 前端：打开失败必须可见（不再只有 console.error） ----
check('main.js 打开设置窗口失败时有可见提示', () => {
  const js = assertCleanUtf8(MAIN_JS);
  const start = js.indexOf('function main_show_settings_window');
  assert(start > 0, '找不到 main_show_settings_window');
  const body = js.slice(start, start + 900);
  assert(body.includes("invoke('window_show_settings')"), '没有调用 window_show_settings');
  assert(body.includes('main_show_toast'), '失败时没有 toast，用户只会看到「点了没反应」');
  assert(body.includes('settings.openFailed'), '没有使用 settings.openFailed 文案');
  assert(/console\.error/.test(body), '仍应保留 console.error 便于排障');
  return 'ok';
});

check('main_show_settings_window 只被菜单「设置」调用，不会误触发', () => {
  const js = assertCleanUtf8(MAIN_JS);
  const calls = js.match(/main_show_settings_window\s*\(\)/g) || [];
  // 1 处定义 + 1 处 menuSettings 调用
  assert(calls.length === 2, `调用/定义总数应为 2，实际 ${calls.length}`);
  const menuIdx = js.indexOf("document.getElementById('menuSettings').addEventListener");
  assert(menuIdx > 0, '菜单项 #menuSettings 未绑定点击');
  const menuBody = js.slice(menuIdx, menuIdx + 240);
  assert(menuBody.includes('main_show_settings_window'), '#menuSettings 点击没有打开设置窗口');
  return 'ok';
});

// ---- 3. locale：9 种语言都要有 settings.openFailed ----
check('9 种语言都有 settings.openFailed 文案', () => {
  const want = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'de-DE', 'fr-FR', 'es-ES', 'ru-RU'];
  const found = [];
  for (const lang of want) {
    const file = path.join(LOCALES_DIR, `${lang}.json`);
    assert(fs.existsSync(file), `缺少 ${lang}.json`);
    const raw = fs.readFileSync(file);
    assert(!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf), `${lang}.json 有 BOM`);
    const data = JSON.parse(raw.toString('utf8'));
    const value = data?.settings?.openFailed;
    assert(typeof value === 'string' && value.trim().length >= 4, `${lang}.json 的 settings.openFailed 缺失或过短`);
    assert(!value.includes('\uFFFD'), `${lang}.json 的 settings.openFailed 编码坏了`);
    found.push(lang);
  }
  return `${found.length} 种语言`;
});

check('locale JSON 全部可解析且没有重复插入 key', () => {
  const files = fs.readdirSync(LOCALES_DIR).filter((f) => f.endsWith('.json'));
  assert(files.length >= 9, `locale 文件数量异常: ${files.length}`);
  for (const f of files) {
    const text = fs.readFileSync(path.join(LOCALES_DIR, f), 'utf8');
    JSON.parse(text); // 解析失败会抛
    const dup = text.match(/"openFailed"\s*:/g) || [];
    assert(dup.length <= 1, `${f} 里 openFailed 出现了 ${dup.length} 次`);
  }
  return `${files.length} 个文件`;
});

console.log('');
if (failures.length) {
  console.log(`失败 ${failures.length} 项，通过 ${pass} 项`);
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
console.log(`全部通过：${pass} 项断言`);
