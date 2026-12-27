'use strict';
// Legacy copies get a store SHA-256 by HEAD or one bounded full read. Later checks use HEAD only.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-legacy-audit-'));
    for (const [name, sub] of Object.entries({ VOD_PATH: 'vods', CLIPS_PATH: 'clips', FILES_PATH: 'files',
        THUMBNAILS_PATH: 'thumbs', PASTES_PATH: 'pastes', OBJECTS_PATH: 'objects', ASSETS_PATH: 'assets' })) {
        process.env[name] = path.join(root, sub);
        fs.mkdirSync(process.env[name], { recursive: true });
    }
    process.env.MEDIA_B2_ENDPOINT = '';
    process.env.MEDIA_R2_ENDPOINT = '';
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const job = require('../server/objects/verify-job');
    const audit = require('../server/objects/legacy-audit');
    const bytes = Buffer.from('legacy bytes');
    const sum = crypto.createHash('sha256').update(bytes).digest('hex');
    const create = async (provider, key) => {
        const id = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
            size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
        await model.upsertLocation(id, { provider, key, state: 'pending', size_bytes: bytes.length, checksum: sum });
        return await model.getObject(id);
    };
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
    assert.strictEqual(remaining, audit.LIMIT - bytes.length * 3);
    assert.strictEqual(await audit.reserve(remaining + 1), false, 'the daily 10 GB reservation cannot be exceeded');
    assert.strictEqual(await audit.reserve(remaining), true);
    assert.strictEqual(await audit.remaining(), 0);
    const deferred = await job.verifyObject(unknown, { ...opts, head: async () => ({ size: bytes.length, etag: 'new' }), read });
    assert.strictEqual(deferred.locations[0].unverifiable, true);
    assert.strictEqual(reads, 2);
    console.log('legacy-location-audit: store HEAD, one full read, revision check, daily cap');
})().catch((err) => { console.error(err); process.exitCode = 1; });
