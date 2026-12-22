'use strict';
// Sustained demand for R2 promotion (plan new 118): media.object_tier promoteMinDaysViewed. With it above 1, a
// native object promotes only when its daily counts show viewers on that many distinct UTC days of the 7-day
// window, so a one-day burst (a single referrer spike) never promotes alone, on the daily-count path and on the
// Valkey path (an hour of reads also needs the days on record). Default 1: the earlier rules, unchanged. The
// gate stays off here: the sweep records dry runs only, and no byte is copied.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-sustained-'));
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
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-sustained' });
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });

    const today = popularity.dayOf(Date.now());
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
        return id;
    };
    const views = async (id, entries) => {
        for (const [offset, n] of entries) {
            const day = popularity.addDays(today, offset);
            await db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)', [id, day, n, `${day}T12:00:00.000Z`]);
        }
    };
    const ids = (list) => list.map((c) => c.id).sort();

    // ── 1. The policy key: default 1 (no change), a whole number of days within the 7-day window ──
    assert.strictEqual(policy.DEFAULTS.promoteMinDaysViewed, 1);
    assert.strictEqual(policy.settings().promoteMinDaysViewed, 1);
    for (const [updates, why] of [[{ promoteMinDaysViewed: 0 }, /must be >= 1/], [{ promoteMinDaysViewed: 8 }, /must be <= 7/], [{ promoteMinDaysViewed: 2.5 }, /must be integer/]]) {
        await assert.rejects(policy.set(updates, { reason: 'test' }), (e) => e.status === 422 && why.test(e.message), JSON.stringify(updates));
    }
    assert.strictEqual(policy.settings().active, false, 'the gate stays off');
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1 }, { actor: { type: 'service', id: 'live' }, reason: 'test: small objects' });
    console.log('✅ promoteMinDaysViewed: default 1; 0, 8 and 2.5 refused (422)');

    // ── 2. Daily counts: a one-day burst and a steady audience, both over 500 viewers in 7 days ──
    const burst = await addObject();
    await views(burst, [[0, 900]]);
    const steady = await addObject();
    await views(steady, [[0, 200], [-1, 200], [-3, 200]]);
    let c = await tiering.promotionCandidates(policy.settings());
    assert.deepStrictEqual(ids(c), [burst, steady].sort(), 'default 1: both promote, as before');
    assert.deepStrictEqual(c.map((r) => [r.id, r.days_viewed_7d]).sort(), [[burst, 1], [steady, 3]].sort());

    await policy.set({ promoteMinDaysViewed: 3 }, { actor: { type: 'service', id: 'live' }, reason: 'test: sustained demand' });
    c = await tiering.promotionCandidates(policy.settings());
    assert.deepStrictEqual(ids(c), [steady], 'a one-day burst no longer promotes alone');
    assert.ok(/on at least promoteMinDaysViewed \(3\) of those 7 days/.test(policy.describe().promote), policy.describe().promote);
    const listed = await tiering.candidates();
    assert.deepStrictEqual(listed.map((r) => [r.object_id, r.days_viewed_7d]), [[steady, 3]]);
    console.log('✅ daily counts: with promoteMinDaysViewed 3, 900 viewers on one day do not promote; 600 over 3 days do');

    // ── 3. Valkey demand: an hour of reads promotes only with the viewed days on record ──
    const fresh = await addObject();                                   // hot this hour, never in the daily counts
    const demand = { region: 'test', window_s: 3600, read: async (list) => new Map(list.map((id) => [String(id), 1000])) };
    c = await tiering.promotionCandidates(policy.settings(), { demand });
    assert.deepStrictEqual(ids(c), [steady], 'reads in one hour alone are not sustained demand');
    assert.strictEqual(c[0].days_viewed_7d, 3);
    await policy.set({ promoteMinDaysViewed: 1 }, { actor: { type: 'service', id: 'live' }, reason: 'test: back to the default' });
    c = await tiering.promotionCandidates(policy.settings(), { demand });
    assert.deepStrictEqual(ids(c), [burst, fresh, steady].sort(), 'default 1: the hourly reads decide, as before');
    console.log('✅ Valkey demand: with promoteMinDaysViewed 3, a burst of reads promotes only an object viewed on 3 days');

    // ── 4. The sweep (gate off): a dry run for the steady object, its days in the reason and the inputs ──
    await policy.set({ promoteMinDaysViewed: 3 }, { actor: { type: 'service', id: 'live' }, reason: 'test: sustained demand' });
    const s = await tiering.runSweep();
    assert.deepStrictEqual([s.gate, s.demand_source, s.promoted, s.would_promote], [false, 'pg', 0, 1], JSON.stringify(s));
    const rows = await db.all("SELECT object_id, outcome, reason, inputs, thresholds FROM media_object_tier_decisions WHERE action = 'promote'");
    assert.deepStrictEqual(rows.map((r) => [r.object_id, r.outcome]), [[steady, 'dry_run']], 'no decision for the burst or the fresh object');
    assert.ok(/viewed on 3 of the last 7 days >= promoteMinDaysViewed 3/.test(rows[0].reason), rows[0].reason);
    assert.strictEqual(JSON.parse(rows[0].inputs).days_viewed_7d, 3);
    assert.deepStrictEqual(JSON.parse(rows[0].thresholds).promoteMinDaysViewed, { value: 3, source: 'setting' });
    assert.ok(!await db.get("SELECT 1 AS x FROM media_locations WHERE provider = 'r2'"), 'no R2 copy was made');
    console.log('✅ sweep: a dry run names the viewed days and records days_viewed_7d and the threshold; nothing copied');

    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
