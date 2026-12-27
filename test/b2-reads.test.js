'use strict';
// What leaves B2 (the paid store) each UTC day, by purpose (server/placement/b2-reads.js): on 12-23 its daily cap was
// reached and nobody could say from what. Media's own reads are counted by the bytes that came through their stream
// (moves, restores for a rebuild, copy checks, the shield's cache refresh), R2 never; a read cut halfway counts what
// came; the day is the one the bytes were read on; a failed write keeps the counts and a double flush adds once. The
// admin storage API and /me/ops show today against the cap (the storage_tier setting b2DailyReadCapGb, 200 GB), by
// purpose, and 14 days; a report that cannot be read is a 500, never an empty day. A fake S3 speaks to the real SDK.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const receipts = require('./helpers/fake-store-receipts');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-b2reads-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    let letSlowGo; const slowGate = new Promise((r) => { letSlowGo = r; });
    const buckets = { 'b2-bucket': new Map(), 'r2-bucket': new Map() };
    let refused = false, b2Gets = 0;
    const s3 = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const [, bucket, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
            const key = rest.join('/');
            const store = buckets[bucket];
            if (!store) { res.writeHead(404); return res.end(); }
            if (!key && req.method === 'HEAD') { res.writeHead(200); return res.end(); }
            const obj = store.get(key);
            if (req.method === 'HEAD' || req.method === 'GET') {
                if (bucket === 'b2-bucket' && req.method === 'GET') {
                    b2Gets++;
                    if (refused) { res.writeHead(403, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>AccessDenied</Code><Message>cap exceeded</Message></Error>'); }
                }
                if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
                res.writeHead(200, { 'Content-Length': obj.length, ETag: '"e"', 'Content-Type': 'video/webm', ...(req.method === 'HEAD' ? receipts.headers(obj) : {}) });
                if (req.method === 'HEAD') return res.end();
                // A slow read: half now, the rest when the test lets it go.
                if (key.includes('-slow-')) { res.write(obj.subarray(0, obj.length / 2)); return slowGate.then(() => res.end(obj.subarray(obj.length / 2))); }
                if (key.includes('-cut-')) { res.write(obj.subarray(0, obj.length / 2)); return setTimeout(() => res.destroy(), 100); }
                return res.end(obj);
            }
            if (req.method === 'PUT') { store.set(key, receipts.notePut(req, receipts.putBody(req, chunks))); res.writeHead(200, { ETag: '"e"' }); return res.end(); }
            if (req.method === 'DELETE') { store.delete(key); res.writeHead(204); return res.end(); }
            res.writeHead(405); res.end();
        });
    });
    // B2 uploads go through B2's native API: here into the fake B2 bucket.
    receipts.fakeB2Native((key, body) => { buckets['b2-bucket'].set(key, body); });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'), OBJECTS_PATH: dir('objects'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
        // The fixture's few-KB restores must not depend on a CI worker having 15 GB free.
        VOD_DISK_WARN_GB: '1',
    });
    delete process.env.MEDIA_SHIELD;
    // The service migrates at boot and the SDK refuses two migrations with one number: main took 0051.
    const numbers = fs.readdirSync(path.join(__dirname, '../migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f)).map((f) => f.slice(0, 4));
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
    assert.ok(fs.existsSync(path.join(__dirname, '../migrations/0052_b2_read_days.sql')), 'the read counts are migration 0052');
    // Run alone (node test/b2-reads.test.js, no preload): a fresh migrated PGlite of its own, never data/pglite.
    if (!globalThis.__ovMediaTestDb) process.env.MEDIA_PGLITE_DIR = dir('pglite');
    const db = require('../server/db/database');
    await db.initDb();
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    const reads = require('../server/placement/b2-reads');
    await storage.tierConfig.init(storage.DEFAULTS);
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-b2reads' });

    // Today's counts by purpose as the report gives them (written or still in memory).
    const today = async () => Object.fromEntries((await reads.report()).today.by_purpose.map((p) => [p.purpose, [p.reads, p.bytes]]));
    const stored = async () => Object.fromEntries((await db.all('SELECT purpose, reads, bytes FROM media_b2_read_days WHERE day = ?', [reads.dayOf(Date.now())]))
        .map((r) => [r.purpose, [Number(r.reads), Number(r.bytes)]]));
    const bytes = (n, c) => Buffer.alloc(n, c);
    const addVod = async (id, size, { cut = false } = {}) => {
        const name = `vod-live-${id}${cut ? '-cut-' : '-'}1726900000000.webm`;
        buckets['b2-bucket'].set(`vods/${name}`, bytes(size, 7));
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key, created_at) OVERRIDING SYSTEM VALUE
                VALUES (?, 'live', 't', ?, ?, 1, 'public', 60, 'b2', ?, datetime('now'))`, [id, path.join(process.env.VOD_PATH, name), size, `vods/${name}`]);
        await model.sync('vod', id);
    };

    try {
        // The counted day, not a process-local timer, determines who may start.
        const close = Date.parse('2025-01-01T23:59:59.999Z');
        reads.add('b2', 'playback', 80e9 - 1, { now: close });
        assert.strictEqual(await reads.room('move', { now: close }), true);
        reads.add('b2', 'playback', 1, { now: close });
        assert.strictEqual(await reads.room('move', { now: close }), false);
        for (const purpose of ['verify', 'pack', 'preview', 'rebuild', 'drill']) assert.strictEqual(await reads.room(purpose, { now: close }), false);
        for (const purpose of ['playback', 'clip', 's3', 'cache_refresh']) assert.strictEqual(await reads.room(purpose, { now: close }), true);
        await reads.flush();
        reads._reset();
        assert.strictEqual(await reads.room('move', { now: close }), false, 'persisted counts survive a process restart');
        assert.strictEqual(await reads.room('move', { now: close + 1 }), true, 'next UTC day opens room');
        assert.strictEqual(await reads.noteRefusal('b2', { status: 403, message: 'access denied' }, { now: close + 1 }), false);
        assert.strictEqual(await reads.noteRefusal('r2', { status: 403, message: 'cap exceeded' }, { now: close + 1 }), false);
        assert.strictEqual(await reads.noteRefusal('b2', { status: 403, message: 'cap exceeded' }, { now: close + 1 }), true);
        reads._reset();
        assert.strictEqual(await reads.room('verify', { now: close + 1 }), false, 'refusal survives restart');
        assert.strictEqual(await reads.room('playback', { now: close + 1 }), true);
        assert.strictEqual(await reads.room('move', { now: close + 86400001 }), true);
        console.log('✅ background allowance persists, resets at midnight UTC, and a cap refusal stops new background reads');

        // ── 1. Own reads, by the bytes their stream carried; R2 is never counted ──
        buckets['b2-bucket'].set('vods/a.webm', bytes(300000, 1));
        buckets['r2-bucket'].set('vods/b.webm', bytes(5000, 2));
        await storage.copyBetweenProviders('b2', 'r2', 'vods/a.webm');
        assert.strictEqual(buckets['r2-bucket'].get('vods/a.webm').length, 300000, 'the copy itself is whole');
        await storage.copyBetweenProviders('r2', 'b2', 'vods/b.webm');
        assert.strictEqual((await storage.sha256Object('b2', 'vods/a.webm')).size, 300000);
        await storage.sha256Object('r2', 'vods/a.webm');
        assert.strictEqual(await storage.sha256Object('b2', 'vods/none.webm'), null);
        assert.deepStrictEqual(await today(), { move: [1, 300000], verify: [1, 300000] }, 'a B2 copy and a B2 check; nothing for R2 or a missing key');

        await addVod(41, 120000);
        assert.strictEqual((await storage.moveToHot(41, { trigger: 'health', reason: 'needs repair', copies: 1 })).ok, true);
        await addVod(42, 70000);
        assert.strictEqual((await storage.moveToHot(42, { trigger: 'admin' })).ok, true);
        await addVod(43, 200000, { cut: true });
        const cut = await storage.moveToHot(43, { trigger: 'health' });
        assert.strictEqual(cut.ok, false, 'the download was cut');
        const t = await today();
        assert.deepStrictEqual(t.move, [2, 370000], 'an admin restore is a move');
        assert.strictEqual(t.rebuild[0], 2, 'two rebuild reads');
        assert.ok(t.rebuild[1] > 120000 && t.rebuild[1] < 320000, `a cut read counts what came: ${t.rebuild[1]}`);
        console.log('✅ moves, rebuild fetches and copy checks count the bytes their B2 stream carried, R2 none');

        // A long copy check is counted while it reads, like a move: what came before a flush (or a stop, or midnight)
        // is written then, not only when the check ends, and a check that never ends still counted its bytes.
        buckets['b2-bucket'].set('vods/x-slow-.webm', bytes(400000, 4));
        const add = reads.add;
        let verified = 0;
        reads.add = (prov, purpose, n, o) => { if (purpose === 'verify') verified += n; return add(prov, purpose, n, o); };
        const checking = storage.sha256Object('b2', 'vods/x-slow-.webm');
        for (let turn = 0; turn < 5000 && verified < 200000; turn++) await new Promise((r) => setImmediate(r));
        reads.add = add;
        assert.strictEqual(verified, 200000, 'the half that came is counted while the check still reads');
        await reads.flush();
        assert.deepStrictEqual((await stored()).verify, [2, 500000], 'and a flush meanwhile writes it');
        letSlowGo();
        assert.strictEqual((await checking).size, 400000);
        assert.deepStrictEqual((await today()).verify, [2, 700000], 'the whole check, once');
        console.log('✅ a copy check counts its bytes as they come, not only when it ends');

        // ── 2. The shield's cache refresh: every slice nginx fetched from B2 again ──
        Object.assign(process.env, { MEDIA_SHIELD: 'b2', MEDIA_SHIELD_HOST: 'edge.test' });
        const shield = require('../server/placement/shield');
        const r = await shield.purge({ provider: 'b2', key: 'vods/a.webm', size: 25 * 1024 * 1024,
            presign: async () => `https://${shield.B2_UPSTREAM_HOST}/b2-bucket/vods/a.webm?X-Amz-Signature=x`,
            fetchImpl: async () => new Response(Buffer.alloc(4000)) });
        assert.strictEqual(r.purged, 3);
        assert.deepStrictEqual((await today()).cache_refresh, [3, 12000], 'three slices, their bytes');
        // A slice the cache does not hold is not fetched again, so nothing is counted for it; one that came in while
        // the object changed is refreshed by the later pass and counted then. The question itself reads no B2 byte.
        // The later pass is held at its first question until the first pass's count is checked: its timer (settleMs)
        // must not decide the assertion (on PostgreSQL the report's query outlasted 1 ms and counted it early).
        const asked = new Map();
        let laterStarted; const laterAsked = new Promise((r) => { laterStarted = r; });
        let letLaterGo; const laterGate = new Promise((r) => { letLaterGo = r; });
        const some = await shield.purge({ provider: 'b2', key: 'vods/b.webm', size: 25 * 1024 * 1024, settleMs: 1,
            presign: async () => `https://${shield.B2_UPSTREAM_HOST}/b2-bucket/vods/b.webm?X-Amz-Signature=x`,
            fetchImpl: async (u, opts) => {
                const slice = Math.floor(Number(/bytes=(\d+)-/.exec(opts.headers.Range)[1]) / shield.SLICE_BYTES);
                if (opts.method === 'HEAD') {
                    if (asked.has(slice)) { laterStarted(); await laterGate; }
                    asked.set(slice, (asked.get(slice) || 0) + 1);
                    // slice 1 is cached, slice 0 never; slice 2 was on its way in and is cached when asked again
                    const h = slice === 1 || (slice === 2 && asked.get(2) > 1) ? 'HIT' : 'MISS';
                    return new Response(null, { headers: { 'X-Shield-Held': h } });
                }
                return new Response(Buffer.alloc(4000));
            } });
        assert.deepStrictEqual([some.purged, some.absent], [1, 2]);
        await laterAsked;
        assert.deepStrictEqual((await today()).cache_refresh, [4, 16000], 'only the held slice was fetched again');
        letLaterGo();
        assert.strictEqual(await some.settled, 1);
        assert.deepStrictEqual((await today()).cache_refresh, [5, 20000], 'the slice refreshed later counts too');
        // An error answer carries no slice from B2: the provider's 404 for a deleted object, nginx's 502.
        for (const status of [404, 502]) {
            await shield.purge({ provider: 'b2', key: 'vods/gone.webm', size: 25 * 1024 * 1024, settleMs: 0,
                presign: async () => `https://${shield.B2_UPSTREAM_HOST}/b2-bucket/vods/gone.webm?X-Amz-Signature=x`,
                fetchImpl: async (u, opts) => (opts.method === 'HEAD' ? new Response(null, { headers: { 'X-Shield-Held': 'HIT' } })
                    : new Response('<Error><Code>NoSuchKey</Code></Error>', { status })) });
        }
        assert.deepStrictEqual((await today()).cache_refresh, [5, 20000], 'an error answer is not a read from B2');
        console.log('✅ the shield\'s cache refresh counts each slice it fetched again, and none it did not');

        // A refresh cut halfway: nginx had already fetched 4,096 bytes from B2 when the answer broke off.
        const cutBody = () => { let sent = false; return new ReadableStream({ pull(c) { if (sent) c.error(new Error('cut')); else { sent = true; c.enqueue(new Uint8Array(4096)); } } }); };
        const beforeCut = (await today()).cache_refresh;
        await shield.purge({ provider: 'b2', key: 'vods/a.webm', size: 1, settleMs: 0,
            presign: async () => `https://${shield.B2_UPSTREAM_HOST}/b2-bucket/vods/a.webm?X-Amz-Signature=x`,
            fetchImpl: async (u, opts) => (opts.method === 'HEAD' ? new Response(null, { headers: { 'X-Shield-Held': 'HIT' } })
                : new Response(cutBody(), { status: 206 })) });
        assert.deepStrictEqual((await today()).cache_refresh, [beforeCut[0] + 1, beforeCut[1] + 4096], 'a cut refresh counts the bytes that came');
        delete process.env.MEDIA_SHIELD; delete process.env.MEDIA_SHIELD_HOST;
        console.log('✅ a cache refresh cut halfway counts the bytes it read before the cut');

        // ── 2b. Media's other own reads of B2: S3 GETs and copies, packed playback, packing, previews ──
        const sha = (b) => require('crypto').createHash('sha256').update(b).digest('hex');
        const router = require('../server/placement/router');
        const realRoute = router.route;
        const realFetch = global.fetch;
        const drain = async (stream) => { let n = 0; for await (const c of stream) n += c.length; return n; };
        try {
            buckets['b2-bucket'].set('objects/s3.bin', bytes(90000, 5));
            buckets['r2-bucket'].set('objects/s3.bin', bytes(90000, 5));
            const s3routes = require('../server/s3/routes');
            for (const provider of ['b2', 'r2']) {
                router.route = async () => ({ provider, url: null, candidates: [{ provider, key: 'objects/s3.bin' }] });
                assert.strictEqual(await drain(await s3routes.openBytes({ headers: {} }, { id: 'obj_s3', size_bytes: 90000 }, { start: 0, end: 89999 })), 90000);
            }
            assert.deepStrictEqual((await today()).s3, [1, 90000], 'an S3 read or copy Media fetched from B2 counts; from R2 not');

            const seg = bytes(30000, 6);
            buckets['b2-bucket'].set('objects/seg-1.m4s', seg);
            router.route = async () => ({ provider: 'b2', candidates: [{ provider: 'b2', key: 'objects/seg-1.m4s' }] });
            const segDir = dir('pack');
            const file = await require('../server/jobs/pack').segmentFile({ seq: 1, name: '000001.m4s', sha256: sha(seg), durable_provider: 'b2', durability: 'durable', key: 'objects/seg-1.m4s' },
                segDir, { signal: new AbortController().signal });
            assert.deepStrictEqual(fs.readFileSync(file), seg);
            assert.deepStrictEqual((await today()).pack, [1, 30000], 'packing fetched a segment from B2');

            const frame = await require('../server/jobs/previews').rowBuffer({ seq: 1, sha256: sha(seg), byte_length: seg.length, durable_provider: 'b2', durability: 'durable', key: 'objects/seg-1.m4s' },
                { signal: new AbortController().signal });
            assert.deepStrictEqual(frame, seg);
            assert.deepStrictEqual((await today()).preview, [1, 30000], 'a preview fetched a segment from B2');

            // Packed playback: Media reads the slice from B2 and passes it on; a slice cut halfway counts what came.
            const { EventEmitter } = require('events');
            const packedRow = { seq: 1, name: '000001.m4s', key: 'objects/chunk', durable_provider: 'b2', durability: 'durable', packed_object_id: 'p1', byte_offset: 10, byte_length: 5000 };
            router.route = async () => ({ provider: 'b2', candidates: [{ provider: 'b2', key: 'objects/chunk' }] });
            const play = async (body) => {
                global.fetch = async (_u, opts) => { const m = /^bytes=(\d+)-(\d+)$/.exec(opts.headers.range); return new Response(body(), { status: 206, headers: { 'Content-Range': `bytes ${m[1]}-${m[2]}/9000` } }); };
                const req = new EventEmitter(); req.headers = {};
                const res = { destroyed: false, writeHead(code) { this.code = code; }, end(b) { this.body = b; }, status() { return this; }, json() { this.code = 404; } };
                await require('../server/objects/routes').sendSegmentRow(req, res, { obj: { id: 'obj_play' }, closed: false }, packedRow, 'source');
                return res;
            };
            assert.strictEqual((await play(() => new Uint8Array(5000))).code, 200);
            assert.deepStrictEqual((await today()).playback, [1, 5000], 'a packed slice read from B2 counts');
            assert.strictEqual((await play(cutBody)).code, 404, 'a cut slice is not served');
            assert.deepStrictEqual((await today()).playback, [2, 9096], 'and counts the 4,096 bytes that came');
        } finally {
            router.route = realRoute; global.fetch = realFetch;
        }
        console.log('✅ S3 reads and copies, packed playback, packing and previews count what they fetched from B2');

        // ── 3. Written once, kept on failure, on the day it was read ──
        const before = await today();
        const [a, b] = await Promise.all([reads.flush(), reads.flush()]);
        assert.ok(a > 0 && b === 0, 'the second flush at the same time has nothing left to add');
        assert.deepStrictEqual(await stored(), before, 'flushed once: the table holds exactly what was counted');
        reads.add('b2', 'move', 1000);
        const run = db.run;
        db.run = async () => { throw new Error('database down'); };
        await assert.rejects(reads.flush(), /database down/);
        db.run = run;
        assert.deepStrictEqual((await today()).move, [before.move[0] + 1, before.move[1] + 1000], 'a failed write keeps the counts');
        await reads.flush();
        assert.deepStrictEqual((await stored()).move, [before.move[0] + 1, before.move[1] + 1000], 'and the next flush writes them once');

        const late = Date.parse('2026-12-20T23:59:59.900Z');
        reads.add('b2', 'clip', 5e9, { now: late });
        reads.add('b2', 'nonsense', 7, { now: late });
        await reads.flush();
        const next = await reads.report({ now: Date.parse('2026-12-21T00:00:00.200Z') });
        assert.deepStrictEqual([next.today.day, next.today.bytes, next.today.resets_at], ['2026-12-21', 0, '2026-12-22T00:00:00.000Z']);
        assert.strictEqual(next.days.length, 14);
        assert.deepStrictEqual(next.days[1], { day: '2026-12-20', reads: 2, bytes: 5e9 + 7, by_purpose: { clip: { reads: 1, bytes: 5e9 }, other: { reads: 1, bytes: 7 } } },
            'flushed after midnight, still the day it was read; an unknown purpose is "other"');
        assert.deepStrictEqual(next.days[13].bytes, 0, 'empty days are 0');
        console.log('✅ a double flush adds once, a failed one keeps the counts, and a read belongs to its own UTC day');

        // ── 4. Against the cap: the default, then a setting ──
        const day = await reads.report({ now: Date.parse('2026-12-20T12:00:00Z') });
        assert.deepStrictEqual([day.cap_bytes, day.cap_source, day.today.share], [200e9, 'default', (5e9 + 7) / 200e9]);
        assert.deepStrictEqual(day.today.by_purpose.map((p) => [p.purpose, p.label]), [['clip', 'Fetched to cut a clip'], ['other', 'Other']]);
        await storage.setSettings({ b2DailyReadCapGb: 10 }, { reason: 'test' });
        const capped = await reads.report({ now: Date.parse('2026-12-20T12:00:00Z') });
        assert.deepStrictEqual([capped.cap_bytes, capped.cap_source, capped.today.share], [10e9, 'setting', (5e9 + 7) / 10e9]);
        console.log('✅ today is held against b2DailyReadCapGb (200 GB unless set)');

        // ── 5. The admin storage API and /me/ops ──
        const express = require('express');
        const app = express();
        app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
        const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
        const call = async (p, key = 'live-key-b2reads') => {
            const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: { Authorization: `Bearer ${key}` } });
            return { status: res.status, body: await res.json().catch(() => null) };
        };
        let res = await call('/api/v1/live/admin/storage/b2-reads');
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual([res.body.provider, res.body.cap_bytes, res.body.days.length, res.body.today.day], ['b2', 10e9, 14, reads.dayOf(Date.now())]);
        assert.ok(res.body.today.bytes >= 300000 + 370000, 'today\'s moves are in it');
        assert.ok((await call('/api/v1/live/admin/storage/b2-reads', 'wrong-key')).status >= 401, 'the app key only');
        const all = db.all;
        db.all = async () => { throw new Error('database down'); };
        res = await call('/api/v1/live/admin/storage/b2-reads');
        db.all = all;
        assert.deepStrictEqual([res.status, res.body.code], [500, 'media.b2_reads.unavailable'], 'an unreadable report is an error, not an empty day');
        server.close();

        const report = await require('../server/me/ops').report({ appId: 'live' });
        assert.strictEqual(report.b2_reads.provider, 'b2', 'service-wide, whatever the scope');
        const pages = require('../server/me/pages');
        const html = pages.renderOps({ person: { subject: 'usr_01J8Z3Q4X5Y6Z7A8B9C0D1E2F3' }, report, canRecompute: false });
        assert.ok(html.includes('Paid store reads') && html.includes('of 10.00 GB') && html.includes('Moves between stores') && html.includes('Rebuild for seeking or repair'), 'the page shows today against the cap by purpose');
        const { b2_reads: _gone, ...older } = report;
        assert.ok(!pages.renderOps({ person: { subject: 'usr_01J8Z3Q4X5Y6Z7A8B9C0D1E2F3' }, report: older, canRecompute: false }).includes('Paid store reads'), 'a report without it still renders');
        console.log('✅ GET /admin/storage/b2-reads and /me/ops show it; a failed read answers 500');

        // An actual fake-provider 403 (not an invented outage): keep both copies and stop reads.
        const key = 'vods/a.webm', beforeB2 = buckets['b2-bucket'].get(key), beforeR2 = buckets['r2-bucket'].get(key);
        refused = true;
        const oldGets = b2Gets;
        await assert.rejects(storage.sha256Object('b2', key), e => reads.isDeferred(e));
        assert.strictEqual(b2Gets, oldGets + 1);
        await assert.rejects(storage.copyBetweenProviders('b2', 'r2', key), e => reads.isDeferred(e));
        await assert.rejects(storage.sha256Object('b2', key), e => reads.isDeferred(e));
        assert.strictEqual(b2Gets, oldGets + 1, 'no background fetch starts after the actual refusal');
        assert.deepStrictEqual(buckets['b2-bucket'].get(key), beforeB2);
        assert.deepStrictEqual(buckets['r2-bucket'].get(key), beforeR2);
        await addVod(44, 120000);
        const vodBefore = await db.get('SELECT storage_provider, health_status, is_public FROM vods WHERE id = 44');
        assert.strictEqual((await storage.moveToHot(44, { trigger: 'health' })).deferred, true);
        assert.deepStrictEqual(await db.get('SELECT storage_provider, health_status, is_public FROM vods WHERE id = 44'), vodBefore, 'waiting never quarantines or moves a row');
        // The download allowance does not pay for an upload or HEAD. A disk drain and an already-offloaded
        // row must both complete after that real provider refusal, without a GET or a false missing verdict.
        await addVod(45, 8192);
        let localVod = await db.get('SELECT * FROM vods WHERE id = 45');
        buckets['b2-bucket'].delete(localVod.storage_key);
        fs.writeFileSync(localVod.file_path, bytes(8192, 5));
        await db.run("UPDATE vods SET storage_provider = 'local' WHERE id = 45");
        await model.sync('vod', 45);
        const moved = await storage.moveToCold(45, { layout: false });
        assert.deepStrictEqual([moved.ok, moved.bytes], [true, 8192], 'CLI/admin/drain upload plus HEAD still moves');
        assert.deepStrictEqual(buckets['b2-bucket'].get(localVod.storage_key), bytes(8192, 5));
        assert.ok(!fs.existsSync(localVod.file_path), 'verified upload frees the disk');
        assert.strictEqual((await db.get('SELECT storage_provider FROM vods WHERE id = 45')).storage_provider, 'b2');
        // A row out of sync with an existing remote object needs only a HEAD, never a byte read.
        await addVod(46, 4096);
        await db.run("UPDATE vods SET storage_provider = 'local' WHERE id = 46");
        await model.sync('vod', 46);
        const already = await storage.moveToCold(46, { layout: false });
        assert.deepStrictEqual([already.ok, already.already], [true, true], 'HEAD-only reconciliation still moves');
        assert.strictEqual((await db.get('SELECT storage_provider FROM vods WHERE id = 46')).storage_provider, 'b2');
        // If R2 already has the complete copy, promotion likewise needs only HEAD. Both copies are as the current code
        // leaves them, each with its store's SHA-256 receipt: the HEADs then show they are the same bytes.
        const placed = await db.get('SELECT * FROM vods WHERE id = 46');
        buckets['b2-bucket'].set(placed.storage_key, receipts.stored('b2', buckets['b2-bucket'].get(placed.storage_key)));
        buckets['r2-bucket'].set(placed.storage_key, receipts.stored('r2', bytes(4096, 7)));
        const promoted = await storage.promoteToR2(46, { trigger: 'admin' });
        assert.strictEqual(promoted.ok, true, 'HEAD-only promotion is not a download');
        assert.strictEqual((await db.get('SELECT storage_provider FROM vods WHERE id = 46')).storage_provider, 'r2');
        assert.strictEqual(b2Gets, oldGets + 1, 'moves have not downloaded any bytes');
        console.log('✅ upload and HEAD-only drain continue during a download refusal');
        assert.strictEqual((await storage.resolvePlayback(await db.get('SELECT * FROM vods WHERE id = 44'))).kind, 'resting');

        assert.strictEqual(await reads.room('playback'), true, 'reserved-share gate never refuses a viewer');
        const placement = require('../server/placement/router');
        const locations = [{ provider: 'b2', key, state: 'present' }, { provider: 'r2', key, state: 'present', verified_at: new Date().toISOString() }];
        let chosen = await placement.route({ locations, purpose: 'playback', presign: false });
        assert.strictEqual(chosen.provider, 'r2');
        const local = path.join(tmp, 'local-copy'), localBytes = Buffer.from('existing local copy');
        fs.writeFileSync(local, localBytes);
        chosen = await placement.route({ locations: [locations[0], { provider: 'local', key: local, state: 'present' }], purpose: 'playback', presign: false });
        assert.strictEqual(chosen.provider, 'local');
        chosen = await placement.route({ locations: [locations[0]], purpose: 'playback', presign: false });
        assert.strictEqual(chosen.resting, true);
        assert.strictEqual(chosen.provider, null);
        assert.strictEqual(chosen.stored, 1, 'known resting is not missing');
        const answer = { headers: {}, set(h) { Object.assign(this.headers, h); return this; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
        await reads.sendResting(answer, { now: Date.parse('2025-01-01T23:59:59.001Z') });
        assert.strictEqual(answer.code, 503);
        assert.strictEqual(answer.headers['Retry-After'], '1');
        assert.strictEqual(answer.body.code, 'media.storage_resting');
        assert.strictEqual(answer.body.retry_at, '2025-01-02T00:00:00.000Z');
        assert.ok(!/cap|B2|Backblaze/i.test(answer.body.error));
        const resting = await reads.report();
        assert.strictEqual(resting.cap_refused, true);
        assert.strictEqual(resting.background_paused, true);
        console.log('✅ provider refusal remains a wait; actual copy bytes retained, alternate copies selected, and viewer reason is neutral');
        const row = { seq: 1, name: '000001.m4s', key, durable_provider: 'b2', durability: 'durable',
            byte_length: beforeB2.length, sha256: require('crypto').createHash('sha256').update(beforeB2).digest('hex') };
        const ctx = { signal: new AbortController().signal };
        await assert.rejects(require('../server/jobs/pack').segmentFile(row, tmp, ctx), e => reads.isDeferred(e));
        await assert.rejects(require('../server/jobs/previews').rowBuffer(row, ctx), e => reads.isDeferred(e));
        const queue = require('../server/jobs/queue'), worker = require('../server/jobs/worker');
        queue.register('test.daily-read-wait', { lane: 'light', maxAttempts: 1, run: async (_job, c) => {
            await c.saveCheckpoint({ kept: true });
            throw reads.waitError();
        }});
        const waiting = await queue.enqueue({ appId: 'live', type: 'test.daily-read-wait', params: {} });
        const claimed = await queue.claim(['test.daily-read-wait'], { id: waiting.job.id });
        await worker.execute(claimed, 'light');
        const requeued = await queue.get(waiting.job.id);
        assert.strictEqual(requeued.status, 'queued');
        assert.strictEqual(Number(requeued.attempts), 0, 'waiting for the day consumes no attempt');
        assert.strictEqual(requeued.error, null);
        assert.deepStrictEqual(queue.parseJson(requeued.checkpoint, {}), { kept: true });
        assert.ok(Date.parse(requeued.run_after) > Date.now());
        assert.strictEqual(b2Gets, oldGets + 1, 'no deferred pack or preview requested the provider');
        console.log('✅ pack and preview wait without an error, consumed attempt or lost checkpoint');

        // Use the real object.waveform handler, derive resolver, leased queue and worker. The only stand-in
        // besides S3 is the decoder: fetch the selected fixture, then write one synthetic output file.
        const derive = require('../server/jobs/derive');
        const sourceKey = 'synthetic-waveform-source.webm';
        const sourceBytes = bytes(2048, 9);
        buckets['b2-bucket'].set(sourceKey, sourceBytes);
        const native = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
            mime_type: 'video/webm', size_bytes: sourceBytes.length, canonical_provider: 'b2', canonical_key: sourceKey });
        await model.upsertLocation(native, { provider: 'b2', key: sourceKey, state: 'present', size_bytes: sourceBytes.length, verified: true });
        const projected = await model.getObject((await db.get('SELECT object_id FROM vods WHERE id = 44')).object_id);
        const decode = derive.ffmpeg, clock = Date.now;
        let decodeCalls = 0;
        derive.ffmpeg = async (args) => {
            decodeCalls++;
            const response = await fetch(args[args.indexOf('-i') + 1]);
            assert.strictEqual(response.status, 200);
            assert.deepStrictEqual(Buffer.from(await response.arrayBuffer()), sourceBytes);
            fs.writeFileSync(args.at(-1), Buffer.from('synthetic waveform'));
            return { ok: true };
        };
        try {
            const nextDay = reads.resetsAt();
            const wave = await queue.enqueue({ appId: 'live', type: 'object.waveform', objectId: native, params: { width: 200, height: 40 } });
            const waveClaim = await queue.claim(['object.waveform']);
            assert.strictEqual(waveClaim?.id, wave.job.id);
            await worker.execute(waveClaim, 'heavy');
            const parked = await queue.get(wave.job.id);
            assert.deepStrictEqual([parked.status, Number(parked.attempts), parked.error, parked.error_code], ['queued', 0, null, null],
                'a resting native source refunds the attempt, not media_unavailable forever');
            assert.ok(Math.abs(Date.parse(queue.jobEvent(parked).run_after) - nextDay) < 5000, 'retry is at the next UTC day: ' + parked.run_after + ' vs ' + new Date(nextDay).toISOString());
            assert.strictEqual(decodeCalls, 0);
            assert.strictEqual(b2Gets, oldGets + 1);
            await assert.rejects(derive.resolveSource(projected), e => reads.isDeferred(e), 'projected VOD source also waits');
            assert.strictEqual(await queue.claim(['object.waveform']), null, 'cannot claim before the scheduled reset');
            // No wall-clock sleeping: advance the JS provider clock and make the SQL fixture's scheduled row due.
            Date.now = () => nextDay + 1000;
            refused = false;
            await db.run("UPDATE media_jobs SET run_after = datetime('now', '-1 second') WHERE id = ?", [wave.job.id]);
            const retry = await queue.claim(['object.waveform']);
            assert.strictEqual(retry?.id, wave.job.id);
            await worker.execute(retry, 'heavy');
            const done = await queue.get(wave.job.id);
            assert.deepStrictEqual([done.status, Number(done.attempts), done.error, decodeCalls], ['succeeded', 1, null, 1]);
            const result = queue.parseJson(done.result, {});
            assert.strictEqual(result.source_id, native);
            assert.strictEqual(result.method, 'waveform');
            assert.ok(result.object_id && (await model.getObject(result.object_id)).lifecycle_status === 'ready');
            assert.strictEqual(b2Gets, oldGets + 2, 'one read, on the next day');
            const reopened = await derive.resolveSource(projected);
            assert.ok(reopened?.remote, 'projected source becomes readable again too');
            console.log('✅ resting native waveform job waits and succeeds once after the UTC reset; projected source also waits');
        } finally { derive.ffmpeg = decode; Date.now = clock; }



    } finally {
        s3.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
