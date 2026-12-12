/**
 * 遥测模块入口
 */

import { reportOnline } from './telemetry-api.js';

/**
 * 初始化遥测模块，延迟 3 秒触发在线上报
 */
export async function telemetryInit() {
    // [classroom-camera-edition] 离线优先：只有用户显式开启后才上报
    try {
        const result = await window.getSettings();
        const telemetryEnabled = result?.settings?.telemetryEnabled === true;
        if (!telemetryEnabled) {
            console.log('[telemetry] disabled (offline edition default)');
            return;
        }
    } catch (e) {
        console.warn('[telemetry] failed to fetch settings, skip reporting:', e);
        return;
    }

    setTimeout(() => {
        reportOnline();
    }, 3000);
}

export { reportOnline };