'use strict';
// Legacy copies get a store SHA-256 by HEAD or one bounded full read. Later checks use HEAD only.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-legacy-audit-'));
    for (const [name, sub] of Object.entries({ VOD_PATH: 'vods', CLIPS_PATH: 'clips', FILES_PATH: 'files',
        THUMBNAILS_PATH: 'thumbs', PASTES_PATH: 'pastes', OBJECTS_PATH: 'objects', ASSETS_PATH: 'assets' })) {
        process.env[name] = path.join(root, sub);
        fs.mkdirSync(process.env[name], { recursive: true });
    }
    // An inert fake B2 on loopback behind the real SDK and reader: it answers Range and (when told to) If-Match the
    // way S3 does, and counts every body byte it sends, which is what a read costs.
    const store = new Map();
    let honourIfMatch = true, sent = 0, gets = 0;
    const s3 = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const [, , ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
            const obj = store.get(rest.join('/'));
            if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
            gets++;
            if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>NoSuchKey</Code></Error>'); }
            if (honourIfMatch && req.headers['if-match'] && req.headers['if-match'] !== obj.etag) {
                res.writeHead(412, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>PreconditionFailed</Code></Error>');
            }
            const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
            const body = range ? obj.body.subarray(Number(range[1]), Number(range[2]) + 1) : obj.body;
            sent += body.length;
            res.writeHead(range ? 206 : 200, { 'Content-Length': body.length, ETag: obj.etag, 'Content-Type': 'application/octet-stream',
                ...(range ? { 'Content-Range': `bytes ${range[1]}-${Number(range[1]) + body.length - 1}/${obj.body.length}` } : {}) });
            res.end(body);
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    s3.unref();
    Object.assign(process.env, { MEDIA_B2_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, MEDIA_B2_BUCKET: 'b2-bucket',
        MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004', MEDIA_R2_ENDPOINT: '',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED' });
    // Run alone (no preload): a fresh migrated PGlite of its own.
    if (!globalThis.__ovMediaTestDb) process.env.MEDIA_PGLITE_DIR = path.join(root, 'pglite');
    const db = require('../server/db/database');
    await db.initDb();
    const model = require('../server/objects/model');
    const job = require('../server/objects/verify-job');
    const audit = require('../server/objects/legacy-audit');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    const bytes = Buffer.from('legacy bytes');
    const sum = crypto.createHash('sha256').update(bytes).digest('hex');
    const create = async (provider, key, bucket = null) => {
        const id = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
            size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
        await model.upsertLocation(id, { provider, bucket, key, state: 'pending', size_bytes: bytes.length, checksum: sum });
        return await model.getObject(id);
    };
    const locOf = (id) => db.get('SELECT * FROM media_locations WHERE object_id = ?', [id]);
    const noUpload = async () => { throw new Error('unexpected upload'); };

    // read-budget-is-bounded: HEAD saw 12 bytes at revision v1 and 12 were reserved; the key now holds 13 (v2).
    // The real reader asks for the reserved range of the seen revision only, so at most 12 bytes ever leave the store.
    const grown = await create('b2', 'legacy/grown');
    store.set('legacy/grown', { body: Buffer.concat([bytes, Buffer.from('!')]), etag: '"v2"' });
    const seen = async () => ({ size: bytes.length, etag: '"v1"' });
    const before = await audit.remaining();
    let run = await job.runOnce({ batch: 1, head: seen, upload: noUpload });
    assert.strictEqual(gets, 1, 'the audit read was attempted through the real reader');
    assert.ok(sent <= bytes.length, `consumed ${sent} bytes, reserved ${bytes.length}`);
    assert.strictEqual(sent, 0, 'another revision than the HEAD saw is refused before its body is sent');
    assert.strictEqual(run.unverifiable, 1);
    assert.strictEqual((await locOf(grown.id)).provider_checksum, null);
    honourIfMatch = false; // a store that ignores If-Match still sends only the reserved range, and its length refuses it
    run = await job.runOnce({ batch: 1, head: seen, upload: noUpload });
    assert.strictEqual(gets, 2);
    assert.ok(sent <= bytes.length, `consumed ${sent} bytes, reserved ${bytes.length}`);
    assert.strictEqual(run.unverifiable, 1);
    assert.strictEqual((await locOf(grown.id)).provider_checksum, null, 'a grown copy is never proven');
    assert.strictEqual(before - await audit.remaining(), bytes.length * 2, 'each attempt reserved exactly what HEAD reported');
    await assert.rejects(job.defaultRead('b2', 'legacy/grown', {}), /reserved byte limit/, 'an unbounded audit read is refused');
    await assert.rejects(job.defaultRead('b2', 'legacy/grown', { maxBytes: 12, etag: '"v1"', bucket: 'other-bucket' }), /bucket/);
    assert.strictEqual(gets, 2, 'a refused read sends no request');
    honourIfMatch = true;
    store.set('legacy/grown', { body: bytes, etag: '"v1"' });
    sent = 0;
    run = await job.runOnce({ batch: 1, head: seen, upload: noUpload });
    assert.strictEqual(run.good, 1, 'the revision HEAD saw, at the reserved length, is audited');
    assert.strictEqual(sent, bytes.length);
    const proven = await locOf(grown.id);
    assert.deepStrictEqual([proven.provider_checksum, proven.provider_etag, proven.state], [sum, '"v1"', 'present']);

    // bucket-change-clears-proof: the same key and checksum in another bucket is another copy, never yet verified.
    const moved = await create('b2', 'legacy/moved', 'bucket-a');
    await job.verifyObject(moved, { upload: noUpload, hashMaxBytes: 0, repairCorrupt: false, budget: { left: 0 },
        head: async () => ({ size: bytes.length, metadataSha256: sum, etag: 'a' }), read: async () => { throw new Error('unexpected read'); } });
    const inA = await locOf(moved.id);
    assert.deepStrictEqual([inA.state, inA.provider_checksum, inA.bucket], ['present', sum, 'bucket-a']);
    await model.upsertLocation(moved.id, { provider: 'b2', bucket: 'bucket-b', key: 'legacy/moved', state: 'pending', size_bytes: bytes.length, checksum: sum });
    const inB = await locOf(moved.id);
    assert.deepStrictEqual([inB.bucket, inB.state, inB.provider_checksum, inB.provider_etag, inB.verified_at], ['bucket-b', 'pending', null, null, null],
        'a bucket change clears the old copy\'s proof');
    // The same bucket named again keeps what was proven about it.
    const same = await create('b2', 'legacy/same', 'bucket-a');
    await model.upsertLocation(same.id, { provider: 'b2', bucket: 'bucket-a', key: 'legacy/same', state: 'present', size_bytes: bytes.length, checksum: sum, providerChecksum: sum, verified: true });
    await model.upsertLocation(same.id, { provider: 'b2', bucket: 'bucket-a', key: 'legacy/same', state: 'pending' });
    assert.deepStrictEqual([(await locOf(same.id)).state, (await locOf(same.id)).provider_checksum], ['present', sum]);
    // A bucket change while the audit reads binds nothing: the bytes read were bucket A's.
    const racing = await create('b2', 'legacy/racing', 'bucket-a');
    const switching = await job.verifyObject(racing, { upload: noUpload, hashMaxBytes: 0, repairCorrupt: false, budget: { left: 0 },
        head: async () => ({ size: bytes.length, etag: 'a1' }),
        read: async () => {
            await model.upsertLocation(racing.id, { provider: 'b2', bucket: 'bucket-b', key: 'legacy/racing', state: 'pending', size_bytes: bytes.length, checksum: sum });
            return { sha256: sum, size: bytes.length };
        } });
    assert.strictEqual(switching.locations[0].unverifiable, true);
    const raced = await locOf(racing.id);
    assert.deepStrictEqual([raced.bucket, raced.state, raced.provider_checksum, raced.provider_etag], ['bucket-b', 'pending', null, null]);
    // A HEAD of bucket A that finds nothing is no verdict on the copy in bucket B either.
    const gone = await create('b2', 'legacy/gone', 'bucket-a');
    const goneCheck = await job.verifyObject(gone, { upload: noUpload, hashMaxBytes: 0, repairCorrupt: false, budget: { left: 0 },
        head: async () => { await model.upsertLocation(gone.id, { provider: 'b2', bucket: 'bucket-b', key: 'legacy/gone', state: 'pending' }); return null; },
        read: async () => { throw new Error('unexpected read'); } });
    assert.strictEqual(goneCheck.locations[0].unverifiable, true);
    assert.strictEqual((await locOf(gone.id)).state, 'pending');
    // The twin path, reconcile --verify, writes its verdicts through the same binding.
    const rec = await create('b2', 'legacy/reconciled', 'bucket-a');
    await require('../server/objects/reconcile').reconcile({ verify: true, head: async (_p, key) => {
        if (key !== 'legacy/reconciled') return undefined;
        await model.upsertLocation(rec.id, { provider: 'b2', bucket: 'bucket-b', key, state: 'pending' });
        return null;
    } });
    assert.strictEqual((await locOf(rec.id)).state, 'pending', 'reconcile writes no bucket A verdict on the bucket B copy');
    // The real HEAD does not judge a copy recorded in another bucket by the configured one.
    assert.strictEqual(await require('../server/objects/reconcile').defaultHead('b2', 'legacy/gone', 'bucket-a'), undefined);

    const auditedBefore = audit.LIMIT - await audit.remaining();
    const opts = { upload: async () => { throw new Error('unexpected upload'); }, hashMaxBytes: 0,
        repairCorrupt: false, budget: { left: 0 } };
    let reads = 0;
    const b2 = await create('b2', 'legacy/b2');
    const b2Check = await job.verifyObject(b2, { ...opts,
        head: async () => ({ size: bytes.length, metadataSha256: sum, etag: 'old' }),
        read: async () => { reads++; throw new Error('unexpected read'); } });
    assert.deepStrictEqual(b2Check.good_providers, ['b2']);
    assert.strictEqual(reads, 0);
    const b2Loc = await db.get('SELECT provider_checksum, provider_etag FROM media_locations WHERE object_id = ?', [b2.id]);
    assert.strictEqual(b2Loc.provider_checksum, sum);
    assert.strictEqual(b2Loc.provider_etag, null);

    const nativeR2 = await create('r2', 'legacy/native-r2');
    const nativeCheck = await job.verifyObject(nativeR2, { ...opts,
        head: async () => ({ size: bytes.length, checksumSha256: Buffer.from(sum, 'hex').toString('base64') }),
        read: async () => { reads++; throw new Error('unexpected read'); } });
    assert.deepStrictEqual(nativeCheck.good_providers, ['r2']);
    assert.strictEqual(reads, 0);

    const r2 = await create('r2', 'legacy/r2');
    const head = async () => ({ size: bytes.length, etag: 'old-revision' });
    const read = async () => { reads++; return { sha256: sum, size: bytes.length }; };
    const once = await job.verifyObject(r2, { ...opts, head, read });
    assert.deepStrictEqual(once.good_providers, ['r2']);
    assert.strictEqual(reads, 1);
    const r2Loc = await db.get('SELECT provider_checksum, provider_etag FROM media_locations WHERE object_id = ?', [r2.id]);
    assert.strictEqual(r2Loc.provider_checksum, sum);
    assert.strictEqual(r2Loc.provider_etag, 'old-revision');
    const again = await job.verifyObject(r2, { ...opts, head, read });
    assert.deepStrictEqual(again.good_providers, ['r2']);
    assert.strictEqual(reads, 1, 'a legacy copy is never read again after its audit');
    const replaced = await job.verifyObject(r2, { ...opts, head: async () => ({ size: bytes.length, etag: 'new-revision' }), read });
    assert.strictEqual(replaced.locations[0].state, 'corrupt');
    assert.strictEqual(reads, 1);

    const mismatched = await create('r2', 'legacy/mismatched');
    const wrongSum = crypto.createHash('sha256').update('wrong bytes!').digest('hex');
    const wrongRead = async () => ({ sha256: wrongSum, size: bytes.length });
    const wrong = await job.verifyObject(mismatched, { ...opts, head, read: wrongRead });
    assert.strictEqual(wrong.locations[0].state, 'corrupt');
    const wrongAgain = await job.verifyObject(mismatched, { ...opts, head, read: wrongRead });
    assert.strictEqual(wrongAgain.locations[0].state, 'corrupt', 'audited wrong bytes cannot become good on the next HEAD');

    const unknown = await create('r2', 'legacy/unknown');
    const withoutProof = await job.verifyObject(unknown, { ...opts, head: async () => ({ size: bytes.length }), read });
    assert.strictEqual(withoutProof.locations[0].unverifiable, true);
    assert.strictEqual(reads, 1, 'an object without a stable revision is not pointlessly read');
    assert.ok(!await db.get('SELECT provider_checksum FROM media_locations WHERE object_id = ? AND provider_checksum IS NOT NULL', [unknown.id]));

    const changing = await create('r2', 'legacy/changing');
    let heads = 0;
    const movedDuringRead = await job.verifyObject(changing, { ...opts,
        head: async () => ({ size: bytes.length, etag: ++heads === 1 ? 'before' : 'after' }), read });
    assert.strictEqual(movedDuringRead.locations[0].unverifiable, true);
    assert.ok(!await db.get('SELECT provider_checksum FROM media_locations WHERE object_id = ? AND provider_checksum IS NOT NULL', [changing.id]));

    const remaining = await audit.remaining();
    assert.strictEqual(remaining, audit.LIMIT - auditedBefore - bytes.length * 3);
    assert.strictEqual(await audit.reserve(remaining + 1), false, 'the daily 10 GB reservation cannot be exceeded');
    assert.strictEqual(await audit.reserve(remaining), true);
    assert.strictEqual(await audit.remaining(), 0);
    const deferred = await job.verifyObject(unknown, { ...opts, head: async () => ({ size: bytes.length, etag: 'new' }), read });
    assert.strictEqual(deferred.locations[0].unverifiable, true);
    assert.strictEqual(reads, 2);
    console.log('legacy-location-audit: store HEAD, one bounded read of the seen revision, bucket-bound proof, revision check, daily cap');
})().catch((err) => { console.error(err); process.exitCode = 1; });
