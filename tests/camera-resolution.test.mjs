import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeCameraResolutionMode,
    availableCameraResolutions,
    chooseAdaptiveCameraResolution,
    CAMERA_COMMON_RESOLUTIONS
} from '../src/modules/camera/camera-resolution.js';

test('分辨率模式默认永远是 adaptive，只有明确 fixed 才是固定档位', () => {
    for (const v of [undefined, null, '', 'auto', 'adaptive', false, 0]) assert.equal(normalizeCameraResolutionMode(v), 'adaptive');
    assert.equal(normalizeCameraResolutionMode('fixed'), 'fixed');
});

test('可用分辨率按摄像头能力过滤、去重并保持从高到低；max 档不重复', () => {
    const list = availableCameraResolutions({ width: { max: 1920 }, height: { max: 1080 } });
    assert.equal(list[0].w, 1920); assert.equal(list[0].h, 1080);
    assert.ok(list.every(r => r.w <= 1920 && r.h <= 1080));
    assert.equal(new Set(list.map(r => `${r.w}x${r.h}`)).size, list.length);
    const down = availableCameraResolutions({ width: { max: 640 }, height: { max: 480 } });
    assert.equal(down.length, 1);
    assert.deepEqual([down[0].w, down[0].h], [640, 480]);
});

test('自适应优先选择覆盖当前窗口物理像素的最高常用档位，4K 摄像头不会在 1080p 窗口强行开 4K', () => {
    const p = chooseAdaptiveCameraResolution({ maxWidth: 3840, maxHeight: 2160, viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 1 });
    assert.deepEqual([p.w, p.h], [1920, 1080]);
    const p4 = chooseAdaptiveCameraResolution({ maxWidth: 3840, maxHeight: 2160, viewportWidth: 3840, viewportHeight: 2160, devicePixelRatio: 1 });
    assert.deepEqual([p4.w, p4.h], [3840, 2160]);
    // 4K 屏幕 + 2x 缩放原本就是 4K 物理像素，允许 4K；但 dpr 超过 2 时按 2 夹取，避免异常放大。
    const pHi = chooseAdaptiveCameraResolution({ maxWidth: 3840, maxHeight: 2160, viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 3 });
    assert.deepEqual([pHi.w, pHi.h], [3840, 2160]);
    const pMid = chooseAdaptiveCameraResolution({ maxWidth: 3840, maxHeight: 2160, viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 1.5 });
    assert.deepEqual([pMid.w, pMid.h], [2560, 1440]);
});

test('自适应不超过摄像头能力、窗口偏小时选较低可用档位、无候选时安全回退', () => {
    const p = chooseAdaptiveCameraResolution({ maxWidth: 1280, maxHeight: 960, viewportWidth: 1920, viewportHeight: 1080, devicePixelRatio: 1 });
    assert.deepEqual([p.w, p.h], [1280, 960]);
    const lower = chooseAdaptiveCameraResolution({ maxWidth: 1920, maxHeight: 1440, viewportWidth: 1366, viewportHeight: 768, devicePixelRatio: 1 });
    assert.deepEqual([lower.w, lower.h], [1280, 720]);
    const tiny = chooseAdaptiveCameraResolution({ maxWidth: 1920, maxHeight: 1080, viewportWidth: 500, viewportHeight: 520, devicePixelRatio: 1 });
    assert.deepEqual([tiny.w, tiny.h], [640, 480]);
    // 只有极低能力时仍会选到唯一可用档位。
    const low = chooseAdaptiveCameraResolution({ maxWidth: 640, maxHeight: 480, viewportWidth: 3840, viewportHeight: 2160 });
    assert.deepEqual([low.w, low.h], [640, 480]);
    assert.equal(chooseAdaptiveCameraResolution({ maxWidth: 0, maxHeight: 0 }), null);
    assert.ok(CAMERA_COMMON_RESOLUTIONS.length >= 8);
});
