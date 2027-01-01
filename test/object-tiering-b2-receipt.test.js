'use strict';
// A demotion deletes the R2 copy only once the canonical copy checks out (server/objects/tiering.js
// confirmCanonical). A B2 canonical copy is checked by HEAD: its size, and its SHA-256 upload receipt (B2's sha256
// file info) against the object's sha256. Same-size other bytes in B2 must not pass, or the good R2 copy is deleted
// and only the wrong bytes are left. A copy stored before receipts (no receipt shown or recorded) keeps the size check.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-b2-receipt-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

    // A small S3 stand-in: B2 answers HEAD with the sha256 file info recorded for the key (x-amz-meta-sha256).
    const buckets = { 'b2-bucket': new Map(), 'r2-bucket': new Map() };
    const b2Receipt = new Map();
    const s3 = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const u = new URL(req.url, 'http://x');
            const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
            const key = rest.join('/');
            const store = buckets[bucket];
            if (!store) { res.writeHead(404); return res.end(); }
            const obj = store.get(key);
            if (req.method === 'HEAD' || req.method === 'GET') {
                if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
                const meta = bucket === 'b2-bucket' && b2Receipt.has(key) ? { 'x-amz-meta-sha256': b2Receipt.get(key) } : {};
                res.writeHead(200, { 'Content-Length': obj.length, 'Content-Type': 'application/octet-stream', ETag: '"e"', ...meta });
                return res.end(req.method === 'GET' ? obj : undefined);
            }
            if (req.method === 'DELETE') { store.delete(key); res.writeHead(204); return res.end(); }
            res.writeHead(405); res.end();
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    const policy = require('../server/objects/tier-policy');
    await policy.init();
    await require('../server/placement/storage-policy').init();
    const tiering = require('../server/objects/tiering');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-b2-receipt' });
    await policy.set({ active: true }, { actor: { type: 'service', id: 'live' }, reason: 'test: gate on' });

    // An object whose canonical copy is in B2 (`b2Bytes`, with an optional receipt shown and recorded) and whose
    // verified R2 copy holds the object's own bytes.
    const addObject = async ({ b2Bytes = null, shown = null, recorded = null } = {}) => {
        const bytes = crypto.randomBytes(4096);
        const sum = sha256(bytes);
        const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'file', visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'application/octet-stream', size_bytes: bytes.length, content_hash: sum, canonical_provider: 'b2', metadata: { filename: 'x.bin' } });
        const key = `objects/live/${id}`;
        const inB2 = b2Bytes ? b2Bytes(bytes) : bytes;
        buckets['b2-bucket'].set(key, inB2);
        const receipt = shown === 'own' ? sha256(inB2) : shown;
        if (receipt) b2Receipt.set(key, receipt);
        await model.updateObject(id, { canonical_key: key });
        await model.upsertLocation(id, { provider: 'b2', bucket: 'b2-bucket', key, state: 'present', size_bytes: bytes.length, verified: true,
            providerChecksum: recorded === 'object' ? sum : recorded });
        buckets['r2-bucket'].set(key, bytes);
        await model.upsertLocation(id, { provider: 'r2', bucket: 'r2-bucket', key, storage_class: 'cache', state: 'present',
            size_bytes: bytes.length, checksum: sum, verified: true });
        return { id, key };
    };
    const r2Kept = async (o) => buckets['r2-bucket'].has(o.key)
        && !!await db.get("SELECT 1 AS x FROM media_locations WHERE object_id = ? AND provider = 'r2'", [o.id]);
    const flip = (b) => { const c = Buffer.from(b); c[0] ^= 0xff; return c; };         // same size, other bytes

    // B2 holds stale bytes of the same size, and its receipt says so: the R2 copy is the last good one and stays.
    const stale = await addObject({ b2Bytes: flip, shown: 'own', recorded: null });
    let r = await tiering.demote(stale.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'refused', JSON.stringify(r));
    assert.ok(/SHA-256 receipt does not match/.test(r.error), r.error);
    assert.ok(await r2Kept(stale), 'the good R2 copy is not deleted for same-size stale B2 bytes');

    // A receipt on record whose HEAD now names none: B2's current bytes are unknown, so nothing is proven.
    const lostReceipt = await addObject({ b2Bytes: flip, shown: null, recorded: 'object' });
    r = await tiering.demote(lostReceipt.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'refused', JSON.stringify(r));
    assert.ok(/HEAD names none/.test(r.error), r.error);
    assert.ok(await r2Kept(lostReceipt));

    // The promotion checks the same way: stale B2 bytes are refused before anything is copied to R2.
    const staleNoR2 = await addObject({ b2Bytes: flip, shown: 'own' });
    buckets['r2-bucket'].delete(staleNoR2.key);
    await db.run("DELETE FROM media_locations WHERE object_id = ? AND provider = 'r2'", [staleNoR2.id]);
    const canon = (await model.listLocations(staleNoR2.id)).find((l) => l.provider === 'b2');
    const check = await tiering.confirmCanonical(await model.getObject(staleNoR2.id), canon);
    assert.strictEqual(check.ok, false, 'a promotion would not start from stale B2 bytes');

    // A B2 copy whose receipt names the object's bytes checks out: the R2 copy is removed as before.
    const good = await addObject({ shown: 'own', recorded: 'object' });
    r = await tiering.demote(good.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'done', JSON.stringify(r));
    assert.ok(!await r2Kept(good));

    // A B2 copy stored before receipts (none shown, none recorded) keeps the size check it always had.
    const old = await addObject();
    r = await tiering.demote(old.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'done', JSON.stringify(r));
    assert.ok(!await r2Kept(old));

    console.log('object-tiering-b2-receipt: ok');
    s3.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
