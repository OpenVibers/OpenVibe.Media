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
        budget: { left: 1 }, hashMaxBytes: 1024, upload: async () => ({ size: bytes.length, sha256: sum, providerChecksum: 'repaired-checksum' }) });
    assert.strictEqual(repaired.reuploads[0].ok, true);
    const repairedLocation = await db.get("SELECT * FROM media_locations WHERE object_id = ? AND provider = 'r2'", [repairId]);
    assert.strictEqual(repairedLocation.provider_checksum, 'repaired-checksum');
    assert.strictEqual(repairedLocation.state, 'present');
    const nextCheck = await job.verifyObject(repairObject, { ...opts, hashMaxBytes: 1024,
        head: async () => ({ size: bytes.length, checksumSha256: 'repaired-checksum' }) });
    assert.deepStrictEqual(nextCheck.good_providers, ['local', 'r2']);
    // A store that confirms no SHA-256 (no receipt): the restored copy is checked by its size, as before receipts, and
    // records no receipt (the earlier one named other bytes), so later checks of it are by size too.
    await db.run("UPDATE media_locations SET state = 'missing' WHERE object_id = ? AND provider = 'r2'", [repairId]);
    const unproved = await job.verifyObject(repairObject, { ...opts, head: async () => null,
        budget: { left: 1 }, hashMaxBytes: 1024, upload: async () => ({ size: bytes.length }) });
    assert.strictEqual(unproved.reuploads[0].ok, true, 'a missing copy is restored by size where the store names no SHA-256');
    const unprovedRow = await db.get("SELECT state, provider_checksum FROM media_locations WHERE object_id = ? AND provider = 'r2'", [repairId]);
    assert.deepStrictEqual([unprovedRow.state, unprovedRow.provider_checksum], ['present', null], 'present, and the older receipt is cleared');
    const shortCopy = await job.verifyObject(repairObject, { ...opts, head: async () => null,
        budget: { left: 1 }, hashMaxBytes: 1024, upload: async () => ({ size: bytes.length - 1 }) });
    assert.strictEqual(shortCopy.reuploads[0].ok, false, 'without a receipt the size still has to be the verified local copy\'s');

    // Each named case runs on its own so one failing does not hide the next.
    const failed = [];
    const check = async (name, fn) => {
        try { await fn(); console.log(`ok ${name}`); } catch (err) { failed.push(name); console.error(`not ok ${name}:`, err.message); }
    };

    // unknown-head-does-not-repair: a HEAD without SHA-256 is no verdict, so a prior missing/corrupt
    // state is not a reason to overwrite the copy that may well be good now.
    await check('unknown-head-does-not-repair', async () => { for (const prior of ['missing', 'corrupt']) {
        const id = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
            size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
        await model.upsertLocation(id, { provider: 'local', key: localFile, state: 'present', size_bytes: bytes.length, checksum: sum, verified: true });
        await model.upsertLocation(id, { provider: 'r2', key: `objects/unknown-${prior}`, state: prior, size_bytes: bytes.length,
            checksum: sum, providerChecksum: 'recorded-receipt' });
        let uploads = 0;
        const res = await job.verifyObject(await model.getObject(id), { ...opts, hashMaxBytes: 1024, repairCorrupt: true, budget: { left: 1 },
            head: async () => ({ size: bytes.length }), upload: async () => { uploads++; return { size: bytes.length, sha256: sum, providerChecksum: 'x' }; } });
        assert.strictEqual(uploads, 0, `an unknown current state after a prior ${prior} verdict is not repaired`);
        assert.deepStrictEqual(res.reuploads, []);
        const r2 = res.locations.find((l) => l.provider === 'r2');
        assert.strictEqual(r2.unverifiable, true);
        assert.deepStrictEqual(res.good_providers, ['local']);
        assert.strictEqual((await db.get("SELECT state FROM media_locations WHERE object_id = ? AND provider = 'r2'", [id])).state, prior);
    } });

    // repair-compares-sent-bytes: the verified local copy changed before the upload read it; a receipt
    // for other bytes (same or another size) is refused and never recorded present.
    await check('repair-compares-sent-bytes', async () => { for (const [label, receipt] of [['same size', { size: bytes.length }], ['other size', { size: bytes.length + 1 }]]) {
        const id = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
            size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
        await model.upsertLocation(id, { provider: 'local', key: localFile, state: 'present', size_bytes: bytes.length, checksum: sum, verified: true });
        await model.upsertLocation(id, { provider: 'r2', key: `objects/changed-${receipt.size}`, state: 'missing', size_bytes: bytes.length });
        const other = 'b'.repeat(64);
        const res = await job.verifyObject(await model.getObject(id), { ...opts, hashMaxBytes: 1024, budget: { left: 1 },
            head: async () => null, upload: async () => ({ ...receipt, sha256: other, providerChecksum: 'receipt-of-b' }) });
        assert.strictEqual(res.reuploads.length, 1);
        assert.strictEqual(res.reuploads[0].ok, false, `${label}: a receipt for other bytes is refused`);
        assert.match(res.reuploads[0].error, /not the verified local copy/);
        const row = await db.get("SELECT * FROM media_locations WHERE object_id = ? AND provider = 'r2'", [id]);
        assert.notStrictEqual(row.state, 'present', `${label}: no present write`);
        assert.strictEqual(row.state, 'corrupt');
        assert.strictEqual(row.checksum, other, `${label}: the copy records the bytes it holds, never A paired with B`);
        assert.notStrictEqual(row.provider_checksum, 'receipt-of-b');
        assert.deepStrictEqual(res.good_providers, ['local']);
        // The next size-only look at the key still does not count those bytes good.
        const next = await job.verifyObject(await model.getObject(id), { ...opts, hashMaxBytes: 1024,
            head: async () => ({ size: bytes.length }) });
        assert.deepStrictEqual(next.good_providers, ['local']);
    }
    // A receipt that carries no SHA-256 of the bytes sent cannot prove them either.
    {
        const id = await model.createObject({ app_id: 'live', kind: 'file', lifecycle_status: 'ready',
            size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
        await model.upsertLocation(id, { provider: 'local', key: localFile, state: 'present', size_bytes: bytes.length, checksum: sum, verified: true });
        await model.upsertLocation(id, { provider: 'r2', key: 'objects/no-sent-hash', state: 'missing', size_bytes: bytes.length });
        const res = await job.verifyObject(await model.getObject(id), { ...opts, hashMaxBytes: 1024, budget: { left: 1 },
            head: async () => null, upload: async () => ({ size: bytes.length, providerChecksum: 'receipt' }) });
        assert.strictEqual(res.reuploads[0].ok, false);
        assert.strictEqual((await db.get("SELECT state FROM media_locations WHERE object_id = ? AND provider = 'r2'", [id])).state, 'missing');
    } });

    // reconcile-preserves-verdict: reconcile-objects.js --verify reads the same receipt as the scheduled verification.
    await check('reconcile-preserves-verdict', async () => {
        const { reconcile } = require('../server/objects/reconcile');
        const conflictId = await model.createObject({ app_id: 'r2check', kind: 'file', lifecycle_status: 'ready',
            size_bytes: 12, content_hash: 'c'.repeat(64), mime_type: 'application/octet-stream' });
        await model.upsertLocation(conflictId, { provider: 'r2', key: 'objects/conflict', state: 'present', size_bytes: 12,
            checksum: 'c'.repeat(64), providerChecksum: 'recorded-receipt', verified: true });
        const reconHead = (answer) => async (provider, key) => (key === 'objects/conflict' ? answer : undefined);
        const conflictRow = () => db.get("SELECT state FROM media_locations WHERE object_id = ? AND provider = 'r2'", [conflictId]);
        const scheduled = await job.verifyObject(await model.getObject(conflictId), { ...opts, head: reconHead({ size: 12, checksumSha256: 'current-receipt' }) });
        assert.strictEqual(scheduled.locations[0].state, 'corrupt');
        await db.run("UPDATE media_locations SET state = 'present' WHERE object_id = ?", [conflictId]);
        const conflicting = await reconcile({ verify: true, appId: 'r2check', head: reconHead({ size: 12, checksumSha256: 'current-receipt' }) });
        assert.strictEqual((await conflictRow()).state, 'corrupt', 'reconcile reaches the same corrupt verdict');
        assert.strictEqual(conflicting.issues.hash_mismatch.count, 1);
        assert.strictEqual(conflicting.issues.no_present_copy.count, 1);
        const noReceipt = await reconcile({ verify: true, appId: 'r2check', head: reconHead({ size: 12 }) });
        assert.strictEqual((await conflictRow()).state, 'corrupt', 'a HEAD without SHA-256 leaves the last verdict');
        assert.strictEqual(noReceipt.counts.remote_unverifiable, 1);
        await reconcile({ verify: true, appId: 'r2check', head: reconHead({ size: 12, checksumSha256: 'recorded-receipt' }) });
        assert.strictEqual((await conflictRow()).state, 'present', 'the matching receipt is present');
    });

    // late-head-cannot-overwrite-newer-location: the HEAD of copy A is held while copy B replaces the row (at the
    // same key or another one, with B's receipt). The answer, B's bytes, mismatches A's receipt; that verdict is
    // about A and must not land on B, in the scheduled verification and in reconcile alike.
    await check('late-head-cannot-overwrite-newer-location', async () => {
        const { reconcile } = require('../server/objects/reconcile');
        for (const runner of ['verify', 'reconcile']) for (const sameKey of [true, false]) {
            const label = `${runner}, B at ${sameKey ? 'the same' : 'another'} key`;
            const app = `late-${runner}-${sameKey ? 'same' : 'moved'}`;
            const id = await model.createObject({ app_id: app, kind: 'file', lifecycle_status: 'ready',
                size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
            await model.upsertLocation(id, { provider: 'local', key: localFile, state: 'present', size_bytes: bytes.length, checksum: sum, verified: true });
            const keyA = `objects/${app}/a`;
            const keyB = sameKey ? keyA : `objects/${app}/b`;
            await model.upsertLocation(id, { provider: 'r2', key: keyA, state: 'present', size_bytes: bytes.length,
                checksum: sum, providerChecksum: 'receipt-A', verified: true });
            let heads = 0, uploads = 0;
            // The HEAD was asked for A; B replaces the row before its answer (B's receipt) comes back.
            const head = async (provider, key) => {
                if (provider !== 'r2') return undefined;
                heads++;
                assert.strictEqual(key, keyA);
                await model.upsertLocation(id, { provider: 'r2', key: keyB, state: 'present', size_bytes: bytes.length,
                    checksum: sum, providerChecksum: 'receipt-B', verified: true });
                return { size: bytes.length, checksumSha256: 'receipt-B' };
            };
            if (runner === 'verify') {
                const res = await job.verifyObject(await model.getObject(id), { ...opts, hashMaxBytes: 1024, repairCorrupt: true, budget: { left: 1 },
                    head, upload: async () => { uploads++; return { size: bytes.length, sha256: sum, providerChecksum: 'receipt-C' }; } });
                const r2 = res.locations.find((l) => l.provider === 'r2');
                assert.strictEqual(r2.unverifiable, true, `${label}: no verdict on a copy the HEAD did not look at`);
                assert.deepStrictEqual(res.reuploads, [], `${label}: nothing is repaired over B`);
            } else {
                const rep = await reconcile({ verify: true, appId: app, head });
                assert.strictEqual(rep.issues.hash_mismatch.count, 0, `${label}: no hash mismatch reported for B`);
                assert.strictEqual(rep.counts.remote_unverifiable, 1, `${label}: counted unverifiable`);
            }
            assert.strictEqual(heads, 1);
            assert.strictEqual(uploads, 0);
            const row = await db.get("SELECT * FROM media_locations WHERE object_id = ? AND provider = 'r2'", [id]);
            assert.deepStrictEqual([row.state, row.key, row.provider_checksum], ['present', keyB, 'receipt-B'],
                `${label}: B remains present with B's receipt`);
        }
        // Control: an unchanged row still takes the verdict (a mismatching receipt is corrupt).
        const id = await model.createObject({ app_id: 'late-control', kind: 'file', lifecycle_status: 'ready',
            size_bytes: bytes.length, content_hash: sum, mime_type: 'application/octet-stream' });
        await model.upsertLocation(id, { provider: 'r2', key: 'objects/late-control', state: 'present', size_bytes: bytes.length,
            checksum: sum, providerChecksum: 'receipt-A', verified: true });
        await reconcile({ verify: true, appId: 'late-control', head: async () => ({ size: bytes.length, checksumSha256: 'receipt-B' }) });
        assert.strictEqual((await db.get("SELECT state FROM media_locations WHERE object_id = ? AND provider = 'r2'", [id])).state, 'corrupt');
    });
    assert.deepStrictEqual(failed, [], `failed: ${failed.join(', ')}`);

    console.log('r2-head-checksum-verification: HEAD detects changed bytes, unknown is never repaired, re-uploads prove the bytes sent, reconcile agrees');
})().catch((err) => { console.error(err); process.exitCode = 1; });
