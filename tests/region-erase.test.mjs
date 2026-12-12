import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    build_lasso_erase_stroke,
    close_lasso_polygon,
    polygon_area,
    rasterize_polygon_rows,
    signed_area,
} from 'file:///D:/work/vs/ViewStage/src/modules/canvas/region-erase.js';

// 生成一条首尾故意留缺口的圆弧（模拟用户没画闭合）
function open_arc(cx, cy, r, gapDeg = 40, n = 48) {
    const pts = [];
    const a0 = (gapDeg / 2) * Math.PI / 180;
    const a1 = Math.PI * 2 - a0;
    for (let i = 0; i < n; i++) {
        const a = a0 + (a1 - a0) * (i / (n - 1));
        pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
    }
    return pts;
}

// 构造一个圆形的多边形（模拟用户手绘圈选）
function circle_polygon(cx, cy, r, n = 64, wobble = 0) {
    const pts = [];
    for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const rr = r + (wobble ? Math.sin(i * 3.1) * wobble : 0);
        pts.push({ x: cx + Math.cos(a) * rr, y: cy + Math.sin(a) * rr });
    }
    return pts;
}

// 构造一个三角形
function triangle_polygon() {
    return [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 50, y: 100 },
    ];
}

test('polygon_area 计算正方形面积', () => {
    const square = [
        { x: 0, y: 0 }, { x: 10, y: 0 },
        { x: 10, y: 10 }, { x: 0, y: 10 },
    ];
    assert.equal(polygon_area(square), 100);
});

test('polygon_area 顺时针/逆时针都返回正面积', () => {
    const cw = [
        { x: 0, y: 0 }, { x: 0, y: 10 },
        { x: 10, y: 10 }, { x: 10, y: 0 },
    ];
    assert.equal(polygon_area(cw), 100);
});

test('polygon_area 点数不足返回 0', () => {
    assert.equal(polygon_area([]), 0);
    assert.equal(polygon_area([{ x: 0, y: 0 }, { x: 1, y: 1 }]), 0);
    assert.equal(polygon_area(null), 0);
});

test('polygon_area 圆接近 πr²', () => {
    const a = polygon_area(circle_polygon(0, 0, 50, 256));
    assert.ok(Math.abs(a - Math.PI * 2500) / (Math.PI * 2500) < 0.01, `area=${a}`);
});

test('rasterize: 正方形逐行扫描，每行在一段区间内', () => {
    const square = [
        { x: 10, y: 10 }, { x: 110, y: 10 },
        { x: 110, y: 60 }, { x: 10, y: 60 },
    ];
    const rows = rasterize_polygon_rows(square, { step: 5 });
    assert.ok(rows.length > 0, '应有扫描行');
    // 点数必须是偶数（每行一个起止点）
    assert.equal(rows.length % 2, 0);
    for (let i = 0; i < rows.length; i += 2) {
        const a = rows[i];
        const b = rows[i + 1];
        assert.ok(Math.abs(a.y - b.y) < 1e-9, '同一行 y 相同');
        assert.ok(Math.abs(Math.abs(b.x - a.x) - 100) < 1e-6, `行宽应约 100 实际 ${Math.abs(b.x - a.x)}`);
        assert.ok(a.y > 10 && a.y < 60, '扫描行在 y 范围内');
    }
});

test('rasterize: 相邻行方向交替（蛇形填充）', () => {
    const square = [
        { x: 0, y: 0 }, { x: 100, y: 0 },
        { x: 100, y: 40 }, { x: 0, y: 40 },
    ];
    const rows = rasterize_polygon_rows(square, { step: 10 });
    const firstDir = Math.sign(rows[1].x - rows[0].x);
    const secondDir = Math.sign(rows[3].x - rows[2].x);
    assert.equal(firstDir, -secondDir, '相邻行方向应相反');
});

test('rasterize: 三角形每行宽度按比例递减', () => {
    const rows = rasterize_polygon_rows(triangle_polygon(), { step: 5 });
    const widths = [];
    for (let i = 0; i < rows.length; i += 2) {
        widths.push(Math.abs(rows[i + 1].x - rows[i].x));
    }
    assert.ok(widths.length > 3);
    // 越靠下越窄
    assert.ok(widths[widths.length - 1] < widths[0], '底部应比顶部窄');
});

test('rasterize: 凹多边形被拆成多段（奇偶规则）', () => {
    // U 形：中间有凹陷，底部某行会有两段
    const u = [
        { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 80 },
        { x: 70, y: 80 }, { x: 70, y: 30 }, { x: 30, y: 30 },
        { x: 30, y: 80 }, { x: 0, y: 80 },
    ];
    const rows = rasterize_polygon_rows(u, { step: 5 });
    // 统计某一行的段数：y=60 时应有两段
    let found_two_runs = false;
    for (let i = 0; i + 3 < rows.length; i += 4) {
        // 按 y 相同分组
        if (Math.abs(rows[i].y - rows[i + 2].y) < 1e-9) {
            found_two_runs = true;
            break;
        }
    }
    assert.ok(found_two_runs, 'U 形应有某一行产生两段区间');
});

test('rasterize: 点数不足或空返回空', () => {
    assert.deepEqual(rasterize_polygon_rows([]), []);
    assert.deepEqual(rasterize_polygon_rows([{ x: 0, y: 0 }, { x: 1, y: 1 }]), []);
    assert.deepEqual(rasterize_polygon_rows(null), []);
});

test('rasterize: 退化（高度为 0）返回空', () => {
    const flat = [{ x: 0, y: 5 }, { x: 10, y: 5 }, { x: 20, y: 5 }];
    assert.deepEqual(rasterize_polygon_rows(flat, { step: 2 }), []);
});

test('build_lasso_erase_stroke 生成 erase 笔画', () => {
    const stroke = build_lasso_erase_stroke(circle_polygon(200, 200, 80), {
        scale: 1, eraserSize: 15,
    });
    assert.equal(stroke.type, 'erase');
    assert.ok(stroke.points.length > 0, '应有笔画点');
    assert.equal(stroke.lineWidth, 15);
    assert.equal(stroke.eraserSize, 15);
});

test('build_lasso_erase_stroke 点格式为 from/to 段', () => {
    const stroke = build_lasso_erase_stroke(circle_polygon(0, 0, 50), { scale: 1, eraserSize: 12 });
    for (const p of stroke.points) {
        assert.equal(typeof p.fromX, 'number');
        assert.equal(typeof p.fromY, 'number');
        assert.equal(typeof p.toX, 'number');
        assert.equal(typeof p.toY, 'number');
        assert.ok(Number.isFinite(p.fromX) && Number.isFinite(p.toY));
    }
});

test('build_lasso_erase_stroke 缩放会影响线宽和行数', () => {
    const poly = circle_polygon(0, 0, 200);
    const s1 = build_lasso_erase_stroke(poly, { scale: 1, eraserSize: 16 });
    const s2 = build_lasso_erase_stroke(poly, { scale: 2, eraserSize: 16 });
    // 缩放 2 倍 → 画布坐标线宽减半 → 扫描行更密 → 段数更多
    assert.ok(Math.abs(s2.lineWidth - s1.lineWidth / 2) < 1e-9);
    assert.ok(s2.points.length > s1.points.length, `s2=${s2.points.length} s1=${s1.points.length}`);
});

test('build_lasso_erase_stroke bounds 覆盖整个选区', () => {
    const poly = circle_polygon(500, 300, 100);
    const stroke = build_lasso_erase_stroke(poly, { scale: 1, eraserSize: 20 });
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of stroke.points) {
        minX = Math.min(minX, p.fromX, p.toX);
        maxX = Math.max(maxX, p.fromX, p.toX);
        minY = Math.min(minY, p.fromY, p.toY);
        maxY = Math.max(maxY, p.fromY, p.toY);
    }
    const b = stroke.renderedBounds;
    assert.ok(b.minX <= minX && b.maxX >= maxX);
    assert.ok(b.minY <= minY && b.maxY >= maxY);
    // 笔头宽度的一半要计入
    assert.ok(minX - b.minX >= stroke.lineWidth / 2 - 1e-6);
});

test('build_lasso_erase_stroke 空多边形不抛异常', () => {
    const stroke = build_lasso_erase_stroke([], { scale: 1, eraserSize: 15 });
    assert.equal(stroke.points.length, 0);
    assert.ok(stroke.bounds);
    assert.ok(Number.isFinite(stroke.bounds.minX));
});

test('build_lasso_erase_stroke 极小圈也不抛异常', () => {
    const tiny = [{ x: 0, y: 0 }, { x: 0.5, y: 0 }, { x: 0.5, y: 0.5 }];
    const stroke = build_lasso_erase_stroke(tiny, { scale: 1, eraserSize: 15 });
    assert.ok(Number.isFinite(stroke.bounds.minX));
    assert.ok(Number.isFinite(stroke.bounds.maxY));
});

test('build_lasso_erase_stroke 不使用可变线宽（走稳定渲染分支）', () => {
    const stroke = build_lasso_erase_stroke(triangle_polygon(), { scale: 1, eraserSize: 15 });
    assert.deepEqual(stroke.variableWidths, []);
    assert.deepEqual(stroke.storedWidths, []);
});

// ===== 首尾不闭合也能识别 =====

test('close_lasso_polygon: 未闭合圆弧会自动闭合', () => {
    const arc = open_arc(0, 0, 100, 40, 48);
    // 首尾确实有缺口
    const first = arc[0];
    const last = arc[arc.length - 1];
    const gap = Math.hypot(first.x - last.x, first.y - last.y);
    assert.ok(gap > 50, `缺口应明显，实际 ${gap}`);

    const closed = close_lasso_polygon(arc);
    assert.equal(closed.length, arc.length, '不应增删顶点');
    // 闭合后面积应接近圆的面积
    const a = Math.abs(signed_area(closed));
    const ratio = a / (Math.PI * 100 * 100);
    assert.ok(ratio > 0.9, `面积应接近整圆，实际比例 ${ratio.toFixed(3)}`);
});

test('close_lasso_polygon: 已闭合的圈不被破坏', () => {
    const poly = [
        { x: 0, y: 0 }, { x: 100, y: 0 },
        { x: 100, y: 100 }, { x: 0, y: 100 },
    ];
    const closed = close_lasso_polygon(poly);
    assert.equal(closed.length, 4);
    assert.equal(Math.abs(signed_area(closed)), 10000);
});

test('close_lasso_polygon: 末尾与起点重合时去掉重复点', () => {
    const poly = [
        { x: 0, y: 0 }, { x: 10, y: 0 },
        { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 0, y: 0 },
    ];
    const closed = close_lasso_polygon(poly);
    assert.equal(closed.length, 4);
    assert.equal(Math.abs(signed_area(closed)), 100);
});

test('close_lasso_polygon: 去掉连续重复点', () => {
    const poly = [
        { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 50, y: 0 },
        { x: 50, y: 50 }, { x: 50, y: 50 }, { x: 0, y: 50 },
    ];
    const closed = close_lasso_polygon(poly);
    assert.equal(closed.length, 4);
    assert.equal(Math.abs(signed_area(closed)), 2500);
});

test('close_lasso_polygon: 点太少原样返回', () => {
    assert.deepEqual(close_lasso_polygon([]), []);
    assert.deepEqual(close_lasso_polygon([{ x: 0, y: 0 }]), [{ x: 0, y: 0 }]);
    assert.equal(close_lasso_polygon([{ x: 0, y: 0 }, { x: 1, y: 1 }]).length, 2);
});

test('close_lasso_polygon: 过滤非法点', () => {
    const poly = [
        { x: 0, y: 0 }, null, { x: 100, y: 0 },
        { x: NaN, y: 5 }, { x: 100, y: 100 }, { x: 0, y: 100 },
    ];
    const closed = close_lasso_polygon(poly);
    assert.equal(closed.length, 4);
    assert.equal(Math.abs(signed_area(closed)), 10000);
});

test('未闭合的圈也能生成有效擦除笔画', () => {
    const arc = open_arc(300, 300, 120, 50, 48);
    const stroke = build_lasso_erase_stroke(arc, { scale: 1, eraserSize: 15 });
    assert.ok(stroke.points.length > 10, `应有足够多的扫描段，实际 ${stroke.points.length}`);
    // 扫描范围应该覆盖整圆
    let minY = Infinity, maxY = -Infinity;
    for (const p of stroke.points) {
        minY = Math.min(minY, p.fromY, p.toY);
        maxY = Math.max(maxY, p.fromY, p.toY);
    }
    assert.ok(maxY - minY > 200, `纵向覆盖应接近直径 240，实际 ${(maxY - minY).toFixed(1)}`);
});

test('未闭合圈与闭合圈擦除结果基本一致', () => {
    const closed_poly = circle_polygon(400, 400, 100, 128);
    const open_poly = open_arc(400, 400, 100, 30, 128);
    const s1 = build_lasso_erase_stroke(closed_poly, { scale: 1, eraserSize: 15 });
    const s2 = build_lasso_erase_stroke(open_poly, { scale: 1, eraserSize: 15 });
    // 段数差异不应超过 10%
    const diff = Math.abs(s1.points.length - s2.points.length) / s1.points.length;
    assert.ok(diff < 0.1, `闭合/未闭合段数差异 ${(diff * 100).toFixed(1)}%`);
});

test('punch-card 式回头曲线：取面积更大的闭合方向', () => {
    // 从中心出发绕一圈再回到中心 —— 顺向闭合面积很小，反向才正确
    const poly = [];
    const n = 64;
    for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        poly.push({ x: Math.cos(a) * 100, y: Math.sin(a) * 100 });
    }
    // 再划回中心
    poly.push({ x: 0, y: 0 });
    const closed = close_lasso_polygon(poly);
    const a = Math.abs(signed_area(closed));
    // 反向闭合后的面积应接近整圆（π*10000 ≈ 31416），远大于顺向的接近 0
    assert.ok(a > 20000, `应选中大面积的闭合方向，实际 ${a.toFixed(0)}`);
});

test('polygon_area 对未闭合路径也返回合理面积', () => {
    const arc = open_arc(0, 0, 100, 40, 48);
    const a = polygon_area(arc);
    assert.ok(a > Math.PI * 100 * 100 * 0.85, `面积 ${a.toFixed(0)} 应接近 ${(Math.PI * 10000).toFixed(0)}`);
});

test('真实抖动曲线（模拟手指）也能识别', () => {
    // 半径随机抖动 + 首尾缺口，模拟真人手划的圈
    const poly = [];
    const n = 90;
    const gap = 0.35;
    for (let i = 0; i < n; i++) {
        const a = gap / 2 + (Math.PI * 2 - gap) * (i / (n - 1));
        const r = 80 + Math.sin(i * 1.7) * 6 + Math.cos(i * 4.3) * 4;
        poly.push({ x: 200 + Math.cos(a) * r, y: 200 + Math.sin(a) * r });
    }
    const stroke = build_lasso_erase_stroke(poly, { scale: 1, eraserSize: 15 });
    assert.ok(stroke.points.length > 20);
    const b = stroke.renderedBounds;
    assert.ok(b.maxX - b.minX > 140, `横向范围 ${(b.maxX - b.minX).toFixed(1)} 应约 160+`);
    assert.ok(b.maxY - b.minY > 140, `纵向范围 ${(b.maxY - b.minY).toFixed(1)} 应约 160+`);
});