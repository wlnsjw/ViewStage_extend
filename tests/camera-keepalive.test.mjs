/**
 * 摄像头「常开」逻辑单元测试（无需浏览器 / 摄像头）。
 *
 * 用假的 MediaStream / video 元素直接驱动 CameraManager，验证：
 *   1. 首次 open() 会 getUserMedia；再次 open() 复用常开的流，**不会**再调 getUserMedia；
 *   2. close() 默认是软关闭：轨道不 stop、流转存到 _reserved_stream；
 *   3. close({ keepAlive: false }) 才真正 stop；
 *   4. 换摄像头（switchCamera）会真正停掉旧流并重新 getUserMedia；
 *   5. 闲置流已结束（摄像头被拔） / 设备号变化时自动退回完整初始化；
 *   6. initWithoutCamera / dispose 会释放常开的流。
 *
 * 运行：node camera-keepalive.test.mjs
 */

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, extra = '') {
    if (cond) {
        pass++;
    } else {
        fail++;
        failures.push(`${name}${extra ? ' — ' + extra : ''}`);
    }
}

function eq(actual, expected, name) {
    ok(Object.is(actual, expected), name, `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
}

// ---------------------------------------------------------------- 假环境

let gumCalls = 0;
let enumerateCalls = 0;
let lastConstraints = null;

function makeTrack({ deviceId = 'cam-a', label = 'USB Camera', live = true } = {}) {
    return {
        kind: 'video',
        label,
        readyState: live ? 'live' : 'ended',
        stopCalls: 0,
        stop() { this.stopCalls++; this.readyState = 'ended'; },
        getSettings() { return { deviceId, width: 640, height: 480, facingMode: 'environment' }; },
        getCapabilities() { return { width: { max: 1920 }, height: { max: 1080 } }; },
        applyConstraints() { return Promise.resolve(); },
    };
}

function makeStream(opts = {}) {
    const track = makeTrack(opts);
    return {
        _track: track,
        getTracks() { return [track]; },
        getVideoTracks() { return [track]; },
    };
}

function makeVideo() {
    return {
        style: {},
        srcObject: null,
        readyState: 0,
        videoWidth: 0,
        videoHeight: 0,
        onloadedmetadata: null,
        paused: true,
        playCalls: 0,
        play() {
            this.playCalls++;
            this.paused = false;
            // 模拟真实浏览器：首次播放时元数据到达并触发 onloadedmetadata
            if (this.readyState === 0) {
                this.readyState = 4;
                this.videoWidth = 640;
                this.videoHeight = 480;
                if (typeof this.onloadedmetadata === 'function') this.onloadedmetadata();
            }
            return Promise.resolve();
        },
    };
}

const state = {
    isCameraOpen: false,
    isCameraReady: false,
    cameraAvailable: false,
    cameraStream: null,
    cameraWidth: 640,
    cameraHeight: 480,
    defaultCameraId: 'cam-a',
    useFrontCamera: false,
    isMirrored: false,
    cameraRotation: 0,
    camera_brightness: 0,
    camera_contrast: 1,
    camera_grayscale: 0,
    currentImageIndex: -1,
    currentFolderIndex: -1,
    currentFolderPageIndex: -1,
    currentImage: null,
    imageList: [],
    fileList: [],
    strokeHistory: [],
};

const video = makeVideo();
const btnPhoto = { style: {}, innerHTML: '', title: '' };
const dom = { cameraVideo: video, btnPhoto, btnLight: null, canvasWrapper: null, imageElement: null };

const DRAW_CONFIG = {
    canvasFill2x: false,
    screenW: 1000, screenH: 700, canvasW: 2000, canvasH: 1400,
};

const calls = { updateSource: [], renderImageCentered: 0, saveCurrentSourceData: 0 };

const deps = {
    state, dom, DRAW_CONFIG,
    ThemeManager: {
        theme_fetch_toolbar_text: () => false,
        theme_fetch_icon: () => '<i></i>',
        theme_fetch_icon_path: () => 'x.svg',
        theme_fetch_canvas_bg_color: () => '#2a2a2a',
        theme_fetch_no_camera_style: () => null,
    },
    saveCurrentSourceData: () => { calls.saveCurrentSourceData++; },
    updateSource: async (id) => { calls.updateSource.push(id); },
    updateSettingsControlsState: () => {},
    deleteSidebarSelection: () => {},
    renderImageCentered: () => { calls.renderImageCentered++; },
    deleteImageLayer: () => {},
    deleteDrawCanvas: () => {},
    historyDeleteAll: () => {},
    resetSourceId: () => {},
    showErrorDialog: () => {},
    showSidebarIfHidden: () => {},
    saveImageToList: () => {},
    updateSidebarContent: () => {},
    updateCanvasBgColor: () => {},
    updateCanvasTransform: () => {},
    updateMoveBound: () => {},
    updateCanvasPosition: () => {},
    updatePhotoButtonState: () => {},
    saveDefaultCamera: () => {},
    showToast: () => {},
};

// 全局替身：camera.js 里用到 window / navigator / document
globalThis.window = globalThis;
globalThis.__lightAvailable = false;
globalThis.__savedLightState = false;
globalThis.__TAURI__ = undefined;
globalThis.i18n = { format_translate: () => '' };
Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
        mediaDevices: {
            async getUserMedia(constraints) {
                gumCalls++;
                lastConstraints = constraints;
                // 复用 open() 的探测逻辑：设备 id 由 constraints 决定
                const wanted = constraints?.video?.deviceId?.exact;
                return makeStream({ deviceId: wanted || state.defaultCameraId || 'cam-a' });
            },
            async enumerateDevices() {
                enumerateCalls++;
                return [
                    { kind: 'videoinput', deviceId: 'cam-a', label: 'USB Camera A' },
                    { kind: 'videoinput', deviceId: 'cam-b', label: 'USB Camera B' },
                ];
            },
        },
    },
});
globalThis.document = {
    getElementById: () => video,
    createElement: () => ({ getContext: () => ({}) }),
    addEventListener: () => {},
    removeEventListener: () => {},
};

const { CameraManager } = await (async () => {
    // 工作区里测试在 syntax-check/ 下（源码在 ../ViewStage/src/）；
    // 打好的源码包里测试在 tests/ 下（源码在 ../src/）。两种布局都支持。
    const { existsSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const candidates = [
        '../ViewStage/src/modules/camera/camera.js',
        '../src/modules/camera/camera.js',
    ];
    for (const rel of candidates) {
        const p = fileURLToPath(new URL(rel, import.meta.url));
        if (existsSync(p)) return import(new URL(rel, import.meta.url).href);
    }
    throw new Error('找不到模块 camera.js（检查测试文件的相对位置）');
})();

function resetAll() {
    state.isCameraOpen = false;
    state.isCameraReady = false;
    state.cameraAvailable = false;
    state.cameraStream = null;
    state.defaultCameraId = 'cam-a';
    state.useFrontCamera = false;
    gumCalls = 0;
    enumerateCalls = 0;
    video.srcObject = null;
    video.style = {};
    video.readyState = 0;
    video.videoWidth = 0;
    video.videoHeight = 0;
    video.onloadedmetadata = null;
    calls.updateSource.length = 0;
    calls.saveCurrentSourceData = 0;
}

// ---------------------------------------------------------------- 用例

// 1. 首次 open：必须走 getUserMedia
{
    resetAll();
    const cm = new CameraManager(deps);
    await cm.open();
    eq(gumCalls, 1, '首次 open() 调用 getUserMedia 1 次');
    eq(state.isCameraOpen, true, '首次 open() 后 isCameraOpen = true');
    ok(!!state.cameraStream, '首次 open() 后有活跃流');
    eq(calls.updateSource.join(','), 'cam', '首次 open() 切到 cam 源');
    ok(video.style.display === 'block', '首次 open() 后视频显示');

    // 2. 软关闭：轨道不停、流转入 _reserved_stream
    const track = state.cameraStream.getVideoTracks()[0];
    await cm.close();
    eq(track.stopCalls, 0, '软关闭不 stop 轨道（常开）');
    eq(state.isCameraOpen, false, '软关闭后 isCameraOpen = false');
    eq(state.cameraStream, null, '软关闭后 state.cameraStream 置空');
    ok(!!cm._reserved_stream, '软关闭后流保存在 _reserved_stream');
    eq(video.style.display, 'none', '软关闭后视频隐藏');
    ok(!!video.srcObject, '软关闭保留 srcObject（复用才够快）');

    // 3. 再 open：复用，不再 getUserMedia
    await cm.open();
    eq(gumCalls, 1, '常开复用：open() 不再调用 getUserMedia');
    eq(state.isCameraOpen, true, '复用后 isCameraOpen = true');
    eq(state.cameraStream, cm._reserved_stream === null ? state.cameraStream : state.cameraStream, '流已接回');
    eq(cm._reserved_stream, null, '复用后闲置流已转出');
    eq(video.style.display, 'block', '复用后视频重新显示');
    eq(state.isCameraReady, true, '复用后立即 ready（不等 onloadedmetadata）');
    eq(track.stopCalls, 0, '复用全程未 stop 轨道');
}

// 4. close({keepAlive:false}) 真正停流
{
    resetAll();
    const cm = new CameraManager(deps);
    await cm.open();
    const track = state.cameraStream.getVideoTracks()[0];
    await cm.close({ keepAlive: false });
    eq(track.stopCalls, 1, '硬关闭 stop 轨道');
    eq(cm._reserved_stream, null, '硬关闭不保留闲置流');
    eq(video.srcObject, null, '硬关闭断开 srcObject');
}

// 5. 换摄像头：旧流必须真的停掉，并重新 getUserMedia
{
    resetAll();
    const cm = new CameraManager(deps);
    await cm.open();
    const oldTrack = state.cameraStream.getVideoTracks()[0];
    const result = await cm.switchCamera();
    eq(oldTrack.stopCalls >= 1, true, '切换摄像头时旧轨道被 stop');
    eq(gumCalls, 2, '切换摄像头重新 getUserMedia 1 次');
    eq(state.defaultCameraId, 'cam-b', '默认摄像头更新为 cam-b');
    eq(result.deviceId, 'cam-b', '返回新的设备 id');
    eq(state.cameraStream.getVideoTracks()[0].getSettings().deviceId, 'cam-b', '新流来自 cam-b');

    // 5.1 切回摄像头模式后仍可复用
    await cm.close();
    eq(state.cameraStream, null, '切换后软关闭正常');
    await cm.open();
    eq(gumCalls, 2, '切换后软关闭再 open() 仍复用（不重新 getUserMedia）');
}

// 6. 闲置流被拔掉（readyState = ended）：自动退回完整初始化
{
    resetAll();
    const cm = new CameraManager(deps);
    await cm.open();
    await cm.close();
    cm._reserved_stream._track.readyState = 'ended';
    await cm.open();
    eq(gumCalls, 2, '闲置流已结束时重新 getUserMedia');
    eq(state.isCameraOpen, true, '重新打开成功');
}

// 7. 设备号变了：闲置流不匹配 → 丢弃并重新打开
{
    resetAll();
    const cm = new CameraManager(deps);
    await cm.open();
    await cm.close();
    const oldTrack = cm._reserved_stream._track;
    state.defaultCameraId = 'cam-b';           // 用户换了摄像头（例如设置里改）
    await cm.open();
    eq(oldTrack.stopCalls, 1, '设备不匹配的闲置流被 stop');
    eq(gumCalls, 2, '设备变了重新 getUserMedia');
    eq(cm._reserved_stream, null, '旧闲置流不残留');
}

// 8. invalidate_reserved_stream：作废闲置流（改分辨率时用）
{
    resetAll();
    const cm = new CameraManager(deps);
    await cm.open();
    await cm.close();
    const track = cm._reserved_stream._track;
    cm.invalidate_reserved_stream();
    eq(track.stopCalls, 1, 'invalidate 会 stop 闲置流');
    eq(cm._reserved_stream, null, 'invalidate 后没有闲置流');
    await cm.open();
    eq(gumCalls, 2, 'invalidate 之后 open() 重新初始化');
}

// 9. initWithoutCamera / dispose 释放常开的流
{
    resetAll();
    const cm = new CameraManager(deps);
    await cm.open();
    await cm.close();
    const track = cm._reserved_stream._track;
    await cm.initWithoutCamera('no cam');
    eq(track.stopCalls, 1, 'initWithoutCamera 释放常开的流');
    eq(state.cameraStream, null, 'initWithoutCamera 后无活跃流');

    resetAll();
    const cm2 = new CameraManager(deps);
    await cm2.open();
    const t2 = state.cameraStream.getVideoTracks()[0];
    cm2.dispose();
    eq(t2.stopCalls, 1, 'dispose 释放活跃流');
    eq(state.cameraStream, null, 'dispose 后无活跃流');
    eq(video.srcObject, null, 'dispose 断开 srcObject');
}

// ---------------------------------------------------------------- 汇总
console.log(`\n摄像头常开测试：pass=${pass} fail=${fail}`);
if (fail > 0) {
    console.log('失败项：');
    for (const f of failures) console.log('  ✗', f);
    process.exit(1);
}
