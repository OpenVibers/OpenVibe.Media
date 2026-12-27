'use strict';
// R2 copies whose upload checksum is recorded are checked with HEAD, without a GET.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-r2-head-check-'));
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
    const objectId = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
        size_bytes: 12, content_hash: 'a'.repeat(64), mime_type: 'application/octet-stream' });
    await model.upsertLocation(objectId, { provider: 'r2', key: 'objects/check', state: 'present', size_bytes: 12,
        checksum: 'a'.repeat(64), providerChecksum: 'store-checksum', verified: true });
    const object = await model.getObject(objectId);
    const opts = { upload: async () => { throw new Error('unexpected upload'); }, hashMaxBytes: 0,
        repairCorrupt: false, budget: { left: 0 } };
    let heads = 0;
    const matching = await job.verifyObject(object, { ...opts, head: async () => { heads++; return { size: 12, checksumSha256: 'store-checksum' }; } });
    assert.deepStrictEqual(matching.good_providers, ['r2']);
    assert.strictEqual(heads, 1);
    const changed = await job.verifyObject(object, { ...opts, head: async () => ({ size: 12, checksumSha256: 'different' }) });
    assert.strictEqual(changed.locations[0].state, 'corrupt');
    assert.strictEqual((await db.get('SELECT state FROM media_locations WHERE object_id = ?', [objectId])).state, 'corrupt');
    const unavailable = await job.verifyObject(object, { ...opts, head: async () => ({ size: 12 }) });
    assert.strictEqual(unavailable.locations[0].unverifiable, true);
    assert.strictEqual((await db.get('SELECT state FROM media_locations WHERE object_id = ?', [objectId])).state, 'corrupt',
        'missing checksum evidence does not overwrite the last verdict');
    const bytes = Buffer.from('verified local source');
    const localFile = path.join(process.env.OBJECTS_PATH, 'local-source');
    fs.writeFileSync(localFile, bytes);
    const sum = crypto.createHash('sha256').update(bytes).digest('hex');
    const repairId = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
        size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
    await model.upsertLocation(repairId, { provider: 'local', key: localFile, state: 'present',
        size_bytes: bytes.length, checksum: sum, verified: true });
    await model.upsertLocation(repairId, { provider: 'r2', key: 'objects/missing', state: 'missing', size_bytes: bytes.length });
    const repairObject = await model.getObject(repairId);
    const repaired = await job.verifyObject(repairObject, { ...opts, head: async () => null,
        budget: { left: 1 }, hashMaxBytes: 1024, upload: async () => ({ size: bytes.length, providerChecksum: 'repaired-checksum' }) });
    assert.strictEqual(repaired.reuploads[0].ok, true);
    const repairedLocation = await db.get("SELECT * FROM media_locations WHERE object_id = ? AND provider = 'r2'", [repairId]);
    assert.strictEqual(repairedLocation.provider_checksum, 'repaired-checksum');
    assert.strictEqual(repairedLocation.state, 'present');
    const nextCheck = await job.verifyObject(repairObject, { ...opts, hashMaxBytes: 1024,
        head: async () => ({ size: bytes.length, checksumSha256: 'repaired-checksum' }) });
    assert.deepStrictEqual(nextCheck.good_providers, ['local', 'r2']);
    await db.run("UPDATE media_locations SET state = 'missing', provider_checksum = NULL WHERE object_id = ? AND provider = 'r2'", [repairId]);
    const unproved = await job.verifyObject(repairObject, { ...opts, head: async () => null,
        budget: { left: 1 }, hashMaxBytes: 1024, upload: async () => ({ size: bytes.length }) });
    assert.strictEqual(unproved.reuploads[0].ok, false);
    assert.match(unproved.reuploads[0].error, /no store-validated SHA-256/);
    assert.strictEqual((await db.get("SELECT state FROM media_locations WHERE object_id = ? AND provider = 'r2'", [repairId])).state, 'missing');
    console.log('r2-head-checksum-verification: HEAD detects changed bytes and missing proof preserves the last verdict');
})().catch((err) => { console.error(err); process.exitCode = 1; });
