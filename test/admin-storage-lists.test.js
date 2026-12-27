'use strict';
// The admin storage lists answer with real numbers: GET /admin/storage/vods lists the app's VODs with the per-user
// summary largest first, and GET /admin/storage/tiers counts the items and bytes in B2 and R2 for the app and
// service-wide (VODs and clips), beside the local ones.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-admin-lists-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        OBJECTS_PATH: dir('objects'), THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'https://openvibe.network',
    });
    for (const k of Object.keys(process.env)) if (/^MEDIA_(B2|R2)_/.test(k)) delete process.env[k];

    const db = require('../server/db/database');
    const vodStorage = require('../server/vod/vod-storage');
    await vodStorage.tierConfig.init(vodStorage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    const express = require('express');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await db.upsertApp({ app_id: 'games', api_key: 'games-key' });
    const raw = () => db.getDb();
    const insVod = async (id, { app = 'live', user = 1, bytes, provider }) => await raw().prepare(
        `INSERT INTO vods (id, app_id, user_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, ?, ?, 1, 'public', 60, ?) RETURNING id`).run(id, app, user, `vod ${id}`, path.join(process.env.VOD_PATH, `vod-${app}-${id}.webm`), bytes, provider);
    const insClip = async (id, vodId, provider) => await raw().prepare(
        `INSERT INTO clips (id, app_id, vod_id, title, file_path, is_public, visibility, status, duration_seconds, storage_provider) OVERRIDING SYSTEM VALUE
         VALUES (?, 'live', ?, ?, ?, 1, 'public', 'ready', 5, ?) RETURNING id`).run(id, vodId, `clip ${id}`, path.join(process.env.CLIPS_PATH, `clip-${id}.webm`), provider);

    await insVod(1, { user: 1, bytes: 100, provider: 'local' });
    await insVod(2, { user: 1, bytes: 200, provider: 'b2' });
    await insVod(3, { user: 2, bytes: 4000, provider: 'b2' });
    await insVod(4, { user: 3, bytes: 50, provider: 'r2' });
    await insVod(5, { app: 'games', user: 9, bytes: 7000, provider: 'r2' });
    await insClip(11, 1, 'b2');
    await insClip(12, 1, 'r2');
    await insClip(13, 1, 'r2');
    await insClip(14, 1, 'local');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const get = (p) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: { authorization: 'Bearer live-key' } })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    try {
        // ── The VOD storage list and its per-user summary ──
        let r = await get('/api/v1/live/admin/storage/vods');
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body.vods.map((v) => v.id).sort(), [1, 2, 3, 4], "only this app's VODs");
        assert.deepStrictEqual(r.body.userSummary.map((u) => [Number(u.user_id), Number(u.vodCount), Number(u.totalSize)]),
            [[2, 1, 4000], [1, 2, 300], [3, 1, 50]], 'each person once, the largest first');

        // ── The tiers: this app's figures and the service-wide ones ──
        r = await get('/api/v1/live/admin/storage/tiers');
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const n = (t) => ({ count: Number(t.count), ...(t.bytes !== undefined ? { bytes: Number(t.bytes) } : {}) });
        const mine = r.body.app.tiers;
        assert.deepStrictEqual(n(mine.local), { count: 1, bytes: 100 }, 'local for this app');
        assert.deepStrictEqual(n(mine.b2), { count: 2, bytes: 4200 }, 'B2 for this app');
        assert.deepStrictEqual(n(mine.r2), { count: 1, bytes: 50 }, 'R2 for this app');
        const all = r.body.tiers;
        assert.deepStrictEqual(n(all.local), { count: 1, bytes: 100 }, 'local service-wide');
        assert.deepStrictEqual(n(all.b2), { count: 2, bytes: 4200 }, 'B2 service-wide');
        assert.deepStrictEqual(n(all.r2), { count: 2, bytes: 7050 }, 'R2 service-wide');
        const clips = r.body.clipTiers;
        assert.deepStrictEqual([clips.local, clips.b2, clips.r2].map((t) => Number(t.count)), [1, 1, 2], 'clips in each store, service-wide');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('admin storage lists: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
