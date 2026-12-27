'use strict';
// Split/remux proposals for objects in demand but too big to promote (plan new 118): tiering.oversize.scan reads
// demand as the R2 promoter does (daily counts: viewers in 7 days, recency, viewed days) and, for a native object
// over promoteMaxSizeMb, PROPOSES an object.split into parts under the bound (or an object.remux when the length is
// unknown). Proposals wait for the owner: nothing runs, nothing is promoted, the gate stays off. A second scan
// proposes nothing twice, an owner's "no" stands, a moot proposal is withdrawn (and proposed again when demand comes
// back), a cut list withdraws nothing, a policy that is not loaded is an error (never the defaults), and the
// invariant scan does not propose the same split a second time, not even when both scans run at once. A withdrawal
// never takes back a proposal the owner approved meanwhile, and a remux gives way to the split once the length is known.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-oversize-scan-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_PUBLIC_OBJECT_TARGET_MB: '1', MEDIA_PUBLIC_OBJECT_WARN_MB: '1', MEDIA_PUBLIC_OBJECT_MAX_MB: '2', MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    const policy = require('../server/objects/tier-policy');
    await policy.init();
    await require('../server/placement/storage-policy').init();
    require('../server/jobs/types');
    const queue = require('../server/jobs/queue');
    const worker = require('../server/jobs/worker');
    const popularity = require('../server/objects/popularity');
    const oversize = require('../server/jobs/oversize-scan');
    const invariantScan = require('../server/jobs/invariant-scan');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-oversize-scan' });
    await db.upsertApp({ app_id: 'tools', api_key: 'tools-key-oversize-scan' });
    const projectId = 'prj_01J8Z3Q4X5Y6Z7A8B9C0D1E2F4';
    await db.ensureProjectTenant(projectId, 'sandbox', 0);
    const sandbox = `${projectId}-sandbox`;
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1, promoteMinDaysViewed: 2 }, { actor: { type: 'service', id: 'live' }, reason: 'test: small bounds' });
    assert.strictEqual(policy.settings().active, false, 'the gate stays off');

    const MB = 1024 * 1024;
    const today = popularity.dayOf(Date.now());
    const add = async ({ app = 'live', kind = 'vod', mime = 'video/mp4', size, duration = null, visibility = 'private' }) => model.createObject({
        app_id: app, namespace: app, kind, visibility, lifecycle_status: 'ready', mime_type: mime, size_bytes: size,
        canonical_provider: 'local', metadata: duration == null ? { filename: 'x.mp4' } : { filename: 'x.mp4', duration_seconds: duration } });
    const views = async (id, entries) => {
        for (const [offset, n] of entries) {
            const day = popularity.addDays(today, offset);
            await db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)', [id, day, n, `${day}T12:00:00.000Z`]);
        }
    };
    const steady = [[0, 400], [-1, 400]];
    const jobsOf = async (id) => db.all('SELECT * FROM media_jobs WHERE object_id = ? ORDER BY created_at, id', [id]);
    const allJobs = async () => Number((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE job_type IN ('object.split', 'object.remux')")).n);

    const split = await add({ size: 3 * MB, duration: 60 });                          await views(split, steady);
    const remux = await add({ size: 2 * MB });                                         await views(remux, steady);
    const file = await add({ kind: 'file', mime: 'application/octet-stream', size: 2 * MB }); await views(file, steady);
    const quiet = await add({ size: 3 * MB, duration: 60 });                          await views(quiet, [[0, 10], [-1, 10]]);
    const burst = await add({ size: 3 * MB, duration: 60 });                          await views(burst, [[0, 5000]]);
    const small = await add({ size: MB / 2, duration: 60 });                          await views(small, steady);
    const cached = await add({ size: 3 * MB, duration: 60 });                         await views(cached, steady);
    await model.upsertLocation(cached, { provider: 'r2', key: `r2/${cached}`, state: 'present', size_bytes: 3 * MB, verified: true });
    const otherTenant = await add({ app: 'tools', size: 3 * MB, duration: 60 });     await views(otherTenant, steady);
    const sandboxed = await add({ app: sandbox, size: 3 * MB, duration: 60 });       await views(sandboxed, steady);

    // ── 1. A dry run lists the work and writes nothing ──
    const dry = await oversize.scanTenant('live', { dryRun: true });
    assert.strictEqual(await allJobs(), 0, 'a dry run writes no job');
    assert.deepStrictEqual([dry.candidates, dry.proposed, dry.cannot_split, dry.withdrawn], [3, 2, 1, 0], JSON.stringify(dry));
    assert.deepStrictEqual(dry.proposals.map((p) => [p.object_id, p.type]).sort(), [[split, 'object.split'], [remux, 'object.remux']].sort());
    assert.deepStrictEqual(await oversize.scanTenant(sandbox, { dryRun: true }).then((r) => r.candidates), 0, 'a sandbox tenant is never tiered');
    console.log('✅ dry run: split and remux listed; quiet, one-day burst, under the bound, in R2, not media, sandbox and other tenants left out');

    // ── 2. The scan as a job: proposals wait for the owner, nothing runs ──
    const { job: scanJob } = await queue.enqueue({ appId: 'live', type: 'tiering.oversize.scan', params: {}, createdBy: 'operator:test' });
    const done = await worker.runNow(scanJob.id);
    assert.strictEqual(done.status, 'succeeded', JSON.stringify(done));
    const r1 = typeof done.result === 'string' ? JSON.parse(done.result) : done.result;
    assert.deepStrictEqual([r1.proposed, r1.already_proposed, r1.has_work, r1.cannot_split, r1.by_type], [2, 0, 0, 1, { 'object.split': 1, 'object.remux': 1 }], JSON.stringify(r1));
    const [sj] = await jobsOf(split);
    assert.deepStrictEqual([sj.job_type, sj.status, sj.created_by, sj.idempotency_key], ['object.split', 'proposed', `system:oversize.scan:${scanJob.id}`, `oversize:${split}:object.split`]);
    const sp = JSON.parse(sj.params);
    // 60 s of 3 MB under a 1 MB bound: 20-second parts of 1 MB at the average rate, 3 of them.
    assert.deepStrictEqual([sp.reason, sp.parts, sp.segment_seconds, sp.max_bytes, sp.demand.unique_viewers_7d, sp.demand.days_viewed_7d], ['promotion_size_bound', 3, 20, MB, 800, 2]);
    assert.ok(sp.segment_seconds * 3 * MB / 60 <= MB, 'a part fits under the bound');
    assert.strictEqual((await jobsOf(remux))[0].job_type, 'object.remux');
    for (const id of [file, quiet, burst, small, cached, otherTenant, sandboxed]) assert.deepStrictEqual(await jobsOf(id), [], `nothing for ${id}`);
    assert.strictEqual(await queue.claim(['object.split', 'object.remux']), null, 'a proposal is never picked up before approval');
    assert.strictEqual(policy.settings().active, false);
    console.log('✅ applied as a job: one split (3 parts under 1 MB) and one remux proposed, each waiting for the owner');

    // ── 3. Twice at once, and again: nothing proposed twice ──
    const both = await Promise.all([oversize.scanTenant('live'), oversize.scanTenant('live')]);
    for (const r of both) assert.strictEqual(r.proposed, 0, JSON.stringify(r));
    assert.strictEqual(await allJobs(), 2);
    console.log('✅ two scans at once propose nothing new');

    // ── 4. The owner's "no" stands; demand gone withdraws; demand back proposes again ──
    await queue.cancel(sj.id, { by: 'app:live', reason: 'not now' });
    await db.run('DELETE FROM media_object_views_daily WHERE object_id = ?', [remux]);
    const r2 = await oversize.scanTenant('live');
    assert.deepStrictEqual([r2.proposed, r2.has_work, r2.withdrawn], [0, 1, 1], JSON.stringify(r2));
    assert.deepStrictEqual((await jobsOf(split)).map((j) => j.status), ['cancelled'], 'the owner said no: no new split');
    const [rj] = await jobsOf(remux);
    assert.deepStrictEqual([rj.status, rj.decided_by], ['cancelled', 'system:oversize.scan']);
    await views(remux, steady);
    const r3 = await oversize.scanTenant('live');
    assert.strictEqual(r3.proposed, 1, JSON.stringify(r3));
    const again = (await jobsOf(remux)).map((j) => [j.status, j.idempotency_key]);
    assert.deepStrictEqual(again, [['cancelled', `oversize:${remux}:object.remux`], ['proposed', `oversize:${remux}:object.remux:1`]]);
    console.log('✅ an owner-cancelled split is not proposed again; a moot remux is withdrawn, and proposed again when demand returns');

    // ── 5. A cut list withdraws nothing ──
    await db.run('DELETE FROM media_object_views_daily WHERE object_id = ?', [remux]);
    const extra = await add({ size: 3 * MB, duration: 30 }); await views(extra, [[0, 900], [-1, 900]]);
    const cut = await oversize.scanTenant('live', { limit: 1 });
    assert.deepStrictEqual([cut.truncated, cut.withdrawn], [true, 0], JSON.stringify(cut));
    assert.strictEqual((await jobsOf(remux)).filter((j) => j.status === 'proposed').length, 1, 'still open: the list was cut');
    console.log('✅ a list cut at the limit withdraws nothing');

    // ── 6. The invariant scan: not the same split twice, otherwise as before ──
    await model.updateObject(extra, { visibility: 'public' });
    const plain = await add({ size: 3 * MB, duration: 60, visibility: 'public' });    // public, over 2 MB, no demand
    const inv = await invariantScan.scanTenant('live');
    assert.deepStrictEqual([inv.violations, inv.proposed, inv.has_work], [2, 1, 1], JSON.stringify(inv));
    assert.deepStrictEqual((await jobsOf(extra)).map((j) => j.created_by.split(':').slice(0, 2).join(':')), ['system:oversize.scan']);
    assert.deepStrictEqual((await jobsOf(plain)).map((j) => [j.job_type, j.created_by]), [['object.split', 'system:invariant.scan']]);
    console.log('✅ the invariant scan proposes no second split for an object the oversize scan already proposed; others as before');

    // ── 7. Changed while it waited: an owner who approves while a scan withdraws keeps the work (both scans) ──
    const approvedDuringWithdrawal = async (scan, jobId) => {
        const all = db.all;
        db.all = async (sql, args) => {            // the owner approves right after the scan read its open proposals
            const rows = await all(sql, args);
            if (/status = 'proposed' AND created_by I?LIKE/.test(sql) && rows.some((r) => r.id === jobId)) await queue.approve(jobId, { by: 'app:live' });
            return rows;
        };
        try { await scan(); } finally { db.all = all; }
        return await queue.get(jobId);
    };
    const fading = await add({ size: 3 * MB, duration: 60 }); await views(fading, steady);
    await oversize.scanTenant('live');
    const [fp] = await jobsOf(fading);
    await db.run('DELETE FROM media_object_views_daily WHERE object_id = ?', [fading]);
    const kept = await approvedDuringWithdrawal(() => oversize.scanTenant('live'), fp.id);
    assert.deepStrictEqual([kept.status, kept.decided_by], ['queued', 'app:live'], 'the oversize scan does not take back an approved split');
    const [ip] = await jobsOf(plain);
    await model.updateObject(plain, { visibility: 'private' });
    const keptInv = await approvedDuringWithdrawal(() => invariantScan.scanTenant('live'), ip.id);
    assert.deepStrictEqual([keptInv.status, keptInv.decided_by], ['queued', 'app:live'], 'the invariant scan does not take back an approved split');
    console.log('✅ a proposal the owner approves while a scan withdraws it stays approved (oversize and invariant scans)');

    // ── 8. Both scans at once on an object that is public, too big and in demand: one split, not two ──
    const both2 = await add({ size: 3 * MB, duration: 60, visibility: 'public' }); await views(both2, steady);
    // Each scan has checked for work on record and found none before either writes: they meet here, then enqueue.
    const enqueue = queue.enqueue;
    let arrived = 0, release;
    const met = new Promise((resolve) => { release = resolve; });
    queue.enqueue = async (args) => {
        if (args.objectId === both2) { if (++arrived === 2) release(); await met; }
        return await enqueue(args);
    };
    const [ri, ro] = await Promise.all([invariantScan.scanTenant('live'), oversize.scanTenant('live')]).finally(() => { queue.enqueue = enqueue; });
    assert.strictEqual(arrived, 2, 'both scans reached the write');
    const splits = (await jobsOf(both2)).filter((j) => j.job_type === 'object.split' && j.status !== 'cancelled');
    assert.strictEqual(splits.length, 1, `one split proposal: ${JSON.stringify(splits.map((j) => j.created_by))}`);
    assert.strictEqual(ri.has_work + ro.has_work >= 1, true, JSON.stringify([ri, ro]));
    console.log('✅ the invariant and oversize scans at once propose one split for an object both would split');

    // ── 9. A remux proposed while the length was unknown is withdrawn when the split replaces it ──
    const unknown = await add({ size: 3 * MB }); await views(unknown, steady);
    await oversize.scanTenant('live');
    assert.deepStrictEqual((await jobsOf(unknown)).map((j) => [j.job_type, j.status]), [['object.remux', 'proposed']]);
    await model.updateObject(unknown, { metadata: { filename: 'x.mp4', duration_seconds: 60 } });
    const r9 = await oversize.scanTenant('live');
    assert.deepStrictEqual((await jobsOf(unknown)).map((j) => [j.job_type, j.status, j.decided_by]),
        [['object.remux', 'cancelled', 'system:oversize.scan'], ['object.split', 'proposed', null]], JSON.stringify(r9));
    console.log('✅ a remux proposal is withdrawn once the length is known and the split is proposed');

    // ── 10. A policy that is not loaded is an error, never the defaults ──
    policy._reset();
    await assert.rejects(oversize.scanTenant('live'), /not loaded/);
    assert.ok(oversize.planFor({ kind: 'file', mime_type: 'application/pdf', size_bytes: 3 * MB }, MB).type === null);
    console.log('✅ no loaded policy: the scan fails instead of proposing on default bounds');

    // ── 11. A length is believed as the invariant scan believes it: over a year is unknown, so a remux measures it ──
    const declared = (d) => oversize.planFor({ kind: 'vod', mime_type: 'video/mp4', size_bytes: 3 * MB, metadata: JSON.stringify({ duration_seconds: d }) }, MB, {}, MB);
    for (const d of ['1e300', 1e300, invariantScan.MAX_DECLARED_SECONDS + 1]) {
        assert.strictEqual(declared(d).type, 'object.remux', `declared ${d}: ${JSON.stringify(declared(d))}`);
        assert.strictEqual(oversize.declaredDuration(d), invariantScan.declaredDuration(d));
    }
    const year = declared(invariantScan.MAX_DECLARED_SECONDS);
    assert.strictEqual(year.type, 'object.split');
    assert.ok(Number.isSafeInteger(year.params.segment_seconds) && year.params.parts === 3, JSON.stringify(year));
    console.log('✅ a declared length over a year gets a remux, never a split with segments no job can write');

    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('All oversize scan tests passed.');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
