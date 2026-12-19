import { test } from 'node:test';
import assert from 'node:assert/strict';

// batch-draw.js 在模块求值时把类挂到 window；Node 下用 globalThis 充当最小 window。
globalThis.window = globalThis;
globalThis.DRAW_CONFIG = {};
await import('../src/modules/canvas/batch-draw.js');

test('每条手指通道拥有独立笔宽/笔锋/擦除状态，只共享 overlay 与 tileRenderer', () => {
    const primary = window.batchDrawManager;
    primary._overlayCanvas = { style: {} };
    primary._overlayCtx = { shared: true };
    primary._overlayDpr = 2;
    primary._tileRenderer = { shared: true };
    primary.frameRateMode = 'high';
    primary.eraserShape = 'square';
    primary.ellipseMode = false;

    const lanes = [primary.create_lane(), primary.create_lane()];
    for (const lane of lanes) {
        assert.notEqual(lane, primary);
        assert.equal(lane._overlayCanvas, primary._overlayCanvas);
        assert.equal(lane._overlayCtx, primary._overlayCtx);
        assert.equal(lane._overlayDpr, 2);
        assert.equal(lane._tileRenderer, primary._tileRenderer);
        assert.equal(lane.eraserShape, 'square');
    }
    assert.notEqual(lanes[0].pendingCommands, lanes[1].pendingCommands);
    assert.notEqual(lanes[0]._storedWidths, lanes[1]._storedWidths);
    assert.notEqual(lanes[0]._speedBuffer, lanes[1]._speedBuffer);
    assert.notEqual(lanes[0]._segmentTimes, lanes[1]._segmentTimes);
    assert.equal(lanes[0].ellipseMode, false);
});
