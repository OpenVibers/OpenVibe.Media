'use strict';
// A recording or clip that becomes private takes its pictures with it (the owner's card, 12-23): /t/<name> of a
// thumbnail or hover preview answered anyone who had saved the address, and Cloudflare kept a week's copy. A change
// to private gives thumbnail_url, preview_url and preview_webm_url new random names (hard link, row, unlink), purges
// the old addresses at Cloudflare, and /t/ of a private item's file answers only its app, its owner, staff, its share
// list or the signed URL its own API answer carries, with `private, no-store`.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-private-pictures-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_PUBLIC_URL: 'https://media.test',
        MEDIA_SIGNING_SECRET: 'test-signing-secret', MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
        MEDIA_CLOUDFLARE_PURGE_TOKEN: 'cf-test-token', MEDIA_CLOUDFLARE_ZONE_ID: 'zone-test',
    });
    const T = process.env.THUMBNAILS_PATH;
    const db = require('../server/db/database');
    const pictures = require('../server/thumbnails/private-pictures');
    const express = require('express');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-pictures' });

    // Cloudflare is a stub: every purge body is kept; everything else is the real fetch (the test's own requests).
    const realFetch = globalThis.fetch;
    const purges = [];
    let cloudflare = null;   // null = success; a function = Cloudflare's answer for this test
    globalThis.fetch = async (url, opts) => {
        if (String(url).startsWith('https://api.cloudflare.com/')) {
            purges.push({ url: String(url), auth: opts.headers.Authorization, body: JSON.parse(opts.body) });
            if (cloudflare) return cloudflare();
            return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return realFetch(url, opts);
    };

    const file = (name, body) => { fs.writeFileSync(path.join(T, name), body); return `/t/${name}`; };
    const vod = async (id, { thumb, preview = null, webm = null, visibility = 'public' }) => {
        const p = path.join(process.env.VOD_PATH, `${id}.mp4`);
        fs.writeFileSync(p, Buffer.alloc(100));
        await db.run(`INSERT INTO vods (id, app_id, user_id, title, file_path, file_size, duration_seconds, visibility, is_public, storage_provider,
                      thumbnail_url, preview_url, preview_webm_url) OVERRIDING SYSTEM VALUE VALUES (?, 'live', 5, 't', ?, 100, 60, ?, ?, 'local', ?, ?, ?)`,
        [id, p, visibility, visibility === 'public' ? 1 : 0, thumb, preview, webm]);
    };
    const row = async (kind, id) => await db.get(`SELECT thumbnail_url, preview_url, preview_webm_url FROM ${kind === 'vod' ? 'vods' : 'clips'} WHERE id = ?`, [id]);
    const name = (url) => path.basename(String(url));

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const KEY = { authorization: 'Bearer live-key-pictures' };
    const get = async (p, headers = {}) => {
        const r = await realFetch(base + p, { headers, redirect: 'manual' });
        return { status: r.status, cache: r.headers.get('cache-control'), location: r.headers.get('location'), body: Buffer.from(await r.arrayBuffer()).toString() };
    };
    const put = async (p, body) => {
        const r = await realFetch(base + p, { method: 'PUT', headers: { ...KEY, 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, json: await r.json().catch(() => null) };
    };

    let failed = 0;
    const check = async (label, fn) => {
        try { await fn(); console.log(`  ✓ ${label}`); } catch (err) { failed++; console.log(`  ✗ ${label}\n    ${err.stack}`); }
    };

    await check('made private: new random names, the old ones gone, the bytes kept, Cloudflare told', async () => {
        await vod(1, {
            thumb: file('vod-1-1700000000000-a1b2c3.jpg', 'picture of 1'),
            preview: file('vod-1-1700000000001.mp4', 'mp4 of 1'), webm: file('vod-1-1700000000001.webm', 'webm of 1'),
        });
        assert.strictEqual((await get('/t/vod-1-1700000000000-a1b2c3.jpg')).body, 'picture of 1', 'public: anyone has it');
        purges.length = 0;
        const r = await put('/api/v1/live/vods/1', { visibility: 'private' });
        assert.strictEqual(r.status, 200);
        const now = await row('vod', 1);
        const [thumb, mp4, webm] = [name(now.thumbnail_url), name(now.preview_url), name(now.preview_webm_url)];
        assert.match(thumb, /^vod-1-\d{30,}-a1b2c3\.jpg$/, 'the item prefix and the colour stay; the rest is new');
        assert.match(mp4, /^vod-1-\d{30,}\.mp4$/);
        assert.match(webm, /^vod-1-\d{30,}\.webm$/);
        assert.notStrictEqual(mp4.replace('.mp4', ''), webm.replace('.webm', ''), 'each name is random on its own');
        for (const old of ['vod-1-1700000000000-a1b2c3.jpg', 'vod-1-1700000000001.mp4', 'vod-1-1700000000001.webm']) {
            assert.ok(!fs.existsSync(path.join(T, old)), `${old} is unlinked`);
        }
        assert.strictEqual(fs.readFileSync(path.join(T, thumb), 'utf8'), 'picture of 1', 'the same bytes under the new name');
        assert.strictEqual(fs.readFileSync(path.join(T, mp4), 'utf8'), 'mp4 of 1');
        assert.ok(purges.length >= 2, 'files and prefixes purged');
        assert.ok(purges.every((p) => p.url === 'https://api.cloudflare.com/client/v4/zones/zone-test/purge_cache' && p.auth === 'Bearer cf-test-token'));
        const files = purges.flatMap((p) => p.body.files || []);
        for (const n of ['vod-1-1700000000000-a1b2c3.jpg', 'vod-1-1700000000001.mp4', 'vod-1-1700000000001.webm']) {
            assert.ok(files.includes(`https://media.test/t/${n}`) && files.includes(`https://media.test/p/${n}`), `${n} purged at /t/ and /p/`);
        }
        assert.ok(purges.some((p) => (p.body.prefixes || []).includes('media.test/t/vod-1-1700000000000-a1b2c3.jpg')), 'its ?w=&fmt= variants by prefix');
        assert.ok(!files.some((f) => f.includes(thumb) || f.includes(mp4)), 'the new names are never sent anywhere');
    });

    await check('old names: blank or 404; the new names: 404 for strangers, served to the app, the owner and the signed URL', async () => {
        const now = await row('vod', 1);
        const oldThumb = await get('/t/vod-1-1700000000000-a1b2c3.jpg');
        assert.ok(oldThumb.status === 404 || (oldThumb.status === 200 && !oldThumb.body.includes('picture of 1')), 'the old thumbnail name shows nothing');
        assert.strictEqual(oldThumb.location, null, 'and does not lead to the new name');
        assert.strictEqual((await get('/t/vod-1-1700000000001.mp4')).status, 404, 'the old preview name is missing');
        for (const u of [now.thumbnail_url, now.preview_url, now.preview_webm_url]) {
            const stranger = await get(`/t/${name(u)}`);
            assert.deepStrictEqual([stranger.status, stranger.cache, stranger.body], [404, 'private, no-store', ''], `${name(u)}: a stranger gets a missing file`);
            const owner = await get(`/t/${name(u)}`, { ...KEY, 'x-ov-user-id': '5' });
            assert.deepStrictEqual([owner.status, owner.cache], [200, 'private, no-store'], 'the owner, never into a shared cache');
            assert.strictEqual((await get(`/t/${name(u)}`, { ...KEY, 'x-ov-user-id': '77' })).status, 404, 'another user of the app is a stranger');
        }
        assert.strictEqual((await get(`/t/${name(now.thumbnail_url)}`, KEY)).body, 'picture of 1', 'the owning app (a service) reads it');
        const answer = await realFetch(`${base}/api/v1/live/vods/1`, { headers: KEY }).then((r) => r.json());
        assert.match(answer.thumbnail_url, /^https:\/\/media\.test\/t\/vod-1-\d+-a1b2c3\.jpg\?exp=\d+&sig=/, 'the item\'s own answer signs its picture');
        const signed = await get(answer.thumbnail_url.replace('https://media.test', ''));
        assert.deepStrictEqual([signed.status, signed.cache, signed.body], [200, 'private, no-store', 'picture of 1'], 'the owner\'s page shows it');
        const preview = await get(answer.preview_url.replace('https://media.test', ''));
        assert.deepStrictEqual([preview.status, preview.body], [200, 'mp4 of 1'], 'and its hover preview');
        const sig = new URL(answer.thumbnail_url).search;
        assert.strictEqual((await get(`/t/${name(now.preview_url)}${sig}`)).status, 404, 'a picture signature opens that one file only');
        assert.strictEqual((await get(`/t/${name(now.thumbnail_url)}${sig.replace(/sig=[^&]+/, 'sig=AAAA')}`)).status, 404, 'a forged one opens nothing');
        assert.ok(!/sig=/.test(JSON.stringify(await require('../server/vod/finalize').vodPublic(await db.getVodById(1), { hls: false }))), 'an event payload carries no signature');
    });

    await check('undo to public: the new names serve everyone again, and a repeated public renames nothing', async () => {
        const before = await row('vod', 1);
        purges.length = 0;
        assert.strictEqual((await put('/api/v1/live/vods/1', { visibility: 'public' })).status, 200);
        assert.deepStrictEqual(await row('vod', 1), before, 'going public keeps the names');
        assert.strictEqual(purges.length, 0);
        const r = await get(`/t/${name(before.thumbnail_url)}`);
        assert.deepStrictEqual([r.status, r.body, r.cache], [200, 'picture of 1', 'public, max-age=604800, immutable']);
        assert.strictEqual((await get(`/t/${name(before.preview_url)}`)).body, 'mp4 of 1');
        const answer = await realFetch(`${base}/api/v1/live/vods/1`, { headers: KEY }).then((x) => x.json());
        assert.ok(!/sig=/.test(answer.thumbnail_url), 'a public picture is not signed');
    });

    await check('private again renames again; private when already private does not', async () => {
        const first = await row('vod', 1);
        assert.strictEqual((await put('/api/v1/live/vods/1', { visibility: 'private' })).status, 200);
        const second = await row('vod', 1);
        assert.notStrictEqual(second.thumbnail_url, first.thumbnail_url);
        assert.strictEqual((await put('/api/v1/live/vods/1', { visibility: 'private' })).status, 200);
        assert.deepStrictEqual(await row('vod', 1), second, 'a second "private" (a retried bulk) keeps the names');
    });

    await check('a missing file does not fail the change: it keeps its column, the others move, the old address is purged', async () => {
        await vod(2, { thumb: '/t/vod-2-1700000000000.jpg', preview: file('vod-2-1700000000001.mp4', 'mp4 of 2') });
        purges.length = 0;
        const r = await put('/api/v1/live/vods/2', { visibility: 'private' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.vod.visibility, 'private');
        const now = await row('vod', 2);
        assert.strictEqual(now.thumbnail_url, '/t/vod-2-1700000000000.jpg');
        assert.match(name(now.preview_url), /^vod-2-\d{30,}\.mp4$/);
        assert.ok(purges.flatMap((p) => p.body.files || []).includes('https://media.test/t/vod-2-1700000000000.jpg'), 'a cached copy of a missing file is still purged');
    });

    await check('a clip made before 520 (preview stored as /p/clip-<id>-<ms>.mp4) moves to a new /t/ name', async () => {
        await db.run(`INSERT INTO clips (id, app_id, vod_id, user_id, title, status, visibility, is_public, thumbnail_url, preview_url)
                      OVERRIDING SYSTEM VALUE VALUES (10, 'live', 1, 5, 'c', 'ready', 'public', 1, ?, '/p/clip-10-1700000000005.mp4')`,
        [file('clip-10-1700000000004.jpg', 'clip picture')]);
        file('clip-10-1700000000005.mp4', 'clip mp4');
        purges.length = 0;
        assert.strictEqual((await put('/api/v1/live/clips/10', { visibility: 'private' })).status, 200);
        const now = await row('clip', 10);
        assert.match(now.preview_url, /^\/t\/clip-10-\d{30,}\.mp4$/);
        assert.match(now.thumbnail_url, /^\/t\/clip-10-\d{30,}\.jpg$/);
        assert.ok(!fs.existsSync(path.join(T, 'clip-10-1700000000005.mp4')) && !fs.existsSync(path.join(T, 'clip-10-1700000000004.jpg')));
        const files = purges.flatMap((p) => p.body.files || []);
        assert.ok(files.includes('https://media.test/p/clip-10-1700000000005.mp4') && files.includes('https://media.test/t/clip-10-1700000000005.mp4'));
        assert.strictEqual((await get(`/t/${name(now.preview_url)}`)).status, 404, 'a stranger');
        assert.strictEqual((await get(`/t/${name(now.preview_url)}`, KEY)).body, 'clip mp4', 'the app');
    });

    await check('two changes at once: one set of new names on disk, every row name present, no old file left', async () => {
        await vod(3, { thumb: file('vod-3-1700000000000.jpg', 'p3'), preview: file('vod-3-1700000000001.mp4', 'm3') });
        await db.run("UPDATE vods SET visibility = 'private', is_public = 0 WHERE id = 3");
        const results = await Promise.all([pictures.rename('vod', 3), pictures.rename('vod', 3)]);
        const now = await row('vod', 3);
        const onDisk = fs.readdirSync(T).filter((n) => n.startsWith('vod-3-')).sort();
        assert.deepStrictEqual(onDisk, [name(now.thumbnail_url), name(now.preview_url)].sort(), 'exactly the row\'s files');
        assert.ok(results.some((x) => x.renamed === 2), 'one of them renamed both');
    });

    await check('the row turned public between the read and the write: nothing is renamed, the links are taken back', async () => {
        await vod(4, { thumb: file('vod-4-1700000000000.jpg', 'p4'), visibility: 'private' });
        const realGet = db.get;
        db.get = async (sql, p) => {
            const out = await realGet(sql, p);
            // The owner's undo lands right after rename() read the row.
            if (/^SELECT id, visibility, is_public/.test(sql) && Number(p[0]) === 4) await db.run("UPDATE vods SET visibility = 'public', is_public = 1 WHERE id = 4");
            return out;
        };
        let out;
        try { out = await pictures.rename('vod', 4); } finally { db.get = realGet; }
        assert.strictEqual(out.renamed, 0);
        assert.strictEqual((await row('vod', 4)).thumbnail_url, '/t/vod-4-1700000000000.jpg', 'the public item keeps its address');
        assert.deepStrictEqual(fs.readdirSync(T).filter((n) => n.startsWith('vod-4-')), ['vod-4-1700000000000.jpg'], 'no new link left behind');
        assert.strictEqual((await get('/t/vod-4-1700000000000.jpg')).body, 'p4');
    });

    await check('a purge Cloudflare fails is sent again until it is confirmed; past the edge\'s max-age it is dropped', async () => {
        await vod(5, { thumb: file('vod-5-1700000000000.jpg', 'p5'), preview: file('vod-5-1700000000001.mp4', 'm5') });
        const old = ['vod-5-1700000000000.jpg', 'vod-5-1700000000001.mp4'];
        const sentFor = (names) => names.every((n) => purges.some((p) => (p.body.files || []).includes(`https://media.test/t/${n}`)));
        const waiting = async () => (await db.all('SELECT name FROM media_picture_purges ORDER BY name')).map((r) => r.name);
        cloudflare = () => new Response('<html>502 Bad Gateway</html>', { status: 502 });
        purges.length = 0;
        const t0 = Date.now();
        const r = await put('/api/v1/live/vods/5', { visibility: 'private' });
        assert.strictEqual(r.status, 200, 'a failed purge never fails the change');
        assert.match(name((await row('vod', 5)).thumbnail_url), /^vod-5-\d{30,}\.jpg$/);
        assert.ok(sentFor(old), 'sent at once');
        // Its object id waits too: the seek-bar index and sheets under /v1/timelines/<id> (timelines/sprite-frames.js).
        const objectId = (await db.get('SELECT object_id FROM vods WHERE id = 5')).object_id;
        assert.match(String(objectId), /^med_/, 'the change gave the row its object');
        const queued = [objectId, ...old];
        assert.deepStrictEqual(await waiting(), queued, 'Cloudflare failed: both old names and the seek-bar addresses wait for a retry');
        assert.strictEqual((await put('/api/v1/live/vods/5', { visibility: 'private' })).status, 200);
        assert.deepStrictEqual(await waiting(), queued, 'sending private again is no retry, but the names still wait');
        assert.deepStrictEqual((await db.all('SELECT attempts FROM media_picture_purges ORDER BY name')).map((x) => Number(x.attempts)), [1, 1, 1], 'the failure is counted');
        purges.length = 0;
        let s = await pictures.sweepPurges({ now: () => t0 + 10 * 1000 });
        assert.deepStrictEqual([s.sent, s.failed, purges.length], [0, 0, 0], 'not due yet: nothing sent');
        cloudflare = () => new Response(JSON.stringify({ success: false, errors: [{ code: 1015 }] }), { status: 200 });
        s = await pictures.sweepPurges({ now: () => t0 + 2 * 60 * 1000 });
        assert.deepStrictEqual([s.sent, s.failed], [0, 3], 'a 200 that is not a success is a failure too');
        assert.deepStrictEqual(await waiting(), queued);
        cloudflare = null;
        purges.length = 0;
        s = await pictures.sweepPurges({ now: () => t0 + 3 * 60 * 1000 });
        assert.strictEqual(s.failed, 0);
        assert.strictEqual(s.sent, 0, 'the backoff doubled: two minutes after the second failure is still too early');
        s = await pictures.sweepPurges({ now: () => t0 + 10 * 60 * 1000 });
        assert.deepStrictEqual([s.sent, s.failed], [3, 0]);
        assert.ok(sentFor(old), 'the old addresses are purged at last');
        assert.ok(purges.some((p) => (p.body.files || []).includes(`https://media.test/v1/timelines/${objectId}`)), 'and its seek-bar index');
        assert.ok(purges.some((p) => (p.body.prefixes || []).includes(`media.test/v1/timelines/${objectId}/`)), 'and every sheet under it');
        assert.ok(purges.some((p) => (p.body.prefixes || []).includes('media.test/t/vod-5-1700000000000.jpg')), 'with their variants');
        const fresh = name((await row('vod', 5)).thumbnail_url);
        assert.ok(!purges.some((p) => JSON.stringify(p.body).includes(fresh)), 'never the new names');
        assert.deepStrictEqual(await waiting(), [], 'confirmed: crossed off');
        // A purge still failing after the old answer's max-age (7 days) is dropped: the edge no longer has the copy.
        await db.run('INSERT INTO media_picture_purges (name, created_ms, next_ms) VALUES (?, ?, ?)', ['vod-5-1600000000000.jpg', t0, t0]);
        purges.length = 0;
        s = await pictures.sweepPurges({ now: () => t0 + 8 * 24 * 3600 * 1000 });
        assert.deepStrictEqual([s.expired, s.sent, purges.length], [1, 0, 0]);
        assert.deepStrictEqual(await waiting(), []);
    });

    await check('a failed lookup is never "public": the picture route answers 503, not the file', async () => {
        const realGet = db.get;
        db.get = async (sql, p) => { if (/FROM vods WHERE id = \?/.test(sql)) throw new Error('database down'); return realGet(sql, p); };
        try {
            const r = await get(`/t/${name((await realGet('SELECT thumbnail_url FROM vods WHERE id = 1')).thumbnail_url)}`);
            assert.deepStrictEqual([r.status, r.cache], [503, 'no-store']);
        } finally { db.get = realGet; }
    });

    globalThis.fetch = realFetch;
    server.close();
    if (failed) { console.log(`private pictures: ${failed} failed`); process.exit(1); }
    console.log('private pictures: all passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
