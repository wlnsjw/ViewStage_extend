import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeStageRotation,
    calcStageImageFit,
    rotateStagePoint,
    unrotateStagePoint,
    clientToStageCanvas,
    stageOverlayMatrix,
    rotatedRectBounds
} from '../src/modules/canvas/stage-geometry.js';

const EPS = 1e-7;
const near = (a, b, eps = EPS) => Math.abs(a - b) < eps;

function legacyFit(imgW, imgH, baseW, baseH, canvasW, canvasH) {
    const imgRatio = imgW / imgH;
    const baseRatio = baseW / baseH;
    let drawW, drawH;
    if (imgRatio > baseRatio) {
        drawW = baseW;
        drawH = baseW / imgRatio;
    } else {
        drawH = baseH;
        drawW = baseH * imgRatio;
    }
    return { drawW, drawH, drawX: (canvasW - drawW) / 2, drawY: (canvasH - drawH) / 2 };
}

test('固定基础摆放与旧 0° contain 完全一致，且不同角度不会改变尺寸', () => {
    const canvasW = 3840, canvasH = 2160, baseW = 1920, baseH = 1080;
    for (const [w, h] of [[1920, 1080], [1080, 1920], [800, 600], [4000, 300], [300, 4000], [1000, 1000]]) {
        const a = calcStageImageFit(w, h, baseW, baseH, canvasW, canvasH);
        const b = legacyFit(w, h, baseW, baseH, canvasW, canvasH);
        assert.ok(near(a.drawW, b.drawW) && near(a.drawH, b.drawH), `${w}x${h} size`);
        assert.ok(near(a.drawX, b.drawX) && near(a.drawY, b.drawY), `${w}x${h} position`);
        assert.ok(near(a.bboxW, a.drawW) && near(a.bboxH, a.drawH), '基础包围盒不随角度变化');
        // 同一个基础框绕中心旋转任意角度，其世界轴对齐包围盒尺寸会变，但自身宽高不变。
        for (let deg = 0; deg < 360; deg += 15) {
            const bbox = rotatedRectBounds(a.drawX, a.drawY, a.drawW, a.drawH, canvasW / 2, canvasH / 2, deg);
            const rad = deg * Math.PI / 180;
            assert.ok(near(bbox.width, a.drawW * Math.abs(Math.cos(rad)) + a.drawH * Math.abs(Math.sin(rad))));
            assert.ok(near(bbox.height, a.drawW * Math.abs(Math.sin(rad)) + a.drawH * Math.abs(Math.cos(rad))));
        }
    }
});

test('旋转/逆旋转互为逆变换，中心不移动，距离保持', () => {
    const cx = 1920, cy = 1080;
    for (let deg = -720; deg <= 720; deg += 17.5) {
        for (const [x, y] of [[0, 0], [cx, cy], [cx + 500, cy], [cx, cy - 250], [cx + 123.4, cy + 567.8]]) {
            const p = rotateStagePoint(x, y, cx, cy, deg);
            const q = unrotateStagePoint(p.x, p.y, cx, cy, deg);
            assert.ok(near(q.x, x) && near(q.y, y), `roundtrip ${deg} ${x},${y}`);
            assert.ok(near(Math.hypot(p.x - cx, p.y - cy), Math.hypot(x - cx, y - cy)), 'distance');
        }
    }
    // 屏幕 y 向下时正角为顺时针：(cx+100,cy) → (cx,cy+100)。
    const p = rotateStagePoint(cx + 100, cy, cx, cy, 90);
    assert.ok(near(p.x, cx) && near(p.y, cy + 100));
});

test('屏幕→基准输入坐标是显示变换的精确逆：旋转任意角度落笔仍在指向处', () => {
    const cw = 3840, ch = 2160, cx = cw / 2, cy = ch / 2;
    const left = 12, top = 34;
    for (const deg of [0, 13.5, 45, 90, 127, 180, 270, 359.9]) {
        for (const view of [{ scale: 1, canvasX: 0, canvasY: 0 }, { scale: 1.35, canvasX: -210, canvasY: -77 }, { scale: 0.5, canvasX: 480, canvasY: 270 }]) {
            for (const [x, y] of [[cx, cy], [cx + 250, cy - 70], [cx - 300, cy + 111]]) {
                const r = rotateStagePoint(x, y, cx, cy, deg);
                const screenX = left + view.canvasX + r.x * view.scale;
                const screenY = top + view.canvasY + r.y * view.scale;
                const back = clientToStageCanvas(screenX, screenY, left, top, view, cx, cy, deg);
                assert.ok(near(back.x, x, 1e-6) && near(back.y, y, 1e-6), `input inverse ${deg} ${view.scale}`);
            }
        }
    }
});

test('实时 overlay 矩阵与 canvasRotator 的刚体变换逐点一致', () => {
    const cw = 3840, ch = 2160, cx = cw / 2, cy = ch / 2;
    for (const deg of [0, 13.5, 45, 90, 127, 180, 270, 359.9]) {
        for (const view of [{ scale: 1, canvasX: 0, canvasY: 0 }, { scale: 1.35, canvasX: -210, canvasY: -77 }, { scale: 0.5, canvasX: 480, canvasY: 270 }]) {
            for (const dpr of [1, 1.25, 2]) {
                const m = stageOverlayMatrix(view, cx, cy, deg, dpr);
                if (deg === 0) {
                    assert.ok(near(m[0], view.scale * dpr) && near(m[1], 0) && near(m[2], 0) && near(m[3], view.scale * dpr));
                    assert.ok(near(m[4], view.canvasX * dpr) && near(m[5], view.canvasY * dpr));
                }
                for (const [x, y] of [[0, 0], [cx, cy], [cx + 250, cy - 70], [cx - 300, cy + 111]]) {
                    const r = rotateStagePoint(x, y, cx, cy, deg);
                    const ex = (view.canvasX + r.x * view.scale) * dpr;
                    const ey = (view.canvasY + r.y * view.scale) * dpr;
                    const ax = m[0] * x + m[2] * y + m[4];
                    const ay = m[1] * x + m[3] * y + m[5];
                    assert.ok(near(ax, ex, 1e-6) && near(ay, ey, 1e-6), `matrix ${deg} ${view.scale} ${dpr}`);
                }
            }
        }
    }
});

test('角度规范化保持 [0,360) 一位小数', () => {
    assert.equal(normalizeStageRotation(-90), 270);
    assert.equal(normalizeStageRotation(450), 90);
    assert.equal(normalizeStageRotation(360), 0);
    assert.equal(normalizeStageRotation(15.04), 15);
    assert.equal(normalizeStageRotation(Number.NaN), 0);
});
