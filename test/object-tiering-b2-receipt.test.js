'use strict';
// A demotion deletes the R2 copy only once the canonical copy checks out (server/objects/tiering.js
// confirmCanonical). A B2 canonical copy is checked by HEAD: its size, and its SHA-256 upload receipt (B2's sha256
// file info) against the object's sha256. Same-size other bytes in B2 must not pass, or the good R2 copy is deleted
// and only the wrong bytes are left. A copy stored before receipts (no receipt shown or recorded) keeps the size check.
// The check rests on the canonical row it was made against: a receipt recorded during the check restarts it, and a
// hold placed at any point before the rows are locked for the removal refuses it.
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
    const b2HeadHook = new Map();                         // key → async fn run before a B2 HEAD of it is answered
    const s3 = http.createServer((req, res) => {
        req.resume();
        req.on('end', async () => {
            const u = new URL(req.url, 'http://x');
            const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
            const key = rest.join('/');
            const store = buckets[bucket];
            if (!store) { res.writeHead(404); return res.end(); }
            if (req.method === 'HEAD' && bucket === 'b2-bucket' && b2HeadHook.has(key)) {
                const hook = b2HeadHook.get(key);
                b2HeadHook.delete(key);
                await hook();
            }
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
        return { id, key, sum };
    };
    const r2Kept = async (o) => buckets['r2-bucket'].has(o.key)
        && !!await db.get("SELECT 1 AS x FROM media_locations WHERE object_id = ? AND provider = 'r2'", [o.id]);
    const r2Gone = async (o) => !buckets['r2-bucket'].has(o.key)
        && !await db.get("SELECT 1 AS x FROM media_locations WHERE object_id = ? AND provider = 'r2'", [o.id]);
    const recordReceipt = (o) => db.run("UPDATE media_locations SET provider_checksum = ? WHERE object_id = ? AND provider = 'b2'", [o.sum, o.id]);
    const reads = require('../server/placement/b2-reads');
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
    r = await tiering.promote(staleNoR2.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'refused', JSON.stringify(r));
    assert.ok(/SHA-256 receipt does not match/.test(r.error), r.error);
    assert.ok(await r2Gone(staleNoR2), 'nothing is copied to R2 from stale B2 bytes');

    // receipt-during-check: the demotion reads the rows first, then waits on the B2 read cap, then HEADs. A receipt
    // recorded during that wait (after the rows were read, before the HEAD) is on record: the HEAD names none, so the
    // same-size flipped bytes in B2 prove nothing and the good R2 copy and its row stay.
    const capRefused = reads.capRefused;
    const duringWait = async (hook, fn) => {
        reads.capRefused = async () => { await hook(); return false; };
        try { return await fn(); } finally { reads.capRefused = capRefused; }
    };
    const inWait = await addObject({ b2Bytes: flip });
    r = await duringWait(() => recordReceipt(inWait), () => tiering.demote(inWait.id, { reason: 'test' }));
    assert.strictEqual(r.outcome, 'refused', JSON.stringify(r));
    assert.ok(/HEAD names none/.test(r.error), r.error);
    assert.ok(await r2Kept(inWait), 'a receipt recorded during the wait keeps the R2 copy and its row');

    // The same write while the B2 HEAD is in flight: the row changed under the check, which is made again.
    const inHead = await addObject({ b2Bytes: flip });
    b2HeadHook.set(inHead.key, () => recordReceipt(inHead));
    r = await tiering.demote(inHead.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'refused', JSON.stringify(r));
    assert.ok(/HEAD names none/.test(r.error), r.error);
    assert.ok(await r2Kept(inHead), 'a receipt recorded during the HEAD keeps the R2 copy and its row');

    // And after the check passed, before the deletion: the row is compared again under its lock, and the check restarts.
    const afterCheck = await addObject({ b2Bytes: flip });
    const isHeld = model.isHeld;
    let heldCalls = 0;
    model.isHeld = async (id) => {
        if (id === afterCheck.id && ++heldCalls === 2) await recordReceipt(afterCheck);   // 1: the frame; 2: after the check
        return await isHeld(id);
    };
    try { r = await tiering.demote(afterCheck.id, { reason: 'test' }); } finally { model.isHeld = isHeld; }
    assert.strictEqual(heldCalls, 2);
    assert.strictEqual(r.outcome, 'refused', JSON.stringify(r));
    assert.ok(/HEAD names none/.test(r.error), r.error);
    assert.ok(await r2Kept(afterCheck), 'a receipt recorded after the check keeps the R2 copy and its row');

    // hold-before-lock: a good copy (its receipt names the object's bytes) passes the check, and a hold commits after
    // the last hold check and before the demotion locks the rows. The hold freezes placement: refused, R2 kept.
    const holdLate = await addObject({ shown: 'own', recorded: 'object' });
    heldCalls = 0;
    model.isHeld = async (id) => {
        if (id !== holdLate.id) return await isHeld(id);
        if (++heldCalls === 2) {                                                   // 1: the frame; 2: after the check
            await model.placeHold({ object_id: holdLate.id, kind: 'creator_pin', reason: 'test: hold before the lock' });
            return false;                                                          // read just before the hold committed
        }
        return await isHeld(id);
    };
    try { r = await tiering.demote(holdLate.id, { reason: 'test' }); } finally { model.isHeld = isHeld; }
    assert.strictEqual(heldCalls, 2);
    assert.strictEqual(r.outcome, 'refused', JSON.stringify(r));
    assert.strictEqual(r.error, 'held');
    assert.strictEqual(r.held, true);
    assert.ok(await r2Kept(holdLate), 'a hold committed before the lock keeps the R2 copy and its row');
    assert.ok(await db.get("SELECT 1 AS x FROM media_object_tier_decisions WHERE object_id = ? AND action = 'demote' AND outcome = 'refused' AND error = 'held'", [holdLate.id]));

    // The same good copy under a hold placed while the B2 HEAD is in flight: refused by the check after it, R2 kept.
    const holdInHead = await addObject({ shown: 'own', recorded: 'object' });
    b2HeadHook.set(holdInHead.key, () => model.placeHold({ object_id: holdInHead.id, kind: 'creator_pin', reason: 'test: hold during the HEAD' }));
    r = await tiering.demote(holdInHead.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'refused', JSON.stringify(r));
    assert.strictEqual(r.error, 'held');
    assert.ok(await r2Kept(holdInHead), 'a hold placed during the HEAD keeps the R2 copy and its row');

    // An unchanged receipt-free original through the same wait is still demoted: the R2 bytes and the row both go.
    const untouched = await addObject();
    let waited = 0;
    r = await duringWait(async () => { waited++; }, () => tiering.demote(untouched.id, { reason: 'test' }));
    assert.strictEqual(waited, 1);
    assert.strictEqual(r.outcome, 'done', JSON.stringify(r));
    assert.ok(await r2Gone(untouched), 'the R2 copy and its row are both removed');

    // A B2 copy whose receipt names the object's bytes checks out: the R2 copy is removed as before.
    const good = await addObject({ shown: 'own', recorded: 'object' });
    r = await tiering.demote(good.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'done', JSON.stringify(r));
    assert.ok(await r2Gone(good), 'the R2 copy and its row are both removed');

    // A B2 copy stored before receipts (none shown, none recorded) keeps the size check it always had.
    const old = await addObject();
    r = await tiering.demote(old.id, { reason: 'test' });
    assert.strictEqual(r.outcome, 'done', JSON.stringify(r));
    assert.ok(await r2Gone(old), 'the R2 copy and its row are both removed');

    console.log('object-tiering-b2-receipt: ok');
    s3.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
