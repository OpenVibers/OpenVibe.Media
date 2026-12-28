'use strict';
// A VOD's R2 copy is removed by a demotion only when B2 holds the same bytes. A multipart R2 SHA-256 is a composite
// ("…-N") that no whole-file hash compares with, so it proves the bytes only as the receipt a validated promotion
// recorded together with the whole-file SHA-256 it was checked against. Receipts recorded independently (the B2 one
// by a move, the R2 one by a repair of newer bytes) each match their own HEAD but say nothing about each other:
// such a demotion is refused and the R2 copy, the current one, stays. A fake S3 (B2 and R2 buckets) is spoken to by
// the real AWS SDK through the storage engine; it answers HEAD and DELETE only, so no byte is copied.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-demote-pair-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    // bucket → key → { size, meta (B2's x-amz-meta-sha256), checksum (R2's x-amz-checksum-sha256) }
    const buckets = { 'b2-bucket': new Map(), 'r2-bucket': new Map() };
    const deletes = [];
    const unexpected = [];
    const s3 = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const u = new URL(req.url, 'http://x');
            const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
            const key = rest.join('/');
            const store = buckets[bucket];
            if (!store) { res.writeHead(404); return res.end(); }
            if (req.method === 'HEAD') {
                if (!key) { res.writeHead(200); return res.end(); }
                const obj = store.get(key);
                if (!obj) { res.writeHead(404); return res.end(); }
                const headers = { 'Content-Length': obj.size, ETag: '"e"', 'Content-Type': 'video/webm' };
                if (obj.meta) headers['x-amz-meta-sha256'] = obj.meta;
                if (obj.checksum) {
                    headers['x-amz-checksum-sha256'] = obj.checksum;
                    headers['x-amz-checksum-type'] = /-\d+$/.test(obj.checksum) ? 'COMPOSITE' : 'FULL_OBJECT';
                }
                res.writeHead(200, headers);
                return res.end();
            }
            if (req.method === 'DELETE') { deletes.push(`${bucket}/${key}`); store.delete(key); res.writeHead(204); return res.end(); }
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
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-demote-pair' });

    const size = 64 * 1024 * 1024 + 1;              // two R2 parts: a composite store checksum
    const hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
    const partSum = (s) => crypto.createHash('sha256').update(s).digest('base64');
    const composite = (label) => storage.expectedR2Checksum({ uploadedParts: [{ ChecksumSHA256: partSum(`${label} 1`) }, { ChecksumSHA256: partSum(`${label} 2`) }] }, hex(label));
    const older = hex('the bytes B2 was given by the move to cold');
    const newer = hex('the rebuilt bytes a repair put in R2');

    const addVod = async (id, provider) => {
        const name = `vod-live-${id}-1726900000000.webm`;
        const key = `vods/${name}`;
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key, view_count, created_at) OVERRIDING SYSTEM VALUE
                VALUES (?, 'live', 't', ?, ?, 1, 'public', 60, ?, ?, 0, datetime('now')) RETURNING id`,
        [id, path.join(process.env.VOD_PATH, name), size, provider, key]);
        await model.sync('vod', id);
        return key;
    };
    // What each validated move or repair recorded on the copies' rows.
    const record = async (id, provider, set) => {
        const cols = Object.keys(set);
        const r = await db.run(`UPDATE media_locations SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE provider = ?
                AND object_id = (SELECT object_id FROM vods WHERE id = ?)`, [...cols.map((c) => set[c]), provider, id]);
        assert.strictEqual(r.changes, 1, `${provider} row of VOD ${id}`);
    };
    const providerOf = async (id) => (await db.get('SELECT storage_provider FROM vods WHERE id = ?', [id])).storage_provider;

    const failed = [];
    const check = async (name, fn) => {
        try { await fn(); console.log(`ok ${name}`); } catch (err) { failed.push(name); console.error(`not ok ${name}:`, err.message); }
    };

    // independent-receipts-refuse-demotion: B2's receipt is the older bytes (recorded by the move to cold); R2's receipt
    // was recorded by a repair that uploaded newer bytes. Each HEAD matches its own receipt; the R2 copy holds other
    // bytes than B2, so removing it would lose the current copy.
    await check('independent-receipts-refuse-demotion', async () => {
        const key = await addVod(1, 'r2');
        const r2Receipt = composite('newer');
        buckets['b2-bucket'].set(key, { size, meta: older });
        buckets['r2-bucket'].set(key, { size, checksum: r2Receipt });
        await record(1, 'b2', { provider_checksum: older });
        await record(1, 'r2', { provider_checksum: r2Receipt, checksum: newer });
        deletes.length = 0;
        const res = await storage.demoteFromR2(1, { trigger: 'admin', reason: 'test: independent receipts' });
        assert.strictEqual(res.ok, false, JSON.stringify(res));
        assert.deepStrictEqual(deletes, [], 'no DELETE was sent');
        assert.ok(buckets['r2-bucket'].has(key), 'the R2 copy stays');
        assert.strictEqual(await providerOf(1), 'r2', 'the row still plays from R2');
    });

    // unbound-r2-receipt-refuses-demotion: an R2 receipt recorded without the whole-file SHA-256 it was checked against
    // cannot be paired with any B2 receipt.
    await check('unbound-r2-receipt-refuses-demotion', async () => {
        const key = await addVod(2, 'r2');
        const r2Receipt = composite('unbound');
        buckets['b2-bucket'].set(key, { size, meta: older });
        buckets['r2-bucket'].set(key, { size, checksum: r2Receipt });
        await record(2, 'b2', { provider_checksum: older });
        await record(2, 'r2', { provider_checksum: r2Receipt, checksum: null });
        deletes.length = 0;
        const res = await storage.demoteFromR2(2, { trigger: 'admin', reason: 'test: unbound receipt' });
        assert.strictEqual(res.ok, false, JSON.stringify(res));
        assert.deepStrictEqual(deletes, []);
        assert.strictEqual(await providerOf(2), 'r2');
    });

    // paired-receipts-demote (control): the R2 receipt was recorded for the bytes the B2 receipt names.
    await check('paired-receipts-demote', async () => {
        const key = await addVod(3, 'r2');
        const r2Receipt = composite('older');
        buckets['b2-bucket'].set(key, { size, meta: older });
        buckets['r2-bucket'].set(key, { size, checksum: r2Receipt });
        await record(3, 'b2', { provider_checksum: older });
        await record(3, 'r2', { provider_checksum: r2Receipt, checksum: older });
        deletes.length = 0;
        const res = await storage.demoteFromR2(3, { trigger: 'admin', reason: 'test: paired receipts' });
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        assert.deepStrictEqual(deletes, [`r2-bucket/${key}`]);
        assert.strictEqual(await providerOf(3), 'b2');
    });

    // promotion-binds-r2-receipt: a promotion records the R2 receipt together with the B2 SHA-256 it was matched
    // against, so the later demotion can pair them. Both copies are there already: HEADs only, nothing copied.
    await check('promotion-binds-r2-receipt', async () => {
        const key = await addVod(4, 'b2');
        const single = Buffer.from(older, 'hex').toString('base64');
        buckets['b2-bucket'].set(key, { size, meta: older });
        buckets['r2-bucket'].set(key, { size, checksum: single });
        const res = await storage.promoteToR2(4, { trigger: 'admin', reason: 'test: binding' });
        assert.strictEqual(res.ok, true, JSON.stringify(res));
        const rows = await db.all(`SELECT provider, provider_checksum, checksum FROM media_locations
                WHERE object_id = (SELECT object_id FROM vods WHERE id = 4) AND provider IN ('b2', 'r2') ORDER BY provider`);
        assert.deepStrictEqual(rows.map((r) => [r.provider, r.provider_checksum, r.checksum]),
            [['b2', older, null], ['r2', single, older]], 'the R2 receipt carries the B2 bytes it was checked against');
    });

    // missing-current-evidence-gate: the pure admission gate on HEADs and recorded receipts. A receipt on record whose
    // HEAD names no SHA-256 now is missing evidence, not a copy stored before receipts: no. Only a copy with no
    // receipt recorded and none on its HEAD keeps the size check from before receipts.
    await check('missing-current-evidence-gate', async () => {
        const A = hex('A'), B = hex('B');
        const C = composite('C');
        const legacy = (n) => ({ size: n, metadataSha256: null, checksumSha256: null });
        const cases = [
            // [name, r2Head, b2Head, recorded, expected]
            ['recorded B2 receipt A, B2 metadata unknown, R2 composite C bound to B',
                { size: 12, checksumSha256: C }, { size: 12, metadataSha256: null }, { b2: A, r2: C, r2Sha: B }, false],
            ['recorded B2 receipt, B2 metadata unknown, R2 bound to it',
                { size: 12, checksumSha256: C }, { size: 12, metadataSha256: null }, { b2: A, r2: C, r2Sha: A }, false],
            ['recorded B2 receipt, B2 metadata unknown, legacy R2',
                legacy(12), { size: 12, metadataSha256: null }, { b2: A }, false],
            ['recorded R2 receipt, R2 HEAD names no SHA-256',
                { size: 12, checksumSha256: null }, { size: 12, metadataSha256: null }, { r2: C, r2Sha: A }, false],
            ['matching pair', { size: 12, checksumSha256: C }, { size: 12, metadataSha256: A }, { b2: A, r2: C, r2Sha: A }, true],
            ['independent receipts', { size: 12, checksumSha256: C }, { size: 12, metadataSha256: A }, { b2: A, r2: C, r2Sha: B }, false],
            ['unbound R2 receipt', { size: 12, checksumSha256: C }, { size: 12, metadataSha256: A }, { b2: A, r2: C, r2Sha: null }, false],
            ['receiptless legacy, equal size', legacy(12), legacy(12), {}, true],
            ['both read once, same bytes', { ...legacy(12), etag: 'r' }, { ...legacy(12), etag: 'b' }, { b2Read: { sha: A, etag: 'b' }, r2Read: { sha: A, etag: 'r' } }, true],
            ['both read once, other bytes', { ...legacy(12), etag: 'r' }, { ...legacy(12), etag: 'b' }, { b2Read: { sha: A, etag: 'b' }, r2Read: { sha: B, etag: 'r' } }, false],
            ['B2 read once, another revision now', legacy(12), { ...legacy(12), etag: 'b2' }, { b2Read: { sha: A, etag: 'b' } }, false],
            ['B2 read once, R2 bound to other bytes', { size: 12, checksumSha256: C }, { ...legacy(12), etag: 'b' }, { b2Read: { sha: A, etag: 'b' }, r2: C, r2Sha: B }, false],
            ['B2 read once, R2 bound to the same bytes', { size: 12, checksumSha256: C }, { ...legacy(12), etag: 'b' }, { b2Read: { sha: A, etag: 'b' }, r2: C, r2Sha: A }, true],
            ['receiptless legacy, different size', legacy(12), legacy(13), {}, false],
        ];
        const wrong = cases.filter(([, r2, b2, rec, want]) => storage.r2MatchesB2(r2, b2, rec) !== want).map(([n]) => n);
        assert.deepStrictEqual(wrong, [], 'every case answers as expected');
    });

    // missing-b2-metadata-refuses-demotion: the review's input. B2's receipt A is recorded, but B2's HEAD names no
    // SHA-256 now; R2 holds a composite C recorded for bytes B. Nothing proves B2 holds R2's bytes: the R2 copy stays.
    await check('missing-b2-metadata-refuses-demotion', async () => {
        const key = await addVod(5, 'r2');
        const r2Receipt = composite('newer');
        buckets['b2-bucket'].set(key, { size });
        buckets['r2-bucket'].set(key, { size, checksum: r2Receipt });
        await record(5, 'b2', { provider_checksum: older });
        await record(5, 'r2', { provider_checksum: r2Receipt, checksum: newer });
        deletes.length = 0;
        const res = await storage.demoteFromR2(5, { trigger: 'admin', reason: 'test: missing B2 metadata' });
        assert.strictEqual(res.ok, false, JSON.stringify(res));
        assert.deepStrictEqual(deletes, [], 'no DELETE was sent');
        assert.ok(buckets['r2-bucket'].has(key), 'the R2 copy stays');
        assert.strictEqual(await providerOf(5), 'r2', 'the row still plays from R2');
    });

    // missing-b2-metadata-refuses-promotion (the twin path): the same copies, no local file. A promotion neither copies
    // B2's unknown bytes over R2 (the store answers only HEAD and DELETE: a GET or PUT is recorded as unexpected) nor
    // clears B2's receipt, which would make a later demotion take B2 for a copy stored before receipts.
    await check('missing-b2-metadata-refuses-promotion', async () => {
        const key = await addVod(6, 'r2');
        const r2Receipt = composite('newer');
        buckets['b2-bucket'].set(key, { size });
        buckets['r2-bucket'].set(key, { size, checksum: r2Receipt });
        await record(6, 'b2', { provider_checksum: older });
        await record(6, 'r2', { provider_checksum: r2Receipt, checksum: newer });
        deletes.length = 0;
        const seen = unexpected.length;
        const res = await storage.promoteToR2(6, { trigger: 'admin', reason: 'test: missing B2 metadata' });
        assert.strictEqual(res.ok, false, JSON.stringify(res));
        assert.deepStrictEqual(unexpected.slice(seen), [], 'nothing was read from B2 or written to R2');
        assert.deepStrictEqual(deletes, []);
        const b2 = await db.get(`SELECT provider_checksum FROM media_locations WHERE provider = 'b2'
                AND object_id = (SELECT object_id FROM vods WHERE id = 6)`);
        assert.strictEqual(b2.provider_checksum, older, 'the B2 receipt stays on record');
        const demoted = await storage.demoteFromR2(6, { trigger: 'admin', reason: 'test: after the refused promotion' });
        assert.strictEqual(demoted.ok, false, JSON.stringify(demoted));
        assert.ok(buckets['r2-bucket'].has(key), 'the R2 copy stays');
    });

    s3.close();
    assert.deepStrictEqual(unexpected, [], 'only HEAD and DELETE reached the store');
    assert.deepStrictEqual(failed, [], `failed: ${failed.join(', ')}`);
    console.log('vod-demotion-paired-receipts: independent or unbound receipts never remove the R2 copy; a paired one does');
})().catch((err) => { console.error(err); process.exitCode = 1; });
