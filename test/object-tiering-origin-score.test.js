'use strict';
// Ranking R2 promotions by the measured origin cost (plan new 118): media.object_tier promoteScoreByOriginCost (off by
// default) puts the 7 days of measured origin reads and their list-price cost (server/objects/origin-reads.js) in
// the value-per-dollar score in place of the viewer estimate, on the daily-count path and the Valkey path. It only
// orders the candidates; the thresholds still decide who may move. The gate stays off: dry runs only, no byte copied.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-origin-score-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        // A provider nobody answers on: with the gate off nothing is ever sent to it.
        MEDIA_R2_ENDPOINT: 'http://127.0.0.1:9', MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
    });
    // Run alone (node test/object-tiering-origin-score.test.js, no preload): a fresh migrated PGlite of its own, never data/pglite.
    if (!globalThis.__ovMediaTestDb) process.env.MEDIA_PGLITE_DIR = dir('pglite');
    const db = require('../server/db/database');
    await db.initDb();
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    const sp = require('../server/placement/storage-policy');
    await sp.init();
    await require('../server/placement/cost-tiers').init();
    const popularity = require('../server/objects/popularity');
    const origin = require('../server/objects/origin-reads');
    const policy = require('../server/objects/tier-policy');
    const tiering = require('../server/objects/tiering');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-origin-score' });
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
    const actor = { type: 'service', id: 'live' };

    const now = Date.now();
    const today = popularity.dayOf(now);
    const GB = 1e9;
    const addObject = async (viewersPerDay) => {
        const bytes = crypto.randomBytes(4096);
        const sum = crypto.createHash('sha256').update(bytes).digest('hex');
        const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'file', visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'application/octet-stream', size_bytes: bytes.length, content_hash: sum, canonical_provider: 'local', metadata: { filename: 'x.bin' } });
        const file = path.join(process.env.OBJECTS_PATH, 'live', id);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
        await model.updateObject(id, { canonical_key: file });
        await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length, checksum: sum, verified: true });
        for (const offset of [0, -1, -2]) {
            const day = popularity.addDays(today, offset);
            await db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)', [id, day, viewersPerDay, `${day}T12:00:00.000Z`]);
        }
        return id;
    };

    // ── 1. The key: false (off) by default, a boolean only; a revision saved without it reads false ──
    assert.strictEqual(policy.DEFAULTS.promoteScoreByOriginCost, false);
    await assert.rejects(policy.set({ promoteScoreByOriginCost: 'yes' }, { reason: 'test' }), (e) => e.status === 422, 'a string is refused');
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1 }, { actor, reason: 'test: small objects' });
    assert.strictEqual(policy.settings().promoteScoreByOriginCost, false, 'a revision that does not set it keeps it off');
    assert.ok(/reads estimated from the viewers/.test(policy.describe().promote), policy.describe().promote);
    console.log('✅ promoteScoreByOriginCost: default false; "yes" refused (422); a revision without it is off');

    // Most viewers but few origin reads; fewest viewers but the most origin dollars; viewers and no origin read on
    // record; many origin reads, all from a local copy ($0).
    const popular = await addObject(900);
    const costly = await addObject(200);
    const unmeasured = await addObject(700);
    const localOnly = await addObject(300);
    for (let i = 0; i < 5; i++) origin.record({ objectId: popular, provider: 'b2', bytes: GB, now });
    for (let i = 0; i < 40; i++) origin.record({ objectId: costly, provider: 'b2', bytes: GB, now: now - (i % 3) * 864e5 });
    for (let i = 0; i < 400; i++) origin.record({ objectId: localOnly, provider: 'local', bytes: GB, now });
    await origin.flush();
    const mine = [popular, costly, unmeasured, localOnly];
    const order = (list) => list.filter((c) => mine.includes(c.id)).map((c) => c.id);

    // ── 2. Off: the viewer estimate ranks, and nothing reads the origin counts ──
    let c = await tiering.promotionCandidates(policy.settings(), { now });
    assert.deepStrictEqual(order(c), [popular, unmeasured, localOnly, costly], 'off: most viewers first, as before');
    assert.ok(c.every((r) => r.origin_7d === undefined && r.value_basis === undefined), 'off: no origin query');
    const listedOff = (await tiering.candidates({ now })).filter((r) => mine.includes(r.object_id));
    assert.ok(listedOff.every((r) => r.value_basis === 'unique_viewers_7d'), JSON.stringify(listedOff));
    console.log('✅ off: ranked by viewers (900, 700, 300, 200 a day); value_basis unique_viewers_7d');

    // ── 3. On: the measured origin dollars rank; no measured cost scores 0 ──
    await policy.set({ promoteScoreByOriginCost: true }, { actor, reason: 'test: rank by origin cost' });
    c = await tiering.promotionCandidates(policy.settings(), { now });
    assert.deepStrictEqual(order(c).slice(0, 2), [costly, popular], 'on: $0.40 of origin reads outranks $0.05, whatever the viewers');
    const by = new Map(c.map((r) => [r.id, r]));
    assert.ok(by.get(costly).value_per_dollar > by.get(popular).value_per_dollar && by.get(popular).value_per_dollar > 0);
    assert.strictEqual(by.get(unmeasured).value_per_dollar, 0, 'no origin read measured: nothing to save, score 0');
    assert.strictEqual(by.get(localOnly).value_per_dollar, 0, '400 reads from a local copy cost $0: score 0');
    assert.deepStrictEqual(order(c).slice(2), [unmeasured, localOnly], 'the zeros tie, then most viewers');
    assert.ok(mine.every((id) => by.get(id).value_basis === 'origin_7d'));
    assert.deepStrictEqual(by.get(costly).origin_7d, { misses: 40, bytes: 40 * GB, usd: 0.4 });
    assert.deepStrictEqual(mine.map((id) => by.has(id)), [true, true, true, true], 'ranking only: with the thresholds at 0 nobody is dropped');
    const listedOn = (await tiering.candidates({ now })).filter((r) => mine.includes(r.object_id));
    assert.deepStrictEqual(listedOn.slice(0, 2).map((r) => [r.object_id, r.value_basis]), [[costly, 'origin_7d'], [popular, 'origin_7d']]);
    assert.ok(/measured origin cost over the 7 days against what the R2 copy would cost/.test(policy.describe().promote), policy.describe().promote);
    console.log('✅ on: $0.40 origin cost (200 viewers a day) before $0.05 (900); no measured cost and $0 local reads score 0');

    // ── 4. The Valkey path: the same score replaces the hour of reads ──
    const reads = new Map([[popular, 5000], [costly, 1000], [unmeasured, 3000], [localOnly, 2000]]);
    const demand = { region: 'test', window_s: 3600, read: async (list) => new Map(list.map((id) => [String(id), reads.get(id) || 0])) };
    await policy.set({ promoteScoreByOriginCost: false }, { actor, reason: 'test: off' });
    assert.deepStrictEqual(order(await tiering.promotionCandidates(policy.settings(), { now, demand })), [popular, unmeasured, localOnly, costly], 'off: most reads first');
    await policy.set({ promoteScoreByOriginCost: true }, { actor, reason: 'test: on' });
    c = await tiering.promotionCandidates(policy.settings(), { now, demand });
    assert.deepStrictEqual(order(c), [costly, popular, unmeasured, localOnly], 'on: origin cost first, then the hour of reads');
    console.log('✅ Valkey demand: the measured origin cost ranks in place of the hour of reads');

    // ── 5. The sweep (gate off, a budget of 1): the dry run goes to the costliest origin and says why ──
    await sp.set({ classes: { download: { maxPromotionsPerSweep: 1 } } }, { reason: 'test: download budget 1' });
    const s = await tiering.runSweep({ now });
    assert.deepStrictEqual([s.gate, s.promoted, s.would_promote], [false, 0, 1], JSON.stringify(s));
    const rows = await db.all("SELECT object_id, outcome, reason, inputs FROM media_object_tier_decisions WHERE action = 'promote' AND outcome = 'dry_run'");
    assert.deepStrictEqual(rows.map((r) => r.object_id), [costly], 'the one slot goes to $0.40 of origin reads, not to 900 viewers a day');
    const inputs = JSON.parse(rows[0].inputs);
    assert.deepStrictEqual([inputs.value_basis, inputs.origin_7d], ['origin_7d', { misses: 40, bytes: 40 * GB, usd: 0.4 }]);
    assert.ok(/40 reads served without the R2 copy in 7 days .*origin cost \$0\.4; .*value per dollar [0-9.e+]+ \(measured origin cost per R2 dollar, promoteScoreByOriginCost\), 1 of budget 1/.test(rows[0].reason), rows[0].reason);
    assert.ok(!await db.get("SELECT 1 AS x FROM media_locations WHERE provider = 'r2'"), 'no R2 copy was made');
    console.log('✅ sweep: the dry run records value_basis origin_7d and names the cost in its reason; nothing copied');

    // ── 6. Counts that cannot be read are an error, never "no origin cost" ──
    const realStats = origin.stats;
    origin.stats = async () => { throw new Error('connection reset'); };
    await assert.rejects(tiering.promotionCandidates(policy.settings(), { now }), /connection reset/);
    await assert.rejects(tiering.promotionCandidates(policy.settings(), { now, demand }), /connection reset/);
    const before = (await db.get('SELECT COUNT(*)::int AS n FROM media_object_tier_decisions')).n;
    const failed = await tiering.runSweep({ now: now + 864e5 });
    assert.ok(/connection reset/.test(failed.error || ''), JSON.stringify(failed));
    assert.strictEqual((await db.get('SELECT COUNT(*)::int AS n FROM media_object_tier_decisions')).n, before, 'no decision on unread counts');
    origin.stats = realStats;
    console.log('✅ an unreadable count fails the candidates and the sweep; nothing is ranked or recorded as $0');

    // ── 7. Valkey healthy, the origin counts unreadable once: the sweep fails; it does not blame Valkey and switch ──
    // to the daily counts (which would rank and dry-run on the second, successful read of the same table)
    const placement = require('../server/placement/demand');
    placement.useValkey({ key: (...p) => 'ov:media:' + p.join(':'), client: { async mget(...keys) { return keys.map(() => '5000'); }, async zrange() { return []; } } });
    let statsCalls = 0;
    origin.stats = async (...a) => { if (++statsCalls === 1) throw new Error('statement timeout'); return realStats(...a); };
    let once;
    try {
        once = await tiering.runSweep({ now: now + 2 * 864e5 });
    } finally {
        origin.stats = realStats;
        placement.useValkey(null);
    }
    assert.ok(/origin reads unreadable: statement timeout/.test(once.error || ''), JSON.stringify(once));
    assert.ok(once.demand_source === undefined && once.demand_fallback === undefined, 'not reported as a Valkey failure');
    assert.strictEqual((await db.get('SELECT COUNT(*)::int AS n FROM media_object_tier_decisions')).n, before, 'no decision from a fallback');
    console.log('✅ Valkey sweep: one failed read of the origin counts fails the sweep; no "Valkey read failed" fallback, no decision');

    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
