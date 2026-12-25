import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('永久锁定界面契约：两个锁按钮与切换逻辑已彻底移除', () => {
    const html = read('src/index.html');
    assert.equal(html.includes('btnRotateLock'), false);
    assert.equal(html.includes('bbBtnRotateLock'), false);
    const main = read('src/main.js');
    const blackboard = read('src/modules/blackboard/blackboard.js');
    for (const src of [main, blackboard]) {
        assert.equal(src.includes('rotationScaleLocked'), false);
        assert.equal(src.includes('rotationScaleLock'), false);
    }
    assert.equal(main.includes('main_toggle_rotation_scale_lock('), false);
    assert.ok(main.includes("case 'lock':") && main.includes('不能切换'), '旧调试命令也应明确拒绝切换');
});

test('两个橡皮擦顺序已调换：主工具栏与小黑板均为圈选擦除在左、普通橡皮在右', () => {
    const html = read('src/index.html');
    assert.ok(html.indexOf('id="btnRegionErase"') < html.indexOf('id="btnEraser"'));
    assert.ok(html.indexOf('id="bbBtnRegionErase"') < html.indexOf('id="bbBtnEraser"'));
    // 普通橡皮的 data-mode 仍为 eraser，圈选仍为 region，不能只换文字/ID 不换行为。
    assert.ok(/id="btnRegionErase"[^>]*data-mode="region"/.test(html));
    assert.ok(/id="btnEraser"[^>]*data-mode="eraser"/.test(html));
});

test('图片/批注共用旋转轴且图片不再单独 CSS 旋转；界面无残留独立旋转', () => {
    const html = read('src/index.html');
    const start = html.indexOf('id="canvasWrapper"');
    const rot = html.indexOf('id="canvasRotator"');
    const img = html.indexOf('id="imageElement"');
    const video = html.indexOf('id="cameraVideo"');
    assert.ok(start > 0 && rot > start && img > rot && video > img, 'rotator 必须包住 image + camera video');
    const main = read('src/main.js');
    assert.ok(main.includes("rotator.style.transform = rotation ? `rotate(${rotation}deg)` : ''"));
    assert.ok(main.includes('main_update_scene_rotation();'));
    const css = read('src/styles.css');
    assert.ok(css.includes('.canvas-rotator') && css.includes('transform-origin: center center'));
});

test('自适应分辨率已默认：Rust 默认配置、settings 选项、OOBE 选项一致', () => {
    const rust = read('src-tauri/src/lib.rs');
    const defStart = rust.indexOf('fn config_fetch_default()');
    const defBlock = rust.slice(defStart, defStart + 1200);
    assert.ok(defBlock.includes('"cameraWidth": 1280') && defBlock.includes('"cameraHeight": 720'));
    assert.ok(defBlock.includes('"cameraResolutionMode": "adaptive"'));
    const settings = read('src/settings.js');
    assert.ok(settings.includes("cameraResolutionAdaptive"));
    assert.ok(settings.includes("cameraResolutionMode: 'adaptive'"));
    const oobe = read('src/oobe.js');
    assert.ok(oobe.includes("cameraResolutionMode: 'adaptive'"));
    assert.ok(oobe.includes("adaptive.className = 'select-option selected'"));
    for (const lang of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU']) {
        const data = JSON.parse(read(`src/locales/${lang}.json`));
        assert.ok(typeof data.settings.cameraResolutionAdaptive === 'string' && data.settings.cameraResolutionAdaptive.length > 0, lang);
    }
});

test('会话数据库格式升级与删除归档文案存在', () => {
    const store = read('src/modules/session/session-store.js');
    assert.ok(store.includes('formatVersion: 2'));
    assert.ok(store.includes("annotationSpace: 'stage-canonical-v1'"));
    assert.ok(store.includes('archiveEntry(entry, options = {})'));
    assert.ok(store.includes('deletedImages'));
    const main = read('src/main.js');
    assert.ok(main.includes('已删除归档'));
    assert.ok(main.includes('main_delete_image_archived'));
    assert.equal(main.includes('sessionStore.removeEntry(imgData).then'), false, '用户删除不再物理移除数据库目录');
});
