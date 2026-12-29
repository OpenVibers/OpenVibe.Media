'use strict';
// A B2 copy with a recorded checksum needs matching HEAD metadata; absence is unknown.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-b2-head-check-'));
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
    await model.upsertLocation(objectId, { provider: 'b2', key: 'objects/check', state: 'present', size_bytes: 12,
        checksum: 'a'.repeat(64), providerChecksum: 'b'.repeat(64), verified: true });
    const object = await model.getObject(objectId);
    const opts = { upload: async () => { throw new Error('unexpected upload'); }, hashMaxBytes: 0,
        repairCorrupt: false, budget: { left: 0 } };
    const matching = await job.verifyObject(object, { ...opts,
        head: async () => ({ size: 12, metadataSha256: 'b'.repeat(64) }) });
    assert.deepStrictEqual(matching.good_providers, ['b2']);
    const changed = await job.verifyObject(object, { ...opts,
        head: async () => ({ size: 12, metadataSha256: 'c'.repeat(64) }) });
    assert.strictEqual(changed.locations[0].state, 'corrupt');
    const unavailable = await job.verifyObject(object, { ...opts, head: async () => ({ size: 12 }) });
    assert.strictEqual(unavailable.locations[0].unverifiable, true);
    assert.strictEqual((await db.get('SELECT state FROM media_locations WHERE object_id = ?', [objectId])).state, 'corrupt',
        'a missing HEAD checksum does not overwrite the last verdict');
    console.log('b2-head-checksum-verification: HEAD checks B2 checksum without a download');
})().catch((err) => { console.error(err); process.exitCode = 1; });
