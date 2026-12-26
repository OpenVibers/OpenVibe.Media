'use strict';
// GET /api/v1/review-queue (server/objects/review-queue.js): the images the unsafe-image review holds for a
// person, for Network's review inbox.
//   - staff.content.moderate only: signed out 401, a person, a service token or a token for another site refused;
//   - pending and hidden images, oldest wait first, in the inbox's item shape, with the reason in words;
//   - never a quarantine, a cleared, deleted or non-reviewed object, nor an upload that never finished (still
//     uploading, or failed when its reservation expired: no image is stored to review); never a URL, file name,
//     owner or note;
//   - read-only: each item names Vision's operator route as the decider, and that decision clears the item.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-rq-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        OBJECTS_PATH: dir('objects'), THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'https://openvibe.network',
    });
    for (const k of Object.keys(process.env)) if (/^MEDIA_(B2|R2)_/.test(k)) delete process.env[k];
    delete process.env.MEDIA_DRILL;

    const { ids } = require('openvibe-contracts');
    const express = require('express');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const review = require('../server/objects/review');
    const reviewQueue = require('../server/objects/review-queue');
    const namespaces = require('../server/objects/namespaces');

    await db.initDb();
    await db.upsertApp({ app_id: 'live', name: 'OpenVibe.Live', api_key: 'live-key' });
    await db.ensureRootNamespace(await db.getApp('live'));
    const OWNER = `usr_${ids.ulid()}`;
    const make = async (o) => await model.createObject({
        app_id: 'live', kind: 'file', visibility: 'public', lifecycle_status: 'ready', mime_type: 'image/png', size_bytes: 10,
        owner_subject: OWNER, metadata: { filename: 'SECRET-FILENAME.png' }, ...o,
    });
    const mark = async (id, status, category, at, created) => await db.run(
        'UPDATE media_objects SET review_status = ?, review_category = ?, reviewed_at = ?::timestamptz, created_at = ? WHERE id = ?',
        [status, category, at, created, id]);

    const pending = await make({});
    await mark(pending, 'pending', null, null, '2026-12-20 10:00:00');
    const hidden = await make({ mime_type: 'image/jpeg' });
    await mark(hidden, 'hidden', 'sex_acts', '2026-12-19T08:00:00Z', '2026-12-01 09:00:00');
    const quarantined = await make({});
    await mark(quarantined, 'quarantined', 'minor_sexual', '2026-12-10T08:00:00Z', '2026-12-10 07:00:00');
    const clear = await make({});
    await mark(clear, 'clear', 'fine', '2026-12-10T08:00:00Z', '2026-12-10 07:00:00');
    const gone = await make({ lifecycle_status: 'deleted' });
    await mark(gone, 'hidden', 'sex_acts', '2026-12-09T08:00:00Z', '2026-12-09 07:00:00');
    const plain = await make({ visibility: 'private', mime_type: 'text/plain' });
    // A visible upload is marked pending at init (objects/routes.js), before any byte is stored. One that is never
    // completed is failed by the hourly sweep, its bytes deleted, and stays pending: there is no image to review.
    const expired = await make({ lifecycle_status: 'uploading' });
    await mark(expired, 'pending', null, null, '2026-11-01 07:00:00');
    await namespaces.reserve(await model.getObject(expired), 10, { hours: -1 });
    await namespaces.expireReservations();
    const expiredRow = await model.getObject(expired);
    assert.deepStrictEqual([expiredRow.lifecycle_status, expiredRow.review_status], ['failed', 'pending'], 'the sweep fails the upload and leaves it pending');
    // A video still uploading is pending too until its complete clears it (only images are reviewed).
    const inflight = await make({ lifecycle_status: 'uploading', mime_type: 'video/mp4' });
    await mark(inflight, 'pending', null, null, '2026-11-02 07:00:00');

    const AUD = ['openvibe.media', 'openvibe.network'];
    const CLAIMS = {
        person: { sub: 7, subject_id: `usr_${ids.ulid()}`, role: 'user', aud: AUD },
        mod: { sub: 2, subject_id: `usr_${ids.ulid()}`, role: 'global_mod', aud: AUD },
        admin: { sub: 1, subject_id: `usr_${ids.ulid()}`, role: 'admin', aud: AUD },
        adminLiveOnly: { sub: 1, subject_id: `usr_${ids.ulid()}`, role: 'admin', aud: ['openvibe.live'] },
        service: { sub: 'svc:vision', subject_id: `usr_${ids.ulid()}`, role: 'admin', aud: AUD, actor_type: 'service' },
    };
    const app = express();
    app.use((req, _res, next) => { req.cookies = {}; next(); });
    app.use('/api/v1/review-queue', reviewQueue.router({ auth: { verify: async (t) => CLAIMS[t] || null } }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (token) => {
        const res = await fetch(`${base}/api/v1/review-queue`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* */ }
        return { status: res.status, text, json, headers: res.headers };
    };

    try {
        // ── Who may read it ──
        assert.strictEqual((await get(null)).status, 401, 'signed out');
        let r = await get('person');
        assert.deepStrictEqual([r.status, r.json.code], [403, 'review.forbidden'], 'a person without the staff capability');
        assert.ok(!r.text.includes(pending) && !r.text.includes(hidden));
        assert.strictEqual((await get('service')).status, 401, 'a service token is not a person');
        assert.strictEqual((await get('adminLiveOnly')).status, 401, 'a token for another site');
        assert.strictEqual((await get('mod')).status, 200, 'a global moderator holds staff.content.moderate');
        console.log('✅ staff.content.moderate only: signed out, people, service tokens and other sites refused');

        // ── What it lists ──
        r = await get('admin');
        assert.strictEqual(r.status, 200, r.text);
        assert.match(String(r.headers.get('cache-control')), /private/);
        assert.match(String(r.headers.get('cache-control')), /no-store/);
        assert.strictEqual(r.json.site, 'media');
        assert.deepStrictEqual(r.json.items.map((i) => i.id), [hidden, pending], 'oldest wait first: hidden since the 19th, pending since the 20th');
        assert.deepStrictEqual(r.json.counts, { pending: 1, hidden: 1 });
        assert.strictEqual(r.json.more, false);
        const [h, p] = r.json.items;
        assert.deepStrictEqual([h.site, h.kind, h.app, h.state, h.createdAt], ['media', 'media_image', 'live', 'hidden', '2026-12-19T08:00:00.000Z']);
        assert.deepStrictEqual([p.state, p.createdAt], ['pending', '2026-12-20T10:00:00.000Z']);
        assert.strictEqual(h.title, `JPEG image ${hidden}`);
        assert.ok(h.reasons[0].code === 'review_hidden_sex_acts' && /made private/.test(h.reasons[0].text));
        assert.ok(p.reasons[0].code === 'review_pending' && /not answered/.test(p.reasons[0].text));
        for (const id of [expired, inflight]) assert.ok(!r.text.includes(id), `${id}: an upload that never finished holds no image for a person`);
        for (const id of [quarantined, clear, gone, plain]) assert.ok(!r.text.includes(id), `${id} is not waiting for a person here`);
        for (const secret of ['SECRET-FILENAME', OWNER, 'https://', '/o/']) assert.ok(!r.text.includes(secret), `no ${secret}`);
        assert.ok(r.json.items.every((i) => i.url === null && i.editUrl === null), 'no link to the image');
        console.log('✅ pending and hidden images, oldest first, reasons in words; no quarantine, URL, file name or owner');

        // ── The decision stays the source's ──
        assert.strictEqual(h.review.decided_by, 'OpenVibe.Vision');
        assert.strictEqual(h.review.path, `/api/v2/live/objects/${hidden}/review-decision`);
        await review.applyCategory(await model.getObject(hidden), 'fine', null, { by: 'svc:vision' });
        r = await get('admin');
        assert.deepStrictEqual(r.json.items.map((i) => i.id), [pending], 'the operator decision clears the item');
        assert.deepStrictEqual(r.json.counts, { pending: 1, hidden: 0 });
        assert.ok(fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8')
            .indexOf("app.use('/api/v1/review-queue'") < fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8').indexOf("app.use('/api/v1/:app/"),
        'mounted ahead of the tenant routes');
        console.log('✅ read-only: Vision\'s operator route decides, and its decision clears the item');
        console.log('review-queue: all checks passed');
    } finally {
        server.close();
        try { await db.close(); } catch { /* */ }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
