'use strict';
// POST /api/v1/:app/vods/:id/sprite (server/vod/stills-sprite.js): a finished recording's hover pictures from the stills
// its app already took (Live #2081 sends them), so Media does not decode the recording again. Real small JPEGs, made
// with sharp. What this proves:
//   - the right sheets are stored as the recording's `sprite` variant (sprite_sheets, each tile's at_ms), the frames
//     index serves those times as sent, and object.sprite then skips the decode;
//   - a sheet of the wrong size, too many sheets, times going back: 400, one sentence, nothing stored;
//   - another app's recording, or a call acting for a user: 404; not finished yet: 409 with Retry-After;
//   - the same request twice stores once; a sprite Media decoded itself, or one with more tiles, is never replaced;
//   - a private recording's pictures stay private (404 to anyone else, as a missing id).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-stills-sprite-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_PUBLIC_URL: 'https://media.fixture.test',
        MEDIA_JOBS_ENABLED: '0', MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_UPLOAD_MIN_FREE_MB: '0',
    });
    delete process.env.MEDIA_TIMELINE_ENABLED;

    const express = require('express');
    const sharp = require('sharp');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const { createRoutes } = require('../server/timelines/routes');
    const { createTimelineService } = require('../server/timelines/service');
    const { createStore } = require('../server/timelines/store');
    const sprites = require('../server/timelines/sprite-frames');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key-stills' });
    await db.upsertApp({ app_id: 'other', api_key: 'other-key-stills' });
    const LIVE = 'live-key-stills';

    let nextId = 1;
    async function recording({ app = 'live', visibility = 'public', duration = 300, recordingNow = false, lifecycle = 'ready' } = {}) {
        const objectId = await model.createObject({ app_id: app, kind: 'vod', visibility, lifecycle_status: lifecycle,
            mime_type: 'video/mp4', owner_subject: 'user:fixture', owner_user_id: 5, metadata: {} });
        const id = nextId++;
        await db.run(`INSERT INTO vods (id, app_id, user_id, title, file_path, file_size, duration_seconds, visibility, is_public, storage_provider,
                      is_recording, object_id) OVERRIDING SYSTEM VALUE VALUES (?, ?, 5, 't', ?, 100, ?, ?, ?, 'local', ?, ?)`,
        [id, app, path.join(process.env.VOD_PATH, `${id}.mp4`), duration, visibility, visibility === 'public' ? 1 : 0, recordingNow ? 1 : 0, objectId]);
        return { id, objectId };
    }
    // A real sheet: cols × 160 by rows × 90, a JPEG (or PNG) with some colour in it.
    const image = (w, h, format = 'jpeg') => sharp({ create: { width: w, height: h, channels: 3, background: { r: 40, g: 90, b: 160 } } })[format]().toBuffer();
    // Live's own shape: sheets of 4 × 3, the last one shorter; stills ~40 s apart, not evenly.
    const AT = [5000, 41000, 83000, 120000, 161000, 199000, 236000, 255000, 280000];
    const LAYOUT = { version: 1, tile_w: 160, tile_h: 90, duration_ms: 300000, sheets: [
        { cols: 4, rows: 2, tiles: AT.slice(0, 8).map((at_ms, index) => ({ index, at_ms })) },
        { cols: 4, rows: 1, tiles: [{ index: 0, at_ms: AT[8] }] },
    ] };
    const RIGHT = async () => [await image(640, 180), await image(640, 90, 'png')];

    const app = express();
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    const service = createTimelineService({ store: createStore(), publisher: { bytes: async () => null, tiers: async () => [] },
        config: { enabled: false, publicUrl: 'https://media.fixture.test', vodRoot: process.env.VOD_PATH } });
    app.use(createRoutes({ service, enabled: false, sprites }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    const send = async (vodId, { layout = LAYOUT, sheets, key = LIVE, appId = 'live', headers = {} } = {}) => {
        const form = new FormData();
        form.append('layout', typeof layout === 'string' ? layout : JSON.stringify(layout));
        for (const [i, b] of (sheets || await RIGHT()).entries()) form.append('sheet', new Blob([b], { type: 'image/jpeg' }), `sheet-${i}.jpg`);
        const r = await fetch(`${base}/api/v1/${appId}/vods/${vodId}/sprite`, { method: 'POST', body: form, headers: { authorization: `Bearer ${key}`, ...headers } });
        return { status: r.status, retryAfter: r.headers.get('retry-after'), json: await r.json() };
    };
    const assets = async () => Number((await db.get("SELECT COUNT(*) AS n FROM media_objects WHERE kind = 'asset'")).n);
    const index = async (objectId, headers = {}) => {
        const r = await fetch(`${base}/v1/timelines/${objectId}`, { headers });
        return { status: r.status, json: await r.json() };
    };

    let failed = 0;
    const check = async (label, fn) => {
        try { await fn(); console.log(`  ✓ ${label}`); } catch (err) { failed++; console.log(`  ✗ ${label}\n    ${err.stack}`); }
    };

    await check('right: stored as the sprite variant with sprite_sheets and every tile\'s at_ms; the index serves those times; no decode after', async () => {
        const v = await recording();
        const before = await assets();
        const r = await send(v.id);
        assert.equal(r.status, 201, JSON.stringify(r.json));
        assert.deepEqual([r.json.stored, r.json.sheets, r.json.tiles], [true, 2, 9]);
        assert.equal(await assets(), before + 2, 'two sheets, two private assets');
        const variant = await model.getVariant(v.objectId, 'sprite');
        const sheet = await model.getObject(variant.derived_object_id);
        assert.equal(sheet.visibility, 'private');
        const meta = model.parseJson(sheet.metadata, {});
        assert.equal(meta.sprite.source, 'stills');
        assert.deepEqual(meta.sprite.sheets.flatMap((s) => s.tiles.map((t) => t.at_ms)), AT);
        assert.equal(meta.sprite_sheets.length, 1);
        assert.equal(meta.sprite_sheets[0].first, 8);
        const f = (await index(v.objectId)).json.frames;
        assert.equal(f.status, 'ready');
        assert.deepEqual(f.sheets.map((s) => [s.from_ms, s.to_ms, s.cols, s.rows]), [[0, 280000, 4, 2], [280000, 300000, 4, 1]]);
        assert.deepEqual(f.sheets.flatMap((s) => s.tiles.map((t) => t.at_ms)), AT, 'the times as sent, not worked out');
        assert.equal(f.max_distance_ms, 21000, 'half the widest gap between two stills');
        // Each sheet was encoded again: a JPEG of the layout's size, whatever came in.
        for (const s of f.sheets) {
            const res = await fetch(base + s.url);
            assert.equal(res.status, 200);
            const m = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
            assert.deepEqual([m.format, m.width, m.height], ['jpeg', s.cols * 160, s.rows * 90]);
        }
        const job = { id: 'mjob_01JZZZZZZZZZZZZZZZZZZZZZZZ', type: 'object.sprite', app_id: 'live', object_id: v.objectId, params: {}, created_by: 'app:live' };
        const out = await require('../server/jobs/previews').sprite.run(job, { checkpoint: null, signal: new AbortController().signal });
        assert.deepEqual([out.skipped, out.reason], [true, 'has_stills'], 'object.sprite reads no byte of the recording');
    });

    await check('wrong size: 400, one sentence, nothing stored', async () => {
        const v = await recording();
        const before = await assets();
        const r = await send(v.id, { sheets: [await image(600, 180), await image(640, 90)] });
        assert.equal(r.status, 400);
        assert.equal(r.json.error, 'Sheet 1 must be 640 by 180 pixels, as its layout says.');
        assert.equal(await assets(), before);
        assert.equal(await model.getVariant(v.objectId, 'sprite'), undefined);
        const notImage = await send(v.id, { sheets: [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="180"/>'), await image(640, 90)] });
        assert.equal(notImage.status, 400);
        assert.equal(notImage.json.error, 'Sheet 1 is not a JPEG, PNG or WebP image.');
    });

    await check('too many: 49 sheets, or one over 512 KB, are 400 and nothing stored', async () => {
        const v = await recording();
        const before = await assets();
        const one = await image(160, 90);
        const many = { ...LAYOUT, sheets: Array.from({ length: 49 }, (_, k) => ({ cols: 1, rows: 1, tiles: [{ index: 0, at_ms: k * 1000 }] })) };
        const r = await send(v.id, { layout: many, sheets: Array(49).fill(one) });
        assert.equal(r.status, 400);
        assert.equal(r.json.error, 'Send one layout field and at most 48 sheets.');
        const big = await send(v.id, { sheets: [Buffer.alloc(513 * 1024, 1), await image(640, 90)] });
        assert.equal(big.status, 400);
        assert.equal(big.json.error, 'Each sheet may be at most 512 KB.');
        assert.equal(await assets(), before);
    });

    await check('a layout with times going back, or past the recording\'s end: 400, nothing stored', async () => {
        const v = await recording();
        const before = await assets();
        const back = JSON.parse(JSON.stringify(LAYOUT));
        back.sheets[1].tiles[0].at_ms = 250000;
        const r = await send(v.id, { layout: back });
        assert.equal(r.status, 400);
        assert.equal(r.json.error, 'Tile times must be whole milliseconds that rise from tile to tile.');
        const late = JSON.parse(JSON.stringify(LAYOUT));
        late.sheets[1].tiles[0].at_ms = 300001;
        assert.equal((await send(v.id, { layout: late })).json.error, 'Every tile time must be within the recording.');
        const outside = JSON.parse(JSON.stringify(LAYOUT));
        outside.sheets[1].tiles[0].index = 4;
        assert.equal((await send(v.id, { layout: outside })).json.error, 'Every tile index must be inside its sheet and used once.');
        assert.equal(await assets(), before);
        // The nearest valid one: the last still at the recording's very end is taken.
        const edge = JSON.parse(JSON.stringify(LAYOUT));
        edge.sheets[1].tiles[0].at_ms = 300000;
        assert.equal((await send(v.id, { layout: edge })).status, 201);
    });

    await check('another app\'s recording, or a call acting for a user: 404; not finished: 409 with Retry-After', async () => {
        const theirs = await recording({ app: 'other' });
        const r = await send(theirs.id);
        assert.deepEqual([r.status, r.json.error], [404, 'VOD not found']);
        assert.equal((await send(theirs.id, { key: 'other-key-stills' })).status, 403, 'another app\'s key on Live\'s path');
        assert.equal(await model.getVariant(theirs.objectId, 'sprite'), undefined);
        const mine = await recording();
        assert.equal((await send(mine.id, { headers: { 'x-ov-user-id': '5' } })).status, 404, 'only the app\'s own credentials');
        const busy = await recording({ recordingNow: true });
        const b = await send(busy.id);
        assert.deepEqual([b.status, b.retryAfter], [409, '60']);
        const processing = await recording({ lifecycle: 'processing' });
        assert.equal((await send(processing.id)).status, 409);
    });

    await check('twice: stored once; a sprite with more tiles, or one Media decoded, is never replaced', async () => {
        const v = await recording();
        assert.equal((await send(v.id)).status, 201);
        const after = await assets();
        const variant = await model.getVariant(v.objectId, 'sprite');
        const again = await send(v.id);
        assert.deepEqual([again.status, again.json.stored], [200, false]);
        assert.equal(await assets(), after);
        assert.equal((await model.getVariant(v.objectId, 'sprite')).derived_object_id, variant.derived_object_id);
        // At once, too: one is stored, the other changes nothing.
        const w = await recording();
        const both = await Promise.all([send(w.id), send(w.id)]);
        assert.deepEqual(both.map((x) => x.status).sort(), [200, 201]);
        // Fewer tiles than the stored stills: unchanged.
        const fewer = { ...LAYOUT, sheets: [LAYOUT.sheets[0]] };
        assert.equal((await send(v.id, { layout: fewer, sheets: [await image(640, 180)] })).status, 200);
        // Media's own sprite stays.
        const own = await recording();
        const mine = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'private', lifecycle_status: 'ready', mime_type: 'image/jpeg',
            metadata: { sprite: { count: 60, interval_seconds: 5, columns: 10, rows: 6, tile_width: 160, tile_height: 90 } } });
        await model.setVariant(own.objectId, 'sprite', mine);
        const kept = await send(own.id);
        assert.deepEqual([kept.status, kept.json.reason], [200, 'has_own_sprite']);
        assert.equal((await model.getVariant(own.objectId, 'sprite')).derived_object_id, mine);
    });

    await check('a private recording: stored, its pictures open to its app and 404 to anyone else', async () => {
        const v = await recording({ visibility: 'private' });
        assert.equal((await send(v.id)).status, 201);
        const anon = await index(v.objectId);
        assert.equal(anon.status, 404);
        const owner = await index(v.objectId, { authorization: `Bearer ${LIVE}` });
        assert.equal(owner.status, 200);
        assert.equal(owner.json.frames.status, 'ready');
        const sheetUrl = owner.json.frames.sheets[0].url;
        assert.equal((await fetch(base + sheetUrl)).status, 404, 'the sheet too');
        assert.equal((await fetch(base + sheetUrl, { headers: { authorization: `Bearer ${LIVE}` } })).status, 200);
    });

    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
