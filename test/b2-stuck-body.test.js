'use strict';
// A storage body that stops being read holds up nothing else (production 2026-12-29 04:49 on dce6dff4): /api/ready said
// remote_b2 "timeout" every minute while a probe of its own answered in 353 ms. The service held a B2 body unread on a
// socket, and every request to B2 shared that client's one pool: the HeadBucket waited there, providerHealthy.b2 went
// false and no recording left the disk. Here a stub storage server keeps its connections open (as B2 does) and answers
// bodies nobody reads (the capability probe's range reads), and bodies that stop coming (copy checks); a HeadBucket and an
// upload must still go through, every such body is destroyed after the idle limit, and the ready check says why in words.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-stuckbody-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const store = new Map();
    const held = new Set();   // answers the stub never finishes
    let holdBucketHeads = false, holdKeys = true;
    const s3 = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const [, bucket, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
            const key = rest.join('/');
            if (bucket !== 'b2-bucket') { res.writeHead(404); return res.end(); }
            const hold = () => { held.add(res); res.on('close', () => held.delete(res)); };
            if (!key && req.method === 'HEAD') { if (holdBucketHeads) return hold(); res.writeHead(200); return res.end(); }
            if (req.method === 'PUT') { store.set(key, Buffer.concat(chunks)); res.writeHead(200, { ETag: '"e"' }); return res.end(); }
            if (key.startsWith('hang/') && holdKeys) return hold();
            if (key === 'vods/stall.webm' && req.method === 'GET') {
                // A body that stops coming: a megabyte of its eight, then nothing, the connection still open.
                res.writeHead(200, { 'Content-Length': 8 * 1024 * 1024, ETag: '"s"', 'Content-Type': 'video/webm' });
                res.write(Buffer.alloc(1024 * 1024, 3));
                return hold();
            }
            const obj = store.get(key);
            if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
            if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Length': obj.length, ETag: '"e"' }); return res.end(); }
            const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
            if (m) {
                const part = obj.subarray(Number(m[1]), Number(m[2]) + 1);
                res.writeHead(206, { 'Content-Length': part.length, 'Content-Range': `bytes ${m[1]}-${m[1] + part.length - 1}/${obj.length}`, ETag: '"e"' });
                return res.end(part);
            }
            res.writeHead(200, { 'Content-Length': obj.length, ETag: '"e"' });
            return res.end(obj);
        });
    });
    s3.keepAliveTimeout = 0;   // like B2: an open connection is not closed under a body nobody reads
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'), OBJECTS_PATH: dir('objects'),
        MEDIA_B2_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: '', MEDIA_R2_BUCKET: '',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
        MEDIA_STORAGE_BODY_IDLE_MS: '600', VOD_DISK_WARN_GB: '1', MEDIA_UPLOAD_MIN_FREE_MB: '0',
    });
    delete process.env.MEDIA_SHIELD;
    if (!globalThis.__ovMediaTestDb) process.env.MEDIA_PGLITE_DIR = dir('pglite');
    const db = require('../server/db/database');
    await db.initDb();
    const storage = require('../server/vod/vod-storage');
    const providers = require('../server/placement/providers');
    await storage.tierConfig.init(storage.DEFAULTS);

    // The answer within `ms`, or a failure naming what waited (on main the HeadBucket and the upload wait for good).
    const within = (ms, p, what) => {
        let t;
        return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms); })]).finally(() => clearTimeout(t));
    };
    const file = path.join(tmp, 'up.webm');
    fs.writeFileSync(file, Buffer.alloc(200000, 9));
    const ok = (m) => console.log(`✅ ${m}`);

    try {
        // ── 1. Bodies nobody reads: the capability probe's two range reads, once an hour and at every boot ──
        for (let i = 0; i < 26; i++) await within(5000, providers.probe('b2'), `capability probe ${i + 1}`);
        assert.strictEqual(providers.capabilities('b2').capabilities.range_206, true, 'the probe still measures range reads');
        await within(3000, storage.probeProvider('b2'), 'HeadBucket after 26 capability probes');
        const sent = await within(5000, storage.uploadFile('b2', 'vods/up.webm', file), 'upload after 26 capability probes');
        assert.strictEqual(sent.size, 200000);
        for (let turn = 0; turn < 100 && storage.connections('b2').main.in_use; turn++) await new Promise((r) => setTimeout(r, 10));
        const pools = storage.connections('b2');
        assert.strictEqual(pools.main.in_use, 0, `no probe answer is left unread on a socket: ${JSON.stringify(pools)}`);
        ok('a capability probe reads no answer it then leaves on a socket: a day of hourly probes leaves the pool free');

        // ── 2. Fifty copy checks whose body stopped coming (more than the 50 sockets the SDK gives a client) ──
        const checks = Array.from({ length: 50 }, () => storage.sha256Object('b2', 'vods/stall.webm').then(() => null, (err) => err));
        const filled = () => { const b = storage.connections('b2').background; return b.in_use === 16 && b.waiting > 0; };
        for (let turn = 0; turn < 300 && !filled(); turn++) await new Promise((r) => setTimeout(r, 10));
        const busy = storage.connections('b2');
        assert.ok(filled(), `copy checks hold at most the 16 sockets of the background pool, the rest wait there: ${JSON.stringify(busy)}`);
        assert.strictEqual(busy.main.in_use, 0, 'and none of the main pool');
        await within(3000, storage.probeProvider('b2'), 'HeadBucket while copy checks hang');
        assert.strictEqual(storage.providerAvailable('b2'), true, 'B2 stays available: recordings may still leave the disk');
        await within(5000, storage.uploadFile('b2', 'vods/up2.webm', file), 'upload while copy checks hang');
        const ready = await within(4500, storage.readyProbe('b2'), 'ready check while copy checks hang');
        assert.strictEqual(ready.ok, true, JSON.stringify(ready));
        assert.strictEqual(ready.detail.background.max, 16);
        ok('copy checks whose bodies stopped never hold what the probe, uploads or the ready check need');

        const errs = await within(15000, Promise.all(checks), 'the stopped copy checks');
        assert.ok(errs.every((e) => e && e.code === 'media.storage_body_idle'), `each stopped check fails on the idle limit: ${errs.map((e) => e && (e.code || e.message)).join(', ')}`);
        for (let turn = 0; turn < 100 && storage.connections('b2').background.in_use; turn++) await new Promise((r) => setTimeout(r, 20));
        assert.deepStrictEqual([storage.connections('b2').background.in_use, storage.connections('b2').background.waiting], [0, 0], 'their sockets are closed, not held');
        ok('a body nobody takes a byte from is destroyed after the idle limit, and its socket with it');

        // A reader that stops (a paused consumer) is destroyed the same way.
        const body = storage.guardBody(require('stream').Readable.from((function* () { for (let i = 0; i < 64; i++) yield Buffer.alloc(64 * 1024, 5); })()), 300);
        const gone = await new Promise((resolve) => { body.once('error', resolve); body.once('end', () => resolve(null)); body.pause(); });
        assert.strictEqual(gone && gone.code, 'media.storage_body_idle');
        ok('a stream its consumer paused is destroyed after the idle limit');

        // ── 3. The ready check says why, in words ──
        const heads = Array.from({ length: 52 }, (_, i) => storage.headObject('b2', `hang/${i}`).catch(() => null));
        for (let turn = 0; turn < 200 && storage.connections('b2').main.waiting < 2; turn++) await new Promise((r) => setTimeout(r, 10));
        const words = await within(4500, storage.readyProbe('b2'), 'ready check with uploads waiting');
        assert.strictEqual(words.ok, false);
        assert.match(words.error, /^b2 answers, but 2 request\(s\) are waiting for a free connection \(50 of 50 in use\)$/);
        holdKeys = false;
        for (const res of [...held]) res.destroy();
        await within(5000, Promise.all(heads), 'the held HEADs');
        assert.strictEqual((await storage.readyProbe('b2')).ok, true, 'free again once those answer');

        holdBucketHeads = true;
        await assert.rejects(storage.probeProvider('b2'), /^Error: b2 HeadBucket: no answer in 4 s$/);
        assert.strictEqual(storage.providerAvailable('b2'), false);
        holdBucketHeads = false;
        for (const res of [...held]) res.destroy();
        await storage.probeProvider('b2');
        assert.strictEqual(storage.providerAvailable('b2'), true);
        ok('the ready check names a wait for a free connection, and a provider that does not answer in 4 s');
    } finally {
        for (const res of [...held]) res.destroy();
        s3.close();
        try { s3.closeAllConnections(); } catch { /* older Node */ }
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
