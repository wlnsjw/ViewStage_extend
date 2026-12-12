/**
 * 圈选擦除（套索）：把用户手绘的曲线选区转换成一行行"扫描线"橡皮笔画。
 *
 * 为什么这样做：ViewStage 的橡皮是"笔画 + destination-out"渲染模型，
 * 把选区用奇偶规则（even-odd）逐行填充成一条连续的 erase 笔画，
 * 就能复用现有的渲染 / 瓦片失效 / 撤销 / 重做 / 清空 / 导出 全链路，
 * 无需改动渲染器。
 *
 * 关键点：同一条笔画内部连续移动不会二次擦除（destination-out 幂等），
 * 所以行与行之间"走到行首"的回车段完全无害，笔头够宽自然连成一片。
 *
 * 用户的首尾往往不重合：这里会把终点连回起点（等效于"自动闭合"），
 * 并且自动挑选面积更大的闭合方式，所以不闭合的圈也能正确识别。
 */

/**
 * 用手绘的多边形（画布坐标点数组）构造圈选擦除的扫描线路径。
 *
 * @param {Array<{x:number,y:number}>} polygon - 至少在 3 个点以上，首尾自动闭合
 * @param {object} [options]
 * @param {number} [options.step=6] - 扫描行距（画布坐标）
 * @returns {Array<{x:number,y:number}>} 点列表（成对的区间端点）
 */
function rasterize_polygon_rows(polygon, options = {}) {
    const out = [];
    if (!Array.isArray(polygon) || polygon.length < 3) return out;

    const step = Math.max(1, options.step || 6);

    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of polygon) {
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minY) || !Number.isFinite(maxY) || maxY - minY < 1) return out;

    const n = polygon.length;
    let flip = false;
    for (let y = minY + step / 2; y < maxY; y += step) {
        // 求扫描线与多边形各条边的交点并排序
        const hits = [];
        for (let i = 0; i < n; i++) {
            const a = polygon[i];
            const b = polygon[(i + 1) % n];
            if (!a || !b) continue;
            const y0 = a.y;
            const y1 = b.y;
            if (y0 === y1) continue; // 水平边不参与（避免顶点重复计数）
            if ((y >= y0 && y < y1) || (y >= y1 && y < y0)) {
                const t = (y - y0) / (y1 - y0);
                hits.push(a.x + t * (b.x - a.x));
            }
        }
        if (hits.length < 2) continue;
        hits.sort((m, k) => m - k);

        // 奇偶规则成对取区间 [x_even, x_odd]
        const runs = [];
        for (let k = 0; k + 1 < hits.length; k += 2) {
            const xa = hits[k];
            const xb = hits[k + 1];
            if (xb - xa > 0.01) runs.push([xa, xb]);
        }
        if (runs.length === 0) continue;

        if (flip) runs.reverse();
        for (const [xa, xb] of runs) {
            const fromX = flip ? xb : xa;
            const toX = flip ? xa : xb;
            out.push({ x: fromX, y });
            out.push({ x: toX, y });
        }
        flip = !flip;
    }
    return out;
}

/**
 * 抽样求多边形面积（带符号，用于比较闭合方式）
 * @param {Array<{x:number,y:number}>} polygon
 * @returns {number} 有符号面积；逆时针为正
 */
function signed_area(polygon) {
    let sum = 0;
    const n = polygon.length;
    for (let i = 0; i < n; i++) {
        const a = polygon[i];
        const b = polygon[(i + 1) % n];
        sum += a.x * b.y - b.x * a.y;
    }
    return sum / 2;
}

/**
 * 手绘圈选路径 → 用于填充的闭合多边形。
 *
 * 用户划的曲线首尾常常对不上，这里把终点直接连回起点（自动闭合）。
 * 但如果用户画的是"回头"的形状（比如从中间出发绕一圈再回到中间，
 * 或画了个 8 字），按原顺序闭合会得到很小的面积，此时改用反向顺序，
 * 取面积更大的那一种，避免"圈了半天结果只擦掉一小块"。
 *
 * @param {Array<{x:number,y:number}>} raw - 手绘点
 * @returns {Array<{x:number,y:number}>} 闭合多边形（首尾不重复）
 */
export function close_lasso_polygon(raw) {
    const pts = [];
    if (Array.isArray(raw)) {
        for (const p of raw) {
            if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
            const last = pts[pts.length - 1];
            // 去掉连续重复点，避免零长度边造成扫描线交点重复
            if (last && Math.abs(last.x - p.x) < 1e-9 && Math.abs(last.y - p.y) < 1e-9) continue;
            pts.push({ x: p.x, y: p.y });
        }
    }
    // 末尾点与起点重合时去掉末尾，保持"首尾不重复"的约定
    while (pts.length > 1) {
        const first = pts[0];
        const last = pts[pts.length - 1];
        if (Math.abs(first.x - last.x) < 1e-9 && Math.abs(first.y - last.y) < 1e-9) {
            pts.pop();
        } else {
            break;
        }
    }
    if (pts.length < 3) return pts;

    const area_fwd = Math.abs(signed_area(pts));
    const reversed = pts.slice().reverse();
    const area_rev = Math.abs(signed_area(reversed));
    // 反向闭合明显更"大"时才反向（容差 5%，避免手抖导致结果翻转）
    if (area_rev > area_fwd * 1.05) return reversed;
    return pts;
}

/**
 * @param {Array<{x:number,y:number}>} polygon - 手绘圈选路径（画布坐标）
 * @param {object} [options]
 * @param {number} [options.scale=1] - 当前视图缩放（用于把像素尺寸换算到画布坐标）
 * @param {number} [options.eraserSize=15] - 当前橡皮尺寸（屏幕像素）
 * @returns {object} erase 笔画对象（points 为 {fromX,fromY,toX,toY} 列表）
 */
export function build_lasso_erase_stroke(polygon, options = {}) {
    const scale = options.scale > 0 ? options.scale : 1;
    const invScale = 1 / scale;
    const rawWidth = Math.max(options.eraserSize || 15, 12);
    const lineWidth = rawWidth * invScale;

    // 首尾不闭合也能用：先把路径自动闭合（必要时换方向取面积更大的那种）
    const closed = close_lasso_polygon(polygon);

    // 扫描行距取笔头宽度的 30%：相邻行大幅重叠，圈边不会留下锯齿或残条
    const step = Math.max(1, lineWidth * 0.3);
    const rows = rasterize_polygon_rows(closed, { step });

    // 相邻两个点组成一段（与画笔画笔的点格式一致）
    const points = [];
    for (let i = 0; i + 1 < rows.length; i += 2) {
        points.push({
            fromX: rows[i].x, fromY: rows[i].y,
            toX: rows[i + 1].x, toY: rows[i + 1].y,
        });
    }
    const flat = rows;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of flat) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) {
        // 圈选面积太小，退化成原多边形的包围盒，避免出现非法 bounds
        for (const p of polygon) {            if (!p) continue;
            if (p.x < minX) minX = p.x;
            if (p.x > maxX) maxX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.y > maxY) maxY = p.y;
        }
    }
    const halfWidth = lineWidth / 2;

    return {
        type: 'erase',
        points,
        color: '#000000',
        lineWidth,
        eraserSize: lineWidth,
        eraserSizeRaw: rawWidth,
        eraserShape: 'round',
        eraserSpeedEnabled: false,
        scale,
        bounds: {
            minX: (Number.isFinite(minX) ? minX : 0) - halfWidth,
            minY: (Number.isFinite(minY) ? minY : 0) - halfWidth,
            maxX: (Number.isFinite(maxX) ? maxX : 0) + halfWidth,
            maxY: (Number.isFinite(maxY) ? maxY : 0) + halfWidth,
        },
        renderedBounds: Number.isFinite(minX)
            ? {
                minX: minX - halfWidth, minY: minY - halfWidth,
                maxX: maxX + halfWidth, maxY: maxY + halfWidth,
            }
            : null,
        variableWidths: [],
        storedWidths: [],
    };
}

/**
 * 多边形面积（用于判断圈选是否有效，自动闭合）
 * @param {Array<{x:number,y:number}>} polygon
 * @returns {number} 面积（绝对值）
 */
export function polygon_area(polygon) {
    const closed = close_lasso_polygon(polygon);
    if (closed.length < 3) return 0;
    return Math.abs(signed_area(closed));
}

export { rasterize_polygon_rows, signed_area };
