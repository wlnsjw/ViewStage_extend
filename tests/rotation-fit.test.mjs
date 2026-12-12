// 旋转适配数学的一次性校验（不依赖 DOM，复制 main_calc_image_fit 的公式做一致性检查）
function normalize(deg) {
    const n = ((Number(deg) || 0) % 360 + 360) % 360;
    return Math.round(n * 10) / 10;
}

function fit(imgW, imgH, rotationDeg, baseW, baseH, canvasW, canvasH) {
    const rotRad = normalize(rotationDeg) * Math.PI / 180;
    const absCos = Math.abs(Math.cos(rotRad));
    const absSin = Math.abs(Math.sin(rotRad));
    const bboxW = imgW * absCos + imgH * absSin;
    const bboxH = imgW * absSin + imgH * absCos;
    const fitScale = Math.min(baseW / bboxW, baseH / bboxH);
    const drawW = imgW * fitScale;
    const drawH = imgH * fitScale;
    return {
        drawW, drawH,
        drawX: (canvasW - drawW) / 2,
        drawY: (canvasH - drawH) / 2,
        bboxW: drawW * absCos + drawH * absSin,
        bboxH: drawW * absSin + drawH * absCos
    };
}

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

let pass = 0, fail = 0;
function check(name, cond, extra) {
    if (cond) { pass++; }
    else { fail++; console.error('FAIL:', name, extra === undefined ? '' : extra); }
}

const EPS = 1e-6;
const canvasW = 3840, canvasH = 2160;
const baseW = 1920, baseH = 1080;

// 1) 0° 必须与旧算法完全一致
const cases = [[1920, 1080], [1080, 1920], [800, 600], [4000, 300], [300, 4000], [1000, 1000]];
for (const [w, h] of cases) {
    const a = fit(w, h, 0, baseW, baseH, canvasW, canvasH);
    const b = legacyFit(w, h, baseW, baseH, canvasW, canvasH);
    check(`0deg matches legacy ${w}x${h}`,
        Math.abs(a.drawW - b.drawW) < EPS && Math.abs(a.drawH - b.drawH) < EPS &&
        Math.abs(a.drawX - b.drawX) < EPS && Math.abs(a.drawY - b.drawY) < EPS,
        JSON.stringify({ a, b }));
}

// 2) 任意角度：旋转后的包围盒必须完整落在基线区域 (baseW x baseH) 内
for (let deg = 0; deg < 360; deg += 7.5) {
    for (const [w, h] of cases) {
        const f = fit(w, h, deg, baseW, baseH, canvasW, canvasH);
        check(`bbox fits ${deg}deg ${w}x${h}`,
            f.bboxW <= baseW + 1e-6 && f.bboxH <= baseH + 1e-6,
            JSON.stringify(f));
        // 中心必须还是画布中心
        check(`centered ${deg}deg ${w}x${h}`,
            Math.abs(f.drawX + f.drawW / 2 - canvasW / 2) < EPS &&
            Math.abs(f.drawY + f.drawH / 2 - canvasH / 2) < EPS);
        // 旋转后的元素框必须在 2 倍画布内
        const halfW = (f.drawW * Math.abs(Math.cos(deg * Math.PI / 180)) + f.drawH * Math.abs(Math.sin(deg * Math.PI / 180))) / 2;
        const halfH = (f.drawW * Math.abs(Math.sin(deg * Math.PI / 180)) + f.drawH * Math.abs(Math.cos(deg * Math.PI / 180))) / 2;
        check(`inside canvas ${deg}deg ${w}x${h}`,
            canvasW / 2 - halfW >= -1e-6 && canvasW / 2 + halfW <= canvasW + 1e-6 &&
            canvasH / 2 - halfH >= -1e-6 && canvasH / 2 + halfH <= canvasH + 1e-6);
    }
}

// 3) 90° 时宽高互换关系
{
    const w = 1920, h = 1080;
    const f = fit(w, h, 90, baseW, baseH, canvasW, canvasH);
    check('90deg swaps', Math.abs(f.bboxW - f.drawH) < EPS && Math.abs(f.bboxH - f.drawW) < EPS, JSON.stringify(f));
}
// 4) 180° 与 0° 尺寸相同，但角度规范化后为 180
{
    const w = 1920, h = 1080;
    const f0 = fit(w, h, 0, baseW, baseH, canvasW, canvasH);
    const f180 = fit(w, h, 180, baseW, baseH, canvasW, canvasH);
    check('180deg same box', Math.abs(f0.drawW - f180.drawW) < EPS && Math.abs(f0.drawH - f180.drawH) < EPS);
}
// 5) 角度规范化
check('normalize -90 -> 270', normalize(-90) === 270, normalize(-90));
check('normalize 450 -> 90', normalize(450) === 90, normalize(450));
check('normalize 360 -> 0', normalize(360) === 0, normalize(360));
check('normalize 15.04 -> 15', normalize(15.04) === 15, normalize(15.04));

console.log(`pass=${pass} fail=${fail}`);
if (fail > 0) process.exit(1);
