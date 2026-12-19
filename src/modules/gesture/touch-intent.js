/**
 * 触屏输入意图（主画布与小黑板共用）。
 *
 * 旋转缩放锁默认开启，只在当前运行会话中生效：
 * - move：始终允许二指旋转/缩放，与锁无关；
 * - comment / eraser：锁定时每个触点各画各的；解锁后第二指落下立即让位给二指手势；
 * - region：锁定时只跟随最早落下的触点；解锁后第二指落下取消圈选并让位给二指手势。
 *
 * 这里只做纯决策，不读写 DOM，便于单元测试覆盖全部模式组合。
 */

export const TOUCH_MODES = Object.freeze(['move', 'comment', 'eraser', 'region']);

/** 当前是否允许二指旋转/缩放启动。 */
export function touch_pinch_allowed(mode, locked) {
    return mode === 'move' || !locked;
}

/**
 * 指针按下时应执行的输入策略。
 * @param {'move'|'comment'|'eraser'|'region'} mode
 * @param {boolean} locked
 * @param {number} activeCount 包含当前触点的活跃触点数
 * @returns {'gesture'|'draw'|'region'|'ignore'|'none'}
 */
export function touch_pointer_down_action(mode, locked, activeCount) {
    if (mode === 'move' || mode === 'none') return 'none';
    // 多指时：只要允许捏合（解锁，或移动模式），就绝不进入批注/擦除。
    if (activeCount >= 2 && touch_pinch_allowed(mode, locked)) return 'gesture';
    if (mode === 'comment' || mode === 'eraser') return 'draw';
    if (mode === 'region') return activeCount === 1 ? 'region' : 'ignore';
    return 'none';
}

/** 某触点是否应更新圈选路径（只有最早落下的触点）。 */
export function touch_is_region_owner(ownerPointerId, pointerId) {
    return ownerPointerId !== null && ownerPointerId === pointerId;
}
