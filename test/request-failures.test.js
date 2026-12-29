'use strict';
// A failed step answers, and the service keeps serving. A database read that fails on a person's object page (the
// page and GET /api/v2/me/objects/:id), in the operator report and recompute (API and page), or inside an object
// request (read, restore, download, content upload) is answered 500: a problem for the API, an error page for a page.
// No request is left without an answer, no rejection goes unhandled, and the next request is served as usual.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-failures-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), ASSETS_PATH: dir('assets'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'https://openvibe.network', MEDIA_JOBS_ENABLED: '0',
        MEDIA_UPLOAD_MIN_FREE_MB: '0',
    });
    for (const k of ['EVENTS_URL', 'MEDIA_B2_ENDPOINT', 'MEDIA_R2_ENDPOINT', 'MEDIA_DRILL']) process.env[k] = '';

    const unhandled = [];
    process.on('unhandledRejection', (err) => { unhandled.push(err && err.message); });

    const express = require('express');
    const { ids } = require('openvibe-contracts');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const explorer = require('../server/me/explorer');
    const ops = require('../server/me/ops');
    const sounds = require('../server/sounds/routes');
    const objectRoutes = require('../server/objects/routes');
    const { createMeRoutes } = require('../server/me/routes');

    await db.upsertApp({ app_id: 'live', name: 'OpenVibe.Live', api_key: 'live-key' });
    await db.ensureRootNamespace(await db.getApp('live'));
    const ANA = `usr_${ids.ulid()}`;
    const make = async (o) => await model.createObject({ app_id: 'live', kind: 'file', visibility: 'private', lifecycle_status: 'ready', mime_type: 'text/plain', size_bytes: 5, owner_subject: ANA, metadata: { filename: 'a.txt' }, ...o });
    const ready = await make();
    const gone = await model.softDelete(await model.getObject(await make()), { by: 'app:live' });
    const uploading = await make({ lifecycle_status: 'uploading' });

    const AUD = ['openvibe.media'];
    const CLAIMS = {
        ana: { sub: 7, subject_id: ANA, username: 'ana', role: 'user', aud: AUD },
        staff: { sub: 1, subject_id: `usr_${ids.ulid()}`, username: 'alex', role: 'admin', aud: AUD },
    };
    const me = createMeRoutes({ auth: { verify: async (t) => CLAIMS[t] || null } });
    const app = express();
    app.use((req, _res, next) => { req.cookies = {}; next(); });
    app.put('/api/v2/:app/objects/:id/content', ...objectRoutes.contentHandlers);
    app.use(express.json());
    app.use('/api/v2/me', me.api);
    app.use('/me', me.pages);
    app.use('/api/v2/:app/objects', objectRoutes);
    app.use(require('../server/not-found').notFound);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { token = null, headers = {}, body } = {}) => {
        const h = { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) };
        if (body !== undefined && typeof body !== 'string') { h['content-type'] = 'application/json'; body = JSON.stringify(body); }
        const r = await fetch(base + p, { method, headers: h, body, redirect: 'manual', signal: AbortSignal.timeout(5000) });
        const text = await r.text();
        let json = null; try { json = JSON.parse(text); } catch { /* a page */ }
        return { status: r.status, text, json };
    };
    /** `obj[name]` rejects as a lost database connection would, for one call. */
    const failOnce = (obj, name) => {
        const real = obj[name];
        obj[name] = async () => { obj[name] = real; throw new Error('connection terminated unexpectedly'); };
    };
    const quiet = console.error;
    console.error = () => {};
    let passed = 0;
    const check = async (name, fn) => {
        try { await fn(); } catch (err) { console.error = quiet; throw new Error(`${name}: ${err.message}`); }
        assert.deepStrictEqual(unhandled, [], `${name}: no rejection goes unhandled`);
        passed++;
    };
    try {
        await check('a person\'s object answers a 500 problem when its read fails, then answers again', async () => {
            failOnce(explorer, 'detail');
            const r = await call('GET', `/api/v2/me/objects/${ready}`, { token: 'ana' });
            assert.deepStrictEqual([r.status, r.json && r.json.code], [500, 'media.me.detail_failed'], r.text);
            assert.ok(!r.text.includes('connection terminated'), 'the database error stays in the log');
            assert.strictEqual((await call('GET', `/api/v2/me/objects/${ready}`, { token: 'ana' })).status, 200);
        });

        await check('a person\'s object page shows an error page when its read fails', async () => {
            failOnce(explorer, 'detail');
            const r = await call('GET', `/me/objects/${ready}`, { token: 'ana' });
            assert.strictEqual(r.status, 500);
            assert.ok(r.text.includes('could not be loaded') && r.text.includes(`href="/me/objects/${ready}"`), 'it offers the page again');
            assert.strictEqual((await call('GET', `/me/objects/${ready}`, { token: 'ana' })).status, 200);
        });

        await check('the operator report and recompute answer 500 when they fail, on the API and the page', async () => {
            failOnce(ops, 'recompute');
            const api = await call('POST', '/api/v2/me/ops/recompute', { token: 'staff' });
            assert.deepStrictEqual([api.status, api.json && api.json.code], [500, 'media.ops.recompute_failed'], api.text);
            failOnce(ops, 'report');
            const page = await call('GET', '/me/ops', { token: 'staff' });
            assert.ok(page.status === 500 && page.text.includes('could not be loaded'), page.text.slice(0, 200));
            failOnce(ops, 'recompute');
            const form = await call('POST', '/me/ops/recompute', { token: 'staff' });
            assert.ok(form.status === 500 && form.text.includes('could not be loaded'), form.text.slice(0, 200));
            assert.strictEqual((await call('GET', '/me/ops', { token: 'staff' })).status, 200);
        });

        await check('restoring a deleted object answers a 500 problem when a read or the sounds check fails, and nothing changes', async () => {
            const key = { authorization: 'Bearer live-key' };
            failOnce(sounds, 'renderRefused');
            let r = await call('POST', `/api/v2/live/objects/${gone.id}/restore`, { headers: key, body: {} });
            assert.deepStrictEqual([r.status, r.json && r.json.code], [500, 'media.object.request_failed'], r.text);
            failOnce(model, 'resolveObject');
            r = await call('POST', `/api/v2/live/objects/${gone.id}/restore`, { headers: key, body: {} });
            assert.deepStrictEqual([r.status, r.json && r.json.code], [500, 'media.object.request_failed'], r.text);
            assert.strictEqual((await model.getObject(gone.id)).lifecycle_status, 'deleted', 'a failed restore leaves it deleted');
            r = await call('POST', `/api/v2/live/objects/${gone.id}/restore`, { headers: key, body: {} });
            assert.strictEqual(r.status, 200, r.text);
            assert.notStrictEqual((await model.getObject(gone.id)).lifecycle_status, 'deleted');
        });

        await check('reading, downloading and uploading an object answer a 500 problem when a read fails', async () => {
            const key = { authorization: 'Bearer live-key' };
            failOnce(model, 'resolveObject');
            let r = await call('GET', `/api/v2/live/objects/${ready}`, { headers: key });
            assert.deepStrictEqual([r.status, r.json && r.json.code], [500, 'media.object.request_failed'], r.text);
            failOnce(model, 'resolveObject');
            r = await call('GET', `/api/v2/live/objects/${ready}/download?format=json`, { headers: key });
            assert.deepStrictEqual([r.status, r.json && r.json.code], [500, 'media.object.request_failed'], r.text);
            failOnce(model, 'resolveObject');
            r = await call('PUT', `/api/v2/live/objects/${uploading}/content`, { headers: { ...key, 'content-type': 'text/plain' }, body: 'hello' });
            assert.deepStrictEqual([r.status, r.json && r.json.code], [500, 'media.object.request_failed'], r.text);
            assert.strictEqual((await call('GET', `/api/v2/live/objects/${ready}`, { headers: key })).status, 200);
        });
    } finally {
        console.error = quiet;
        server.close();
    }
    console.log(`request failures: ${passed} checks passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
