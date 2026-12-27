#!/usr/bin/env node
'use strict';
/**
 * Headroom load run (plan card 75, OPS-02): a bounded synthetic load through Media's own job worker, its headroom gate
 * (server/jobs/headroom.js) and its B2 offload (vod-storage moveToCold), measured phase by phase under the same caps.
 *
 *   node scripts/headroom-load.js [--heavy 4] [--light 4] [--work-ms 30] [--window-ms 1500] [--out run.json] [--json]
 *
 * Isolated by construction: it refuses DATABASE_URL, NODE_ENV=production and MEDIA_HEADROOM_CMD, in the environment or
 * named in ./.env (exit 2), opens a
 * fresh embedded database and fresh folders in a temporary directory, and its "B2" is a fake S3 it serves itself on
 * 127.0.0.1, which also takes B2's native uploads in this process (the real uploader calls api.backblazeb2.com). No
 * real bucket, provider, host command or live workload is touched, and nothing costs money.
 *
 * Phases, each with the same jobs, the same work per job and the same lane caps:
 *   before            the gate off (today's default): heavy (batch) and light (critical) jobs both run
 *   below:<limit>     the host answers run, its reading just inside the limit
 *   above:<limit>     the host answers defer, its reading just past the limit: batch must wait, critical must not
 * for each of the host's limits (OpenVibe.Host lib/headroom.js defaults): disk free 15 %, CPU busy 80 % over 15 min,
 * event-loop p99 0.25 s, and a firing DiskAlmostFull/MemoryLow alert. Their answers go through Media's real parse().
 * An above phase ends with the answer back at run and records how long the held batch took to drain.
 * Then one real offload fails (every upload answers 500): the recording must stay local and playable; the next offload
 * must succeed with the same bytes in B2 and the copy served from there.
 *
 * Each phase records CPU (process user+system ms), event-loop delay (p50/p99/max ms) and utilization, jobs done
 * and held, and the cost per successful job (CPU ms and wall ms). `compare` puts each phase next to `before`.
 * The database is embedded PGlite in the same process, so its queries load the same event loop: compare phases with
 * each other, not with production readings.
 * Exit 0 = every expectation held, 1 = one did not (named in `failures`), 2 = refused.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const pct = (x) => `${(x * 100).toFixed(1)}%`;
// The host's limits, a reading just inside and one just past each, and the reason `ovhost headroom --json` gives past it.
const LIMITS = [
    { name: 'disk', inside: 'disk free 15.1%', past: 'disk free 14.9%', reason: `disk free ${pct(0.149)} is below ${pct(0.15)}` },
    { name: 'cpu', inside: 'CPU 79.9% busy', past: 'CPU 80.1% busy', reason: `CPU ${pct(0.801)} busy over 15 minutes, above ${pct(0.80)}` },
    { name: 'loop', inside: 'event-loop p99 0.24 s', past: 'event-loop p99 0.26 s', reason: 'nodejs event-loop p99 0.26 s, above 0.25 s' },
    { name: 'alert', inside: 'no alert firing', past: 'DiskAlmostFull firing', reason: 'DiskAlmostFull is firing' },
];
const hostAnswer = (action, reasons) => ({ code: action === 'run' ? 0 : 1, stdout: JSON.stringify({ ok: true,
    decision: { batch: { action, reasons }, interactive: { action: 'serve' }, storage: { action: 'keep' } } }) });

function args(argv) {
    const o = { heavy: 4, light: 4, workMs: 30, windowMs: 1500, out: null, json: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], n = () => Math.max(1, Math.min(10000, Number(argv[++i]) || 0));
        if (a === '--heavy') o.heavy = Math.min(50, n()); else if (a === '--light') o.light = Math.min(50, n());
        else if (a === '--work-ms') o.workMs = Math.min(500, n()); else if (a === '--window-ms') o.windowMs = n();
        else if (a === '--out') o.out = argv[++i]; else if (a === '--json') o.json = true;
        else throw new Error(`unknown option ${a}`);
    }
    return o;
}

/** Why this process may not run the load, or null. */
function refusal(env = process.env) {
    if (env.DATABASE_URL || env.DATABASE_DIRECT_URL) return 'DATABASE_URL is set: the load run opens only its own temporary database';
    if (env.NODE_ENV === 'production') return 'NODE_ENV is production';
    if (env.MEDIA_HEADROOM_CMD) return 'MEDIA_HEADROOM_CMD is set: the load run answers for the host itself';
    return null;
}

/** The keys ./.env names (what config.js's dotenv would read), whether or not the environment overrides them. */
function dotenvFile(file = path.resolve('.env')) {
    try { return require('dotenv').parse(fs.readFileSync(file)); } catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
}

/** A fake S3 on 127.0.0.1 (path style): HEAD, GET, PUT, DELETE, and B2's native upload (b2Upload, in this process);
 *  `fail` makes every upload answer 500. A HEAD shows a native upload's SHA-256 file info, as B2 does. */
async function fakeS3() {
    const store = new Map();
    const meta = new Map();   // key → the SHA-256 file info of bytes put through B2's native API
    const s = { store, fail: false, puts: 0, failed: 0 };
    // Stands in for server/vod/b2-native-upload.js upload(): the same answer, the bytes kept here.
    s.b2Upload = async ({ key, filePath }) => {
        s.puts++;
        if (s.fail) { s.failed++; throw new Error('B2 file upload returned HTTP 500'); }
        const body = await fs.promises.readFile(filePath);
        const sha256 = crypto.createHash('sha256').update(body).digest('hex');
        store.set(key, body); meta.set(key, sha256);
        return { size: body.length, sha256 };
    };
    const unchunk = (buf) => {
        const out = []; let i = 0;
        for (;;) {
            const nl = buf.indexOf('\r\n', i), size = parseInt(buf.subarray(i, nl).toString().split(';')[0], 16);
            if (!size) break;
            out.push(buf.subarray(nl + 2, nl + 2 + size)); i = nl + 2 + size + 2;
        }
        return Buffer.concat(out);
    };
    s.server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const key = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/').slice(2).join('/');
            const obj = store.get(key);
            if (req.method === 'PUT') {
                s.puts++;
                if (s.fail) { s.failed++; res.writeHead(500, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>InternalError</Code></Error>'); }
                let body = Buffer.concat(chunks);
                if (req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '')) body = unchunk(body);
                store.set(key, body); meta.delete(key); res.writeHead(200, { ETag: '"e"' }); return res.end();
            }
            if (req.method === 'DELETE') { store.delete(key); meta.delete(key); res.writeHead(204); return res.end(); }
            if (!obj) { res.writeHead(404); return res.end(); }
            res.writeHead(200, { 'Content-Length': obj.length, ETag: '"e"', ...(meta.has(key) ? { 'x-amz-meta-sha256': meta.get(key) } : {}) });
            res.end(req.method === 'GET' ? obj : undefined);
        });
    });
    await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
    s.endpoint = `http://127.0.0.1:${s.server.address().port}`;
    return s;
}

/** Fresh folders and the fake S3 as Media's B2, before any server module reads its config. */
function isolate(root, s3) {
    const dir = (n) => { const d = path.join(root, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        MEDIA_PGLITE_DIR: path.join(root, 'pglite'), VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_JOBS_POLL_MS: '50', MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_THUMBNAIL_BACKFILL_MIN: '0', MEDIA_PREVIEW_BACKFILL_MIN: '0',
        MEDIA_B2_ENDPOINT: s3.endpoint, MEDIA_B2_BUCKET: 'load-b2', MEDIA_B2_KEY_ID: 'load', MEDIA_B2_APP_KEY: 'load', MEDIA_B2_REGION: 'us-west-004',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED', AWS_MAX_ATTEMPTS: '1',
    });
    // Emptied, not deleted: config.js loads ./.env with dotenv, which puts a deleted key back from that file.
    for (const k of ['MEDIA_R2_ENDPOINT', 'MEDIA_R2_BUCKET', 'EVENTS_URL', 'MEDIA_HEADROOM_CMD']) process.env[k] = '';
    // B2 uploads go through B2's native API, not the S3 endpoint: they too go to the fake (it reads no config).
    require('../server/vod/b2-native-upload').upload = s3.b2Upload;
}

/**
 * CPU, event-loop delay and event-loop utilization over fn(), and its result. The delay is how late a 10 ms timer
 * fires, including the gap still open when fn() ends: a loop blocked for the whole phase gets no timer callback at
 * all, so monitorEventLoopDelay alone would report it as no delay (12-23: one tick in a 500 ms phase on PGlite).
 */
async function measured(fn) {
    const every = 10, lags = [];
    let last = performance.now();
    const iv = setInterval(() => { const now = performance.now(); lags.push(Math.max(0, now - last - every)); last = now; }, every);
    const elu0 = performance.eventLoopUtilization(), cpu0 = process.cpuUsage(), t0 = performance.now();
    let result;
    try { result = await fn(); } finally { clearInterval(iv); }
    const cpu = process.cpuUsage(cpu0), end = performance.now(), elu = performance.eventLoopUtilization(elu0);
    lags.push(Math.max(0, end - last - every));
    lags.sort((x, y) => x - y);
    const q = (pc) => Math.round(lags[Math.min(lags.length - 1, Math.max(0, Math.ceil((pc / 100) * lags.length) - 1))] * 100) / 100;
    return { result, cpu_ms: Math.round((cpu.user + cpu.system) / 1000), wall_ms: Math.round(end - t0),
        loop_ms: { p50: q(50), p99: q(99), max: q(100), samples: lags.length }, loop_busy: Math.round(elu.utilization * 1000) / 1000 };
}

const perOk = (m, ok) => ({ cpu_ms_per_ok: ok ? Math.round((m.cpu_ms / ok) * 10) / 10 : null, wall_ms_per_ok: ok ? Math.round(m.wall_ms / ok) : null });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The run itself, on an open database with isolate() applied. → the artifact. */
async function runLoad(opts, s3) {
    const db = require('../server/db/database');
    const config = require('../server/config');
    const queue = require('../server/jobs/queue');
    const worker = require('../server/jobs/worker');
    const headroom = require('../server/jobs/headroom');
    const storage = require('../server/vod/vod-storage');
    const caps = { heavy_jobs: opts.heavy, light_jobs: opts.light, work_ms: opts.workMs, window_ms: opts.windowMs,
        heavy_concurrency: config.jobs.heavyConcurrency, light_concurrency: config.jobs.lightConcurrency };
    // CPU work off the event loop (the libuv pool), as a real job's ffmpeg or hash stream is: the delay then measures
    // Media's own overhead, not the synthetic work blocking the loop.
    const pbkdf2 = require('util').promisify(crypto.pbkdf2);
    const work = async () => { const end = Date.now() + opts.workMs; while (Date.now() < end) await pbkdf2('load', 'salt', 2000, 32, 'sha256'); return { ok: true }; };
    queue.register('load.batch', { lane: 'heavy', timeoutMs: 60000, run: work });
    queue.register('load.critical', { lane: 'light', timeoutMs: 60000, run: work });
    await db.upsertApp({ app_id: 'live', api_key: crypto.randomBytes(16).toString('hex') });
    const savedCmd = config.jobs.headroomCmd;
    const phases = [], failures = [];
    const expect = (ok, what) => { if (!ok) failures.push(what); };
    const statusOf = async (ids) => { const c = {}; for (const id of ids) { const s = (await queue.get(id)).status; c[s] = (c[s] || 0) + 1; } return c; };

    async function phase(name, answer, reading = null) {
        config.jobs.headroomCmd = answer ? 'ovhost headroom --json' : '';
        headroom._setRunner(answer ? async () => answer : null);
        // A worker check already under way when the answer changed could cache the old one after the switch: ask once
        // more (it finishes after that one) and confirm what the worker will read before any job is queued.
        if (answer) await headroom.ask();
        expect(!answer || (headroom.last() && headroom.last().batch === headroom.parse(answer).batch), `${name}: the worker did not take the host's answer`);
        const m = await measured(async () => {
            const enq = async (type, n) => { const ids = []; for (let i = 0; i < n; i++) ids.push((await queue.enqueue({ appId: 'live', type, params: { phase: name, i } })).job.id); return ids; };
            const heavy = await enq('load.batch', opts.heavy), light = await enq('load.critical', opts.light);
            worker.kick();
            const deadline = Date.now() + opts.windowMs;
            while (Date.now() < deadline) {
                const h = await statusOf(heavy), l = await statusOf(light);
                if ((l.succeeded || 0) === light.length && ((h.succeeded || 0) === heavy.length || (answer && headroom.parse(answer).batch === 'defer'))) break;
                await sleep(25);
            }
            return { heavy, light, h: await statusOf(heavy), l: await statusOf(light) };
        });
        const { heavy, light, h, l } = m.result;
        const ok = (h.succeeded || 0) + (l.succeeded || 0);
        const p = { name, reading, answer: answer ? headroom.parse(answer).batch : 'gate off', batch_done: h.succeeded || 0, batch_held: h.queued || 0,
            critical_done: l.succeeded || 0, cpu_ms: m.cpu_ms, wall_ms: m.wall_ms, loop_ms: m.loop_ms, loop_busy: m.loop_busy, ...perOk(m, ok) };
        if (p.batch_held) {        // the host recovers: the held batch drains
            headroom._setRunner(async () => hostAnswer('run', []));
            await headroom.ask();
            const t0 = Date.now();
            for (const id of heavy) await queue.waitFor(id, 30000);
            p.drain_ms = Date.now() - t0;
            p.drained = ((await statusOf(heavy)).succeeded || 0) === heavy.length;
        }
        expect(p.critical_done === light.length, `${name}: ${light.length - p.critical_done} critical job(s) did not run`);
        if (p.answer === 'defer') expect(p.batch_held === heavy.length && p.drained === true, `${name}: batch started while deferred or did not drain after`);
        else expect(p.batch_done === heavy.length, `${name}: ${heavy.length - p.batch_done} batch job(s) did not run`);
        phases.push(p);
    }

    async function offload() {
        const file = path.join(config.vod.path, 'load-offload.webm');
        const bytes = crypto.randomBytes(256 * 1024);
        fs.writeFileSync(file, bytes);
        const row = await db.getDb().prepare(`INSERT INTO vods (app_id, user_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, is_recording)
            VALUES ('live', 1, 'Load offload', ?, ?, 1, 'public', 60, 'local', 0) RETURNING id`).get(file, bytes.length);
        await require('../server/objects/model').sync('vod', row.id);
        const vod = async () => await db.get('SELECT * FROM vods WHERE id = ?', [row.id]);
        const step = async (name, fail) => {
            s3.fail = fail;
            const m = await measured(async () => await storage.moveToCold(row.id));
            const v = await vod(), play = await storage.resolvePlayback(v);
            const p = { name, offload_ok: !!m.result.ok, error: m.result.ok ? null : String(m.result.error || '').slice(0, 200), provider: v.storage_provider,
                local_copy: fs.existsSync(file), plays_from: play ? (play.kind === 'file' ? 'local' : play.provider) : null,
                cpu_ms: m.cpu_ms, wall_ms: m.wall_ms, loop_ms: m.loop_ms, loop_busy: m.loop_busy, ...perOk(m, m.result.ok ? 1 : 0) };
            phases.push(p);
            return p;
        };
        const f = await step('offload:failed', true);
        expect(!f.offload_ok && f.provider === 'local' && f.local_copy && f.plays_from === 'local', 'offload:failed: the recording did not stay local and playable');
        const r = await step('offload:recovered', false);
        const copy = s3.store.get(storage.keyForVod(await vod()));
        expect(r.offload_ok && r.provider === 'b2' && !r.local_copy && r.plays_from === 'b2' && !!copy && copy.equals(bytes), 'offload:recovered: B2 does not hold the same bytes or does not serve them');
    }

    try {
        await storage.tierConfig.init(storage.DEFAULTS);
        await require('../server/objects/tier-policy').init();
        if (!(await worker.start())) throw new Error('the job worker did not start (MEDIA_JOBS_ENABLED off?)');
        await phase('warm-up', null);          // first queries and module loads: not a baseline
        phases.length = 0;
        await phase('before', null);
        for (const l of LIMITS) {
            await phase(`below:${l.name}`, hostAnswer('run', []), l.inside);
            await phase(`above:${l.name}`, hostAnswer('defer', [l.reason]), l.past);
        }
        await offload();
    } finally {
        worker.stop();
        config.jobs.headroomCmd = savedCmd;
        headroom._setRunner(null);
    }
    const base = phases[0];
    const compare = phases.slice(1).filter((p) => p.cpu_ms_per_ok != null && !p.name.startsWith('offload')).map((p) => ({ name: p.name,
        cpu_ms_per_ok_delta: Math.round((p.cpu_ms_per_ok - base.cpu_ms_per_ok) * 10) / 10, loop_p99_ms_delta: Math.round((p.loop_ms.p99 - base.loop_ms.p99) * 100) / 100 }));
    return { kind: 'media.headroom-load', at: new Date().toISOString(), node: process.version, caps, phases, compare, failures,
        verdict: failures.length ? 'fail' : 'pass', s3: { puts: s3.puts, failed_puts: s3.failed } };
}

if (require.main === module) {
    (async () => {
        let opts;
        try { opts = args(process.argv.slice(2)); } catch (err) { console.error(err.message); return process.exit(2); }
        // config.js loads ./.env (dotenv) when it is first required: load it now, so a database, production or host
        // command named there is refused like one in the environment, not found only after the checks. dotenv keeps a
        // key the environment already has (the test runner sets NODE_ENV=test), so the file is also checked on its own:
        // a ./.env that names production refuses even when this shell says otherwise.
        require('dotenv').config({ quiet: true });
        const why = refusal() || refusal(dotenvFile());
        if (why) { console.error(`headroom-load: refused: ${why}`); return process.exit(2); }
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-headroom-load-'));
        const s3 = await fakeS3();
        isolate(root, s3);
        // A server module loaded before isolate() kept the real folders: then nothing may run.
        if (!require('../server/config').vod.path.startsWith(root)) { s3.server.close(); console.error('headroom-load: refused: the server config was loaded before isolation'); return process.exit(2); }
        let art;
        try {
            await require('../server/db/database').initDb();
            art = await runLoad(opts, s3);
            // Not production numbers: this database runs its queries on the same event loop as the jobs.
            art.database = globalThis.__ovMediaTestDb ? 'the test database' : 'embedded PGlite in this process';
        } finally { s3.server.close(); }
        const out = opts.out || path.join(root, 'headroom-load.json');
        fs.writeFileSync(out, `${JSON.stringify(art, null, 2)}\n`);
        if (opts.json) console.log(JSON.stringify(art));
        else {
            for (const p of art.phases) console.log(`${p.name.padEnd(18)} ${String(p.answer || (p.offload_ok ? 'ok' : 'failed')).padEnd(9)} cpu ${p.cpu_ms} ms  loop p99 ${p.loop_ms.p99} ms busy ${p.loop_busy}  per ok job ${p.cpu_ms_per_ok ?? '-'} ms cpu${p.batch_held ? `  held ${p.batch_held}, drained in ${p.drain_ms} ms` : ''}`);
            console.log(`${art.verdict}${art.failures.length ? `: ${art.failures.join('; ')}` : ''}  (${out})`);
        }
        process.exit(art.verdict === 'pass' ? 0 : 1);
    })().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = { LIMITS, hostAnswer, refusal, dotenvFile, fakeS3, isolate, runLoad, args };
