'use strict';
// The per-object operator report (server/objects/derivative-state.js): what one recording or clip really has stored.
// 12-05 the ops view showed no orphan rows and a clean tier dry run while several items had no preview, thumbnail or
// CMAF: a valid policy and an empty orphan list were read as success. This report reads the rows and this disk:
//   - a thumbnail or preview URL whose file is gone is `absent`, a read failure `unknown`, never `present`;
//   - a private item with no preview is `not_expected` (the preview job makes none), a public one `none`;
//   - CMAF: no rows `none`, a local segment file gone `files_missing`, a timeline that stops early `short`,
//     every row confirmed by its provider `durable`, local files all there `local_only`;
//   - verified object bytes (readiness) and stored derivatives are reported apart;
//   - it reads only; the app key sees only its own tenant and never acting for a user; on /api/v2/me only
//     staff.site.view.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-ops-object-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), MEDIA_PUBLIC_URL: 'https://media.test',
        OV_NETWORK_URL: 'https://openvibe.network', MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    for (const k of Object.keys(process.env)) if (/^MEDIA_(B2|R2)_/.test(k)) delete process.env[k];
    delete process.env.MEDIA_DRILL;

    const { ids } = require('openvibe-contracts');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const thumbs = require('../server/thumbnails/thumbnail-service');
    const { createMeRoutes } = require('../server/me/routes');
    await db.upsertApp({ app_id: 'live', name: 'OpenVibe.Live', api_key: 'live-key-opsobject' });
    await db.upsertApp({ app_id: 'tools', name: 'OpenVibe.Tools', api_key: 'tools-key-opsobject' });
    for (const a of ['live', 'tools']) await db.ensureRootNamespace(await db.getApp(a));
    const T = thumbs.THUMB_DIR;

    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed++; console.log(`  ✗ ${name}\n    ${err.stack}`); }
    };

    // A finished VOD with a verified copy of its own bytes, and an object that names it.
    const vod = async (id, { app = 'live', visibility = 'public', duration = 60, thumb = null, thumbFile = true, preview = null, webm = null, previewFiles = true } = {}) => {
        const media = path.join(process.env.VOD_PATH, `${id}.mp4`);
        fs.writeFileSync(media, Buffer.alloc(100));
        if (thumb && thumbFile) fs.writeFileSync(path.join(T, thumb), `picture of ${id}`);
        for (const p of [preview, webm]) if (p && previewFiles) fs.writeFileSync(path.join(T, p), `preview of ${id}`);
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, duration_seconds, visibility, is_public, is_recording, storage_provider,
                                        thumbnail_url, preview_url, preview_webm_url, created_at)
                      OVERRIDING SYSTEM VALUE VALUES (?, ?, 't', ?, 100, ?, ?, ?, 0, 'local', ?, ?, ?, '2026-01-01 00:00:00')`,
        [id, app, media, duration, visibility, visibility === 'private' ? 0 : 1, thumb ? `/t/${thumb}` : null, preview ? `/t/${preview}` : null, webm ? `/t/${webm}` : null]);
        const obj = await model.createObject({ app_id: app, kind: 'vod', visibility, lifecycle_status: 'ready', mime_type: 'video/mp4', size_bytes: 100,
            legacy_ref: model.legacyRef(app, 'vod', id), metadata: {} });
        await model.upsertLocation(obj, { provider: 'local', key: media, state: 'present', size_bytes: 100, verified: true });
        await db.run('UPDATE vods SET object_id = ? WHERE id = ?', [obj, id]);
        return obj;
    };
    // Source timeline rows: seq 0 is the init; `local` rows get a file unless listed in `gone`.
    const timeline = async (obj, segs, { durable = false, gone = [], endMs = 4000 * segs } = {}) => {
        for (let seq = 0; seq <= segs; seq++) {
            const name = seq === 0 ? 'init.mp4' : `${String(seq).padStart(6, '0')}.m4s`;
            const local = durable ? null : path.join(process.env.OBJECTS_PATH, '.timeline', 'live', obj, 'source', 'v1', name);
            if (local && !gone.includes(seq)) { fs.mkdirSync(path.dirname(local), { recursive: true }); fs.writeFileSync(local, 'seg'); }
            const start = seq === 0 ? 0 : Math.round((seq - 1) * endMs / segs);
            const end = seq === 0 ? 0 : Math.round(seq * endMs / segs);
            await db.run(`INSERT INTO media_timeline (object_id, rendition, seq, name, start_ms, end_ms, key, local_path, durable_provider, byte_length, sha256, durability)
                          VALUES (?, 'source', ?, ?, ?, ?, ?, ?, ?, 3, 'abc', ?)`,
            [obj, seq, name, start, end, `${obj}/source/v1/${name}`, local, durable ? 'b2' : null, durable ? 'durable' : 'local']);
        }
    };

    const full = await vod(101, { thumb: 'vod-101-1000.jpg', preview: 'vod-101-1000.mp4', webm: 'vod-101-1000.webm' });
    await timeline(full, 15, { endMs: 60000 });
    const bare = await vod(102, { thumb: 'vod-102-1000.jpg', thumbFile: false });
    await timeline(bare, 3, { gone: [2], endMs: 12000 });
    const cut = await vod(103, { visibility: 'private', duration: 600, thumb: 'vod-103-1000.jpg' });
    await timeline(cut, 5, { durable: true, endMs: 20000 });
    const durable = await vod(104, { thumb: 'vod-104-1000.jpg', preview: 'vod-104-1000.mp4', previewFiles: false });
    await timeline(durable, 15, { durable: true, endMs: 59000 });
    const none = await vod(105, { visibility: 'private' });
    const other = await vod(201, { app: 'tools', thumb: 'vod-201-1000.jpg' });
    // Timeline-backed clips (no file of their own): clipProjection gives both kinds metadata.virtual. A virtual clip
    // plays its VOD's window and has no rows; a materialized one (F3.6) plays its OWN rows, which are its bytes.
    const timelineClip = async (id, { materialized }) => {
        await db.run(`INSERT INTO clips (id, app_id, vod_id, title, file_path, storage_provider, start_time, end_time, duration_seconds, is_public, visibility, status)
                      OVERRIDING SYSTEM VALUE VALUES (?, 'live', 101, 'c', NULL, 'timeline', 0, 12, 12, 1, 'public', 'ready')`, [id]);
        const obj = await model.createObject({ app_id: 'live', kind: 'clip', visibility: 'public', lifecycle_status: 'ready', mime_type: null, size_bytes: 0,
            legacy_ref: model.legacyRef('live', 'clip', id), metadata: { virtual: true, ...(materialized ? { materialized: true } : {}) } });
        await db.run('UPDATE clips SET object_id = ? WHERE id = ?', [obj, id]);
        return obj;
    };
    const matGone = await timelineClip(301, { materialized: true });
    await timeline(matGone, 3, { gone: [3], endMs: 12000 });
    const matOk = await timelineClip(302, { materialized: true });
    await timeline(matOk, 3, { endMs: 12000 });
    const virtualClip = await timelineClip(303, { materialized: false });

    const AUD = ['openvibe.media', 'openvibe.network'];
    const CLAIMS = {
        admin: { sub: 1, subject_id: `usr_${ids.ulid()}`, username: 'alex', role: 'admin', aud: AUD },
        ana: { sub: 7, subject_id: `usr_${ids.ulid()}`, username: 'ana', role: 'user', aud: AUD },
    };
    const app = express();
    app.use((req, _res, next) => { req.cookies = {}; next(); });
    app.use(express.json());
    const me = createMeRoutes({ auth: { verify: async (t) => CLAIMS[t] || null } });
    app.use('/api/v2/me', me.api);
    app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const call = (p, { token = null, headers = {} } = {}) => new Promise((resolve, reject) => {
        const h = { ...headers };
        if (token) h.authorization = `Bearer ${token}`;
        http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers: h }, (res) => {
            let b = ''; res.on('data', (c) => { b += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { /* */ } resolve({ status: res.statusCode, json, text: b }); });
        }).on('error', reject);
    });
    const live = (q) => call(`/api/v1/live/admin/storage/ops/object?${q}`, { token: 'live-key-opsobject' });
    const counts = async () => JSON.stringify(await db.all(`SELECT (SELECT COUNT(*) FROM media_jobs) AS j, (SELECT COUNT(*) FROM media_timeline) AS t,
        (SELECT string_agg(COALESCE(thumbnail_url, '-') || COALESCE(preview_url, '-'), ',' ORDER BY id) FROM vods) AS v`));
    const before = await counts();

    try {
        await check('everything stored: thumbnail, both preview files and a local timeline whose files are all there', async () => {
            const r = await live(`object_id=${full}`);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json.thumbnail.state, r.json.preview.state, r.json.preview.webm.state], ['present', 'present', 'present']);
            assert.deepStrictEqual([r.json.cmaf.state, r.json.cmaf.segments, r.json.cmaf.local_files.present], ['local_only', 15, 16]);
            assert.deepStrictEqual(r.json.stored, { thumbnail: true, preview: true, cmaf: true });
            assert.deepStrictEqual([r.json.row.kind, r.json.row.id, r.json.bytes.playable], ['vod', 101, true]);
        });
        await check('a playable object whose thumbnail file is gone, with no preview and a missing segment, stores nothing', async () => {
            const r = await live('vod_id=102');
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.object.id, bare);
            assert.strictEqual(r.json.bytes.playable, true, 'its own bytes are verified');
            assert.deepStrictEqual([r.json.thumbnail.state, r.json.thumbnail.url], ['absent', '/t/vod-102-1000.jpg']);
            assert.strictEqual(r.json.preview.state, 'none', 'a public item with no preview yet');
            assert.deepStrictEqual([r.json.cmaf.state, r.json.cmaf.local_files.absent], ['files_missing', 1]);
            assert.deepStrictEqual(r.json.stored, { thumbnail: false, preview: false, cmaf: false });
        });
        await check('a private item expects no preview; a durable timeline that stops early is short', async () => {
            const r = await live(`object_id=${encodeURIComponent(model.legacyRef('live', 'vod', 103))}`);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.preview.state, 'not_expected');
            assert.deepStrictEqual([r.json.cmaf.state, r.json.cmaf.duration_ms, r.json.cmaf.source_duration_ms], ['short', 20000, 600000]);
            assert.strictEqual(r.json.stored.cmaf, false);
        });
        await check('every segment confirmed by its provider is durable; a preview URL with no file is absent', async () => {
            const r = await live(`object_id=${durable}`);
            assert.deepStrictEqual([r.json.cmaf.state, r.json.cmaf.durable_rows], ['durable', 16]);
            assert.deepStrictEqual([r.json.preview.state, r.json.preview.webm.state, r.json.stored.preview], ['absent', 'none', false]);
        });
        await check('nothing made yet: no thumbnail, no timeline', async () => {
            const r = await live(`object_id=${none}`);
            assert.deepStrictEqual([r.json.thumbnail.state, r.json.cmaf.state, r.json.cmaf.segments], ['none', 'none', 0]);
        });
        await check('a materialized clip is judged by its own timeline rows; a virtual clip (no rows) plays its source', async () => {
            let r = await live(`object_id=${matGone}`);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json.cmaf.state, r.json.cmaf.local_files.absent, r.json.stored.cmaf], ['files_missing', 1, false]);
            r = await live('clip_id=302');
            assert.deepStrictEqual([r.json.object.id, r.json.cmaf.state, r.json.cmaf.segments, r.json.stored.cmaf], [matOk, 'local_only', 3, true]);
            r = await live(`object_id=${virtualClip}`);
            assert.deepStrictEqual([r.json.cmaf.state, r.json.stored.cmaf], ['not_applicable', false]);
        });
        await check('a thumbnail that cannot be read for a moment is unknown, not present and not gone', async () => {
            const realStat = fs.statSync;
            const file = path.resolve(path.join(T, 'vod-101-1000.jpg'));
            fs.statSync = function statSync(p, ...rest) {
                if (path.resolve(String(p)) === file) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
                return realStat.call(this, p, ...rest);
            };
            try {
                const r = await live(`object_id=${full}`);
                assert.deepStrictEqual([r.json.thumbnail.state, r.json.stored.thumbnail], ['unknown', false]);
            } finally { fs.statSync = realStat; }
        });
        await check('the app key sees its own tenant only, never acting for a user, and must name an object', async () => {
            assert.strictEqual((await live(`object_id=${other}`)).status, 404, 'another tenant\'s object');
            assert.strictEqual((await live('vod_id=201')).status, 404);
            assert.strictEqual((await live('object_id=med_nope')).status, 404);
            assert.strictEqual((await live('')).status, 400);
            assert.strictEqual((await live('vod_id=x')).status, 400);
            const r = await call(`/api/v1/live/admin/storage/ops/object?object_id=${full}`, { token: 'live-key-opsobject', headers: { 'x-ov-user-id': '5' } });
            assert.strictEqual(r.status, 403);
            assert.strictEqual((await call(`/api/v1/tools/admin/storage/ops/object?object_id=${other}`, { token: 'tools-key-opsobject' })).json.thumbnail.state, 'present');
        });
        await check('Network staff (staff.site.view) read any tenant on /api/v2/me/ops/object; a user is refused', async () => {
            let r = await call(`/api/v2/me/ops/object?object_id=${other}`, { token: 'admin' });
            assert.deepStrictEqual([r.status, r.json.object.app_id], [200, 'tools'], r.text);
            r = await call(`/api/v2/me/ops/object?app=live&object_id=${other}`, { token: 'admin' });
            assert.strictEqual(r.status, 404, '?app narrows it');
            r = await call('/api/v2/me/ops/object?app=live&vod_id=102', { token: 'admin' });
            assert.strictEqual(r.json.cmaf.state, 'files_missing');
            r = await call(`/api/v2/me/ops/object?object_id=${full}`, { token: 'ana' });
            assert.deepStrictEqual([r.status, r.json.code], [403, 'capability.denied']);
            assert.strictEqual((await call(`/api/v2/me/ops/object?object_id=${full}`)).status, 401);
        });
        await check('the report reads only: no job queued, no row or URL changed', async () => {
            assert.strictEqual(await counts(), before);
        });
    } finally {
        server.close();
    }
    if (failed) { console.log(`❌ ${failed} failed`); process.exit(1); }
    console.log('✅ per-object operator report: stored thumbnail, preview and CMAF state from the rows and this disk');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
