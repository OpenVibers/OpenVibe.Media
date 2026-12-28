'use strict';
// The 7-day origin reads on the operator views (plan new 118): before promoteMinOriginMisses7d or
// promoteMinOriginUsd7d is turned on, /me/ops (and its JSON) lists every object's measured reads without the R2 copy,
// the bytes asked of the origin and their list-price cost, and each promotion candidate of
// /admin/storage/tiers/objects/policy carries the same figures. Both origin keys stay 0 (off) here, the gate stays
// off and nothing is moved: this only reads what server/objects/origin-reads.js counted.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-origin-view-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
    });
    // Run alone (node test/object-tiering-origin-view.test.js, no preload): a fresh migrated PGlite of its own, never data/pglite.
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
    const ops = require('../server/me/ops');
    const pages = require('../server/me/pages');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-origin-view' });
    await db.upsertApp({ app_id: 'tools', api_key: 'tools-key-origin-view' });
    const actor = { type: 'service', id: 'live' };
    const person = { subject: 'usr_ops', display_name: 'Ops' };
    const GB = 1e9, MB = 1e6;
    const now = Date.now();
    const today = popularity.dayOf(now);

    const addObject = async (appId = 'live') => model.createObject({ app_id: appId, namespace: appId, kind: 'file', visibility: 'public', lifecycle_status: 'ready',
        mime_type: 'application/octet-stream', size_bytes: 4096, content_hash: 'a'.repeat(64), canonical_provider: 'b2', metadata: { filename: 'x.bin' } });
    const page = async (appId = null) => {
        const report = await ops.report({ appId });
        const names = await require('../server/me/ops-names').namesFor(report, { subject: person.subject });
        return pages.renderOps({ person, report, names, canRecompute: false });
    };
    const native = async (appId = null) => (await ops.report({ appId })).tiering.native_objects.origin_7d;

    // ── 1. Nothing counted yet (rows born before the counting): said as such, not as a table of zeros ──
    assert.deepStrictEqual(await native(), { days: 7, totals: { objects: 0, misses: 0, bytes: 0, usd: 0 }, objects: [] });
    let html = await page();
    assert.ok(html.includes('<dt>Reads without R2, 7 days</dt><dd>none counted yet</dd>'), 'the empty line');
    assert.ok(!html.includes('Objects read most without the R2 copy'), 'no empty table');
    console.log('✅ /me/ops with no origin reads yet: "none counted yet", no table');

    // ── 2. Counted reads: totals of every object, the most misses first, priced at list (B2 $0.01/GB, local $0) ──
    const busy = await addObject();          // 40 B2 reads of 1 GB: $0.40
    const local = await addObject();         // 60 local reads: misses, $0
    const tiny = await addObject();          // 1 B2 read of 100 bytes: a cost under a millionth of a dollar
    const other = await addObject('tools');  // another tenant
    for (let i = 0; i < 40; i++) origin.record({ objectId: busy, provider: 'b2', bytes: GB, now: now - (i % 3) * 864e5 });
    for (let i = 0; i < 60; i++) origin.record({ objectId: local, provider: 'local', bytes: MB, now });
    origin.record({ objectId: tiny, provider: 'b2', bytes: 100, now });
    origin.record({ objectId: other, provider: 'b2', bytes: 5 * GB, now });
    origin.record({ objectId: busy, provider: 'r2', bytes: GB, now });               // the hot copy served it: no miss
    origin.record({ objectId: busy, provider: 'b2', bytes: GB, now: now - 9 * 864e5 }); // outside the 7 days
    await origin.flush();

    let o = await native();
    assert.deepStrictEqual(o.totals, { objects: 4, misses: 102, bytes: 45 * GB + 60 * MB + 100, usd: 0.450000001 });
    assert.deepStrictEqual(o.objects.map((x) => [x.object_id, x.app_id, x.misses, x.bytes, x.usd]), [
        [local, 'live', 60, 60 * MB, 0], [busy, 'live', 40, 40 * GB, 0.4], [other, 'tools', 1, 5 * GB, 0.05], [tiny, 'live', 1, 100, 1e-9],
    ], 'most misses first, then the cost');
    assert.deepStrictEqual(o.objects[0].size_bytes, 4096);
    const scoped = await native('live');
    assert.deepStrictEqual([scoped.totals.objects, scoped.totals.misses, scoped.objects.some((x) => x.app_id === 'tools')], [3, 101, false], 'one tenant only');
    const capped = await origin.summary({ limit: 1, now });
    assert.deepStrictEqual([capped.objects.length, capped.totals.objects], [1, 4], 'a short list keeps the full totals');
    console.log('✅ 7-day summary: 4 objects, 102 misses, $0.45; most misses first; one tenant; a short list keeps the totals');

    html = await page();
    assert.ok(html.includes('<dt>Reads without R2, 7 days</dt><dd>4 objects, 102 reads, 42.0 GB from the origin, $0.45</dd>'), 'the summary line');
    assert.ok(html.includes('Pick the two origin thresholds from these figures'), 'what the figures are for');
    const view = html.slice(html.indexOf('Objects read most without the R2 copy'));
    const rawRow = (id) => view.split('<tr>').find((r) => r.includes(`data-copy-id="${id}"`)) || '';
    const row = (id) => rawRow(id).replace(/<details>[\s\S]*?<\/details>/g, '').replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
    assert.ok(rawRow(busy).includes(`data-copy-id="${busy}"`) && !row(busy).includes(busy), 'recovery id is in details only');
    assert.ok(row(busy).includes('|x.bin|OpenVibe.Live|File|4.0 KB|40|37.3 GB|$0.40|'), row(busy));
    assert.ok(row(local).includes('|60|57.2 MB|$0|'), row(local));
    assert.ok(row(tiny).includes('|1|100 B|under $0.000001|'), 'a tiny cost is never shown as $0');
    assert.ok(view.indexOf(local) < view.indexOf(busy), 'the table keeps the order');
    console.log('✅ /me/ops: the line and one row per object with its reads, bytes from the origin and cost');

    // ── 3. The object's tiering details: each candidate carries its figures while the origin rule is off ──
    await policy.set({ promoteMinUniqueViewers7d: 1, promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1 }, { actor, reason: 'test: small objects, few viewers' });
    for (const id of [busy, local]) {
        await db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)', [id, today, 5, `${today}T12:00:00.000Z`]);
    }
    assert.deepStrictEqual([policy.settings().promoteMinOriginMisses7d, policy.settings().promoteMinOriginUsd7d], [0, 0], 'the origin rule stays off');
    const listed = (await tiering.candidates({ appId: 'live', now })).map((c) => [c.object_id, c.origin_7d]).sort();
    assert.deepStrictEqual(listed, [[busy, { misses: 40, bytes: 40 * GB, usd: 0.4 }], [local, { misses: 60, bytes: 60 * MB, usd: 0 }]].sort());
    console.log('✅ candidates with the origin rule off: each one has its 7-day misses, bytes and cost');

    // ── 4. A failed read of the counts is "could not be read", never "none" or 0 misses ──
    const realAll = db.all;
    db.all = async (sql, params) => {
        if (/media_object_origin_hourly/.test(sql)) throw new Error('connection reset');
        return realAll.call(db, sql, params);
    };
    try {
        o = await native();
        assert.deepStrictEqual([o.error, o.totals, o.objects], ['unreadable', null, []]);
        html = await page();
        assert.ok(html.includes('<dt>Reads without R2, 7 days</dt><dd><strong>could not be read</strong></dd>'), 'said unreadable');
        assert.ok(!html.includes('none counted yet'));
        const failed = await tiering.candidates({ appId: 'live', now });
        assert.strictEqual(failed.length, 2, 'the candidates still list');
        assert.ok(failed.every((c) => c.origin_7d === null && c.origin_7d_error === 'unreadable'), JSON.stringify(failed.map((c) => c.origin_7d)));
    } finally {
        db.all = realAll;
    }
    console.log('✅ unreadable counts: /me/ops says "could not be read"; a candidate has origin_7d null with origin_7d_error');

    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
