/**
 * 触屏输入意图（主画布与小黑板共用）—— v0.23.3 起永久固定为原「锁定」策略。
 *
 * 没有开关，也不读取任何状态/配置：
 * - move：允许二指旋转/缩放（小黑板为缩放/平移）；
 * - comment / eraser：每个触点各自一笔，多指各画各的，永不被二指手势抢占；
 * - region：只跟随最早落下的触点，其他触点忽略。
 *
 * 这里只做纯决策，不读写 DOM，便于单元测试覆盖全部模式组合。
 */

export const TOUCH_MODES = Object.freeze(['move', 'comment', 'eraser', 'region']);

/** 当前是否允许二指手势启动。只有移动模式允许，永远不存在“解锁”状态。 */
export function touch_pinch_allowed(mode) {
    return mode === 'move';
}

/**
 * 指针按下时应执行的输入策略。
 * @param {'move'|'comment'|'eraser'|'region'} mode
 * @param {number} activeCount 包含当前触点的活跃触点数
 * @returns {'draw'|'region'|'ignore'|'none'}
 */
export function touch_pointer_down_action(mode, activeCount) {
    if (mode === 'move' || mode === 'none') return 'none';
    if (mode === 'comment' || mode === 'eraser') return 'draw';
    if (mode === 'region') return activeCount === 1 ? 'region' : 'ignore';
    return 'none';
}

/** 某触点是否应更新圈选路径（只有最早落下的触点）。 */
export function touch_is_region_owner(ownerPointerId, pointerId) {
    return ownerPointerId !== null && ownerPointerId === pointerId;
}
