// 校验 ViewStage 撤销/重做历史栈行为（Node 环境，纯逻辑）
import {
  history_init_manager,
  history_execute_command,
  history_handle_undo,
  history_handle_redo,
  history_validate_undo,
  history_validate_redo,
  history_peek_undo,
  history_peek_redo,
  DrawCommand,
  ClearCommand,
} from './history.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

// --- 场景 1：DrawCommand 撤销后重做 ---
{
  history_init_manager({});
  const strokes = [];
  let redraws = 0;
  const stroke = { type: 'draw', points: [{ fromX: 0, fromY: 0, toX: 1, toY: 1 }] };
  const cmd = new DrawCommand({ stroke, strokeHistoryRef: strokes, redrawFn: () => { redraws++; } });
  await history_execute_command(cmd);
  check('执行后笔画入栈', strokes.length === 1);
  check('可撤销', history_validate_undo() === true);
  check('不可重做', history_validate_redo() === false);

  await history_handle_undo();
  check('撤销后笔画移除', strokes.length === 0);
  check('撤销后可重做', history_validate_redo() === true);
  check('撤销后不可再撤销', history_validate_undo() === false);

  await history_handle_redo();
  check('重做后笔画恢复', strokes.length === 1);
  check('重做后可撤销', history_validate_undo() === true);
  check('重做后不可再重做', history_validate_redo() === false);
  check('redraw 被调用', redraws >= 3, `redraws=${redraws}`);
}

// --- 场景 2：新命令清空 redo 栈 ---
{
  history_init_manager({});
  const strokes = [];
  const mk = () => new DrawCommand({
    stroke: { type: 'draw', points: [{ fromX: 0, fromY: 0, toX: 1, toY: 1 }] },
    strokeHistoryRef: strokes,
    redrawFn: () => {},
  });
  await history_execute_command(mk());
  await history_execute_command(mk());
  await history_handle_undo();
  check('undo 后 redo 栈 1 条', history_peek_redo() !== undefined);
  await history_execute_command(mk());
  check('新命令清空 redo 栈', history_validate_redo() === false);
}

// --- 场景 3：ClearCommand 撤销/重做 ---
{
  history_init_manager({});
  const strokes = [{ type: 'draw', points: [] }, { type: 'draw', points: [] }];
  const baseURL = { value: 'data:image/png;base64,AAA' };
  const baseObj = { value: null };
  let loaded = null;
  const cmd = new ClearCommand({
    savedStrokeHistory: [...strokes],
    savedBaseImageURL: baseURL.value,
    strokeHistoryRef: strokes,
    baseImageURLRef: baseURL,
    baseImageObjRef: baseObj,
    redrawFn: () => {},
    loadBaseImageFn: async (url) => { loaded = url; },
  });
  await history_execute_command(cmd);
  check('清空后无笔画', strokes.length === 0);
  check('清空后底图为空', baseURL.value === null);
  await history_handle_undo();
  check('撤销清空恢复笔画', strokes.length === 2);
  check('撤销清空恢复底图 URL', baseURL.value === 'data:image/png;base64,AAA');
  check('撤销清空触发底图加载', loaded === 'data:image/png;base64,AAA');
  await history_handle_redo();
  check('重做清空再次清空', strokes.length === 0);
  check('重做清空底图置空', baseURL.value === null);
}

// --- 场景 4：批量操作后连续重做 ---
{
  history_init_manager({});
  const strokes = [];
  const mk = (n) => new DrawCommand({
    stroke: { type: 'draw', id: n, points: [{ fromX: 0, fromY: 0, toX: 1, toY: 1 }] },
    strokeHistoryRef: strokes,
    redrawFn: () => {},
  });
  for (let i = 0; i < 5; i++) await history_execute_command(mk(i));
  check('5 笔已入栈', strokes.length === 5);
  for (let i = 0; i < 5; i++) await history_handle_undo();
  check('全部撤销', strokes.length === 0);
  check('redo 栈 5 条', history_peek_redo() !== undefined);
  for (let i = 0; i < 5; i++) await history_handle_redo();
  check('全部重做', strokes.length === 5);
  check('重做顺序保持', strokes.map(s => s.id).join(',') === '0,1,2,3,4', strokes.map(s => s.id).join(','));
}

// --- 场景 5：空栈保护 ---
{
  history_init_manager({});
  const r1 = await history_handle_undo();
  const r2 = await history_handle_redo();
  check('空栈 undo 返回 null', r1 === null);
  check('空栈 redo 返回 null', r2 === null);
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
