'use strict';
// scripts/headroom-load.js (plan card 75, OPS-02): the bounded load run refuses a real database, production or a real
// host command; otherwise, on its own database, folders and loopback fake S3, it runs the same jobs under the same caps
// with the gate off, then just inside and just past each host limit: inside, batch runs; past, batch waits while the
// critical lane runs, and drains once the host says run. One real offload fails (the recording stays local and plays
// from there) and the next succeeds (the same bytes in B2, served from B2). Each phase records CPU, event-loop delay
// and the cost per successful job, next to the gate-off run.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runScript } = require('./helpers/run-script');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'headroom-load.js');

(async () => {
    const load = require('../scripts/headroom-load');

    // ── Refusals: nothing opened, nothing run ──
    for (const env of [{ DATABASE_URL: 'postgres://db.invalid/ov_media' }, { NODE_ENV: 'production' }, { MEDIA_HEADROOM_CMD: 'ovhost headroom --json' }]) {
        const r = await runScript(SCRIPT, [], { env });
        assert.strictEqual(r.code, 2, `${JSON.stringify(env)} → ${r.code} ${r.err}`);
        assert.match(r.err, /refused/);
    }
    // The same named only in ./.env, which config.js loads with dotenv: still refused, before any database is opened.
    // The environment says NODE_ENV=test, as the test runner does: dotenv keeps that, but a ./.env naming production
    // still refuses (12-24: CI ran the whole load here instead).
    const inDir = async (envFile, fn) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-headroom-load-cwd-')), cwd = process.cwd();
        fs.writeFileSync(path.join(dir, '.env'), envFile);
        process.chdir(dir);
        try { return await fn(); } finally { process.chdir(cwd); }
    };
    for (const envFile of ['DATABASE_URL=postgres://u:p@127.0.0.1:1/ov_media\n', 'NODE_ENV=production\n', 'MEDIA_HEADROOM_CMD=ovhost headroom --json\n']) {
        const r = await inDir(envFile, () => runScript(SCRIPT, ['--window-ms', '100'], { env: { NODE_ENV: 'test' } }));
        assert.deepStrictEqual([r.code, /refused/.test(r.err)], [2, true], `.env ${envFile.trim()} → ${r.code} ${r.err}`);
    }
    assert.strictEqual(require.cache[require.resolve('../server/config')], undefined, 'a refused run loads no server module');
    assert.strictEqual(load.refusal({}), null);
    const envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-headroom-load-env-'));
    assert.deepStrictEqual(load.dotenvFile(path.join(envDir, '.env')), {}, 'no ./.env names nothing');
    fs.writeFileSync(path.join(envDir, '.env'), 'NODE_ENV=production\n');
    assert.match(load.refusal(load.dotenvFile(path.join(envDir, '.env'))) || '', /production/);
    console.log('✅ refuses DATABASE_URL, production and a real host command');

    // ── The run ──
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-headroom-load-test-')), 'run.json');
    // Run beside a ./.env that names a real R2 bucket and Events: what isolate() takes away stays away.
    const r = await inDir('MEDIA_R2_ENDPOINT=http://r2.invalid\nMEDIA_R2_BUCKET=real\nMEDIA_R2_ACCESS_KEY_ID=k\nMEDIA_R2_SECRET_ACCESS_KEY=s\nEVENTS_URL=http://events.invalid\n',
        () => runScript(SCRIPT, ['--heavy', '3', '--light', '3', '--work-ms', '15', '--window-ms', '800', '--out', out]));
    const art = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.strictEqual(r.code, 0, `${r.out}\n${r.err}\n${JSON.stringify(art.failures)}`);
    assert.deepStrictEqual([art.verdict, art.failures], ['pass', []]);
    assert.deepStrictEqual(art.caps, { heavy_jobs: 3, light_jobs: 3, work_ms: 15, window_ms: 800, heavy_concurrency: 1, light_concurrency: 2 });
    const by = Object.fromEntries(art.phases.map((p) => [p.name, p]));
    assert.deepStrictEqual(Object.keys(by), ['before', 'below:disk', 'above:disk', 'below:cpu', 'above:cpu', 'below:loop', 'above:loop',
        'below:alert', 'above:alert', 'offload:failed', 'offload:recovered']);
    assert.deepStrictEqual([by.before.answer, by.before.batch_done, by.before.critical_done], ['gate off', 3, 3]);
    for (const l of load.LIMITS) {
        const below = by[`below:${l.name}`], above = by[`above:${l.name}`];
        assert.deepStrictEqual([below.answer, below.batch_done, below.critical_done, below.batch_held], ['run', 3, 3, 0], l.name);
        assert.deepStrictEqual([above.answer, above.batch_done, above.batch_held, above.critical_done, above.drained], ['defer', 0, 3, 3, true], l.name);
        assert.ok(above.drain_ms >= 0);
    }
    console.log('✅ inside each limit batch runs; past it batch waits, the critical lane runs, and the batch drains after');

    for (const p of art.phases) {
        assert.ok(Number.isFinite(p.cpu_ms) && p.cpu_ms >= 0 && p.wall_ms >= 0, p.name);
        assert.ok(['p50', 'p99', 'max'].every((k) => Number.isFinite(p.loop_ms[k]) && p.loop_ms[k] >= 0), p.name);
    }
    assert.ok(by.before.cpu_ms_per_ok > 0 && by.before.wall_ms_per_ok > 0, 'cost per successful job before');
    assert.strictEqual(by['above:cpu'].cpu_ms_per_ok, Math.round((by['above:cpu'].cpu_ms / 3) * 10) / 10, 'past a limit only the critical jobs count as done');
    assert.deepStrictEqual(art.compare.map((c) => c.name), Object.keys(by).filter((n) => n !== 'before' && !n.startsWith('offload')));
    assert.ok(art.compare.every((c) => Number.isFinite(c.cpu_ms_per_ok_delta) && Number.isFinite(c.loop_p99_ms_delta)));
    console.log('✅ CPU, event-loop delay and cost per successful job for every phase, next to the gate-off run');

    // ── The host answers go through Media's own parse: inside run, past defer with the limit named ──
    const headroom = require('../server/jobs/headroom');
    for (const l of load.LIMITS) {
        assert.strictEqual(headroom.parse(load.hostAnswer('run', [])).batch, 'run', l.name);
        const d = headroom.parse(load.hostAnswer('defer', [l.reason]));
        assert.deepStrictEqual([d.batch, d.reasons], ['defer', [l.reason]], l.name);
        assert.deepStrictEqual([by[`below:${l.name}`].reading, by[`above:${l.name}`].reading], [l.inside, l.past], l.name);
    }
    assert.deepStrictEqual(load.LIMITS.map((l) => l.name), ['disk', 'cpu', 'loop', 'alert']);
    console.log('✅ one point just inside and one just past each host limit');

    const f = by['offload:failed'], ok = by['offload:recovered'];
    assert.deepStrictEqual([f.offload_ok, f.provider, f.local_copy, f.plays_from, f.cpu_ms_per_ok], [false, 'local', true, 'local', null], JSON.stringify(f));
    assert.ok(f.error, 'the failure is named');
    assert.deepStrictEqual([ok.offload_ok, ok.provider, ok.local_copy, ok.plays_from], [true, 'b2', false, 'b2'], JSON.stringify(ok));
    assert.ok(art.s3.failed_puts >= 1 && art.s3.puts > art.s3.failed_puts, JSON.stringify(art.s3));
    console.log('✅ a failed offload keeps the recording local and playable; the retry moves the same bytes to B2');

    // The run wrote only into its own temporary folders; a second run in a process whose config is already loaded
    // (with other folders) refuses instead of writing into them.
    assert.match(require('../server/config').vod.path, /ov-media-headroom-load-/);
    assert.strictEqual(require('../server/vod/vod-storage').providerConfigured('r2'), false, 'R2 from ./.env came back');
    const again = await runScript(SCRIPT, ['--window-ms', '100']);
    assert.deepStrictEqual([again.code, /loaded before isolation/.test(again.err)], [2, true], again.err);
    console.log('✅ only its own temporary folders; refuses when the config was loaded first');

    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
