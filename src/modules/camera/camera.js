import { normalizeCameraResolutionMode, chooseAdaptiveCameraResolution } from './camera-resolution.js';

export class CameraManager {
    constructor(deps) {
        this.d = deps;
        this._lastVideoStyleCache = {
            drawW: 0, drawH: 0, offsetX: 0, offsetY: 0,
            rotation: -1, isMirrored: null
        };
        this._deferred_camera_setup = false;
        // 常开策略：软关闭后把 MediaStream 存在这里，切回摄像头时直接复用
        this._reserved_stream = null;
    }

    // === 摄像头开启/关闭（“常开”策略） ===
    //
    // 教室展台的典型操作是「看一眼照片 → 马上切回摄像头」。
    // 原版每次切换都会 stop() 整条 MediaStream，再切回来要重新 getUserMedia，
    // 中间有约 1 秒的黑屏/等待。
    // 现在改成：切到图片时只把画面藏起来，流继续跑（软关闭）；
    // 切回摄像头时直接把这条流接回来（_take_reserved_stream），不再重新初始化。

    async open() {
        const { state } = this.d;
        if (state.isCameraOpen) return;

        this.d.saveCurrentSourceData();

        // 快速路径：之前只是软关闭，流还活着 —— 直接接回来，0 等待
        const reserved = this._take_reserved_stream();
        if (reserved) {
            await this._attach_stream(reserved);
            console.log('摄像头已重新接回（常开复用，无需重新初始化）');
            return;
        }

        // 确定目标设备 ID
        let targetDeviceId = state.defaultCameraId;
        if (!targetDeviceId) {
            try {
                let devices = await navigator.mediaDevices.enumerateDevices();
                let videoDevices = devices.filter(d => d.kind === 'videoinput');
                if (videoDevices.length > 0 && !videoDevices[0].label) {
                    const temp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
                    temp.getTracks().forEach(t => t.stop());
                    devices = await navigator.mediaDevices.enumerateDevices();
                    videoDevices = devices.filter(d => d.kind === 'videoinput');
                }
                for (const d of videoDevices) {
                    if (d.label.toLowerCase().includes('seewo')) {
                        targetDeviceId = d.deviceId;
                        break;
                    }
                }
            } catch (_) {}
        }

        let stream;
        const resolutionMode = normalizeCameraResolutionMode(state.cameraResolutionMode);
        if (resolutionMode === 'adaptive') {
            // 自适应：先用设备/默认约束取流，再按该摄像头的真实能力与显示区域
            // applyConstraints 到合适的常用档位；不把旧的固定数字写进约束。
            const baseVideo = targetDeviceId
                ? { deviceId: { exact: targetDeviceId } }
                : { facingMode: state.useFrontCamera ? 'user' : 'environment' };
            try {
                stream = await navigator.mediaDevices.getUserMedia({ video: baseVideo, audio: false });
            } catch (constraintError) {
                if (constraintError.name === 'OverconstrainedError') {
                    console.warn('指定摄像头不可用，使用默认摄像头');
                    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
                } else {
                    throw constraintError;
                }
            }
            const track = stream.getVideoTracks()[0];
            let picked = null;
            try {
                const caps = track?.getCapabilities?.() || {};
                const initial = track?.getSettings?.() || {};
                picked = chooseAdaptiveCameraResolution({
                    maxWidth: caps.width?.max || initial.width,
                    maxHeight: caps.height?.max || initial.height,
                    viewportWidth: window.innerWidth || document.documentElement?.clientWidth,
                    viewportHeight: window.innerHeight || document.documentElement?.clientHeight,
                    devicePixelRatio: window.devicePixelRatio || 1
                });
            } catch (e) {
                console.warn('读取摄像头能力失败，沿用设备自适应默认分辨率:', e);
            }
            state.cameraAdaptiveRequestedWidth = picked?.w || 0;
            state.cameraAdaptiveRequestedHeight = picked?.h || 0;
            if (picked && track?.applyConstraints) {
                try {
                    await track.applyConstraints({ width: { ideal: picked.w }, height: { ideal: picked.h } });
                } catch (e) {
                    // 常见档位不被该设备接受时，保持浏览器/摄像头已经协商出的自适应流。
                    console.warn('自适应分辨率约束未生效，沿用设备默认:', e);
                }
            }
        } else {
            // 固定档位：保留 v0.23.2 的行为。没有存量宽度时探测最高能力。
            let maxW = state.cameraWidth;
            let maxH = state.cameraHeight;
            if (!maxW && targetDeviceId) {
                try {
                    const probe = await navigator.mediaDevices.getUserMedia({
                        video: { deviceId: { exact: targetDeviceId } },
                        audio: false
                    });
                    const track = probe.getVideoTracks()[0];
                    const caps = track.getCapabilities();
                    probe.getTracks().forEach(t => t.stop());
                    if (caps.width?.max) maxW = caps.width.max;
                    if (caps.height?.max) maxH = caps.height.max;
                } catch (_) {}
            }
            let constraints;
            if (targetDeviceId) {
                const vc = { deviceId: { exact: targetDeviceId } };
                if (maxW) vc.width = { ideal: maxW };
                if (maxH) vc.height = { ideal: maxH };
                constraints = { video: vc, audio: false };
            } else if (maxW && maxH) {
                constraints = {
                    video: {
                        width: { ideal: maxW },
                        height: { ideal: maxH },
                        facingMode: state.useFrontCamera ? 'user' : 'environment'
                    },
                    audio: false
                };
            } else {
                constraints = {
                    video: { facingMode: state.useFrontCamera ? 'user' : 'environment' },
                    audio: false
                };
            }
            try {
                stream = await navigator.mediaDevices.getUserMedia(constraints);
            } catch (constraintError) {
                if (constraintError.name === 'OverconstrainedError') {
                    console.warn('指定摄像头不可用，使用默认摄像头');
                    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
                } else {
                    throw constraintError;
                }
            }
            state.cameraAdaptiveRequestedWidth = 0;
            state.cameraAdaptiveRequestedHeight = 0;
        }

        if (targetDeviceId && !state.defaultCameraId) {
            state.defaultCameraId = targetDeviceId;
        }

        await this._attach_stream(stream);
    }

    /**
     * 把一条已经拿到的 MediaStream 接到状态和 video 元素上。
     *
     * 首次打开和「常开复用」共用这一段，保证两条路径行为完全一致
     * （源切换、镜像判断、拍照按钮、展台灯、侧边栏选中状态都在这里统一处理）。
     */
    async _attach_stream(stream) {
        const { state } = this.d;
        state.cameraStream = stream;
        state.isCameraOpen = true;
        state.cameraAvailable = true;
        this.d.updateSettingsControlsState();
        await this.d.updateSource('cam');

        state.currentImageIndex = -1;
        state.currentFolderIndex = -1;
        state.currentFolderPageIndex = -1;

        this.hideNoCameraMessage();

        const videoTrack = stream.getVideoTracks()[0];
        const settings = (videoTrack && videoTrack.getSettings) ? videoTrack.getSettings() : {};
        state.cameraActualWidth = Number(settings.width) || 0;
        state.cameraActualHeight = Number(settings.height) || 0;
        const label = (videoTrack?.label || '').toLowerCase();
        state.isMirrored = label.includes('front') || label.includes('user') || label.includes('前置') || settings.facingMode === 'user';

        this._createVideo();
        this.d.updatePhotoButtonState();
        this.d.deleteSidebarSelection();
        if (window.__lightAvailable && this.d.dom.btnLight) {
            this.d.dom.btnLight.style.display = '';
            if (window.__savedLightState) {
                try {
                    // 等待 HID 写入成功后再更新 UI；失败则回滚状态，
                    // 避免下次开摄像头误恢复一盏实际没开的灯
                    await window.__TAURI__.core.invoke('camera_light_on');
                    window.__lightOn = true;
                    this.d.dom.btnLight.classList.add('active');
                    const img = this.d.dom.btnLight.querySelector('img');
                    if (img) img.src = this.d.ThemeManager.theme_fetch_icon_path('light');
                } catch (e) {
                    console.error('展台灯自动开启失败:', e);
                    window.__lightOn = false;
                    window.__savedLightState = false;
                    this.d.dom.btnLight.classList.remove('active');
                    const img = this.d.dom.btnLight.querySelector('img');
                    if (img) img.src = this.d.ThemeManager.theme_fetch_icon_path('light-off');
                }
            }
        }

        console.log('摄像头已打开:', (videoTrack?.label || '未知设备'), '分辨率:', settings.width, 'x', settings.height);
        try { window.main_update_scene_rotation?.(); } catch (_) {}
    }

    /**
     * 关闭摄像头。
     *
     * 默认是**软关闭**：只把画面藏起来、状态复位，MediaStream 不 stop，
     * 转存到 `_reserved_stream` 常开等待复用（所以再切回摄像头是 0 延迟）。
     * 传 `{ keepAlive: false }` 才是真正的停止（换摄像头 / 改分辨率 / 无摄像头模式）。
     */
    async close(options = {}) {
        const { state, dom } = this.d;
        const keepAlive = options.keepAlive !== false;

        if (state.cameraStream) {
            const live = state.cameraStream.getVideoTracks().some(t => t.readyState === 'live');
            if (keepAlive && live) {
                // 正常不会有两条闲置流，保险起见先把上一条放掉
                this._dispose_reserved_stream();
                this._reserved_stream = state.cameraStream;
            } else {
                state.cameraStream.getTracks().forEach(track => track.stop());
            }
            state.cameraStream = null;
        }
        if (!keepAlive) this._dispose_reserved_stream();

        state.isCameraOpen = false;
        state.isCameraReady = false;
        this.d.updateSettingsControlsState();
        if (dom.cameraVideo) {
            dom.cameraVideo.style.display = 'none';
            // 常开复用时保留 srcObject（接回来才够快）；真关掉时才断开
            if (!keepAlive) dom.cameraVideo.srcObject = null;
        }
        this.d.updatePhotoButtonState();
        this.d.saveCurrentSourceData();

        if (state.currentImage && state.currentImageIndex >= 0) {
            const imgData = state.imageList[state.currentImageIndex];
            if (imgData?.sourceId) await this.d.updateSource(imgData.sourceId);
            this.d.renderImageCentered(state.currentImage);
        } else if (state.currentImage && state.currentFolderIndex >= 0 && state.currentFolderPageIndex >= 0) {
            const folder = state.fileList[state.currentFolderIndex];
            const page = folder.pages[state.currentFolderPageIndex];
            if (page?.sourceId) await this.d.updateSource(page.sourceId);
            this.d.renderImageCentered(state.currentImage);
        } else {
            this.d.deleteImageLayer();
            this.d.deleteDrawCanvas();
            state.strokeHistory = [];
            this.d.historyDeleteAll();
            this.d.resetSourceId();
        }
        if (dom.btnLight) dom.btnLight.style.display = 'none';
        console.log(keepAlive ? '摄像头已暂时隐藏（常开，流未停止）' : '摄像头已关闭');
    }

    /** 取出常开的闲置流；流已结束 / 用户换了摄像头就丢掉，走完整重新打开流程 */
    _take_reserved_stream() {
        const stream = this._reserved_stream;
        this._reserved_stream = null;
        if (!stream) return null;

        const track = stream.getVideoTracks()[0];
        if (!track || track.readyState !== 'live') {
            stream.getTracks().forEach(t => t.stop());
            return null;
        }
        let liveDeviceId = '';
        try { liveDeviceId = (track.getSettings?.().deviceId) || ''; } catch (_) { liveDeviceId = ''; }
        const targetDeviceId = this.d.state.defaultCameraId || '';
        if (targetDeviceId && liveDeviceId && targetDeviceId !== liveDeviceId) {
            // 用户换过摄像头：老流必须真的放掉
            stream.getTracks().forEach(t => t.stop());
            return null;
        }
        return stream;
    }

    /** 彻底释放常开的闲置流（换摄像头 / 改分辨率 / 无摄像头模式 / 退出） */
    _dispose_reserved_stream() {
        const stream = this._reserved_stream;
        this._reserved_stream = null;
        if (stream) stream.getTracks().forEach(t => t.stop());
    }

    /** 让闲置流失效（下次 open() 走完整初始化），不打扰当前画面 */
    invalidate_reserved_stream() {
        this._dispose_reserved_stream();
        if (this.d.dom.cameraVideo && !this.d.state.isCameraOpen) {
            this.d.dom.cameraVideo.srcObject = null;
        }
    }

    /** 退出前彻底释放摄像头（含常开的闲置流） */
    dispose() {
        this._dispose_reserved_stream();
        const stream = this.d.state.cameraStream;
        if (stream) {
            stream.getTracks().forEach(t => t.stop());
            this.d.state.cameraStream = null;
        }
        if (this.d.dom.cameraVideo) this.d.dom.cameraVideo.srcObject = null;
    }

    async toggle() {
        const { state } = this.d;
        if (state.isCameraOpen) {
            await this.close();
        } else {
            await this.open();
        }
    }

    /** 枚举所有视频输入设备（必要时先申请权限以拿到可读标签） */
    async _fetch_video_devices() {
        try {
            let devices = await navigator.mediaDevices.enumerateDevices();
            let videoDevices = devices.filter(d => d.kind === 'videoinput');
            if (videoDevices.length > 0 && videoDevices.every(d => !d.label)) {
                try {
                    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
                    stream.getTracks().forEach(t => t.stop());
                    devices = await navigator.mediaDevices.enumerateDevices();
                    videoDevices = devices.filter(d => d.kind === 'videoinput');
                } catch (_) { /* 权限被拒时沿用无标签列表 */ }
            }
            return videoDevices;
        } catch (err) {
            console.warn('枚举摄像头失败:', err);
            return [];
        }
    }

    /**
     * 在多摄像头之间轮换（并把选择持久化，重启后沿用）
     * @returns {Promise<{deviceId: string, label: string, index: number, total: number}|null>}
     *          只有一个摄像头时返回 null
     */
    async switchCamera() {
        const { state } = this.d;
        const devices = await this._fetch_video_devices();

        if (devices.length < 2) {
            state.useFrontCamera = !state.useFrontCamera;
            return null;
        }

        const currentId = state.defaultCameraId || '';
        let idx = devices.findIndex(d => d.deviceId === currentId);
        if (idx < 0) {
            // 摄像头可能是“常开但已隐藏”（软关闭），这时活跃流在 _reserved_stream 里
            const liveStream = state.cameraStream || this._reserved_stream;
            try {
                const liveId = liveStream?.getVideoTracks?.()[0]?.getSettings?.().deviceId;
                if (liveId) idx = devices.findIndex(d => d.deviceId === liveId);
            } catch (_) { /* ignore */ }
        }

        const next = devices[(idx + 1) % devices.length];
        state.defaultCameraId = next.deviceId;
        state.useFrontCamera = false;
        this.d.saveDefaultCamera?.(next.deviceId);

        // 换摄像头必须真正停流，不能走“常开复用”
        await this.close({ keepAlive: false });
        await this.open();

        const index = devices.indexOf(next) + 1;
        const label = next.label || `摄像头 ${index}`;
        console.log(`已切换到摄像头 ${index}/${devices.length}: ${label}`);
        return { deviceId: next.deviceId, label, index, total: devices.length };
    }

    // === 延迟初始化 ===

    setupDeferred() {
        if (this._deferred_camera_setup) return;
        this._deferred_camera_setup = true;

        const retry = async () => {
            document.removeEventListener('click', retry);
            document.removeEventListener('touchstart', retry);
            this._deferred_camera_setup = false;
            try {
                if (!this.d.state.isCameraOpen) await this.open();
            } catch (error) {
                const err_name = error?.name || '';
                if (err_name === 'NotAllowedError' || err_name === 'PermissionDeniedError') {
                    this.showNoCameraMessage(window.i18n?.format_translate('camera.noPermission') || '无摄像头权限');
                } else if (err_name === 'NotFoundError' || err_name === 'DevicesNotFoundError') {
                    this.showNoCameraMessage(window.i18n?.format_translate('camera.notDetected') || '未检测到摄像头');
                } else {
                    console.warn('[deferred-camera] 摄像头初始化失败:', err_name, error?.message);
                }
            }
        };
        document.addEventListener('click', retry, { once: true });
        document.addEventListener('touchstart', retry, { once: true });
    }

    async initWithoutCamera(message) {
        const { state, dom } = this.d;
        try {
            state.isCameraOpen = false;
            state.isCameraReady = false;
            state.cameraAvailable = false;
            state.cameraStream = null;
            this._dispose_reserved_stream();
            this.d.updateSettingsControlsState();
            if (dom.cameraVideo) {
                dom.cameraVideo.style.display = 'none';
                dom.cameraVideo.srcObject = null;
            }
            const bgColor = this._getThemeBgColor();
            this.d.updateCanvasBgColor(bgColor);
            await this.d.updateSource('cam');
            this.d.updateCanvasTransform();
            this.d.updateMoveBound();
            this.d.updateCanvasPosition();
            this.d.updatePhotoButtonState();
            if (dom.btnLight) dom.btnLight.style.display = 'none';
            this.showNoCameraMessage(message);
            console.log('无摄像头模式初始化完成');
        } catch (error) {
            console.error('无摄像头模式初始化失败:', error);
            this.d.updateCanvasBgColor(this._getThemeBgColor());
            this.showNoCameraMessage(message || '摄像头不可用');
        }
    }

    // === 视频渲染 ===

    _createVideo() {
        const { state, dom } = this.d;
        const video = dom.cameraVideo;
        if (!video) { console.error('找不到 video 元素'); return; }
        video.srcObject = state.cameraStream;
        const markReady = () => {
            if (!state.isCameraOpen) return;   // 期间又被切走了，别把画面翻出来
            state.isCameraReady = true;
            console.log('摄像头视频就绪:', video.videoWidth, 'x', video.videoHeight);
            this.updateVideoStyle();
            video.style.display = 'block';
        };
        // 常开复用时元数据早就加载完了，onloadedmetadata 不会再触发
        if (video.readyState >= 1 && video.videoWidth > 0) {
            markReady();
        } else {
            video.onloadedmetadata = markReady;
        }
        const playPromise = video.play();
        if (playPromise && typeof playPromise.catch === 'function') playPromise.catch(() => {});
    }

    updateVideoStyle() {
        const { state, dom, DRAW_CONFIG } = this.d;
        const video = dom.cameraVideo;
        if (!video) return;
        const videoW = video.videoWidth;
        const videoH = video.videoHeight;
        if (!videoW || !videoH) return;

        const rotation = state.cameraRotation;
        const fill2x = DRAW_CONFIG.canvasFill2x;
        const baseW = fill2x ? DRAW_CONFIG.canvasW : DRAW_CONFIG.screenW;
        const baseH = fill2x ? DRAW_CONFIG.canvasH : DRAW_CONFIG.screenH;

        // 固定基础摆放：旋转只交给 canvas-rotator 绕中心做，不再按角度重新缩放。
        const fitScale = Math.min(baseW / videoW, baseH / videoH);
        const drawW = videoW * fitScale;
        const drawH = videoH * fitScale;
        const offsetX = (DRAW_CONFIG.canvasW - drawW) / 2;
        const offsetY = (DRAW_CONFIG.canvasH - drawH) / 2;

        const cache = this._lastVideoStyleCache;
        if (cache.drawW === drawW && cache.drawH === drawH && cache.offsetX === offsetX &&
            cache.offsetY === offsetY && cache.rotation === rotation && cache.isMirrored === state.isMirrored &&
            cache.fill2x === fill2x) return;
        this._lastVideoStyleCache = { drawW, drawH, offsetX, offsetY, rotation, isMirrored: state.isMirrored, fill2x };

        const transforms = [];
        if (state.isMirrored) transforms.push('scaleX(-1)');

        video.style.width = `${drawW}px`;
        video.style.height = `${drawH}px`;
        video.style.left = `${offsetX}px`;
        video.style.top = `${offsetY}px`;
        video.style.transform = transforms.join(' ');
        video.style.transformOrigin = 'center center';
        video.style.display = 'block';
        this.applyFilters();
    }

    applyFilters() {
        const { state, dom } = this.d;
        const video = dom.cameraVideo;
        const img = dom.imageElement;
        if (!video && !img) return;

        if (img && state.currentImageIndex >= 0 && state.currentImageIndex < state.imageList.length) {
            const curData = state.imageList[state.currentImageIndex];
            if (curData?.captureFilter) {
                if (video) video.style.filter = curData.captureFilter;
                return;
            }
        }

        const b = state.camera_brightness ?? 10;
        const c = state.camera_contrast ?? 1.4;
        const g = state.camera_grayscale ?? 0;
        const filterStr = `brightness(${Math.max(0, 1 + b / 100)}) contrast(${Math.max(0, c)}) grayscale(${Math.max(0, Math.min(1, g))})`;
        if (video) video.style.filter = filterStr;
        if (img) img.style.filter = filterStr;
    }

    // === 拍照 ===

    async saveImage() {
        const { state } = this.d;
        const video = document.getElementById('cameraVideo');
        if (!video) { console.error('找不到视频元素'); return; }
        if (!state.isCameraReady) {
            this.d.showErrorDialog(
                window.i18n?.format_translate('camera.notReady') || '摄像头未就绪',
                window.i18n?.format_translate('camera.notReadyDesc') || '摄像头尚未就绪，请稍后再试'
            );
            return;
        }
        const videoW = video.videoWidth;
        const videoH = video.videoHeight;
        if (!videoW || !videoH) {
            this.d.showErrorDialog(
                window.i18n?.format_translate('camera.notReady') || '摄像头未就绪',
                window.i18n?.format_translate('camera.notReadyDesc') || '摄像头尚未就绪，请稍后再试'
            );
            return;
        }

        this.d.saveCurrentSourceData();

        const tempCanvas = document.createElement('canvas');
        const tempCtx = tempCanvas.getContext('2d');
        const rotation = state.cameraRotation || 0;
        const rotRad = rotation * Math.PI / 180;
        const absCos = Math.abs(Math.cos(rotRad));
        const absSin = Math.abs(Math.sin(rotRad));
        tempCanvas.width = Math.max(1, Math.round(videoW * absCos + videoH * absSin));
        tempCanvas.height = Math.max(1, Math.round(videoW * absSin + videoH * absCos));
        // 非 90° 整数倍时四个角会露出空白，用白色填充更接近纸张观感
        const is_exact_90 = Math.abs(((rotation % 90) + 90) % 90) < 0.001;
        if (!is_exact_90) {
            tempCtx.fillStyle = '#ffffff';
            tempCtx.fillRect(0, 0, tempCanvas.width, tempCanvas.height);
        }
        tempCtx.save();
        tempCtx.translate(tempCanvas.width / 2, tempCanvas.height / 2);
        if (rotation !== 0) tempCtx.rotate(rotation * Math.PI / 180);
        if (state.isMirrored) tempCtx.scale(-1, 1);
        tempCtx.drawImage(video, -videoW / 2, -videoH / 2);
        tempCtx.restore();

        const b = state.camera_brightness ?? 10;
        const c = state.camera_contrast ?? 1.4;
        const g = state.camera_grayscale ?? 0;
        const captureFilter = `brightness(${Math.max(0, 1 + b / 100)}) contrast(${Math.max(0, c)}) grayscale(${Math.max(0, Math.min(1, g))})`;
        // 内存相册里存"未旋转"的原帧：旋转角度作为元数据记在图片条目上，
        // 这样拍照后仍能把这张图转到任意角度，也不会与拍照时已烘焙的角度重复叠加。
        // （落盘的那份 bakeDataUrl 仍然烘焙了旋转/滤镜，保证磁盘文件所见即所得）
        const plainCanvas = document.createElement('canvas');
        plainCanvas.width = videoW;
        plainCanvas.height = videoH;
        const plainCtx = plainCanvas.getContext('2d');
        if (state.isMirrored) {
            plainCtx.translate(videoW, 0);
            plainCtx.scale(-1, 1);
        }
        plainCtx.drawImage(video, 0, 0);
        const rawDataUrl = plainCanvas.toDataURL('image/png');

        if (window.__TAURI__) {
            try {
                const { invoke } = window.__TAURI__.core;
                const bakeCanvas = document.createElement('canvas');
                bakeCanvas.width = tempCanvas.width;
                bakeCanvas.height = tempCanvas.height;
                const bakeCtx = bakeCanvas.getContext('2d');
                bakeCtx.filter = captureFilter;
                bakeCtx.drawImage(tempCanvas, 0, 0);
                const bakeBlob = await new Promise((resolve, reject) => {
                    bakeCanvas.toBlob(b2 => { if (b2) resolve(b2); else reject(new Error('Failed to create blob')); }, 'image/png');
                });
                const bakeDataUrl = await camera_format_blob_to_data_url(bakeBlob);
                const result = await invoke('image_save_file', { imageData: bakeDataUrl, prefix: 'photo' });
                console.log('图片已保存:', result.path);
            } catch (error) {
                console.error('保存图片失败:', error);
            }
        }

        const img = new Image();
        img.src = rawDataUrl;
        img.onload = () => {
            const photoName = window.i18n?.format_translate('camera.photoName', { n: state.imageList.length + 1 }) || `拍摄${state.imageList.length + 1}`;
            this.d.saveImageToList(img, photoName, captureFilter, rotation);
            this.d.showSidebarIfHidden();
            // 照片已在内存中（相册缩略图），无需重新导入即可切换展出
            this.d.showToast?.(window.i18n?.format_translate('camera.photoSavedHint') || '已拍照，点击左侧缩略图即可展出/批注', 2600);
            console.log('已捕获摄像头画面并保存到图片列表');
        };
        img.onerror = () => console.error('加载拍摄的图片失败');
    }

    updateFrameRate(idealFps) {
        const { state } = this.d;
        if (!state.cameraStream) return;
        const track = state.cameraStream.getVideoTracks()[0];
        if (!track) return;
        const constraints = idealFps !== null
            ? { frameRate: { ideal: idealFps } }
            : { frameRate: { ideal: 30 } };
        track.applyConstraints(constraints).catch(e => console.warn('摄像头帧率约束设置失败:', e));
    }

    // === UI ===

    showNoCameraMessage(message) {
        const { dom, DRAW_CONFIG, ThemeManager } = this.d;
        if (!dom.canvasWrapper) return;

        let msgElement = document.getElementById('noCameraMessage');
        if (!msgElement) {
            msgElement = document.createElement('div');
            msgElement.id = 'noCameraMessage';
            dom.canvasWrapper.appendChild(msgElement);
        }

        let style = { textColor: '#ffffff', secondaryTextColor: 'rgba(255,255,255,0.8)', tertiaryTextColor: 'rgba(255,255,255,0.5)', textShadow: '0 1px 3px rgba(0,0,0,0.5)' };
        try {
            const themeStyle = ThemeManager.theme_fetch_no_camera_style();
            if (themeStyle) style = themeStyle;
        } catch (_) {}

        msgElement.style.cssText = `position:absolute;top:0;left:0;width:${DRAW_CONFIG.canvasW}px;height:${DRAW_CONFIG.canvasH}px;display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:1;pointer-events:none;`;
        msgElement.dataset.message = message || '';
        msgElement.innerHTML = `
            <div style="font-size:4vw;color:${style.textColor};margin-bottom:3vh;text-shadow:${style.textShadow}">( $ _ $ )</div>
            <div style="font-size:1.8vw;color:${style.secondaryTextColor};margin-bottom:1.5vh;text-shadow:${style.textShadow}">${window.i18n?.format_translate('camera.deviceNotFound') || '找不到展台设备'}</div>
            <div style="font-size:1.2vw;color:${style.tertiaryTextColor};text-shadow:${style.textShadow}">${message}</div>
        `;
    }

    hideNoCameraMessage() {
        const msgElement = document.getElementById('noCameraMessage');
        if (msgElement) msgElement.style.display = 'none';
    }

    updatePhotoButtonState() {
        const { state, dom, ThemeManager } = this.d;
        const btnPhoto = dom.btnPhoto;
        if (!state.cameraAvailable) {
            if (btnPhoto) btnPhoto.style.display = 'none';
            return;
        }
        if (btnPhoto) btnPhoto.style.display = '';
        if (!btnPhoto) return;

        const showText = ThemeManager.theme_fetch_toolbar_text();
        let newState, html, title;
        const photoText = window.i18n?.format_translate('toolbar.photo') || '拍照';
        const switchToCameraText = window.i18n?.format_translate('camera.switchToCamera') || '切换到摄像头';

        if (state.isCameraOpen) {
            newState = 'camera';
            html = `${ThemeManager.theme_fetch_icon('camera', { alt: photoText })}${showText ? photoText : ''}`;
            title = window.i18n?.format_translate('camera.captureFrame') || '捕获摄像头画面';
        } else if ((state.currentImageIndex >= 0 && state.imageList.length > 0) ||
                   (state.currentFolderIndex >= 0 && state.currentFolderPageIndex >= 0)) {
            newState = 'switch';
            html = `${ThemeManager.theme_fetch_icon('camera-fill', { alt: switchToCameraText })}${showText ? switchToCameraText : ''}`;
            title = window.i18n?.format_translate('camera.switchToCamera') || '返回摄像头';
        } else {
            newState = 'save';
            html = `${ThemeManager.theme_fetch_icon('camera', { alt: photoText })}${showText ? photoText : ''}`;
            title = window.i18n?.format_translate('camera.saveScreenshot') || '保存画布截图';
        }

        if (this._lastPhotoButtonState === newState) return;
        this._lastPhotoButtonState = newState;
        btnPhoto.innerHTML = html;
        btnPhoto.title = title;
    }

    // === 工具 ===

    _getThemeBgColor() {
        try {
            const c = this.d.ThemeManager.theme_fetch_canvas_bg_color();
            if (c && typeof c === 'string' && c.match(/^#[0-9a-fA-F]{6}$/)) return c;
        } catch (_) {}
        return '#2a2a2a';
    }
}

export function camera_format_blob_to_data_url(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
    });
}
