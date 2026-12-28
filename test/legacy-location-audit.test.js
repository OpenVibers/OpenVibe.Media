'use strict';
// Legacy copies get a store SHA-256 by HEAD or one bounded full read. Later checks use HEAD only. The read takes no
// more bytes than were reserved for it, and a proof belongs to the bucket and key it was made in. A fake R2 speaks
// to the real SDK, so the bounded read is measured in the bytes the store sent.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-legacy-audit-'));
    for (const [name, sub] of Object.entries({ VOD_PATH: 'vods', CLIPS_PATH: 'clips', FILES_PATH: 'files',
        THUMBNAILS_PATH: 'thumbs', PASTES_PATH: 'pastes', OBJECTS_PATH: 'objects', ASSETS_PATH: 'assets' })) {
        process.env[name] = path.join(root, sub);
        fs.mkdirSync(process.env[name], { recursive: true });
    }
    // Fake R2 (bucket r2-bucket): GET honours a Range like S3 does; every body byte it sends is counted.
    const stored = new Map();
    const gets = [];
    const s3 = http.createServer((req, res) => {
        const [, bucket, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
        const obj = bucket === 'r2-bucket' ? stored.get(rest.join('/')) : null;
        if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
        if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Length': obj.length, ETag: '"now"' }); return res.end(); }
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
        const body = range ? obj.subarray(Number(range[1]), Number(range[2]) + 1) : obj;
        gets.push({ range: req.headers.range || null, sent: body.length });
        res.writeHead(range ? 206 : 200, { 'Content-Length': body.length, ETag: '"now"',
            ...(range ? { 'Content-Range': `bytes ${range[1]}-${Number(range[1]) + body.length - 1}/${obj.length}` } : {}) });
        res.end(body);
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    Object.assign(process.env, {
        MEDIA_B2_ENDPOINT: '', MEDIA_R2_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, MEDIA_R2_BUCKET: 'r2-bucket',
        MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    });
    delete process.env.MEDIA_SHIELD;
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const job = require('../server/objects/verify-job');
    const audit = require('../server/objects/legacy-audit');
    const reconcile = require('../server/objects/reconcile');
    const bytes = Buffer.from('legacy bytes');
    const sum = crypto.createHash('sha256').update(bytes).digest('hex');
    const create = async (provider, key, bucket) => {
        const id = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
            size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
        await model.upsertLocation(id, { provider, bucket, key, state: 'pending', size_bytes: bytes.length, checksum: sum });
        return await model.getObject(id);
    };
    const opts = { upload: async () => { throw new Error('unexpected upload'); }, hashMaxBytes: 0,
        repairCorrupt: false, budget: { left: 0 } };
    const locOf = (id) => db.get('SELECT * FROM media_locations WHERE object_id = ?', [id]);
    let reads = 0;

    // read-budget-is-bounded: HEAD saw 12 bytes, so 12 are reserved; the copy has grown to 13 since. The scheduled
    // run's own reader (the real SDK against the store) takes at most the 12 reserved bytes and makes no verdict.
    const grown = await create('r2', 'legacy/grown');
    stored.set('legacy/grown', Buffer.concat([bytes, Buffer.from('!')]));
    const run = await job.runOnce({ batch: 1, ...opts, maxReuploads: 0,
        head: async (provider, key) => (key === 'legacy/grown' ? { size: bytes.length, etag: '"then"' } : null) });
    assert.deepStrictEqual(run.objects.map(o => o.object_id), [grown.id]);
    assert.strictEqual(run.objects[0].status, 'unverifiable');
    assert.strictEqual(gets.length, 1);
    assert.strictEqual(gets[0].range, `bytes=0-${bytes.length - 1}`, 'the reader asks the store for the reserved bytes only');
    assert.ok(gets[0].sent <= bytes.length, `the store sent ${gets[0].sent} bytes against ${bytes.length} reserved`);
    assert.strictEqual((await locOf(grown.id)).provider_checksum, null, 'no proof from a refused read');
    assert.strictEqual(await audit.remaining(), audit.LIMIT - bytes.length);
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

    // The store itself names other bytes in its HEAD: corrupt on every look, no receipt kept that a later look could trust.
    const wrongHeads = { b2: { size: bytes.length, etag: 'e', metadataSha256: wrongSum }, r2: { size: bytes.length, etag: 'e', checksumSha256: Buffer.from(wrongSum, 'hex').toString('base64') } };
    const noRead = async () => { throw new Error('unexpected read'); };
    const twice = async (provider) => {
        const o = await create(provider, `legacy/named-wrong-${provider}`), seen = [];
        const look = async () => { const v = await job.verifyObject(o, { ...opts, head: async () => wrongHeads[provider], read: noRead }); seen.push(v.locations[0].state, v.good_providers.length); };
        await look(); await look();
        return [seen, await db.get('SELECT state, provider_checksum, provider_etag FROM media_locations WHERE object_id = ?', [o.id])];
    };
    assert.deepStrictEqual(await twice('b2'), [['corrupt', 0, 'corrupt', 0], { state: 'corrupt', provider_checksum: null, provider_etag: null }]);
    assert.deepStrictEqual(await twice('r2'), [['corrupt', 0, 'corrupt', 0], { state: 'corrupt', provider_checksum: null, provider_etag: null }]);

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

    // bucket-change-clears-proof: an audited copy re-projected into another bucket at the same key and hash is
    // another copy: pending, with no state, receipt or revision of the old bucket's bytes.
    const moving = await create('r2', 'legacy/moving', 'r2-bucket');
    const audited = await job.verifyObject(moving, { ...opts, head, read });
    assert.deepStrictEqual(audited.good_providers, ['r2']);
    assert.strictEqual(reads, 3);
    const movingAt = (await locOf(moving.id)).key;
    await model.upsertLocation(moving.id, { provider: 'r2', bucket: 'other-bucket', key: movingAt, state: 'pending',
        size_bytes: bytes.length, checksum: sum });
    const movedLoc = await locOf(moving.id);
    assert.deepStrictEqual([movedLoc.bucket, movedLoc.state, movedLoc.provider_checksum, movedLoc.provider_etag, movedLoc.verified_at],
        ['other-bucket', 'pending', null, null, null]);
    const afterMove = await job.verifyObject(moving, { ...opts, head, read: async () => { throw new Error('not read in this case'); } });
    assert.deepStrictEqual(afterMove.good_providers, [], 'the old bucket\'s revision proves nothing in the new one');
    // A row that never named its bucket was looked up in the configured one: the proof names it from then on, so another
    // bucket at the same key does not carry it.
    const unnamed = await create('r2', 'legacy/unnamed');
    await db.run('UPDATE media_locations SET bucket = NULL WHERE object_id = ?', [unnamed.id]);
    const first = await job.verifyObject(unnamed, { ...opts, head, read: async () => ({ sha256: sum, size: bytes.length }) });
    assert.deepStrictEqual([first.good_providers, (await locOf(unnamed.id)).bucket], [['r2'], 'r2-bucket']);
    await model.upsertLocation(unnamed.id, { provider: 'r2', bucket: 'other-bucket', key: (await locOf(unnamed.id)).key, state: 'pending', size_bytes: bytes.length, checksum: sum });
    const elsewhere = await locOf(unnamed.id);
    assert.deepStrictEqual([elsewhere.state, elsewhere.provider_checksum, elsewhere.provider_etag, elsewhere.verified_at], ['pending', null, null, null]);
    const sameBucket = await create('r2', 'legacy/same-bucket', 'r2-bucket');
    await job.verifyObject(sameBucket, { ...opts, head, read });
    await model.upsertLocation(sameBucket.id, { provider: 'r2', bucket: 'r2-bucket', key: 'legacy/same-bucket', state: 'pending', checksum: sum });
    const kept = await locOf(sameBucket.id);
    assert.deepStrictEqual([kept.state, kept.provider_checksum, kept.provider_etag], ['present', sum, 'old-revision'],
        'a re-derived pending row of the same bucket and key keeps what was proven');

    // A bucket change during the read: the bytes read were the old bucket's, so the new row gets no proof.
    const racing = await create('r2', 'legacy/racing', 'r2-bucket');
    const raced = await job.verifyObject(racing, { ...opts, head, read: async () => {
        await model.upsertLocation(racing.id, { provider: 'r2', bucket: 'other-bucket', key: 'legacy/racing', state: 'pending',
            size_bytes: bytes.length, checksum: sum });
        return { sha256: sum, size: bytes.length };
    } });
    assert.deepStrictEqual(raced.good_providers, []);
    assert.deepStrictEqual([(await locOf(racing.id)).provider_checksum, (await locOf(racing.id)).state], [null, 'pending']);

    // A HEAD of the old bucket that found nothing is no verdict on the copy that moved to another bucket meanwhile.
    const gone = await create('r2', 'legacy/gone', 'r2-bucket');
    const goneCheck = await job.verifyObject(gone, { ...opts, read, head: async () => {
        await model.upsertLocation(gone.id, { provider: 'r2', bucket: 'other-bucket', key: 'legacy/gone', state: 'pending' });
        return null;
    } });
    assert.strictEqual(goneCheck.locations[0].unverifiable, true);
    assert.strictEqual((await locOf(gone.id)).state, 'pending');

    // The real HEAD and read look only in the configured bucket: a row of another bucket is not judged by it.
    assert.strictEqual(await reconcile.defaultHead('r2', 'legacy/grown', 'other-bucket'), undefined);
    assert.strictEqual((await reconcile.defaultHead('r2', 'legacy/grown', 'r2-bucket')).size, bytes.length + 1);
    const getsBefore = gets.length;
    await assert.rejects(job.defaultRead('r2', 'legacy/grown', { maxBytes: bytes.length + 1, bucket: 'other-bucket' }), /bucket/);
    await assert.rejects(job.defaultRead('r2', 'legacy/grown', {}), /reserved size/, 'no unbounded legacy read');
    assert.strictEqual(gets.length, getsBefore, 'nothing is read from the configured bucket for a row of another one');
    assert.strictEqual((await job.defaultRead('r2', 'legacy/grown', { maxBytes: bytes.length + 1, bucket: 'r2-bucket' })).size, bytes.length + 1);

    const remaining = await audit.remaining();
    // Reserved before each read: the grown copy, the three earlier reads, and the moving copy twice (its audit, and
    // the check after the move whose read failed), the unnamed, the same-bucket and the racing copies.
    assert.strictEqual(remaining, audit.LIMIT - bytes.length * 9);
    assert.strictEqual(await audit.reserve(remaining + 1), false, 'the daily 10 GB reservation cannot be exceeded');
    assert.strictEqual(await audit.reserve(remaining), true);
    assert.strictEqual(await audit.remaining(), 0);
    const deferred = await job.verifyObject(unknown, { ...opts, head: async () => ({ size: bytes.length, etag: 'new' }), read });
    assert.strictEqual(deferred.locations[0].unverifiable, true);
    assert.strictEqual(reads, 4);

    // Old copies that can never be settled (every read of them fails) take turns with everything else: within five runs of two,
    // each of three such copies and two ordinary objects has had its look.
    await db.run('DELETE FROM media_legacy_audit_days');

    // held-to-the-object-hash: a copy is checked against the object's current content hash; its row's own checksum may be
    // the stale hash of an older revision. A store SHA-256 that is the content is good, an old row hash notwithstanding;
    // a read that finds the old revision's bytes (the row's own hash) is not the content.
    const oldSum = crypto.createHash('sha256').update('older revision').digest('hex');
    const staleRow = async (provider, key) => {
        const o = await create(provider, key);
        await db.run('UPDATE media_locations SET checksum = ? WHERE object_id = ?', [oldSum, o.id]);
        return o;
    };
    const nativeGood = await job.verifyObject(await staleRow('r2', 'legacy/stale-row-native'), { ...opts, read: noRead,
        head: async () => ({ size: bytes.length, etag: 'e', checksumSha256: Buffer.from(sum, 'hex').toString('base64') }) });
    assert.deepStrictEqual([nativeGood.locations[0].state, nativeGood.good_providers], ['present', ['r2']], 'R2 SHA-256 of the content is good');
    const oldRead = await job.verifyObject(await staleRow('b2', 'legacy/stale-row-read'), { ...opts,
        head: async () => ({ size: bytes.length, etag: 'e' }), read: async () => ({ sha256: oldSum, size: bytes.length }) });
    assert.deepStrictEqual([oldRead.locations[0].state, oldRead.good_providers], ['corrupt', []], 'the old revision is not the content');

    await db.run("UPDATE media_objects SET lifecycle_status = 'deleted'");
    const waiting = [];
    for (const k of ['a', 'b', 'c']) waiting.push((await create('r2', `legacy/stuck-${k}`)).id);
    for (const k of ['a', 'b']) {
        const o = await create('r2', `new/${k}`);
        await db.run('UPDATE media_locations SET provider_checksum = ? WHERE object_id = ?', [Buffer.from(sum, 'hex').toString('base64'), o.id]);
        waiting.push(o.id);
    }
    const looked = new Set();
    for (let i = 0; i < 5; i++) {
        const run = await job.runOnce({ batch: 2, head, read: async () => null, upload: async () => undefined });
        assert.ok(run.objects.length === 2 && !run.error, run.error);
        run.objects.forEach((o) => looked.add(o.object_id));
    }
    assert.deepStrictEqual([...looked].sort(), [...waiting].sort(), 'no copy keeps the others waiting');

    s3.close(); s3.closeAllConnections();
    console.log('legacy-location-audit: store HEAD, one bounded full read, revision and bucket bound, daily cap');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
