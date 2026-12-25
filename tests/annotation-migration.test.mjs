import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    migrateLegacyStrokes,
    rotateStagePoint,
    calcStageImageFit
} from '../src/modules/canvas/stage-geometry.js';

const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

function legacyFit(imgW, imgH, rotationDeg, baseW, baseH, canvasW, canvasH) {
    const rad = rotationDeg * Math.PI / 180;
    const ac = Math.abs(Math.cos(rad)), as = Math.abs(Math.sin(rad));
    const fitScale = Math.min(baseW / (imgW * ac + imgH * as), baseH / (imgW * as + imgH * ac));
    const drawW = imgW * fitScale, drawH = imgH * fitScale;
    return { drawW, drawH, drawX: (canvasW - drawW) / 2, drawY: (canvasH - drawH) / 2 };
}

test('旧版旋转 90° 的批注迁移后与不再缩小的图片同像素对齐', () => {
    const imgW = 1920, imgH = 1080, baseW = 1920, baseH = 1080, W = 3840, H = 2160;
    const cx = W / 2, cy = H / 2;
    const old = legacyFit(imgW, imgH, 90, baseW, baseH, W, H);
    const now = calcStageImageFit(imgW, imgH, baseW, baseH, W, H);
    assert.ok(near(now.drawW / old.drawW, 1920 / 1080));
    const oldStroke = {
        type: 'draw', points: [{ fromX: cx + 100, fromY: cy, toX: cx + 200, toY: cy }],
        lineWidth: 8, variableWidths: [8, 8], storedWidths: [8, 8],
        bounds: { minX: cx + 100, minY: cy, maxX: cx + 200, maxY: cy }
    };
    const [m] = migrateLegacyStrokes([oldStroke], {
        oldCanvasW: W, oldCanvasH: H, oldDrawW: old.drawW, oldDrawH: old.drawH,
        newCanvasW: W, newCanvasH: H, newDrawW: now.drawW, newDrawH: now.drawH,
        oldRotation: 90
    });
    const ratio = now.drawW / old.drawW;
    assert.equal(m.lineWidth, 8 * ratio);
    assert.deepEqual(m.variableWidths, [8 * ratio, 8 * ratio]);
    assert.deepEqual(m.storedWidths, [8 * ratio, 8 * ratio]);
    // 新显示 = 绕中心旋转 90° 的基准坐标；应与旧图上同一点按新比例放大后的位置一致。
    const shown = rotateStagePoint(m.points[0].fromX, m.points[0].fromY, cx, cy, 90);
    assert.ok(near(shown.x, cx + 100 * ratio));
    assert.ok(near(shown.y, cy));
    assert.ok(near(m.bounds.minX, cx));
    assert.ok(near(m.bounds.maxY, cy - 100 * ratio));
    // 输入对象不能被原地修改（历史记录/状态可能仍引用旧数组）。
    assert.equal(oldStroke.points[0].fromX, cx + 100);
    assert.equal(oldStroke.lineWidth, 8);
});

test('旧版任意角度迁移按旧几何比例缩放，并在新旋转显示下保持原射线方向', () => {
    const imgW = 1600, imgH = 900, W = 3200, H = 1800;
    const cx = W / 2, cy = H / 2;
    for (const deg of [0, 13.5, 30, 45, 127, 180, 270]) {
        const old = legacyFit(imgW, imgH, deg, 1600, 900, W, H);
        const now = calcStageImageFit(imgW, imgH, 1600, 900, W, H);
        const stroke = {
            type: 'erase', points: [{ fromX: cx + 123, fromY: cy - 45, toX: cx + 150, toY: cy - 20 }],
            eraserSize: 20, eraserSizeRaw: 20, bounds: { minX: cx + 100, minY: cy - 70, maxX: cx + 170, maxY: cy }
        };
        const [m] = migrateLegacyStrokes([stroke], {
            oldCanvasW: W, oldCanvasH: H, oldDrawW: old.drawW, oldDrawH: old.drawH,
            newCanvasW: W, newCanvasH: H, newDrawW: now.drawW, newDrawH: now.drawH, oldRotation: deg
        });
        const ratio = now.drawW / old.drawW;
        const shown = rotateStagePoint(m.points[0].fromX, m.points[0].fromY, cx, cy, deg);
        assert.ok(near(shown.x, cx + 123 * ratio), `x ${deg}`);
        assert.ok(near(shown.y, cy - 45 * ratio), `y ${deg}`);
        assert.ok(near(m.eraserSize, 20 * ratio), `width ${deg}`);
    }
});

test('0° 且基础尺寸相同时保持原坐标、深拷贝且不篡改历史版本对象', () => {
    const strokes = [{ type: 'draw', points: [{ fromX: 10, fromY: 20, toX: 30, toY: 40 }], lineWidth: 5,
        bounds: { minX: 10, minY: 20, maxX: 30, maxY: 40 }, variableWidths: [5] }];
    const out = migrateLegacyStrokes(strokes, {
        oldCanvasW: 1000, oldCanvasH: 800, oldDrawW: 800, oldDrawH: 600,
        newCanvasW: 1000, newCanvasH: 800, newDrawW: 800, newDrawH: 600, oldRotation: 0
    });
    assert.deepEqual(out, strokes);
    assert.notEqual(out[0], strokes[0]);
    assert.notEqual(out[0].points[0], strokes[0].points[0]);
    // 缺几何信息时安全退化为深拷贝。
    const fallback = migrateLegacyStrokes(strokes, {});
    assert.deepEqual(fallback, strokes);
    assert.notEqual(fallback[0], strokes[0]);
});
