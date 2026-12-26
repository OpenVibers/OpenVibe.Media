'use strict';
// Plan card 75 (OPS-02): batch work asks the host's headroom decision (`ovhost headroom --json`) first. Off by default
// (nothing is run). On: while it says defer, the heavy lane claims nothing and the tiering sweep promotes nothing, but
// the light lane (thumbnails) keeps running; a failed or unreadable answer defers too; one run is cached. Each answer
// and each held-back job is on /metrics, once per defer run, and how long the defer has lasted.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-headroom-'));
const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
Object.assign(process.env, {
    VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
    THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
    MEDIA_JOBS_POLL_MS: '50', MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_THUMBNAIL_BACKFILL_MIN: '0', MEDIA_PREVIEW_BACKFILL_MIN: '0',
    MEDIA_R2_ENDPOINT: 'http://127.0.0.1:9', MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
});
delete process.env.MEDIA_HEADROOM_CMD;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const host = (batch, reasons = [], code = batch === 'run' ? 0 : 1) => ({ code, stdout: JSON.stringify({ ok: true,
    decision: { batch: { action: batch, reasons }, interactive: { action: 'serve' }, storage: { action: 'keep', reason: 'disk free 40.0%' } } }) });

(async () => {
    const config = require('../server/config');
    const headroom = require('../server/jobs/headroom');
    const registry = require('openvibe-shared/metrics').createRegistry();
    require('../server/observability').domainMetrics(registry, { db: require('../server/db/database'), recorder: { activeCount: () => 0 }, events: { status: async () => ({ enabled: false }) } });
    // One series' value in /metrics text, or undefined when the series is not there.
    const metric = async (series) => {
        const line = (await registry.metricsAsync()).split('\n').find((l) => l.startsWith(`${series} `));
        return line === undefined ? undefined : Number(line.slice(series.length + 1));
    };
    const answers = (batch, storage, answered) => metric(`media_headroom_answers_total{batch="${batch}",storage="${storage}",answered="${answered}"}`);
    const heldN = (work) => metric(`media_headroom_held_total{work="${work}"}`);

    // ── 1. The answer: run, defer with its reasons, and every unreadable answer defers ──
    assert.deepStrictEqual(headroom.parse(host('run')), { gate: 'on', batch: 'run', storage: 'keep', reasons: [], answered: true });
    const d = headroom.parse(host('defer', ['CPU 91.0% busy over 15 minutes, above 80.0%']));
    assert.deepStrictEqual([d.batch, d.reasons], ['defer', ['CPU 91.0% busy over 15 minutes, above 80.0%']]);
    for (const out of [{ code: 2, stdout: JSON.stringify({ ok: false, decision: { batch: { action: 'run' } } }) }, { code: 1, stdout: 'not json' },
        { code: 0, stdout: '{}' }, { code: null, stdout: '', error: 'spawn ovhost ENOENT' }]) {
        assert.deepStrictEqual([headroom.parse(out).batch, headroom.parse(out).answered], ['defer', false], JSON.stringify(out));
    }
    console.log('✅ parse: run, defer with reasons; no Prometheus, no JSON, no decision or no command all defer');

    // ── 2. Off by default: nothing is run and batch work goes on ──
    let calls = 0;
    let answer = host('defer', ['disk free 12.0% is below 15.0%']);
    headroom._setRunner(async (argv) => { calls++; assert.deepStrictEqual(argv, ['ovhost', 'headroom', '--json']); return answer; });
    assert.strictEqual(config.jobs.headroomCmd, '');
    assert.deepStrictEqual((await headroom.ask()).batch, 'run');
    assert.strictEqual(calls, 0, 'no command runs while MEDIA_HEADROOM_CMD is empty');
    assert.deepStrictEqual([await metric('media_headroom_batch{action="defer"}'), await metric('media_headroom_defer_seconds')], [undefined, undefined], 'gate off: no made-up gauge');
    assert.deepStrictEqual([await heldN('heavy_job'), await heldN('r2_promotion')], [0, 0]);
    config.jobs.headroomCmd = 'ovhost headroom --json';
    const [a1, a2] = await Promise.all([headroom.ask(), headroom.ask()]);
    assert.ok(a1 === a2 && a1.batch === 'defer' && calls === 1, 'concurrent askers share one run');
    await headroom.ask();
    assert.strictEqual(calls, 1, 'the answer is cached');
    assert.strictEqual(await answers('defer', 'keep', 'true'), 1, 'two askers at once, one cached re-ask: one answer counted');
    assert.deepStrictEqual([await metric('media_headroom_batch{action="defer"}'), await metric('media_headroom_batch{action="run"}')], [1, 0]);
    console.log('✅ off by default (nothing run, no gauge); on: one run, shared, cached and counted once');

    // ── 3. The worker: defer holds the heavy lane, never the light lane ──
    const stub = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
        res.statusCode = 404; res.end('{}');
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;
    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-headroom' });
    require('../server/events').init({ eventsUrl: base, clientSecret: 's', networkUrl: base, intervalMs: 60000 });
    const queue = require('../server/jobs/queue');
    const worker = require('../server/jobs/worker');
    queue.register('test.hr.heavy', { lane: 'heavy', run: async () => ({ ran: 'heavy' }) });
    queue.register('test.hr.light', { lane: 'light', run: async () => ({ ran: 'light' }) });
    headroom._setRunner(async () => { calls++; return answer; });
    const heavy = (await queue.enqueue({ appId: 'live', type: 'test.hr.heavy', params: {} })).job.id;
    const light = (await queue.enqueue({ appId: 'live', type: 'test.hr.light', params: {} })).job.id;
    assert.ok(await worker.start());
    assert.strictEqual((await queue.waitFor(light, 5000)).status, 'succeeded', 'a thumbnail-lane job runs while batch work waits');
    await sleep(400);
    assert.strictEqual((await queue.get(heavy)).status, 'queued', 'the heavy lane waits while the host says defer');
    assert.strictEqual(await heldN('heavy_job'), 1, 'the held heavy job counts once, though the worker polled it every 50 ms');
    assert.strictEqual(await heldN('r2_promotion'), 0);
    const st = await worker.status();
    assert.deepStrictEqual([st.headroom.batch, st.headroom.reasons], ['defer', ['disk free 12.0% is below 15.0%']]);
    answer = host('run');
    headroom._setRunner(async () => answer);
    assert.strictEqual((await queue.waitFor(heavy, 5000)).status, 'succeeded', 'it runs once the host says run');

    // ── 3b. Beside a recording a heavy job may go only after MEDIA_JOBS_HEAVY_MAX_WAIT_MIN (60): a younger one is held
    //        by the recording, not the host, so only the job past its hour counts as held by headroom ──
    const recorder = require('../server/vod/recorder');
    const activeCount = recorder.activeCount;
    recorder.activeCount = () => 1;
    // The host says defer, and the worker has been round under that answer, before the aged job may be claimed: the
    // worker polls every 50 ms, so a job aged while the host still said run was taken in between (CI, 12-25).
    answer = host('defer', ['CPU 95.0% busy over 15 minutes, above 80.0%']);
    headroom._setRunner(async () => answer);
    for (let i = 0; i < 2; i++) {
        const l = (await queue.enqueue({ appId: 'live', type: 'test.hr.light', params: { pre: i } })).job.id;
        assert.strictEqual((await queue.waitFor(l, 5000)).status, 'succeeded');
    }
    const heldBefore = await heldN('heavy_job');
    const young = (await queue.enqueue({ appId: 'live', type: 'test.hr.heavy', params: { n: 'young' } })).job.id;
    const aged = (await queue.enqueue({ appId: 'live', type: 'test.hr.heavy', params: { n: 'aged' } })).job.id;
    await db.run(`UPDATE media_jobs SET created_at = datetime('now', '-61 minutes') WHERE id = ?`, [aged]);
    assert.deepStrictEqual(await queue.dueIds(['test.hr.heavy']), [young, aged], 'no wait: both are due');
    assert.deepStrictEqual(await queue.dueIds(['test.hr.heavy'], { waitedS: 3600 }), [aged], 'an hour: only the job claim() would take');
    for (let i = 0; i < 2; i++) {   // two light jobs one after the other: the worker has been round the heavy lane since
        const l = (await queue.enqueue({ appId: 'live', type: 'test.hr.light', params: { i } })).job.id;
        assert.strictEqual((await queue.waitFor(l, 5000)).status, 'succeeded');
    }
    assert.deepStrictEqual([(await queue.get(young)).status, (await queue.get(aged)).status], ['queued', 'queued']);
    assert.strictEqual(await heldN('heavy_job') - heldBefore, 1, 'only the job past its hour is held by the host');
    // Read before the recording ends: the next poll counts young (due from then on), and a baseline read after that
    // poll left it out of the 101 below (CI, 12-25: 100 !== 101).
    const heldMany = await heldN('heavy_job');
    recorder.activeCount = activeCount;

    // ── 3c. A long defer holds more than 100 heavy jobs (50 per tenant): every one counts, also those queued later.
    //        Held jobs stay queued, so a count of the 100 oldest due ids saw the same 100 on every poll ──
    for (const app of ['community', 'tools', 'games']) await db.upsertApp({ app_id: app, api_key: `${app}-key-headroom` });
    const round = async () => {   // two light jobs one after the other: the worker has been round the heavy lane since
        for (let i = 0; i < 2; i++) {
            const l = (await queue.enqueue({ appId: 'live', type: 'test.hr.light', params: { round: crypto.randomUUID() } })).job.id;
            assert.strictEqual((await queue.waitFor(l, 5000)).status, 'succeeded');
        }
    };
    for (const app of ['community', 'tools']) for (let i = 0; i < 50; i++) await queue.enqueue({ appId: app, type: 'test.hr.heavy', params: { i } });
    await round();
    // young is due now that nobody records: held by the host since, so it counts too.
    assert.strictEqual(await heldN('heavy_job') - heldMany, 101, '100 more held jobs and the young one');
    for (let i = 0; i < 20; i++) await queue.enqueue({ appId: 'games', type: 'test.hr.heavy', params: { i } });
    await round();
    assert.strictEqual(await heldN('heavy_job') - heldMany, 121, 'jobs queued later in the same defer run count too');
    await round();
    assert.strictEqual(await heldN('heavy_job') - heldMany, 121, 'still each once');

    // ── 3d. Past 10,000 held jobs (headroom.MAX_SEEN): a read of the oldest 10,000 never saw one queued after them, and
    //        a full set was cleared, so the next poll counted every still-held job again. Rows written directly (the
    //        50 per tenant limit is enqueue's), ids before every real one: the oldest due ──
    await db.upsertApp({ app_id: 'wiki', api_key: 'wiki-key-headroom' });
    const bulk = headroom.MAX_SEEN;
    await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, request_hash, params, max_attempts, created_by)
                  SELECT 'mjob_0' || lpad(g::text, 25, '0'), 'wiki', 'test.hr.heavy', 'queued', 'h' || g, '{}', 3, 'test'
                  FROM generate_series(1, ${bulk}) g`);
    assert.strictEqual((await queue.dueIds(['test.hr.heavy'], { limit: null })).length, bulk + 122, 'limit null reads every due id, in pages (aged too, counted in 3b)');
    await round();
    assert.strictEqual(await heldN('heavy_job') - heldMany, bulk + 121, 'each of the 10,000 more counts once');
    await round();
    assert.strictEqual(await heldN('heavy_job') - heldMany, bulk + 121, 'past 10,000 held: the next poll counts none again');
    await db.run("UPDATE media_jobs SET status = 'cancelled' WHERE id = ?", [`mjob_0${'1'.padStart(25, '0')}`]);
    await queue.enqueue({ appId: 'games', type: 'test.hr.heavy', params: { late: true } });
    await round();
    assert.strictEqual(await heldN('heavy_job') - heldMany, bulk + 122, 'one left, one queued after all of them: the late one counts');
    await round();
    assert.strictEqual(await heldN('heavy_job') - heldMany, bulk + 122, 'and the next poll counts none of the others again');
    worker.stop();
    await db.run("DELETE FROM media_jobs WHERE app_id = 'wiki'");
    console.log('✅ worker: defer keeps the heavy job queued, the light job runs; run lets it go');

    // ── 4. The tiering sweep: defer holds R2 promotions (gate off: dry runs only, no byte copied) ──
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    const policy = require('../server/objects/tier-policy');
    await policy.init();
    await require('../server/placement/storage-policy').init();
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
    await policy.set({ promoteMinSizeMb: 0.001, promoteMaxSizeMb: 1 }, { actor: { type: 'service', id: 'live' }, reason: 'test: small objects' });
    const model = require('../server/objects/model');
    const popularity = require('../server/objects/popularity');
    const tiering = require('../server/objects/tiering');
    const bytes = crypto.randomBytes(4096);
    const sum = crypto.createHash('sha256').update(bytes).digest('hex');
    const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'file', visibility: 'public', lifecycle_status: 'ready',
        mime_type: 'application/octet-stream', size_bytes: bytes.length, content_hash: sum, canonical_provider: 'local', metadata: { filename: 'x.bin' } });
    const file = path.join(process.env.OBJECTS_PATH, 'live', id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    await model.updateObject(id, { canonical_key: file });
    await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length, checksum: sum, verified: true });
    const day = popularity.dayOf(Date.now());
    await db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?)', [id, day, 900, `${day}T12:00:00.000Z`]);

    answer = host('defer', ['nodejs event-loop p99 0.40 s, above 0.25 s']);
    headroom._setRunner(async () => answer);
    let s = await tiering.runSweep();
    assert.deepStrictEqual([s.would_promote, s.deferred_promotions, s.candidates.promote, s.headroom.batch], [0, 1, 1, 'defer'], JSON.stringify(s));
    assert.strictEqual(await heldN('r2_promotion'), 1, 'the held promotion is on /metrics');
    await tiering.runSweep();
    assert.strictEqual(await heldN('r2_promotion'), 1, 'a second deferred sweep holds the same object: still one');
    assert.strictEqual((await db.all("SELECT 1 FROM media_object_tier_decisions WHERE action = 'promote'")).length, 0, 'no decision while deferred');
    assert.strictEqual((await tiering.report()).sweep.last_result.deferred_promotions, 1);
    answer = host('run');
    headroom._setRunner(async () => answer);
    s = await tiering.runSweep();
    assert.deepStrictEqual([s.would_promote, s.deferred_promotions, s.headroom.batch], [1, undefined, 'run'], JSON.stringify(s));
    console.log('✅ tiering: defer holds the promotion (no decision recorded, counted once); run lets the sweep propose it');

    // ── 5. /metrics over a moved clock: a long defer grows, a run ends it, a failed command is counted as no answer ──
    const t0 = Date.parse('2026-12-23T00:00:00Z');
    const runs = [];
    headroom._setRunner(async () => runs.shift());
    runs.push(host('defer', ['disk free 9.0% is below 15.0%']));
    await headroom.ask({ now: t0 });
    assert.strictEqual(await metric('media_headroom_defer_seconds'), 0, 'the first defer answer starts the run');
    runs.push({ code: null, stdout: '', error: 'spawn ovhost ETIMEDOUT' });
    await headroom.ask({ now: t0 + 30 * 1000 });
    assert.strictEqual(runs.length, 1, 'inside the cache window nothing is run');
    await headroom.ask({ now: t0 + 2 * 3600 * 1000 });
    assert.strictEqual(await metric('media_headroom_defer_seconds'), 7200, 'two hours of defer, the failed answer included');
    assert.strictEqual(await answers('defer', 'unknown', 'false'), 1, 'the failed command is counted as no answer, not as a host decision');
    assert.strictEqual(headroom.held('heavy_job', ['h1', 'h2']), 2);
    assert.strictEqual(headroom.held('heavy_job', ['h2', 'h3']), 1, 'h2 already counted in this defer run');
    runs.push(host('run'));
    await headroom.ask({ now: t0 + 3 * 3600 * 1000 });
    assert.deepStrictEqual([await metric('media_headroom_defer_seconds'), await metric('media_headroom_batch{action="run"}')], [0, 1], 'a run answer ends the defer');
    assert.strictEqual(headroom.held('heavy_job', ['h4']), 0, 'nothing is held while the host says run');
    runs.push(host('defer'));
    await headroom.ask({ now: t0 + 4 * 3600 * 1000 });
    assert.strictEqual(headroom.held('heavy_job', ['h2']), 1, 'a new defer run counts a job again');
    const heavyNow = await heldN('heavy_job');
    config.jobs.headroomCmd = '';
    assert.deepStrictEqual([await metric('media_headroom_batch{action="defer"}'), await metric('media_headroom_defer_seconds'), headroom.held('heavy_job', ['h9'])],
        [undefined, undefined, 0], 'gate turned off: no gauge, nothing counted');
    assert.strictEqual(await heldN('heavy_job'), heavyNow);
    console.log('✅ metrics: defer seconds follow the answers, a failed run is answered="false", held jobs count once per defer run');

    stub.close();
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
