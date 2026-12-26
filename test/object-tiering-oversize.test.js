'use strict';
// Objects too big to promote (plan new 118): a native object with the demand to promote but over promoteMaxSizeMb is
// never an R2 candidate, so the eligible count alone hides it. The tiering report (and /me/ops through it) counts
// these apart, each with the split or remux it needs to fit under the bound and the job already on record. The
// report reads the database only: the gate stays off, nothing is proposed, queued or copied.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-oversize-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/storage-policy').init();
    require('../server/jobs/types');
    const queue = require('../server/jobs/queue');
    const popularity = require('../server/objects/popularity');
    const policy = require('../server/objects/tier-policy');
    const tiering = require('../server/objects/tiering');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-oversize' });
    await db.upsertApp({ app_id: 'tools', api_key: 'tools-key-oversize' });
    const projectId = 'prj_01J8Z3Q4X5Y6Z7A8B9C0D1E2F3';
    await db.ensureProjectTenant(projectId, 'sandbox', 0);
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1 }, { actor: { type: 'service', id: 'live' }, reason: 'test: small bounds' });
    assert.strictEqual(policy.settings().active, false, 'the gate stays off');

    const MB = 1024 * 1024;
    const today = popularity.dayOf(Date.now());
    const addObject = async ({ app = 'live', kind = 'vod', mime = 'video/mp4', size, duration = null }) => model.createObject({
        app_id: app, namespace: app, kind, visibility: 'public', lifecycle_status: 'ready', mime_type: mime, size_bytes: size,
        canonical_provider: 'local', metadata: duration ? { filename: 'x.mp4', duration_seconds: duration } : { filename: 'x.bin' },
    });
    const views = async (id, n) => db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)',
        [id, today, n, `${today}T12:00:00.000Z`]);

    // In demand (900 viewers today, threshold 500) and over the 1 MB bound: blocked, each with its work.
    const longVod = await addObject({ size: 3 * MB, duration: 600 });               // length known: split
    const noLength = await addObject({ size: 2 * MB });                              // length unknown: remux first
    const archive = await addObject({ app: 'tools', kind: 'file', mime: 'application/zip', size: 5 * MB });   // not media: no work
    for (const id of [longVod, noLength, archive]) await views(id, 900);
    // Not blocked: in bounds (eligible instead), too few viewers, a sandbox tenant, already in R2.
    const fits = await addObject({ size: MB / 2, duration: 60 }); await views(fits, 900);
    const quiet = await addObject({ size: 3 * MB, duration: 600 }); await views(quiet, 10);
    const sandboxed = await addObject({ app: `${projectId}-sandbox`, size: 3 * MB, duration: 600 }); await views(sandboxed, 900);
    const cached = await addObject({ size: 3 * MB, duration: 600 }); await views(cached, 900);
    await model.upsertLocation(cached, { provider: 'r2', bucket: 'r2-bucket', key: `objects/live/${cached}`, storage_class: 'cache', state: 'present', size_bytes: 3 * MB });
    // An owner already has a proposed split for the long VOD.
    const proposed = await queue.enqueue({ appId: 'live', type: 'object.split', objectId: longVod, params: { parts: 3 }, status: 'proposed', createdBy: 'test' });

    // ── 1. The report: blocked objects counted apart from the eligible ones ──
    const jobsBefore = (await db.get('SELECT COUNT(*) AS n FROM media_jobs')).n;
    let r = await tiering.report();
    const big = r.oversize_blocked;
    assert.strictEqual(r.eligible_to_promote, 1, 'only the object within bounds is eligible');
    assert.deepStrictEqual([big.count, big.bytes, big.max_bytes], [3, 10 * MB, MB], JSON.stringify(big));
    assert.deepStrictEqual(big.by_work, { 'object.split': 1, 'object.remux': 1, none: 1 });
    // The same rows the sweep's count reads on the daily counts (one demand rule, not two), and capped like it.
    const swept = await tiering.oversizeBlockedCount(policy.settings());
    assert.deepStrictEqual([big.count, big.bytes, big.max_bytes, big.capped], [swept.count, swept.bytes, swept.max_bytes, swept.capped], JSON.stringify(swept));
    assert.strictEqual(big.capped, false);
    const byId = new Map(big.objects.map((o) => [o.object_id, o]));
    assert.deepStrictEqual([...byId.keys()].sort(), [longVod, noLength, archive].sort(), 'no quiet, sandbox or cached object');
    const split = byId.get(longVod);
    assert.deepStrictEqual([split.work.type, split.work.parts, split.work.segment_seconds, split.work.target_bytes], ['object.split', 3, 200, MB],
        'parts sized under the promotion bound');
    assert.deepStrictEqual(split.job, { id: proposed.job.id, type: 'object.split', status: 'proposed' });
    assert.deepStrictEqual([split.unique_viewers_7d, split.days_viewed_7d, split.last_viewed_day], [900, 1, today]);
    assert.deepStrictEqual([byId.get(noLength).work.type, byId.get(noLength).job], ['object.remux', null]);
    assert.deepStrictEqual([byId.get(archive).work.type, byId.get(archive).app_id], [null, 'tools']);
    assert.strictEqual((await db.get('SELECT COUNT(*) AS n FROM media_jobs')).n, jobsBefore, 'the report proposes nothing');
    assert.ok(!await db.get("SELECT 1 AS x FROM media_object_tier_decisions"), 'and decides nothing');
    console.log('✅ report: 3 in-demand objects over promoteMaxSizeMb counted apart (split, remux first, none), not in the eligible count');

    // ── 2. Scope and the list limit: the counts stay whole ──
    r = await tiering.report({ appId: 'tools' });
    assert.deepStrictEqual([r.oversize_blocked.count, r.oversize_blocked.objects.map((o) => o.object_id)], [1, [archive]]);
    r = await tiering.report({ limit: 1 });
    assert.deepStrictEqual([r.oversize_blocked.count, r.oversize_blocked.objects.length], [3, 1], 'a short list never shrinks the count');
    console.log('✅ scope: one tenant counts its own; a list limit keeps the full count');

    // ── 3. /me/ops shows the count and the work, and none when there is nothing ──
    const pages = require('../server/me/pages');
    const person = { subject: 'usr_01J8Z3Q4X5Y6Z7A8B9C0D1E2F3' };
    let html = pages.renderOps({ person, report: await require('../server/me/ops').report({}), canRecompute: false });
    assert.ok(/<dt>Too big to promote<\/dt><dd><strong>3 objects<\/strong>, 10\.0 MB: in demand but over 1 MB · split: 1 · remux first: 1 · cannot split: 1<\/dd>/.test(html), html);
    assert.ok(html.includes('Objects too big to promote') && html.includes(longVod) && html.includes('split into 3 parts of about 1.0 MB') && html.includes('split proposed'));
    assert.ok(html.includes('remux first (length unknown), then split') && html.includes('cannot split: not video or audio') && html.includes('none yet'));
    await db.run('DELETE FROM media_object_views_daily WHERE object_id IN (?, ?, ?)', [longVod, noLength, archive]);
    html = pages.renderOps({ person, report: await require('../server/me/ops').report({}), canRecompute: false });
    assert.ok(html.includes('<dt>Too big to promote</dt><dd>none: in demand but over 1 MB</dd>') && !html.includes('Objects too big to promote'));
    console.log('✅ /me/ops: its own line and a table with the work each needs; "none" when no in-demand object is over the bound');

    // ── 4. A split counts only when the parts the job would write fit under the bound ──
    // object.split writes ceil(duration / segment_seconds) parts, at most 1000: a 2000 MB, 2-hour VOD under a 1 MB
    // bound gets 8-second segments, 900 parts of about 2.2 MB; a 10 MB, 5-second one gets 1-second segments, 5 parts
    // of 2 MB. Neither split brings the object under the bound.
    const capped = await addObject({ size: 2000 * MB, duration: 7200 }); await views(capped, 900);
    const short = await addObject({ size: 10 * MB, duration: 5 }); await views(short, 900);
    r = await tiering.report();
    const over = new Map(r.oversize_blocked.objects.map((o) => [o.object_id, o.work]));
    assert.deepStrictEqual(r.oversize_blocked.by_work, { 'object.split': 0, 'object.remux': 0, none: 2 }, JSON.stringify(r.oversize_blocked));
    assert.deepStrictEqual([over.get(capped).type, over.get(capped).reason, over.get(capped).parts, over.get(capped).segment_seconds, over.get(capped).part_bytes],
        [null, 'parts_over_bound', 900, 8, Math.ceil(2000 * MB / 900)], JSON.stringify(over.get(capped)));
    assert.deepStrictEqual([over.get(short).type, over.get(short).reason, over.get(short).parts, over.get(short).part_bytes], [null, 'parts_over_bound', 5, 2 * MB]);
    html = pages.renderOps({ person, report: await require('../server/me/ops').report({}), canRecompute: false });
    assert.ok(html.includes('split: 0 · remux first: 0 · cannot split: 2') && html.includes('cannot split under the bound: 900 parts of about 2.2 MB')
        && html.includes('cannot split under the bound: 5 parts of about 2.0 MB') && !html.includes('parts of about 1.0 MB'), html);
    console.log('✅ split: an object whose parts would stay over the bound (the 1000-part cap, whole-second segments) is counted as one that cannot be split');

    // ── 5. A declared length that is not a finite number is an unknown length: remux first, never "split into 0 parts" ──
    // Object metadata is the uploader's: "Infinity" or "1e400" reads as Infinity, which plans no part a split can
    // write. The remux measures the real length, so that is the work, in the report and in the invariant scan's plan.
    const endless = [];
    for (const d of ['Infinity', '1e400']) {
        const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'vod', visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/mp4',
            size_bytes: 5 * MB, canonical_provider: 'local', metadata: { filename: 'x.mp4', duration_seconds: d } });
        await views(id, 900);
        endless.push(id);
    }
    r = await tiering.report();
    assert.deepStrictEqual(r.oversize_blocked.by_work, { 'object.split': 0, 'object.remux': 2, none: 2 }, JSON.stringify(r.oversize_blocked));
    for (const id of endless) assert.strictEqual(r.oversize_blocked.objects.find((o) => o.object_id === id).work.type, 'object.remux');
    const { planFor } = require('../server/jobs/invariant-scan');
    assert.strictEqual(planFor(await model.getObject(endless[0])).type, 'object.remux', 'the invariant scan proposes the remux too');
    html = pages.renderOps({ person, report: await require('../server/me/ops').report({}), canRecompute: false });
    assert.ok(html.includes('split: 0 · remux first: 2 · cannot split: 2') && !html.includes('split into 0 parts'), html);
    console.log('✅ length: a declared length that is not finite ("Infinity", "1e400") needs a remux first, not a split of no parts');

    // ── 6. A part is sized by the longest segment the job cuts, and a shorter segment is tried before "cannot split" ──
    // object.split cuts whole segments from the start and only the last is shorter. 3 MB under a 1 MB bound: 4 s plans
    // 2-second segments (1.5 MB each) but four 1-second parts of 0.75 MB fit; 10 s plans 4-second segments, which cut
    // 4/4/2 s (1.2/1.2/0.6 MB, not three of 1 MB), so 3-second segments are taken: 3/3/3/1 s, at most 0.9 MB.
    const four = await addObject({ size: 3 * MB, duration: 4 }); await views(four, 900);
    const ten = await addObject({ size: 3 * MB, duration: 10 }); await views(ten, 900);
    r = await tiering.report();
    const cuts = new Map(r.oversize_blocked.objects.map((o) => [o.object_id, o.work]));
    const shape = (w) => [w.type, w.parts, w.segment_seconds, w.part_bytes];
    assert.deepStrictEqual(shape(cuts.get(four)), ['object.split', 4, 1, Math.ceil(3 * MB / 4)], JSON.stringify(cuts.get(four)));
    assert.deepStrictEqual(shape(cuts.get(ten)), ['object.split', 4, 3, Math.ceil(3 * MB * 3 / 10)], JSON.stringify(cuts.get(ten)));
    for (const w of [cuts.get(four), cuts.get(ten)]) {
        // What the worker writes with that segment (../jobs/derive.js runSplit): every part under the bound.
        const lens = [];
        const d = w === cuts.get(four) ? 4 : 10;
        for (let i = 0; i < Math.min(1000, Math.ceil(d / w.segment_seconds)); i++) lens.push(Math.min(w.segment_seconds, d - i * w.segment_seconds));
        assert.ok(lens.every((len) => 3 * MB * len / d <= MB) && lens.reduce((a, b) => a + b, 0) === d, JSON.stringify(lens));
    }
    assert.deepStrictEqual(r.oversize_blocked.by_work, { 'object.split': 2, 'object.remux': 2, none: 2 }, JSON.stringify(r.oversize_blocked.by_work));
    console.log('✅ split: parts sized by the longest segment, and a shorter whole-second segment that fits is taken before "cannot split"');

    // ── 7. A declared length of the wrong type is unknown: no 500, remux first ──
    // Upload metadata is any JSON: Number() of {"valueOf":1,"toString":1} throws, and Number([600]) is 600. One such
    // row must not take down the report (or /me/ops), and neither is a length to plan a split from.
    const odd = [];
    for (const d of [{ valueOf: 1, toString: 1 }, [600], true, { n: 600 }]) {
        const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'vod', visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/mp4',
            size_bytes: 3 * MB, canonical_provider: 'local', metadata: { filename: 'x.mp4', duration_seconds: d } });
        await views(id, 900);
        odd.push(id);
    }
    r = await tiering.report();
    assert.deepStrictEqual(r.oversize_blocked.by_work, { 'object.split': 2, 'object.remux': 6, none: 2 }, JSON.stringify(r.oversize_blocked.by_work));
    for (const id of odd) {
        assert.strictEqual(r.oversize_blocked.objects.find((o) => o.object_id === id).work.type, 'object.remux');
        assert.strictEqual(planFor(await model.getObject(id)).type, 'object.remux', 'the invariant scan plans a remux too');
    }
    const { declaredDuration } = require('../server/jobs/invariant-scan');
    assert.deepStrictEqual([600, '600', ' 12.5 ', '', 'x', 0, -5, null, undefined].map(declaredDuration), [600, 600, 12.5, 0, 0, 0, 0, 0, 0]);
    html = pages.renderOps({ person, report: await require('../server/me/ops').report({}), canRecompute: false });
    assert.ok(html.includes('split: 2 · remux first: 6 · cannot split: 2'), html);
    console.log('✅ length: a declared length that is not a number or numeric string is unknown, and the report still answers');

    // ── 8. A declared length too large to size parts by is unknown: bounded work, remux first ──
    // "1e300" or 1e308 is finite, but 3 MB times a 3e307-second segment is Infinity, and 1e300 - 1 is 1e300: the
    // shorter-segment search never ended and opening the report (or /me/ops) blocked the event loop for every tenant.
    const { MAX_DECLARED_SECONDS } = require('../server/jobs/invariant-scan');
    assert.deepStrictEqual(['1e300', 1e308, 1e20, MAX_DECLARED_SECONDS + 1, MAX_DECLARED_SECONDS].map(declaredDuration), [0, 0, 0, 0, MAX_DECLARED_SECONDS]);
    const huge = [];
    for (const d of ['1e300', 1e308, 1e20]) {
        const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'vod', visibility: 'public', lifecycle_status: 'ready', mime_type: 'video/mp4',
            size_bytes: 3 * MB, canonical_provider: 'local', metadata: { filename: 'x.mp4', duration_seconds: d } });
        await views(id, 900);
        huge.push(id);
    }
    r = await tiering.report();
    assert.deepStrictEqual(r.oversize_blocked.by_work, { 'object.split': 2, 'object.remux': 9, none: 2 }, JSON.stringify(r.oversize_blocked.by_work));
    for (const id of huge) {
        assert.strictEqual(r.oversize_blocked.objects.find((o) => o.object_id === id).work.type, 'object.remux');
        assert.strictEqual(planFor(await model.getObject(id)).type, 'object.remux', 'the invariant scan plans a remux too');
    }
    // And the estimate itself never trusts a plan it cannot size: one that slips past the guard is a remux, not a hang.
    const deps = { isMediaObject: () => true, maxParts: 1000, maxSeconds: MAX_DECLARED_SECONDS };
    const vod = { kind: 'vod', mime_type: 'video/mp4' };
    const tt = { maxBytes: MB, targetBytes: MB };
    for (const [duration, seg] of [[1e308, 3.4e307], [1e20, 3.4e19], [MAX_DECLARED_SECONDS * 2, MAX_DECLARED_SECONDS]]) {
        const w = tiering.oversizeWork(vod, 3 * MB, tt, { ...deps, planFor: () => ({ type: 'object.split', params: { source_duration_seconds: duration, segment_seconds: seg } }) });
        assert.strictEqual(w.type, 'object.remux', JSON.stringify(w));
    }
    // The longest year still sizes: 3 MB over 366 days under 1 MB plans 3 parts of a third each.
    const year = tiering.oversizeWork(vod, 3 * MB, tt, { ...deps, planFor: () => ({ type: 'object.split', params: { source_duration_seconds: MAX_DECLARED_SECONDS, segment_seconds: MAX_DECLARED_SECONDS / 3 } }) });
    assert.deepStrictEqual([year.type, year.parts, year.part_bytes], ['object.split', 3, MB], JSON.stringify(year));
    console.log('✅ length: a declared length over a year ("1e300", 1e308) is unknown, so the report answers at once and plans a remux');

    // ── 9. A sound's render is no media object for a split or a remux (main's rule, ../server/jobs/derive.js isSoundRender) ──
    // Audio, in demand and over the bound, with a known length: without the rule it would count as a split. It is
    // counted as work that cannot be done and named as a render, not as "not video or audio". An ordinary audio asset
    // whose metadata names a sound_id and a render_key is no render (only the render job writes render_of_sound).
    const addAudio = async (metadata) => model.createObject({ app_id: 'live', namespace: 'live', kind: 'asset', visibility: 'public', lifecycle_status: 'ready',
        mime_type: 'audio/mpeg', size_bytes: 3 * MB, canonical_provider: 'local', metadata });
    const render = await addAudio({ filename: 'r.mp3', duration_seconds: 600 }); await views(render, 900);
    await db.run('UPDATE media_objects SET render_of_sound = ? WHERE id = ?', ['snd_oversize', render]);
    const lookalike = await addAudio({ filename: 'a.mp3', duration_seconds: 600, sound_id: 'snd_oversize', render_key: 'k' }); await views(lookalike, 900);
    r = await tiering.report();
    const rendered = r.oversize_blocked.objects.find((o) => o.object_id === render).work;
    assert.deepStrictEqual([rendered.type, rendered.reason], [null, 'sound_render'], JSON.stringify(rendered));
    assert.strictEqual(r.oversize_blocked.objects.find((o) => o.object_id === lookalike).work.type, 'object.split', 'metadata alone makes no render');
    assert.deepStrictEqual(r.oversize_blocked.by_work, { 'object.split': 3, 'object.remux': 9, none: 3 }, JSON.stringify(r.oversize_blocked.by_work));
    html = pages.renderOps({ person, report: await require('../server/me/ops').report({}), canRecompute: false });
    assert.ok(html.includes('split: 3 · remux first: 9 · cannot split: 3') && html.includes('cannot split: a sound&#39;s render (its formats come from the sounds API)'), html);
    console.log("✅ sound render: counted as one that cannot be split, and named as a sound's render");

    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
