/**
 * 展台画面 / 批注共用的几何计算（纯函数，无 DOM 依赖）。
 *
 * 统一模型：
 * - 画布坐标是"未旋转"的基准坐标系，图片和批注都保存在这里；
 * - 图片基础摆放只按 0° 适配一次，旋转不再重新计算宽高（不缩放）；
 * - 显示时由 canvas-rotator 把「图片 + 全部批注图层」一起绕画布中心旋转；
 * - 输入坐标先还原外层平移/缩放，再反向旋转回基准坐标系。
 *
 * 这样图片与批注始终共用一个刚体变换，旋转只改变角度，不改变比例。
 */

/** 角度规范化到 [0, 360)，保留一位小数。 */
export function normalizeStageRotation(deg) {
    const n = ((Number(deg) || 0) % 360 + 360) % 360;
    return Math.round(n * 10) / 10;
}

/**
 * 图片的固定基础摆放（与角度无关）。
 * 返回的 drawW/drawH 永远不变；旋转只在显示端绕画布中心进行。
 */
export function calcStageImageFit(imgW, imgH, baseW, baseH, canvasW, canvasH) {
    const iw = Math.max(1, Number(imgW) || 0);
    const ih = Math.max(1, Number(imgH) || 0);
    const bw = Math.max(1, Number(baseW) || 0);
    const bh = Math.max(1, Number(baseH) || 0);
    const cw = Math.max(1, Number(canvasW) || 0);
    const ch = Math.max(1, Number(canvasH) || 0);
    const fitScale = Math.min(bw / iw, bh / ih);
    const drawW = iw * fitScale;
    const drawH = ih * fitScale;
    return {
        drawW,
        drawH,
        drawX: (cw - drawW) / 2,
        drawY: (ch - drawH) / 2,
        bboxW: drawW,
        bboxH: drawH
    };
}

/** 基准坐标 → 旋转后的画布坐标（屏幕 y 向下，正角度为顺时针）。 */
export function rotateStagePoint(x, y, centerX, centerY, rotationDeg) {
    const rad = (Number(rotationDeg) || 0) * Math.PI / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = x - centerX;
    const dy = y - centerY;
    return {
        x: centerX + dx * cos - dy * sin,
        y: centerY + dx * sin + dy * cos
    };
}

/** 旋转后的画布坐标 → 基准坐标（rotateStagePoint 的逆变换）。 */
export function unrotateStagePoint(x, y, centerX, centerY, rotationDeg) {
    const rad = (Number(rotationDeg) || 0) * Math.PI / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = x - centerX;
    const dy = y - centerY;
    return {
        x: centerX + dx * cos + dy * sin,
        y: centerY - dx * sin + dy * cos
    };
}

/**
 * 屏幕 client 坐标 → 未旋转的基准画布坐标。
 * view: { scale, canvasX, canvasY }，其中 canvasX/Y 是 canvas-wrapper 的平移。
 */
export function clientToStageCanvas(clientX, clientY, rectLeft, rectTop, view, centerX, centerY, rotationDeg) {
    const scale = Math.max(0.001, Number(view?.scale) || 1);
    const x = (clientX - rectLeft - (Number(view?.canvasX) || 0)) / scale;
    const y = (clientY - rectTop - (Number(view?.canvasY) || 0)) / scale;
    return unrotateStagePoint(x, y, centerX, centerY, rotationDeg);
}

/**
 * 基准画布坐标 → 屏幕空间 overlay canvas 的 2D 上下文矩阵。
 * 返回 CanvasRenderingContext2D.setTransform(a,b,c,d,e,f) 的 6 个参数，
 * 已包含 DPR。overlay 与 canvasRotator 的旋转/缩放保持一致。
 */
export function stageOverlayMatrix(view, centerX, centerY, rotationDeg, dpr = 1) {
    const s = Math.max(0.001, Number(view?.scale) || 1);
    const x = Number(view?.canvasX) || 0;
    const y = Number(view?.canvasY) || 0;
    const rad = (Number(rotationDeg) || 0) * Math.PI / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const d = Math.max(0.0001, Number(dpr) || 1);
    return [
        s * cos * d,
        s * sin * d,
        -s * sin * d,
        s * cos * d,
        (x + s * (centerX - cos * centerX + sin * centerY)) * d,
        (y + s * (centerY - sin * centerX - cos * centerY)) * d
    ];
}

/** 基准矩形旋转后的轴对齐包围盒（画布坐标）。 */
export function rotatedRectBounds(x, y, width, height, centerX, centerY, rotationDeg) {
    const pts = [
        rotateStagePoint(x, y, centerX, centerY, rotationDeg),
        rotateStagePoint(x + width, y, centerX, centerY, rotationDeg),
        rotateStagePoint(x + width, y + height, centerX, centerY, rotationDeg),
        rotateStagePoint(x, y + height, centerX, centerY, rotationDeg)
    ];
    const xs = pts.map(p => p.x);
    const ys = pts.map(p => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const maxX = Math.max(...xs);
    const maxY = Math.max(...ys);
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function cloneJson(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

function multiplyWidthArray(list, ratio) {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
        const n = Number(list[i]);
        if (Number.isFinite(n)) list[i] = n * ratio;
    }
}

function transformBounds(bounds, oldCx, oldCy, newCx, newCy, cos, sin, ratio) {
    if (!bounds || !['minX', 'minY', 'maxX', 'maxY'].every(k => Number.isFinite(bounds[k]))) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of [[bounds.minX, bounds.minY], [bounds.maxX, bounds.minY],
        [bounds.maxX, bounds.maxY], [bounds.minX, bounds.maxY]]) {
        const dx = x - oldCx;
        const dy = y - oldCy;
        const qx = newCx + (dx * cos + dy * sin) * ratio;
        const qy = newCy + (-dx * sin + dy * cos) * ratio;
        if (qx < minX) minX = qx;
        if (qy < minY) minY = qy;
        if (qx > maxX) maxX = qx;
        if (qy > maxY) maxY = qy;
    }
    return { minX, minY, maxX, maxY };
}

/**
 * 把 v0.23.2 及更早版本的批注迁移到新的基准坐标系。
 *
 * 旧模型在旋转时先把图片按旋转后的包围盒缩小/放大，批注却留在未旋转的
 * 旧画布坐标中。新模型不再缩放图片，并把批注与图片一起旋转。旧版本在
 * 保存时记录了当时的 rotation 与 geometry，因此可按「先反旋转、再按新旧
 * 基础图宽比例缩放」还原到新基准。没有旧几何信息时返回深拷贝，不做猜测。
 */
export function migrateLegacyStrokes(strokes, options = {}) {
    const source = Array.isArray(strokes) ? strokes : [];
    const cloned = cloneJson(source) || [];
    const {
        oldCanvasW, oldCanvasH, oldDrawW, oldDrawH,
        newCanvasW, newCanvasH, newDrawW, newDrawH,
        oldRotation = 0
    } = options;
    if (![oldCanvasW, oldCanvasH, oldDrawW, oldDrawH].every(Number.isFinite) ||
        !oldDrawW || !newCanvasW || !newCanvasH || !newDrawW) return cloned;

    const ratio = newDrawW / oldDrawW;
    if (!Number.isFinite(ratio) || Math.abs(ratio - 1) < 1e-9 && normalizeStageRotation(oldRotation) === 0) {
        return cloned;
    }
    const rad = normalizeStageRotation(oldRotation) * Math.PI / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const oldCx = oldCanvasW / 2, oldCy = oldCanvasH / 2;
    const newCx = newCanvasW / 2, newCy = newCanvasH / 2;

    for (const stroke of cloned) {
        if (!stroke || typeof stroke !== 'object') continue;
        if (Array.isArray(stroke.points)) {
            for (const p of stroke.points) {
                if (!p) continue;
                for (const [xf, yf] of [['fromX', 'fromY'], ['toX', 'toY']]) {
                    if (!Number.isFinite(p[xf]) || !Number.isFinite(p[yf])) continue;
                    const dx = p[xf] - oldCx;
                    const dy = p[yf] - oldCy;
                    p[xf] = newCx + (dx * cos + dy * sin) * ratio;
                    p[yf] = newCy + (-dx * sin + dy * cos) * ratio;
                }
            }
        }
        for (const key of ['lineWidth', 'eraserSize']) {
            if (Number.isFinite(stroke[key])) stroke[key] *= ratio;
        }
        multiplyWidthArray(stroke.variableWidths, ratio);
        multiplyWidthArray(stroke.storedWidths, ratio);
        if (stroke.bounds) {
            const b = transformBounds(stroke.bounds, oldCx, oldCy, newCx, newCy, cos, sin, ratio);
            if (b) stroke.bounds = b;
        }
        if (stroke.renderedBounds) {
            const b = transformBounds(stroke.renderedBounds, oldCx, oldCy, newCx, newCy, cos, sin, ratio);
            if (b) stroke.renderedBounds = b;
        }
    }
    return cloned;
}
