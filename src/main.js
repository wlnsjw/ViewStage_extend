/**
 * ViewStage 主逻辑 —— 摄像头及展台应用核心
 * 架构: 图像层(img) + 批注层(canvas)，批注系统含笔画记录/压缩/撤销，图像处理由Rust后端并行
 * 性能: RAF批量绘制减少重绘；Blob URL替代Data URL节省内存
 */

import './modules/canvas/batch-draw.js';
import ThemeManager from './themes/theme.js';
import {
    history_execute_command,
    DrawCommand,
    ClearCommand,
    SnapshotCommand,
    history_validate_undo,
    history_handle_undo,
    history_validate_redo,
    history_handle_redo,
    history_delete_all,
    history_validate_compact,
    history_fetch_undo_stack,
    history_fetch_commands_to_compact,
    history_format_compact,
    MAX_HISTORY_STEPS
} from './modules/history.js';
import { DocLoader } from './modules/pdf/document_loader.js';
import { InputSource, DragTapSource, PinchZoomSource, PinchZoomSourceV2, ZoomWallDamper, TOLERANCE } from './modules/gesture/index.js';
import { touch_pinch_allowed, touch_pointer_down_action, touch_is_region_owner } from './modules/gesture/touch-intent.js';
import { CameraManager, camera_format_blob_to_data_url } from './modules/camera/camera.js';
import { resetContextState, updateContextState } from './modules/canvas/context-state.js';
import { renderStrokesToContext, getPenEffectMode } from './modules/canvas/stroke-renderer.js';
import { createHistoryCompactor } from './modules/canvas/history-compactor.js';
import { build_lasso_erase_stroke, polygon_area } from './modules/canvas/region-erase.js';
import { createSessionStore, SESSION_PLACEHOLDER } from './modules/session/session-store.js';
import {
    normalizeStageRotation,
    calcStageImageFit,
    unrotateStagePoint,
    rotatedRectBounds
} from './modules/canvas/stage-geometry.js';
import { normalizeCameraResolutionMode } from './modules/camera/camera-resolution.js';

const sessionStore = createSessionStore();
window.__sessionStore = sessionStore;

// === 全局变量 ===
let last_canvas_transform = { x: null, y: null, scale: null };
let currentAnimationId = null;
let pending_transform = null;
let transform_raf_id = null;
let wheel_smooth_timer_id = null;
let zoom_complete_timer_id = null;   // 双指缩放结束后延迟批量更新 tile 的定时器


/** 标记缩放进行中，重置延迟批量更新定时器（缩放期间跳过 tile/overlay 逐帧更新） */
function main_set_zooming() {
    if (!state.isZooming) {
        state.isZooming = true;
        // 缩放开始，隐藏 overlay 释放 GPU 合成层
        if (window.batchDrawManager) window.batchDrawManager.hide_overlay();
    }
    if (zoom_complete_timer_id !== null) clearTimeout(zoom_complete_timer_id);
    zoom_complete_timer_id = setTimeout(() => {
        zoom_complete_timer_id = null;
        state.isZooming = false;
        // 缩放结束，恢复 overlay
        if (window.batchDrawManager) window.batchDrawManager.show_overlay();
        // 延迟 tile 重建到浏览器空闲时，避免最后一帧 jank
        const doTileUpdate = () => {
            if (window.tileRenderer) {
                window.tileRenderer.update_visible_tile_dpr(state.scale, false, true);
            }
            if (window.batchDrawManager) {
                window.batchDrawManager.update_overlay_dpr(state.scale);
            }
        };
        if (window.requestIdleCallback) {
            window.requestIdleCallback(doTileUpdate, { timeout: 500 });
        } else {
            doTileUpdate();
        }
    }, 300);
}

/** 取消缩放延迟更新（缩放结束时立即更新） */
function main_cancel_zoom_debounce() {
    if (zoom_complete_timer_id !== null) {
        clearTimeout(zoom_complete_timer_id);
        zoom_complete_timer_id = null;
    }
    state.isZooming = false;
    // 立即恢复 overlay
    if (window.batchDrawManager) window.batchDrawManager.show_overlay();
}

/** 取消缓动动画，移除 CSS transition，防止与新手势冲突 */
function main_cancel_smooth_transform() {
    if (currentAnimationId !== null) {
        clearTimeout(currentAnimationId);
        currentAnimationId = null;
    }
    dom.canvasWrapper.classList.remove('smooth-transform');
    dom.canvasWrapper.style.transitionDuration = '';
    main_cancel_momentum();
}

/** 取消等待中的 transform rAF，防止缩放结束后旧值覆盖新位置 */
function main_cancel_pending_transform() {
    if (transform_raf_id !== null) {
        cancelAnimationFrame(transform_raf_id);
        transform_raf_id = null;
    }
    pending_transform = null;
}

function main_update_transform_schedule(x, y, scale) {
    if (!pending_transform) {
        pending_transform = { x: 0, y: 0, scale: 1 };
    }
    pending_transform.x = x;
    pending_transform.y = y;
    pending_transform.scale = scale;
    
    if (transform_raf_id === null) {
        transform_raf_id = requestAnimationFrame(() => {
            if (pending_transform) {
                const pt = pending_transform;
                dom.canvasWrapper.style.transform = `translate3d(${pt.x}px, ${pt.y}px, 0) scale(${pt.scale})`;
                last_canvas_transform.x = pt.x;
                last_canvas_transform.y = pt.y;
                last_canvas_transform.scale = pt.scale;
                // 缩放进行中时跳过 tile/overlay 更新，由缩放结束定时器统一处理
                if (!state.isZooming) {
                    if (window.tileRenderer) {
                        window.tileRenderer.cancel_idle_shrink();
                        window.tileRenderer.update_visible_tile_dpr(pt.scale);
                    }
                    if (window.batchDrawManager) {
                        window.batchDrawManager.update_overlay_dpr(pt.scale);
                    }
                }
            }
            transform_raf_id = null;
        });
    }
}

// ===== 惯性系统（动量/平滑减速）=====

/** 取消惯性动画 */
function main_cancel_momentum() {
    if (state._momentumRaf !== null) {
        cancelAnimationFrame(state._momentumRaf);
        state._momentumRaf = null;
    }
}

/**
 * 启动惯性动画
 * @param {'xy'|'xyv'} mode - 'xy': 仅平移动量，'xyv': 平移+缩放动量
 */
function main_start_momentum(mode = 'xy') {
    if (!DRAW_CONFIG.momentumEnabled) return;
    main_cancel_smooth_transform();
    if (state._momentumRaf !== null) return;
    state._momentumRaf = requestAnimationFrame(() => main_momentum_tick(mode));
}

const MOMENTUM_FRICTION_BASE = 0.65; // 基础摩擦（低速 ≈ 急停）
const MOMENTUM_FRICTION_MAX = 0.85;  // 极速时摩擦（再快也不会低于此值）
const MOMENTUM_SPEED_SMOOTH = 8;     // 速度特征尺度（px/帧），控制阻力随速度下降的快慢
const MOMENTUM_STOP_THRESHOLD = 0.5; // 速度低于此值停止

function main_calc_adaptive_friction(speed) {
    // 速度越高阻力越小：高速 → 接近 1.0（几乎无衰减），低速 → 接近 BASE（快速停止）
    return MOMENTUM_FRICTION_MAX - (MOMENTUM_FRICTION_MAX - MOMENTUM_FRICTION_BASE) * Math.exp(-speed / MOMENTUM_SPEED_SMOOTH);
}

function main_momentum_tick(mode) {
    let vx = state._gestureVx;
    let vy = state._gestureVy;

    const speed = Math.sqrt(vx * vx + vy * vy);
    const friction = main_calc_adaptive_friction(speed);

    // 应用自适应摩擦衰减
    vx *= friction;
    vy *= friction;
    state._gestureVx = vx;
    state._gestureVy = vy;

    // 应用速度到画布位置
    const prevX = state.canvasX;
    const prevY = state.canvasY;
    state.canvasX += vx;
    state.canvasY += vy;

    // 边界钳制
    main_update_move_bound();
    main_update_canvas_position();

    // 边界碰撞处理：速度归零（防止贴边滑行）
    if (state.canvasX === prevX && vx !== 0) {
        state._gestureVx = 0;
        vx = 0;
    }
    if (state.canvasY === prevY && vy !== 0) {
        state._gestureVy = 0;
        vy = 0;
    }

    // 更新渲染
    main_update_canvas_transform();

    if (Math.abs(vx) > MOMENTUM_STOP_THRESHOLD || Math.abs(vy) > MOMENTUM_STOP_THRESHOLD) {
        state._momentumRaf = requestAnimationFrame(() => main_momentum_tick(mode));
    } else {
        state._momentumRaf = null;
        // 速度归零后做一次缓动到位
        main_update_canvas_transform_smooth(state.canvasX, state.canvasY, state.scale, 150);
    }
}

/** 在 touchmove 中更新速度追踪（每次调用记录当前帧速度） */
function main_update_gesture_velocity(isTwoFinger) {
    const dx = state.canvasX - state._lastCanvasX;
    const dy = state.canvasY - state._lastCanvasY;

    // EMA 平滑：两指用较大惯性（0.4），单指用较小（0.6）
    const alpha = isTwoFinger ? 0.4 : 0.6;
    state._gestureVx = state._gestureVx * (1 - alpha) + dx * alpha;
    state._gestureVy = state._gestureVy * (1 - alpha) + dy * alpha;

    state._lastCanvasX = state.canvasX;
    state._lastCanvasY = state.canvasY;
}

// === PDF.js 配置 ===
function main_init_pdfjs() {
    return DocLoader.init_pdfjs();
}

async function main_wait_pdfjs(maxWait = 5000) {
    return DocLoader.wait_pdfjs(maxWait);
}

// === 全局配置 ===

const DRAW_CONFIG = {
    penColor: null,
    penWidth: 5,
    penSizePresets: [2, 5, 10, 15, 21],
    eraserSize: 15,
    eraserSizePresets: [5, 15, 25, 38, 50],
    eraserSpeedEnabled: false,
    eraserSpeedMinSize: 5,
    eraserSpeedMaxSize: 120,
    eraserSpeedFactor: 0.3,
    palmEraserEnabled: false,
    palmEraserSize: 60,
    momentumEnabled: false,
    pinchZoomV2: true,
    minScale: 0.5,
    maxScale: 3,
    maxScaleImage: 4,
    canvasFill2x: false,
    canvasW: 1000,
    canvasH: 600,
    screenW: 0,
    screenH: 0,
    dprLimit: 2,
    dpr: 1,
    dynamicDprEnabled: true,
    dprMin: 1,
    dprMax: 4,
    dprStep: 0.25,
    imageSmoothingQuality: 'high',
    baseDpr: window.devicePixelRatio || 1,
    canvasBgColor: '#2a2a2a',
    penColors: [
        '#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4',
        '#3b82f6', '#6366f1', '#a855f7', '#ec4899', '#f43f5e',
        '#14b8a6', '#64748b', '#1e293b', '#000000', '#ffffff'
    ],
    penSmoothness: 0.8,
    penEffectMode: 'limited',
    penMinWidthRatio: 0.4,
    gestureFrameDelta: 60
};

// 选中第一号颜色作为默认笔色
if (DRAW_CONFIG.penColor === null && DRAW_CONFIG.penColors.length > 0) {
    DRAW_CONFIG.penColor = DRAW_CONFIG.penColors[0];
}

// 将配置暴露到全局，供 batch-draw.js 使用
window.DRAW_CONFIG = DRAW_CONFIG;

// 应用 DPR 限制（0=自动无限制）
function main_calc_capped_dpr(rawDpr, limit) {
    return limit > 0 ? Math.min(rawDpr, limit) : rawDpr;
}
window.main_calc_capped_dpr = main_calc_capped_dpr;

function main_fetch_safe_scale() {
    return Math.max(0.001, state.scale || 1);
}
window.main_fetch_safe_scale = main_fetch_safe_scale;

// ===== 屏幕坐标 → 基准画布坐标 =====
//
// canvas-wrapper：屏幕 = 容器原点 + canvasX/Y + 基准点 × state.scale。
// canvas-rotator：把图片与全部批注图层一起绕画布中心旋转，图片不再单独缩放。
// 输入时先还原 wrapper 的平移/缩放，再绕中心反向旋转；这样斜着/倒着拿笔，
// 落笔位置仍精确落在基准坐标系里，显示端由同一个旋转矩阵转回去。
function main_get_input_container_rect() {
    const container = dom.canvasContainer || (dom.canvasWrapper && dom.canvasWrapper.parentElement);
    if (container) return container.getBoundingClientRect();
    return { left: 0, top: 0, width: DRAW_CONFIG.screenW, height: DRAW_CONFIG.screenH };
}
window.main_get_input_container_rect = main_get_input_container_rect;

/** 屏幕坐标 → 画布逻辑坐标（批注坐标系） */
function main_client_to_canvas(clientX, clientY) {
    const rect = main_get_input_container_rect();
    const rotation = main_fetch_active_rotation();
    return unrotateStagePoint(
        (clientX - rect.left - state.canvasX) / main_fetch_safe_scale(),
        (clientY - rect.top - state.canvasY) / main_fetch_safe_scale(),
        DRAW_CONFIG.canvasW / 2,
        DRAW_CONFIG.canvasH / 2,
        rotation
    );
}
window.main_client_to_canvas = main_client_to_canvas;

/** 当前主画面实际生效的旋转角（摄像头用预览角度，图片用该图自己的角度）。 */
function main_fetch_active_rotation() {
    if (state.isCameraOpen) return normalizeStageRotation(state.cameraRotation || 0);
    const idx = state.currentImageIndex;
    if (idx >= 0 && idx < state.imageList.length) {
        return normalizeStageRotation(state.imageList[idx]?.rotation || 0);
    }
    return 0;
}
window.main_fetch_active_rotation = main_fetch_active_rotation;

/** 同步旋转轴：整个画面层（底图 + 永久批注层 + 预览 SVG）共用。 */
function main_update_scene_rotation() {
    const rotator = dom.canvasRotator;
    if (rotator) {
        const rotation = main_fetch_active_rotation();
        rotator.style.transformOrigin = 'center center';
        rotator.style.transform = rotation ? `rotate(${rotation}deg)` : '';
        rotator.dataset.rotation = String(rotation);
    }
    // 实时批注 overlay 在容器上，由它自己同步旋转；通知下次 flush 重设矩阵。
    if (window.batchDrawManager) window.batchDrawManager._overlayTransformRotation = null;
}
window.main_update_scene_rotation = main_update_scene_rotation;

/** 屏幕坐标 → canvas-wrapper 用户坐标（叠加层组件用，缩放由 wrapper 自己承担） */
function main_client_to_wrapper_local(clientX, clientY) {
    const rect = main_get_input_container_rect();
    return {
        x: clientX - rect.left - state.canvasX,
        y: clientY - rect.top - state.canvasY,
    };
}
window.main_client_to_wrapper_local = main_client_to_wrapper_local;

// === 钢笔笔锋效果管理器 ===
// 使用曲面细分算法，根据速度和压感动态调整线宽
// 效果分级: full(完整) | limited(限制) | off(关闭)

class RealPenManager {
    constructor() {
        this.tessellator = null;
        this.cached_tessellated = new WeakMap();
    }

    init_tessellator() {
        if (!this.tessellator && window.penTessellator) {
            this.tessellator = window.penTessellator;
        }
    }
    
    reset() {
        this.cached_tessellated = new WeakMap();
        this.init_tessellator();
    }
    
    update_position(x, y, timestamp) {
        return 0;
    }
    
    build_tessellated_stroke(stroke, mode = null) {
        this.init_tessellator();
        if (!this.tessellator) return null;
        
        const effect_mode = mode || DRAW_CONFIG.penEffectMode || 'off';
        if (effect_mode === 'off') return null;
        
        if (this.cached_tessellated.has(stroke)) {
            return this.cached_tessellated.get(stroke);
        }
        
        const points = stroke.points;
        const base_width = stroke.lineWidth || DRAW_CONFIG.penWidth;
        const color = stroke.color || DRAW_CONFIG.penColor;
        const storedWidths = stroke.storedWidths;
        
        if (!points || points.length < 1) return null;

        // 有存储宽度时：直接构建 segments，绕过 tessellator 的速度重算
        // 存储宽度来自 batch-draw 的实时计算（含真实指针时序），确保与预览完全一致
        if (storedWidths && storedWidths.length === points.length) {
            const raw = [{ x: points[0].fromX, y: points[0].fromY }];
            for (let i = 0; i < points.length; i++) {
                raw.push({ x: points[i].toX, y: points[i].toY });
            }
            if (raw.length < 2) return null;

            const segments = [];
            for (let i = 0; i < storedWidths.length; i++) {
                segments.push({
                    x1: raw[i].x, y1: raw[i].y,
                    x2: raw[i + 1].x, y2: raw[i + 1].y,
                    line_width: storedWidths[i]
                });
            }

            const result = { segments, color };
            if (result) {
                this.cached_tessellated.set(stroke, result);
            }
            return result;
        }

        // 无存储宽度：走标准 tessellator 速度重算路径
        const raw = [{ x: points[0].fromX, y: points[0].fromY }];
        for (let i = 0; i < points.length; i++) {
            raw.push({ x: points[i].toX, y: points[i].toY });
        }
        if (raw.length < 2) return null;

        const filtered = [raw[0]];
        for (let i = 1; i < raw.length; i++) {
            const prev = filtered[filtered.length - 1];
            const curr = raw[i];
            const dx = curr.x - prev.x;
            const dy = curr.y - prev.y;
            if (dx * dx + dy * dy >= 1) {
                filtered.push(curr);
            }
        }
        if (filtered.length < 2) return null;

        const input_points = filtered;
        if (input_points.length < 2) return null;

        // limited 模式回退：使用常量宽度，不经过速度重算
        if (effect_mode === 'limited') {
            const segments = [];
            for (let i = 0; i < input_points.length - 1; i++) {
                segments.push({
                    x1: input_points[i].x, y1: input_points[i].y,
                    x2: input_points[i + 1].x, y2: input_points[i + 1].y,
                    line_width: base_width
                });
            }
            if (segments.length > 0) {
                const result = { segments, color };
                this.cached_tessellated.set(stroke, result);
                return result;
            }
            return null;
        }

        const stroke_data = [];
        for (let i = 0; i < input_points.length; i++) {
            if (i === 0) {
                stroke_data.push({ fromX: input_points[i].x, fromY: input_points[i].y, toX: input_points[i].x, toY: input_points[i].y });
            } else {
                const prev = input_points[i - 1];
                stroke_data.push({ fromX: prev.x, fromY: prev.y, toX: input_points[i].x, toY: input_points[i].y });
            }
        }

        const result = this.tessellator.tessellator_build_stroke_from_stroke_data(
            { points: stroke_data, lineWidth: base_width, color },
            { density: 1, noStartTaper: stroke.noStartTaper }
        );
        
        if (result) {
            this.cached_tessellated.set(stroke, result);
        }
        return result;
    }

    render_tessellated_stroke(ctx, tessellated_stroke, scaleRatio = 1) {
        this.init_tessellator();
        if (!this.tessellator || !tessellated_stroke) return false;
        
        this.tessellator.tessellator_render_stroke(ctx, tessellated_stroke, scaleRatio);
        return true;
    }
    
    invalidate_cache() {
        this.cached_tessellated = new WeakMap();
    }
}

const realPenManager = new RealPenManager();

function main_stroke_clone(strokes, deep = false) {
    if (!strokes || strokes.length === 0) return [];
    if (deep) {
        return strokes.map(stroke => ({
            type: stroke.type,
            points: stroke.points ? stroke.points.map(p => ({ ...p })) : [],
            color: stroke.color,
            lineWidth: stroke.lineWidth,
            eraserSize: stroke.eraserSize,
            eraserSizeRaw: stroke.eraserSizeRaw,
            scale: stroke.scale,
            bounds: stroke.bounds ? { ...stroke.bounds } : undefined,
            variableWidths: stroke.variableWidths ? [...stroke.variableWidths] : null,
            storedWidths: stroke.storedWidths ? [...stroke.storedWidths] : undefined,
            noStartTaper: stroke.noStartTaper,
            savedStrokeHistory: stroke.savedStrokeHistory ? main_stroke_clone(stroke.savedStrokeHistory, true) : undefined,
            savedBaseImageURL: stroke.savedBaseImageURL
        }));
    }
    return strokes.map(stroke => ({
        type: stroke.type,
        points: stroke.points,
        color: stroke.color,
        lineWidth: stroke.lineWidth,
        eraserSize: stroke.eraserSize,
        eraserSizeRaw: stroke.eraserSizeRaw,
        scale: stroke.scale,
        bounds: stroke.bounds,
        variableWidths: stroke.variableWidths,
        storedWidths: stroke.storedWidths,
        noStartTaper: stroke.noStartTaper,
        savedStrokeHistory: stroke.savedStrokeHistory,
        savedBaseImageURL: stroke.savedBaseImageURL
    }));
}

function main_main_stroke_clone_deep(strokes) {
    return main_stroke_clone(strokes, true);
}

// StrokeQuadTree —— 四叉树空间索引，用于快速查找与脏区域相交的笔画
class StrokeQuadTree {
    constructor(boundary, capacity = 8, maxDepth = 6, depth = 0) {
        this.boundary = boundary;
        this.capacity = capacity;
        this.maxDepth = maxDepth;
        this.depth = depth;
        this.strokes = [];
        this.children = null;
    }
    
    insert(stroke) {
        if (!stroke.bounds) return false;
        
        if (!this.intersects(stroke.bounds)) return false;
        
        if (this.children) {
            return this.insert_to_children(stroke);
        }
        
        this.strokes.push(stroke);
        
        if (this.strokes.length > this.capacity && this.depth < this.maxDepth) {
            this.subdivide();
        }
        
        return true;
    }
    
    insert_to_children(stroke) {
        let inserted = false;
        for (const child of this.children) {
            if (child.insert(stroke)) {
                inserted = true;
            }
        }
        return inserted;
    }
    
    subdivide() {
        const { x, y, width, height } = this.boundary;
        const hw = width / 2;
        const hh = height / 2;
        
        this.children = [
            new StrokeQuadTree({ x, y, width: hw, height: hh }, this.capacity, this.maxDepth, this.depth + 1),
            new StrokeQuadTree({ x: x + hw, y, width: hw, height: hh }, this.capacity, this.maxDepth, this.depth + 1),
            new StrokeQuadTree({ x, y: y + hh, width: hw, height: hh }, this.capacity, this.maxDepth, this.depth + 1),
            new StrokeQuadTree({ x: x + hw, y: y + hh, width: hw, height: hh }, this.capacity, this.maxDepth, this.depth + 1)
        ];
        
        for (const stroke of this.strokes) {
            this.insert_to_children(stroke);
        }
        this.strokes = [];
    }
    
    query(range, found = new Set()) {
        if (!this.intersects(range)) return found;
        
        for (const stroke of this.strokes) {
            if (this.stroke_intersects(stroke, range)) {
                found.add(stroke);
            }
        }
        
        if (this.children) {
            for (const child of this.children) {
                child.query(range, found);
            }
        }
        
        return found;
    }
    
    intersects(bounds) {
        const padding = 5;
        const bMinX = bounds.minX != null ? bounds.minX : bounds.x;
        const bMaxX = bounds.maxX != null ? bounds.maxX : bounds.x + bounds.width;
        const bMinY = bounds.minY != null ? bounds.minY : bounds.y;
        const bMaxY = bounds.maxY != null ? bounds.maxY : bounds.y + bounds.height;
        return !(bMaxX + padding < this.boundary.x ||
                 bMinX - padding > this.boundary.x + this.boundary.width ||
                 bMaxY + padding < this.boundary.y ||
                 bMinY - padding > this.boundary.y + this.boundary.height);
    }
    
    stroke_intersects(stroke, range) {
        if (!stroke.bounds) return true;
        const padding = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5);
        return !(stroke.bounds.maxX + padding < range.x ||
                 stroke.bounds.minX - padding > range.x + range.width ||
                 stroke.bounds.maxY + padding < range.y ||
                 stroke.bounds.minY - padding > range.y + range.height);
    }
    
    clear() {
        this.strokes = [];
        this.children = null;
    }
    
    build(strokes) {
        this.clear();
        for (const stroke of strokes) {
            this.insert(stroke);
        }
    }
}

// 全局四叉树索引
let strokeQuadTree = null;

// === 全局状态 ===

let state = {
    drawMode: 'move',
    isDrawing: false,
    isDragging: false,
    isScaling: false,
    isZooming: false,         // 双指缩放进行中，用于延迟 tile/overlay 更新
    canvasX: 0,
    canvasY: 0,
    scale: 1,
    lastX: 0,
    lastY: 0,
    cameraViewState: {
        scale: 1,
        canvasX: 0,
        canvasY: 0,
        strokeHistory: [],
        baseImageURL: null
    },
    startDragX: 0,
    startDragY: 0,
    _pinchResidualDrag: false,
    _pinchResidualDragFingerId: null,
    startScale: 1,
    startDistanceSq: 0,
    startScaleX: 0,
    startScaleY: 0,
    startCanvasX: 0,
    startCanvasY: 0,
    startFinger0CX: 0,
    startFinger0CY: 0,

    // 惯性（动量）系统
    _gestureVx: 0,
    _gestureVy: 0,
    _lastCanvasX: 0,
    _lastCanvasY: 0,
    _momentumRaf: null,

    // 缩放边界阻尼器（pinch 开始时创建/重置，见 ZoomWallDamper）
    _zoomDamper: null,

    strokeHistory: [],
    baseImageURL: null,
    baseImageObj: null,
    baseImageLoadId: 0,
    currentStroke: null,
    moveBound: {
        minX: 0, maxX: 0,
        minY: 0, maxY: 0
    },
    cameraStream: null,
    isCameraOpen: false,
    isCameraReady: false,
    cameraAvailable: true,
    isMirrored: false,
    cameraRotation: 0,
    camera_brightness: 10,
    camera_contrast: 1.4,
    useFrontCamera: false,
    defaultCameraId: null,
    cameraWidth: null,
    cameraHeight: null,
    phoneCameraActive: false,
    phoneCameraReady: false,
    wasCameraOpenBeforeMinimize: false,
    currentImage: null,
    imageList: [],
    currentImageIndex: -1,
    currentImageRotation: 0,
    fileList: [],
    currentFolderIndex: -1,
    currentFolderPageIndex: -1,
    pdfDocuments: new Map(),
    loadedPages: new Set(),
    currentPressure: 0.5,
    currentVelocity: 0,
    isPalmErasing: false,
    savedDrawMode: null,
    palmEraserSize: 60,
    // 展台分辨率：新装和升级后默认自适应，固定档位仍可在设置中选择。
    cameraResolutionMode: 'adaptive',
    cameraActualWidth: 0,
    cameraActualHeight: 0,
    // 触屏批注按 pointerId 独立：每根手指一笔，各自拥有笔画与预览 batcher。
    _drawLanes: new Map(),
    _drawSessionLanes: [],
    _regionPointerId: null,
    _drawFinalizing: false
};

const MAX_PDF_CACHE = 10;

// === 源ID管理系统 ===
// 统一管理所有源（摄像头、图片、文档）的缩放和批注数据

let sourceIdCounters = {
    pic: 0,
    doc: 0
};

function main_calculate_md5(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const original_len = data.length;
    const padded_len = (((original_len + 8) >> 6) + 1) << 6;
    const buffer = new Uint8Array(padded_len);
    buffer.set(data);
    buffer[original_len] = 0x80;

    const bit_len = original_len * 8;
    for (let i = 0; i < 8; i++) {
        buffer[padded_len - 8 + i] = Math.floor(bit_len / Math.pow(256, i)) & 0xff;
    }

    const shifts = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
    ];
    const table = Array.from({ length: 64 }, (_, i) =>
        Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0
    );

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;

    const add32 = (a, b) => (a + b) >>> 0;
    const left_rotate = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;

    for (let offset = 0; offset < padded_len; offset += 64) {
        const m = new Uint32Array(16);
        for (let i = 0; i < 16; i++) {
            const j = offset + i * 4;
            m[i] = (buffer[j] | (buffer[j + 1] << 8) | (buffer[j + 2] << 16) | (buffer[j + 3] << 24)) >>> 0;
        }

        let a = a0;
        let b = b0;
        let c = c0;
        let d = d0;

        for (let i = 0; i < 64; i++) {
            let f;
            let g;
            if (i < 16) {
                f = (b & c) | (~b & d);
                g = i;
            } else if (i < 32) {
                f = (d & b) | (~d & c);
                g = (5 * i + 1) % 16;
            } else if (i < 48) {
                f = b ^ c ^ d;
                g = (3 * i + 5) % 16;
            } else {
                f = c ^ (b | ~d);
                g = (7 * i) % 16;
            }
            const tmp = d;
            d = c;
            c = b;
            b = add32(b, left_rotate(add32(add32(a, f >>> 0), add32(table[i], m[g])), shifts[i]));
            a = tmp;
        }

        a0 = add32(a0, a);
        b0 = add32(b0, b);
        c0 = add32(c0, c);
        d0 = add32(d0, d);
    }

    const word_to_hex = (word) => {
        let out = '';
        for (let i = 0; i < 4; i++) {
            out += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
        }
        return out;
    };

    return word_to_hex(a0) + word_to_hex(b0) + word_to_hex(c0) + word_to_hex(d0);
}

let currentSourceId = null;

let sourceDataStore = {};

const MAX_SOURCE_CACHE = 50;

// 生成源ID
function main_create_source_id(type, pageIndex = null) {
    if (type === 'cam') {
        return 'cam';
    } else if (type === 'pic') {
        sourceIdCounters.pic++;
        return `pic-${sourceIdCounters.pic}`;
    } else if (type === 'doc') {
        if (pageIndex !== null && pageIndex !== undefined) {
            return `doc-${sourceIdCounters.doc}-${pageIndex}`;
        } else {
            console.error('[错误] main_create_source_id: 文档类型必须提供pageIndex参数');
            sourceIdCounters.doc++;
            return `doc-${sourceIdCounters.doc}-unknown`;
        }
    }
    
    console.error(`[错误] main_create_source_id: 未知的类型参数: ${type}`);
    return `unknown-${Date.now()}`;
}

// 运行时只为「当前源」保留完整批注；其他图的完整数据在会话数据库中。
// 这里只记轻量视角信息，绝不再深拷贝 strokeHistory（原实现超过 50 张会静默丢批注）。
function main_save_current_source_data() {
    if (!currentSourceId) return;
    sourceDataStore[currentSourceId] = {
        scale: state.scale,
        canvasX: state.canvasX,
        canvasY: state.canvasY,
        timestamp: Date.now()
    };
    console.log(`[源管理] 保存视角: ${currentSourceId}, 缩放: ${state.scale.toFixed(2)}, 当前笔画: ${state.strokeHistory.length}`);
}

// 加载指定源：批注来自图条目（切图前已持久化并暂存到 entry），而不是全局旧缓存。
function main_load_source_data(sourceId) {
    if (!sourceId) return;
    const data = sourceDataStore[sourceId];
    const entry = state.imageList.find(e => e && e.sourceId === sourceId);
    state.baseImageURL = null;
    state.baseImageObj = null;
    state.baseImageLoadId = (state.baseImageLoadId || 0) + 1;
    history_delete_all();
    if (entry) {
        const vs = entry._restoreView || {};
        state.scale = Number(vs.scale) > 0 ? Number(vs.scale) : main_default_scale();
        state.canvasX = Number.isFinite(vs.canvasX) ? vs.canvasX : -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2;
        state.canvasY = Number.isFinite(vs.canvasY) ? vs.canvasY : -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2;
        // 每个 Image 条目直接持有自己的恢复数据；还原一次后仍保留引用，切回不丢。
        state.strokeHistory = main_main_stroke_clone_deep(entry._restoreStrokes || []);
        state.baseImageURL = null;
    } else if (data) {
        state.scale = data.scale || main_default_scale();
        state.canvasX = data.canvasX ?? -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2;
        state.canvasY = data.canvasY ?? -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2;
        // cam / doc 由各自模块管理；这里不保留其它图片的完整批注
        if (sourceId === 'cam') state.strokeHistory = [];
        else state.strokeHistory = [];
    } else {
        state.scale = main_default_scale();
        state.canvasX = -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2;
        state.canvasY = -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2;
        state.strokeHistory = [];
    }
    currentSourceId = sourceId;
}

/** 把当前图片写成会话数据库的新版本，并在写完后真正从内存释放原图。 */
async function main_session_flush_current(options = {}) {
    if (!sessionStore.ready || (state.isCameraOpen && !options.force)) return null;
    const entry = options.entry || (state.currentImageIndex >= 0 ? state.imageList[state.currentImageIndex] : null);
    if (!entry || !state.currentImage) return null;
    const img = state.currentImage;
    const rot = main_normalize_rotation(entry.rotation || 0);
    const fit = main_calc_image_fit(img.naturalWidth || img.width, img.naturalHeight || img.height, rot);
    const geometry = {
        canvasW: DRAW_CONFIG.canvasW, canvasH: DRAW_CONFIG.canvasH,
        drawX: fit.drawX, drawY: fit.drawY, drawW: fit.drawW, drawH: fit.drawH
    };
    const viewState = { scale: state.scale, canvasX: state.canvasX, canvasY: state.canvasY };
    entry._canvasW = geometry.canvasW; entry._canvasH = geometry.canvasH;
    entry._drawX = geometry.drawX; entry._drawY = geometry.drawY;
    entry._drawW = geometry.drawW; entry._drawH = geometry.drawH;
    try {
        const meta = await sessionStore.saveEntry(entry, {
            strokes: state.strokeHistory,
            viewState, geometry, entries: state.imageList
        });
        // 写数据库成功后缩略图换成小型 PNG/JPEG dataURL，侧栏不再依赖整张原图的 blob。
        if (meta && entry.full) {
            try { entry.thumbnail = await sessionStore.makeThumbnail(entry.full); } catch (_) {}
        }
        // 存完后记录恢复数据，之后这个 entry 即使 full 已释放也可以从数据库读取原图 + 完整批注。
        entry._restoreStrokes = state.strokeHistory;
        entry._restoreView = viewState;
        entry._released = false;
        if (options.release !== false) {
            sessionStore.releaseEntry(entry);
            if (options.clearImage) state.currentImage = null;
        }
        try {
            const persisted = await window.getSettings?.();
            await sessionStore.writeSettingsSnapshot((persisted && persisted.settings) || {}, {
                penColor: DRAW_CONFIG.penColor,
                penColors: DRAW_CONFIG.penColors,
                penWidth: DRAW_CONFIG.penWidth,
                eraserSize: DRAW_CONFIG.eraserSize,
                penSizePresets: DRAW_CONFIG.penSizePresets,
                eraserSizePresets: DRAW_CONFIG.eraserSizePresets,
                note: '画笔颜色/粗细/橡皮/预设仅本次运行有效，不写入 config.json'
            });
        } catch (_) {}
        return meta;
    } catch (e) {
        console.error('[session] 保存当前图片失败:', e);
        main_show_toast('保存本次运行数据失败，请查看日志', 3200);
        return null;
    }
}

/** 新导入 / 新拍摄的图片（非当前展示）直接写入本次会话数据库并释放原图。 */
async function main_session_persist_entry(entry, options = {}) {
    if (!sessionStore.ready || !entry || !entry.full) return null;
    try {
        const strokes = options.strokes || entry._restoreStrokes || [];
        const img = await new Promise((resolve, reject) => {
            const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = entry.full;
        });
        const rot = main_normalize_rotation(entry.rotation || 0);
        const fit = main_calc_image_fit(img.naturalWidth || img.width, img.naturalHeight || img.height, rot);
        const geometry = { canvasW: DRAW_CONFIG.canvasW, canvasH: DRAW_CONFIG.canvasH, drawX: fit.drawX, drawY: fit.drawY, drawW: fit.drawW, drawH: fit.drawH };
        const meta = await sessionStore.saveEntry(entry, { strokes, viewState: entry._restoreView || { scale: main_default_scale(), canvasX: -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2, canvasY: -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2 }, geometry, entries: state.imageList });
        if (meta) {
            try { entry.thumbnail = await sessionStore.makeThumbnail(entry.full); } catch (_) {}
            entry._restoreStrokes = strokes;
            entry._restoreView ||= { scale: main_default_scale(), canvasX: -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2, canvasY: -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2 };
            if (options.release !== false) sessionStore.releaseEntry(entry);
        }
        return meta;
    } catch (e) {
        console.error('[session] 写入新图片失败:', e);
        return null;
    }
}

// 切换到新源：保存当前源 → 加载目标源 → 重绘 → 刷新UI
async function main_update_source(newSourceId) {
    const previousSourceId = currentSourceId;
    if (previousSourceId && previousSourceId !== newSourceId) {
        const prevEntry = state.imageList.find(e => e && e.sourceId === previousSourceId);
        if (prevEntry && state.currentImage) {
            await main_session_flush_current({ release: true, entry: prevEntry, force: true });
        }
    }
    main_save_current_source_data();
    main_load_source_data(newSourceId);
    main_delete_draw_canvas();
    if (state.strokeHistory.length > 0) {
        await main_render_all_strokes();
    }
    main_update_move_bound();
    main_update_canvas_position();
    main_update_canvas_transform();
    main_update_history_button_status();
}

let dom = {};  // DOM 元素引用缓存

// 将 dom 暴露到全局，供 batch-draw.js 使用
window.dom = dom;
window.state = state;

const cameraManager = new CameraManager({
    state, dom, DRAW_CONFIG, ThemeManager,
    saveCurrentSourceData: () => main_save_current_source_data(),
    updateSource: (id) => main_update_source(id),
    updateSettingsControlsState: () => main_update_settings_controls_state(),
    deleteSidebarSelection: () => main_delete_sidebar_selection(),
    renderImageCentered: (img) => main_render_image_centered(img),
    deleteImageLayer: () => main_delete_image_layer(),
    deleteDrawCanvas: () => main_delete_draw_canvas(),
    historyDeleteAll: () => history_delete_all(),
    resetSourceId: () => { currentSourceId = null; },
    showErrorDialog: (t, d) => main_show_error_dialog(t, d),
    showSidebarIfHidden: () => main_show_sidebar_if_hidden(),
    saveImageToList: (img, name, filter, rotation) => main_save_image_to_list_no_highlight(img, name, filter, rotation),
    updateSidebarContent: () => main_update_sidebar_content(),
    updateCanvasBgColor: (c) => main_update_canvas_bg_color(c),
    updateCanvasTransform: () => main_update_canvas_transform(),
    updateMoveBound: () => main_update_move_bound(),
    updateCanvasPosition: () => main_update_canvas_position(),
    updatePhotoButtonState: () => cameraManager.updatePhotoButtonState(),
    saveDefaultCamera: (deviceId) => main_save_default_camera(deviceId),
    showToast: (text, duration) => main_show_toast(text, duration),
});
window.cameraManager = cameraManager;

const historyCompactor = createHistoryCompactor({
    state,
    cloneStrokeDeep: (strokes) => main_main_stroke_clone_deep(strokes),
    fetchOffscreenCanvas: () => main_fetch_offscreen_canvas(),
    releaseOffscreenCanvas: (c) => main_release_offscreen_canvas(c),
    renderAllStrokes: (bounds) => main_render_all_strokes(bounds),
    loadBaseImage: (url) => main_load_base_image(url),
    safeScaleFn: main_fetch_safe_scale,
    penManager: () => realPenManager,
    historyValidateCompact: history_validate_compact,
    historyFetchUndoStack: history_fetch_undo_stack,
    historyFetchCommandsToCompact: history_fetch_commands_to_compact,
    historyFormatCompact: history_format_compact,
    SnapshotCommand,
});

let cachedCanvasRect = null;
let cachedVisibleRect = null;
let cachedVisibleRectScale = null;
let cachedVisibleRectX = null;
let cachedVisibleRectY = null;

const OFFSCREEN_MAX_PHYSICAL = 3840;
const OFFSCREEN_POOL_MAX = 2;
const OFFSCREEN_POOL_IDLE_MS = 30000;
const _offscreenPool = [];
let _offscreenPoolTimer = null;

function main_clear_offscreen_pool() {
    for (const entry of _offscreenPool) {
        entry.canvas = null;
        entry.ctx = null;
    }
    _offscreenPool.length = 0;
}

function main_schedule_offscreen_pool_evict() {
    clearTimeout(_offscreenPoolTimer);
    _offscreenPoolTimer = setTimeout(() => {
        _offscreenPoolTimer = null;
        main_clear_offscreen_pool();
    }, OFFSCREEN_POOL_IDLE_MS);
}

function main_fetch_offscreen_canvas() {
    clearTimeout(_offscreenPoolTimer);
    let w = DRAW_CONFIG.canvasW * DRAW_CONFIG.dpr;
    let h = DRAW_CONFIG.canvasH * DRAW_CONFIG.dpr;
    if (w > OFFSCREEN_MAX_PHYSICAL || h > OFFSCREEN_MAX_PHYSICAL) {
        const s = OFFSCREEN_MAX_PHYSICAL / Math.max(w, h);
        w = Math.round(w * s);
        h = Math.round(h * s);
    }
    let entry;
    for (let i = _offscreenPool.length - 1; i >= 0; i--) {
        if (_offscreenPool[i].canvas.width >= w && _offscreenPool[i].canvas.height >= h) {
            entry = _offscreenPool.splice(i, 1)[0];
            break;
        }
    }
    if (!entry) {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { alpha: true });
        entry = { canvas, ctx };
    }
    entry.canvas.width = w;
    entry.canvas.height = h;
    entry.ctx.setTransform(1, 0, 0, 1, 0, 0);
    entry.ctx.scale(w / DRAW_CONFIG.canvasW, h / DRAW_CONFIG.canvasH);
    return entry;
}

function main_release_offscreen_canvas(offscreen) {
    if (_offscreenPool.length < OFFSCREEN_POOL_MAX) {
        _offscreenPool.push(offscreen);
    }
    main_schedule_offscreen_pool_evict();
}

function main_delete_cached_rect() {
    cachedCanvasRect = null;
}

function main_fetch_cached_canvas_rect() {
    if (!cachedCanvasRect) {
        cachedCanvasRect = dom.canvasContainer.getBoundingClientRect();
    }
    return cachedCanvasRect;
}

// 监听系统关联打开的PDF文件
function main_setup_pdf_file_open() {
    if (!window.__TAURI__) {
        console.log('非 Tauri 环境，跳过文件打开监听');
        return;
    }
    
    console.log('开始注册文件打开事件监听...');
    
    const { listen } = window.__TAURI__.event;
    
    listen('file-opened', (event) => {
        console.log('========== 收到文件打开事件 ==========');
        console.log('完整事件对象:', JSON.stringify(event, null, 2));
        console.log('Payload 类型:', typeof event.payload);
        console.log('Payload 内容:', event.payload);
        
        let filePath = event.payload;
        
        if (typeof filePath === 'string') {
            if (filePath.startsWith('file://')) {
                filePath = decodeURIComponent(filePath.replace('file://', ''));
            }
            console.log('最终文件路径:', filePath);
            main_load_pdf_from_path(filePath, true);
        } else {
            console.error('无法解析文件路径，payload:', event.payload);
            main_show_error_dialog(
                window.i18n?.format_translate('errors.fileError') || '文件错误',
                window.i18n?.format_translate('errors.fileParseError') || '无法解析文件路径'
            );
        }
    }).then(() => {
        console.log('file-opened 事件监听注册成功');
    }).catch(err => {
        console.error('注册 file-opened 事件监听失败:', err);
    });
    
    listen('opener://open-file', (event) => {
        console.log('========== 收到 opener 事件 ==========');
        console.log('完整事件对象:', JSON.stringify(event, null, 2));
        
        let filePath = null;
        
        if (typeof event.payload === 'string') {
            filePath = event.payload;
        } else if (event.payload && typeof event.payload === 'object') {
            filePath = event.payload.path || event.payload.url || event.payload.filePath || event.payload.uri;
        }
        
        if (filePath) {
            if (filePath.startsWith('file://')) {
                filePath = decodeURIComponent(filePath.replace('file://', ''));
            }
            console.log('最终文件路径:', filePath);
            main_load_pdf_from_path(filePath, true);
        }
    }).catch(err => {
        console.log('opener 事件监听可选:', err);
    });
    
    listen('rotate-image', (event) => {
        const direction = event.payload;
        main_update_image_rotation(direction);
    }).catch(err => {
        console.error('rotate-image 事件监听失败:', err);
    });
    
    listen('mirror-changed', (event) => {
        state.isMirrored = event.payload;
        if (state.isCameraOpen) {
            main_update_camera_video_style();
        }
        console.log('镜像状态已更改:', state.isMirrored);
    }).catch(err => {
        console.error('mirror-changed 事件监听失败:', err);
    });
    
    listen('switch-camera', () => {
        main_update_camera();
        console.log('切换摄像头');
    }).catch(err => {
        console.error('switch-camera 事件监听失败:', err);
    });
    
    listen('settings-changed', (event) => {
        const settings = event.payload;
        console.log('收到设置更改通知:', settings);

        // 工具栏 / 侧边栏大小改了要立刻生效，不必重开窗口
        main_apply_ui_scale(settings);
        
        let needRestartCamera = false;
        
        if (settings.defaultCamera !== undefined) {
            state.defaultCameraId = settings.defaultCamera;
            console.log('默认摄像头已更改:', settings.defaultCamera);
            needRestartCamera = true;
        }
        
        if (settings.cameraResolutionMode !== undefined) {
            state.cameraResolutionMode = normalizeCameraResolutionMode(settings.cameraResolutionMode);
            console.log('摄像头分辨率模式已更改:', state.cameraResolutionMode);
            needRestartCamera = true;
        }
        if (settings.cameraWidth !== undefined && settings.cameraHeight !== undefined) {
            state.cameraWidth = settings.cameraWidth;
            state.cameraHeight = settings.cameraHeight;
            console.log('摄像头分辨率已更改:', settings.cameraWidth, 'x', settings.cameraHeight);
            needRestartCamera = true;
        }

        if (settings.defaultRotation !== undefined && settings.defaultRotation !== null) {
            const deg = Number(settings.defaultRotation);
            if (!Number.isNaN(deg) && Math.abs(deg - (state.cameraRotation || 0)) > 0.01) {
                main_set_camera_rotation(deg, false);
                console.log('默认旋转角度已更改:', deg);
            }
        }
        
        if (settings.dynamicDprEnabled !== undefined) {
            DRAW_CONFIG.dynamicDprEnabled = settings.dynamicDprEnabled;
        }
        if (settings.dprMin !== undefined) {
            DRAW_CONFIG.dprMin = settings.dprMin;
        }
        if (settings.dprMax !== undefined) {
            DRAW_CONFIG.dprMax = settings.dprMax;
        }
        if (settings.dprStep !== undefined) {
            DRAW_CONFIG.dprStep = settings.dprStep;
        }
        if (settings.overlayDpr !== undefined) {
            DRAW_CONFIG.overlayDpr = settings.overlayDpr;
        }
        if (settings.dynamicDprEnabled !== undefined || settings.dprMin !== undefined ||
            settings.dprMax !== undefined || settings.dprStep !== undefined ||
            settings.overlayDpr !== undefined) {
            if (window.tileRenderer) {
                window.tileRenderer.update_visible_tile_dpr(state.scale, true, true);
            }
            if (window.batchDrawManager) {
                window.batchDrawManager.update_overlay_dpr(state.scale, true);
            }
            // 同步阅读器和黑板
            window.sync_all_overlay_dpr?.();
        }

        if (settings.penColors && Array.isArray(settings.penColors)) {
            DRAW_CONFIG.penColors = settings.penColors.map(color => {
                if (typeof color === 'object' && color.r !== undefined) {
                    return main_calc_rgb_to_hex(color.r, color.g, color.b);
                }
                return color;
            });
            main_update_color_buttons();
            console.log('画笔颜色已更改:', DRAW_CONFIG.penColors);
        }

        // 恢复上次用的自定义颜色
        if (settings.penLastCustomColor) {
            main_restore_custom_color(settings.penLastCustomColor);
        }
        
        if (settings.penWidth !== undefined) {
            DRAW_CONFIG.penWidth = settings.penWidth;
            main_build_pen_presets(DRAW_CONFIG.penSizePresets);
        }
        if (settings.eraserSize !== undefined) {
            DRAW_CONFIG.eraserSize = settings.eraserSize;
            main_update_eraser_hint_size();
            if (window.blackboardManager?.drawing_engine) {
                window.blackboardManager.drawing_engine.refresh_eraser_hint_size();
            }
            main_build_eraser_presets(DRAW_CONFIG.eraserSizePresets);
        }
        
        if (settings.penSizePresets && Array.isArray(settings.penSizePresets)) {
            DRAW_CONFIG.penSizePresets = settings.penSizePresets;
            main_build_pen_presets(settings.penSizePresets);
            console.log('画笔预设已更改:', settings.penSizePresets);
        }
        
        if (settings.eraserSizePresets && Array.isArray(settings.eraserSizePresets)) {
            DRAW_CONFIG.eraserSizePresets = settings.eraserSizePresets;
            main_build_eraser_presets(settings.eraserSizePresets);
            if (window.blackboardManager?.drawing_engine) {
                window.blackboardManager.drawing_engine.refresh_eraser_hint_size();
            }
            console.log('橡皮擦预设已更改:', settings.eraserSizePresets);
        }
        
        if (settings.theme !== undefined) {
            ThemeManager.theme_update_active(settings.theme).then(() => {
                const canvasBgColor = ThemeManager.theme_fetch_canvas_bg_color();
                DRAW_CONFIG.canvasBgColor = canvasBgColor;
                main_update_canvas_bg_color(canvasBgColor);
                
                const noCameraMsg = document.getElementById('noCameraMessage');
                if (noCameraMsg && noCameraMsg.style.display !== 'none') {
                    const style = ThemeManager.theme_fetch_no_camera_style();
                    noCameraMsg.innerHTML = `
                        <div style="font-size: 2.5vw; color: ${style.textColor}; margin-bottom: 2vh; text-shadow: ${style.textShadow};">( $ _ $ )</div>
                        <div style="font-size: 1.2vw; color: ${style.secondaryTextColor}; margin-bottom: 1vh; text-shadow: ${style.textShadow};">${window.i18n?.format_translate('camera.deviceNotFound') || '找不到展台设备'}</div>
                        <div style="font-size: 0.9vw; color: ${style.tertiaryTextColor}; text-shadow: ${style.textShadow};">${noCameraMsg.dataset.message || ''}</div>
                    `;
                }
                
                console.log('主题已更改:', settings.theme);
            });
        }

        if (settings.blurEnabled !== undefined) {
            document.body.classList.toggle('blur-enabled', settings.blurEnabled === true);
        }

        if (settings.penMinWidthRatio !== undefined && DRAW_CONFIG.developerMode) {
            DRAW_CONFIG.penMinWidthRatio = settings.penMinWidthRatio;
        }
        if (settings.maxScaleImage !== undefined && DRAW_CONFIG.developerMode) {
            DRAW_CONFIG.maxScaleImage = settings.maxScaleImage;
        }
        if (settings.gestureFrameDelta !== undefined && DRAW_CONFIG.developerMode) {
            DRAW_CONFIG.gestureFrameDelta = settings.gestureFrameDelta;
        }

        // 性能监视器动态开关（仅在开发者模式下生效）
        if (settings.perfMonitorEnabled !== undefined && DRAW_CONFIG.developerMode) {
            DRAW_CONFIG.perfMonitorEnabled = settings.perfMonitorEnabled;
            const interval = settings.perfMonitorInterval || 200;
            if (settings.perfMonitorEnabled) {
                if (!window.perfMonitor) {
                    import('./modules/developer/perf-monitor.js').then(mod => {
                        window.perfMonitor = mod;
                        mod.perf_monitor_init(interval);
                    }).catch(e => {
                        console.error('动态加载 perf monitor 失败:', e);
                    });
                } else {
                    window.perfMonitor.perf_monitor_set_enabled(true, interval);
                }
            } else {
                if (window.perfMonitor) {
                    window.perfMonitor.perf_monitor_set_enabled(false);
                }
            }
        } else if (settings.perfMonitorInterval !== undefined && DRAW_CONFIG.developerMode && window.perfMonitor) {
            // 仅更新频率（不改变开关状态）
            window.perfMonitor.perf_monitor_set_interval(settings.perfMonitorInterval);
        }

        if (needRestartCamera) {
            // 摄像头设备 / 分辨率变了：常开的闲置流也作废，下次重新初始化
            cameraManager.invalidate_reserved_stream();
            if (state.isCameraOpen) {
                console.log('摄像头设置已更改，重新初始化摄像头...');
                main_update_camera_state(false, { keepAlive: false }).then(() => {
                    setTimeout(() => {
                        main_update_camera_state(true);
                    }, 300);
                });
            }
        }
    }).catch(err => {
        console.error('settings-changed 事件监听失败:', err);
    });
    
}

async function main_render_pdf_pages_lazy(pdf, totalPages, initialPages = 3, docNumber = null) {
    return DocLoader.render_pdf_pages_lazy(pdf, totalPages, initialPages, docNumber);
}

const PDF_INITIAL_RENDER_PAGES = 20;

async function main_load_pdf_from_path(filePath, autoOpen = false) {
    if (currentSourceId) {
        main_save_current_source_data();
    }
    
    const wasCameraOpen = state.isCameraOpen;
    
    if (state.isCameraOpen) {
        await main_update_camera_state(false);
    }
    
    console.log('开始加载文件:', filePath);
    
    const fileName_lower = filePath.toLowerCase();
    const isWord = fileName_lower.endsWith('.docx') || fileName_lower.endsWith('.doc');
    
    if (isWord) {
        main_show_loading_overlay(window.i18n?.format_translate('loading.detectingOffice') || '正在检测 Office 软件...');
        
        const { invoke } = window.__TAURI__.core;
        const { fs } = window.__TAURI__;
        
        let detection;
        try {
            detection = await invoke('office_detect_all');
            console.log('Office 检测结果:', detection);
            if (detection.recommended === 'None') {
                main_hide_loading_overlay();
                main_show_error_dialog(
                    window.i18n?.format_translate('errors.officeNotInstalled') || 'Office 未安装',
                    window.i18n?.format_translate('errors.officeNotInstalledDesc') || '未检测到可用的 Office 软件\n\n请安装以下软件之一：\n• Microsoft Word\n• WPS Office\n• LibreOffice\n\n或将 Word 文档另存为 PDF 后导入'
                );
                if (wasCameraOpen) await main_update_camera_state(true);
                return;
            }
        } catch (e) {
            main_hide_loading_overlay();
            console.log('检测 Office 失败:', e);
            main_show_error_dialog(
                window.i18n?.format_translate('errors.officeDetectFailed') || '检测失败',
                window.i18n?.format_translate('errors.officeDetectFailedDesc') || '检测 Office 软件失败，请重试'
            );
            if (wasCameraOpen) await main_update_camera_state(true);
            return;
        }
        
        main_update_loading_progress(window.i18n?.format_translate('loading.readingFile') || '正在读取文件...');
        
        let fileData;
        try {
            fileData = await fs.readFile(filePath);
        } catch (readError) {
            main_hide_loading_overlay();
            console.error('文件读取失败:', readError);
            main_show_error_dialog(
                window.i18n?.format_translate('errors.readFailed') || '读取失败',
                window.i18n?.format_translate('errors.readFailedDesc') || '无法读取文件'
            );
            if (wasCameraOpen) await main_update_camera_state(true);
            return;
        }
        
        let uint8Array;
        if (Array.isArray(fileData)) {
            uint8Array = new Uint8Array(fileData);
        } else {
            uint8Array = new Uint8Array(fileData);
        }
        
        console.log('文件大小:', uint8Array.length, '字节');
        const fileMd5 = main_calculate_md5(uint8Array);
        
        main_update_loading_progress(window.i18n?.format_translate('loading.processingWord') || '正在处理 Word 文档...');
        
        const fileName = filePath.split(/[\\/]/).pop();
        const fileDataForConvert = Array.from(uint8Array);
        fileData = null;
        uint8Array = null;
        
        let pdfPath = null;
        try {
            pdfPath = await invoke('office_convert_docx_to_pdf_bytes', {
                fileData: fileDataForConvert,
                fileName: fileName
            });
            console.log('Word 文档已转换为 PDF:', pdfPath);
        } catch (convertError) {
            main_hide_loading_overlay();
            console.error('Word 转换失败:', convertError);
            const errorMsg = String(convertError);
            let friendlyMsg = window.i18n?.format_translate('errors.wordConvertFailed') || 'Word 文档转换失败';
            
            if (errorMsg.includes('Office') || errorMsg.includes('Word') || errorMsg.includes('WPS')) {
                friendlyMsg = window.i18n?.format_translate('errors.officeCallFailed') || 'Office 软件调用失败\n\n可能的原因：\n• Office 软件未正确安装\n• 文件被其他程序占用\n• 文件格式不支持';
            }
            
            main_show_error_dialog(
                window.i18n?.format_translate('errors.convertFailed') || '转换失败',
                friendlyMsg,
                () => {
                    main_load_pdf_from_path(filePath);
                }
            );
            if (wasCameraOpen) await main_update_camera_state(true);
            return;
        }
        
        main_update_loading_progress(window.i18n?.format_translate('loading.renderingPage') || '正在渲染页面...');
        
        try {
            const pdfReady = await main_wait_pdfjs();
            if (!pdfReady) {
                main_hide_loading_overlay();
                console.error('PDF.js 库加载超时');
                main_show_error_dialog(
                    window.i18n?.format_translate('errors.loadFailed') || '加载失败',
                    window.i18n?.format_translate('errors.pdfLoadTimeout') || 'PDF 库加载超时\n\n请重启应用后重试'
                );
                if (wasCameraOpen) await main_update_camera_state(true);
                return;
            }
            
            let pdfBytes = await fs.readFile(pdfPath);
            let pdfArrayBuffer = pdfBytes.buffer;
            const pdf = await pdfjsLib.getDocument({
                data: pdfArrayBuffer,
                enableXfa: false,
                useSystemFonts: false,
                isEvalSupported: false
            }).promise;
            pdfBytes = null;
            pdfArrayBuffer = null;
            console.log('PDF加载成功，页数:', pdf.numPages);
            
            const totalPages = pdf.numPages;
            const fileName = filePath.split(/[/\\]/).pop().replace(/\.(pdf|docx|doc)$/i, '');
            const docNumber = sourceIdCounters.doc++;
            
            const folder = {
                name: fileName,
                pages: [],
                isPdf: true,
                pdfDoc: pdf,
                totalPages: totalPages,
                docNumber: docNumber,
                fileMd5: fileMd5
            };
            
            if (state.pdfDocuments.size >= MAX_PDF_CACHE) {
                const firstKey = state.pdfDocuments.keys().next().value;
                main_delete_pdf_blob_urls(firstKey);
                state.pdfDocuments.delete(firstKey);
                console.log(`[PDF缓存] 缓存已满,移除文档: ${firstKey}`);
            }
            
            state.pdfDocuments.set(docNumber, pdf);
            
            const processedPages = await main_render_pdf_pages_lazy(pdf, totalPages, PDF_INITIAL_RENDER_PAGES, docNumber);
            folder.pages = processedPages;
            
            state.fileList.push(folder);
            main_update_file_sidebar_content();
            main_show_file_sidebar();
            
            main_hide_loading_overlay();
            console.log(`文件已导入: ${folder.name}，共${folder.pages.length}页`);

            // PDF 加载后内存占用可能较高，自动清理
            const invoke = window.__TAURI__?.core?.invoke;
            if (invoke) {
                const now = Date.now();
                if (!window.__memclean_last_auto || now - window.__memclean_last_auto >= 600000) {
                    invoke('memreduct_get_usage').then(usage => {
                        if (usage > 80) {
                            console.log(`[memclean] PDF加载后内存使用率 ${usage}%，自动清理`);
                            window.__memclean_last_auto = Date.now();
                            invoke('memreduct_clean_now', { mask: null }).catch(() => {});
                        }
                    }).catch(() => {});
                }
            }
            
            if (autoOpen && window.documentReaderManager) {
                const fileIndex = state.fileList.length - 1;
                main_hide_file_sidebar();
                window.documentReaderManager.open(fileIndex);
            }
            
            if (wasCameraOpen) await main_update_camera_state(true);
            
            try {
                await fs.remove(pdfPath);
            } catch (e) {
                console.log('清理转换的 PDF 失败:', e);
            }
        } catch (error) {
            main_hide_loading_overlay();
            console.error('文件导入失败:', error);
            main_show_error_dialog(
                window.i18n?.format_translate('errors.importFailed') || '导入失败',
                window.i18n?.format_translate('errors.importFailedDesc') || '文件导入失败，请确保文件格式正确'
            );
            if (wasCameraOpen) await main_update_camera_state(true);
        }
        
        return;
    }
    
    main_show_loading_overlay(window.i18n?.format_translate('loading.importingFile') || '正在导入文件...');
    
    try {
        const pdfReady = await main_wait_pdfjs();
        if (!pdfReady) {
            main_hide_loading_overlay();
            console.error('PDF.js 库加载超时');
            main_show_error_dialog(
                window.i18n?.format_translate('errors.loadFailed') || '加载失败',
                window.i18n?.format_translate('errors.pdfLoadTimeout') || 'PDF 库加载超时\n\n请重启应用后重试'
            );
            if (wasCameraOpen) await main_update_camera_state(true);
            return;
        }
        
        const { fs } = window.__TAURI__;
        
        let fileData;
        try {
            fileData = await fs.readFile(filePath);
            console.log('文件读取成功，数据类型:', typeof fileData, '是否数组:', Array.isArray(fileData));
        } catch (readError) {
            console.error('文件读取失败:', readError);
            main_hide_loading_overlay();
            main_show_error_dialog(
                window.i18n?.format_translate('errors.readFailed') || '读取失败',
                window.i18n?.format_translate('errors.readFailedDesc') || '无法读取文件'
            );
            if (wasCameraOpen) await main_update_camera_state(true);
            return;
        }
        
        let uint8Array;
        if (Array.isArray(fileData)) {
            uint8Array = new Uint8Array(fileData);
        } else if (fileData instanceof ArrayBuffer) {
            uint8Array = new Uint8Array(fileData);
        } else {
            uint8Array = new Uint8Array(fileData);
        }
        
        console.log('PDF数据大小:', uint8Array.length);

        // PDF 解析（Worker 线程）与 MD5（主线程）并发执行
        const pdfPromise = pdfjsLib.getDocument({
            data: uint8Array,
            enableXfa: false,
            useSystemFonts: false,
            isEvalSupported: false
        }).promise;
        const fileMd5 = main_calculate_md5(uint8Array);
        const pdf = await pdfPromise;
        fileData = null;
        uint8Array = null;
        console.log('PDF加载成功，页数:', pdf.numPages);
        
        const totalPages = pdf.numPages;
        const fileName = filePath.split(/[/\\]/).pop().replace(/\.(pdf|docx|doc)$/i, '');
        const docNumber = sourceIdCounters.doc++;
        
        const folder = {
            name: fileName,
            pages: [],
            isWord: false,
            pdfDoc: pdf,
            totalPages: totalPages,
            docNumber: docNumber,
            fileMd5: fileMd5
        };
        
        const processedPages = await main_render_pdf_pages_lazy(pdf, totalPages, PDF_INITIAL_RENDER_PAGES, docNumber);
        folder.pages = processedPages;
        
        state.fileList.push(folder);
        main_update_file_sidebar_content();
        main_show_file_sidebar();
        
        main_hide_loading_overlay();
        console.log(`文件已导入: ${folder.name}，共${folder.pages.length}页`);
        
        if (autoOpen && window.documentReaderManager) {
            const fileIndex = state.fileList.length - 1;
            main_hide_file_sidebar();
            window.documentReaderManager.open(fileIndex);
        }
        
        if (wasCameraOpen) await main_update_camera_state(true);
    } catch (error) {
        main_hide_loading_overlay();
        console.error('文件导入失败:', error);
        main_show_error_dialog(
            window.i18n?.format_translate('errors.importFailed') || '导入失败',
            window.i18n?.format_translate('errors.importFailedDesc') || '文件导入失败，请确保文件格式正确'
        );
        if (wasCameraOpen) await main_update_camera_state(true);
    }
}

// 处理窗口大小变化（防抖 150ms）
let resizeTimeout = null;

function main_handle_resize() {
    main_delete_cached_rect();
    if (resizeTimeout) clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => {
        resizeTimeout = null;
        const container = dom.canvasContainer;
    const newScreenW = Math.max(1, container.clientWidth);
    const newScreenH = Math.max(1, container.clientHeight);
        
        if (newScreenW !== DRAW_CONFIG.screenW || newScreenH !== DRAW_CONFIG.screenH) {
            main_update_canvas_size(newScreenW, newScreenH);
        }
    }, 150);
}

// 调整画布大小
async function main_update_canvas_size(newScreenW, newScreenH) {
    const oldScale = state.scale;
    
    if (window.tileRenderer) {
        window.tileRenderer.destroy_all();
    }
    
    DRAW_CONFIG.screenW = Math.max(1, newScreenW);
    DRAW_CONFIG.screenH = Math.max(1, newScreenH);
    
    DRAW_CONFIG.canvasW = Math.max(1, Math.floor(newScreenW * 2));
    DRAW_CONFIG.canvasH = Math.max(1, Math.floor(newScreenH * 2));
    
    DRAW_CONFIG.dpr = window.main_calc_capped_dpr(DRAW_CONFIG.baseDpr, DRAW_CONFIG.dprLimit);
    
    main_update_move_bound();
    
    dom.imageElement.style.width = DRAW_CONFIG.canvasW + 'px';
    dom.imageElement.style.height = DRAW_CONFIG.canvasH + 'px';
    dom.canvasWrapper.style.width = DRAW_CONFIG.canvasW + 'px';
    dom.canvasWrapper.style.height = DRAW_CONFIG.canvasH + 'px';
    
    window.tileRenderer.init_tiles(dom.canvasRotator || dom.canvasWrapper);
    
    if (window.batchDrawManager) {
        window.batchDrawManager.resize_overlay(newScreenW, newScreenH, DRAW_CONFIG.dpr);
    }
    
    if (state.currentImage) {
        main_render_image_centered(state.currentImage);
    }

    // 修复：窗口缩放时摄像头未重排（开启 2x 满铺后会错位）
    if (state.isCameraOpen) main_update_camera_video_style();

    if (state.strokeHistory.length > 0 || state.baseImageObj) {
        await main_render_all_strokes();
    }
    
    state.scale = oldScale;
    // 窗口/resize 后画布尺寸已变：不能把旧的 canvasX/Y 原样套到新画布上。
    // 保持缩放比例，但把视口重新居中到新画布中心（原先会偏出一截导致旋转后的角被裁）。
    state.canvasX = newScreenW / 2 - (DRAW_CONFIG.canvasW / 2) * state.scale;
    state.canvasY = newScreenH / 2 - (DRAW_CONFIG.canvasH / 2) * state.scale;
    
    main_update_move_bound();
    main_update_canvas_position();
    main_update_canvas_transform();
    
    console.log(`窗口调整: 屏幕 ${newScreenW}x${newScreenH}, 画布 ${DRAW_CONFIG.canvasW}x${DRAW_CONFIG.canvasH}, DPR ${DRAW_CONFIG.dpr.toFixed(2)}`);
}

// 更新画布背景颜色
function main_update_canvas_bg_color(color) {
    if (dom.canvasContainer) {
        dom.canvasContainer.style.backgroundColor = color;
    }
    if (dom.canvasWrapper) {
        dom.canvasWrapper.style.backgroundColor = color;
    }
}

let cachedMoveBoundScale = null;
let cachedMoveBoundScreenW = -1;
let cachedMoveBoundScreenH = -1;

function main_update_move_bound() {
    // 缓存键必须包含屏幕尺寸：resize 只改 screenW/H 而不动 scale，
    // 若仅按 scale 缓存，resize 后边界过期 → 画布可被拖出屏幕外。
    // 用数值分量比较而非字符串拼接，避免 pinch/惯性每帧分配字符串
    if (cachedMoveBoundScale === state.scale &&
        cachedMoveBoundScreenW === DRAW_CONFIG.screenW &&
        cachedMoveBoundScreenH === DRAW_CONFIG.screenH) {
        return;
    }
    cachedMoveBoundScale = state.scale;
    cachedMoveBoundScreenW = DRAW_CONFIG.screenW;
    cachedMoveBoundScreenH = DRAW_CONFIG.screenH;
    
    const screenW = DRAW_CONFIG.screenW;
    const screenH = DRAW_CONFIG.screenH;
    const scaledW = DRAW_CONFIG.canvasW * state.scale;
    const scaledH = DRAW_CONFIG.canvasH * state.scale;
    
    if (scaledW >= screenW) {
        state.moveBound.minX = -(scaledW - screenW);
        state.moveBound.maxX = 0;
    } else {
        state.moveBound.minX = (screenW - scaledW) / 2;
        state.moveBound.maxX = (screenW - scaledW) / 2;
    }
    
    if (scaledH >= screenH) {
        state.moveBound.minY = -(scaledH - screenH);
        state.moveBound.maxY = 0;
    } else {
        state.moveBound.minY = (screenH - scaledH) / 2;
        state.moveBound.maxY = (screenH - scaledH) / 2;
    }
}

function main_update_canvas_position() {
    const eps = 0.001;
    state.canvasX = Math.max(state.moveBound.minX - eps, Math.min(state.moveBound.maxX + eps, state.canvasX));
    state.canvasY = Math.max(state.moveBound.minY - eps, Math.min(state.moveBound.maxY + eps, state.canvasY));
}

function main_fetch_visible_rect() {
    if (cachedVisibleRectScale === state.scale && 
        cachedVisibleRectX === state.canvasX && 
        cachedVisibleRectY === state.canvasY && 
        cachedVisibleRect) {
        return cachedVisibleRect;
    }
    
    cachedVisibleRectScale = state.scale;
    cachedVisibleRectX = state.canvasX;
    cachedVisibleRectY = state.canvasY;
    
    // 确保缩放系数 > 0，防止除以零
    const scale = Math.max(0.01, state.scale || 1);
    const screenW = DRAW_CONFIG.screenW || 1;
    const screenH = DRAW_CONFIG.screenH || 1;
    
    let visibleX = Math.max(0, -state.canvasX / scale);
    let visibleY = Math.max(0, -state.canvasY / scale);
    let visibleW = Math.min(DRAW_CONFIG.canvasW - visibleX, screenW / scale);
    let visibleH = Math.min(DRAW_CONFIG.canvasH - visibleY, screenH / scale);
    
    const padding = 10;
    visibleX = Math.max(0, visibleX - padding);
    visibleY = Math.max(0, visibleY - padding);
    visibleW = Math.min(DRAW_CONFIG.canvasW - visibleX, visibleW + padding * 2);
    visibleH = Math.min(DRAW_CONFIG.canvasH - visibleY, visibleH + padding * 2);
    
    cachedVisibleRect = {
        x: visibleX,
        y: visibleY,
        width: visibleW,
        height: visibleH
    };
    
    return cachedVisibleRect;
}

// 绑定所有事件
function main_setup_all_events() {
    main_setup_mode_events();
    main_setup_tool_events();
    main_setup_pen_control_events();
    main_setup_gesture_system();
    main_setup_settings_events();
    main_setup_click_outside();
    // 摄像头预览自适应帧率：订阅批注绘制耗时采样
    window.batchDrawManager?.set_perf_hook(main_handle_draw_perf_sample);
    if (window.blackboardManager) {
        window.blackboardManager.setup_toolbar_events();
    }
}

// ===== 基于手势模块的统一输入系统 =====

/** 基于 InputSource/DragTapSource/PinchZoomSource 的手势处理 */
function main_setup_gesture_system() {
    const input = new InputSource(dom.canvasWrapper);
    input.attach();
    window._gestureInput = input;

    // ------- 输入事件（用于绘制/手掌擦除） -------
    input.on('inputDown', async (ev) => {
        if (window.tileRenderer) window.tileRenderer.cancel_idle_shrink();
        main_cancel_smooth_transform();

        if (state.isPalmErasing) return;
        if (state.isScaling) return;

        // 只缓存手势开始时"容器"的矩形；画布平移/缩放每帧都在变，
        // 必须实时读取 state.canvasX/canvasY/scale（见 main_client_to_canvas）
        state.drawCanvasRect = main_get_input_container_rect();
        state.currentPressure = ev.originEvent?.pressure || 0.5;

        // PointerEvent 路径：通过触点宽高检测手掌（单个触点面积大 → 手掌）
        if (window.PointerEvent && DRAW_CONFIG.palmEraserEnabled && ev.originEvent?.pointerType) {
            const palmResult = main_is_palm_pointer(ev.originEvent);
            if (palmResult.isPalm) {
                if (state._drawSessionLanes.length > 0) main_discard_draw_session();
                else main_hide_drawing_mode();
                const size = window.__palmEraser.compute_palm_eraser_size_from_pointer(palmResult.width, palmResult.height);
                main_start_palm_erase(ev.position.x, ev.position.y, size);
                return;
            }
        }

        // 4+ 触点手掌检测（所有设备路径统一处理）
        // 在 PointerEvent 设备上，4 指同时触摸也可能误触；需要与宽度/高度检测互补
        if (DRAW_CONFIG.palmEraserEnabled && input.activeCount >= 4) {
            const palmEraser = window.__palmEraser;
            if (palmEraser) {
                let isPalm = false;
                let centerX = 0, centerY = 0;

                if (ev.originEvent?.touches) {
                    // TouchEvent 路径
                    isPalm = palmEraser.is_palm_by_touch_count(ev.originEvent.touches);
                    if (isPalm) {
                        const c = palmEraser.get_palm_center(ev.originEvent.touches);
                        centerX = c.x;
                        centerY = c.y;
                    }
                } else {
                    // PointerEvent 路径：使用已注册的活跃触点位置
                    const positions = input.getActivePositions();
                    isPalm = palmEraser.is_palm_by_positions(positions);
                    if (isPalm) {
                        const c = palmEraser.get_palm_center_from_positions(positions);
                        centerX = c.x;
                        centerY = c.y;
                    }
                }

                if (isPalm) {
                    if (state._drawSessionLanes.length > 0) main_discard_draw_session();
                    else main_hide_drawing_mode();
                    main_start_palm_erase(centerX, centerY, DRAW_CONFIG.palmEraserSize);
                    return;
                }
            }
        }

        // 永久固定策略：批注/橡皮各指独立，圈选只跟随首指，绝不让位给二指手势。
        const action = touch_pointer_down_action(state.drawMode, input.activeCount);
        if (action === 'ignore' || action === 'none') return;
        main_hide_pen_control_panel();
        if (action === 'region') {
            state._regionPointerId = ev.id;
            main_lasso_erase_begin(ev.position.x, ev.position.y);
            return;
        }
        if (action === 'draw') {
            main_start_draw_lane(ev.id, ev.position.x, ev.position.y,
                state.drawMode === 'eraser' ? 'erase' : 'draw');
        }
    });

    input.on('inputMove', (ev) => {
        if (state._pinchResidualDrag) {
            if (state._pinchResidualDragFingerId !== null && state._pinchResidualDragFingerId !== ev.id) return;
            state.canvasX = ev.position.x - state.startDragX;
            state.canvasY = ev.position.y - state.startDragY;
            main_update_canvas_position();
            main_update_gesture_velocity(false);
            main_update_transform_schedule(state.canvasX, state.canvasY, state.scale);
            return;
        }
        if (state.isPalmErasing) {
            main_update_palm_erase(ev.position.x, ev.position.y);
            return;
        }

        state.currentPressure = ev.originEvent?.pressure || 0.5;

        if (state.isRegionErasing) {
            if (touch_is_region_owner(state._regionPointerId, ev.id)) {
                main_lasso_erase_update(ev.position.x, ev.position.y);
            }
            return;
        }

        const lane = state._drawLanes.get(ev.id);
        if (!lane || !lane.active) return;
        main_append_lane_point(lane, ev.position.x, ev.position.y, false);
        if (lane.eraserHint) {
            main_update_lane_eraser_hint(lane, ev.position.x, ev.position.y);
        }
    });

    input.on('inputUp', async (ev) => {
        if (state._pinchResidualDrag) {
            if (state._pinchResidualDragFingerId !== null && state._pinchResidualDragFingerId !== ev.id) return;
            state._pinchResidualDrag = false;
            state._pinchResidualDragFingerId = null;
            dom.canvasWrapper.classList.remove('dragging');
            if (state.drawMode === 'move' && (Math.abs(state._gestureVx) > 2 || Math.abs(state._gestureVy) > 2)) {
                main_update_move_bound();
                main_update_canvas_position();
                main_start_momentum('xy');
            } else {
                main_update_canvas_transform_smooth(state.canvasX, state.canvasY, state.scale, 200);
            }
            return;
        }
        if (state.isPalmErasing) {
            if (input.activeCount < 4) {
                await main_end_palm_erase();
            }
            return;
        }
        if (state.isRegionErasing) {
            if (touch_is_region_owner(state._regionPointerId, ev.id)) {
                main_lasso_erase_update(ev.position.x, ev.position.y);
                await main_lasso_erase_commit();
                state._regionPointerId = null;
            }
            if (input.activeCount === 0) state._regionPointerId = null;
            return;
        }
        if (input.activeCount === 0) state._regionPointerId = null;
        const lane = state._drawLanes.get(ev.id);
        if (lane) {
            if (lane.active) {
                main_append_lane_point(lane, ev.position.x, ev.position.y, true);
                lane.active = false;
                main_hide_lane_eraser_hint(lane);
            }
            // 只抬起了一部分手指：其余手指继续画；全部抬起后再一起提交，保留各指实时预览。
            if (!state._drawSessionLanes.some(l => l.active)) {
                await main_finish_draw_session();
            }
            return;
        }
        if (!state.isScaling) {
            dom.canvasWrapper.classList.remove('dragging');
        }
    });

    // ------- 拖拽手势（用于 move 模式平移） -------
    const drag = new DragTapSource(input, { toleranceSet: TOLERANCE.DRAG });
    window._gestureDrag = drag;

    drag.onDragStarted = () => {
        if (state.isPalmErasing || state.isDrawing || state.isScaling || state.isRegionErasing) return;
        // 两指及以上交给 pinch 处理，单指拖拽不介入（防止与缩放锚点冲突）
        if (input.activeCount >= 2) return;
        state.isDragging = true;
        const lastEv = input.activeEvents[0];
        state.startDragX = (lastEv?.position.x || 0) - state.canvasX;
        state.startDragY = (lastEv?.position.y || 0) - state.canvasY;
        state._lastCanvasX = state.canvasX;
        state._lastCanvasY = state.canvasY;
        state._gestureVx = 0;
        state._gestureVy = 0;
        dom.canvasWrapper.classList.add('dragging');
    };

    drag.onDragDelta = (ev) => {
        if (!state.isDragging || state.isPalmErasing || state.isScaling) return;
        // 两指手势期间 pinch 全权负责位置，拖拽增量一律忽略
        if (input.activeCount >= 2) return;

        state.canvasX = ev.position.x - state.startDragX;
        state.canvasY = ev.position.y - state.startDragY;
        main_update_canvas_position();
        main_update_gesture_velocity(false);
        main_update_transform_schedule(state.canvasX, state.canvasY, state.scale);
    };

    drag.onDragCompleted = () => {
        if (!state.isDragging) return;
        state.isDragging = false;
        dom.canvasWrapper.classList.remove('dragging');

        if (state.drawMode === 'move' && (Math.abs(state._gestureVx) > 2 || Math.abs(state._gestureVy) > 2)) {
            main_update_move_bound();
            main_update_canvas_position();
            main_start_momentum('xy');
        } else {
            main_update_canvas_transform_smooth(state.canvasX, state.canvasY, state.scale, 200);
        }
    };

    // ------- 两指捏合（缩放 + 平移） -------
    const useV2 = DRAW_CONFIG.pinchZoomV2 === true;
    // 永久固定：只有移动模式可启动二指手势；批注/橡皮/圈选永远各指独立。
    const pinchOptions = {
        canStart: () => touch_pinch_allowed(state.drawMode)
    };
    const pinch = useV2 ? new PinchZoomSourceV2(input, pinchOptions) : new PinchZoomSource(input, pinchOptions);
    window._gesturePinch = pinch;

    pinch.onPinchStarted = (ev) => {
        main_cancel_smooth_transform();
        main_cancel_pending_transform();

        // 清除上一轮缩放/拖拽残留状态，防止与新 pinch 冲突
        state._pinchResidualDrag = false;
        state._pinchResidualDragFingerId = null;
        // 终止单指拖拽跟踪：若 pinch 前首指正在拖拽，其过期的抓取偏移
        // 会在 pinch 结束（isScaling=false）后覆写画布位置导致跳变
        state.isDragging = false;
        drag.cancelDrag();

        // 兜底清理任何遗留的未提交通道（正常锁定策略下批注/橡皮不会进入 pinch）。
        if (state._drawSessionLanes.length > 0) main_discard_draw_session();

        state.isScaling = true;
        state.startScale = state.scale;
        state._gestureRotating = false;
        // 摄像头与图片两种上下文都支持二指旋转（图片旋转写入该图自己的元数据）。
        state._gestureStartRotation = state.isCameraOpen
            ? (state.cameraRotation || 0)
            : main_fetch_current_image_rotation();
        state._gestureRotationTarget = state._gestureStartRotation;

        // 缩放边界阻尼器：消除贴墙时的触控噪声"呼吸"抖动
        state._zoomDamper ??= new ZoomWallDamper();
        state._zoomDamper.reset(state.scale, DRAW_CONFIG.minScale, DRAW_CONFIG.maxScaleImage);

        if (useV2) {
            // V2: 以两指中点为缩放锚点
            state.startMidCX = (ev.centerX - state.canvasX) / state.scale;
            state.startMidCY = (ev.centerY - state.canvasY) / state.scale;
        } else {
            // V1: 使用 PinchZoomSource 传入的 finger0，而非 getActivePositions()[0]，
            // 确保锚点计算与追踪手指完全一致
            if (ev.finger0) {
                state.startFinger0CX = (ev.finger0.x - state.canvasX) / state.scale;
                state.startFinger0CY = (ev.finger0.y - state.canvasY) / state.scale;
            }
        }
        state.startCanvasX = state.canvasX;
        state.startCanvasY = state.canvasY;
        dom.canvasWrapper.classList.add('dragging');
        dom.canvasWrapper.style.willChange = 'transform';
        state._lastCanvasX = state.canvasX;
        state._lastCanvasY = state.canvasY;
        state._gestureVx = 0;
        state._gestureVy = 0;
    };

    pinch.onPinchDelta = (ev) => {
        if (!state.isScaling) return;
        const maxScale = DRAW_CONFIG.maxScaleImage;
        let degFromStart = 0;
        let rotationJustStarted = false;

        // 单一旋转：一旦二指夹角超过旋转死区，就锁定为纯旋转手势，
        // 还原此前可能已累积的缩放/平移，并忽略后续两指距离与中点变化。
        // 这样旋转时图片、批注都不会被同时放大、缩小或拖动。
        if (useV2 && typeof ev.angleFromStart === 'number') {
            degFromStart = ev.angleFromStart * 180 / Math.PI;
            if (!state._gestureRotating && Math.abs(degFromStart) >= 8) {
                state._gestureRotating = true;
                rotationJustStarted = true;
                state.scale = state.startScale;
                state.canvasX = state.startCanvasX;
                state.canvasY = state.startCanvasY;
                state._gestureRotationTarget = (state._gestureStartRotation || 0) + degFromStart;
                main_update_move_bound();
                main_update_canvas_position();
            }
        }

        if (state._gestureRotating) {
            // 纯旋转阶段：不再执行任何缩放或平移。
        } else if (useV2) {
            // V2: 增量式缩放 + 中点锚点 + 边界阻尼（贴墙吸收噪声，累计越界 2% 才脱离）
            state.scale = state._zoomDamper.update(ev.scale);
            // 中点锚点：保持画布上初始中点位置跟随当前中点
            state.canvasX = ev.centerX - state.startMidCX * state.scale;
            state.canvasY = ev.centerY - state.startMidCY * state.scale;
        } else {
            // V1: 累积式缩放 + finger0 锚点
            const unclampedScale = state.startScale * ev.scale;
            state.scale = Math.max(DRAW_CONFIG.minScale, Math.min(maxScale, unclampedScale));

            if (state.scale !== unclampedScale) {
                // 缩放到达边界时同步重置 PinchZoomSource 内部参考距离，
                // 使后续 ev.scale 相对于当前手指距离而非 pinch 起始距离，
                // 消除边界处缩放死区（缩放回退时立即响应）
                const fdx = ev.finger0.x - ev.finger1.x;
                const fdy = ev.finger0.y - ev.finger1.y;
                pinch.resetScaleReference(Math.sqrt(fdx * fdx + fdy * fdy));
                state.startFinger0CX = (ev.finger0.x - state.canvasX) / state.scale;
                state.startFinger0CY = (ev.finger0.y - state.canvasY) / state.scale;
                state.startScale = state.scale;
            }

            state.canvasX = ev.finger0.x - state.startFinger0CX * state.scale;
            state.canvasY = ev.finger0.y - state.startFinger0CY * state.scale;
        }

        if (!state._gestureRotating) {
            main_update_move_bound();
            main_update_canvas_position();
        } else {
            // 进入纯旋转的首帧补齐起始到死区的角度；之后按增量累计，
            // 这样连续旋转跨过 ±180° 也不会反向跳变，更不会吞掉前 8°。
            let targetDeg = state._gestureRotationTarget;
            if (!rotationJustStarted && ev.angleDelta) {
                targetDeg += ev.angleDelta * 180 / Math.PI;
                state._gestureRotationTarget = targetDeg;
            }
            if (state.isCameraOpen) {
                main_set_camera_rotation(targetDeg);
            } else if (main_fetch_current_image_entry()) {
                main_set_current_image_rotation(targetDeg);
            }
        }

        main_update_gesture_velocity(true);

        // 脏检查 + rAF 节流（与拖拽路径对齐，避免每帧直接写 DOM）
        if (last_canvas_transform.x !== state.canvasX ||
            last_canvas_transform.y !== state.canvasY ||
            last_canvas_transform.scale !== state.scale) {
            main_update_transform_schedule(state.canvasX, state.canvasY, state.scale);
        }

        main_set_zooming();
    };

    pinch.onPinchCompleted = () => {
        state.isScaling = false;
        const completedByRotation = state._gestureRotating;
        if (state._gestureRotating) {
            state._gestureRotating = false;
            // 只有摄像头预览角度才保存为默认值；图片角度只属于那张图。
            if (state.isCameraOpen) main_save_rotation_setting(state.cameraRotation || 0);
        }
        dom.canvasWrapper.style.willChange = '';
        dom.canvasWrapper.classList.remove('dragging');
        main_cancel_zoom_debounce();

        // 缩放结束后：仍有手指在屏幕上的，进入残余拖拽模式，
        // 记录当前手指 ID，后续只接受该手指的 inputMove/inputUp。
        // 纯旋转手势不进入残余拖拽：单指继续移动不能又把图片拖走。
        if (!completedByRotation && input.activeCount >= 1 && state.drawMode === 'move') {
            const ev = input.activeEvents[0];
            if (ev) {
                state.isDragging = false;
                drag.cancelDrag();
                // 残余拖拽开始前清掉 CSS transition，避免后续逐帧直写 transform 变成补间
                main_cancel_smooth_transform();
                state._pinchResidualDrag = true;
                state._pinchResidualDragFingerId = ev.id;
                state.startDragX = ev.position.x - state.canvasX;
                state.startDragY = ev.position.y - state.canvasY;
                state._lastCanvasX = state.canvasX;
                state._lastCanvasY = state.canvasY;
                state._gestureVx = 0;
                state._gestureVy = 0;
                dom.canvasWrapper.classList.add('dragging');
            }
        } else if (!completedByRotation && input.activeCount === 0) {
            main_update_move_bound();
            main_update_canvas_position();

            if (Math.abs(state._gestureVx) > 2 || Math.abs(state._gestureVy) > 2) {
                main_start_momentum('xy');
            } else {
                main_update_canvas_transform_smooth(state.canvasX, state.canvasY, state.scale, 200);
            }
        }
    };

    // ------- 鼠标滚轮缩放 -------
    dom.canvasWrapper.addEventListener('wheel', main_handle_wheel, { passive: true });
}

// 设置面板事件
function main_setup_settings_events() {
    document.getElementById('btnRotateLeft')?.addEventListener('click', () => {
        main_update_image_rotation('left');
    });
    
    document.getElementById('btnRotateRight')?.addEventListener('click', () => {
        main_update_image_rotation('right');
    });

    // 任意角度旋转滑块：
    //   摄像头模式 → 调预览角度（可持久化为默认角度）
    //   图片模式   → 调"当前这张图"自己的角度（每张图独立，不重采样像素）
    const rotSlider = document.getElementById('cameraRotationSlider');
    rotSlider?.addEventListener('input', (ev) => {
        const deg = parseFloat(ev.target.value);
        if (Number.isNaN(deg)) return;
        if (state.isCameraOpen) main_set_camera_rotation(deg, false);
        else main_set_current_image_rotation(deg);
    });
    rotSlider?.addEventListener('change', (ev) => {
        const deg = parseFloat(ev.target.value);
        if (Number.isNaN(deg)) return;
        // 摄像头角度才需要写进配置；图片角度跟着这张图走，不落盘
        if (state.isCameraOpen) main_save_rotation_setting(deg);
    });
    // 微调角度：按下/拖动时按指针在滑块区域的水平位置直接映射到 0~359°，
    // 不再依赖原生 range 的 thumb 小步进，点哪里就立即转到对应刻度。
    if (rotSlider) {
        let rotPointerDown = false;
        const applyRotationFromPointer = (ev) => {
            const rect = rotSlider.getBoundingClientRect();
            if (!rect.width) return;
            const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
            const deg = Math.round(ratio * 359);
            rotSlider.value = String(deg);
            if (state.isCameraOpen) main_set_camera_rotation(deg, false);
            else main_set_current_image_rotation(deg);
        };
        rotSlider.addEventListener('pointerdown', (ev) => {
            rotPointerDown = true;
            try { rotSlider.setPointerCapture(ev.pointerId); } catch (_) {}
            applyRotationFromPointer(ev);
            ev.preventDefault();
        });
        rotSlider.addEventListener('pointermove', (ev) => {
            if (rotPointerDown) applyRotationFromPointer(ev);
        });
        const endRotPointer = (ev) => {
            if (!rotPointerDown) return;
            rotPointerDown = false;
            applyRotationFromPointer(ev);
            const deg = parseFloat(rotSlider.value);
            if (state.isCameraOpen && !Number.isNaN(deg)) main_save_rotation_setting(deg);
        };
        rotSlider.addEventListener('pointerup', endRotPointer);
        rotSlider.addEventListener('pointercancel', () => { rotPointerDown = false; });
    }
    main_sync_rotation_ui();

    // 亮度 / 对比度 / 黑白 控件
    const brightnessEl = document.getElementById('cameraBrightness');
    const brightnessVal = document.getElementById('cameraBrightnessValue');
    const contrastEl = document.getElementById('cameraContrast');
    const contrastVal = document.getElementById('cameraContrastValue');
    const grayscaleGroup = document.getElementById('cameraGrayscaleGroup');

    // brightness / contrast / grayscale input: only apply to current session (do not persist)
    brightnessEl?.addEventListener('input', (e) => {
        const v = parseInt(e.target.value, 10);
        state.camera_brightness = v;
        if (brightnessVal) brightnessVal.textContent = String(v);
        main_apply_camera_filters();
    });

    contrastEl?.addEventListener('input', (e) => {
        const v = parseInt(e.target.value, 10) / 100.0;
        state.camera_contrast = v;
        if (contrastVal) contrastVal.textContent = v.toFixed(2);
        main_apply_camera_filters();
    });

    grayscaleGroup?.addEventListener('click', (e) => {
        const btn = e.target.closest('.option-btn');
        if (!btn) return;
        const value = btn.dataset.value;
        grayscaleGroup.querySelectorAll('.option-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        grayscaleGroup.dataset.active = value;
        state.camera_grayscale = value === 'on' ? 1 : 0;
        main_apply_camera_filters();
    });

    // reset sliders
    document.getElementById('btnResetSliders')?.addEventListener('click', () => {
        const brightnessInput = document.getElementById('cameraBrightness');
        const brightnessVal = document.getElementById('cameraBrightnessValue');
        const contrastInput = document.getElementById('cameraContrast');
        const contrastVal = document.getElementById('cameraContrastValue');
        const grayscaleGroup = document.getElementById('cameraGrayscaleGroup');

        if (brightnessInput) {
            brightnessInput.value = '10';
            state.camera_brightness = 10;
            if (brightnessVal) brightnessVal.textContent = '10';
        }
        if (contrastInput) {
            contrastInput.value = '140';
            state.camera_contrast = 1.4;
            if (contrastVal) contrastVal.textContent = '1.40';
        }
        if (grayscaleGroup) {
            grayscaleGroup.querySelectorAll('.option-btn').forEach(b => b.classList.remove('active'));
            const offBtn = grayscaleGroup.querySelector('.option-btn[data-value="off"]');
            if (offBtn) {
                offBtn.classList.add('active');
                grayscaleGroup.dataset.active = 'off';
            }
            state.camera_grayscale = 0;
        }
        main_apply_camera_filters();
    });
}

// 点击外部关闭面板
function main_setup_click_outside() {
    document.addEventListener('click', (e) => {
        const panel = dom.penControlPanel;
        const isClickInsidePanel = panel.contains(e.target);
        const isClickOnBtnComment = dom.btnComment.contains(e.target);
        const isClickOnBtnEraser = dom.btnEraser.contains(e.target);
        // 阅读器模式也有自己的笔/橡皮按钮
        const drCommentBtn = document.getElementById('drBtnComment');
        const drEraserBtn = document.getElementById('drBtnEraser');
        const isClickOnDrBtnComment = drCommentBtn?.contains(e.target);
        const isClickOnDrBtnEraser = drEraserBtn?.contains(e.target);
        // 小黑板自己的笔/橡皮按钮
        const bbCommentBtn = document.getElementById('bbBtnComment');
        const bbEraserBtn = document.getElementById('bbBtnEraser');
        const isClickOnBbBtnComment = bbCommentBtn?.contains(e.target);
        const isClickOnBbBtnEraser = bbEraserBtn?.contains(e.target);
        
        if (!isClickInsidePanel && !isClickOnBtnComment && !isClickOnBtnEraser
            && !isClickOnDrBtnComment && !isClickOnDrBtnEraser
            && !isClickOnBbBtnComment && !isClickOnBbBtnEraser) {
            main_hide_pen_control_panel();
        }
        
        const settingsPanel = dom.settingsPanel;
        const isClickInsideSettings = settingsPanel.contains(e.target);
        const isClickOnBtnSettings = dom.btnSettings.contains(e.target);

        // 刚由齿轮打开的面板：本次 click 不关它（否则会出现"点了没反应"）
        if (Date.now() - (window.__settingsOpenedAt || 0) < 250) return;

        if (!isClickInsideSettings && !isClickOnBtnSettings) {
            main_hide_settings_panel();
        }
    });
}

// 模式切换事件
function main_setup_mode_events() {
    dom.btnMove.addEventListener('click', () => {
        main_update_mode('move');
    });
    dom.btnComment.addEventListener('click', () => {
        if (state.drawMode === 'comment') {
            main_show_pen_control_panel(dom.btnComment, 'comment');
        } else {
            main_update_mode('comment');
        }
    });
    dom.btnEraser.addEventListener('click', () => {
        if (state.drawMode === 'eraser' && !DRAW_CONFIG.eraserSpeedEnabled) {
            main_show_pen_control_panel(dom.btnEraser, 'eraser');
        } else {
            main_update_mode('eraser');
        }
    });
    if (dom.btnRegionErase) {
        dom.btnRegionErase.addEventListener('click', () => {
            main_update_mode('region');
        });
    }
}

// 切换模式
async function main_update_mode(mode) {
    const bb = window.blackboardManager;
    if (bb?.is_open) {
        // 通过 DrawingEngine 提交未完成的多指通道（旧单笔路径保持兼容）。
        if (bb.drawing_engine?._lane_session?.length > 0) {
            await bb.drawing_engine.finish_active_lanes();
        } else if (bb.drawing_engine?.is_drawing) {
            bb.drawing_engine.is_drawing = false;
            if (bb.drawing_engine.current_stroke) {
                await bb.drawing_engine._submit_stroke();
            }
        }
        bb.draw_mode = mode;
        bb.drawing_engine?.set_draw_mode(mode);

        if (mode !== 'region') bb._cancel_region_erase?.();
        [dom.btnMove, dom.btnComment, dom.btnEraser, dom.btnRegionErase].forEach(btn => {
            btn.classList.remove('primary-btn');
        });

        switch (mode) {
            case 'move':
                if (dom.btnMove) dom.btnMove.classList.add('primary-btn');
                if (bb.bb_wrapper) bb.bb_wrapper.style.cursor = 'grab';
                bb.drawing_engine?._hide_eraser_hint();
                main_update_camera_frame_rate(null);
                break;
            case 'comment':
                if (dom.btnComment) dom.btnComment.classList.add('primary-btn');
                if (bb.bb_wrapper) bb.bb_wrapper.style.cursor = 'crosshair';
                bb.drawing_engine?._hide_eraser_hint();
                main_update_pen_style();
                main_enter_annotate_camera_fps();
                break;
            case 'eraser':
                if (dom.btnEraser) dom.btnEraser.classList.add('primary-btn');
                bb.drawing_engine?.set_draw_mode(mode);
                main_update_eraser_style();
                main_enter_annotate_camera_fps();
                break;
            case 'region':
                if (dom.btnRegionErase) dom.btnRegionErase.classList.add('primary-btn');
                if (bb.bb_wrapper) bb.bb_wrapper.style.cursor = 'crosshair';
                bb.drawing_engine?._hide_eraser_hint();
                main_show_toast(window.i18n?.format_translate('toolbar.regionEraseHint') || '随手画一个圈（不用闭合），圈内笔迹将被擦除');
                break;
        }

        console.log(`[黑板] 切换到 ${mode} 模式`);
        return;
    }

    // 切换模式前提交当前未完成的笔画并重置绘制状态（含多指通道）。
    if (state._drawSessionLanes.length > 0) {
        await main_finish_draw_session({ commit: true });
    } else if (state.isDrawing) {
        state.isDrawing = false;
        main_hide_drawing_mode();
        await main_submit_stroke();
        batchDrawManager.batch_draw_delete_all();
    }
    state.isDragging = false;
    state.isScaling = false;
    main_cancel_zoom_debounce();
    main_lasso_erase_cancel();
    
    main_hide_pen_control_panel();
    
    [dom.btnMove, dom.btnComment, dom.btnEraser, dom.btnRegionErase].forEach(btn => {
        btn?.classList.remove('primary-btn');
    });
    
    dom.canvasWrapper.classList.remove('drawing', 'dragging');
    
    state.drawMode = mode;
    
    // 批注模式下延迟缩放启动，防止绘画中误触
    if (window._gesturePinch) {
        window._gesturePinch.startDelayMs = (mode !== 'move') ? 200 : 0;
    }
    
    switch (mode) {
        case 'move':
            dom.btnMove.classList.add('primary-btn');
            dom.canvasWrapper.style.cursor = 'grab';
            main_hide_eraser_hint();
            main_update_camera_frame_rate(null);
            break;
        case 'comment':
            dom.btnComment.classList.add('primary-btn');
            dom.canvasWrapper.classList.add('drawing');
            dom.canvasWrapper.style.cursor = 'crosshair';
            main_hide_eraser_hint();
            main_update_pen_style();
            main_enter_annotate_camera_fps();
            break;
        case 'eraser':
            dom.btnEraser.classList.add('primary-btn');
            main_update_eraser_style();
            main_enter_annotate_camera_fps();
            break;
        case 'region':
            if (dom.btnRegionErase) dom.btnRegionErase.classList.add('primary-btn');
            dom.canvasWrapper.style.cursor = 'crosshair';
            main_hide_eraser_hint();
            main_enter_annotate_camera_fps();
            main_show_toast(window.i18n?.format_translate('toolbar.regionEraseHint') || '随手画一个圈（不用闭合），圈内笔迹将被擦除');
            break;
    }
    
    console.log(`切换到 ${mode} 模式`);
}

// 工具按钮事件
function main_setup_tool_events() {
    const dispatch_undo = () => {
        if (window.blackboardManager?.is_open) {
            window.blackboardManager.handle_undo();
        } else if (window.documentReaderManager?.is_open) {
            window.documentReaderManager.handle_undo();
        } else {
            main_handle_undo();
        }
    };
    const dispatch_redo = () => {
        if (window.blackboardManager?.is_open) {
            window.blackboardManager.handle_redo();
        } else if (window.documentReaderManager?.is_open) {
            window.documentReaderManager.handle_redo();
        } else {
            main_handle_redo();
        }
    };
    dom.btnUndo.addEventListener('click', dispatch_undo);
    if (dom.btnRedo) dom.btnRedo.addEventListener('click', dispatch_redo);
    document.getElementById('btnZoomIn')?.addEventListener('click', main_zoom_in);
    document.getElementById('btnZoomOut')?.addEventListener('click', main_zoom_out);
    // 设置窗口中的「切换摄像头」按钮通过事件请求主窗口执行。
    try {
        window.__TAURI__?.event.listen('camera-switch-requested', () => main_handle_switch_camera());
    } catch (_) {}

    // 键盘快捷键：Ctrl+Z 撤销，Ctrl+Y / Ctrl+Shift+Z 恢复
    window.addEventListener('keydown', (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        const el = document.activeElement;
        const tag = (el?.tagName || '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
        const k = (e.key || '').toLowerCase();
        if (k === 'z' && !e.shiftKey) {
            e.preventDefault();
            dispatch_undo();
        } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
            e.preventDefault();
            dispatch_redo();
        }
    });

    dom.btnPhoto.addEventListener('click', main_save_photo);
    if (dom.btnSwitchCamera) dom.btnSwitchCamera.addEventListener('click', main_handle_switch_camera);
    if (dom.btnExport) dom.btnExport.addEventListener('click', main_handle_export_image);
    dom.btnLight.addEventListener('click', main_handle_light_toggle);
    // 展台灯状态同步（来自设置页或其它窗口的开关操作）
    if (window.__TAURI__) {
        try {
            window.__TAURI__.event.listen('camera-light-changed', (event) => {
                const isOn = event.payload?.isOn;
                if (isOn === undefined) return;
                window.__lightOn = isOn;
                window.__savedLightState = isOn;
                const img = dom.btnLight?.querySelector('img');
                if (isOn) {
                    dom.btnLight?.classList.add('active');
                    if (img) img.src = ThemeManager.theme_fetch_icon_path('light');
                } else {
                    dom.btnLight?.classList.remove('active');
                    if (img) img.src = ThemeManager.theme_fetch_icon_path('light-off');
                }
            });
        } catch (_) {}
    }
    dom.btnSettings.addEventListener('click', main_show_settings);
    dom.btnSave.addEventListener('click', main_handle_file_sidebar_toggle);
    dom.btnMinimize.addEventListener('click', main_hide_window);
    dom.btnMenu.addEventListener('click', main_handle_menu_toggle);
    dom.btnExpand.addEventListener('click', main_handle_sidebar_toggle);
    dom.btnBlackboard.addEventListener('click', async () => {
        // 如果阅读器已打开，先关闭阅读器再打开小黑板
        if (window.documentReaderManager?.is_open) {
            await window.documentReaderManager.close();
        }
        const bb = await window.blackboard_ensure_loaded(dom.canvasContainer);
        if (bb) {
            if (bb.is_open) {
                bb.close();
            } else {
                bb.open();
            }
        }
    });
}

// 菜单弹出
function main_handle_menu_toggle() {
    const existingMenu = document.getElementById('menuPopup');
    if (existingMenu) {
        main_hide_menu();
    } else {
        main_show_menu();
    }
}

function main_show_menu() {
    const menuPopup = document.createElement('div');
    menuPopup.id = 'menuPopup';
    menuPopup.className = 'menu-popup';
    menuPopup.innerHTML = `
        <button class="menu-item" id="menuSettings">
            ${ThemeManager.theme_fetch_icon('settings', { alt: window.i18n?.format_translate('toolbar.settings') || '设置' })}
            ${window.i18n?.format_translate('toolbar.settings') || '设置'}
        </button>
        <button class="menu-item" id="menuLoadDatabase">
            ${ThemeManager.theme_fetch_icon('folder', { alt: '加载数据库' })}
            加载数据库
        </button>
        <button class="menu-item" id="menuExportRun">
            ${ThemeManager.theme_fetch_icon('file-earmark-image-fill', { alt: '导出本次运行' })}
            导出本次运行
        </button>
        <button class="menu-item" id="menuClose">
            ${ThemeManager.theme_fetch_icon('close', { alt: window.i18n?.format_translate('common.close') || '关闭' })}
            ${window.i18n?.format_translate('common.close') || '关闭'}
        </button>
    `;
    
    dom.canvasContainer.appendChild(menuPopup);
    
    document.getElementById('menuSettings').addEventListener('click', () => {
        main_hide_menu();
        main_show_settings_window();
    });
    
    document.getElementById('menuClose').addEventListener('click', () => {
        main_hide_menu();
        main_submit_close_window();
    });
    document.getElementById('menuLoadDatabase').addEventListener('click', () => {
        main_show_load_database_dialog();
    });
    document.getElementById('menuExportRun').addEventListener('click', () => {
        main_hide_menu();
        main_handle_export_image();
    });
    
    setTimeout(() => {
        document.addEventListener('click', main_handle_menu_outside_click);
    }, 0);
}

function main_hide_menu() {
    const menuPopup = document.getElementById('menuPopup');
    if (menuPopup) {
        menuPopup.remove();
    }
    document.removeEventListener('click', main_handle_menu_outside_click);
}

function main_handle_menu_outside_click(e) {
    const menuPopup = document.getElementById('menuPopup');
    const btnMenu = dom.btnMenu;
    
    if (menuPopup && !menuPopup.contains(e.target) && !btnMenu.contains(e.target)) {
        main_hide_menu();
    }
}

// 展台灯开关
// 状态统一存放在 window 上：camera.js / document_reader.js 通过
// window.__savedLightState / window.__lightOn 读写同一份状态，
// 模块级变量会与之割裂导致重开摄像头/关闭阅读器后灯状态无法恢复
window.__lightOn = window.__lightOn === true;
window.__savedLightState = window.__savedLightState === true;
let __lightToggleBusy = false;

async function main_handle_light_toggle() {
    if (!window.__TAURI__ || !window.__lightAvailable) return;
    // in-flight 防抖：上次 HID 写入未完成前忽略重复点击，防止并发 invoke 状态翻转
    if (__lightToggleBusy) return;
    __lightToggleBusy = true;
    try {
        const { invoke } = window.__TAURI__.core;
        const img = dom.btnLight?.querySelector('img');
        if (window.__lightOn) {
            await invoke('camera_light_off');
            window.__lightOn = false;
            dom.btnLight?.classList.remove('active');
            if (img) img.src = ThemeManager.theme_fetch_icon_path('light-off');
        } else {
            await invoke('camera_light_on');
            window.__lightOn = true;
            dom.btnLight?.classList.add('active');
            if (img) img.src = ThemeManager.theme_fetch_icon_path('light');
        }
        window.__savedLightState = window.__lightOn;
    } catch (e) {
        console.error('展台灯控制失败:', e);
    } finally {
        __lightToggleBusy = false;
    }
}

async function main_light_off() {
    if (!window.__TAURI__ || !window.__lightAvailable || !window.__lightOn) return;
    try {
        await window.__TAURI__.core.invoke('camera_light_off');
        window.__lightOn = false;
        dom.btnLight?.classList.remove('active');
        const img = dom.btnLight?.querySelector('img');
        if (img) img.src = ThemeManager.theme_fetch_icon_path('light-off');
    } catch (e) {
        console.error('展台灯关闭失败:', e);
    }
}

// 最小化窗口
async function main_hide_window() {
    if (window.__TAURI__?.window?.getCurrentWindow) {
        const appWindow = window.__TAURI__.window.getCurrentWindow();
        
        // 如果摄像头开启，先关闭摄像头
        if (state.isCameraOpen) {
            await main_update_camera_state(false);
            state.wasCameraOpenBeforeMinimize = true;
            console.log('摄像头已关闭（最小化）');
        }
        
        await appWindow.minimize();
        console.log('窗口已最小化');
    } else {
        console.log('Tauri API 不可用');
    }
}

// 监听窗口最小化和恢复事件
function main_setup_minimize_listeners() {
    if (window.__TAURI__) {
        const { getCurrentWindow } = window.__TAURI__.window;
        
        let isRestoring = false;
        
        const main_handle_restore = async () => {
            if (isRestoring) return;
            isRestoring = true;
            try {
                await main_init_camera_if_needed();
            } finally {
                setTimeout(() => {
                    isRestoring = false;
                }, 300);
            }
        };
        
        getCurrentWindow().listen('tauri://restore', main_handle_restore);
        getCurrentWindow().listen('tauri://show', main_handle_restore);
        getCurrentWindow().listen('tauri://focus', main_handle_restore);
    }
}

// 恢复摄像头（如果需要）
async function main_init_camera_if_needed() {
    // 如果之前摄像头是开启的，重新开启摄像头
    if (state.wasCameraOpenBeforeMinimize && !state.isCameraOpen) {
        try {
            await main_update_camera_state(true);
            console.log('摄像头已重新开启');
            // 只有在成功开启后才重置状态
            state.wasCameraOpenBeforeMinimize = false;
        } catch (error) {
            console.error('重新开启摄像头失败:', error);
            // 开启失败时保持状态，以便下次尝试
        }
    }
}

// 关闭窗口
async function main_submit_close_window() {
    if (window.__TAURI__?.window?.getCurrentWindow) {
        // 正常关闭：把当前展示图写成数据库新版本并释放后再关窗口。
        try {
            if (state.currentImage && state.currentImageIndex >= 0 && !state.isCameraOpen) {
                await main_session_flush_current({ release: true });
                await sessionStore.writeManifest(state.imageList);
            }
        } catch (e) { console.error('[session] 关闭前保存失败:', e); }
        await window.documentReaderManager?.delete_annotation_cache_files?.();
        const appWindow = window.__TAURI__.window.getCurrentWindow();
        await appWindow.close();
        console.log('窗口已关闭');
    } else {
        console.log('Tauri API 不可用');
    }
}

// 动态构建画笔预设按钮
function main_build_pen_presets(presets) {
    const container = dom.penSizePresets;
    container.querySelectorAll('.size-preset-btn').forEach(b => b.remove());
    const valueSpan = container.querySelector('.pen-size-label');
    presets.forEach(value => {
        const btn = document.createElement('button');
        btn.className = 'size-preset-btn';
        btn.dataset.value = value;
        btn.style.setProperty('--dot-size', Math.round(value + 4) + 'px');
        btn.addEventListener('click', () => {
            DRAW_CONFIG.penWidth = value;
            container.querySelectorAll('.size-preset-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            dom.penSizeValue.textContent = `${value}px`;
            if (state.drawMode === 'comment') {
                main_update_pen_style();
            }
        });
        container.insertBefore(btn, valueSpan);
    });
    const active = container.querySelector(`[data-value="${DRAW_CONFIG.penWidth}"]`);
    if (active) active.classList.add('active');
    main_update_pen_preset_dot_color();
    dom.penSizeValue.textContent = `${DRAW_CONFIG.penWidth}px`;
}

// 动态构建橡皮擦预设按钮
function main_build_eraser_presets(presets) {
    const container = dom.eraserSizePresets;
    container.querySelectorAll('.size-preset-btn').forEach(b => b.remove());
    const valueSpan = container.querySelector('.pen-size-label');
    presets.forEach(value => {
        const btn = document.createElement('button');
        btn.className = 'size-preset-btn';
        btn.dataset.value = value;
        const maxVal = Math.max(...presets);
        const minVal = Math.min(...presets);
        const range = maxVal - minVal || 1;
        const dot = 4 + (value - minVal) / range * 24;
        btn.style.setProperty('--dot-size', Math.round(dot) + 'px');
        btn.addEventListener('click', () => {
            DRAW_CONFIG.eraserSize = value;
            container.querySelectorAll('.size-preset-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            dom.eraserSizeValue.textContent = `${value}px`;
            main_update_eraser_hint_size();
            if (window.blackboardManager?.drawing_engine) {
                window.blackboardManager.drawing_engine.refresh_eraser_hint_size();
            }
            if (state.drawMode === 'eraser') {
                main_update_eraser_style();
            }
        });
        container.insertBefore(btn, valueSpan);
    });
    const active = container.querySelector(`[data-value="${DRAW_CONFIG.eraserSize}"]`);
    if (active) active.classList.add('active');
    dom.eraserSizeValue.textContent = `${DRAW_CONFIG.eraserSize}px`;
}

// 笔触控制事件
function main_setup_pen_control_events() {
    main_build_pen_presets(DRAW_CONFIG.penSizePresets);
    main_build_eraser_presets(DRAW_CONFIG.eraserSizePresets);
    
    // 颜色按钮点击事件
    const colorButtons = document.querySelectorAll('.pen-color-btn');
    colorButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            const index = parseInt(btn.dataset.index);
            const color = DRAW_CONFIG.penColors[index];
            if (color) {
                DRAW_CONFIG.penColor = color;
                main_update_pen_preset_dot_color();
                
                // 更新选中状态
                colorButtons.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                
                if (state.drawMode === 'comment') {
                    main_update_pen_style();
                }
            }
        });
    });
    
    // 橡皮清空滑块 — 滑到最右触发清空
    const clearSlider = document.getElementById('eraserClearSlider');
    const hintText = document.getElementById('eraserHintText');
    if (clearSlider) {
        const onInput = () => {
            const pct = clearSlider.value;
            clearSlider.style.setProperty('--fill', pct + '%');
            if (hintText) hintText.classList.toggle('hidden', pct !== '0');
            if (pct === '100') {
                if (window.blackboardManager?.is_open) {
                    window.blackboardManager.handle_clear();
                } else if (window.documentReaderManager?.is_open) {
                    window.documentReaderManager.handle_clear();
                } else {
                    main_delete_all_drawings();
                }
                clearSlider.value = '0';
                clearSlider.style.setProperty('--fill', '0%');
            }
        };
        clearSlider.addEventListener('input', onInput);
        // 离手后自动退回
        clearSlider.addEventListener('pointerup', () => {
            if (clearSlider.value === '100') return;
            clearSlider.value = '0';
            clearSlider.style.setProperty('--fill', '0%');
            if (hintText) hintText.classList.remove('hidden');
        });
        // 初始化
        clearSlider.style.setProperty('--fill', '0%');
    }

    // 初始化颜色按钮
    main_update_color_buttons();

    // ---- 自定义调色板 ----
    main_setup_custom_color_picker();
}

// ====== 自定义调色板（任意颜色） ======

// 最近用过的自定义颜色（最多 8 个），持久化到设置里
const CUSTOM_COLOR_SLOTS_MAX = 8;

function main_normalize_hex(hex) {
    if (typeof hex !== 'string') return null;
    let s = hex.trim().toLowerCase();
    if (!s.startsWith('#')) s = '#' + s;
    if (/^#[0-9a-f]{3}$/.test(s)) {
        s = '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    }
    if (!/^#[0-9a-f]{6}$/.test(s)) return null;
    return s;
}

function main_setup_custom_color_picker() {
    const panel = dom.penControlPanel;
    const customBtn = document.getElementById('penColorCustom');
    const picker = document.getElementById('penColorPicker');
    if (!panel || !customBtn || !picker) return;

    // 同步取色器初值
    picker.value = main_normalize_hex(DRAW_CONFIG.penColor) || '#ef4444';

    // 点彩虹色块 → label 自动把点击转发给内部 input，弹出系统调色盘
    // （这里只需拦截冒泡，避免面板被画布事件关掉）
    customBtn.addEventListener('click', (e) => e.stopPropagation());
    customBtn.addEventListener('pointerdown', (e) => e.stopPropagation());

    // 系统调色盘里拖动时实时生效
    picker.addEventListener('input', () => {
        main_apply_custom_color(picker.value, false);
    });

    // 关闭调色盘后记住这个颜色
    picker.addEventListener('change', () => {
        main_apply_custom_color(picker.value, true);
    });

    // 阻止面板上的 pointer 事件穿透到画布
    panel.addEventListener('pointerdown', (e) => e.stopPropagation());
    panel.addEventListener('pointerup', (e) => e.stopPropagation());

    // 面板显示时同步一次取色器当前值
    window.main_sync_custom_color_picker = () => {
        const cur = main_normalize_hex(DRAW_CONFIG.penColor);
        if (cur) picker.value = cur;
    };
}

/**
 * 把自定义色块的中心小圆点同步成当前选中的颜色
 * @param {string|null} color
 */
function main_sync_custom_color_swatch(color) {
    const customBtn = document.getElementById('penColorCustom');
    if (!customBtn) return;
    if (color) {
        customBtn.style.setProperty('--pen-custom-color', color);
    } else {
        customBtn.style.removeProperty('--pen-custom-color');
    }
}

/**
 * 应用自定义颜色
 * @param {string} hex
 * @param {boolean} remember - 是否记录到"最近使用"
 */
function main_apply_custom_color(hex, remember) {
    const color = main_normalize_hex(hex);
    if (!color) return;

    DRAW_CONFIG.penColor = color;

    // 实时同步笔触
    if (state.drawMode === 'comment') main_update_pen_style();
    main_update_pen_preset_dot_color();
    main_sync_custom_color_swatch(color);
    main_update_color_button_active();

    if (remember) main_remember_custom_color(color);
}

function main_remember_custom_color(color) {
    // 自定义颜色直接作为当前笔色使用，并持久化，下次启动自动恢复
    DRAW_CONFIG.penColor = color;
    main_persist_custom_color(color);
}

function main_persist_custom_color(color) {
    // 画笔颜色/最近自定义颜色只属于本次运行，不写入配置文件。
}

/**
 * 启动时恢复上次用的自定义颜色（由 init.js 在设置加载完成后调用）
 * @param {string} hex
 */
function main_restore_custom_color(hex) {
    const color = main_normalize_hex(hex);
    if (!color) return;

    const picker = document.getElementById('penColorPicker');
    if (picker) picker.value = color;

    DRAW_CONFIG.penColor = color;
    main_update_color_button_active();
    main_sync_custom_color_swatch(color);
}
window.main_restore_custom_color = main_restore_custom_color;

// RGB转十六进制颜色
function main_calc_rgb_to_hex(r, g, b) {
    return '#' + [r, g, b].map(x => {
        const hex = x.toString(16);
        return hex.length === 1 ? '0' + hex : hex;
    }).join('');
}

function main_update_color_buttons() {
    const colorButtons = document.querySelectorAll('.pen-color-btn');
    colorButtons.forEach((btn, index) => {
        if (DRAW_CONFIG.penColors[index]) {
            btn.dataset.color = DRAW_CONFIG.penColors[index];
            btn.style.backgroundColor = DRAW_CONFIG.penColors[index];
            btn.title = window.i18n?.format_translate('settings.colorN', { n: index + 1 }) || `颜色${index + 1}`;
            
            if (DRAW_CONFIG.penColors[index].toLowerCase() === '#000000') {
                btn.classList.add('dark-color');
            } else {
                btn.classList.remove('dark-color');
            }
            
            if (DRAW_CONFIG.penColors[index].toLowerCase() === '#ffffff') {
                btn.classList.add('light-color');
            } else {
                btn.classList.remove('light-color');
            }
        }
    });
    main_update_color_button_active();
}

function main_update_color_button_active() {
    const colorButtons = document.querySelectorAll('.pen-color-btn');
    let matched = false;
    colorButtons.forEach(btn => {
        btn.classList.remove('active');
        if (btn.dataset.color === DRAW_CONFIG.penColor) {
            btn.classList.add('active');
            matched = true;
        }
    });
    // 当前笔色不在 15 个预设里（说明用的是自定义调色盘）→ 高亮彩虹色块
    if (!matched) {
        const customBtn = document.getElementById('penColorCustom');
        if (customBtn && main_normalize_hex(DRAW_CONFIG.penColor)) {
            customBtn.classList.add('active');
        }
    }
    main_update_pen_preset_dot_color();
}

function main_update_pen_preset_dot_color() {
    dom.penSizePresets.querySelectorAll('.size-preset-btn').forEach(btn => {
        btn.style.setProperty('--dot-color', DRAW_CONFIG.penColor);
    });
}

// 设置笔触样式
function main_update_pen_style() {
    main_reset_context_state();
}

function main_update_eraser_style() {
    main_reset_context_state();
}

function main_start_drawing_mode() {
    dom.canvasWrapper.classList.add('drawing');
}

function main_hide_drawing_mode() {
    dom.canvasWrapper.classList.remove('drawing');
}

// 橡皮提示框 — 固定屏幕像素尺寸，不随缩放变化
function main_update_eraser_hint_size() {
    dom.eraserHint.style.width = `${DRAW_CONFIG.eraserSize}px`;
    dom.eraserHint.style.height = `${DRAW_CONFIG.eraserSize}px`;
}

function main_show_eraser_hint() {
    dom.eraserHint.classList.add('active');
}

function main_hide_eraser_hint() {
    dom.eraserHint.classList.remove('active');
    if (eraserHintRafId !== null) {
        cancelAnimationFrame(eraserHintRafId);
        eraserHintRafId = null;
    }
    eraserHintPendingPos = null;
}

function main_show_pen_control_panel(targetBtn, mode) {
    const panel = dom.penControlPanel;
    if (!panel) return;
    
    const btnRect = targetBtn.getBoundingClientRect();
    const containerRect = document.querySelector('.main-function').getBoundingClientRect();
    
    const penSizeControl = panel.querySelector('.pen-size-presets:nth-child(1)');
    const colorButtons = panel.querySelector('.pen-color-buttons');
    const eraserSizeControl = panel.querySelector('.pen-size-presets:nth-child(3)');
    
    if (mode === 'comment') {
        if (penSizeControl) penSizeControl.style.display = 'flex';
        if (colorButtons) colorButtons.style.display = 'grid';
        if (eraserSizeControl) eraserSizeControl.style.display = 'none';
    } else if (mode === 'eraser') {
        if (penSizeControl) penSizeControl.style.display = 'none';
        if (colorButtons) colorButtons.style.display = 'none';
        if (eraserSizeControl) eraserSizeControl.style.display = DRAW_CONFIG.eraserSpeedEnabled ? 'none' : 'flex';
    }
    
    // 重置面板布局 → 强制重排获取准确尺寸 → 计算并约束位置
    panel.style.position = 'absolute';
    panel.style.bottom = 'auto';
    panel.style.top = 'auto';
    panel.style.right = 'auto';
    panel.style.left = 'auto';
    panel.style.visibility = 'hidden';
    panel.style.opacity = '0';
    panel.classList.remove('visible');
    
    panel.offsetHeight;
    
    const panelWidth = panel.offsetWidth || (mode === 'comment' ? 380 : 240);
    const panelHeight = panel.offsetHeight || 120;
    
    let left = btnRect.left - containerRect.left + (btnRect.width / 2) - (panelWidth / 2);
    let top = btnRect.top - containerRect.top - panelHeight - 15;
    
    const containerPadding = 10;
    left = Math.max(containerPadding, Math.min(left, containerRect.width - panelWidth - containerPadding));
    
    // 面板顶部超出容器时改显示在按钮下方
    if (top < containerPadding) {
        top = btnRect.bottom - containerRect.top + 15;
    }
    
    // 设置最终位置并显示面板
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.visibility = 'visible';
    panel.style.opacity = '1';
    panel.classList.add('visible');

    // 同步"自定义颜色"取色器的当前值
    if (typeof window.main_sync_custom_color_picker === 'function') {
        window.main_sync_custom_color_picker();
    }
}

function main_hide_pen_control_panel() {
    const panel = dom.penControlPanel;
    if (!panel.classList.contains('visible')) return;
    panel.classList.remove('visible');
    panel.style.opacity = '0';
    panel.style.visibility = 'hidden';
}

let eraserHintRafId = null;
let eraserHintPendingPos = null;

function main_update_eraser_hint_position(clientX, clientY) {
    eraserHintPendingPos = { clientX, clientY };

    if (eraserHintRafId !== null) return;

    eraserHintRafId = requestAnimationFrame(() => {
        eraserHintRafId = null;
        if (!eraserHintPendingPos) return;

        const { clientX, clientY } = eraserHintPendingPos;
        eraserHintPendingPos = null;

        const rect = main_fetch_cached_canvas_rect();
        const x = clientX - rect.left;
        const y = clientY - rect.top;
        dom.eraserHint.style.left = `${x}px`;
        dom.eraserHint.style.top = `${y}px`;
        dom.eraserHint.style.transform = 'translate(-50%, -50%)';

        if (state.drawMode === 'eraser' && state.isDrawing) {
            const scale = state.scale || 1;
            const hintSize = (state.cachedDrawLineWidth || DRAW_CONFIG.eraserSize) * scale;
            dom.eraserHint.style.width = `${hintSize}px`;
            dom.eraserHint.style.height = `${hintSize}px`;
        }
    });
}

// ====== 手掌擦除 ======

function main_is_palm_pointer(e) {
    const mod = window.__palmEraser;
    if (!mod) return { isPalm: false, width: 0, height: 0 };
    return mod.is_palm_by_pointer(e);
}

function main_show_palm_eraser_hint() {
    if (!dom.palmEraserHint) return;
    dom.palmEraserHint.classList.add('active');
}

function main_hide_palm_eraser_hint() {
    if (!dom.palmEraserHint) return;
    dom.palmEraserHint.classList.remove('active');
}

function main_update_palm_eraser_hint(clientX, clientY, size) {
    if (!dom.palmEraserHint) return;
    const rect = main_fetch_cached_canvas_rect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const visualSize = size * main_fetch_safe_scale();
    dom.palmEraserHint.style.width = `${visualSize}px`;
    dom.palmEraserHint.style.height = `${visualSize}px`;
    dom.palmEraserHint.style.left = `${x}px`;
    dom.palmEraserHint.style.top = `${y}px`;
    dom.palmEraserHint.style.transform = 'translate(-50%, -50%)';
}

let _palmSession = null;
function main_get_palm_session() {
    if (!_palmSession && window.__palmEraser) {
        _palmSession = new window.__palmEraser.PalmEraserSession({
            defaultEraserSize: DRAW_CONFIG.palmEraserSize,
            getCanvasRect: () => dom.canvasWrapper.getBoundingClientRect(),
            getScale: main_fetch_safe_scale,
            toCanvas: (clientX, clientY) => main_client_to_canvas(clientX, clientY),
            showHint: main_show_palm_eraser_hint,
            updateHint: main_update_palm_eraser_hint,
            hideHint: main_hide_palm_eraser_hint,
            saveStrokePoint: (fromX, fromY, toX, toY) => main_save_stroke_point(fromX, fromY, toX, toY),
            submitStroke: () => main_submit_stroke(),
            onSessionStart(stroke, session) {
                state.isPalmErasing = true;
                state.savedDrawMode = state.drawMode;
                state.drawMode = 'eraser';
                state.palmEraserSize = session.palmEraserSize;
                state.currentStroke = stroke;
                state.isDrawing = true;
                main_start_drawing_mode();
                state.cachedDrawType = 'erase';
                state.cachedDrawColor = '#000000';
                state.cachedDrawLineWidth = session.palmEraserSize / main_fetch_safe_scale();
                batchDrawManager.eraserShape = 'square';
                batchDrawManager.batch_draw_init_start();
            },
            createCommand: (fromX, fromY, toX, toY) => {
                batchDrawManager.batch_draw_create_command(
                    state.cachedDrawType, fromX, fromY, toX, toY,
                    state.cachedDrawColor, state.cachedDrawLineWidth
                );
            },
            onSessionEnd() {
                state.isPalmErasing = false;
                state.isDrawing = false;
                main_hide_drawing_mode();
                state.drawMode = state.savedDrawMode || 'move';
                state.savedDrawMode = null;
                state.currentStroke = null;
            }
        });
    }
    return _palmSession;
}

function main_start_palm_erase(clientX, clientY, eraserWidth) {
    const session = main_get_palm_session();
    if (session) session.start(clientX, clientY, eraserWidth);
}

function main_update_palm_erase(clientX, clientY) {
    if (_palmSession) _palmSession.update(clientX, clientY);
}

async function main_end_palm_erase() {
    if (_palmSession) await _palmSession.end();
}

function main_flush_last_segment(clientX, clientY) {
    if (!state.drawCanvasRect) return;
    const pt = main_client_to_canvas(clientX, clientY);
    const x = pt.x;
    const y = pt.y;
    const dx = x - state.lastX;
    const dy = y - state.lastY;
    if (dx !== 0 || dy !== 0) {
        main_save_stroke_point(state.lastX, state.lastY, x, y);
        batchDrawManager.batch_draw_create_command(
            state.cachedDrawType,
            state.lastX,
            state.lastY,
            x,
            y,
            state.cachedDrawColor,
            state.cachedDrawLineWidth
        );
        state.lastX = x;
        state.lastY = y;
    }
}

function main_handle_wheel(e) {
    if (window.tileRenderer) window.tileRenderer.cancel_idle_shrink();
    // 步长随滚动增量自适应：鼠标滚轮每格 ≈0.1（与原固定步长一致），
    // 触控板的高频小增量事件获得细腻的渐进缩放而非跳变
    const step = Math.min(0.1, Math.max(0.01, Math.abs(e.deltaY) * 0.001));
    const delta = e.deltaY > 0 ? -step : step;
    const maxScale = DRAW_CONFIG.maxScaleImage;
    const newScale = Math.max(DRAW_CONFIG.minScale, Math.min(maxScale, state.scale + delta));
    
    if (newScale !== state.scale) {
        const containerRect = main_fetch_cached_canvas_rect();
        const mouseX = e.clientX - containerRect.left;
        const mouseY = e.clientY - containerRect.top;
        
        const scaleRatio = newScale / state.scale;
        const targetX = mouseX - (mouseX - state.canvasX) * scaleRatio;
        const targetY = mouseY - (mouseY - state.canvasY) * scaleRatio;
        
        state.scale = newScale;
        state.canvasX = targetX;
        state.canvasY = targetY;
        
        // 标记缩放进行中，抑制 main_update_transform_schedule 中逐帧 DPR 更新
        state.isZooming = true;
        if (zoom_complete_timer_id !== null) {
            clearTimeout(zoom_complete_timer_id);
        }
        
        // wheel 缩放期间启用 GPU 合成层
        dom.canvasWrapper.style.willChange = 'transform';
        
        main_update_move_bound();
        main_update_canvas_position();
        // 连续缩放用 RAF 直写 transform，避免 CSS transition 每 tick 重算
        main_update_transform_schedule(state.canvasX, state.canvasY, state.scale);
        
        main_update_eraser_hint_size();
        if (window.tileRenderer) window.tileRenderer.mark_visible();
        
        // wheel 滚动停稳后缓动归位，防抖 150ms
        if (wheel_smooth_timer_id !== null) clearTimeout(wheel_smooth_timer_id);
        wheel_smooth_timer_id = setTimeout(() => {
            wheel_smooth_timer_id = null;
            state.isZooming = false;
            main_update_canvas_transform_smooth(state.canvasX, state.canvasY, state.scale, 150);
        }, 150);
    }
}

/** 工具栏放大/缩小按钮：以视口中心为锚点。 */
function main_zoom_by(factor) {
    const min = DRAW_CONFIG.minScale;
    const max = DRAW_CONFIG.maxScaleImage || 4;
    const oldScale = state.scale;
    const newScale = Math.max(min, Math.min(max, oldScale * factor));
    if (Math.abs(newScale - oldScale) < 0.0001) return;
    main_cancel_smooth_transform();
    main_cancel_pending_transform();
    const cx = DRAW_CONFIG.screenW / 2;
    const cy = DRAW_CONFIG.screenH / 2;
    const ratio = newScale / oldScale;
    const targetX = cx - (cx - state.canvasX) * ratio;
    const targetY = cy - (cy - state.canvasY) * ratio;
    state.scale = newScale;
    state.canvasX = targetX;
    state.canvasY = targetY;
    last_canvas_transform.x = null;
    main_update_move_bound();
    main_update_canvas_position();
    main_update_canvas_transform_smooth(state.canvasX, state.canvasY, state.scale, 180);
    main_update_eraser_hint_size();
}

function main_zoom_in() { main_zoom_by(1.2); }
function main_zoom_out() { main_zoom_by(1 / 1.2); }

function main_update_canvas_transform() {
    if (last_canvas_transform.x === state.canvasX && 
        last_canvas_transform.y === state.canvasY && 
        last_canvas_transform.scale === state.scale) {
        return;
    }
    
    const scaleChanged = last_canvas_transform.scale !== state.scale;
    last_canvas_transform.x = state.canvasX;
    last_canvas_transform.y = state.canvasY;
    last_canvas_transform.scale = state.scale;
    
    dom.canvasWrapper.style.transform = 'translate3d(' + state.canvasX + 'px, ' + state.canvasY + 'px, 0) scale(' + state.scale + ')';

    // 仅 scale 变化时更新 tile DPR（平移/惯性期间跳过冗余调用）
    if (scaleChanged && window.tileRenderer) {
        window.tileRenderer.update_visible_tile_dpr(state.scale, false, true);
    }
    if (window.batchDrawManager) {
        window.batchDrawManager.update_overlay_dpr(state.scale);
    }
}

function main_update_canvas_transform_smooth(targetX, targetY, targetScale, duration = 200) {
    if (currentAnimationId !== null) {
        clearTimeout(currentAnimationId);
        currentAnimationId = null;
    }
    
    state.canvasX = targetX;
    state.canvasY = targetY;
    state.scale = targetScale;
    
    main_update_move_bound();
    main_update_canvas_position();
    
    last_canvas_transform.x = state.canvasX;
    last_canvas_transform.y = state.canvasY;
    last_canvas_transform.scale = state.scale;
    
    dom.canvasWrapper.style.transitionDuration = duration + 'ms';
    dom.canvasWrapper.classList.add('smooth-transform');
    dom.canvasWrapper.style.transform = 'translate3d(' + state.canvasX + 'px, ' + state.canvasY + 'px, 0) scale(' + state.scale + ')';

    // 更新瓦片与覆盖层（内部有 hysteresis 保护，不会冗余重建）
    if (window.tileRenderer) {
        window.tileRenderer.mark_visible();
        window.tileRenderer.update_visible_tile_dpr(state.scale, false, true);
    }
    if (window.batchDrawManager) {
        window.batchDrawManager.update_overlay_dpr(state.scale);
    }
    
    currentAnimationId = setTimeout(() => {
        currentAnimationId = null;
        dom.canvasWrapper.classList.remove('smooth-transform');
        dom.canvasWrapper.style.transitionDuration = '';
        dom.canvasWrapper.style.willChange = '';
    }, duration);
}

// ===== 触屏多指批注通道 =====
// 每个 pointerId 拥有独立的 stroke / 实时 batcher / 速度宽度状态；一次手势的所有通道
// 在最后一指抬起后一起提交。这样多指画笔与多指橡皮互不覆盖，也不会生成跨指连线。

let _main_lane_hint_primary_in_use = false;

function main_create_draw_lane_batch() {
    // 没有其他通道且不在收尾时复用全局主 batcher，保持单指路径与旧行为一致。
    if (state._drawSessionLanes.length === 0 && !state._drawFinalizing) return batchDrawManager;
    return batchDrawManager.create_lane();
}

function main_acquire_lane_eraser_hint(lane) {
    let el;
    if (!_main_lane_hint_primary_in_use && dom.eraserHint) {
        el = dom.eraserHint;
        _main_lane_hint_primary_in_use = true;
        lane._primaryEraserHint = true;
    } else if (dom.canvasContainer) {
        el = document.createElement('div');
        el.className = 'eraser-hint';
        el.dataset.lanePointerId = String(lane.pointerId);
        dom.canvasContainer.appendChild(el);
    }
    if (!el) return null;
    el.classList.add('active');
    el.style.transform = 'translate(-50%, -50%)';
    return el;
}

function main_update_lane_eraser_hint(lane, clientX, clientY) {
    const el = lane.eraserHint;
    if (!el) return;
    const rect = lane.drawRect || main_get_input_container_rect();
    const scale = state.scale || 1;
    const hintSize = Math.max(1, (lane.cachedDrawLineWidth || DRAW_CONFIG.eraserSize) * scale);
    el.style.left = `${clientX - rect.left}px`;
    el.style.top = `${clientY - rect.top}px`;
    el.style.width = `${hintSize}px`;
    el.style.height = `${hintSize}px`;
    el.style.transform = 'translate(-50%, -50%)';
}

function main_hide_lane_eraser_hint(lane) {
    const el = lane.eraserHint;
    if (!el) return;
    el.classList.remove('active');
    if (lane._primaryEraserHint) {
        _main_lane_hint_primary_in_use = false;
    } else {
        el.remove();
    }
    lane.eraserHint = null;
}

function main_start_draw_lane(pointerId, clientX, clientY, type) {
    const existing = state._drawLanes.get(pointerId);
    if (existing?.active) return existing;
    const bm = main_create_draw_lane_batch();
    const invScale = 1 / main_fetch_safe_scale();
    const baseEraserSize = DRAW_CONFIG.eraserSize * invScale;
    const stroke = {
        type,
        points: [],
        color: type === 'draw' ? DRAW_CONFIG.penColor : '#000000',
        lineWidth: (type === 'draw' ? DRAW_CONFIG.penWidth : DRAW_CONFIG.eraserSize) * invScale,
        eraserSize: baseEraserSize,
        eraserSizeRaw: DRAW_CONFIG.eraserSize,
        eraserShape: 'square',
        ...(window.__eraserSpeed ? window.__eraserSpeed.eraser_speed_build_config(DRAW_CONFIG, invScale) : { eraserSpeedEnabled: false }),
        scale: state.scale,
        bounds: { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity },
        variableWidths: []
    };
    const lane = {
        pointerId,
        active: true,
        batch: bm,
        stroke,
        type,
        drawRect: state.drawCanvasRect || main_get_input_container_rect(),
        cachedDrawType: type,
        cachedDrawColor: type === 'draw' ? DRAW_CONFIG.penColor : '#000000',
        cachedDrawLineWidth: type === 'draw' ? DRAW_CONFIG.penWidth * invScale : baseEraserSize,
        eraserSpeedState: window.__eraserSpeed?.eraser_speed_create_state() ?? null,
        eraserHint: null,
        lastX: 0,
        lastY: 0
    };
    const startPoint = main_client_to_canvas(clientX, clientY);
    lane.lastX = startPoint.x;
    lane.lastY = startPoint.y;
    lane.batch.eraserShape = stroke.eraserShape;
    lane.batch.batch_draw_init_start();
    state._drawLanes.set(pointerId, lane);
    state._drawSessionLanes.push(lane);
    state.isDrawing = true;
    state.cachedInvScale = invScale;
    main_start_drawing_mode();
    if (type === 'erase') {
        lane.eraserHint = main_acquire_lane_eraser_hint(lane);
        main_update_lane_eraser_hint(lane, clientX, clientY);
    }
    return lane;
}

function main_save_lane_stroke_point(lane, fromX, fromY, toX, toY) {
    const stroke = lane.stroke;
    if (!stroke) return;
    const bounds = stroke.bounds;
    if (fromX < bounds.minX) bounds.minX = fromX;
    if (toX < bounds.minX) bounds.minX = toX;
    if (fromY < bounds.minY) bounds.minY = fromY;
    if (toY < bounds.minY) bounds.minY = toY;
    if (fromX > bounds.maxX) bounds.maxX = fromX;
    if (toX > bounds.maxX) bounds.maxX = toX;
    if (fromY > bounds.maxY) bounds.maxY = fromY;
    if (toY > bounds.maxY) bounds.maxY = toY;

    let currentWidth = stroke.lineWidth;
    const currentScale = main_fetch_safe_scale();
    if (stroke.type === 'draw') {
        lane.cachedDrawLineWidth = DRAW_CONFIG.penWidth / currentScale;
        currentWidth = lane.cachedDrawLineWidth;
    } else if (stroke.eraserSpeedEnabled && lane.eraserSpeedState && window.__eraserSpeed) {
        currentWidth = window.__eraserSpeed.eraser_speed_update(lane.eraserSpeedState, stroke, toX, toY);
        lane.cachedDrawLineWidth = currentWidth;
    } else {
        lane.cachedDrawLineWidth = DRAW_CONFIG.eraserSize / currentScale;
        currentWidth = lane.cachedDrawLineWidth;
    }
    stroke.variableWidths.push(currentWidth);
    stroke.points.push({ fromX, fromY, toX, toY });
}

function main_append_lane_point(lane, clientX, clientY, forceFinal) {
    if (!lane || !lane.active || !lane.stroke) return;
    const point = main_client_to_canvas(clientX, clientY);
    const x = point.x;
    const y = point.y;
    const dx = x - lane.lastX;
    const dy = y - lane.lastY;
    if (dx * dx + dy * dy > 1 || (forceFinal && (dx !== 0 || dy !== 0))) {
        main_save_lane_stroke_point(lane, lane.lastX, lane.lastY, x, y);
        lane.batch.batch_draw_create_command(
            lane.cachedDrawType,
            lane.lastX, lane.lastY,
            x, y,
            lane.cachedDrawColor,
            lane.cachedDrawLineWidth
        );
        lane.lastX = x;
        lane.lastY = y;
    }
}

/**
 * 结束当前整轮多指笔画。默认提交；commit=false 时丢弃未完成预览（仅用于手掌/手势抢占）。
 */
async function main_finish_draw_session({ commit = true } = {}) {
    const lanes = state._drawSessionLanes.slice();
    if (lanes.length === 0) return;
    state._drawSessionLanes = [];
    state._drawLanes.clear();
    state.isDrawing = false;
    main_hide_drawing_mode();
    state.currentStroke = null;
    state._drawFinalizing = true;
    try {
        for (const lane of lanes) {
            main_hide_lane_eraser_hint(lane);
            const bm = lane.batch;
            if (!bm) continue;
            try {
                if (commit && lane.stroke && lane.stroke.points.length > 0) {
                    bm.batch_draw_handle_flush();
                    const penMode = window.get_pen_effect_mode ? window.get_pen_effect_mode() : 'off';
                    if (penMode === 'limited' && bm._storedWidths.length > 0) {
                        const baseW = lane.stroke.lineWidth || DRAW_CONFIG.penWidth || 5;
                        bm._apply_speed_taper(bm._storedWidths, lane.stroke.points, baseW);
                    }
                    if (bm._storedWidths && bm._storedWidths.length === lane.stroke.points.length) {
                        lane.stroke.storedWidths = [...bm._storedWidths];
                    }
                }
                if (commit) await bm.batch_draw_handle_end();
            } finally {
                bm.batch_draw_delete_all();
            }
        }
        if (!commit) return;
        for (const lane of lanes) {
            const stroke = lane.stroke;
            if (!stroke || !stroke.points || stroke.points.length === 0) continue;
            const halfWidth = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5) / 2;
            const b = stroke.bounds;
            const strokeBounds = {
                minX: b.minX - halfWidth, minY: b.minY - halfWidth,
                maxX: b.maxX + halfWidth, maxY: b.maxY + halfWidth
            };
            const cmd = new DrawCommand({
                stroke,
                strokeHistoryRef: state.strokeHistory,
                redrawFn: () => main_render_all_strokes(strokeBounds)
            });
            await history_execute_command(cmd, false);
            if (stroke.type === 'erase') {
                if (window.tileRenderer) await main_render_all_strokes(strokeBounds);
            } else if (window.tileRenderer) {
                await window.tileRenderer.add_stroke(stroke);
            }
            lane.batch = null;
            lane.stroke = null;
        }
    } catch (e) {
        console.error('[multi-stroke] 提交多指笔画失败:', e);
    } finally {
        state._drawFinalizing = false;
    }
}

/** 同步丢弃本轮所有未提交通道，并清掉实时预览（擦除预览通过历史重绘恢复）。 */
function main_discard_draw_session() {
    const lanes = state._drawSessionLanes.slice();
    if (lanes.length === 0) return;
    let had_eraser_preview = false;
    state._drawSessionLanes = [];
    state._drawLanes.clear();
    state.isDrawing = false;
    state.currentStroke = null;
    main_hide_drawing_mode();
    for (const lane of lanes) {
        lane.active = false;
        main_hide_lane_eraser_hint(lane);
        if (lane.stroke?.type === 'erase') had_eraser_preview = true;
        try { lane.batch?.batch_draw_delete_all(); } catch (e) { console.warn('[multi-stroke] 清理通道失败:', e); }
        lane.batch = null;
        lane.stroke = null;
    }
    if (had_eraser_preview && window.tileRenderer) {
        Promise.resolve(main_render_all_strokes()).catch(e => console.warn('[multi-stroke] 恢复擦除预览失败:', e));
    }
}

// 撤销功能 - 混合方案：路径记录 + ImageData 压缩
function main_start_stroke(type, eraserShape) {
    const invScale = 1 / main_fetch_safe_scale();
    const baseEraserSize = DRAW_CONFIG.eraserSize * invScale;
    state.currentStroke = {
        type: type,
        points: [],
        color: type === 'draw' ? DRAW_CONFIG.penColor : '#000000',
        lineWidth: (type === 'draw' ? DRAW_CONFIG.penWidth : DRAW_CONFIG.eraserSize) * invScale,
        eraserSize: baseEraserSize,
        eraserSizeRaw: DRAW_CONFIG.eraserSize,
        eraserShape: eraserShape || 'square',
        ...(window.__eraserSpeed ? window.__eraserSpeed.eraser_speed_build_config(DRAW_CONFIG, invScale) : { eraserSpeedEnabled: false }),
        scale: state.scale,
        bounds: {
            minX: Infinity,
            minY: Infinity,
            maxX: -Infinity,
            maxY: -Infinity
        },
        variableWidths: []
    };
    
    state.currentPressure = 0.5;

    state.cachedDrawType = type;
    state.cachedDrawColor = type === 'draw' ? DRAW_CONFIG.penColor : '#000000';
    const startScale = main_fetch_safe_scale();
    state.cachedDrawLineWidth = type === 'draw' ? DRAW_CONFIG.penWidth / startScale : DRAW_CONFIG.eraserSize / startScale;
    
    state.eraserSpeedState = window.__eraserSpeed?.eraser_speed_create_state() ?? null;
    
    batchDrawManager.eraserShape = state.currentStroke.eraserShape;
    batchDrawManager.batch_draw_init_start();
}

function main_save_stroke_point(fromX, fromY, toX, toY) {
    const stroke = state.currentStroke;
    if (!stroke) return;
    
    const bounds = stroke.bounds;
    if (fromX < bounds.minX) bounds.minX = fromX;
    if (toX < bounds.minX) bounds.minX = toX;
    if (fromY < bounds.minY) bounds.minY = fromY;
    if (toY < bounds.minY) bounds.minY = toY;
    if (fromX > bounds.maxX) bounds.maxX = fromX;
    if (toX > bounds.maxX) bounds.maxX = toX;
    if (fromY > bounds.maxY) bounds.maxY = fromY;
    if (toY > bounds.maxY) bounds.maxY = toY;
    
    let currentWidth = stroke.lineWidth;
    const currentScale = main_fetch_safe_scale();
    
    if (stroke.type === 'draw') {
        state.cachedDrawLineWidth = DRAW_CONFIG.penWidth / currentScale;
    } else if (stroke.type === 'erase' && stroke.eraserSpeedEnabled) {
        currentWidth = window.__eraserSpeed.eraser_speed_update(state.eraserSpeedState, stroke, toX, toY);
        state.cachedDrawLineWidth = currentWidth;
    } else if (stroke.type === 'erase') {
        state.cachedDrawLineWidth = DRAW_CONFIG.eraserSize / currentScale;
    }
    
    stroke.variableWidths.push(currentWidth);
    
    const points = stroke.points;
    points.push({ fromX, fromY, toX, toY });
}

async function main_submit_stroke() {
    if (state._drawSessionLanes.length > 0) {
        await main_finish_draw_session({ commit: true });
        return;
    }
    if (state.currentStroke && state.currentStroke.points.length > 0) {
        // 强制刷新待处理命令，确保 _storedWidths 包含所有段的线宽
        batchDrawManager.batch_draw_handle_flush();
        // limited 模式：末尾添加收尾渐变
        const penMode = window.get_pen_effect_mode ? window.get_pen_effect_mode() : 'off';
        if (penMode === 'limited' && batchDrawManager._storedWidths.length > 0) {
            const baseW = state.currentStroke.lineWidth || DRAW_CONFIG.penWidth || 5;
            batchDrawManager._apply_speed_taper(batchDrawManager._storedWidths, state.currentStroke.points, baseW);
        }
        // 捕获实时绘制的逐段宽度，确保离线渲染与实时预览一致
        const storedWidths = batchDrawManager._storedWidths;
        if (storedWidths && storedWidths.length === state.currentStroke.points.length) {
            state.currentStroke.storedWidths = [...storedWidths];
        }
        
        const halfWidth = Math.max(state.currentStroke.lineWidth || 5, state.currentStroke.eraserSize || 5) / 2;
        const strokeBounds = state.currentStroke && state.currentStroke.bounds
            ? {
                minX: state.currentStroke.bounds.minX - halfWidth,
                minY: state.currentStroke.bounds.minY - halfWidth,
                maxX: state.currentStroke.bounds.maxX + halfWidth,
                maxY: state.currentStroke.bounds.maxY + halfWidth
            } : null;
        
        const cmd = new DrawCommand({
            stroke: state.currentStroke,
            strokeHistoryRef: state.strokeHistory,
            redrawFn: () => main_render_all_strokes(strokeBounds)
        });
        await history_execute_command(cmd, false);

        if (state.currentStroke.type === 'erase') {
            if (window.tileRenderer) {
                await main_render_all_strokes(strokeBounds);
            }
        } else {
            if (window.tileRenderer) {
                await window.tileRenderer.add_stroke(state.currentStroke);
            }
        }

        // 不再把旧笔画烘焙进快照后从 strokeHistory 删除：那会丢失 >50 笔的完整
        // 数据并引入异步快照串图。撤销栈只做步数裁剪，完整笔画由会话数据库保存。
    }
    state.currentStroke = null;

    await batchDrawManager.batch_draw_handle_end();

    batchDrawManager.batch_draw_delete_all();
}

async function main_render_all_strokes(bounds) {
    main_reset_context_state();
    const tr = window.tileRenderer;
    if (!tr) return;

    if (state.strokeHistory.length === 0 && !state.baseImageObj) {
        tr.mark_strokes_changed();
        tr.for_each((info) => {
            const ctx = info.ctx;
            const dpr = info.dpr;
            ctx.save();
            ctx.setTransform(dpr, 0, 0, dpr, -info.rect.x * dpr, -info.rect.y * dpr);
            ctx.clearRect(info.rect.x, info.rect.y, info.rect.width, info.rect.height);
            ctx.restore();
        });
        tr.dirty.clear();
        return;
    }

    tr.mark_strokes_changed();

    if (bounds && isFinite(bounds.minX) && isFinite(bounds.minY) &&
                  isFinite(bounds.maxX) && isFinite(bounds.maxY)) {
        const infos = tr.infos_for_segment(
            bounds.minX, bounds.minY,
            bounds.maxX, bounds.maxY
        );
        for (const info of infos) {
            tr.dirty.add(info.key);
        }
    } else {
        tr.mark_all();
    }

    tr.rebuild_all();
}

function get_pen_effect_mode() { return getPenEffectMode(); }
window.get_pen_effect_mode = get_pen_effect_mode;

function main_reset_context_state() { resetContextState(); }
window.main_reset_context_state = main_reset_context_state;

function main_update_context_state(ctx, s) { updateContextState(ctx, s); }
window.main_update_context_state = main_update_context_state;

/**
 * 按原始顺序逐个绘制笔画：draw/comment 用 source-over，erase 用 destination-out
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array} strokes - 笔画数组
 */
async function main_render_strokes_to_context(ctx, strokes) {
    return renderStrokesToContext(ctx, strokes, {
        renderScale: main_fetch_safe_scale(),
        penManager: realPenManager
    });
}
window.main_render_strokes_to_context = main_render_strokes_to_context;

function main_init_compact() { /* 已停用快照压缩：完整笔画保留在 strokeHistory 并写入数据库 */ }

async function main_handle_undo() {
    historyCompactor.cancelCompaction();
    state.baseImageLoadId++;
    state.compactSnapshotId = (state.compactSnapshotId || 0) + 1;
    realPenManager.invalidate_cache();
    await history_handle_undo();
    console.log('撤销操作');
}

async function main_handle_redo() {
    historyCompactor.cancelCompaction();
    state.baseImageLoadId++;
    state.compactSnapshotId = (state.compactSnapshotId || 0) + 1;
    realPenManager.invalidate_cache();
    await history_handle_redo();
    console.log('重做操作');
}

function main_update_history_button_status() {
    if (dom.btnUndo) dom.btnUndo.disabled = !history_validate_undo();
    if (dom.btnRedo) dom.btnRedo.disabled = !history_validate_redo();
}

// 清空画布
function main_delete_draw_canvas() {
    if (window.tileRenderer) {
        window.tileRenderer.destroy_all();
        window.tileRenderer.init_tiles(dom.canvasRotator || dom.canvasWrapper);
    }
    if (window.batchDrawManager) {
        window.batchDrawManager.clear_overlay();
    }
    main_reset_context_state();
}

async function main_delete_all_drawings() {
    if (state.strokeHistory.length === 0 && !state.baseImageObj) return;
    
    const cmd = new ClearCommand({
        savedStrokeHistory: [...state.strokeHistory],
        savedBaseImageURL: state.baseImageURL,
        strokeHistoryRef: state.strokeHistory,
        baseImageURLRef: { get value() { return state.baseImageURL; }, set value(v) { state.baseImageURL = v; } },
        baseImageObjRef: { get value() { return state.baseImageObj; }, set value(v) { state.baseImageObj = v; } },
        redrawFn: () => main_render_all_strokes(),
        loadBaseImageFn: (url) => main_load_base_image(url)
    });
    await history_execute_command(cmd);
    
    main_delete_draw_canvas();
    
    if (currentSourceId) {
        main_save_current_source_data();
    }
    
    if (state.drawMode === 'eraser') {
        main_update_mode('comment');
    }
    
    console.log('清空所有批注');
}

// ====== 轻提示（toast） ======
let _vs_toast_el = null;
let _vs_toast_timer = null;

/**
 * 屏幕底部轻提示
 * @param {string} text
 * @param {number} [duration=2000]
 */
function main_show_toast(text, duration = 2000) {
    if (!text) return;
    if (!_vs_toast_el || !_vs_toast_el.isConnected) {
        _vs_toast_el = document.createElement('div');
        _vs_toast_el.id = 'vsToast';
        _vs_toast_el.className = 'vs-toast';
        document.body.appendChild(_vs_toast_el);
    }
    _vs_toast_el.textContent = text;
    _vs_toast_el.classList.add('show');
    clearTimeout(_vs_toast_timer);
    _vs_toast_timer = setTimeout(() => _vs_toast_el?.classList.remove('show'), duration);
}
window.main_show_toast = main_show_toast;

// ====== 圈选擦除（随手画一条闭合曲线，曲线包围区域内的笔迹整块擦除） ======
//
// 坐标真源是"屏幕 client 坐标"：手势过程中只记录 clientX / clientY，
// 预览和真正擦除都由同一套校准矩阵换算 —— 两者共用一套数字，不可能各偏一点。

let _lasso_svg_el = null;
let _lasso_path_el = null;

// 圈选路径（屏幕 client 坐标）
const _lasso_raw_points = [];

// 本次校准得到的"屏幕 client → 叠加层用户坐标"矩阵（null 表示还没校准）
let _lasso_calib = null;

function main_lasso_get_svg() {
    if (_lasso_svg_el && _lasso_svg_el.isConnected) return _lasso_svg_el;
    const wrapper = dom.canvasRotator || dom.canvasWrapper;
    if (!wrapper) return null;

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('id', 'lassoEraseOverlay');
    svg.setAttribute('class', 'lasso-erase-overlay');
    // 铺满整个 wrapper，内部用 1:1 用户坐标（与画布逻辑坐标同一套）
    svg.style.position = 'absolute';
    svg.style.left = '0';
    svg.style.top = '0';
    svg.style.width = '100%';
    svg.style.height = '100%';
    svg.style.pointerEvents = 'none';
    svg.style.zIndex = '60';
    svg.style.display = 'none';

    const poly = document.createElementNS(ns, 'polygon');
    poly.setAttribute('class', 'lasso-erase-polygon');
    poly.setAttribute('points', '');

    const line = document.createElementNS(ns, 'polyline');
    line.setAttribute('class', 'lasso-erase-line');
    line.setAttribute('points', '');

    svg.appendChild(poly);
    svg.appendChild(line);
    wrapper.appendChild(svg);

    _lasso_svg_el = svg;
    _lasso_path_el = { poly, line };
    return svg;
}

/**
 * 校准圈选叠加层的坐标换算（每次圈选都会重新校准一次）。
 *
 * 叠加层 SVG 就贴在 canvas-wrapper 里，它的用户坐标系与画布逻辑坐标是同一套；
 * 直接问浏览器要 getScreenCTM()（元素→屏幕的矩阵）再取逆，
 * 就能把 client 坐标精确换算成叠加层坐标 —— 平移、缩放、DPR、窗口 resize、
 * 容器边框 / padding 全部由浏览器自己算好，不再依赖手写的 (x - rect - canvasX) / scale。
 *
 * 这样做的意义：以前预览和擦除是两套手写换算，任一环节（缩放、边框、窗口变化）
 * 差一点点，就会出现"画出来的圈"和"实际擦掉的范围"错位；
 * 现在预览和擦除共用同一个矩阵，并且 begin / commit 各强制校准一次，
 * 想偏都偏不了。
 *
 * @param {boolean} [force=false] 是否强制重新问一次浏览器（true 时丢弃缓存）
 * @returns {{inv: DOMMatrix, screenScale: number, stamp: number}|null}
 */
function main_lasso_calibrate(force = false) {
    if (!force && _lasso_calib) return _lasso_calib;
    const svg = main_lasso_get_svg();
    // 元素不可见时 getScreenCTM() 不可靠：沿用上一次的校准结果，别把好数据覆盖掉
    if (!svg || svg.style.display === 'none') return _lasso_calib;

    let ctm = null;
    try {
        ctm = svg.getScreenCTM();
    } catch (e) {
        ctm = null;
    }
    if (!ctm || !Number.isFinite(ctm.a) || !Number.isFinite(ctm.b) ||
        !Number.isFinite(ctm.c) || !Number.isFinite(ctm.d) ||
        Math.abs(ctm.a * ctm.d - ctm.b * ctm.c) < 1e-9) {
        _lasso_calib = null;
        return null;
    }

    _lasso_calib = {
        inv: ctm.inverse(),
        // 1 个叠加层用户单位在屏幕上占多少像素（= 当前视图缩放）
        screenScale: Math.max(0.01, Math.hypot(ctm.a, ctm.b)),
        stamp: Date.now(),
    };
    return _lasso_calib;
}

/** 屏幕 client 坐标 → 叠加层用户坐标（= 画布逻辑坐标） */
function main_lasso_screen_to_local(clientX, clientY) {
    const calib = main_lasso_calibrate();
    if (calib && calib.inv) {
        const m = calib.inv;
        return {
            x: m.a * clientX + m.c * clientY + m.e,
            y: m.b * clientX + m.d * clientY + m.f,
        };
    }
    // 兜底：叠加层还没建好时退回主画布换算（同一套画布坐标，缩放档位下也不会偏）
    return main_client_to_canvas(clientX, clientY);
}

/** 校准自检：把校准结果和旧的画布换算比一次，偏差过大只打日志、不打断用户 */
function main_lasso_verify_calibration(clientX, clientY) {
    const calib = _lasso_calib;
    if (!calib) return;
    const local = main_lasso_screen_to_local(clientX, clientY);
    const legacy = main_client_to_canvas(clientX, clientY);
    const drift = Math.hypot(local.x - legacy.x, local.y - legacy.y);
    calib.drift = drift;
    if (drift > 0.75) {
        console.warn(`[圈选擦除] 已按校准结果修正坐标：与旧换算偏差 ${drift.toFixed(2)}px（当前缩放 ${calib.screenScale.toFixed(3)}）`);
    }
}

// 预览线宽：叠加层用 vector-effect: non-scaling-stroke（线宽按屏幕像素算），
// 所以这里乘上校准得到的实时缩放，屏幕上看到的宽度就等于橡皮直径。
function main_lasso_get_pen_width_px() {
    const calib = main_lasso_calibrate();
    const scale = calib ? calib.screenScale : main_fetch_safe_scale();
    return Math.max(2, DRAW_CONFIG.eraserSize || 15) * scale;
}

function main_lasso_render() {
    if (!_lasso_svg_el || !_lasso_path_el) return;
    if (_lasso_raw_points.length === 0) {
        _lasso_path_el.poly.setAttribute('points', '');
        _lasso_path_el.line.setAttribute('points', '');
        return;
    }
    // 每帧都走校准换算：手势中途缩放 / 窗口变化也能立刻跟上
    const local = [];
    for (let i = 0; i < _lasso_raw_points.length; i++) {
        const p = _lasso_raw_points[i];
        local.push(main_lasso_screen_to_local(p.x, p.y));
    }
    const pts = local.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    _lasso_path_el.line.setAttribute('points', pts);
    // 3 个点以上就显示"自动闭合"后的填充预览（首尾不重合也能圈选）
    if (local.length >= 3) {
        _lasso_path_el.poly.setAttribute('points', pts);
    } else {
        _lasso_path_el.poly.setAttribute('points', '');
    }
}

/**
 * 开始圈选擦除（clientX, clientY 为屏幕 client 坐标）
 */
function main_lasso_erase_begin(clientX, clientY) {
    const svg = main_lasso_get_svg();
    if (!svg) return;

    state.isRegionErasing = true;
    state.lassoDirty = false;
    _lasso_raw_points.length = 0;

    // 先让叠加层可见，再校准一次（display:none 时 getScreenCTM() 不可靠）
    svg.style.display = 'block';
    _lasso_calib = null;
    main_lasso_calibrate(true);

    _lasso_raw_points.push({ x: clientX, y: clientY });
    main_lasso_verify_calibration(clientX, clientY);

        // 圈选擦除预览边界：固定细线（不再跟橡皮直径一样粗），实际擦除范围由算法边界决定。
        _lasso_path_el.line.style.strokeWidth = '1.5px';
    main_lasso_render();
}

/**
 * 圈选过程中追加路径点
 */
function main_lasso_erase_update(clientX, clientY) {
    if (!state.isRegionErasing) return;
    const last = _lasso_raw_points[_lasso_raw_points.length - 1];
    state.lassoDirty = true;
    if (last) {
        const dx = clientX - last.x;
        const dy = clientY - last.y;
        // 采样抽稀：屏幕上移动超过 2px 才记录，点数不会爆
        if (dx * dx + dy * dy < 4) return;
    }
    _lasso_raw_points.push({ x: clientX, y: clientY });
    main_lasso_render();
}

function main_lasso_erase_cancel() {
    state.isRegionErasing = false;
    state._regionPointerId = null;
    state.lassoDirty = false;
    _lasso_raw_points.length = 0;
    _lasso_calib = null;
    if (_lasso_svg_el) _lasso_svg_el.style.display = 'none';
    if (_lasso_path_el) {
        _lasso_path_el.poly.setAttribute('points', '');
        _lasso_path_el.line.setAttribute('points', '');
    }
}

/**
 * 屏幕坐标路径 → 画布坐标多边形（提交前强制再校准一次）。
 *
 * 叠加层用户坐标与画布逻辑坐标是同一套，所以这里不需要再乘 / 除一次缩放；
 * 之前"再除一次 scale"的写法在缩放档位下会和预览差一个比例，正是偏位的来源之一。
 */
function main_lasso_to_canvas_polygon() {
    main_lasso_calibrate(true);
    const out = [];
    for (let i = 0; i < _lasso_raw_points.length; i++) {
        const p = _lasso_raw_points[i];
        out.push(main_lasso_screen_to_local(p.x, p.y));
    }
    return out;
}

async function main_lasso_erase_commit() {
    main_lasso_calibrate(true);
    const polygon = main_lasso_to_canvas_polygon();
    const calib = _lasso_calib;
    const commitScale = calib ? calib.screenScale : main_fetch_safe_scale();
    main_lasso_erase_cancel();

    if (polygon.length < 3) return;
    const area = polygon_area(polygon);
    // 圈选面积太小（相当于误触）直接忽略
    if (area < 16) return;

    if (!state.strokeHistory || state.strokeHistory.length === 0) {
        main_show_toast(window.i18n?.format_translate('toolbar.regionEraseEmpty') || '圈选范围内没有可擦除的笔迹');
        return;
    }

    const stroke = build_lasso_erase_stroke(polygon, {
        scale: commitScale,
        eraserSize: DRAW_CONFIG.eraserSize || 15,
    });

    if (stroke.points.length === 0) return;

    const bounds = stroke.renderedBounds || stroke.bounds;
    const cmd = new DrawCommand({
        stroke,
        strokeHistoryRef: state.strokeHistory,
        redrawFn: () => main_render_all_strokes(bounds)
    });
    await history_execute_command(cmd, false);
    if (window.tileRenderer) await main_render_all_strokes(bounds);
        // 同上：不再调用快照压缩
    main_update_history_button_status();
}

function main_load_base_image(url) {
    const loadId = ++state.baseImageLoadId;
    const img = new Image();
    img.onload = () => {
        if (loadId === state.baseImageLoadId) {
            state.baseImageObj = img;
            if (window.tileRenderer) window.tileRenderer.mark_all();
            main_render_all_strokes();
        }
    };
    img.onerror = () => {
        console.error('base image 加载失败:', url ? url.substring(0, 50) + '...' : 'null');
        if (loadId === state.baseImageLoadId) {
            state.baseImageObj = null;
            if (window.tileRenderer) window.tileRenderer.mark_all();
            main_render_all_strokes();
        }
    };
    img.src = url;
}

// 拍照/切换回摄像头/保存画布截图
function main_save_photo() {
    if (state.isCameraOpen) {
        main_save_camera_image();
        return;
    }

    // 从图片或文档源切换回摄像头：优先打开摄像头（利用用户手势瞬态激活），再切换源
    if (state.currentImageIndex >= 0 || state.currentFolderIndex >= 0) {
        (async () => {
            // 记录当前源类型和清理回调
            const is_image = state.currentImageIndex >= 0 && state.imageList.length > 0;
            try {
                // 1. 先尝试打开摄像头（此时用户手势激活尚未过期）
                if (!state.isCameraOpen) {
                    await main_update_camera_state(true);
                }
                // 2. 摄像头已打开，清理旧源状态
                // 注意：main_update_camera_state 已通过 main_save_current_source_data + main_update_source('cam')
                // 完成源保存和切换，此处只需清理额外 UI 状态
                if (is_image) {
                    state.currentImageIndex = -1;
                    state.currentImage = null;
                } else {
                    state.currentFolderIndex = -1;
                    state.currentFolderPageIndex = -1;
                    state.currentImage = null;
                }
                main_delete_image_layer();
                main_delete_draw_canvas();
                main_update_sidebar_selection();
                main_update_photo_button_state();
            } catch (error) {
                console.error('返回摄像头失败:', error?.name, error?.message);
                if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
                    main_show_no_camera_message(window.i18n?.format_translate('camera.notDetected') || '未检测到摄像头');
                } else if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
                    main_show_no_camera_message(window.i18n?.format_translate('camera.noPermission') || '无摄像头权限');
                } else if (error.name !== 'AbortError') {
                    main_show_no_camera_message(window.i18n?.format_translate('camera.initFailed') || '摄像头初始化失败');
                }
            }
        })();
        return;
    }

    // 无摄像头/图片/文档源时：保存画布截图
    main_save_merged_canvas();
}

function main_save_merged_canvas() {
    console.log('执行拍照功能');
    main_export_merged_image();
}

/**
 * 导出按钮（已移入工具栏齿轮弹窗）：把本次运行的全部照片/批注导出成一个
 * 带时间的文件夹，内部每张图一个子文件夹：原图 + 批注 JSON + 合成图。
 */
async function main_handle_export_image() {
    if (!sessionStore.ready) {
        main_show_toast('会话数据库尚未就绪，请稍后再试', 2500);
        return null;
    }
    if (window.documentReaderManager?.is_open) {
        main_show_toast(window.i18n?.format_translate('toolbar.exportDocUnsupported') || '文档阅读模式下请使用右上角的保存按钮');
        return null;
    }
    try {
        // 先把当前图写成最新版本；其余图在切走时已落盘。
        if (state.currentImage && state.currentImageIndex >= 0 && !state.isCameraOpen) {
            // 导出后仍要继续在当前图上批注/切换，所以保留当前图的 blob，不能按切图方式释放。
            await main_session_flush_current({ release: false });
        }
        for (const e of state.imageList) {
            if (!e.dbId && e.full) await main_session_persist_entry(e, { strokes: e._restoreStrokes || [], release: e !== state.imageList[state.currentImageIndex] });
        }
        if (!state.imageList.length) {
            main_show_toast(window.i18n?.format_translate('toolbar.exportEmpty') || '当前没有可导出的画面');
            return null;
        }
        const root = await window.__TAURI__.core.invoke('dir_fetch_export_root');
        const result = await sessionStore.exportSession(state.imageList, root);
        main_show_toast(`已导出 ${result.exported} 张图片到 ${result.dir}`, 5000);
        console.log('[session] 导出完成:', result);
        return result;
    } catch (err) {
        console.error('导出本次运行失败:', err);
        main_show_toast(`导出失败：${err}`, 4200);
        return null;
    }
}

/** 弹出历史会话选择框：先选一次运行，再勾选其中的一张或几张图片导入本次运行。 */
async function main_show_load_database_dialog() {
    main_hide_menu();
    if (!sessionStore.ready) await sessionStore.init();
    const sessions = await sessionStore.listSessions();
    const currentArchived = await sessionStore.listCurrentArchivedSession();
    if (currentArchived) sessions.unshift(currentArchived);
    document.getElementById('vsSessionLoadOverlay')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'vsSessionLoadOverlay';
    overlay.className = 'error-dialog-overlay';
    overlay.style.zIndex = '100000';
    const dialog = document.createElement('div');
    dialog.className = 'error-dialog';
    dialog.style.cssText = 'width:min(720px,92vw);max-height:80vh;overflow:auto;text-align:left;';
    const title = document.createElement('div');
    title.className = 'error-title';
    title.textContent = '加载数据库（历史运行）';
    const tip = document.createElement('div');
    tip.style.cssText = 'margin:8px 0 14px;opacity:.78;font-size:13px;line-height:1.6;';
    const footer = document.createElement('div');
    footer.style.cssText = 'display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:12px;flex-wrap:wrap;';
    const close_button = (text, onClick) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'error-btn error-btn-close';
        b.style.marginTop = '0'; b.textContent = text; b.addEventListener('click', onClick);
        return b;
    };

    const render_sessions = () => {
        dialog.replaceChildren(title);
        overlay.dataset.step = 'session';
        delete overlay.dataset.sessionId;
        tip.textContent = '选择一次历史运行，再挑选其中的一张或几张图片。当前已有的图片会保留；导入后的编辑和保存只写入本次运行，历史数据库不会被改动。';
        dialog.appendChild(tip);
        if (!sessions.length) {
            const empty = document.createElement('div');
            empty.style.cssText = 'padding:22px;text-align:center;opacity:.7;';
            empty.textContent = '没有可加载的历史会话。';
            dialog.appendChild(empty);
        }
        for (const s of sessions) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'menu-item vs-session-row';
            row.dataset.sessionId = s.id;
            row.style.cssText = 'display:block;width:100%;text-align:left;margin:6px 0;padding:10px 12px;cursor:pointer;';
            const mainLine = document.createElement('div');
            mainLine.style.cssText = 'font-weight:600;';
            mainLine.textContent = s.id.replace('_', '  ') + (s.isCurrentArchivedOnly ? '（本次运行 · 已删除归档）' : '');
            const subLine = document.createElement('div');
            subLine.style.cssText = 'font-size:12px;opacity:.7;margin-top:4px;';
            const archivedCount = Number(s.archivedCount) || 0;
            subLine.textContent = `${s.isCurrentArchivedOnly ? `已删除归档 ${archivedCount} 张` : `${s.imageCount} 张图片${archivedCount ? ` · 已删除归档 ${archivedCount} 张` : ''}`}  ·  ${s.dir}`;
            row.appendChild(mainLine); row.appendChild(subLine);
            row.addEventListener('click', () => render_images(s));
            dialog.appendChild(row);
        }
        footer.replaceChildren(close_button('取消', () => overlay.remove()));
        dialog.appendChild(footer);
    };

    const render_images = (s) => {
        const activeItems = Array.isArray(s.manifest?.images) ? s.manifest.images : [];
        const archivedItems = Array.isArray(s.manifest?.deletedImages) ? s.manifest.deletedImages : [];
        const items = s.isCurrentArchivedOnly
            ? archivedItems.map((it, i) => ({ ...it, _manifestIndex: activeItems.length + i, _archived: true }))
            : [...activeItems.map((it, i) => ({ ...it, _manifestIndex: i, _archived: false })),
               ...archivedItems.map((it, i) => ({ ...it, _manifestIndex: activeItems.length + i, _archived: true }))];
        dialog.replaceChildren(title);
        overlay.dataset.step = 'images';
        overlay.dataset.sessionId = s.id;
        const heading = document.createElement('div');
        heading.style.cssText = 'font-weight:600;margin:4px 0 8px;';
        heading.textContent = s.isCurrentArchivedOnly
            ? `${s.id.replace('_', '  ')} · 已删除归档 ${items.length} 张`
            : `${s.id.replace('_', '  ')} · 已保存 ${activeItems.length} 张图片${archivedItems.length ? ` · 已删除归档 ${archivedItems.length} 张` : ''}`;
        tip.textContent = '勾选要加入本次运行的图片（可多选）。只读取所选图片；当前已有的图片和画面保持不变，之后保存到本次运行的新版本目录。标为“已删除归档”的照片仍保存在数据库里，恢复时会作为新副本导入，不会改动原归档。';
        dialog.appendChild(heading); dialog.appendChild(tip);
        const list = document.createElement('div');
        list.id = 'vsSessionImageChoices';
        list.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin:10px 0;';
        if (!items.length) {
            const empty = document.createElement('div');
            empty.style.cssText = 'padding:18px;text-align:center;opacity:.7;';
            empty.textContent = '这次运行没有保存图片。';
            list.appendChild(empty);
        }
        items.forEach((item, displayIndex) => {
            const index = item._manifestIndex;
            const label = document.createElement('label');
            label.className = 'vs-session-image-choice';
            label.style.cssText = 'display:flex;align-items:flex-start;gap:9px;padding:8px 10px;border:1px solid rgba(128,128,128,.28);border-radius:8px;cursor:pointer;';
            const box = document.createElement('input');
            box.type = 'checkbox'; box.value = String(index); box.dataset.index = String(index);
            box.style.cssText = 'margin-top:2px;flex:0 0 auto;';
            const text = document.createElement('span'); text.style.cssText = 'line-height:1.5;';
            const rot = Number(item.rotation) || 0;
            const deletedSuffix = item._archived
                ? `  ·  已删除归档${item.deletedAt ? `（${new Date(item.deletedAt).toLocaleString()}）` : ''}`
                : '';
            text.textContent = `${displayIndex + 1}. ${item.name || `已删除图片${displayIndex + 1}`}${rot ? `  ·  旋转 ${rot}°` : ''}${deletedSuffix}`;
            label.appendChild(box); label.appendChild(text);
            list.appendChild(label);
        });
        dialog.appendChild(list);
        const selectionCount = document.createElement('div');
        selectionCount.id = 'vsSessionSelectionCount';
        selectionCount.style.cssText = 'font-size:13px;opacity:.78;margin:4px 0 8px;';
        dialog.appendChild(selectionCount);
        const confirm = close_button('加载所选', async () => {
            const indexes = [...list.querySelectorAll('input[type=checkbox]:checked')].map(x => Number(x.value));
            if (!indexes.length) return;
            overlay.remove();
            await main_load_session_from_disk(s.dir, indexes);
        });
        confirm.id = 'vsSessionLoadConfirm';
        confirm.classList.add('vs-session-load-confirm');
        const selectAll = close_button('全选', () => {
            list.querySelectorAll('input[type=checkbox]').forEach(x => { x.checked = true; });
            updateCount();
        });
        selectAll.id = 'vsSessionSelectAll';
        const clearAll = close_button('取消全选', () => {
            list.querySelectorAll('input[type=checkbox]').forEach(x => { x.checked = false; });
            updateCount();
        });
        clearAll.id = 'vsSessionClearAll';
        const updateCount = () => {
            const n = list.querySelectorAll('input[type=checkbox]:checked').length;
            selectionCount.textContent = `已选择 ${n} 张，将保留现有 ${state.imageList.length} 张`;
            confirm.disabled = n === 0;
            confirm.style.opacity = n ? '1' : '.45';
            confirm.style.cursor = n ? 'pointer' : 'not-allowed';
        };
        list.addEventListener('change', updateCount);
        updateCount();
        footer.replaceChildren(
            close_button('返回选择运行', () => render_sessions()),
            selectAll, clearAll, confirm,
            close_button('取消', () => overlay.remove())
        );
        dialog.appendChild(footer);
    };

    render_sessions();
    overlay.appendChild(dialog);
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
    document.body.appendChild(overlay);
}

/**
 * 把历史运行中所选的图片追加到本次运行。已有相册/当前展示/当前批注全部保留；
 * 每张选中的历史原图 + 完整批注立即写成“本次会话”的新 dbId/v0001，旧会话只读。
 * indexes 是历史 manifest.images 的零基下标；省略时表示该次运行的全部图片。
 */
async function main_load_session_from_disk(sessionDir, indexes = null) {
    const kept = state.imageList.length;
    if (!sessionStore.ready) return { ok: false, imported: 0, failed: 0, kept, total: kept, error: '本次运行数据库尚未就绪' };
    try {
        main_show_toast('正在读取数据库…', 1500);
        const manifest = JSON.parse(await window.__TAURI__.fs.readTextFile(sessionDir + '\\manifest.json'));
        const activeItems = Array.isArray(manifest.images) ? manifest.images : [];
        const archivedItems = Array.isArray(manifest.deletedImages) ? manifest.deletedImages : [];
        const items = [...activeItems, ...archivedItems];
        if (!items.length) {
            main_show_toast('该会话没有可加载的图片', 3000);
            return { ok: false, imported: 0, failed: 0, kept, total: kept, error: '该会话没有可加载的图片' };
        }
        const wanted = Array.isArray(indexes)
            ? [...new Set(indexes.map(Number))].filter(i => Number.isInteger(i) && i >= 0 && i < items.length).sort((a, b) => a - b)
            : items.map((_, i) => i);
        if (!wanted.length) {
            main_show_toast('请选择要加载的图片', 2500);
            return { ok: false, imported: 0, failed: 0, kept, total: kept, error: '未选择图片' };
        }
        // 先保存当前正在编辑的图（保留 blob，不切走、不改当前角度/批注/视角）。
        if (state.currentImage && state.currentImageIndex >= 0 && !state.isCameraOpen) {
            const flushed = await main_session_flush_current({ release: false });
            if (!flushed) {
                main_show_toast('当前图片保存失败，未加载历史图片', 3500);
                return { ok: false, imported: 0, failed: wanted.length, kept, total: kept, error: '当前图片保存失败' };
            }
        }
        const imported = [];
        const failed = [];
        for (const index of wanted) {
            let entry = null;
            try {
                entry = await sessionStore.loadSessionImage(sessionDir, items[index]);
            } catch (e) {
                console.error('[session] 读取历史图片失败:', items[index]?.id, e);
                failed.push({ index, error: String(e) });
                continue;
            }
            // 新 dbId 尚未写入；push 后 saveEntry 的 manifest 会自然包含已有图片与本批导入项。
            state.imageList.push(entry);
            const meta = await main_session_persist_entry(entry, { release: true });
            if (meta) {
                imported.push(entry);
            } else {
                const p = state.imageList.indexOf(entry);
                if (p >= 0) state.imageList.splice(p, 1);
                try { await sessionStore.removeEntry(entry); } catch (_) {}
                try { await sessionStore.writeManifest(state.imageList); } catch (_) {}
                failed.push({ index, error: '写入本次运行失败' });
            }
        }
        if (imported.length) {
            main_update_sidebar_content();
            main_update_sidebar_selection();
            main_update_photo_button_state();
            // 本次运行原本一张图都没有时，载入的首张导入图可直接展示；原本有图则绝不打扰当前画面。
            if (kept === 0 && state.currentImageIndex < 0) {
                await main_update_image_selection(0);
            }
        }
        if (failed.length) {
            main_show_toast(`已加载 ${imported.length} 张到本次运行，${failed.length} 张读取失败；原有 ${kept} 张已保留`, 4500);
        } else {
            main_show_toast(`已加载 ${imported.length} 张图片到本次运行；原有 ${kept} 张已保留，后续保存只写入本次运行`, 4500);
        }
        return { ok: failed.length === 0 && imported.length > 0, imported: imported.length, failed: failed.length, kept, total: state.imageList.length, sessionId: sessionStore.info?.id || null };
    } catch (e) {
        console.error('加载数据库失败:', e);
        main_show_toast(`加载数据库失败：${e}`, 4000);
        return { ok: false, imported: 0, failed: 0, kept, total: state.imageList.length, error: String(e) };
    }
}

/** 主菜单「恢复出厂设置」：清空软件数据（不含用户 Pictures），重启后生效。 */
async function main_handle_factory_reset() {
    main_hide_menu();
    const ok = window.confirm('恢复出厂设置会删除全部设置、运行数据库、日志、缓存和主题，且不可恢复。\n用户“图片”目录中已有的导出图片不会被删除。\n\n确定继续吗？');
    if (!ok) return;
    try {
        if (state.currentImage && state.currentImageIndex >= 0 && !state.isCameraOpen) {
            await main_session_flush_current({ release: false });
        }
        await window.__TAURI__.core.invoke('factory_reset_all');
        await window.__TAURI__.core.invoke('app_restart_process');
    } catch (e) {
        console.error('恢复出厂失败:', e);
        main_show_toast(`恢复出厂失败：${e}`, 4000);
    }
}

async function main_export_merged_image() {
    const offscreen = main_fetch_offscreen_canvas();
    const mergedCtx = offscreen.ctx;
    const W = DRAW_CONFIG.canvasW, H = DRAW_CONFIG.canvasH;
    const pxScaleX = offscreen.canvas.width / W;
    const pxScaleY = offscreen.canvas.height / H;

    mergedCtx.fillStyle = '#3a3a3a';
    mergedCtx.fillRect(0, 0, W, H);

    const imgEl = dom.imageElement;
    const hasImg = !!(imgEl && imgEl.src && imgEl.style.width);
    let boxX = 0;
    let boxY = 0;
    let boxW = W;
    let boxH = H;

    if (hasImg) {
        boxX = parseFloat(imgEl.style.left) || 0;
        boxY = parseFloat(imgEl.style.top) || 0;
        boxW = parseFloat(imgEl.style.width) || W;
        boxH = parseFloat(imgEl.style.height) || H;
        mergedCtx.save();
        mergedCtx.filter = imgEl.style.filter || 'none';
        mergedCtx.drawImage(imgEl, boxX, boxY, boxW, boxH);
        mergedCtx.restore();
    }

    const tr = window.tileRenderer;
    if (tr) {
        for (const info of tr.tileInfos) {
            if (info.canvas) {
                mergedCtx.drawImage(
                    info.canvas,
                    0, 0,
                    info.canvas.width, info.canvas.height,
                    info.rect.x, info.rect.y,
                    info.rect.width, info.rect.height
                );
            }
        }
    }

    // 图片与批注已是同一基准场景。整体绕画布中心旋转后，只裁剪旋转后的图片包围盒；
    // 不再把图片单独旋转导致批注留在原地，也不再按角度重新适配大小。
    const exportRotation = hasImg ? main_fetch_current_image_rotation() : 0;
    const bounds = hasImg && exportRotation
        ? rotatedRectBounds(boxX, boxY, boxW, boxH, W / 2, H / 2, exportRotation)
        : { x: boxX, y: boxY, width: boxW, height: boxH };
    const crop = document.createElement('canvas');
    crop.width = Math.max(1, Math.ceil(bounds.width * pxScaleX));
    crop.height = Math.max(1, Math.ceil(bounds.height * pxScaleY));
    const cropCtx = crop.getContext('2d');
    cropCtx.fillStyle = '#3a3a3a';
    cropCtx.fillRect(0, 0, crop.width, crop.height);
    cropCtx.save();
    cropCtx.translate(-bounds.x * pxScaleX, -bounds.y * pxScaleY);
    if (exportRotation) {
        cropCtx.translate((W / 2) * pxScaleX, (H / 2) * pxScaleY);
        cropCtx.rotate(exportRotation * Math.PI / 180);
        cropCtx.translate(-(W / 2) * pxScaleX, -(H / 2) * pxScaleY);
    }
    cropCtx.drawImage(offscreen.canvas, 0, 0, offscreen.canvas.width, offscreen.canvas.height,
        0, 0, W * pxScaleX, H * pxScaleY);
    cropCtx.restore();
    main_release_offscreen_canvas(offscreen);

    const dataUrl = crop.toDataURL('image/png');

    if (window.__TAURI__) {
        try {
            const result = await window.__TAURI__.core.invoke('image_save_file', { imageData: dataUrl, prefix: 'export' });
            const prefix = window.i18n?.format_translate('toolbar.exportDone') || '已导出到';
            main_show_toast(`${prefix} ${result?.path || ''}`, 4200);
            console.log('已导出带批注图片:', result?.path);
            return result;
        } catch (err) {
            console.error('导出图片失败:', err);
            main_show_toast(`${window.i18n?.format_translate('toolbar.exportFailed') || '导出失败'}：${err}`);
            return null;
        }
    }

    const link = document.createElement('a');
    link.download = `viewstage_${Date.now()}.png`;
    link.href = dataUrl;
    link.click();
    return null;
}

function main_update_photo_button_state() {
    cameraManager.updatePhotoButtonState();
}

// 设置功能
function main_show_settings() {
    const existingPanel = dom.settingsPanel.classList.contains('visible');
    if (existingPanel) {
        main_hide_settings_panel();
    } else {
        window.__settingsOpenedAt = Date.now();
        main_show_settings_panel();
    }
}

function main_show_settings_panel() {
    main_hide_pen_control_panel();
    
    const panel = dom.settingsPanel;
    // 先让面板可测量：可见性为 hidden 时 offsetHeight 为 0，会把面板贴在按钮上
    panel.classList.add('visible');
    // 先按"摄像头 / 图片"上下文决定显示哪些行，再测量高度，
    // 否则上一次隐藏的行会让测出的高度偏小、面板压到工具栏上
    main_sync_rotation_ui();
    main_update_settings_controls_state();
    const btnRect = dom.btnSettings.getBoundingClientRect();
    const containerRect = document.querySelector('.main-function').getBoundingClientRect();

    const panelWidth = panel.offsetWidth || 220;
    const panelHeight = panel.offsetHeight || 50;
    
    let left = btnRect.left - containerRect.left + (btnRect.width / 2) - (panelWidth / 2);
    let top = btnRect.top - containerRect.top - panelHeight - 10;
    
    if (left < 10) left = 10;
    if (left + panelWidth > containerRect.width - 10) {
        left = containerRect.width - panelWidth - 10;
    }
    
    if (top < 10) {
        top = btnRect.bottom - containerRect.top + 10;
    }
    
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;

}

function main_hide_settings_panel() {
    dom.settingsPanel.classList.remove('visible');
}

/** 应用个性化界面缩放：底部主工具栏 / 侧边栏缩略图 */
function main_apply_ui_scale(settings) {
    if (!settings || typeof settings !== 'object') return;
    const clamp = (v) => String(Math.min(1.5, Math.max(0.8, Number(v) || 1)));
    const rootStyle = document.documentElement.style;
    if (settings.toolbarScale !== undefined) {
        rootStyle.setProperty('--vs-toolbar-scale', clamp(settings.toolbarScale));
    }
    if (settings.sidebarScale !== undefined) {
        rootStyle.setProperty('--vs-sidebar-scale', clamp(settings.sidebarScale));
    }
}
window.main_apply_ui_scale = main_apply_ui_scale;

function main_update_settings_controls_state() {
    const brightnessRow = dom.settingsPanel?.querySelector('.settings-slider-row:has(#cameraBrightness)');
    const contrastRow = dom.settingsPanel?.querySelector('.settings-slider-row:has(#cameraContrast)');
    const brightnessInput = document.getElementById('cameraBrightness');
    const contrastInput = document.getElementById('cameraContrast');
    const rotationRow = document.getElementById('settingsRotationRow');
    const fineRow = document.getElementById('settingsFineRotationRow');

    const disabled = !state.isCameraOpen;
    // 图片模式：已保存的图片也能用旋转按钮和角度滑块（角度按图独立）
    const hasImage = !state.isCameraOpen && !!main_fetch_current_image_entry();

    if (brightnessRow) {
        brightnessRow.classList.toggle('settings-controls-disabled', disabled);
    }
    if (contrastRow) {
        contrastRow.classList.toggle('settings-controls-disabled', disabled);
    }
    if (brightnessInput) {
        brightnessInput.disabled = disabled;
    }
    if (contrastInput) {
        contrastInput.disabled = disabled;
    }
    if (fineRow) {
    fineRow.style.display = (state.isCameraOpen || hasImage) ? '' : 'none';
    }
    if (rotationRow) {
        rotationRow.style.display = (state.isCameraOpen || hasImage) ? '' : 'none';
    }
}

function main_show_settings_window() {
    if (!window.__TAURI__) return;
    const { invoke } = window.__TAURI__.core;
    invoke('window_show_settings').catch(error => {
        // 打开失败必须让老师看见，否则就是「点了没反应」
        console.error('打开设置窗口失败:', error);
        const text = window.i18n?.format_translate('settings.openFailed') || '打开设置窗口失败';
        const detail = String(error ?? '').slice(0, 120);
        window.main_show_toast?.(detail ? `${text}：${detail}` : text, 5000);
    });
}

/**
 * 设置摄像头预览旋转角度（任意角度，非仅 90° 的倍数）
 * @param {number} deg - 角度
 * @param {boolean} [persist=false] - 是否写入配置（defaultRotation）
 */
function main_set_camera_rotation(deg, persist = false) {
    const normalized = ((Number(deg) || 0) % 360 + 360) % 360;
    state.cameraRotation = Math.round(normalized * 10) / 10;
    if (state.isCameraOpen) {
        main_update_camera_video_style();
    }
    if (state.isCameraOpen) main_update_scene_rotation();
    const rotSlider = document.getElementById('cameraRotationSlider');
    const rotValueEl = document.getElementById('cameraRotationValue');
    if (rotSlider) rotSlider.value = String(Math.round(state.cameraRotation));
    if (rotValueEl) rotValueEl.textContent = `${Math.round(state.cameraRotation)}°`;
    if (persist) main_save_rotation_setting(state.cameraRotation);
}

function main_save_rotation_setting(deg) {
    if (!window.__TAURI__) return;
    try {
        window.__TAURI__.core.invoke('settings_save_all', { settings: { defaultRotation: Number(deg) || 0 } })
            .catch(err => console.warn('保存默认旋转角度失败:', err));
    } catch (err) {
        console.warn('保存默认旋转角度失败:', err);
    }
}

/** 把选定的摄像头写入配置（重启后仍然使用这个摄像头） */
function main_save_default_camera(deviceId) {
    if (!window.__TAURI__) return;
    try {
        window.__TAURI__.core.invoke('settings_save_all', { settings: { defaultCamera: deviceId || '' } })
            .catch(err => console.warn('保存默认摄像头失败:', err));
    } catch (err) {
        console.warn('保存默认摄像头失败:', err);
    }
}

/** 依次切换摄像头（多摄像头场景） */
async function main_handle_switch_camera() {
    try {
        const result = await cameraManager.switchCamera();
        if (!result) {
            main_show_toast(window.i18n?.format_translate('camera.onlyOne') || '只检测到一个摄像头，无法切换');
            return;
        }
        const prefix = window.i18n?.format_translate('camera.switchedTo') || '已切换到';
        main_show_toast(`${prefix} ${result.label} (${result.index}/${result.total})`);
    } catch (err) {
        console.error('切换摄像头失败:', err);
        main_show_toast(window.i18n?.format_translate('camera.switchFailed') || '切换摄像头失败');
    }
}

// ===== 按图独立的旋转角度 =====
// 旋转是"元数据"：每张图只记录自己的角度，用 CSS transform 显示，不重采样像素。
// 这样 ↺ / ↻（±90°）和角度滑块改的是同一个值、可以任意叠加，
// 也能随时转回原角度，且不会因为反复旋转而损失清晰度。

/** 当前选中的图片条目（拍照 / 导入进相册的那张），没有则返回 null */
function main_fetch_current_image_entry() {
    const idx = state.currentImageIndex;
    if (idx < 0 || idx >= state.imageList.length) return null;
    const entry = state.imageList[idx];
    if (!entry || !entry.full) return null;
    return entry;
}

/** 当前选中图片的旋转角度（0~359.9）；没有选中图片时返回 0 */
function main_fetch_current_image_rotation() {
    const entry = main_fetch_current_image_entry();
    if (!entry) return 0;
    const deg = Number(entry.rotation);
    if (!Number.isFinite(deg)) return 0;
    return ((deg % 360) + 360) % 360;
}

/** 规范化角度到 [0, 360) 并保留一位小数 */
function main_normalize_rotation(deg) {
    const n = ((Number(deg) || 0) % 360 + 360) % 360;
    return Math.round(n * 10) / 10;
}

/**
 * 计算图片固定基础摆放（与角度无关）。
 * 旋转时绝不重新 fit，否则角度变化会带着图片一起放大/缩小；
 * 显示旋转由 canvas-rotator 对图片和批注整体执行。
 * 保留第三个参数只为兼容旧调用点，不再参与计算。
 */
function main_calc_image_fit(imgW, imgH) {
    const fill2x = DRAW_CONFIG.canvasFill2x;
    const baseW = fill2x ? DRAW_CONFIG.canvasW : DRAW_CONFIG.screenW;
    const baseH = fill2x ? DRAW_CONFIG.canvasH : DRAW_CONFIG.screenH;
    return calcStageImageFit(imgW, imgH, baseW, baseH, DRAW_CONFIG.canvasW, DRAW_CONFIG.canvasH);
}

/** 摆放 #imageElement 的固定基础几何；实际旋转由中心旋转轴统一承担。 */
function main_apply_image_geometry(imgW, imgH) {
    if (!imgW || !imgH) return;
    const fit = main_calc_image_fit(imgW, imgH);
    dom.imageElement.style.left = fit.drawX + 'px';
    dom.imageElement.style.top = fit.drawY + 'px';
    dom.imageElement.style.width = fit.drawW + 'px';
    dom.imageElement.style.height = fit.drawH + 'px';
    dom.imageElement.style.transformOrigin = 'center center';
    dom.imageElement.style.transform = '';
    main_update_scene_rotation();
}

/** 更新旋转轴；图片基础几何不变，批注与底图共享同一个旋转，无需重采样。 */
function main_update_image_rotation_transform() {
    const img = dom.imageElement;
    if (img && img.src) main_apply_image_geometry(img.naturalWidth || 0, img.naturalHeight || 0);
    else main_update_scene_rotation();
}

/** 设置当前选中图片的旋转角度（0~359.9，顺时针为正） */
function main_set_current_image_rotation(deg) {
    const entry = main_fetch_current_image_entry();
    if (!entry) return;
    const rounded = main_normalize_rotation(deg);
    entry.rotation = rounded;
    state.currentImageRotation = rounded;
    main_update_image_rotation_transform();
    main_sync_rotation_ui();
    main_update_settings_controls_state();
}

/** 在当前角度上叠加 deltaDeg（↺ 传 -90，↻ 传 +90） */
function main_rotate_selected_image_by(deltaDeg) {
    if (state.isCameraOpen) {
        main_set_camera_rotation((state.cameraRotation || 0) + deltaDeg);
        return;
    }
    const entry = main_fetch_current_image_entry();
    if (!entry) {
        main_show_toast(window.i18n?.format_translate('rotation.noImage') || '当前没有可旋转的图片');
        return;
    }
    main_set_current_image_rotation(main_fetch_current_image_rotation() + deltaDeg);
}

/** 同步旋转滑块 UI 到当前上下文（摄像头角度 / 当前图片角度） */
function main_sync_rotation_ui() {
    const deg = state.isCameraOpen ? (state.cameraRotation || 0) : main_fetch_current_image_rotation();
    const shown = Math.round(main_normalize_rotation(deg)) % 360;
    const rotSlider = document.getElementById('cameraRotationSlider');
    const rotValueEl = document.getElementById('cameraRotationValue');
    if (rotSlider) rotSlider.value = String(shown);
    if (rotValueEl) rotValueEl.textContent = `${shown}°`;
    main_update_scene_rotation();
}

/** 旋转入口：设置面板的 ↺ / ↻ 按钮，以及 Tauri 的 rotate-image 事件 */
function main_update_image_rotation(direction) {
    const delta = direction === 'left' ? -90 : 90;
    if (state.isCameraOpen) {
        main_set_camera_rotation((state.cameraRotation || 0) + delta);
        console.log(`摄像头画面已旋转到 ${state.cameraRotation}°`);
        return;
    }
    main_rotate_selected_image_by(delta);
}

/** 把画布视野重新摆到能完整显示图片的位置（不动缩放，只居中） */
function main_fit_canvas_to_view() {
    state.canvasX = -(DRAW_CONFIG.canvasW * state.scale - DRAW_CONFIG.screenW) / 2;
    state.canvasY = -(DRAW_CONFIG.canvasH * state.scale - DRAW_CONFIG.screenH) / 2;
    main_update_move_bound();
    main_update_canvas_position();
    main_update_canvas_transform();
}
window.main_fit_canvas_to_view = main_fit_canvas_to_view;


const SIDEBAR_PLACEHOLDER = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="113"><rect fill="#2a2a2e" width="200" height="113"/></svg>');

let sidebarObserver = null;

function main_destroy_sidebar_lazy_loader() {
    if (sidebarObserver) {
        sidebarObserver.disconnect();
        sidebarObserver = null;
    }
}

function main_setup_sidebar_lazy_loader(sidebarContent) {
    main_destroy_sidebar_lazy_loader();

    sidebarObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            const item = entry.target;
            const img = item.querySelector('.sidebar-thumbnail');
            if (!img) continue;

            if (entry.isIntersecting) {
                if (img.src === SIDEBAR_PLACEHOLDER) {
                    const index = parseInt(item.dataset.index);
                    const imgData = state.imageList[index];
                    if (imgData && imgData.thumbnail) {
                        img.src = imgData.thumbnail;
                    }
                }
            }
        }
    }, {
        root: sidebarContent,
        rootMargin: '300px 0px'
    });

    sidebarContent.querySelectorAll('.sidebar-image-item').forEach(item => {
        sidebarObserver.observe(item);
    });
}

function main_handle_sidebar_toggle() {
    const existingSidebar = document.querySelector('.sidebar:not(.file-sidebar)');
    const existingFileSidebar = document.querySelector('.file-sidebar');
    
    if (existingFileSidebar) {
        main_hide_file_sidebar();
    }
    
    if (existingSidebar) {
        main_hide_sidebar();
    } else {
        main_show_sidebar();
    }
}

function main_show_sidebar() {
    const sidebarElement = document.createElement('div');
    sidebarElement.classList.add('sidebar');
    
    const noImagesText = window.i18n?.format_translate('common.noImages') || '暂无图片';
    const imageListText = window.i18n?.format_translate('sidebar.imageList') || '图片列表';
    const importImageText = window.i18n?.format_translate('sidebar.importImage') || '导入图片';
    const deleteText = window.i18n?.format_translate('common.delete') || '删除';
    const showingText = window.i18n?.format_translate('sidebar.showing') || '展示中';
    const collapseText = window.i18n?.format_translate('common.collapse') || '收起';
    
    let imageListHTML = '';
    if (state.imageList.length === 0) {
        imageListHTML = `<div class="sidebar-empty">${noImagesText}</div>`;
    } else {
        state.imageList.forEach((imgData, index) => {
            const isActive = (state.currentImageIndex >= 0 && index === state.currentImageIndex) ? 'active' : '';
            const imageAlt = window.i18n?.format_translate('sidebar.imageAlt', { n: index + 1 }) || `图片${index + 1}`;
            const filterStyle = imgData.captureFilter ? ` style="filter: ${imgData.captureFilter.replace(/"/g, '&quot;')}"` : '';
            imageListHTML += `
                <div class="sidebar-image-item ${isActive}" data-index="${index}">
                    <img src="${imgData.thumbnail}" class="sidebar-thumbnail" alt="${imageAlt}" loading="lazy"${filterStyle}>
                    <span class="sidebar-image-badge">${showingText}</span>
                    <div class="sidebar-image-actions">
                        <button class="sidebar-btn-delete" title="${deleteText}">✕</button>
                    </div>
                </div>
            `;
        });
    }
    
    sidebarElement.innerHTML = `
        <div class="sidebar-header"><span class="sidebar-header-text">${imageListText}</span></div>
        <div class="sidebar-content">
            ${imageListHTML}
        </div>
        <button class="sidebar-import-btn" id="btnImportImageSidebar">
            ${ThemeManager.theme_fetch_icon('image', { alt: importImageText })}
            ${importImageText}
        </button>
    `;
    dom.canvasContainer.appendChild(sidebarElement);
    
    document.getElementById('btnImportImageSidebar')?.addEventListener('click', main_load_image);
    
    document.querySelectorAll('.sidebar-image-item').forEach(item => {
        const index = parseInt(item.dataset.index);
        
        item.querySelector('.sidebar-btn-delete')?.addEventListener('click', (e) => {
            e.stopPropagation();
            main_delete_image(index);
        });
        
        item.addEventListener('click', () => main_update_image_selection(index));
    });
    
    const sidebarContent = sidebarElement.querySelector('.sidebar-content');
    if (sidebarContent && state.imageList.length > 0) {
        main_setup_sidebar_lazy_loader(sidebarContent);
    }
    
    const showText = ThemeManager.theme_fetch_toolbar_text();
    dom.btnExpand.innerHTML = `
        ${ThemeManager.theme_fetch_icon('collapse', { alt: collapseText })}
        ${showText ? collapseText : ''}
    `;
    console.log('展开侧边栏');
}

// 串行化切图：老师连续快速点击两张缩略图时，前一次落盘/加载完成后再执行下一次，
// 避免旧异步回调把新图状态覆盖（串图/丢版本）。
let main_image_selection_queue = Promise.resolve();
function main_update_image_selection(index) {
    const run = () => main_update_image_selection_impl(index);
    const p = main_image_selection_queue.then(run, run);
    main_image_selection_queue = p.catch(() => {});
    return p;
}

async function main_update_image_selection_impl(index) {
    if (index < 0 || index >= state.imageList.length) return;
    
    if (index === state.currentImageIndex && state.currentImage) {
        // 点击同一张图 = 切回摄像头，也要先把这一张的新版本落盘并释放内存
        await main_session_flush_current({ release: true });
        (async () => {
            try {
                main_save_current_source_data();
                
                state.currentImageIndex = -1;
                state.currentImage = null;
                currentSourceId = null;
                main_delete_image_layer();
                main_delete_draw_canvas();
                
                if (state.isCameraOpen) {
                    await main_update_camera_state(false);
                }
                
                await main_update_source('cam');
                
                if (!state.isCameraOpen) {
                    await main_update_camera_state(true);
                }
                
                main_update_sidebar_selection();
                main_update_photo_button_state();
                main_sync_rotation_ui();
                main_update_settings_controls_state();
                console.log('返回摄像头');
            } catch (error) {
                console.error('返回摄像头失败:', error);
            }
        })();
        return;
    }
    
    state.currentImageIndex = index;
    state.currentFolderIndex = -1;
    state.currentFolderPageIndex = -1;
    
    // 使用源ID切换源（自动保存当前并加载目标源的数据）
    const imgData = state.imageList[index];
    
    if (!imgData.sourceId) {
        imgData.sourceId = main_create_source_id('pic');
    }
    if (!imgData.full || imgData._released) {
        const loaded = await sessionStore.ensureEntryLoaded(imgData);
        if (!loaded) {
            main_show_toast('无法从本次运行数据库读取这张图片', 3000);
            return;
        }
    }
    
    await main_update_source(imgData.sourceId);
    
    const img = new Image();
    img.onload = async () => {
        state.currentImage = img;
        imgData._released = false;
        
        if (state.isCameraOpen) {
            await main_update_camera_state(false);
        }
        if (window.__lightAvailable) {
            window.__savedLightState = window.__lightOn;
            main_light_off();
            dom.btnLight.style.display = 'none';
        }
        main_render_image_centered(img);
        
        // 恢复拍摄时的 CSS filter，保证与实际效果一致
        if (imgData.captureFilter) {
            dom.imageElement.style.filter = imgData.captureFilter;
        }
        
        await main_render_all_strokes();
        main_update_sidebar_selection();
        main_update_photo_button_state();
        main_sync_rotation_ui();
        main_update_settings_controls_state();
    };
    img.onerror = () => {
        console.error(`加载图片 ${index + 1} 失败`);
    };
    img.src = imgData.full;
    
    console.log(`切换到图片 ${index + 1}`);
}

let main_image_delete_queue = Promise.resolve();

/**
 * 删除相册照片。删除前必须先写入会话数据库并归档（保留全部版本），
 * 数据库写入失败时取消这次删除，绝不出现“界面删了、数据库没存”的丢图。
 */
function main_delete_image(index) {
    const imgData = state.imageList[index];
    if (!imgData) return Promise.resolve(null);
    const p = main_image_delete_queue.then(() => main_delete_image_archived(imgData));
    main_image_delete_queue = p.catch(() => {});
    return p;
}

async function main_delete_image_archived(imgData) {
    let index = state.imageList.indexOf(imgData);
    if (index < 0) return null;
    if (!sessionStore.ready) {
        main_show_toast('会话数据库尚未就绪，照片未删除', 3200);
        return null;
    }
    try {
        const isCurrent = state.currentImageIndex === index && !!state.currentImage;
        // 当前正在编辑/展示的照片：先把此刻的完整批注、旋转角度、合成图写为新版本。
        if (isCurrent) {
            const saved = await main_session_flush_current({ release: false, entry: imgData });
            if (!saved) throw new Error('当前照片保存失败');
        } else if (!imgData.dbId || !imgData._dbVersion) {
            const saved = await main_session_persist_entry(imgData, {
                strokes: imgData._restoreStrokes || [],
                release: false
            });
            if (!saved) throw new Error('照片保存失败');
        }
        if (!imgData.dbId || !imgData._dbVersion) throw new Error('照片尚未写入数据库');

        index = state.imageList.indexOf(imgData);
        if (index < 0) return null;
        const remaining = state.imageList.filter(e => e !== imgData);
        const archived = await sessionStore.archiveEntry(imgData, { entries: remaining });

        // 只有归档写盘成功后才从当前相册移除；图片目录与历史版本一律保留。
        if (imgData.full && imgData.full.startsWith('blob:')) {
            URL.revokeObjectURL(imgData.full);
        }
        if (imgData.thumbnail && imgData.thumbnail.startsWith('blob:')) {
            URL.revokeObjectURL(imgData.thumbnail);
        }
        state.imageList.splice(index, 1);
        imgData._archivedIntoDatabase = true;

        if (state.currentImageIndex === index) {
            if (state.imageList.length > 0) {
                const newIndex = Math.min(index, state.imageList.length - 1);
                state.currentImageIndex = -1;
                main_update_image_selection(newIndex);
            } else {
                state.currentImageIndex = -1;
                state.currentImage = null;
                main_delete_image_layer();
                main_delete_draw_canvas();
                main_update_photo_button_state();
                main_init_camera();
            }
        } else if (state.currentImageIndex > index) {
            state.currentImageIndex--;
        }

        main_update_sidebar_content();
        console.log(`删除图片 ${index + 1}：已保存到数据库归档`);
        return archived;
    } catch (e) {
        console.error('[delete] 照片归档失败，已取消删除:', e);
        main_show_toast(`保存到数据库失败，照片未删除：${e?.message || e}`, 4200);
        return null;
    }
}

let lastSidebarSelection = -2;

function main_update_sidebar_selection() {
    if (lastSidebarSelection === state.currentImageIndex) return;
    
    const sidebarContent = document.querySelector('.sidebar:not(.file-sidebar) .sidebar-content');
    if (!sidebarContent) return;
    
    const items = sidebarContent.querySelectorAll('.sidebar-image-item');
    
    if (lastSidebarSelection >= 0 && lastSidebarSelection < items.length) {
        const prevItem = items[lastSidebarSelection];
        prevItem.classList.remove('active');
    }
    
    if (state.currentImageIndex >= 0 && state.currentImageIndex < items.length) {
        const curItem = items[state.currentImageIndex];
        curItem.classList.add('active');
        const curImg = curItem.querySelector('.sidebar-thumbnail');
        if (curImg && curImg.src === SIDEBAR_PLACEHOLDER) {
            const imgData = state.imageList[state.currentImageIndex];
            if (imgData && imgData.thumbnail) {
                curImg.src = imgData.thumbnail;
            }
        }
    }
    
    lastSidebarSelection = state.currentImageIndex;
    
    document.querySelectorAll('.file-sidebar .sidebar-image-item').forEach(item => {
        item.classList.remove('active');
    });
}

function main_update_sidebar_content() {
    const sidebarContent = document.querySelector('.sidebar:not(.file-sidebar) .sidebar-content');
    if (!sidebarContent) return;
    
    const noImagesText = window.i18n?.format_translate('common.noImages') || '暂无图片';
    const deleteText = window.i18n?.format_translate('common.delete') || '删除';
    const showingText = window.i18n?.format_translate('sidebar.showing') || '展示中';
    
    let imageListHTML = '';
    if (state.imageList.length === 0) {
        imageListHTML = `<div class="sidebar-empty">${noImagesText}</div>`;
    } else {
        state.imageList.forEach((imgData, index) => {
            const isActive = (state.currentImageIndex >= 0 && index === state.currentImageIndex) ? 'active' : '';
            const imageAlt = window.i18n?.format_translate('sidebar.imageAlt', { n: index + 1 }) || `图片${index + 1}`;
            const filterStyle = imgData.captureFilter ? ` style="filter: ${imgData.captureFilter.replace(/"/g, '&quot;')}"` : '';
            imageListHTML += `
                <div class="sidebar-image-item ${isActive}" data-index="${index}">
                    <img src="${imgData.thumbnail}" class="sidebar-thumbnail" alt="${imageAlt}" loading="lazy"${filterStyle}>
                    <span class="sidebar-image-badge">${showingText}</span>
                    <div class="sidebar-image-actions">
                        <button class="sidebar-btn-delete" title="${deleteText}">✕</button>
                    </div>
                </div>
            `;
        });
    }
    
    sidebarContent.innerHTML = imageListHTML;
    
    document.querySelectorAll('.sidebar-image-item').forEach(item => {
        const index = parseInt(item.dataset.index);
        
        item.querySelector('.sidebar-btn-delete')?.addEventListener('click', (e) => {
            e.stopPropagation();
            main_delete_image(index);
        });
        
        item.addEventListener('click', () => main_update_image_selection(index));
    });
    
    if (state.imageList.length > 0) {
        main_setup_sidebar_lazy_loader(sidebarContent);
        const activeItem = sidebarContent.querySelector('.sidebar-image-item.active');
        if (activeItem) {
            activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }
}

function main_hide_sidebar() {
    const sidebar = document.querySelector('.sidebar');
    if (sidebar) {
        sidebar.classList.add('collapse');
        sidebar.addEventListener('animationend', function() {
            sidebar.remove();
        }, { once: true });
    }
    
    main_destroy_sidebar_lazy_loader();
    
    const imageText = window.i18n?.format_translate('toolbar.image') || '图片';
    const showText = ThemeManager.theme_fetch_toolbar_text();
    dom.btnExpand.innerHTML = `
        ${ThemeManager.theme_fetch_icon('image', { alt: imageText })}
        ${showText ? imageText : ''}
    `;
    console.log('收起侧边栏');
}

// 文件侧边栏
function main_handle_file_sidebar_toggle() {
    const existingFileSidebar = document.querySelector('.file-sidebar');
    const existingSidebar = document.querySelector('.sidebar:not(.file-sidebar)');
    
    if (existingSidebar) {
        main_hide_sidebar();
    }
    
    if (existingFileSidebar) {
        main_hide_file_sidebar();
    } else {
        main_show_file_sidebar();
    }
}

function main_show_file_sidebar() {
    const existingSidebar = document.querySelector('.file-sidebar');
    if (existingSidebar) {
        main_update_file_sidebar_content();
        return;
    }
    
    const noFilesText = window.i18n?.format_translate('common.noFiles') || '暂无文件';
    const fileListText = window.i18n?.format_translate('sidebar.fileList') || '文件列表';
    const addFileText = window.i18n?.format_translate('sidebar.addFile') || '添加文件';
    const collapseText = window.i18n?.format_translate('common.collapse') || '收起';
    
    const fileSidebarElement = document.createElement('div');
    fileSidebarElement.classList.add('sidebar', 'file-sidebar');
    
    let contentHTML = '';
    if (state.fileList.length === 0) {
        contentHTML = `<div class="sidebar-empty">${noFilesText}</div>`;
    } else {
        state.fileList.forEach((folder, index) => {
            const isWord = folder.isWord === true;
            const iconName = isWord ? 'word' : 'pdf';
            const fileAlt = window.i18n?.format_translate('toolbar.file') || '文件';
            const pagesText = window.i18n?.format_translate('sidebar.pages', { n: folder.pages.length }) || `${folder.pages.length}页`;
            contentHTML += `
                <div class="sidebar-folder-item" data-index="${index}">
                    ${ThemeManager.theme_fetch_icon(iconName, { alt: fileAlt })}
                    <span class="folder-name">${folder.name}</span>
                    <span class="folder-count">${pagesText}</span>
                </div>
            `;
        });
    }
    
    fileSidebarElement.innerHTML = `
        <div class="sidebar-header"><span class="sidebar-header-text">${fileListText}</span></div>
        <div class="sidebar-content">
            ${contentHTML}
        </div>
        <button class="sidebar-import-btn" id="btnAddFile">
            ${ThemeManager.theme_fetch_icon('addFile', { alt: addFileText })}
            ${addFileText}
        </button>
    `;
    
    dom.canvasContainer.appendChild(fileSidebarElement);
    
    document.getElementById('btnAddFile')?.addEventListener('click', () => {
        main_load_pdf();
    });
    
    document.querySelectorAll('.sidebar-folder-item').forEach(item => {
        item.addEventListener('click', () => {
            const index = parseInt(item.dataset.index);
            if (window.documentReaderManager) {
                main_hide_file_sidebar();
                window.documentReaderManager.open(index);
            }
        });
    });
    
    const showText = ThemeManager.theme_fetch_toolbar_text();
    dom.btnSave.innerHTML = `
        ${ThemeManager.theme_fetch_icon('collapse', { alt: collapseText })}
        ${showText ? collapseText : ''}
    `;
    console.log('展开文件侧边栏');
}


function main_update_file_sidebar_content() {
    const sidebarContent = document.querySelector('.file-sidebar .sidebar-content');
    if (!sidebarContent) return;
    
    const noFilesText = window.i18n?.format_translate('common.noFiles') || '暂无文件';
    
    let contentHTML = '';
    if (state.fileList.length === 0) {
        contentHTML = `<div class="sidebar-empty">${noFilesText}</div>`;
    } else {
        state.fileList.forEach((folder, index) => {
            const isWord = folder.isWord === true;
            const iconName = isWord ? 'word' : 'pdf';
            console.log(`文件夹 ${folder.name}: isWord=${isWord}, iconName=${iconName}`);
            const fileAlt = window.i18n?.format_translate('toolbar.file') || '文件';
            const pagesText = window.i18n?.format_translate('sidebar.pages', { n: folder.pages.length }) || `${folder.pages.length}页`;
            contentHTML += `
                <div class="sidebar-folder-item" data-index="${index}">
                    ${ThemeManager.theme_fetch_icon(iconName, { alt: fileAlt })}
                    <span class="folder-name">${folder.name}</span>
                    <span class="folder-count">${pagesText}</span>
                </div>
            `;
        });
    }
    
    sidebarContent.innerHTML = contentHTML;
    
    document.querySelectorAll('.sidebar-folder-item').forEach(item => {
        item.addEventListener('click', () => {
            const index = parseInt(item.dataset.index);
            if (window.documentReaderManager) {
                main_hide_file_sidebar();
                window.documentReaderManager.open(index);
            }
        });
    });
}

function main_load_pdf() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,.docx,.doc';
    
    input.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        
        if (currentSourceId) {
            main_save_current_source_data();
        }
        
        const wasCameraOpen = state.isCameraOpen;
        
        if (state.isCameraOpen) {
            await main_update_camera_state(false);
        }
        
        const fileName = file.name.toLowerCase();
        const isWord = fileName.endsWith('.docx') || fileName.endsWith('.doc');
        
        if (isWord) {
            main_show_loading_overlay(window.i18n?.format_translate('loading.detectingOffice') || '正在检测 Office 软件...');
            
            const { invoke } = window.__TAURI__.core;
            
            let detection;
            try {
                detection = await invoke('office_detect_all');
                console.log('Office 检测结果:', detection);
                if (detection.recommended === 'None') {
                    main_hide_loading_overlay();
                    main_show_error_dialog(
                        window.i18n?.format_translate('errors.officeNotInstalled') || 'Office 未安装',
                        window.i18n?.format_translate('errors.officeNotInstalledDesc') || '未检测到可用的 Office 软件\n\n请安装以下软件之一：\n• Microsoft Word\n• WPS Office\n• LibreOffice\n\n或将 Word 文档另存为 PDF 后导入'
                    );
                    if (wasCameraOpen) await main_update_camera_state(true);
                    return;
                }
            } catch (e) {
                main_hide_loading_overlay();
                console.log('检测 Office 失败:', e);
                main_show_error_dialog(
                    window.i18n?.format_translate('errors.officeDetectFailed') || '检测失败',
                    window.i18n?.format_translate('errors.officeDetectFailedDesc') || '检测 Office 软件失败，请重试'
                );
                if (wasCameraOpen) await main_update_camera_state(true);
                return;
            }
            
            main_update_loading_progress(window.i18n?.format_translate('loading.readingFile') || '正在读取文件...');
            
            let arrayBuffer = await file.arrayBuffer();
            let uint8Array = new Uint8Array(arrayBuffer);
            const fileMd5 = main_calculate_md5(uint8Array);
            
            console.log('文件大小:', uint8Array.length, '字节');
            
            main_update_loading_progress(window.i18n?.format_translate('loading.processingWord') || '正在处理 Word 文档...');
            
            let pdfPath = null;
            try {
                const fileDataForConvert = Array.from(uint8Array);
                arrayBuffer = null;
                uint8Array = null;
                pdfPath = await invoke('office_convert_docx_to_pdf_bytes', {
                    fileData: fileDataForConvert,
                    fileName: file.name
                });
                console.log('Word 文档已转换为 PDF:', pdfPath);
            } catch (convertError) {
                main_hide_loading_overlay();
                console.error('Word 转换失败:', convertError);
                const errorMsg = String(convertError);
                let friendlyMsg = window.i18n?.format_translate('errors.wordConvertFailed') || 'Word 文档转换失败';
                
                if (errorMsg.includes('Office') || errorMsg.includes('Word') || errorMsg.includes('WPS')) {
                    friendlyMsg = window.i18n?.format_translate('errors.officeCallFailed') || 'Office 软件调用失败\n\n可能的原因：\n• Office 软件未正确安装\n• 文件被其他程序占用\n• 文件格式不支持';
                }
                
                main_show_error_dialog(
                    window.i18n?.format_translate('errors.convertFailed') || '转换失败',
                    friendlyMsg,
                    () => {
                        main_load_pdf();
                    }
                );
                if (wasCameraOpen) await main_update_camera_state(true);
                return;
            }
            
            main_update_loading_progress(window.i18n?.format_translate('loading.renderingPage') || '正在渲染页面...');
            
            try {
                const pdfReady = await main_wait_pdfjs();
                if (!pdfReady) {
                    main_hide_loading_overlay();
                    main_show_error_dialog(
                        window.i18n?.format_translate('errors.loadFailed') || '加载失败',
                        window.i18n?.format_translate('errors.pdfLoadTimeout') || 'PDF 库加载超时\n\n请重启应用后重试'
                    );
                    if (wasCameraOpen) await main_update_camera_state(true);
                    return;
                }
                
                const { readFile, remove } = window.__TAURI__.fs;
                let pdfBytes = await readFile(pdfPath);
                let pdfArrayBuffer = pdfBytes.buffer;
                const pdf = await pdfjsLib.getDocument({
                    data: pdfArrayBuffer,
                    enableXfa: false,
                    useSystemFonts: false,
                    isEvalSupported: false
                }).promise;
                pdfBytes = null;
                pdfArrayBuffer = null;
                
                const totalPages = pdf.numPages;
                const docNumber = sourceIdCounters.doc++;
                const folder = {
                    name: file.name.replace(/\.(pdf|docx|doc)$/i, ''),
                    pages: [],
                    isWord: true,
                    pdfDoc: pdf,
                    totalPages: totalPages,
                    docNumber: docNumber,
                    fileMd5: fileMd5
                };
                
                folder.pages = await main_render_pdf_pages_lazy(pdf, totalPages, PDF_INITIAL_RENDER_PAGES, docNumber);
                
                state.fileList.push(folder);
                main_update_file_sidebar_content();
                
                const existingFileSidebar = document.querySelector('.file-sidebar');
                if (!existingFileSidebar) {
                    main_show_file_sidebar();
                }
                
                main_hide_loading_overlay();
                console.log(`文件已导入: ${folder.name}，共${folder.pages.length}页`);

                // PDF 加载后内存占用可能较高，自动清理
                const invoke = window.__TAURI__?.core?.invoke;
                if (invoke) {
                    const now = Date.now();
                    if (!window.__memclean_last_auto || now - window.__memclean_last_auto >= 600000) {
                        invoke('memreduct_get_usage').then(usage => {
                            if (usage > 80) {
                                console.log(`[memclean] PDF加载后内存使用率 ${usage}%，自动清理`);
                                window.__memclean_last_auto = Date.now();
                                invoke('memreduct_clean_now', { mask: null }).catch(() => {});
                            }
                        }).catch(() => {});
                    }
                }

                if (wasCameraOpen) await main_update_camera_state(true);
                
                try {
                    await remove(pdfPath);
                } catch (e) {
                    console.log('清理转换的 PDF 失败:', e);
                }
            } catch (error) {
                main_hide_loading_overlay();
                console.error('文件导入失败:', error);
                main_show_error_dialog(
                    window.i18n?.format_translate('errors.importFailed') || '导入失败',
                    window.i18n?.format_translate('errors.importFailedDesc') || '文件导入失败，请确保文件格式正确'
                );
                if (wasCameraOpen) await main_update_camera_state(true);
            }
        } else {
            main_show_loading_overlay(window.i18n?.format_translate('loading.importingFile') || '正在导入文件...');
            
            try {
                const pdfReady = await main_wait_pdfjs();
                if (!pdfReady) {
                    main_hide_loading_overlay();
                    main_show_error_dialog(
                        window.i18n?.format_translate('errors.loadFailed') || '加载失败',
                        window.i18n?.format_translate('errors.pdfLoadTimeout') || 'PDF 库加载超时\n\n请重启应用后重试'
                    );
                    if (wasCameraOpen) await main_update_camera_state(true);
                    return;
                }
                
                let pdfArrayBuffer = await file.arrayBuffer();

                // PDF 解析（Worker 线程）与 MD5（主线程）并发执行
                const pdfPromise = pdfjsLib.getDocument({
                    data: pdfArrayBuffer,
                    enableXfa: false,
                    useSystemFonts: false,
                    isEvalSupported: false
                }).promise;
                const fileMd5 = main_calculate_md5(new Uint8Array(pdfArrayBuffer));
                const pdf = await pdfPromise;
                pdfArrayBuffer = null;
                
                const totalPages = pdf.numPages;
                const docNumber = sourceIdCounters.doc++;
                const folder = {
                    name: file.name.replace('.pdf', ''),
                    pages: [],
                    pdfDoc: pdf,
                    totalPages: totalPages,
                    docNumber: docNumber,
                    fileMd5: fileMd5
                };
                
                folder.pages = await main_render_pdf_pages_lazy(pdf, totalPages, PDF_INITIAL_RENDER_PAGES, docNumber);
                
                state.fileList.push(folder);
                main_update_file_sidebar_content();
                
                const existingFileSidebar = document.querySelector('.file-sidebar');
                if (!existingFileSidebar) {
                    main_show_file_sidebar();
                }
                
                main_hide_loading_overlay();
                console.log(`文件已导入: ${folder.name}，共${folder.pages.length}页`);

                // PDF 加载后内存占用可能较高，自动清理
                (() => {
                    const invoke = window.__TAURI__?.core?.invoke;
                    if (!invoke) return;
                    const now = Date.now();
                    if (window.__memclean_last_auto && now - window.__memclean_last_auto < 600000) return;
                    invoke('memreduct_get_usage').then(usage => {
                        if (usage > 80) {
                            console.log(`[memclean] PDF加载后内存使用率 ${usage}%，自动清理`);
                            window.__memclean_last_auto = Date.now();
                            invoke('memreduct_clean_now', { mask: null }).catch(() => {});
                        }
                    }).catch(() => {});
                })();

                if (wasCameraOpen) await main_update_camera_state(true);
            } catch (error) {
                main_hide_loading_overlay();
                console.error('文件导入失败:', error);
                main_show_error_dialog(
                    window.i18n?.format_translate('errors.importFailed') || '导入失败',
                    window.i18n?.format_translate('errors.importFailedDesc') || '文件导入失败，请确保文件格式正确'
                );
                if (wasCameraOpen) await main_update_camera_state(true);
            }
        }
    };
    
    input.click();
}

function main_show_loading_overlay(message) {
    DocLoader.show_loading_overlay(message);
}

function main_update_loading_progress(message) {
    DocLoader.update_loading_progress(message);
}

function main_hide_loading_overlay() {
    DocLoader.hide_loading_overlay();
}

function main_show_error_dialog(title, message, retryCallback = null) {
    DocLoader.show_error_dialog(title, message, retryCallback);
}

function main_hide_file_sidebar() {
    const fileSidebar = document.querySelector('.file-sidebar');
    if (fileSidebar) {
        fileSidebar.classList.add('collapse');
        fileSidebar.addEventListener('animationend', function() {
            fileSidebar.remove();
        }, { once: true });
    }
    
    const fileText = window.i18n?.format_translate('toolbar.file') || '文件';
    const showText = ThemeManager.theme_fetch_toolbar_text();
    dom.btnSave.innerHTML = `
        ${ThemeManager.theme_fetch_icon('file', { alt: fileText })}
        ${showText ? fileText : ''}
    `;
    console.log('收起文件侧边栏');
}

// === 摄像头功能（委托给 cameraManager） ===

async function main_update_camera_state(open, options = {}) {
    // 注意：默认是“软关闭”（见 camera.js close）——切到图片时摄像头流不 stop，
    // 再切回来直接复用，省掉约 1 秒的重新初始化。
    // 需要真正停流的场合（换摄像头 / 改分辨率 / 无摄像头模式）传 { keepAlive: false }。
    if (open) {
        await cameraManager.open(options);
    } else {
        await cameraManager.close(options);
    }
    main_update_scene_rotation();
}

async function main_init_camera() { await cameraManager.toggle(); }
function main_setup_deferred_camera() { cameraManager.setupDeferred(); }
async function main_init_without_camera(message) { await cameraManager.initWithoutCamera(message); }
function main_show_no_camera_message(message) { cameraManager.showNoCameraMessage(message); }
function main_hide_no_camera_message() { cameraManager.hideNoCameraMessage(); }
async function main_update_camera() { await cameraManager.switchCamera(); }
function main_update_camera_video_style() { cameraManager.updateVideoStyle(); }
function main_apply_camera_filters() { cameraManager.applyFilters(); }
async function main_save_camera_image() { await cameraManager.saveImage(); }
function main_update_camera_frame_rate(idealFps) { cameraManager.updateFrameRate(idealFps); }

// ===== 摄像头预览自适应帧率 =====
// 批注模式下预览以 30fps 起步；绘制 flush 平均耗时持续超预算时降回 15fps，
// 负载消失并保持一段时间后恢复（滞回 + 冷却防抖动）。
let _camPreviewFpsHigh = true;
let _camFpsRecoverAt = 0;

/** 进入批注模式：重置自适应状态并以 30fps 预览 */
function main_enter_annotate_camera_fps() {
    _camPreviewFpsHigh = true;
    _camFpsRecoverAt = 0;
    main_update_camera_frame_rate(30);
}

/** 批注绘制性能采样回调（最近 20 次 overlay flush 平均耗时，节流 500ms） */
function main_handle_draw_perf_sample(avgMs) {
    if (!state.isCameraOpen || state.drawMode === 'move') return;
    const now = performance.now();
    if (_camPreviewFpsHigh) {
        if (avgMs > 10) {
            _camPreviewFpsHigh = false;
            _camFpsRecoverAt = 0;
            main_update_camera_frame_rate(15);
        }
    } else if (avgMs <= 5) {
        if (_camFpsRecoverAt === 0) {
            _camFpsRecoverAt = now;
        } else if (now - _camFpsRecoverAt >= 1000) {
            _camPreviewFpsHigh = true;
            _camFpsRecoverAt = 0;
            main_update_camera_frame_rate(30);
        }
    } else {
        // 仍高负载：重置恢复计时
        _camFpsRecoverAt = 0;
    }
}

function main_delete_sidebar_selection() {
    document.querySelectorAll('.sidebar:not(.file-sidebar) .sidebar-image-item').forEach(item => {
        item.classList.remove('active');
    });
    document.querySelectorAll('.file-sidebar .sidebar-image-item').forEach(item => {
        item.classList.remove('active');
    });
    state.currentImageIndex = -1;
    state.currentFolderPageIndex = -1;
}

function main_show_sidebar_if_hidden() {
    const sidebar = document.querySelector('.sidebar');
    if (!sidebar) { main_show_sidebar(); }
    else if (sidebar.classList.contains('file-sidebar')) { sidebar.remove(); main_show_sidebar(); }
}

// === 图像导入功能 ===
// 图片导入、拍照保存、PDF处理

/**
 * 导入图片文件（支持多选，批量导入时用 Rust 并行生成缩略图）
 */
async function main_load_image() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    
    input.onchange = async (e) => {
        const files = Array.from(e.target.files);
        if (files.length === 0) return;
        
        // 保存当前图的新版本并释放，确保切换前批注不丢失
        if (state.currentImage && state.currentImageIndex >= 0 && !state.isCameraOpen) {
            await main_session_flush_current({ release: true });
        }
        if (currentSourceId) {
            main_save_current_source_data();
        }
        
        if (state.isCameraOpen) {
            await main_update_camera_state(false);
        }
        
        const hasLargeImage = files.some(file => file.size > 2.5 * 1024 * 1024);
        
        // 如果有大图片或者多个文件，显示加载动画
        if (files.length > 1 || hasLargeImage) {
            main_show_loading_overlay(window.i18n?.format_translate('loading.readingImages') || '正在读取图片...');
        }
        
        const imageDataList = [];
        
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            
            if (files.length > 1 || file.size > 2.5 * 1024 * 1024) {
                main_update_loading_progress(window.i18n?.format_translate('loading.readingImage', { current: i + 1, total: files.length }) || `正在读取图片 ${i + 1}/${files.length}...`);
            }
            
            const blobUrl = URL.createObjectURL(file);
            
            const imageName = file.name || window.i18n?.format_translate('sidebar.imageAlt', { n: state.imageList.length + imageDataList.length + 1 }) || `图片${state.imageList.length + imageDataList.length + 1}`;
            imageDataList.push({
                data: blobUrl,
                blob: file,
                name: imageName
            });
        }
        
        const addedEntries = [];
        for (let i = 0; i < imageDataList.length; i++) {
            const imgData = imageDataList[i];
            const isLast = (i === imageDataList.length - 1);
            
            const img = new Image();
            await new Promise((resolve) => {
                img.onload = () => resolve();
                img.onerror = () => {
                    console.error(`加载图片失败: ${imgData.name}`);
                    resolve();
                };
                img.src = imgData.data;
            });
            
            const newImgData = {
                full: imgData.data,
                thumbnail: imgData.data,
                name: imgData.name,
                width: img.width,
                height: img.height,
                _restoreStrokes: [],
                _restoreView: null,
                viewState: {
                    scale: main_default_scale(),
                    canvasX: -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2,
                    canvasY: -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2
                },
                rotation: 0,
                sourceId: main_create_source_id('pic')
            };
            newImgData._restoreView = newImgData.viewState;
            addedEntries.push(newImgData);
            
            state.imageList.push(newImgData);
            state.currentImageIndex = state.imageList.length - 1;
            state.currentImage = img;
            currentSourceId = newImgData.sourceId;
            state.currentFolderIndex = -1;
            state.currentFolderPageIndex = -1;
            
            main_delete_draw_canvas();
            state.strokeHistory = [];
            state.baseImageURL = null;
            state.baseImageObj = null;
            history_delete_all();
            state.scale = main_default_scale();
            state.canvasX = -(DRAW_CONFIG.canvasW - DRAW_CONFIG.screenW) / 2;
            state.canvasY = -(DRAW_CONFIG.canvasH - DRAW_CONFIG.screenH) / 2;
            main_update_move_bound();
            main_update_canvas_transform();
            main_update_history_button_status();
            
            if (isLast) {
                main_render_image_centered(img);
                main_update_sidebar_content();
                main_update_photo_button_state();
            }
        }
        // 除最后一张（当前展示）外，其余新图立即写入数据库并释放完整 blob/Image。
        for (const e of addedEntries) {
            if (e === addedEntries[addedEntries.length - 1]) continue;
            await main_session_persist_entry(e, { strokes: [], release: true });
        }
        if (addedEntries.length > 0) {
            const cur = addedEntries[addedEntries.length - 1];
            // 当前图也属于当前会话数据库：先记录原图，等切走时再追加带批注的新版本。
            cur._restoreStrokes = state.strokeHistory;
            cur._restoreView = { scale: state.scale, canvasX: state.canvasX, canvasY: state.canvasY };
            main_update_sidebar_content();
            main_update_sidebar_selection();
        }
        
        // 如果显示了加载动画，无论文件数量多少，都需要隐藏
        if (files.length > 1 || hasLargeImage) {
            main_hide_loading_overlay();
        }
        
        console.log(`已导入 ${imageDataList.length} 张图片`);
    };
    
    input.click();
}

async function main_save_image_to_list_no_highlight(img, name, captureFilter, rotation) {
    const blob = await fetch(img.src).then(r => r.blob());
    const blobUrl = URL.createObjectURL(blob);
    
    const imgData = {
        full: blobUrl,
        thumbnail: blobUrl,
        name: name,
        width: img.width,
        height: img.height,
        sourceId: main_create_source_id('pic'),
        rotation: main_normalize_rotation(rotation),
        captureFilter: captureFilter || null,
        _restoreStrokes: []
    };
    
    state.imageList.push(imgData);
    // 新拍的照片也进入本次运行数据库：原图 + 空批注 + 合成图，随即释放完整 blob。
    await main_session_persist_entry(imgData, { strokes: [], release: true });
    main_update_sidebar_content();
}

window.main_save_image_to_list_no_highlight = main_save_image_to_list_no_highlight;
window.main_update_sidebar_content = main_update_sidebar_content;
window.main_light_off = main_light_off;
window.main_delete_all_drawings = main_delete_all_drawings;

// 默认缩放：仅在「2x 满铺模式」开启时为 0.5，否则为 1x
function main_default_scale() {
    return (window.DRAW_CONFIG && window.DRAW_CONFIG.canvasFill2x) ? 0.5 : 1;
}
window.main_default_scale = main_default_scale;

function main_render_image_centered(img) {
    main_delete_image_layer();
    main_hide_no_camera_message();

    const imgW = img.naturalWidth || img.width;
    const imgH = img.naturalHeight || img.height;
    if (!imgW || !imgH) return;

    dom.imageElement.src = img.src;
    main_apply_image_geometry(imgW, imgH);

    // 恢复拍摄时的 CSS filter（导入的图片没有，保持无滤镜）。
    // 放在这里而不是各个调用点，避免关摄像头回到图片时残留摄像头滤镜。
    const entry = main_fetch_current_image_entry();
    dom.imageElement.style.filter = (entry && entry.captureFilter) ? entry.captureFilter : '';
}

function main_delete_image_layer() {
    dom.imageElement.src = '';
    dom.imageElement.style.left = '0';
    dom.imageElement.style.top = '0';
    dom.imageElement.style.width = DRAW_CONFIG.canvasW + 'px';
    dom.imageElement.style.height = DRAW_CONFIG.canvasH + 'px';
    dom.imageElement.style.transformOrigin = 'center center';
    dom.imageElement.style.transform = '';
}

function main_delete_image_blob_urls() {
    state.imageList.forEach(imgData => {
        if (imgData.full && imgData.full.startsWith('blob:')) {
            URL.revokeObjectURL(imgData.full);
        }
        if (imgData.thumbnail && imgData.thumbnail.startsWith('blob:') && imgData.thumbnail !== imgData.full) {
            URL.revokeObjectURL(imgData.thumbnail);
        }
    });
}

function main_delete_pdf_blob_urls(docNumber) {
    const folder = state.fileList.find(f => f.docNumber === docNumber);
    if (folder) {
        folder.pages.forEach(page => {
            if (page.full && page.full.startsWith('blob:')) {
                URL.revokeObjectURL(page.full);
            }
            if (page.thumbnail && page.thumbnail.startsWith('blob:') && page.thumbnail !== page.full) {
                URL.revokeObjectURL(page.thumbnail);
            }
        });
    }
}

function main_delete_all_pdf_blob_urls() {
    DocLoader.revoke_all_document_blob_urls();
}

/** 调试用：批量添加简单笔画（只由 --debug-control 白名单命令触发）。 */
async function main_debug_seed_strokes(count = 1) {
    const n = Math.max(1, Math.min(500, Number(count) || 1));
    const W = DRAW_CONFIG.canvasW, H = DRAW_CONFIG.canvasH;
    for (let i = 0; i < n; i++) {
        const row = i % 16;
        const y = H * 0.25 + row * Math.max(8, H * 0.028);
        const x1 = W * 0.28, x2 = W * (0.58 + (i % 5) * 0.025);
        const width = 4 + (i % 4) * 2;
        const stroke = {
            type: 'draw',
            points: [
                { fromX: x1, fromY: y, toX: (x1 + x2) / 2, toY: y + ((i % 3) - 1) * 10 },
                { fromX: (x1 + x2) / 2, fromY: y + ((i % 3) - 1) * 10, toX: x2, toY: y }
            ],
            color: DRAW_CONFIG.penColors[i % DRAW_CONFIG.penColors.length],
            lineWidth: width,
            eraserSize: width,
            eraserShape: 'round',
            eraserSpeedEnabled: false,
            scale: 1,
            bounds: { minX: x1 - width, minY: y - width * 2, maxX: x2 + width, maxY: y + width * 2 },
            variableWidths: [],
            storedWidths: [width, width]
        };
        const cmd = new DrawCommand({
            stroke, strokeHistoryRef: state.strokeHistory,
            redrawFn: () => main_render_all_strokes()
        });
        await history_execute_command(cmd, false);
    }
    await main_render_all_strokes();
    main_update_history_button_status();
    return { added: n, total: state.strokeHistory.length };
}

function main_debug_build_snapshot() {
    const e = state.currentImageIndex >= 0 ? state.imageList[state.currentImageIndex] : null;
    return {
        ok: true,
        timestamp: new Date().toISOString(),
        session: sessionStore.info ? { id: sessionStore.info.id, dir: sessionStore.info.dir, ready: sessionStore.ready } : null,
        mode: state.drawMode,
        camera: {
            isOpen: !!state.isCameraOpen,
            ready: !!state.isCameraReady,
            rotation: state.cameraRotation || 0,
            resolutionMode: state.cameraResolutionMode || 'adaptive',
            requestedWidth: state.cameraWidth || null,
            requestedHeight: state.cameraHeight || null,
            adaptiveTargetWidth: state.cameraAdaptiveRequestedWidth || 0,
            adaptiveTargetHeight: state.cameraAdaptiveRequestedHeight || 0,
            actualWidth: state.cameraActualWidth || 0,
            actualHeight: state.cameraActualHeight || 0
        },
        image: {
            index: state.currentImageIndex,
            count: state.imageList.length,
            currentLoaded: !!state.currentImage,
            name: e?.name || null,
            dbId: e?.dbId || null,
            dbVersion: e?._dbVersion || null,
            dbVersionCount: e?._dbVersionCount || 0,
            fullReleased: !!e?._released && !e?.full,
            rotation: e ? main_fetch_current_image_rotation() : null,
            strokeCount: state.strokeHistory.length
        },
        view: {
            scale: state.scale, canvasX: state.canvasX, canvasY: state.canvasY,
            canvasW: DRAW_CONFIG.canvasW, canvasH: DRAW_CONFIG.canvasH,
            screenW: DRAW_CONFIG.screenW, screenH: DRAW_CONFIG.screenH,
            rotation: main_fetch_active_rotation(),
            domRotation: dom.canvasRotator?.dataset.rotation ?? null
        },
        history: { canUndo: history_validate_undo(), canRedo: history_validate_redo() },
        images: state.imageList.map((im, i) => ({
            i, name: im.name, width: im.width, height: im.height,
            rotation: Number(im.rotation) || 0, dbId: im.dbId || null,
            version: im._dbVersion || null, versions: im._dbVersionCount || 0,
            fullInMemory: !!im.full && !im._released, hasThumbnail: !!im.thumbnail,
            strokes: (im === e ? state.strokeHistory.length : (im._restoreStrokes?.length || 0))
        })),
        ui: {
            blackboardOpen: !!window.blackboardManager?.is_open,
            documentReaderOpen: !!window.documentReaderManager?.is_open,
            sidebarOpen: !!document.querySelector('.sidebar'),
            settingsPanelOpen: !!dom.settingsPanel?.classList.contains('visible')
        },
        debugLastCommand: window.__debugLastCommand || null
    };
}

/** 初始化命令行调试控制的接收端（仅在服务端 --debug-control 开启时上报）。 */
async function main_setup_debug_control() {
    if (!window.__TAURI__?.core?.invoke) return;
    let enabled = false;
    try { enabled = await window.__TAURI__.core.invoke('debug_control_status'); } catch (_) {}
    if (!enabled) return;
    window.__debugControlEnabled = true;
    let busy = false;
    const report = async () => {
        if (busy) return; busy = true;
        try { await window.__TAURI__.core.invoke('debug_runtime_report', { snapshot: main_debug_build_snapshot() }); }
        catch (_) {} finally { busy = false; }
    };
    await report();
    setInterval(report, 800);
    try {
        await window.__TAURI__.event.listen('debug-control-command', async (event) => {
            const cmd = event.payload || {};
            let result = null;
            try {
                switch (cmd.op) {
                    case 'snapshot':
                        break;
                    case 'mode':
                        await main_update_mode(String(cmd.value || cmd.mode || 'move'));
                        result = state.drawMode;
                        break;
                    case 'select':
                        await main_update_image_selection(Number(cmd.index));
                        result = state.currentImageIndex;
                        break;
                    case 'camera':
                        await main_update_camera_state(!!cmd.value);
                        result = !!state.isCameraOpen;
                        break;
                    case 'lock':
                        result = { error: '多指批注锁已永久固定并移除按钮，不能切换' };
                        break;
                    case 'zoom':
                        main_zoom_by(Number(cmd.factor) || 1.2);
                        result = state.scale;
                        break;
                    case 'rotate': {
                        const deg = Number(cmd.value) || 0;
                        if (state.isCameraOpen) main_set_camera_rotation(deg, false);
                        else main_set_current_image_rotation(deg);
                        result = state.isCameraOpen ? state.cameraRotation : main_fetch_current_image_rotation();
                        break;
                    }
                    case 'rotate-delta':
                        main_rotate_selected_image_by(Number(cmd.delta) || 0);
                        result = state.isCameraOpen ? state.cameraRotation : main_fetch_current_image_rotation();
                        break;
                    case 'flush':
                        // 调试落盘不应把仍在展示的图释放掉，否则后续切图无法再次保存。
                        result = await main_session_flush_current({ release: false });
                        if (result) await sessionStore.writeManifest(state.imageList);
                        break;
                    case 'export':
                        result = await main_handle_export_image();
                        break;
                    case 'load-session': {
                        let dir = cmd.dir;
                        if (!dir && cmd.sessionId) {
                            const ss = await sessionStore.listSessions();
                            dir = ss.find(s => s.id === cmd.sessionId)?.dir;
                        }
                        // indexes 省略=该次历史运行全部图片；导入为追加，绝不替换本次已有图片。
                        const indexes = Array.isArray(cmd.indexes) ? cmd.indexes
                            : (Array.isArray(cmd.images) ? cmd.images : null);
                        result = dir ? await main_load_session_from_disk(dir, indexes)
                            : { ok: false, imported: 0, error: '未找到历史会话' };
                        break;
                    }
                    case 'undo':
                        await main_handle_undo(); result = state.strokeHistory.length; break;
                    case 'redo':
                        await main_handle_redo(); result = state.strokeHistory.length; break;
                    case 'clear':
                        await main_delete_all_drawings(); result = state.strokeHistory.length; break;
                    case 'seed-strokes':
                        result = await main_debug_seed_strokes(Number(cmd.count) || 1); break;
                    default:
                        result = { error: 'unknown op' };
                }
            } catch (e) {
                console.error('[debug-control] 命令执行失败:', e);
                result = { error: String(e) };
            }
            window.__debugLastCommand = { op: cmd.op, at: new Date().toISOString(), result };
            await report();
        });
    } catch (e) { console.error('[debug-control] 监听失败:', e); }
}
window.main_setup_debug_control = main_setup_debug_control;

window.main_setup_all_events = main_setup_all_events;
window.main_setup_pdf_file_open = main_setup_pdf_file_open;
window.main_init_camera = main_init_camera;
window.main_update_camera_state = main_update_camera_state;
window.main_init_without_camera = main_init_without_camera;
window.main_setup_deferred_camera = main_setup_deferred_camera;
window.main_show_error_dialog = main_show_error_dialog;
window.main_handle_resize = main_handle_resize;
window.main_submit_stroke = main_submit_stroke;
window.main_update_mode = main_update_mode;
window.main_update_canvas_bg_color = main_update_canvas_bg_color;
window.main_calc_rgb_to_hex = main_calc_rgb_to_hex;
window.main_update_color_buttons = main_update_color_buttons;
window.main_delete_image_blob_urls = main_delete_image_blob_urls;
window.main_delete_all_pdf_blob_urls = main_delete_all_pdf_blob_urls;
window.main_setup_minimize_listeners = main_setup_minimize_listeners;
window.main_update_move_bound = main_update_move_bound;
window.main_update_pen_style = main_update_pen_style;
window.main_update_eraser_hint_size = main_update_eraser_hint_size;
window.main_update_canvas_transform = main_update_canvas_transform;
window.main_init_pdfjs = main_init_pdfjs;
window.main_wait_pdfjs = main_wait_pdfjs;
window.main_show_pen_control_panel = main_show_pen_control_panel;
window.main_hide_pen_control_panel = main_hide_pen_control_panel;
window.main_hide_settings_panel = main_hide_settings_panel;
window.main_render_image_centered = main_render_image_centered;
window.main_render_all_strokes = main_render_all_strokes;
window.main_fetch_visible_rect = main_fetch_visible_rect;
window.main_load_pdf_from_path = main_load_pdf_from_path;
window.main_update_camera_video_style = main_update_camera_video_style;
window.main_update_settings_controls_state = main_update_settings_controls_state;
window.main_fetch_current_image_entry = main_fetch_current_image_entry;
window.main_fetch_current_image_rotation = main_fetch_current_image_rotation;
window.main_set_current_image_rotation = main_set_current_image_rotation;
window.main_rotate_selected_image_by = main_rotate_selected_image_by;
window.main_update_image_rotation_transform = main_update_image_rotation_transform;
window.main_sync_rotation_ui = main_sync_rotation_ui;
window.main_delete_image = main_delete_image;
window.main_discard_draw_session = main_discard_draw_session;
window.main_finish_draw_session = main_finish_draw_session;
window.main_load_session_from_disk = main_load_session_from_disk;
window.main_show_load_database_dialog = main_show_load_database_dialog;
window.StrokeQuadTree = StrokeQuadTree;

/** 同步所有 overlay DPR（主界面 + 阅读器 + 黑板） */
window.sync_all_overlay_dpr = function () {
    const dpr = window.DRAW_CONFIG?.overlayDpr;
    if (dpr == null || dpr <= 0) return;
    // 主界面
    if (window.batchDrawManager) {
        window.batchDrawManager.resize_overlay(
            DRAW_CONFIG.screenW || 800,
            DRAW_CONFIG.screenH || 600
        );
    }
    // 阅读器
    const reader = window.documentReaderManager;
    if (reader?.batch_draw?._overlayCanvas) {
        const overlay = reader.batch_draw._overlayCanvas;
        reader.batch_draw._overlayDpr = dpr;
        overlay.width = Math.ceil(window.innerWidth * dpr);
        overlay.height = Math.ceil(window.innerHeight * dpr);
        overlay.style.width = window.innerWidth + 'px';
        overlay.style.height = window.innerHeight + 'px';
    }
    // 黑板
    const bb = window.blackboardManager;
    if (bb?.overlay_canvas && bb.drawing_engine?.batch_draw) {
        bb.drawing_engine.batch_draw._overlayDpr = dpr;
        bb.overlay_canvas.width = Math.ceil(bb.screen_w * dpr);
        bb.overlay_canvas.height = Math.ceil(bb.screen_h * dpr);
        bb.overlay_canvas.style.width = bb.screen_w + 'px';
        bb.overlay_canvas.style.height = bb.screen_h + 'px';
    }
};
