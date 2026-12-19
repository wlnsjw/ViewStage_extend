import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    touch_pinch_allowed,
    touch_pointer_down_action,
    touch_is_region_owner,
} from '../src/modules/gesture/touch-intent.js';
import {
    PinchZoomSource,
    PinchZoomSourceV2,
} from '../src/modules/gesture/index.js';

/** 最小 InputSource 替身：只实现 PinchZoomSource 使用的公开/半公开接口。 */
class FakeInput {
    constructor() { this._handlers = {}; this._active = new Map(); }
    get activeCount() { return this._active.size; }
    get activeEvents() { return [...this._active.values()]; }
    on(name, fn) { (this._handlers[name] ||= []).push(fn); }
    off(name, fn) {
        const a = this._handlers[name];
        if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
    }
    _emit(name, ev) { for (const fn of this._handlers[name] || []) fn(ev); }
    down(id, x, y) {
        const ev = { id, position: { x, y } };
        this._active.set(id, ev);
        this._emit('inputDown', ev);
    }
    move(id, x, y) {
        const ev = this._active.get(id);
        ev.position.x = x; ev.position.y = y;
        this._emit('inputMove', ev);
    }
    up(id) {
        const ev = this._active.get(id);
        this._active.delete(id);
        this._emit('inputUp', ev);
    }
}

test('锁定：批注/橡皮多指各画各的，圈选只认首指', () => {
    for (const mode of ['comment', 'eraser']) {
        assert.equal(touch_pinch_allowed(mode, true), false);
        assert.equal(touch_pointer_down_action(mode, true, 1), 'draw');
        assert.equal(touch_pointer_down_action(mode, true, 2), 'draw');
        assert.equal(touch_pointer_down_action(mode, true, 3), 'draw');
    }
    assert.equal(touch_pinch_allowed('region', true), false);
    assert.equal(touch_pointer_down_action('region', true, 1), 'region');
    assert.equal(touch_pointer_down_action('region', true, 2), 'ignore');
    assert.equal(touch_pointer_down_action('region', true, 5), 'ignore');
    assert.equal(touch_is_region_owner(11, 11), true);
    assert.equal(touch_is_region_owner(11, 12), false);
    assert.equal(touch_is_region_owner(null, 11), false);
});

test('解锁：批注/橡皮/圈选多指时一律让位给二指手势', () => {
    for (const mode of ['comment', 'eraser', 'region']) {
        assert.equal(touch_pinch_allowed(mode, false), true);
        assert.equal(touch_pointer_down_action(mode, false, 2), 'gesture');
        assert.equal(touch_pointer_down_action(mode, false, 3), 'gesture');
    }
    assert.equal(touch_pointer_down_action('comment', false, 1), 'draw');
    assert.equal(touch_pointer_down_action('eraser', false, 1), 'draw');
    assert.equal(touch_pointer_down_action('region', false, 1), 'region');
});

test('移动模式与锁无关：始终允许二指旋转缩放', () => {
    assert.equal(touch_pinch_allowed('move', true), true);
    assert.equal(touch_pinch_allowed('move', false), true);
    assert.equal(touch_pointer_down_action('move', true, 2), 'none');
    assert.equal(touch_pointer_down_action('move', false, 2), 'none');
});

for (const [name, PinchClass] of [['V1', PinchZoomSource], ['V2', PinchZoomSourceV2]]) {
    test(`${name}: canStart=false 时锁定模式不启动、不发射手势；解锁后恢复`, () => {
        const input = new FakeInput();
        let allowed = false;
        let started = 0;
        const pinch = new PinchClass(input, { canStart: () => allowed });
        pinch.onPinchStarted = () => { started++; };

        input.down(1, 100, 100);
        input.down(2, 200, 100);
        assert.equal(started, 0, '锁定批注时第二指不应启动捏合');
        assert.equal(pinch.isPinching, false);
        input.move(1, 90, 100); input.move(2, 210, 100);
        input.move(1, 80, 100); input.move(2, 220, 100);
        assert.equal(started, 0);
        assert.equal(pinch.isPinching, false);
        input.up(2); input.up(1);

        allowed = true;
        input.down(3, 100, 100);
        input.down(4, 200, 100);
        assert.equal(started, 1);
        assert.equal(pinch.isPinching, true);
        pinch.destroy();
    });
}

for (const [name, PinchClass] of [['V1', PinchZoomSource], ['V2', PinchZoomSourceV2]]) {
    test(`${name}: 待定捏合期间关闭锁定会取消 pending`, () => {
        const input = new FakeInput();
        let allowed = true;
        let started = 0;
        const pinch = new PinchClass(input, { canStart: () => allowed });
        pinch.startDelayMs = 200;
        pinch.onPinchStarted = () => { started++; };
        input.down(1, 100, 100);
        pinch._firstFingerTime = performance.now() - 1000;
        input.down(2, 200, 100);
        assert.equal(pinch._isPending, true);
        allowed = false;
        input.move(1, 90, 100);
        input.move(2, 210, 100);
        assert.equal(pinch._isPending, false);
        assert.equal(started, 0);
        pinch.destroy();
    });
}

test('V2: move 模式锁开启仍能捏合（canStart 由模式决定）', () => {
    const input = new FakeInput();
    let started = 0;
    const pinch = new PinchZoomSourceV2(input, { canStart: () => touch_pinch_allowed('move', true) });
    pinch.onPinchStarted = () => { started++; };
    input.down(1, 100, 100);
    input.down(2, 200, 100);
    assert.equal(started, 1);
    assert.equal(pinch.isPinching, true);
    pinch.cancelPinch();
    assert.equal(pinch.isPinching, false);
    pinch.destroy();
});
