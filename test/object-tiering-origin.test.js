'use strict';
// Measured origin demand for R2 promotion (plan new 118): GET /o/:id counts each read a copy other than R2 serves (a
// hot-cache miss) and the bytes asked of that origin, per object, UTC hour and provider, with nothing about who read
// (server/objects/origin-reads.js). media.object_tier promoteMinOriginMisses7d and promoteMinOriginUsd7d (0, off, by
// default) make those misses and their list-price cost a second promotion requirement beside the viewers, on the
// daily-count path and the Valkey path. The gate stays off here: the sweep records dry runs only, no byte is copied.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-origin-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    // A stub B2: every GET answers the same 3000 bytes (a sound render's copy, streamed through Media in section 3).
    let b2Gets = 0;
    const b2 = http.createServer((req, res) => {
        if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
        b2Gets += 1;
        res.writeHead(200, { 'Content-Type': 'audio/ogg', 'Content-Length': 3000 });
        res.end(Buffer.alloc(3000, 5));
    });
    await new Promise((r) => b2.listen(0, '127.0.0.1', r));
    Object.assign(process.env, {
        MEDIA_B2_ENDPOINT: `http://127.0.0.1:${b2.address().port}`, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    });
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        // A provider nobody answers on: with the gate off nothing is ever sent to it.
        MEDIA_R2_ENDPOINT: 'http://127.0.0.1:9', MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
    });
    // The service migrates at boot and the SDK refuses two migrations with one number: main took 0054 to 0056.
    const numbers = fs.readdirSync(path.join(__dirname, '../migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f)).map((f) => f.slice(0, 4));
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
    assert.ok(fs.existsSync(path.join(__dirname, '../migrations/0059_object_origin_hourly.sql')), 'the hourly origin reads are migration 0059');
    // Run alone (node test/object-tiering-origin.test.js, no preload): a fresh migrated PGlite of its own, never data/pglite.
    if (!globalThis.__ovMediaTestDb) process.env.MEDIA_PGLITE_DIR = dir('pglite');
    const db = require('../server/db/database');
    await db.initDb();
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/storage-policy').init();
    await require('../server/placement/cost-tiers').init();
    const popularity = require('../server/objects/popularity');
    const origin = require('../server/objects/origin-reads');
    const policy = require('../server/objects/tier-policy');
    const tiering = require('../server/objects/tiering');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-origin' });
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
    const actor = { type: 'service', id: 'live' };

    const now = Date.now();
    const today = popularity.dayOf(now);
    const addObject = async () => {
        const bytes = crypto.randomBytes(4096);
        const sum = crypto.createHash('sha256').update(bytes).digest('hex');
        const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'file', visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'application/octet-stream', size_bytes: bytes.length, content_hash: sum, canonical_provider: 'local', metadata: { filename: 'x.bin' } });
        const file = path.join(process.env.OBJECTS_PATH, 'live', id);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
        await model.updateObject(id, { canonical_key: file });
        await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length, checksum: sum, verified: true });
        return { id, bytes };
    };
    const steadyViews = async (id) => {
        for (const offset of [0, -1, -2]) {
            const day = popularity.addDays(today, offset);
            await db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)', [id, day, 200, `${day}T12:00:00.000Z`]);
        }
    };
    const ids = (list) => list.map((c) => c.id).sort();
    const GB = 1e9;

    // ── 1. The policy keys: 0 (off) by default, validated ──
    assert.strictEqual(policy.DEFAULTS.promoteMinOriginMisses7d, 0);
    assert.strictEqual(policy.DEFAULTS.promoteMinOriginUsd7d, 0);
    for (const [updates, why] of [[{ promoteMinOriginMisses7d: -1 }, /must be >= 0/], [{ promoteMinOriginMisses7d: 1.5 }, /must be integer/], [{ promoteMinOriginUsd7d: -0.1 }, /must be >= 0/]]) {
        await assert.rejects(policy.set(updates, { reason: 'test' }), (e) => e.status === 422 && why.test(e.message), JSON.stringify(updates));
    }
    assert.ok(!/origin/.test(policy.describe().promote), 'off: the rule is not in the words');
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1 }, { actor, reason: 'test: small objects' });
    console.log('✅ promoteMinOriginMisses7d and promoteMinOriginUsd7d: default 0 (off); -1, 1.5 and -$0.1 refused (422)');

    // ── 2. The hourly counts: misses and bytes per object, hour and provider; R2 is never a miss; priced at list ──
    assert.deepStrictEqual([origin.bytesAsked(undefined, 4096), origin.bytesAsked('bytes=0-', 4096), origin.bytesAsked('bytes=100-199', 4096),
        origin.bytesAsked('bytes=-500', 4096), origin.bytesAsked('bytes=4000-9999', 4096), origin.bytesAsked('bytes=5000-', 4096), origin.bytesAsked('bytes=0-1,5-9', 4096)],
    [4096, 4096, 100, 500, 96, 0, 4096]);
    const a = 'obj-a', b = 'obj-b';
    origin.record({ objectId: a, provider: 'b2', bytes: 2 * GB, now });
    origin.record({ objectId: a, provider: 'b2', bytes: 2 * GB, now });
    origin.record({ objectId: a, provider: 'r2', bytes: 9 * GB, now });            // served by the hot copy: not a miss
    origin.record({ objectId: a, provider: 'local', bytes: 5 * GB, now });
    origin.record({ objectId: b, provider: 'b2', bytes: GB, now: now - 9 * 864e5 }); // outside the window and the 8 kept days
    assert.strictEqual(await origin.flush(), 3, 'three (object, hour, provider) rows');
    const cols = (await db.all('SELECT * FROM media_object_origin_hourly ORDER BY object_id, provider')).map((r) => Object.keys(r).sort().join(','));
    assert.deepStrictEqual([...new Set(cols)], ['bytes,hour,misses,object_id,provider'], 'a row names no reader');
    let st = await origin.stats({ ids: [a, b], now });
    // B2: 4 GB × $0.01/GB egress, Class B free; local: $0.
    assert.deepStrictEqual(st.get(a), { misses: 3, bytes: 9 * GB, usd: 0.04 });
    assert.ok(!st.has(b), 'a read 9 days ago is not in the 7-day window');
    assert.strictEqual(await origin.prune({ now }), 1, 'and is pruned');
    console.log('✅ origin reads: 3 misses (2 from B2, 1 local) = $0.04 at list price; an R2 read is no miss; 9-day-old rows pruned');

    // ── 3. The read path: GET /o/:id from the local canonical copy is a miss with the bytes asked ──
    const express = require('express');
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use('/o', require('../server/objects/routes').publicRouter);
    const server = await new Promise((ok) => { const x = app.listen(0, '127.0.0.1', () => ok(x)); });
    const get = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
        http.request(url, { method, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36', ...headers } }, (res) => {
            const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c) }));
        }).on('error', reject).end();
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const served = await addObject();
    assert.strictEqual((await get(`${base}/o/${served.id}`)).status, 200);
    assert.strictEqual((await get(`${base}/o/${served.id}`, { Range: 'bytes=0-99' })).status, 206);
    assert.strictEqual((await get(`${base}/o/${served.id}`, {}, 'HEAD')).status, 200);
    await origin.flush();
    assert.deepStrictEqual(await db.all('SELECT provider, misses, bytes FROM media_object_origin_hourly WHERE object_id = ?', [served.id]),
        [{ provider: 'local', misses: 2, bytes: 4096 + 100 }], 'two GETs; a HEAD sends no bytes and is not counted');
    console.log('✅ GET /o/:id served from the local copy: 2 misses, 4196 bytes asked; HEAD not counted');

    // The presigned redirect to a B2 copy is a miss too, and keeps main's AI-training header (server/ai-training.js):
    // an uploader who said no gets noai, noimageai on the 302 as on the bytes.
    const router = require('../server/placement/router');
    const aiTraining = require('../server/ai-training');
    const real = { route: router.route, mayTrain: aiTraining.mayTrain, ownersOfObject: aiTraining.ownersOfObject };
    const remote = await addObject();
    const signedUrl = 'https://b2.invalid/bucket/obj?X-Amz-Signature=test';
    router.route = async () => ({ provider: 'b2', url: signedUrl, candidates: [{ provider: 'b2', key: `live/${remote.id}` }] });
    aiTraining.ownersOfObject = async () => ['usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1'];
    aiTraining.mayTrain = async () => false;
    const redirected = await new Promise((resolve, reject) => {
        http.get(`${base}/o/${remote.id}`, { headers: { Range: 'bytes=0-99' } }, (res) => { res.resume(); resolve(res); }).on('error', reject);
    });
    Object.assign(router, { route: real.route });
    Object.assign(aiTraining, { mayTrain: real.mayTrain, ownersOfObject: real.ownersOfObject });
    assert.strictEqual(redirected.statusCode, 302);
    assert.strictEqual(redirected.headers.location, signedUrl);
    assert.strictEqual(redirected.headers['x-robots-tag'], aiTraining.robots('noindex', false), 'the redirect says no to AI training');
    assert.match(redirected.headers['x-robots-tag'], /noai/);
    await origin.flush();
    assert.deepStrictEqual(await db.all('SELECT provider, misses, bytes FROM media_object_origin_hourly WHERE object_id = ?', [remote.id]),
        [{ provider: 'b2', misses: 1, bytes: 100 }], 'the B2 redirect is one miss of the 100 bytes asked');
    console.log('✅ GET /o/:id redirected to B2: 1 miss, 100 bytes asked, with the uploader\'s noai header');

    // A sound's render is never a redirect: its B2 copy's bytes pass through Media (streamThrough). That is an origin
    // read like any other, and one a promotion turns into an R2 read: it counts.
    await db.run("INSERT INTO media_sounds (id, app_id, namespace, owner_subject, status) VALUES ('snd-origin', 'live', 'live', 'svc:live', 'active')");
    const render = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'asset', visibility: 'public', lifecycle_status: 'ready',
        mime_type: 'audio/ogg', size_bytes: 3000, content_hash: 'a'.repeat(64), canonical_provider: 'b2', canonical_key: 'sounds/render.ogg',
        metadata: { filename: 'render.ogg', sound_id: 'snd-origin', render_key: 'rk-origin' } });
    // Only the render job marks a render (migration 0058, render_of_sound): metadata naming a sound is no render.
    await db.run('UPDATE media_objects SET render_of_sound = ? WHERE id = ?', ['snd-origin', render]);
    await model.upsertLocation(render, { provider: 'b2', key: 'sounds/render.ogg', state: 'present', size_bytes: 3000, checksum: 'a'.repeat(64), verified: true });
    const heard = await get(`${base}/o/${render}`);
    assert.deepStrictEqual([heard.status, heard.body.length, b2Gets], [200, 3000, 1], 'the render streamed from the stub B2');
    await origin.flush();
    assert.deepStrictEqual(await db.all('SELECT provider, misses, bytes FROM media_object_origin_hourly WHERE object_id = ?', [render]),
        [{ provider: 'b2', misses: 1, bytes: 3000 }], 'a render streamed from B2 is a miss with its bytes');
    server.close();
    console.log('✅ GET /o/:id of a sound render streamed from B2: 1 miss, 3000 bytes');

    // ── 4. Candidates: viewers alone by default; with the rule on, also measured misses and origin cost ──
    const fromB2 = await addObject();          // B2 origin reads
    const fromLocal = await addObject();       // many local reads: misses, but $0
    const quiet = await addObject();           // viewers, no origin reads on record
    for (const o of [fromB2, fromLocal, quiet]) await steadyViews(o.id);
    for (let i = 0; i < 40; i++) origin.record({ objectId: fromB2.id, provider: 'b2', bytes: GB, now: now - (i % 3) * 864e5 });
    for (let i = 0; i < 200; i++) origin.record({ objectId: fromLocal.id, provider: 'local', bytes: GB, now });
    await origin.flush();
    await policy.set({ promoteMinUniqueViewers7d: 500 }, { actor, reason: 'test: viewers' });
    const all = [fromB2.id, fromLocal.id, quiet.id].sort();
    const mine = (list) => list.filter((c) => all.includes(c.id));
    let c = mine(await tiering.promotionCandidates(policy.settings(), { now }));
    assert.deepStrictEqual(ids(c), all, 'off: viewers alone, as before');
    assert.ok(c.every((r) => r.origin_7d === undefined), 'off: no origin query');

    await policy.set({ promoteMinOriginMisses7d: 30 }, { actor, reason: 'test: misses' });
    c = mine(await tiering.promotionCandidates(policy.settings(), { now }));
    assert.deepStrictEqual(ids(c), [fromB2.id, fromLocal.id].sort(), 'no misses on record: no promotion');
    await policy.set({ promoteMinOriginUsd7d: 0.25 }, { actor, reason: 'test: origin cost' });
    c = mine(await tiering.promotionCandidates(policy.settings(), { now }));
    assert.deepStrictEqual(ids(c), [fromB2.id], 'local reads cost $0: misses alone do not pass a cost threshold');
    assert.deepStrictEqual(c[0].origin_7d, { misses: 40, bytes: 40 * GB, usd: 0.4 });
    assert.ok(/reads served without the R2 copy/.test(policy.describe().promote), policy.describe().promote);
    const listed = (await tiering.candidates({ now })).filter((r) => all.includes(r.object_id));
    assert.deepStrictEqual(listed.map((r) => [r.object_id, r.origin_7d && r.origin_7d.misses]), [[fromB2.id, 40]]);
    console.log('✅ candidates: misses >= 30 drop the object with none; $0.25 drops the local one; 40 B2 reads of 1 GB = $0.40 pass');

    // Valkey demand: an hour of reads still needs the origin evidence.
    const demand = { region: 'test', window_s: 3600, read: async (list) => new Map(list.map((id) => [String(id), 1000])) };
    c = mine(await tiering.promotionCandidates(policy.settings(), { now, demand }));
    assert.deepStrictEqual(ids(c), [fromB2.id], 'Valkey path: the same origin rule');
    console.log('✅ Valkey demand: hot reads promote only with the measured origin misses and cost');

    // ── 5. The sweep (gate off): a dry run that names and records the origin evidence; nothing copied ──
    const s = await tiering.runSweep({ now });
    assert.deepStrictEqual([s.gate, s.promoted, s.would_promote], [false, 0, 1], JSON.stringify(s));
    const rows = await db.all("SELECT object_id, outcome, reason, inputs, thresholds FROM media_object_tier_decisions WHERE action = 'promote'");
    assert.deepStrictEqual(rows.map((r) => [r.object_id, r.outcome]), [[fromB2.id, 'dry_run']]);
    assert.ok(/40 reads served without the R2 copy in 7 days .* >= promoteMinOriginMisses7d 30, origin cost \$0\.4 >= promoteMinOriginUsd7d \$0\.25/.test(rows[0].reason), rows[0].reason);
    assert.deepStrictEqual(JSON.parse(rows[0].inputs).origin_7d, { misses: 40, bytes: 40 * GB, usd: 0.4 });
    assert.deepStrictEqual(JSON.parse(rows[0].thresholds).promoteMinOriginUsd7d, { value: 0.25, source: 'setting' });
    assert.ok(!await db.get("SELECT 1 AS x FROM media_locations WHERE provider = 'r2'"), 'no R2 copy was made');
    console.log('✅ sweep: a dry run with the misses and cost in its reason and inputs.origin_7d; nothing copied');

    // ── 6. The counts survive a failed write, and a flush waits for the one in flight (the sweep reads after it) ──
    const realTx = db.getDb().tx;
    const lost = await addObject();
    await steadyViews(lost.id);
    for (let i = 0; i < 40; i++) origin.record({ objectId: lost.id, provider: 'b2', bytes: GB, now });
    db.getDb().tx = async () => { throw new Error('connection reset'); };
    assert.strictEqual(await origin.flush(), 0, 'the write failed');
    db.getDb().tx = realTx;
    c = (await tiering.promotionCandidates(policy.settings(), { now })).filter((r) => r.id === lost.id);
    assert.deepStrictEqual(c.map((r) => r.origin_7d), [{ misses: 40, bytes: 40 * GB, usd: 0.4 }],
        'the 40 reads a failed write held are written by the next flush (the sweep\'s), and the object is a candidate');
    console.log('✅ a failed write keeps its counts: the sweep\'s flush writes them and the object still qualifies');

    const racing = await addObject();
    for (let i = 0; i < 40; i++) origin.record({ objectId: racing.id, provider: 'b2', bytes: GB, now });
    let open;
    const gate = new Promise((r) => { open = r; });
    db.getDb().tx = async (fn) => { await gate; return realTx.call(db.getDb(), fn); };
    const timerFlush = origin.flush();         // the minute's flush, its write not committed yet
    db.getDb().tx = realTx;
    let sweepFlushed = false;
    const sweepFlush = origin.flush().then(() => { sweepFlushed = true; });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(sweepFlushed, false, 'a flush called while another writes waits for it (or the sweep reads before those counts commit)');
    open();
    await Promise.all([timerFlush, sweepFlush]);
    assert.strictEqual((await origin.stats({ ids: [racing.id], now })).get(racing.id).misses, 40);
    console.log('✅ a flush during another one returns after that write commits: the sweep never reads before it');

    b2.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
