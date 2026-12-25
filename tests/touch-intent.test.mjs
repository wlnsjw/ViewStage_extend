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

/** 最小 InputSource 替身：只实现 PinchZoomSource 使用的接口。 */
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

test('永久固定策略：批注/橡皮每指各画各的，任何触点数都不让位二指手势', () => {
    for (const mode of ['comment', 'eraser']) {
        assert.equal(touch_pinch_allowed(mode), false);
        for (const count of [1, 2, 3, 5]) {
            assert.equal(touch_pointer_down_action(mode, count), 'draw');
        }
        // 即使有旧调用方错误地多传一个「解锁」参数，也不能解锁。
        assert.equal(touch_pinch_allowed(mode, false), false);
        assert.equal(touch_pointer_down_action(mode, false, 2), 'draw');
    }
    assert.equal(touch_pinch_allowed('region'), false);
    assert.equal(touch_pinch_allowed('region', false), false);
    assert.equal(touch_pointer_down_action('region', 1), 'region');
    assert.equal(touch_pointer_down_action('region', 2), 'ignore');
    assert.equal(touch_pointer_down_action('region', 5), 'ignore');
    assert.equal(touch_is_region_owner(11, 11), true);
    assert.equal(touch_is_region_owner(11, 12), false);
    assert.equal(touch_is_region_owner(null, 11), false);
});

test('移动模式永远允许二指手势，单指路由保持 none', () => {
    assert.equal(touch_pinch_allowed('move'), true);
    assert.equal(touch_pinch_allowed('move', false), true);
    assert.equal(touch_pointer_down_action('move', 1), 'none');
    assert.equal(touch_pointer_down_action('move', 2), 'none');
    assert.equal(touch_pointer_down_action('none', 1), 'none');
});

for (const [name, PinchClass] of [['V1', PinchZoomSource], ['V2', PinchZoomSourceV2]]) {
    test(`${name}: 永久锁定后非移动模式的 canStart 永远拒绝二指手势`, () => {
        const input = new FakeInput();
        let started = 0;
        let deltas = 0;
        const pinch = new PinchClass(input, { canStart: () => touch_pinch_allowed('comment') });
        pinch.onPinchStarted = () => { started++; };
        pinch.onPinchDelta = () => { deltas++; };

        input.down(1, 100, 100);
        input.down(2, 200, 100);
        assert.equal(started, 0, '批注模式第二指不得启动 pinch');
        assert.equal(pinch.isPinching, false);
        input.move(1, 90, 100); input.move(2, 210, 100);
        input.move(1, 80, 100); input.move(2, 220, 100);
        assert.equal(started, 0);
        assert.equal(deltas, 0);
        assert.equal(pinch.isPinching, false);
        input.up(2); input.up(1);
        pinch.destroy();
    });
}

for (const [name, PinchClass] of [['V1', PinchZoomSource], ['V2', PinchZoomSourceV2]]) {
    test(`${name}: 待定 pinch 期间策略收紧会取消 pending，不再启动`, () => {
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

for (const [name, PinchClass] of [['V1', PinchZoomSource], ['V2', PinchZoomSourceV2]]) {
    test(`${name}: 移动模式永久允许二指手势启动与取消`, () => {
        const input = new FakeInput();
        let started = 0;
        const pinch = new PinchClass(input, { canStart: () => touch_pinch_allowed('move') });
        pinch.onPinchStarted = () => { started++; };
        input.down(1, 100, 100);
        input.down(2, 200, 100);
        assert.equal(started, 1);
        assert.equal(pinch.isPinching, true);
        pinch.cancelPinch();
        assert.equal(pinch.isPinching, false);
        pinch.destroy();
    });
}
