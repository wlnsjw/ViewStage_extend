/**
 * 展台（摄像头）分辨率策略（纯函数，设置页 / OOBE / 摄像头共用）。
 *
 * adaptive：根据摄像头能力上限与当前显示区域自动挑一个常用档位，
 *           优先不超过「窗口物理像素」的最高分辨率；画面太小或没有候选时
 *           退到摄像头默认/最高常用档位，避免强行请求不支持的规格。
 * fixed：沿用用户明确选择的 cameraWidth × cameraHeight。
 */

export const CAMERA_COMMON_RESOLUTIONS = Object.freeze([
    Object.freeze({ w: 640, h: 480, label: '640 x 480 (VGA)', aspectRatio: '4:3' }),
    Object.freeze({ w: 800, h: 600, label: '800 x 600 (SVGA)', aspectRatio: '4:3' }),
    Object.freeze({ w: 1280, h: 720, label: '1280 x 720 (720p)', aspectRatio: '16:9' }),
    Object.freeze({ w: 1280, h: 960, label: '1280 x 960', aspectRatio: '4:3' }),
    Object.freeze({ w: 1600, h: 1200, label: '1600 x 1200', aspectRatio: '4:3' }),
    Object.freeze({ w: 1920, h: 1080, label: '1920 x 1080 (1080p)', aspectRatio: '16:9' }),
    Object.freeze({ w: 2560, h: 1440, label: '2560 x 1440 (2K)', aspectRatio: '16:9' }),
    Object.freeze({ w: 3840, h: 2160, label: '3840 x 2160 (4K)', aspectRatio: '16:9' })
]);

export function normalizeCameraResolutionMode(mode) {
    return mode === 'fixed' ? 'fixed' : 'adaptive';
}

/** 返回当前摄像头能力可用的常用档位（去重、从高到低），最后可附带能力上限。 */
export function availableCameraResolutions(capabilities, options = {}) {
    const maxW = Math.max(0, Number(capabilities?.width?.max) || 0);
    const maxH = Math.max(0, Number(capabilities?.height?.max) || 0);
    const common = Array.isArray(options.common) ? options.common : CAMERA_COMMON_RESOLUTIONS;
    const out = [];
    const seen = new Set();
    const add = (w, h, label, extra = {}) => {
        if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return;
        if (maxW && w > maxW) return;
        if (maxH && h > maxH) return;
        const key = `${Math.round(w)}x${Math.round(h)}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ w: Math.round(w), h: Math.round(h), label: label || `${Math.round(w)} x ${Math.round(h)}`, ...extra });
    };
    for (const r of common) add(r.w, r.h, r.label, { actual: true, aspectRatio: r.aspectRatio });
    if (options.includeMax !== false && maxW && maxH) {
        const suffix = options.maxLabel ? ` (${options.maxLabel})` : ' (Max)';
        add(maxW, maxH, `${maxW} x ${maxH}${suffix}`, { actual: true });
    }
    return out.sort((a, b) => (b.w * b.h) - (a.w * a.h));
}

/**
 * 自适应档位选择。
 * @param {object} input
 * @param {number} input.maxWidth 摄像头能力 width.max
 * @param {number} input.maxHeight 摄像头能力 height.max
 * @param {number} [input.viewportWidth] 窗口/画面的 CSS 像素宽
 * @param {number} [input.viewportHeight] 窗口/画面的 CSS 像素高
 * @param {number} [input.devicePixelRatio] 显示缩放
 * @returns {{w:number,h:number,label:string}|null}
 */
export function chooseAdaptiveCameraResolution(input = {}) {
    const maxW = Math.max(0, Number(input.maxWidth) || 0);
    const maxH = Math.max(0, Number(input.maxHeight) || 0);
    if (!maxW || !maxH) return null;
    const candidates = availableCameraResolutions(
        { width: { max: maxW }, height: { max: maxH } },
        { includeMax: false }
    );
    if (!candidates.length) return null;

    const vw = Math.max(0, Number(input.viewportWidth) || 0);
    const vh = Math.max(0, Number(input.viewportHeight) || 0);
    const rawDpr = Number(input.devicePixelRatio) || 1;
    // DPR 可能随系统动态变化；只用于估计清晰度需求，夹在 1~2 避免平板/缩放异常值。
    const dpr = Math.min(2, Math.max(1, rawDpr));
    const targetPixels = vw > 0 && vh > 0 ? vw * vh * dpr * dpr : 0;

    if (targetPixels > 0) {
        const within = candidates.filter(r => r.w * r.h <= targetPixels * 1.03);
        if (within.length) {
            // within 已从大到小排序：最高且不超过显示需求的一档。
            return within[0];
        }
        // 没有一档在目标范围内：选最低常用档位，避免把 480p 摄像头推到不可用规格。
        return candidates[candidates.length - 1];
    }
    // 没有窗口信息（例如很小的 OOBE 预览）：使用摄像头支持的最高常用档位。
    return candidates[0];
}
