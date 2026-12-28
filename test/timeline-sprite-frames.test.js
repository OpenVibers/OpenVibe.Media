'use strict';
// The seek bar's hover pictures without the live timeline service (the owner, 12-27): with MEDIA_TIMELINE_ENABLED
// off, GET /v1/timelines/<med_ id> answered 404 for every watch page. A finished recording or clip now answers the
// frames index the players read, from its sprite variant, and its sheet under /sheets/<content name>; without a sheet
// it answers "pending" (200). Access is the watch page's, asked on every read: private, Specific people and sandbox
// open only to their owner (here the owning app's key), refusals look like a missing id, and only public answers may
// be cached. Every other timeline path stays 404 while the service is off.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-timeline-sprite-frames-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_PUBLIC_URL: 'https://media.fixture.test',
        MEDIA_JOBS_ENABLED: '0', MEDIA_INVARIANT_SCAN_HOURS: '0',
        OV_NETWORK_URL: 'https://openvibe.network', OV_NETWORK_INTERNAL_URL: 'https://openvibe.network',
        MEDIA_CLOUDFLARE_PURGE_TOKEN: 'cf-test-token', MEDIA_CLOUDFLARE_ZONE_ID: 'zone-test',
    });
    delete process.env.OV_OAUTH_CLIENT_SECRET;
    delete process.env.MEDIA_TIMELINE_ENABLED;

    const express = require('express');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const { createRoutes } = require('../server/timelines/routes');
    const { createTimelineService } = require('../server/timelines/service');
    const { createStore } = require('../server/timelines/store');
    const sprites = require('../server/timelines/sprite-frames');
    const sharingLib = require('../server/sharing');
    const { ids } = require('openvibe-contracts');

    // Signed-in viewers carry a real Network token, verified the way the watch page verifies it.
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    require('../server/auth')._setNetworkPublicKeyForTests(keys.publicKey.export({ type: 'spki', format: 'pem' }));
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const signIn = (subject) => {
        const t = Math.floor(Date.now() / 1000);
        const input = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ sub: 1, subject_id: subject, username: 'someone', role: 'user',
            iss: 'https://openvibe.network', aud: ['openvibe.network', 'openvibe.media'], iat: t, exp: t + 600 })}`;
        return { authorization: `Bearer ${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), keys.privateKey).toString('base64url')}` };
    };
    const STRANGER = ids.newId('user');
    const FRIEND = ids.newId('user');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key-sprites' });
    await db.upsertApp({ app_id: 'sbx', api_key: 'sbx-key-sprites' });
    await db.run("UPDATE apps SET env = 'sandbox' WHERE app_id = 'sbx'");
    const LIVE = { authorization: 'Bearer live-key-sprites' };

    let nextId = 1;
    async function item(kind, { visibility = 'public', app = 'live', recording = false, review = null, duration = 72 } = {}) {
        const objectId = await model.createObject({ app_id: app, kind, visibility: visibility === 'unlisted' ? 'unlisted' : visibility,
            lifecycle_status: 'ready', mime_type: 'video/mp4', owner_subject: 'user:fixture', owner_user_id: 5, metadata: {} });
        if (review) await db.run('UPDATE media_objects SET review_status = ? WHERE id = ?', [review, objectId]);
        const id = nextId++;
        if (kind === 'vod') {
            await db.run(`INSERT INTO vods (id, app_id, user_id, title, file_path, file_size, duration_seconds, visibility, is_public, storage_provider,
                          is_recording, object_id) OVERRIDING SYSTEM VALUE VALUES (?, ?, 5, 't', ?, 100, ?, ?, ?, 'local', ?, ?)`,
            [id, app, path.join(process.env.VOD_PATH, `${id}.mp4`), duration, visibility, visibility === 'public' ? 1 : 0, recording ? 1 : 0, objectId]);
        } else {
            await db.run(`INSERT INTO clips (id, app_id, user_id, title, file_path, duration_seconds, visibility, status, object_id)
                          OVERRIDING SYSTEM VALUE VALUES (?, ?, 5, 'c', ?, ?, ?, 'ready', ?)`,
            [id, app, path.join(process.env.CLIPS_PATH, `${id}.mp4`), duration, visibility, objectId]);
        }
        return { id, objectId };
    }
    const LAYOUT = { count: 12, interval_seconds: 6, columns: 4, rows: 3, tile_width: 160, tile_height: 90, black_tiles: [2] };
    async function giveSprite(objectId, bytes = Buffer.from(`sheet of ${objectId}`), layout = LAYOUT) {
        const file = path.join(tmp, `sprite-${objectId}-${bytes.length}.jpg`);
        fs.writeFileSync(file, bytes);
        const variantId = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'private', lifecycle_status: 'ready',
            mime_type: 'image/jpeg', size_bytes: bytes.length, owner_subject: 'user:fixture', owner_user_id: 5,
            metadata: { sprite: layout, source_duration_seconds: layout.count * layout.interval_seconds } });
        await model.upsertLocation(variantId, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length });
        await model.setVariant(objectId, 'sprite', variantId);
        return bytes;
    }

    // Shares: the real share store (the SDK's canView, which grants a public or link audience to everybody), with a
    // failing lookup on demand.
    const real = sharingLib.createSharing({ db: db.getDb(), config: require('../server/config'), log: console,
        networkJson: async () => { throw Object.assign(new Error('no Network here'), { status: 404 }); } });
    let shareFails = false;
    const sharing = Object.assign(Object.create(real), {
        shareOf: async (kind, id) => { if (shareFails) throw new Error('db down'); return await real.shareOf(kind, id); },
    });
    const setShare = async (kind, id, audience) => {
        await real.register(kind, id, 'private');
        await db.run("UPDATE shares SET audience = ? WHERE service = 'media' AND kind = ? AND resource_id = ?", [audience, kind, String(id)]);
    };
    const addMember = async (kind, id, subject) => {
        await db.run(`INSERT INTO share_members (service, kind, resource_id, subject, role, added_by, added_at)
                      VALUES ('media', ?, ?, ?::jsonb, 'viewer', ?::jsonb, now())`,
        [kind, String(id), JSON.stringify({ type: 'user', id: subject }), JSON.stringify({ type: 'service', id: 'media' })]);
    };
    const listen = async (routes) => {
        const app = express();
        app.locals.sharing = sharing;
        app.use(routes);
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        return { server, base: `http://127.0.0.1:${server.address().port}` };
    };
    const offService = createTimelineService({ store: createStore(), publisher: { bytes: async () => null, tiers: async () => [] },
        config: { enabled: false, publicUrl: 'https://media.fixture.test', vodRoot: process.env.VOD_PATH } });
    const off = await listen(createRoutes({ service: offService, enabled: false, sprites }));
    // The watch pages themselves, to compare with: the real public routes over the same shares.
    const watch = await listen(express.Router().use('/', require('../server/public/routes')));
    const pageOf = async (kind, id, headers = {}) => {
        const r = await fetch(`${watch.base}/${kind === 'vod' ? 'v' : 'c'}/${id}`, { redirect: 'manual', headers: { accept: 'text/html,*/*', 'sec-fetch-mode': 'navigate', ...headers } });
        await r.arrayBuffer();
        return r.status;
    };
    const get = async (p, headers = {}, base = off.base) => {
        const r = await fetch(base + p, { headers: { origin: 'https://openvibe.video', ...headers } });
        const buf = Buffer.from(await r.arrayBuffer());
        let json = null;
        try { json = JSON.parse(buf.toString()); } catch { /* bytes */ }
        return { status: r.status, cache: r.headers.get('cache-control'), acao: r.headers.get('access-control-allow-origin'),
            type: r.headers.get('content-type'), corp: r.headers.get('cross-origin-resource-policy'), buf, json };
    };

    let failed = 0;
    const check = async (label, fn) => {
        try { await fn(); console.log(`  ✓ ${label}`); } catch (err) { failed++; console.log(`  ✗ ${label}\n    ${err.stack}`); }
    };
    const missing = await get('/v1/timelines/med_00000000000000000000000000');
    const sameAsMissing = (r, label) => {
        assert.equal(r.status, 404, `${label}: 404`);
        assert.deepEqual(r.json, missing.json, `${label}: the answer a missing id gets`);
        assert.equal(r.cache, 'private, no-store', `${label}: never cached`);
    };
    const sheetOf = (r) => new URL(r.json.frames.sheets[0].url, 'https://media.fixture.test').pathname;

    await check('public recording: the frames index from its sprite, a minute in a shared cache, its sheet under its content name', async () => {
        const v = await item('vod');
        const bytes = await giveSprite(v.objectId);
        const r = await get(`/v1/timelines/${v.objectId}`);
        assert.equal(r.status, 200);
        assert.equal(r.cache, 'public, max-age=60');
        assert.equal(r.acao, '*', 'openvibe.video reads it from another origin');
        const f = r.json.frames;
        assert.equal(f.status, 'ready');
        assert.deepEqual(f.recent, []);
        assert.equal(f.max_distance_ms, 2999, 'with tile 2 missing: under half an interval, so its [12, 18) s is out of reach');
        assert.equal(r.json.ranges, undefined, 'no ranges: the page paints the whole video');
        const sh = f.sheets[0];
        assert.match(sh.url, new RegExp(`^/v1/timelines/${v.objectId}/sheets/[a-f0-9]{16}\\.jpg$`));
        assert.deepEqual([sh.from_ms, sh.to_ms, sh.cols, sh.rows, sh.tile_w, sh.tile_h], [0, 72000, 4, 3, 160, 90]);
        assert.equal(sh.tiles.length, 22, 'the black (gap) tile is left out; the others listed at both ends of the reach');
        assert.ok(!sh.tiles.some((t) => t.index === 2));
        assert.deepEqual(sh.tiles.slice(0, 4), [{ index: 0, at_ms: 2999 }, { index: 0, at_ms: 3000 }, { index: 1, at_ms: 8999 }, { index: 1, at_ms: 9000 }],
            'each tile beside its interval\'s middle, where it was taken');
        assert.deepEqual(sh.tiles[4], { index: 3, at_ms: 20999 });
        const s = await get(sheetOf(r));
        assert.equal(s.status, 200);
        assert.deepEqual(s.buf, bytes);
        assert.equal(s.type, 'image/jpeg');
        assert.equal(s.cache, 'public, max-age=300', 'five minutes: closed afterwards, it is gone that soon even where nothing purges');
        sameAsMissing(await get(`/v1/timelines/${v.objectId}/sheets/0123456789abcdef.jpg`), 'a stale sheet name');
        // A new sheet gets a new name; the old one is gone.
        await giveSprite(v.objectId, Buffer.from('a newer, longer sheet'));
        const again = await get(`/v1/timelines/${v.objectId}`);
        assert.notEqual(sheetOf(again), sheetOf(r));
        sameAsMissing(await get(sheetOf(r)), 'the replaced sheet');
        assert.equal((await get(sheetOf(again))).buf.toString(), 'a newer, longer sheet');
    });

    await check('several sheets (object.sprite since 12-28): every sheet listed with its own tile indexes, each served under its own name', async () => {
        const v = await item('vod', { duration: 80 });
        // 16 tiles 5 s apart, 4 a row, 2 rows a sheet: sheets of tiles 0-7 and 8-15; tile 9 is a gap.
        const layout = { count: 16, interval_seconds: 5, columns: 4, rows: 4, tile_width: 160, tile_height: 90, sheet_rows: 2, black_tiles: [9] };
        const sheet = async (bytes, mime, metadata) => {
            const file = path.join(tmp, `sheet-${v.objectId}-${bytes.length}`);
            fs.writeFileSync(file, bytes);
            const id = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'private', lifecycle_status: 'ready', mime_type: mime,
                size_bytes: bytes.length, owner_subject: 'user:fixture', owner_user_id: 5, metadata });
            await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length });
            return id;
        };
        const second = await sheet(Buffer.from('second sheet, webp'), 'image/webp', { sprite_sheet: { of: v.objectId, first: 8, count: 8, rows: 2 } });
        const first = await sheet(Buffer.from('first sheet'), 'image/jpeg', { sprite: layout, source_duration_seconds: 80, sprite_sheets: [{ object_id: second, first: 8, count: 8 }] });
        await model.setVariant(v.objectId, 'sprite', first);
        const r = await get(`/v1/timelines/${v.objectId}`);
        assert.equal(r.json.frames.status, 'ready');
        const [a, b] = r.json.frames.sheets;
        assert.equal(r.json.frames.sheets.length, 2);
        assert.deepEqual([a.from_ms, a.to_ms, a.cols, a.rows, a.tiles.length], [0, 40000, 4, 2, 16]);
        assert.deepEqual([b.from_ms, b.to_ms, b.cols, b.rows, b.tiles.length], [40000, 80000, 4, 2, 14], 'the gap tile is left out');
        assert.deepEqual(b.tiles[0], { index: 0, at_ms: 42499 }, 'a sheet counts its tiles from its own first');
        assert.ok(!b.tiles.some((t) => t.index === 1), 'tile 9 is the second sheet\'s tile 1');
        assert.match(b.url, /\.webp$/);
        const sa = await get(new URL(a.url, 'https://x.test').pathname);
        const sb = await get(new URL(b.url, 'https://x.test').pathname);
        assert.equal(sa.buf.toString(), 'first sheet');
        assert.deepEqual([sb.status, sb.type, sb.buf.toString()], [200, 'image/webp', 'second sheet, webp']);
        // A half set is never shown: with the second sheet gone the recording is pending again.
        await db.run("UPDATE media_objects SET lifecycle_status = 'deleted' WHERE id = ?", [second]);
        assert.equal((await get(`/v1/timelines/${v.objectId}`)).json.frames.status, 'pending');
        sameAsMissing(await get(new URL(b.url, 'https://x.test').pathname), 'a sheet of a broken set');
    });

    // The player's own picker (the pinned openvibe-shared ov-timeline.js frameFor), fed the index as the watch page feeds
    // it: no ranges in the answer, so the page's one range is the whole duration.
    const { frameFor } = require(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-timeline.js'));
    // Which tile the bar shows at a moment (its index on the sheet), or null for no picture.
    const pick = (frames, ms, durationMs = 72000) => {
        const f = frameFor(frames, ms, [{ from: 0, to: durationMs }]);
        return f ? (f.y / f.h) * f.cols + f.x / f.w : null;
    };

    // Every ms of a bar: the tile the player shows there, checked against the tile whose interval holds it (null in a
    // missing one). `intervalMs` whole, so a tile's interval is [i·interval, (i+1)·interval).
    const everyMs = (frames, { count, intervalMs, black, sheetFirsts = [0], label }) => {
        const blackSet = new Set(black);
        const urls = [...new Set(frames.sheets.map((x) => x.url))];
        let wrong = 0, firstWrong = null;
        for (let ms = 0; ms < count * intervalMs; ms++) {
            const tile = Math.floor(ms / intervalMs);
            const want = blackSet.has(tile) ? null : tile;
            const f = frameFor(frames, ms, [{ from: 0, to: count * intervalMs }]);
            // Which tile: its sheet's first tile plus its index on that sheet.
            const got = f ? sheetFirsts[urls.indexOf(f.url)] + (f.y / f.h) * f.cols + f.x / f.w : null;
            if (got !== want) { wrong++; if (firstWrong == null) firstWrong = `${ms} ms: ${got}, not ${want}`; }
        }
        assert.equal(wrong, 0, `${label}: ${wrong} ms show the wrong picture, first ${firstWrong}`);
    };

    await check('missing tiles: no picture from a gap\'s first ms to its last, every other ms its own tile, the reach within 30 s', async () => {
        const v = await item('vod');
        await giveSprite(v.objectId);
        const { frames } = (await get(`/v1/timelines/${v.objectId}`)).json;
        // Tile 2, [12, 18) s, was filled black. 98b2ed51 showed the 9 s picture up to 15 s and the 21 s one after.
        for (const ms of [12000, 12001, 15000, 15001, 17999]) assert.equal(pick(frames, ms), null, `${ms} ms is in the gap`);
        assert.equal(pick(frames, 11999), 1, 'the last ms before the gap keeps its picture');
        assert.equal(pick(frames, 18000), 3, 'the gap ends at 18 s: its end is the next tile\'s');
        everyMs(frames, { count: 12, intervalMs: 6000, black: [2], label: 'one gap' });
        // A tile alone between two gaps, gaps at both ends and side by side: still exact, no picture that is there lost.
        for (const black of [[2, 4], [0, 11], [0, 5, 6, 11], [1, 3, 5, 7, 9]]) {
            const x = await item('vod');
            await giveSprite(x.objectId, Buffer.from(`a sheet missing ${black}`), { ...LAYOUT, black_tiles: black });
            const fx = (await get(`/v1/timelines/${x.objectId}`)).json.frames;
            for (const ms of [0, 6000, 23999, 30000, 54000, 71999]) {
                if (!black.includes(Math.floor(ms / 6000))) assert.notEqual(pick(fx, ms), null, `missing ${black}: ${ms} ms keeps its picture`);
            }
            everyMs(fx, { count: 12, intervalMs: 6000, black, label: `missing ${black}` });
        }
    });

    await check('multi-sheet-gap-and-cap: a gap on a later sheet is empty to the ms, and no reach passes the contract\'s 30 s', async () => {
        // 80 s, 16 tiles 5 s apart, 8 a sheet; tile 9 ([45, 50) s, the second sheet's tile 1) is missing.
        const v = await item('vod', { duration: 80 });
        const layout = { count: 16, interval_seconds: 5, columns: 4, rows: 4, tile_width: 160, tile_height: 90, sheet_rows: 2, black_tiles: [9] };
        const extra = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'private', lifecycle_status: 'ready', mime_type: 'image/jpeg',
            size_bytes: 6, owner_subject: 'user:fixture', owner_user_id: 5, metadata: { sprite_sheet: { of: v.objectId, first: 8, count: 8, rows: 2 } } });
        const extraFile = path.join(tmp, `sheet2-${v.objectId}.jpg`);
        fs.writeFileSync(extraFile, 'sheet2');
        await model.upsertLocation(extra, { provider: 'local', key: extraFile, state: 'present', size_bytes: 6 });
        const firstFile = path.join(tmp, `sheet1-${v.objectId}.jpg`);
        fs.writeFileSync(firstFile, 'sheet1');
        const first = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'private', lifecycle_status: 'ready', mime_type: 'image/jpeg',
            size_bytes: 6, owner_subject: 'user:fixture', owner_user_id: 5, metadata: { sprite: layout, source_duration_seconds: 80, sprite_sheets: [{ object_id: extra, first: 8, count: 8 }] } });
        await model.upsertLocation(first, { provider: 'local', key: firstFile, state: 'present', size_bytes: 6 });
        await model.setVariant(v.objectId, 'sprite', first);
        const { frames } = (await get(`/v1/timelines/${v.objectId}`)).json;
        assert.equal(frames.sheets.length, 2);
        assert.ok(frames.max_distance_ms <= 30000 && frames.max_distance_ms >= 1);
        for (const ms of [45000, 47500, 49999]) assert.equal(frameFor(frames, ms, [{ from: 0, to: 80000 }]), null, `${ms} ms is in the gap`);
        const at = (ms) => frameFor(frames, ms, [{ from: 0, to: 80000 }]);
        assert.deepEqual([at(44999).url, (at(44999).x / 160)], [frames.sheets[1].url, 0], '44.999 s: the second sheet\'s tile 0');
        assert.deepEqual([at(50000).url, (at(50000).x / 160)], [frames.sheets[1].url, 2], '50 s: the second sheet\'s tile 2');
        assert.deepEqual([at(39999).url, at(40000).url], [frames.sheets[0].url, frames.sheets[1].url], 'the sheets meet at 40 s');
        everyMs(frames, { count: 16, intervalMs: 5000, black: [9], sheetFirsts: [0, 8], label: 'two sheets' });

        // 3 h, 240 tiles 45 s apart (the default sheet): never above the contract's 30 000 ms, gap or none.
        for (const black of [undefined, [100]]) {
            const long = await item('vod', { duration: 10800 });
            await giveSprite(long.objectId, Buffer.from(`a three-hour sheet ${black}`), { count: 240, interval_seconds: 45, columns: 10, rows: 24, tile_width: 160, tile_height: 90, black_tiles: black });
            const fl = (await get(`/v1/timelines/${long.objectId}`)).json.frames;
            assert.ok(fl.max_distance_ms <= 30000, `3 h, missing ${black}: ${fl.max_distance_ms} ms`);
            assert.ok(fl.sheets.every((sh) => sh.tiles.length <= 256), 'at most 256 tiles a sheet entry');
            const p = (ms) => frameFor(fl, ms, [{ from: 0, to: 10800000 }]);
            if (black) {
                for (const ms of [4500000, 4522500, 4544999]) assert.equal(p(ms), null, `${ms} ms is in the 3 h gap`);
                for (const ms of [0, 4499999, 4545000, 10799999]) assert.notEqual(p(ms), null, `${ms} ms keeps its picture`);
            } else assert.equal(fl.max_distance_ms, 30000);
        }
    });

    await check('a sheet with no missing tile keeps a full interval of reach, never above the contract\'s 30 s', async () => {
        const v = await item('vod');
        await giveSprite(v.objectId, Buffer.from('a whole sheet'), { ...LAYOUT, black_tiles: undefined });
        const r = (await get(`/v1/timelines/${v.objectId}`)).json.frames;
        assert.equal(r.max_distance_ms, 6000);
        assert.equal(r.sheets[0].tiles.length, 12);
        const sparse = await item('vod', { duration: 36000 });
        await giveSprite(sparse.objectId, Buffer.from('a sparse sheet'), { count: 100, interval_seconds: 360, columns: 10, rows: 10, tile_width: 160, tile_height: 90 });
        assert.equal((await get(`/v1/timelines/${sparse.objectId}`)).json.frames.max_distance_ms, 30000, 'media/frames-preview.v1.json caps it at 30000');
    });

    await check('a clip has them too', async () => {
        const c = await item('clip');
        await giveSprite(c.objectId);
        const r = await get(`/v1/timelines/${c.objectId}`);
        assert.equal(r.status, 200);
        assert.equal(r.json.frames.status, 'ready');
        assert.equal((await get(sheetOf(r))).status, 200);
    });

    await check('no sheet yet: status pending (200), so the bar shows the time and never an error', async () => {
        const v = await item('vod');
        const r = await get(`/v1/timelines/${v.objectId}`);
        assert.equal(r.status, 200);
        assert.deepEqual(r.json, { frames: { status: 'pending', max_distance_ms: 10000, sheets: [], recent: [] }, gaps: [] });
        assert.equal(r.cache, 'private, no-store', 'a pending answer is never kept: the retry 30 s later must see the sheet');
        await giveSprite(v.objectId);
        const later = await get(`/v1/timelines/${v.objectId}`);
        assert.equal(later.json.frames.status, 'ready');
        assert.equal(later.cache, 'public, max-age=60');
    });

    await check('unlisted: anyone with the link, never a shared cache', async () => {
        const v = await item('vod', { visibility: 'unlisted' });
        await giveSprite(v.objectId);
        const r = await get(`/v1/timelines/${v.objectId}`);
        assert.equal(r.status, 200);
        assert.equal(r.cache, 'private, no-store');
        const s = await get(sheetOf(r));
        assert.equal(s.status, 200);
        assert.equal(s.cache, 'private, no-store');
        assert.equal(s.corp, 'cross-origin', 'openvibe.video paints the sheet of an unlisted link it plays');
    });

    await check('private: not found for strangers (index and sheet), its owning app reads it uncached', async () => {
        const v = await item('vod', { visibility: 'private' });
        await giveSprite(v.objectId);
        sameAsMissing(await get(`/v1/timelines/${v.objectId}`), 'private index, anonymous');
        sameAsMissing(await get(`/v1/timelines/${v.objectId}`, { authorization: 'Bearer sbx-key-sprites' }), 'private index, another app');
        const own = await get(`/v1/timelines/${v.objectId}`, LIVE);
        assert.equal(own.status, 200);
        assert.equal(own.cache, 'private, no-store');
        sameAsMissing(await get(sheetOf(own)), 'private sheet, anonymous');
        const s = await get(sheetOf(own), LIVE);
        assert.equal(s.status, 200);
        assert.equal(s.cache, 'private, no-store');
        assert.equal(s.corp, 'same-site', 'a closed sheet stays on this site');
    });

    await check('shared with named people: the share row decides, over a public column', async () => {
        const v = await item('vod');
        await giveSprite(v.objectId);
        await setShare('vod', v.id, 'people');
        await addMember('vod', v.id, FRIEND);
        sameAsMissing(await get(`/v1/timelines/${v.objectId}`), 'people index, not on the list');
        sameAsMissing(await get(`/v1/timelines/${v.objectId}`, signIn(STRANGER)), 'people index, signed in, not on the list');
        const own = await get(`/v1/timelines/${v.objectId}`, LIVE);
        assert.equal(own.status, 200);
        assert.equal(own.cache, 'private, no-store');
        sameAsMissing(await get(sheetOf(own)), 'people sheet, not on the list');
        sameAsMissing(await get(sheetOf(own), signIn(STRANGER)), 'people sheet, signed in, not on the list');
        const friend = await get(`/v1/timelines/${v.objectId}`, signIn(FRIEND));
        assert.equal(friend.status, 200, 'a member of the list reads it');
        assert.equal(friend.cache, 'private, no-store');
        assert.equal((await get(sheetOf(own), signIn(FRIEND))).status, 200);
    });

    await check('a sandbox tenant\'s item is never open, even marked public', async () => {
        const v = await item('vod', { app: 'sbx' });
        await giveSprite(v.objectId);
        sameAsMissing(await get(`/v1/timelines/${v.objectId}`), 'sandbox, anonymous');
        const own = await get(`/v1/timelines/${v.objectId}`, { authorization: 'Bearer sbx-key-sprites' });
        assert.equal(own.status, 200);
        assert.equal(own.cache, 'private, no-store');
    });

    await check('a sandbox item with a public or link share row: a signed-in stranger still gets not found', async () => {
        for (const audience of ['public', 'link']) {
            const v = await item('vod', { app: 'sbx' });
            await giveSprite(v.objectId);
            await setShare('vod', v.id, audience);
            sameAsMissing(await get(`/v1/timelines/${v.objectId}`, signIn(STRANGER)), `sandbox ${audience} share: index`);
            const own = await get(`/v1/timelines/${v.objectId}`, { authorization: 'Bearer sbx-key-sprites' });
            assert.equal(own.status, 200, 'its own app still reads it');
            sameAsMissing(await get(sheetOf(own), signIn(STRANGER)), `sandbox ${audience} share: sheet`);
            sameAsMissing(await get(sheetOf(own)), `sandbox ${audience} share: sheet, anonymous`);
        }
    });

    // A public clip of another recording.
    async function clipOf(source, { visibility = 'public' } = {}) {
        const c = await item('clip', { visibility });
        await db.run('UPDATE clips SET vod_id = ? WHERE id = ?', [source.id, c.id]);
        await model.setRelationship(c.objectId, 'clip_of', source.objectId, {});
        await giveSprite(c.objectId);
        return c;
    }

    await check('a public clip of a quarantined recording: not found, index and sheet, service off', async () => {
        const v = await item('vod');
        const c = await clipOf(v);
        const before = await get(`/v1/timelines/${c.objectId}`);
        assert.equal(before.status, 200, 'the control: while its source is clear');
        await db.run("UPDATE media_objects SET review_status = 'quarantined' WHERE id = ?", [v.objectId]);
        sameAsMissing(await get(`/v1/timelines/${c.objectId}`), 'source quarantined: index');
        sameAsMissing(await get(sheetOf(before)), 'source quarantined: sheet');
    });

    await check('a public clip of a closed recording: its pictures open exactly as its page does; the recording\'s own stay closed', async () => {
        for (const visibility of ['private', 'unlisted']) {
            const v = await item('vod', { visibility });
            await giveSprite(v.objectId);
            const c = await clipOf(v);
            assert.equal(await pageOf('clip', c.id), 200, `${visibility} source: anybody may open the published clip`);
            const r = await get(`/v1/timelines/${c.objectId}`);
            assert.equal(r.status, 200, `${visibility} source: and see its hover pictures`);
            assert.equal((await get(sheetOf(r))).status, 200);
            if (visibility === 'private') sameAsMissing(await get(`/v1/timelines/${v.objectId}`), 'the private recording itself');
        }
        // Specific people on the recording, public on the clip: the same.
        const v = await item('vod');
        await giveSprite(v.objectId);
        await setShare('vod', v.id, 'people');
        const c = await clipOf(v);
        assert.equal((await get(`/v1/timelines/${c.objectId}`)).status, 200);
        sameAsMissing(await get(`/v1/timelines/${v.objectId}`), 'the Specific-people recording itself, anonymous');
    });

    await check('the watch page and the hover pictures answer alike: anonymous, a signed-in stranger, somebody on the list', async () => {
        for (const kind of ['vod', 'clip']) for (const visibility of ['public', 'unlisted', 'private']) for (const audience of [null, 'public', 'link', 'people', 'private']) {
            const x = await item(kind, { visibility });
            await giveSprite(x.objectId);
            if (audience) await setShare(kind, x.id, audience);
            if (audience === 'people') await addMember(kind, x.id, FRIEND);
            const page = [], pictures = [];
            for (const who of [{}, signIn(STRANGER), signIn(FRIEND)]) {
                page.push(await pageOf(kind, x.id, who) === 200);
                pictures.push((await get(`/v1/timelines/${x.objectId}`, who)).status === 200);
            }
            assert.deepEqual(pictures, page, `${kind}, column ${visibility}, share ${audience}: anonymous, a stranger, somebody on the list`);
        }
    });

    await check('made private: its seek-bar index and every sheet under it leave Cloudflare with its pictures', async () => {
        const v = await item('vod');
        await giveSprite(v.objectId);
        await db.run("UPDATE vods SET visibility = 'private', is_public = 0 WHERE id = ?", [v.id]);
        const bodies = [];
        const fetchImpl = async (url, opts) => { bodies.push(JSON.parse(opts.body)); return new Response(JSON.stringify({ success: true }), { status: 200 }); };
        const out = await require('../server/thumbnails/private-pictures').rename('vod', v.id, { fetchImpl });
        await out.purge;
        const files = bodies.flatMap((b) => b.files || []);
        const prefixes = bodies.flatMap((b) => b.prefixes || []);
        for (const mount of ['/v1/timelines', '/api/v1/timelines']) {
            assert.ok(files.includes(`https://media.fixture.test${mount}/${v.objectId}`), `${mount}: the index`);
            assert.ok(prefixes.includes(`media.fixture.test${mount}/${v.objectId}/`), `${mount}: every sheet, by prefix`);
        }
        assert.ok(!files.some((f) => /\/(t|p)\/med_/.test(f)), 'an object id is never sent as a picture name');
    });

    await check('public, then private: the next read of the index and of the sheet is refused', async () => {
        const v = await item('vod');
        await giveSprite(v.objectId);
        const before = await get(`/v1/timelines/${v.objectId}`);
        assert.equal(before.status, 200);
        assert.equal((await get(sheetOf(before))).status, 200);
        await db.run("UPDATE vods SET visibility = 'private', is_public = 0 WHERE id = ?", [v.id]);
        sameAsMissing(await get(`/v1/timelines/${v.objectId}`), 'made private: index');
        sameAsMissing(await get(sheetOf(before)), 'made private: sheet');
    });

    await check('still recording, under review or not a recording: not found, as before', async () => {
        const rec = await item('vod', { recording: true });
        await giveSprite(rec.objectId);
        sameAsMissing(await get(`/v1/timelines/${rec.objectId}`), 'recording in progress');
        const held = await item('vod', { review: 'quarantined' });
        await giveSprite(held.objectId);
        sameAsMissing(await get(`/v1/timelines/${held.objectId}`), 'under review');
        const loose = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/mp4', metadata: {} });
        sameAsMissing(await get(`/v1/timelines/${loose}`), 'an object that is no recording or clip');
    });

    await check('a failed share lookup answers 503, never the pictures', async () => {
        const v = await item('vod');
        await giveSprite(v.objectId);
        shareFails = true;
        const r = await get(`/v1/timelines/${v.objectId}`);
        shareFails = false;
        assert.equal(r.status, 503);
        assert.equal(r.cache, 'private, no-store');
    });

    await check('every other timeline path stays 404 while the service is off', async () => {
        const v = await item('vod');
        await giveSprite(v.objectId);
        for (const leaf of ['storyboard.vtt', 'sprite.jpg', 'hls.m3u8', 'recap']) {
            assert.equal((await get(`/v1/timelines/${v.objectId}/${leaf}`)).status, 404, leaf);
        }
    });

    await check('service on: its snapshot gains the sprite frames it lacks; where it has no timeline the sprite answers', async () => {
        const v = await item('vod');
        await giveSprite(v.objectId);
        const answers = new Map([[v.objectId, { object_id: v.objectId, ranges: [] }]]);
        const on = await listen(createRoutes({ enabled: true, sprites, service: {
            snapshot: async (id) => { if (!answers.has(id)) throw Object.assign(new Error('missing'), { status: 404 }); return answers.get(id); },
        } }));
        try {
            const r = await get(`/v1/timelines/${v.objectId}`, {}, on.base);
            assert.equal(r.status, 200);
            assert.deepEqual(r.json.ranges, [], 'the service\'s own answer stands');
            assert.equal(r.json.frames.status, 'ready');
            const w = await item('vod');
            await giveSprite(w.objectId);
            const fallback = await get(`/v1/timelines/${w.objectId}`, {}, on.base);
            assert.equal(fallback.status, 200);
            assert.equal(fallback.json.frames.status, 'ready');
            assert.equal((await get(sheetOf(fallback), {}, on.base)).status, 200);
            // The service refuses a clip whose source is quarantined (404); the sprite must not answer in its place.
            const src = await item('vod');
            const c = await clipOf(src);
            const open = await get(`/v1/timelines/${c.objectId}`, {}, on.base);
            assert.equal(open.status, 200, 'the control: while its source is clear');
            await db.run("UPDATE media_objects SET review_status = 'quarantined' WHERE id = ?", [src.objectId]);
            sameAsMissing(await get(`/v1/timelines/${c.objectId}`, {}, on.base), 'service on, source quarantined: index');
            sameAsMissing(await get(sheetOf(open), {}, on.base), 'service on, source quarantined: sheet');
        } finally { on.server.close(); }
    });

    off.server.close();
    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
