import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionStore } from '../src/modules/session/session-store.js';

const INFO = {
    id: '2026-12-25_23-00-00',
    dir: 'C:\\data\\sessions\\2026-12-25_23-00-00',
    sessionsRoot: 'C:\\data\\sessions',
    createdAt: '2026-12-25T15:00:00.000Z'
};

function makeFakeTauri(carry = { files: new Map(), dirs: new Set() }) {
    const { files, dirs } = carry;
    const norm = p => String(p).replace(/\//g, '\\');
    const fs = {
        async mkdir(p) { dirs.add(norm(p)); },
        async exists(p) { return files.has(norm(p)) || dirs.has(norm(p)); },
        async writeTextFile(p, text) { files.set(norm(p), String(text)); },
        async readTextFile(p) {
            if (!files.has(norm(p))) throw new Error('not found: ' + p);
            return files.get(norm(p));
        },
        async writeFile(p, bytes) { files.set(norm(p), bytes); },
        async readDir() { return []; }
    };
    return {
        carry,
        core: { invoke: async (cmd) => { if (cmd === 'session_get_info') return { ...INFO }; throw new Error(cmd); } },
        fs
    };
}

test('删除前归档：保留图片目录与版本，从活动清单移出并写入 deletedImages', async () => {
    const mock = makeFakeTauri();
    globalThis.window = { __TAURI__: mock };
    const store = createSessionStore();
    await store.init();
    assert.equal(store.ready, true);
    const a = { dbId: 'img-a', _dbVersion: 'v0002', _dbVersionCount: 2, _dbUpdatedAt: '2026-12-25T15:10:00.000Z',
        name: '照片A', width: 1920, height: 1080, rotation: 37.5, captureFilter: null };
    const b = { dbId: 'img-b', _dbVersion: 'v0001', _dbVersionCount: 1, _dbUpdatedAt: '2026-12-25T15:11:00.000Z',
        name: '照片B', width: 1280, height: 720, rotation: 0, captureFilter: null };
    await store.writeText(INFO.dir + '\\images\\img-a\\versions\\v0001\\original.png', 'old-version-must-remain');
    await store.writeManifest([a, b]);
    const archived = await store.archiveEntry(a, { entries: [b] });
    assert.equal(archived.id, 'img-a');
    assert.equal(archived.currentVersion, 'v0002');
    assert.ok(Date.parse(archived.deletedAt) > 0);
    let manifest = JSON.parse(mock.carry.files.get(INFO.dir + '\\manifest.json'));
    assert.deepEqual(manifest.images.map(x => x.id), ['img-b']);
    assert.equal(manifest.deletedImages.length, 1);
    assert.equal(manifest.deletedImages[0].id, 'img-a');
    assert.equal(manifest.deletedImages[0].deletedFromName, '照片A');
    assert.ok(mock.carry.files.has(INFO.dir + '\\images\\img-a\\deleted.json'));
    // 全部历史版本目录未删除。
    assert.equal(mock.carry.files.get(INFO.dir + '\\images\\img-a\\versions\\v0001\\original.png'), 'old-version-must-remain');

    // 后续正常保存清单（比如别的图旋转）不能把删除归档冲掉。
    b.rotation = 90;
    await store.writeManifest([b]);
    manifest = JSON.parse(mock.carry.files.get(INFO.dir + '\\manifest.json'));
    assert.deepEqual(manifest.images.map(x => x.id), ['img-b']);
    assert.equal(manifest.images[0].rotation, 90);
    assert.deepEqual(manifest.deletedImages.map(x => x.id), ['img-a']);

    // 本次运行即可在“加载数据库”中看到归档项（活动项仍在原下标，归档项下标紧随其后）。
    const currentArchived = await store.listCurrentArchivedSession();
    assert.equal(currentArchived.isCurrentArchivedOnly, true);
    assert.equal(currentArchived.archivedCount, 1);
    assert.equal(currentArchived.manifest.images.length, 1);
    assert.equal(currentArchived.manifest.deletedImages.length, 1);

    // 模拟重启：重新 init 读 manifest，归档仍在。
    const reopened = createSessionStore();
    await reopened.init();
    const again = await reopened.listCurrentArchivedSession();
    assert.equal(again.archivedCount, 1);
    assert.equal(again.manifest.deletedImages[0].id, 'img-a');
});

test('删除前归档拒绝未落盘条目且不污染 deletedImages', async () => {
    const mock = makeFakeTauri();
    globalThis.window = { __TAURI__: mock };
    const store = createSessionStore();
    await store.init();
    await assert.rejects(() => store.archiveEntry({ dbId: 'img-x', name: '未保存' }, { entries: [] }), /尚未写入数据库/);
    assert.equal(mock.carry.files.has(INFO.dir + '\\manifest.json'), false);
    assert.equal(store._manifest.deletedImages.length, 0);
});
