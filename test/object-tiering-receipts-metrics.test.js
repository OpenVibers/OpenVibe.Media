'use strict';
// Tier decision receipts on /metrics (plan new 118): media_tier_object_receipts_24h{action,receipt} and
// media_tier_object_moves_waiting_retry{action} read tiering.receipts24h for every tenant, so an alert can watch held
// and waiting-to-retry moves on their own. Reporting only: the gate stays off and no byte is copied.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-receipts-metrics-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const tiering = require('../server/objects/tiering');
    await db.initDb();
    await db.run('DELETE FROM media_object_tier_decisions');   // a fresh log, also when run against a reused dev database
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-receipts-metrics' });
    await db.upsertApp({ app_id: 'games', api_key: 'games-key-receipts-metrics' });

    const addObject = async (app = 'live') => await model.createObject({ app_id: app, namespace: app, kind: 'file', visibility: 'public',
        lifecycle_status: 'ready', mime_type: 'application/octet-stream', size_bytes: 4096, content_hash: crypto.randomBytes(32).toString('hex'),
        canonical_provider: 'local', metadata: { filename: 'x.bin' } });
    const row = async (id, action, outcome, ago, error = null, app = 'live') => await db.run(`INSERT INTO media_object_tier_decisions
            (decided_at, object_id, app_id, action, from_provider, to_provider, outcome, trigger, reason, error)
            VALUES (ov_now_iso(?), ?, ?, ?, 'local', 'r2', ?, 'sweep', 'test', ?)`, [`-${ago} hours`, id, app, action, outcome, error]);

    const registry = require('openvibe-shared/metrics').createRegistry();
    require('../server/observability').domainMetrics(registry, { db, recorder: { activeCount: () => 0 }, events: { status: () => ({ enabled: false }) } });
    const series = (text, name) => Object.fromEntries(text.split('\n').filter((l) => l.startsWith(`${name}{`))
        .map((l) => { const [k, v] = l.slice(name.length).split(' '); return [k, Number(v)]; }));

    // ── 1. Nothing decided yet: every series is there at 0, so an alert reads 0, not a missing series ──
    let text = await registry.metricsAsync();
    let rec = series(text, 'media_tier_object_receipts_24h');
    assert.strictEqual(Object.keys(rec).length, 12, text);
    assert.ok(Object.values(rec).every((v) => v === 0), text);
    assert.deepStrictEqual(series(text, 'media_tier_object_moves_waiting_retry'), { '{action="promote"}': 0, '{action="demote"}': 0 });
    console.log('✅ no decisions: 12 receipt series and 2 waiting series, all 0');

    // ── 2. Receipts by action, every tenant: a hold apart from other refusals, a dry run apart from an applied move ──
    await row(await addObject(), 'promote', 'refused', 1, 'held');
    await row(await addObject('games'), 'promote', 'refused', 1, 'held', 'games');
    await row(await addObject(), 'promote', 'refused', 2, 'the object is deleting');
    await row(await addObject(), 'promote', 'dry_run', 2);
    await row(await addObject(), 'promote', 'done', 3);
    const waiting = await addObject();
    await row(waiting, 'promote', 'failed', 1, 'the R2 copy read back does not match');   // open, within the 6 h back-off
    await row(await addObject(), 'promote', 'failed', 8, 'old failure');                 // past the back-off: failed, not waiting
    await row(await addObject(), 'promote', 'refused', 30, 'held');                       // older than a day: not counted
    const r2Copy = await addObject('games');
    await model.upsertLocation(r2Copy, { provider: 'r2', key: `objects/games/${r2Copy}`, state: 'present', size_bytes: 4096, verified: true });
    await row(r2Copy, 'demote', 'failed', 2, 'the canonical copy did not check out', 'games');
    text = await registry.metricsAsync();
    rec = series(text, 'media_tier_object_receipts_24h');
    assert.deepStrictEqual(rec, {
        '{action="promote",receipt="decided"}': 1, '{action="promote",receipt="applied"}': 1, '{action="promote",receipt="already"}': 0,
        '{action="promote",receipt="held"}': 2, '{action="promote",receipt="refused"}': 1, '{action="promote",receipt="failed"}': 2,
        '{action="demote",receipt="decided"}': 0, '{action="demote",receipt="applied"}': 0, '{action="demote",receipt="already"}': 0,
        '{action="demote",receipt="held"}': 0, '{action="demote",receipt="refused"}': 0, '{action="demote",receipt="failed"}': 1,
    }, text);
    assert.deepStrictEqual(series(text, 'media_tier_object_moves_waiting_retry'), { '{action="promote"}': 1, '{action="demote"}': 1 }, text);
    // The legacy count is unchanged: the two holds are still among its refusals.
    assert.ok(text.includes('media_tier_decisions_24h{target="object",action="promote",outcome="refused"} 3'), text);
    const both = await Promise.all([registry.metricsAsync(), registry.metricsAsync()]);   // two scrapes at once read the same
    assert.deepStrictEqual(both.map((t) => series(t, 'media_tier_object_receipts_24h')), [rec, rec]);
    const counts = await tiering.receipts24h({ list: false });
    assert.deepStrictEqual([counts.backoff.promote, counts.backoff.objects], [1, []], 'the counts alone: no object is listed');
    console.log('✅ receipts by action across tenants: held 2 apart from refused 1, failed 2, and 1 promotion + 1 demotion waiting to retry');

    // ── 3. A move made since the failure retries nothing: it leaves the waiting count ──
    await model.upsertLocation(waiting, { provider: 'r2', key: `objects/live/${waiting}`, state: 'present', size_bytes: 4096, verified: true });
    text = await registry.metricsAsync();
    assert.deepStrictEqual(series(text, 'media_tier_object_moves_waiting_retry'), { '{action="promote"}': 0, '{action="demote"}': 1 }, text);
    console.log('✅ a promotion made since its failure no longer waits');

    // ── 4. A read that fails is unknown, never 0: both gauges leave the scrape, the rest stays ──
    const all = db.all;
    db.all = async (sql, ...rest) => { if (/media_object_tier_decisions/.test(sql) && /held/.test(sql)) throw new Error('database gone'); return all.call(db, sql, ...rest); };
    try {
        text = await registry.metricsAsync();
    } finally { db.all = all; }
    assert.ok(!text.includes('media_tier_object_receipts_24h'), text);
    assert.ok(!text.includes('media_tier_object_moves_waiting_retry'), text);
    assert.ok(text.includes('media_tier_decisions_24h{'), 'the other gauges still answer');
    console.log('✅ a failed receipts read leaves both gauges out of the scrape, never a 0');

    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
