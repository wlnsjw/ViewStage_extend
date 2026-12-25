/**
 * 运行时数据库（本次启动会话）
 *
 * 目录：<exe>/ViewStage-data/sessions/<YYYY-MM-DD_HH-MM-SS>/
 *   manifest.json                     本次运行的图片索引（当前版本指针）
 *   settings.snapshot.json            本次运行的个性化设置快照
 *   images/<imageId>/versions/vNNNN/
 *       original.png                  原图（不含批注）
 *       annotations.json              完整批注数据（不受 50 步撤销上限影响）
 *       annotated.png                 原图 + 批注合成图
 *       meta.json                     该版本元数据
 *
 * 每次切换走都把当前图写成新版本，旧版本保留。只有当前展示图保留完整
 * Image / blob 在内存，其余只保留小型缩略图并由调用方释放 full。
 */
import { renderStrokesToContext, getPenEffectMode } from '../canvas/stroke-renderer.js';
import { calcStageImageFit, normalizeStageRotation, migrateLegacyStrokes } from '../canvas/stage-geometry.js';

function pad(n, width) { return String(n).padStart(width, '0'); }

function dataUrlToBytes(dataUrl) {
    const comma = dataUrl.indexOf(',');
    const meta = dataUrl.slice(0, comma);
    const raw = atob(dataUrl.slice(comma + 1));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return { bytes: out, mime: meta.includes('image/jpeg') ? 'image/jpeg' : 'image/png' };
}

async function bytesToDataUrl(bytes, mime = 'image/png') {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return `data:${mime};base64,${btoa(binary)}`;
}

function loadImageUrl(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('图片解码失败'));
        img.src = url;
    });
}

function canvasToPngBytes(canvas) {
    return new Promise((resolve, reject) => {
        canvas.toBlob(async blob => {
            if (!blob) { reject(new Error('生成 PNG 失败')); return; }
            try { resolve(new Uint8Array(await blob.arrayBuffer())); } catch (e) { reject(e); }
        }, 'image/png');
    });
}

export function createSessionStore() {
    const store = {
        info: null,
        ready: false,
        _manifest: { version: 1, sessionId: '', createdAt: '', updatedAt: '', images: [] },
        _initPromise: null,
        _writeChain: Promise.resolve(),

        async init() {
            if (this.ready) return this.info;
            if (this._initPromise) return this._initPromise;
            this._initPromise = (async () => {
                if (!window.__TAURI__?.core?.invoke) return null;
                try {
                    const info = await window.__TAURI__.core.invoke('session_get_info');
                    this.info = info;
                    this.dir = info.dir.replace(/\//g, '\\');
                    this.sessionsRoot = info.sessionsRoot.replace(/\//g, '\\');
                    try {
                        const text = await window.__TAURI__.fs.readTextFile(this.path('manifest.json'));
                        const parsed = JSON.parse(text);
                        if (parsed && Array.isArray(parsed.images)) this._manifest = parsed;
                    } catch (_) { /* 第一次保存时创建 */ }
                    this._manifest.version = 1;
                    if (!Array.isArray(this._manifest.images)) this._manifest.images = [];
                    if (!Array.isArray(this._manifest.deletedImages)) this._manifest.deletedImages = [];
                    this._manifest.sessionId = info.id;
                    this._manifest.createdAt ||= info.createdAt || new Date().toISOString();
                    this.ready = true;
                } catch (e) {
                    console.error('[session] 初始化失败:', e);
                    this.ready = false;
                }
                return this.info;
            })();
            return this._initPromise;
        },

        path(...parts) {
            return [this.dir, ...parts].join('\\').replace(/\\\\/g, '\\');
        },

        async ensureDir(dir) {
            try { await window.__TAURI__.fs.mkdir(dir, { recursive: true }); }
            catch (e) {
                // 已存在的目录可能报错，忽略；但权限/磁盘错误必须向上抛出，
                // 不能再假装写入成功（否则导出会提示完成但文件夹是空的）。
                let exists = false;
                try { exists = await window.__TAURI__.fs.exists(dir); } catch (_) {}
                if (!exists) throw e;
            }
        },

        async writeText(absPath, text) {
            const slash = absPath.lastIndexOf('\\');
            if (slash > 0) await this.ensureDir(absPath.slice(0, slash));
            await window.__TAURI__.fs.writeTextFile(absPath, text);
        },

        async writeBytes(absPath, bytes) {
            const slash = absPath.lastIndexOf('\\');
            if (slash > 0) await this.ensureDir(absPath.slice(0, slash));
            await window.__TAURI__.fs.writeFile(absPath, bytes);
        },

        createImageId() {
            return `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        },

        manifestItem(entry) {
            return {
                id: entry.dbId,
                name: entry.name || '',
                width: entry.width || 0,
                height: entry.height || 0,
                rotation: Number(entry.rotation) || 0,
                captureFilter: entry.captureFilter || null,
                currentVersion: entry._dbVersion,
                versionCount: entry._dbVersionCount || 1,
                updatedAt: entry._dbUpdatedAt || null
            };
        },

        async writeManifest(entries) {
            if (!this.ready) return;
            this._manifest.updatedAt = new Date().toISOString();
            if (!Array.isArray(this._manifest.deletedImages)) this._manifest.deletedImages = [];
            this._manifest.images = entries.filter(e => e && e.dbId && e._dbVersion).map(e => this.manifestItem(e));
            await this.writeText(this.path('manifest.json'), JSON.stringify(this._manifest, null, 2));
        },

        /**
         * 删除前归档：保留图片目录与当前全部版本，把当前版本登记到 manifest.deletedImages。
         * 不物理删除任何文件，加载数据库时可把归档项恢复为本次运行的新副本。
         * options.entries 是删除后的当前相册（不含被归档条目）。
         */
        async archiveEntry(entry, options = {}) {
            if (!this.ready) throw new Error('会话数据库尚未就绪');
            if (!entry?.dbId || !entry._dbVersion) throw new Error('待删除照片尚未写入数据库');
            const now = new Date().toISOString();
            const item = this.manifestItem(entry);
            item.deletedAt = now;
            item.deletedFromName = entry.name || '';
            const previous = Array.isArray(this._manifest.deletedImages) ? this._manifest.deletedImages : [];
            const oldList = previous.slice();
            this._manifest.deletedImages = [item, ...previous.filter(x => x && x.id !== item.id)];
            try {
                await this.writeText(
                    this.path('images', entry.dbId, 'deleted.json'),
                    JSON.stringify({ deletedAt: now, archivedVersion: entry._dbVersion, item }, null, 2)
                );
                await this.writeManifest(Array.isArray(options.entries) ? options.entries : []);
                return item;
            } catch (e) {
                this._manifest.deletedImages = oldList;
                throw e;
            }
        },

        /** 本次运行里已删除归档的项目，供“加载数据库”立即找回（无需等重启）。 */
        async listCurrentArchivedSession() {
            if (!this.ready || !this.info) return null;
            const archived = Array.isArray(this._manifest.deletedImages) ? this._manifest.deletedImages : [];
            if (!archived.length) return null;
            return {
                id: this.info.id,
                dir: this.dir,
                createdAt: this.info.createdAt || this.info.id,
                updatedAt: this._manifest.updatedAt || null,
                imageCount: Array.isArray(this._manifest.images) ? this._manifest.images.length : 0,
                archivedCount: archived.length,
                manifest: JSON.parse(JSON.stringify(this._manifest)),
                isCurrentArchivedOnly: true
            };
        },

        async writeSettingsSnapshot(persistedSettings, sessionState) {
            if (!this.ready) return;
            const payload = {
                savedAt: new Date().toISOString(),
                settings: persistedSettings || {},
                sessionOnly: sessionState || {}
            };
            await this.writeText(this.path('settings.snapshot.json'), JSON.stringify(payload, null, 2));
        },

        /** blob/data URL 统一转成 PNG 字节（原图落盘为 original.png）。 */
        async urlToPngBytes(url) {
            const resp = await fetch(url);
            const blob = await resp.blob();
            if (blob.type === 'image/png') return new Uint8Array(await blob.arrayBuffer());
            const objUrl = URL.createObjectURL(blob);
            try {
                const img = await loadImageUrl(objUrl);
                const canvas = document.createElement('canvas');
                canvas.width = img.naturalWidth || img.width;
                canvas.height = img.naturalHeight || img.height;
                canvas.getContext('2d').drawImage(img, 0, 0);
                return await canvasToPngBytes(canvas);
            } finally { URL.revokeObjectURL(objUrl); }
        },

        async makeThumbnail(url) {
            const img = await loadImageUrl(url);
            const maxW = 240, maxH = 160;
            const ratio = Math.min(1, maxW / (img.naturalWidth || 1), maxH / (img.naturalHeight || 1));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round((img.naturalWidth || 1) * ratio));
            canvas.height = Math.max(1, Math.round((img.naturalHeight || 1) * ratio));
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#2a2a2e';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', 0.8);
        },

        /**
         * 把原图 + 批注渲染成合成 PNG。批注先画在透明层上（橡皮 destination-out
         * 只擦批注、不擦图片），再把透明层 source-over 叠到原图上。
         */
        async renderMergedPng(originalUrl, strokes, geometry, rotation, captureFilter) {
            const img = await loadImageUrl(originalUrl);
            const W = Math.max(1, Math.round(geometry.canvasW || window.DRAW_CONFIG?.canvasW || img.naturalWidth));
            const H = Math.max(1, Math.round(geometry.canvasH || window.DRAW_CONFIG?.canvasH || img.naturalHeight));
            const drawW = geometry.drawW || img.naturalWidth;
            const drawH = geometry.drawH || img.naturalHeight;
            const drawX = geometry.drawX ?? (W - drawW) / 2;
            const drawY = geometry.drawY ?? (H - drawH) / 2;
            const rot = normalizeStageRotation(rotation);

            // 批注层（透明底）
            const layer = document.createElement('canvas');
            layer.width = W; layer.height = H;
            const lctx = layer.getContext('2d');
            if (strokes && strokes.length) {
                try {
                    await renderStrokesToContext(lctx, strokes, { renderScale: 1, penManager: null });
                } catch (e) {
                    console.error('[session] 渲染批注层失败:', e);
                }
            }

            const out = document.createElement('canvas');
            out.width = W; out.height = H;
            const ctx = out.getContext('2d');
            ctx.fillStyle = '#3a3a3a';
            ctx.fillRect(0, 0, W, H);
            ctx.save();
            // 图片与批注共用画布中心、同一个刚体旋转；批注不再停在未旋转层。
            ctx.translate(W / 2, H / 2);
            if (rot) ctx.rotate(rot * Math.PI / 180);
            ctx.translate(-W / 2, -H / 2);
            if (captureFilter) ctx.filter = captureFilter;
            ctx.drawImage(img, drawX, drawY, drawW, drawH);
            ctx.filter = 'none';
            ctx.drawImage(layer, 0, 0);
            ctx.restore();
            return await canvasToPngBytes(out);
        },

        /**
         * 写入一个版本。createVersion=true 时即使内容未变也追加新版本。
         * options: strokes, viewState, annotationCanvas, geometry
         */
        async saveEntry(entry, options = {}) {
            if (!this.ready || !entry) return null;
            if (!entry.full && !options.originalUrl) return null;
            const run = async () => {
                if (!entry.dbId) entry.dbId = this.createImageId();
                const originalUrl = options.originalUrl || entry.full;
                const originalBytes = await this.urlToPngBytes(originalUrl);
                const rotation = ((Number(entry.rotation) || 0) % 360 + 360) % 360;
                const geometry = options.geometry || {
                    canvasW: entry._canvasW || window.DRAW_CONFIG?.canvasW || entry.width || 1,
                    canvasH: entry._canvasH || window.DRAW_CONFIG?.canvasH || entry.height || 1,
                    drawX: entry._drawX, drawY: entry._drawY,
                    drawW: entry._drawW || entry.width || 1,
                    drawH: entry._drawH || entry.height || 1
                };
                const strokes = options.strokes || [];
                const annotatedBytes = await this.renderMergedPng(
                    originalUrl, strokes, geometry, rotation, entry.captureFilter || null
                );
                const nextVersion = (entry._dbVersionCount || 0) + 1;
                entry._dbVersionCount = nextVersion;
                const version = `v${pad(nextVersion, 4)}`;
                const relDir = `images\\${entry.dbId}\\versions\\${version}`;
                const dir = this.path(relDir);
                await this.ensureDir(dir);
                const now = new Date().toISOString();
                const meta = {
                    id: entry.dbId,
                    name: entry.name || '',
                    originalName: entry.name || '',
                    width: entry.width || 0,
                    height: entry.height || 0,
                    rotation,
                    captureFilter: entry.captureFilter || null,
                    canvasW: geometry.canvasW,
                    canvasH: geometry.canvasH,
                    drawX: geometry.drawX,
                    drawY: geometry.drawY,
                    drawW: geometry.drawW,
                    drawH: geometry.drawH,
                    strokeCount: strokes.length,
                    undoLimit: 50,
                    version,
                    versionCount: nextVersion,
                    createdAt: entry._dbCreatedAt || now,
                    updatedAt: now,
                    originalFile: `${relDir}\\original.png`,
                    annotationsFile: `${relDir}\\annotations.json`,
                    annotatedFile: `${relDir}\\annotated.png`
                };
                const annotations = {
                    format: 'viewstage-annotations',
                    // v2：strokes 永久保存在未旋转的基准坐标中；显示/导出时批注
                    // 与图片共用画布中心旋转。v1 的旧数据在 loadSessionImage 迁移。
                    formatVersion: 2,
                    annotationSpace: 'stage-canonical-v1',
                    sessionId: this.info?.id || '',
                    imageId: entry.dbId,
                    version,
                    name: entry.name || '',
                    width: entry.width || 0,
                    height: entry.height || 0,
                    rotation,
                    captureFilter: entry.captureFilter || null,
                    canvasW: geometry.canvasW,
                    canvasH: geometry.canvasH,
                    drawX: geometry.drawX,
                    drawY: geometry.drawY,
                    drawW: geometry.drawW,
                    drawH: geometry.drawH,
                    viewState: options.viewState || { scale: 1, canvasX: 0, canvasY: 0 },
                    strokeCount: strokes.length,
                    strokes,
                    updatedAt: now,
                    note: 'strokes 为完整批注历史，不随 50 步撤销窗口丢弃'
                };
                await this.writeBytes(dir + '\\original.png', originalBytes);
                await this.writeText(dir + '\\annotations.json', JSON.stringify(annotations));
                await this.writeBytes(dir + '\\annotated.png', annotatedBytes);
                await this.writeText(dir + '\\meta.json', JSON.stringify(meta, null, 2));
                entry._dbVersion = version;
                entry._dbUpdatedAt = now;
                entry._dbCreatedAt ||= now;
                entry._dbMeta = meta;
                await this.writeManifest(options.entries || [entry]);
                return meta;
            };
            // 串行写入，避免并发切图时 manifest / 版本号互相覆盖
            const p = this._writeChain.then(run, run);
            this._writeChain = p.catch(() => {});
            return p;
        },

        versionPath(entry, version) {
            return this.path('images', entry.dbId, 'versions', version || entry._dbVersion);
        },

        async originalBytesForEntry(entry) {
            const v = entry._dbVersion || entry.currentVersion || 'v0001';
            const file = this.path('images', entry.dbId, 'versions', v, 'original.png');
            return await window.__TAURI__.fs.readFile(file);
        },

        async ensureEntryLoaded(entry) {
            if (!entry) return false;
            if (entry.full && !entry._released) return true;
            if (!entry.dbId) return false;
            try {
                const bytes = await this.originalBytesForEntry(entry);
                const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
                entry.full = url;
                entry._released = false;
                entry._fromDb = true;
                return true;
            } catch (e) {
                console.error('[session] 从数据库读取原图失败:', entry.dbId, e);
                return false;
            }
        },

        /** 释放非当前图的完整图像数据；缩略图为小型 dataURL，保留用于侧栏。 */
        releaseEntry(entry) {
            if (!entry) return;
            if (entry.full && entry.full.startsWith('blob:')) {
                try { URL.revokeObjectURL(entry.full); } catch (_) {}
            }
            entry.full = null;
            entry._released = true;
        },

        async removeEntry(entry) {
            if (!this.ready || !entry?.dbId) return;
            try {
                await window.__TAURI__.fs.remove(this.path('images', entry.dbId), { recursive: true });
            } catch (e) { console.warn('[session] 删除图片目录失败:', e); }
        },

        async listSessions() {
            if (!this.sessionsRoot) return [];
            const out = [];
            let entries = [];
            try { entries = await window.__TAURI__.fs.readDir(this.sessionsRoot); }
            catch (e) { console.warn('[session] 读取 sessions 失败:', e); return []; }
            for (const de of entries) {
                const isDir = de.isDirectory ?? de.is_dir ?? true;
                if (!isDir) continue;
                const name = de.name;
                if (!name || name === this.info?.id) continue;
                const dir = (de.path || `${this.sessionsRoot}\\${name}`).replace(/\//g, '\\');
                let manifest = null;
                try { manifest = JSON.parse(await window.__TAURI__.fs.readTextFile(dir + '\\manifest.json')); } catch (_) {}
                out.push({
                    id: name,
                    dir,
                    createdAt: manifest?.createdAt || name,
                    updatedAt: manifest?.updatedAt || null,
                    imageCount: manifest?.images?.length || 0,
                    archivedCount: Array.isArray(manifest?.deletedImages) ? manifest.deletedImages.length : 0,
                    manifest
                });
            }
            out.sort((a, b) => String(b.id).localeCompare(String(a.id)));
            return out;
        },

        /**
         * 把历史会话的一张图片读成待导入条目。读取的是历史版本的 original.png
         * 和完整 annotations.json；dbId / 版本链全部重新创建，导入时只写入本次运行，
         * 不修改历史数据库。调用方负责在保存到本次会话后 releaseEntry。
         */
        async loadSessionImage(sessionDir, item) {
            if (!item || !item.id || !item.currentVersion) throw new Error('历史图片索引不完整');
            const v = item.currentVersion;
            const base = `${sessionDir}\\images\\${item.id}\\versions\\${v}`;
            const ann = JSON.parse(await window.__TAURI__.fs.readTextFile(base + '\\annotations.json'));
            const bytes = await window.__TAURI__.fs.readFile(base + '\\original.png');
            const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
            let thumb = null;
            try { thumb = await this.makeThumbnail(url); } catch (_) {}
            const width = ann.width || item.width || 0;
            const height = ann.height || item.height || 0;
            const rotation = normalizeStageRotation(ann.rotation ?? item.rotation ?? 0);
            const cfg = window.DRAW_CONFIG || {};
            const newCanvasW = Math.max(1, Number(cfg.canvasW) || Number(ann.canvasW) || width || 1);
            const newCanvasH = Math.max(1, Number(cfg.canvasH) || Number(ann.canvasH) || height || 1);
            const baseW = Math.max(1, Number(cfg.canvasFill2x ? cfg.canvasW : cfg.screenW) || newCanvasW / 2);
            const baseH = Math.max(1, Number(cfg.canvasFill2x ? cfg.canvasH : cfg.screenH) || newCanvasH / 2);
            const fit = calcStageImageFit(width || 1, height || 1, baseW, baseH, newCanvasW, newCanvasH);
            let strokes = Array.isArray(ann.strokes) ? ann.strokes : [];
            const isCanonical = ann.annotationSpace === 'stage-canonical-v1' || Number(ann.formatVersion) >= 2;
            if (!isCanonical && strokes.length) {
                // v1 及更早：旋转时图片按外接框缩小、批注不转。迁移到现在统一的
                // 未旋转基准坐标系（批注以后随图片一起旋转、不再缩放）。
                strokes = migrateLegacyStrokes(strokes, {
                    oldCanvasW: Number(ann.canvasW),
                    oldCanvasH: Number(ann.canvasH),
                    oldDrawW: Number(ann.drawW),
                    oldDrawH: Number(ann.drawH),
                    newCanvasW,
                    newCanvasH,
                    newDrawW: fit.drawW,
                    newDrawH: fit.drawH,
                    oldRotation: rotation
                });
            }
            return {
                full: url,
                thumbnail: thumb || SESSION_PLACEHOLDER,
                name: ann.name || item.name || '图片',
                width,
                height,
                sourceId: null,
                rotation,
                captureFilter: ann.captureFilter ?? item.captureFilter ?? null,
                dbId: this.createImageId(),
                _dbVersion: null,
                _dbVersionCount: 0,
                _restoreStrokes: strokes,
                _restoreView: ann.viewState || null,
                _loadedFromSession: sessionDir,
                _loadedFromVersion: v
            };
        },

        /**
         * 读取历史会话的图片为待导入条目（不修改当前相册）。
         * indexes 为 manifest.images 的零基下标；省略时读取整次运行。
         */
        async loadSession(sessionDir, options = {}) {
            const manifest = JSON.parse(await window.__TAURI__.fs.readTextFile(sessionDir + '\\manifest.json'));
            const all = manifest.images || [];
            const indexes = Array.isArray(options.indexes) ? [...new Set(options.indexes.map(Number))]
                .filter(i => Number.isInteger(i) && i >= 0 && i < all.length).sort((a, b) => a - b) : null;
            const result = [];
            for (const i of (indexes || all.map((_, i) => i))) {
                try { result.push(await this.loadSessionImage(sessionDir, all[i])); }
                catch (e) { console.error('[session] 读取图片版本失败:', all[i]?.id, all[i]?.currentVersion, e); }
            }
            return { manifest, entries: result };
        },

        /** 导出本次会话当前版本：每图一个子文件夹，仅原图 + 批注 JSON + 合成图。 */
        async exportSession(entries, exportRoot) {
            const stamp = (this.info?.id || new Date().toISOString().replace(/[: ]/g, '-')).replace(/[^\w.-]/g, '_');
            const target = `${exportRoot.replace(/[/\\]+$/, '')}\\${stamp}`;
            await this.ensureDir(target);
            await this.writeManifest(entries);
            let exported = 0;
            for (let i = 0; i < entries.length; i++) {
                const e = entries[i];
                if (!e?.dbId || !e._dbVersion) continue;
                const safeName = String(e.name || `image_${i + 1}`)
                    .replace(/[\\/:*?"<>|]/g, '_').replace(/\.(png|jpe?g|webp|bmp)$/i, '').slice(0, 60) || `image_${i + 1}`;
                const sub = `${target}\\${pad(i + 1, 3)}_${safeName}`;
                await this.ensureDir(sub);
                const src = this.path('images', e.dbId, 'versions', e._dbVersion);
                for (const [from, to] of [['original.png', 'original.png'], ['annotations.json', 'annotations.json'], ['annotated.png', 'annotated.png']]) {
                    try {
                        const bytes = await window.__TAURI__.fs.readFile(src + '\\' + from);
                        await this.writeBytes(sub + '\\' + to, bytes);
                    } catch (err) {
                        console.error('[session] 导出文件失败:', from, err);
                        throw new Error(`写入 ${pad(i + 1, 3)}_${safeName}\\${to} 失败: ${err}`);
                    }
                }
                exported++;
            }
            return { dir: target, exported };
        }
    };
    return store;
}

export const SESSION_PLACEHOLDER = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="113"><rect fill="#2a2a2e" width="200" height="113"/></svg>');
