'use strict';
// Popular recordings reach R2 again (12-28..12-30: every promotion failed with R2's 501 "Header 'x-amz-checksum-sha256'
// with value '…' not implemented", 0 promoted). A fake S3 speaks R2's multipart API to the real AWS SDK: ETags are the
// MD5 of a PUT or of the parts' MD5s ("-N"), and a header it does not take gets R2's 501 with the text from the log.
//   refusing   R2 refuses what the copy sends: the probe asks before any B2 byte is read, each refused recording waits,
//              the third refusal in a row stops the round, /api/ready's fast_copies is degraded.
//   accepting  R2 as it is (refuses only x-amz-checksum-sha256): the copy goes, proved by MD5 composite + size, recorded.
//   breaking   R2 drops the connection on part 2: the copy fails, nothing is recorded, it is no refusal.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-r2-refusal-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const MiB = 1024 * 1024;
    const size = 64 * MiB + 3 * MiB + 7;                  // two parts of the 64 MiB the copy cuts
    const pattern = crypto.randomBytes(MiB);
    const wholeSha = (() => { const h = crypto.createHash('sha256'); for (let at = 0; at < size; at += MiB) h.update(pattern.subarray(0, Math.min(MiB, size - at))); return h.digest('hex'); })();

    const b2Keys = new Set();
    const r2 = new Map();                                  // key → { size, etag }
    const uploads = new Map();                             // uploadId → { key, parts: Map(n → { md5, size }) }
    const PROBE = '_ov-probe/r2-upload-shape';
    // probeShort: R2's HEAD of the probe names one byte fewer than were sent; badPartKey: R2 answers part 2 of an upload
    // to this key (the probe's, or a recording's) with an ETag that is not the MD5 of the part.
    const fake = { refuse: ['x-amz-checksum-crc32'], breakPart: null, b2Bytes: 0, b2Gets: 0, probeShort: false, badPartKey: null };
    const refusal = (res, name, value) => {
        res.writeHead(501, { 'Content-Type': 'application/xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>NotImplemented</Code><Message>Header '${name}' with value '${value}' not implemented</Message></Error>`);
    };
    const s3 = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
        const key = rest.join('/');
        if (bucket === 'b2-bucket') {
            req.resume();
            if (!key) { res.writeHead(200); return res.end(); }
            if (!b2Keys.has(key)) { res.writeHead(404); return res.end(); }
            const headers = { 'Content-Length': size, ETag: '"b2"', 'Content-Type': 'video/mp4', 'x-amz-meta-sha256': wholeSha };
            res.writeHead(200, headers);
            if (req.method === 'HEAD') return res.end();
            fake.b2Gets++;
            let at = 0;
            const pump = () => {
                while (at < size) {
                    const chunk = pattern.subarray(0, Math.min(MiB, size - at));
                    at += chunk.length; fake.b2Bytes += chunk.length;
                    if (!res.write(chunk)) return res.once('drain', pump);
                }
                res.end();
            };
            res.on('close', () => { at = size; });
            return pump();
        }
        if (bucket !== 'r2-bucket') { req.resume(); res.writeHead(404); return res.end(); }
        const refused = fake.refuse.find((h) => req.headers[h] || String(req.headers['x-amz-trailer'] || '').includes(h));
        const uploadId = u.searchParams.get('uploadId');
        const partNumber = Number(u.searchParams.get('partNumber')) || null;
        if (partNumber && fake.breakPart === partNumber) { req.socket.destroy(); return; }
        const md5 = crypto.createHash('md5');
        const raw = [];
        let n = 0;
        req.on('data', (c) => { md5.update(c); n += c.length; if (req.method === 'POST') raw.push(c); });
        req.on('end', () => {
            if (refused) return refusal(res, refused, req.headers[refused] || 'trailer');
            if (!key) { res.writeHead(200); return res.end(); }
            if (req.method === 'HEAD') {
                const obj = r2.get(key);
                if (!obj) { res.writeHead(404); return res.end(); }
                res.writeHead(200, { 'Content-Length': obj.size - (fake.probeShort && key === PROBE ? 1 : 0), ETag: `"${obj.etag}"`, 'Content-Type': 'video/mp4' });
                return res.end();
            }
            if (req.method === 'DELETE') { if (uploadId) uploads.delete(uploadId); else r2.delete(key); res.writeHead(204); return res.end(); }
            if (req.method === 'POST' && u.searchParams.has('uploads')) {
                const id = crypto.randomBytes(8).toString('hex');
                uploads.set(id, { key, parts: new Map() });
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                return res.end(`<InitiateMultipartUploadResult><Bucket>r2-bucket</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
            }
            if (req.method === 'PUT' && uploadId) {
                const digest = md5.digest('hex');
                uploads.get(uploadId).parts.set(partNumber, { md5: digest, size: n });
                const badPart = fake.badPartKey === key && partNumber === 2;
                res.writeHead(200, { ETag: `"${badPart ? '0'.repeat(32) : digest}"` });
                return res.end();
            }
            if (req.method === 'POST' && uploadId) {
                const up = uploads.get(uploadId);
                const numbers = [...Buffer.concat(raw).toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
                const composite = crypto.createHash('md5');
                for (const p of numbers) composite.update(Buffer.from(up.parts.get(p).md5, 'hex'));
                const etag = `${composite.digest('hex')}-${numbers.length}`;
                r2.set(up.key, { size: numbers.reduce((s, p) => s + up.parts.get(p).size, 0), etag });
                uploads.delete(uploadId);
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                return res.end(`<CompleteMultipartUploadResult><Bucket>r2-bucket</Bucket><Key>${up.key}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`);
            }
            if (req.method === 'PUT') { const etag = md5.digest('hex'); r2.set(key, { size: n, etag }); res.writeHead(200, { ETag: `"${etag}"` }); return res.end(); }
            res.writeHead(405); res.end();
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    // The SDK's checksum defaults stay as production runs them (no AWS_REQUEST_CHECKSUM_CALCULATION here).
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'),
        MEDIA_DATA_DIR: dir('data'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    const { providerChecksumVerdict } = require('../server/objects/reconcile');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-promotion' });
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });

    const keyOf = (id) => `vods/vod-live-${id}-1726900000000.mp4`;
    for (let id = 7290; id <= 7294; id++) {
        b2Keys.add(keyOf(id));
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key, view_count, last_accessed_at, created_at) OVERRIDING SYSTEM VALUE
                VALUES (?, 'live', 't', ?, ?, 1, 'public', 60, 'b2', ?, 50, datetime('now', ?), datetime('now', '-10 days'))`,
        [id, path.join(process.env.VOD_PATH, path.basename(keyOf(id))), size, keyOf(id), `-${7294 - id} minutes`]);
        await model.sync('vod', id);
    }
    const providerOf = async (id) => (await db.get('SELECT storage_provider FROM vods WHERE id = ?', [id])).storage_provider;
    const r2Row = async (id) => await db.get(`SELECT provider_checksum, checksum FROM media_locations
            WHERE object_id = (SELECT object_id FROM vods WHERE id = ?) AND provider = 'r2'`, [id]);

    const failed = [];
    const check = async (name, fn) => {
        try { await fn(); console.log(`ok ${name}`); } catch (err) { failed.push(`${name} (${String(err.message).split("\n")[0].slice(0, 1000)})`); console.error(`not ok ${name}:`, err.stack); }
    };

    await check('refusing store: no B2 byte, back-off, the round stops on the third, degraded', async () => {
        const first = await storage.runSweep();
        assert.strictEqual(first.promoted, 0, JSON.stringify(first));
        assert.strictEqual((first.errors || []).length, 3, 'three tries, then the round stops');
        assert.match(first.promotionsStopped, /R2 refused 3 copies in a row: Header 'x-amz-checksum-crc32' with value '…' not implemented/);
        assert.deepStrictEqual([fake.b2Gets, fake.b2Bytes], [0, 0], 'a refused try reads nothing from B2');
        const ready = storage.fastCopiesReady();
        assert.deepStrictEqual([ready.ok, ready.error], [false, 'fast copies: refused by the store']);
        assert.strictEqual(ready.detail.refused_recordings_waiting, 3);
        const readiness = require('../server/observability').createMediaReadiness({ release: 't', db, config: require('../server/config'),
            auth: { jwksLoaded: () => true }, recorder: { activeCount: () => 0 }, events: { status: async () => ({ enabled: false }) },
            remote: { configured: () => true, probe: async () => ({ ok: true }), fastCopies: () => storage.fastCopiesReady() } });
        const body = await readiness.run();
        assert.ok(body.degraded.includes('fast_copies'), JSON.stringify(body.degraded));
        assert.match(JSON.stringify(body.checks.fast_copies), /fast copies: refused by the store/);

        const second = await storage.runSweep();
        assert.strictEqual(second.promotionsBackedOff, 3, 'the refused recordings wait hours, not one sweep');
        assert.strictEqual((second.errors || []).length, 2);
        assert.strictEqual(second.promotionsStopped, undefined, 'two refusals do not stop a round');
        assert.deepStrictEqual([fake.b2Gets, fake.b2Bytes], [0, 0]);
        for (let id = 7290; id <= 7294; id++) assert.strictEqual(await providerOf(id), 'b2');
    });

    // R2 takes the probe's upload but its proof does not hold: its HEAD names a size one byte short, or a part's ETag is
    // not the MD5 of the part sent. The probe's bytes come from memory, so that is R2 refusing it, like the 501: the
    // recording waits, three in a row stop the round, fast_copies is degraded; nothing is read from B2.
    const realNow = Date.now;
    let skew = 0;
    Date.now = () => realNow() + skew;
    await check('a probe whose proof fails (size one byte short, a part ETag) is a refusal: back-off, stop, degraded', async () => {
        fake.refuse = ['x-amz-checksum-sha256'];
        skew += 7 * 3600e3;                                // the 501s above are past their back-off
        fake.probeShort = true;
        try {
            const first = await storage.runSweep();
            assert.strictEqual(first.promoted, 0, JSON.stringify(first));
            assert.strictEqual(first.promotionsBackedOff, 0, 'every earlier refusal is past its back-off');
            assert.strictEqual((first.errors || []).length, 3, `three tries, then the round stops: ${JSON.stringify(first.errors)}`);
            assert.strictEqual(first.promotionsStopped, 'R2 refused 3 copies in a row: R2 copy size did not match the uploaded bytes');
            const ready = storage.fastCopiesReady();
            assert.deepStrictEqual([ready.ok, ready.detail.refusal, ready.detail.refused_recordings_waiting],
                [false, 'R2 copy size did not match the uploaded bytes', 3]);
            const second = await storage.runSweep();
            assert.deepStrictEqual([second.promotionsBackedOff, (second.errors || []).length], [3, 2], 'the short ones wait; the other two are tried');
            assert.strictEqual(storage.fastCopiesReady().detail.refused_recordings_waiting, 5);
            fake.probeShort = false;
            fake.badPartKey = PROBE;
            const part = await storage.promoteToR2(7290, { trigger: 'admin', reason: 'test' });
            assert.strictEqual(part.ok, false);
            assert.strictEqual(part.refused, 'R2 part ETag is not the MD5 of the bytes sent', JSON.stringify(part));
            assert.deepStrictEqual([fake.b2Gets, fake.b2Bytes], [0, 0], 'a probe refused reads nothing from B2');
            for (let id = 7290; id <= 7294; id++) assert.strictEqual(await providerOf(id), 'b2');
        } finally { fake.probeShort = false; fake.badPartKey = null; }
    });

    await check('waiting recordings do not fill the sweep\'s limit: an eligible one beyond them is tried', async () => {
        // Five recordings wait out a refusal (the default limit is five): R2 refuses three, then the other two.
        skew += 7 * 3600e3;
        fake.refuse = ['x-amz-checksum-crc32'];
        const refusedFirst = await storage.runSweep();
        const refusedThen = await storage.runSweep();
        assert.deepStrictEqual([(refusedFirst.errors || []).length, refusedThen.promotionsBackedOff, (refusedThen.errors || []).length], [3, 3, 2]);
        assert.strictEqual(storage.fastCopiesReady().detail.refused_recordings_waiting, 5);
        fake.refuse = ['x-amz-checksum-sha256'];
        // Then a sixth, accessed half an hour before the oldest of them (so the sweep's order puts it last), is eligible;
        // R2 takes copies again. (datetime('now') follows the moved clock: the time is taken from the oldest row.)
        const id = 7289;
        const oldest = String((await db.get('SELECT last_accessed_at FROM vods WHERE id = 7290')).last_accessed_at);
        const earlier = new Date(Date.parse(`${oldest.replace(' ', 'T').replace(/Z$/, '')}Z`) - 30 * 60e3).toISOString().slice(0, 19).replace('T', ' ');
        b2Keys.add(keyOf(id));
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key, view_count, last_accessed_at, created_at) OVERRIDING SYSTEM VALUE
                VALUES (?, 'live', 't', ?, ?, 1, 'public', 60, 'b2', ?, 50, ?, datetime('now', '-10 days'))`,
        [id, path.join(process.env.VOD_PATH, path.basename(keyOf(id))), size, keyOf(id), earlier]);
        const order = await db.all(`SELECT id FROM vods WHERE id BETWEEN 7289 AND 7294 ORDER BY last_accessed_at DESC, id DESC`);
        assert.deepStrictEqual(order.map((r) => r.id), [7294, 7293, 7292, 7291, 7290, 7289], 'the sixth comes after the five waiting ones');
        await model.sync('vod', id);
        try {
            assert.strictEqual(storage.getSettings().r2MaxPerSweep, 5);
            const sweep = await storage.runSweep();
            assert.strictEqual(sweep.promotionsBackedOff, 5, JSON.stringify(sweep));
            assert.strictEqual(sweep.promoted, 1, `the sixth is promoted: ${JSON.stringify(sweep.errors)}`);
            assert.strictEqual(await providerOf(id), 'r2');
            assert.strictEqual(storage.fastCopiesReady().ok, true, 'a copy that went clears the degraded state');
            const down = await storage.demoteFromR2(id, { trigger: 'admin', reason: 'test' });
            assert.strictEqual(down.ok, true, JSON.stringify(down));
        } finally {
            await db.run('DELETE FROM vods WHERE id = ?', [id]);
            b2Keys.delete(keyOf(id));
            fake.b2Bytes = 0; fake.b2Gets = 0;
        }
    });

    await check('accepting store (R2 as it is): copied, proved by the MD5 composite and the size, recorded', async () => {
        fake.refuse = ['x-amz-checksum-sha256'];
        const result = await storage.promoteToR2(7294, { trigger: 'admin', reason: 'test' });
        assert.strictEqual(result.ok, true, JSON.stringify(result));
        assert.strictEqual(result.proof, `md5-composite + size ${size}`);
        assert.strictEqual(fake.b2Bytes, size, 'one read of the recording');
        assert.strictEqual(await providerOf(7294), 'r2');
        const stored = r2.get(keyOf(7294));
        assert.ok(/-2$/.test(stored.etag) && stored.size === size);
        const row = await r2Row(7294);
        assert.deepStrictEqual([row.provider_checksum, row.checksum], [`md5:${stored.etag}`, wholeSha], 'the receipt names its kind and its bytes');
        const head = await storage.headObject('r2', keyOf(7294));
        assert.strictEqual(providerChecksumVerdict({ provider: 'r2', provider_checksum: row.provider_checksum }, head), 'match');
        assert.strictEqual(providerChecksumVerdict({ provider: 'r2', provider_checksum: row.provider_checksum }, { ...head, etag: '"0123-2"' }), 'mismatch');
        assert.strictEqual(storage.fastCopiesReady().ok, true, 'a copy that went clears the degraded state');
        assert.ok(!r2.has('_ov-probe/r2-upload-shape'), 'the probe object is removed');
        // The pair recorded (B2's SHA-256, R2's MD5 composite bound to it) lets the demotion match by HEAD alone; R2 holding
        // other bytes under the same key does not.
        const b2Head = await storage.headObject('b2', keyOf(7294));
        const recorded = { b2: wholeSha, r2: row.provider_checksum, r2Sha: wholeSha };
        assert.strictEqual(storage.r2HoldsB2Bytes(head, b2Head, recorded), true);
        assert.strictEqual(storage.r2HoldsB2Bytes({ ...head, etag: '"00000000000000000000000000000000-2"' }, b2Head, recorded), false);
        assert.strictEqual(storage.r2HoldsB2Bytes(head, b2Head, { ...recorded, r2Sha: 'f'.repeat(64) }), false, 'a receipt bound to other bytes is no pair');
        const down = await storage.demoteFromR2(7294, { trigger: 'admin', reason: 'test' });
        assert.strictEqual(down.ok, true, JSON.stringify(down));
        assert.ok(!r2.has(keyOf(7294)));
    });

    await check('breaking store: R2 drops part 2, the copy fails, nothing is recorded, no refusal', async () => {
        fake.breakPart = 2;
        const before = fake.b2Bytes;
        const result = await storage.promoteToR2(7293, { trigger: 'admin', reason: 'test' });
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.refused, undefined, JSON.stringify(result));
        assert.ok(fake.b2Bytes - before <= size, `at most one read (${fake.b2Bytes - before} bytes)`);
        assert.strictEqual(await providerOf(7293), 'b2');
        assert.ok(!r2.has(keyOf(7293)), 'no object completed at the key');
        assert.ok(!(await r2Row(7293))?.provider_checksum, 'no receipt');
        assert.strictEqual(storage.fastCopiesReady().ok, true);
        fake.breakPart = null;
    });

    await check('a recording\'s copy whose part ETag is not its MD5 is refused and voids the probe pass', async () => {
        fake.refuse = ['x-amz-checksum-sha256'];
        fake.badPartKey = keyOf(7292);
        try {
            const result = await storage.promoteToR2(7292, { trigger: 'admin', reason: 'test' });
            assert.strictEqual(result.ok, false);
            assert.strictEqual(result.refused, 'R2 part ETag is not the MD5 of the bytes sent', JSON.stringify(result));
            assert.strictEqual(await providerOf(7292), 'b2');
            assert.ok(!(await r2Row(7292))?.provider_checksum, 'no receipt');
        } finally { fake.badPartKey = null; }
        // R2 now refuses what the copies send: the next copy asks it first, and reads no byte of its recording from B2.
        fake.refuse = ['x-amz-checksum-crc32'];
        const read = fake.b2Bytes;
        const next = await storage.promoteToR2(7291, { trigger: 'admin', reason: 'test' });
        assert.ok(next.refused, JSON.stringify(next));
        assert.strictEqual(fake.b2Bytes, read, 'the next copy asked R2 first and read nothing from B2');
    });

    s3.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.deepStrictEqual(failed, [], `failed: ${failed.join(', ')}`);
    console.log('r2-promotion-refusal: R2 refusals cost no B2 read and stop the round; accepted copies are proved by MD5 + size');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
