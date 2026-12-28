'use strict';
// Objects in demand but too big to promote (plan new 118): each object tiering sweep counts the ready native objects
// that pass the promotion's demand rules on the demand source it used but are over promoteMaxSizeMb
// (oversize_blocked), and /metrics shows the last count as media_tier_oversize_blocked beside the sweep's timestamp.
// A count that could not be read is unknown (null, no series), never 0. The gate stays off: dry runs only, no byte moves.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-oversize-sweep-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        // A provider nobody answers on: with the gate off nothing is ever sent to it.
        MEDIA_R2_ENDPOINT: 'http://127.0.0.1:9', MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/storage-policy').init();
    const popularity = require('../server/objects/popularity');
    const policy = require('../server/objects/tier-policy');
    const tiering = require('../server/objects/tiering');
    const placement = require('../server/placement/demand');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-oversize-sweep' });
    await db.upsertApp({ app_id: 'sbx', api_key: 'sbx-key-oversize-sweep' });
    await db.run("UPDATE apps SET env = 'sandbox' WHERE app_id = 'sbx'");
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1 }, { actor: { type: 'service', id: 'live' }, reason: 'test: a 1 MB bound' });
    assert.strictEqual(policy.settings().active, false, 'the gate stays off');
    const MAX = 1024 * 1024;

    const today = popularity.dayOf(Date.now());
    // An object of `size` bytes with a verified local copy (written only when it fits: the oversize rows are never read).
    const addObject = async (size, { app = 'live', status = 'ready' } = {}) => {
        const bytes = crypto.randomBytes(Math.min(size, MAX));
        const sum = crypto.createHash('sha256').update(bytes).digest('hex');
        const id = await model.createObject({ app_id: app, namespace: app, kind: 'file', visibility: 'public', lifecycle_status: status,
            mime_type: 'application/octet-stream', size_bytes: size, content_hash: sum, canonical_provider: 'local', metadata: { filename: 'x.bin' } });
        const file = path.join(process.env.OBJECTS_PATH, app, id);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
        await model.updateObject(id, { canonical_key: file });
        await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: size, checksum: sum, verified: true });
        return id;
    };
    const views = async (id, n) => {
        await db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)', [id, today, n, `${today}T12:00:00.000Z`]);
    };
    const metricsText = async () => {
        const registry = require('openvibe-shared/metrics').createRegistry();
        require('../server/observability').domainMetrics(registry, { db, recorder: { activeCount: () => 0 }, events: { status: () => ({ enabled: false }) } });
        return await registry.metricsAsync();
    };
    const series = (text, name) => { const m = text.match(new RegExp(`^${name} (\\S+)$`, 'm')); return m ? Number(m[1]) : null; };

    // ── 1. Before any sweep: no series, never a made-up 0 ──
    let text = await metricsText();
    assert.strictEqual(series(text, 'media_tier_oversize_blocked'), null, text);
    assert.strictEqual(series(text, 'media_tier_object_sweep_last_run_timestamp_seconds'), null);
    console.log('✅ /metrics: no oversize count before the first sweep');

    // ── 2. The daily counts: two objects over the bound with the demand; the rest are not counted ──
    const atBound = await addObject(MAX);               // exactly promoteMaxSizeMb: it may promote, it is not oversize
    await views(atBound, 900);
    const justOver = await addObject(MAX + 1);          // one byte over
    await views(justOver, 900);
    const big = await addObject(5 * MAX);
    await views(big, 600);
    const quiet = await addObject(6 * MAX);             // no demand on the daily counts
    await views(quiet, 10);
    const sandboxed = await addObject(5 * MAX, { app: 'sbx' });
    await views(sandboxed, 900);
    const notReady = await addObject(5 * MAX, { status: 'uploading' });
    await views(notReady, 900);
    const cached = await addObject(5 * MAX);            // already in R2
    await views(cached, 900);
    await model.upsertLocation(cached, { provider: 'r2', key: `r2/${cached}`, state: 'present', size_bytes: 5 * MAX, verified: true });

    const s = await tiering.runSweep();
    assert.deepStrictEqual([s.gate, s.demand_source, s.would_promote, s.promoted], [false, 'pg', 1, 0], JSON.stringify(s));
    assert.deepStrictEqual(s.oversize_blocked, { count: 2, bytes: (MAX + 1) + 5 * MAX, max_bytes: MAX, demand_source: 'pg', capped: false });
    const decided = await db.all("SELECT object_id, outcome FROM media_object_tier_decisions WHERE action = 'promote'");
    assert.deepStrictEqual(decided.map((r) => [r.object_id, r.outcome]), [[atBound, 'dry_run']], 'the oversize objects get no decision: they are only counted');
    assert.ok(!await db.get("SELECT 1 AS x FROM media_locations WHERE provider = 'r2' AND object_id <> ?", [cached]), 'no R2 copy was made');

    text = await metricsText();
    assert.strictEqual(series(text, 'media_tier_oversize_blocked'), 2, text);
    const at = series(text, 'media_tier_object_sweep_last_run_timestamp_seconds');
    assert.ok(at && Math.abs(at - Date.now() / 1000) < 120, `the sweep's time: ${at}`);
    const report = await tiering.report();
    assert.strictEqual(report.sweep.last_result.oversize_blocked, 2, 'the operator view shows the last count');
    assert.strictEqual(report.eligible_to_promote, 1, 'the eligible count is unchanged: oversize objects are apart');
    console.log('✅ daily counts: 2 objects over the bound counted (1 byte over and 5 MB), not the one at the bound, quiet, sandbox, not ready or in R2');

    // ── 3. Valkey demand: the count follows the source the sweep used (hourly reads), not the daily counts ──
    const hotKeys = new Set();
    let failFor = null;
    placement.useValkey({ key: (...p) => 'ov:media:' + p.join(':'), client: {
        async mget(...keys) {
            if (failFor && keys.some((k) => k.endsWith(`:${failFor}`))) throw new Error('valkey went away');
            for (const k of keys) hotKeys.add(k);
            // Hot: everything except `big`, which has viewers in the daily counts but none this hour.
            return keys.map((k) => (k.endsWith(`:${big}`) ? '0' : '1000'));
        },
        async zrange() { return []; },
    } });
    let vs;
    try {
        vs = await tiering.runSweep();
    } finally {
        placement.useValkey(null);
    }
    assert.strictEqual(vs.demand_source, 'valkey', JSON.stringify(vs));
    // justOver and quiet are hot this hour; big is not; sandbox, not-ready and cached ones stay out.
    assert.deepStrictEqual([vs.oversize_blocked.count, vs.oversize_blocked.demand_source], [2, 'valkey'], JSON.stringify(vs.oversize_blocked));
    assert.strictEqual(vs.oversize_blocked.bytes, (MAX + 1) + 6 * MAX, 'justOver and quiet, not big');
    assert.ok([...hotKeys].some((k) => k.endsWith(`:${quiet}`)), 'the oversize objects were read on Valkey');
    console.log('✅ Valkey demand: the count reads the hourly reads the sweep used (a quiet day but a hot hour counts; a cold hour does not)');

    // ── 4. A failed read is unknown, never 0: the sweep goes on, the count is null with its error, /metrics has no series ──
    failFor = justOver;
    placement.useValkey({ key: (...p) => 'ov:media:' + p.join(':'), client: {
        async mget(...keys) {
            // The candidate scan reads objects within the size window only; the count's first page has justOver.
            if (keys.some((k) => k.endsWith(`:${failFor}`))) throw new Error('valkey went away');
            return keys.map(() => '1000');
        },
        async zrange() { return []; },
    } });
    let fs_;
    try {
        fs_ = await tiering.runSweep();
    } finally {
        placement.useValkey(null);
    }
    assert.strictEqual(fs_.demand_source, 'valkey', 'the sweep itself read Valkey');
    assert.strictEqual(fs_.error, undefined, 'the sweep completes');
    assert.deepStrictEqual([fs_.oversize_blocked.count, fs_.oversize_blocked.bytes, fs_.oversize_blocked.error], [null, null, 'valkey went away'], JSON.stringify(fs_.oversize_blocked));
    text = await metricsText();
    assert.strictEqual(series(text, 'media_tier_oversize_blocked'), null, 'an unknown count is no series, not 0');
    assert.ok(series(text, 'media_tier_object_sweep_last_run_timestamp_seconds'), 'the sweep still says when it ran');
    assert.strictEqual((await tiering.report()).sweep.last_result.oversize_blocked, null);
    console.log('✅ failed count: null with the error, no /metrics series, the sweep completes');

    // ── 5. A result from before this change (no oversize_blocked) is unknown too ──
    await tiering.runSweep();
    assert.strictEqual(tiering.lastSweep().result.oversize_blocked.count, 2);
    delete tiering.lastSweep().result.oversize_blocked;
    assert.strictEqual(series(await metricsText(), 'media_tier_oversize_blocked'), null);
    assert.strictEqual((await tiering.report()).sweep.last_result.oversize_blocked, null);
    console.log('✅ an earlier release\'s sweep result: unknown, not 0');

    // ── 6. The clock moved on: eight days later the demand is out of the window and nothing is counted ──
    const later = await tiering.runSweep({ now: Date.now() + 8 * 864e5 });
    assert.deepStrictEqual([later.oversize_blocked.count, later.oversize_blocked.bytes], [0, 0], JSON.stringify(later.oversize_blocked));
    assert.strictEqual(series(await metricsText(), 'media_tier_oversize_blocked'), 0, 'a measured 0 is a series');
    console.log('✅ eight days on: the old demand counts nothing (a measured 0)');

    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
