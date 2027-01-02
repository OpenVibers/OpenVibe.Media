'use strict';
// Refusing R2 promotions that would not pay for themselves (plan new 118): media.object_tier
// promoteRequireOriginSavings (off by default), with promoteScoreByOriginCost on, refuses a promotion whose value per
// dollar is below 1: the measured origin dollars the copy would save do not cover what it costs. The gate stays
// off: dry runs and refusals only, no byte copied.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-origin-savings-'));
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
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-origin-savings' });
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
    assert.strictEqual(policy.DEFAULTS.promoteRequireOriginSavings, false);
    await assert.rejects(policy.set({ promoteRequireOriginSavings: 'yes' }, { reason: 'test' }), (e) => e.status === 422, 'a string is refused');
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1, promoteScoreByOriginCost: true }, { actor, reason: 'test: small objects, origin score' });
    assert.strictEqual(policy.settings().promoteRequireOriginSavings, false, 'a revision that does not set it keeps it off');
    assert.ok(!/promoteRequireOriginSavings/.test(policy.describe().promote), policy.describe().promote);
    console.log('✅ promoteRequireOriginSavings: default false; "yes" refused (422); a revision without it is off');

    // Origin reads that cost far more than an R2 copy of 4 KB; origin reads so small they cost less than R2 charges
    // to serve them; viewers and no origin read on record.
    const pays = await addObject(200);
    const thin = await addObject(900);
    const unmeasured = await addObject(700);
    for (let i = 0; i < 40; i++) origin.record({ objectId: pays, provider: 'b2', bytes: GB, now });
    for (let i = 0; i < 40; i++) origin.record({ objectId: thin, provider: 'b2', bytes: 4096, now });
    await origin.flush();
    const mine = [pays, thin, unmeasured];
    await sp.set({ classes: { download: { maxPromotionsPerSweep: 10 } } }, { reason: 'test: room for all three' });
    const scored = new Map((await tiering.promotionCandidates(policy.settings(), { now })).map((r) => [r.id, r]));
    assert.ok(scored.get(pays).value_per_dollar >= 1, String(scored.get(pays).value_per_dollar));
    assert.ok(scored.get(thin).value_per_dollar > 0 && scored.get(thin).value_per_dollar < 1, String(scored.get(thin).value_per_dollar));
    assert.strictEqual(scored.get(unmeasured).value_per_dollar, 0);
    const decisions = async (outcome) => (await db.all("SELECT object_id, reason, error FROM media_object_tier_decisions WHERE action = 'promote' AND outcome = ? ORDER BY id", [outcome]))
        .filter((r) => mine.includes(r.object_id));

    // ── 2. Off: the origin score only ranks; every candidate is a would-be move ──
    let s = await tiering.runSweep({ now });
    assert.deepStrictEqual([s.would_promote, s.refused, s.constraints.refused.savings], [3, 0, 0], JSON.stringify(s));
    assert.deepStrictEqual((await decisions('dry_run')).map((r) => r.object_id), [pays, thin, unmeasured]);
    console.log('✅ off: the copies that cost more than they save are still proposed (dry runs), as before');

    // ── 3. On: a value per dollar below 1 is refused, in the sweep and in the candidates list ──
    await policy.set({ promoteRequireOriginSavings: true }, { actor, reason: 'test: require savings' });
    assert.ok(/below 1 is refused/.test(policy.describe().promote), policy.describe().promote);
    const listed = new Map((await tiering.candidates({ now })).map((r) => [r.object_id, r.blocked_by]));
    assert.strictEqual(listed.get(pays), null, 'savings cover the copy: nothing blocks it');
    assert.ok(/^value per dollar [0-9.e+-]+ < 1: the measured origin cost the copy would save \(\$[0-9.e+-]+ a month\) does not cover what the R2 copy costs \(promoteRequireOriginSavings\)$/.test(listed.get(thin)), listed.get(thin));
    assert.ok(/^value per dollar 0 < 1: .*\(\$0 a month\)/.test(listed.get(unmeasured)), listed.get(unmeasured));
    s = await tiering.runSweep({ now: now + 60e3 });
    assert.deepStrictEqual([s.would_promote + s.repeats, s.refused, s.constraints.refused.savings], [1, 2, 2], JSON.stringify(s));
    const refused = await decisions('refused');
    assert.deepStrictEqual(refused.map((r) => r.object_id), [thin, unmeasured], 'the two that would not pay for their copy');
    for (const r of refused) {
        assert.ok(/; refused: value per dollar [0-9.e+-]+ < 1: the measured origin cost/.test(r.reason), r.reason);
        assert.ok(/promoteRequireOriginSavings\)$/.test(r.error), r.error);
    }
    assert.ok(!await db.get("SELECT 1 AS x FROM media_locations WHERE provider = 'r2'"), 'no R2 copy was made');
    console.log('✅ on: value per dollar below 1 (thin origin reads, none measured) refused with the score and monthly saving; above 1 still proposed');

    // ── 4. The same day again: the refusals count, but are not recorded twice ──
    s = await tiering.runSweep({ now: now + 120e3 });
    assert.deepStrictEqual([s.refused, s.constraints.refused.savings], [0, 2], JSON.stringify(s));
    assert.strictEqual((await decisions('refused')).length, 2, 'one refusal a day per object');
    console.log('✅ a second sweep the same day counts the refusals without a second record');

    // ── 5. A row scored without the measured figures is refused, never read as enough savings ──
    const settings = policy.settings();
    assert.ok(/no measured origin savings on record/.test(tiering.savingsRefusal({ value_per_dollar: 50, value_basis: 'unique_viewers_7d' }, settings)));
    assert.ok(/no measured origin savings on record/.test(tiering.savingsRefusal({ value_per_dollar: NaN, value_basis: 'origin_7d', origin_7d: { misses: 1, bytes: 1, usd: 1 } }, settings)));
    assert.strictEqual(tiering.savingsRefusal({ value_per_dollar: 1, value_basis: 'origin_7d', origin_7d: { misses: 1, bytes: 1, usd: 1 } }, settings), null, 'exactly 1 pays for itself');
    console.log('✅ no measured figures, or a score that is not a number, is refused');

    // ── 6. promoteScoreByOriginCost off: the setting does nothing ──
    await policy.set({ promoteScoreByOriginCost: false }, { actor, reason: 'test: viewer score' });
    assert.ok(/does nothing while promoteScoreByOriginCost is off/.test(policy.describe().promote), policy.describe().promote);
    assert.ok((await tiering.candidates({ now })).filter((r) => mine.includes(r.object_id)).every((r) => r.blocked_by === null));
    s = await tiering.runSweep({ now: now + 2 * 864e5 });
    assert.strictEqual(s.constraints.refused.savings, 0, JSON.stringify(s));
    console.log('✅ with promoteScoreByOriginCost off nothing is refused for savings');

    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
