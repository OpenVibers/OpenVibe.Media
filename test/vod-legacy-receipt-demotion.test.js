'use strict';
// Demotions of VODs stored before upload receipts. Their B2 copy names no SHA-256, so they move by size; but an R2
// receipt recorded since (the promotion from such a B2 copy records one) is still held to: other bytes of the same
// size in R2 keep the R2 copy. And the demotion sweep tries the VODs it tried least recently first, so ten it cannot
// demote never keep the rest in R2 (it takes ten a pass).
// A fake S3 (B2 and R2 buckets) is spoken to by the real AWS SDK through the storage engine. Like R2 it keeps the
// SHA-256 a PUT sent and shows it on a HEAD with checksum mode (a copy seeded as legacy has none), and its ETags are MD5s.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const r2Like = require('./helpers/r2-like');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-legacy-demotion-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    // bucket → key → { body, meta (B2's x-amz-meta-sha256), checksum (R2's x-amz-checksum-sha256) }
    const buckets = { 'b2-bucket': new Map(), 'r2-bucket': new Map() };
    const log = [];
    const unexpected = [];
    const b64 = (buf) => crypto.createHash('sha256').update(buf).digest('base64');
    const hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    function decodeAwsChunked(buf) {
        const out = [];
        let i = 0;
        for (;;) {
            const nl = buf.indexOf('\r\n', i);
            const size = parseInt(buf.subarray(i, nl).toString().split(';')[0], 16);
            if (!size) break;
            out.push(buf.subarray(nl + 2, nl + 2 + size));
            i = nl + 2 + size + 2;
        }
        return Buffer.concat(out);
    }
    const s3 = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const u = new URL(req.url, 'http://x');
            const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
            const key = rest.join('/');
            const store = buckets[bucket];
            if (!store) { res.writeHead(404); return res.end(); }
            if (!key) { res.writeHead(200); return res.end(); }
            log.push(`${req.method} ${bucket}`);
            const obj = store.get(key);
            if (bucket === 'r2-bucket' && r2Like.multipart(req, res, { url: u, bucket, key, body: Buffer.concat(chunks) }, (k, b) => store.set(k, { body: b, checksum: null }))) return;
            if (req.method === 'HEAD' || req.method === 'GET') {
                if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
                const headers = { 'Content-Length': obj.body.length, ETag: r2Like.etag(obj.body), 'Content-Type': 'video/webm' };
                if (obj.meta) headers['x-amz-meta-sha256'] = obj.meta;
                if (obj.checksum && req.headers['x-amz-checksum-mode'] === 'ENABLED') {
                    headers['x-amz-checksum-sha256'] = obj.checksum;
                    headers['x-amz-checksum-type'] = 'FULL_OBJECT';
                }
                res.writeHead(200, headers);
                return res.end(req.method === 'GET' ? obj.body : undefined);
            }
            if (req.method === 'PUT' && bucket === 'r2-bucket' && !u.searchParams.has('uploadId')) {
                let body = Buffer.concat(chunks);
                if (req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '')) body = decodeAwsChunked(body);
                // R2 keeps the SHA-256 of a PUT that sent one (a header or the aws-chunked trailer).
                const sent = req.headers['x-amz-checksum-sha256'] || /x-amz-checksum-sha256:([A-Za-z0-9+/=]+)/.exec(Buffer.concat(chunks).toString('latin1'))?.[1] || null;
                if (sent && sent !== b64(body)) { res.writeHead(400, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>BadDigest</Code></Error>'); }
                store.set(key, { body, checksum: sent ? b64(body) : null });
                res.writeHead(200, { ETag: r2Like.etag(body), ...(sent ? { 'x-amz-checksum-sha256': b64(body) } : {}) });
                return res.end();
            }
            if (req.method === 'DELETE') { store.delete(key); res.writeHead(204); return res.end(); }
            unexpected.push(`${req.method} ${bucket}/${key}`);
            res.writeHead(500, { 'Content-Type': 'application/xml' });
            res.end('<Error><Code>InternalError</Code></Error>');
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_DATA_DIR: dir('data'),   // the B2 read counts' spool (server/placement/b2-reads.js spoolDir())
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-legacy-demotion' });
    // Keep the sweep's disk-pressure drain out of this test (whatever this machine's disk looks like).
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });

    const bytes = crypto.randomBytes(200000);
    // b2 / r2: null (no copy), 'legacy' (the bytes, no SHA-256 anywhere), 'receipt' (the bytes and the store's SHA-256).
    const addVod = async (id, provider, { b2 = 'legacy', r2 = provider === 'r2' ? 'legacy' : null, body = bytes, b2Body = body } = {}) => {
        const name = `vod-live-${id}-1726900000000.webm`;
        const key = `vods/${name}`;
        if (b2) buckets['b2-bucket'].set(key, { body: b2Body, meta: b2 === 'receipt' ? hex(b2Body) : null });
        if (r2) buckets['r2-bucket'].set(key, { body, checksum: r2 === 'receipt' ? b64(body) : null });
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key, view_count, last_accessed_at, created_at) OVERRIDING SYSTEM VALUE
                VALUES (?, 'live', 't', ?, ?, 1, 'public', 60, ?, ?, 0, datetime('now', '-30 days'), datetime('now', '-60 days')) RETURNING id`,
        [id, path.join(process.env.VOD_PATH, name), body.length, provider, key]);
        await model.sync('vod', id);
        return key;
    };
    const rows = async (id) => (await db.all(`SELECT provider, provider_checksum, checksum FROM media_locations
            WHERE object_id = (SELECT object_id FROM vods WHERE id = ?) AND provider IN ('b2', 'r2') ORDER BY provider`, [id]))
        .map((r) => [r.provider, r.provider_checksum, r.checksum]);
    const providerOf = async (id) => (await db.get('SELECT storage_provider FROM vods WHERE id = ?', [id])).storage_provider;

    const failed = [];
    const check = async (name, fn) => {
        try { await fn(); console.log(`ok ${name}`); } catch (err) { failed.push(name); console.error(`not ok ${name}:`, err.message); }
    };

    // stale-list-rotates: ten idle R2 VODs whose demotion is refused (their B2 copy has another size) come first in the
    // table; an eleventh, whose copies match, is idle too. Each pass tries ten: the second pass must reach the eleventh
    // instead of trying the same ten again. Runs first, while no other VOD is in R2.
    await check('stale-list-rotates', async () => {
        const shorter = bytes.subarray(1);
        for (let id = 101; id <= 110; id++) await addVod(id, 'r2', { b2: 'legacy', b2Body: shorter });
        const key = await addVod(111, 'r2', { b2: 'receipt', r2: 'receipt' });
        const first = await storage.runSweep();
        assert.strictEqual(first.demoted, 0, JSON.stringify(first));
        const tried = await db.all("SELECT DISTINCT vod_id FROM media_tier_decisions WHERE action = 'demote' ORDER BY vod_id");
        assert.deepStrictEqual(tried.map((r) => Number(r.vod_id)), [101, 102, 103, 104, 105, 106, 107, 108, 109, 110], 'the first pass tried the ten in table order');
        const second = await storage.runSweep();
        assert.strictEqual(second.demoted, 1, JSON.stringify(second));
        assert.strictEqual(await providerOf(111), 'b2', 'the demotable VOD left R2 on the next pass');
        assert.ok(!buckets['r2-bucket'].has(key), 'its R2 copy was removed');
        for (let id = 101; id <= 110; id++) {
            assert.strictEqual(await providerOf(id), 'r2', `VOD ${id} (B2 of another size) stays in R2`);
            assert.ok(buckets['r2-bucket'].has(`vods/vod-live-${id}-1726900000000.webm`), `VOD ${id} keeps its R2 copy`);
        }
        await db.run('DELETE FROM vods WHERE id BETWEEN 101 AND 111');
    });

    // legacy-promoted-demotes (control): an old cold VOD, its B2 copy without SHA-256 metadata and no local file, is
    // promoted (copied from B2, the R2 receipt recorded) and, idle again, demoted: R2 still shows that receipt.
    await check('legacy-promoted-demotes', async () => {
        const key = await addVod(3, 'b2');
        const up = await storage.promoteToR2(3, { trigger: 'admin', reason: 'test: a B2 copy from before receipts' });
        assert.strictEqual(up.ok, true, JSON.stringify(up));
        assert.deepStrictEqual(await rows(3), [['b2', null, null], ['r2', `md5:${crypto.createHash('md5').update(bytes).digest('hex')}`, hex(bytes)]],
            'the R2 receipt (its MD5 ETag) is recorded');
        const res = await storage.demoteFromR2(3, { trigger: 'admin', reason: 'test: idle' });
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        assert.strictEqual(await providerOf(3), 'b2');
        assert.ok(!buckets['r2-bucket'].has(key), 'the R2 copy is removed');
    });

    // legacy-receipt-changed-refuses: other bytes of the same size in R2 after the legacy promotion recorded its
    // receipt are newer than B2's: the demotion keeps the R2 copy, and a promotion does not take R2 for B2's bytes.
    await check('legacy-receipt-changed-refuses', async () => {
        const key = await addVod(4, 'b2');
        assert.strictEqual((await storage.promoteToR2(4, { trigger: 'admin', reason: 'test' })).ok, true);
        const other = crypto.randomBytes(bytes.length);
        buckets['r2-bucket'].set(key, { body: other, checksum: b64(other) });
        const res = await storage.demoteFromR2(4, { trigger: 'admin', reason: 'test: R2 changed after its receipt' });
        assert.strictEqual(res.ok, false, JSON.stringify(res));
        assert.strictEqual(await providerOf(4), 'r2');
        assert.ok(buckets['r2-bucket'].get(key).body.equals(other), 'the R2 copy stays');
        assert.ok(buckets['b2-bucket'].get(key).body.equals(bytes), 'the B2 copy stays');
        assert.strictEqual(storage.r2MatchesB2({ size: bytes.length, checksumSha256: b64(other) }, { size: bytes.length, metadataSha256: null },
            { b2: null, r2: b64(bytes), r2Sha: hex(bytes) }), false, 'the R2 copy does not stand for the B2 copy');
    });

    s3.close();
    assert.deepStrictEqual(unexpected, [], 'no other request reached the store');
    assert.deepStrictEqual(failed, [], `failed: ${failed.join(', ')}`);
    console.log('vod-legacy-receipt-demotion: an R2 receipt recorded beside a legacy B2 copy is held to; the demotion sweep rotates');
})().catch((err) => { console.error(err); process.exitCode = 1; process.exit(1); });
