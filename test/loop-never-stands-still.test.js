'use strict';
// Media answers at once, also while a long recording is finished (2026-12-30: /api/ready unanswered three times, `SELECT 1`
// 5,136 ms by its own log on an idle database, after a 20-hour recording of 28.7 GB was finished). Over a filled copy —
// 5,000 recordings, one of 20 hours with a full timeline (36,000 segments), 50 queued heavy and 50 light jobs, and the
// work directories a 20-hour cut leaves (36,000 segment files each) — the backfills, the lazy HLS queue and the removal
// of those work directories never hold the event loop for more than 200 ms; a backfill stops at the first full queue and
// comes back to that item next run; and the loop's longest pause of the last minute is in /api/ready, logged past 1 s
// with the work that ran.
//   node --import ./test/helpers/pg-preload.mjs test/loop-never-stands-still.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const LIMIT_MS = 200;
const RECORDINGS = 5000;
const SEGMENTS = 36000;

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-loop-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
        MEDIA_UPLOAD_MIN_FREE_MB: '0', MEDIA_HLS_ENABLED: '1',
    });
    const db = require('../server/db/database');
    const config = require('../server/config');
    const queue = require('../server/jobs/queue');
    const derive = require('../server/jobs/derive');
    const loopWatch = require('../server/loop-watch');
    const warned = [];
    const { warn, log } = console;
    console.warn = (...a) => { warned.push(a.join(' ')); };
    console.log = (...a) => { if (!/^\[(Tiers|DB)\]/.test(String(a[0]))) log(...a); };
    try {
        await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
        const id = (g) => `'med_' || lpad(${g}::text, 26, '0')`;
        const made = (g) => `to_char(now() - (${RECORDINGS} - ${g}) * interval '1 hour', 'YYYY-MM-DD HH24:MI:SS')`;
        await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, visibility, lifecycle_status, mime_type, size_bytes, metadata, created_at)
            SELECT ${id('g')}, 'live', 'live', 'vod', 'public', 'ready', 'video/mp4', 1000000, '{"duration_seconds":3600}', ${made('g')}
            FROM generate_series(0, ${RECORDINGS - 1}) g`);
        await db.run(`INSERT INTO vods (app_id, title, file_path, duration_seconds, thumbnail_url, is_public, visibility, object_id, created_at, health_status)
            SELECT 'live', 'v' || g, ? || '/v' || g || '.mp4', 3600, '/t/' || g || '.jpg', 1, 'public', ${id('g')}, ${made('g')}, 'ok'
            FROM generate_series(0, ${RECORDINGS - 1}) g`, [process.env.VOD_PATH]);
        // The 20-hour recording, just ended, with its full timeline: 36,000 two-second segments.
        const big = `med_${String(RECORDINGS - 1).padStart(26, '0')}`;
        await db.run(`UPDATE media_objects SET metadata = '{"duration_seconds":72000,"managed_stream_id":7}', size_bytes = 28700000000 WHERE id = ?`, [big]);
        await db.run(`INSERT INTO media_timeline (object_id, rendition, seq, name, start_ms, end_ms, keyframe_ms, key, byte_length, sha256, durability)
            SELECT ?, 'source', g, lpad(g::text, 6, '0') || '.m4s', (g - 1) * 2000, g * 2000, (g - 1) * 2000, ? || '/source/' || g, 800000, md5(g::text) || md5(g::text), 'local'
            FROM generate_series(1, ${SEGMENTS}) g`, [big, big]);
        // 50 heavy and 50 light jobs queued: both of the tenant's lanes are full.
        for (const [type, n] of [['object.cmaf', 0], ['thumbnail.regenerate', 1000]]) {
            await db.run(`INSERT INTO media_jobs (id, app_id, object_id, job_type, status, request_hash, params, max_attempts, created_by)
                SELECT 'mjob_' || lpad((g + ${n})::text, 26, '0'), 'live', ${id('g')}, ?, 'queued', md5(? || g), '{}', 3, 'system:test'
                FROM generate_series(0, ${queue.MAX_ACTIVE_PER_TENANT - 1}) g`, [type, type]);
        }
        // What a 20-hour cut leaves: a work directory per job, one file per segment.
        const workOf = (jobId) => {
            const out = path.join(process.env.OBJECTS_PATH, '.jobs', jobId, 'out');
            fs.mkdirSync(out, { recursive: true });
            const bytes = Buffer.alloc(1024, 1);
            for (let i = 1; i <= SEGMENTS; i++) fs.writeFileSync(path.join(out, `${String(i).padStart(6, '0')}.m4s`), bytes);
            return path.dirname(out);
        };
        const finished = 'mjob_01M4RDBWXB2ANQJP3W6N1TF7ZZ';
        const swept = workOf(finished);
        const hour = (Date.now() - 2 * 3600 * 1000) / 1000;
        fs.utimesSync(swept, hour, hour);
        const cut = workOf('mjob_01M4RDBWXB2ANQJP3W6N1TF7YY');

        // Every enqueue is counted: a backfill asks once and stops when the lane is full.
        const asked = [];
        const enqueue = queue.enqueue;
        queue.enqueue = (job) => { asked.push(job.type); return enqueue(job); };

        // The meter: a timer every 10 ms; how late it fires is how long nothing else could run. The test database
        // (PGlite) runs PostgreSQL in this process: its own time is left out, as production's runs in PostgreSQL's.
        let dbDepth = 0, dbSince = 0, dbMs = 0;
        const dbTime = () => dbMs + (dbDepth ? performance.now() - dbSince : 0);
        if (process.env.MEDIA_TEST_STORE !== 'pg') {
            const { PGlite } = require('@electric-sql/pglite');
            for (const k of ['query', 'exec']) {
                const f = PGlite.prototype[k];
                PGlite.prototype[k] = async function (...a) {
                    if (!dbDepth++) dbSince = performance.now();
                    try { return await f.apply(this, a); } finally { if (!--dbDepth) dbMs += performance.now() - dbSince; }
                };
            }
        }
        let longest = { ms: 0, step: null };
        const steps = [];
        const measure = async (step, fn) => {
            steps.push([step, 0]);
            let last = performance.now(), lastDb = dbTime();
            const beat = setInterval(() => {
                const now = performance.now(), inDb = dbTime();
                const ms = Math.round(now - last - 10 - (inDb - lastDb));
                if (ms > longest.ms) longest = { ms, step };
                steps[steps.length - 1][1] = Math.max(steps[steps.length - 1][1], ms);
                last = now; lastDb = inDb;
            }, 10);
            try { return await fn(); } finally {
                await new Promise((r) => setTimeout(r, 20));
                clearInterval(beat);
            }
        };

        const previews = await measure('preview backfill', () => require('../server/jobs/preview').sweepMissing({ minAgeMs: 0 }));
        assert.strictEqual(previews.queued, 0);
        assert.strictEqual(asked.filter((t) => t === 'preview.make').length, 1, 'the preview backfill asks once, then stops at the full queue');
        const cursor = Number(await db.getSetting('preview_backfill.cursor.vod.live'));
        const top = Number((await db.get('SELECT MAX(id) AS id FROM vods')).id);
        assert.strictEqual(cursor, top + 1, 'and the item it was refused comes first next run');

        await measure('thumbnail backfill', () => require('../server/jobs/thumbnail').sweepMissing({ minAgeMs: 0 }));
        assert.ok(asked.filter((t) => t === 'thumbnail.regenerate').length <= 1, 'the thumbnail backfill asks at most once into a full queue');

        await measure('enrichment backfill', () => require('../server/jobs/enrich-backfill').sweep({ batch: 4 }));
        await measure('enrichment catch-up', () => require('../server/jobs/enrich-backfill').sweepReady({ batch: 4 }));
        // full-lane: the backfill's refusal marks the tenant's heavy lane full (work-machine.js noteFull), shared by
        // every sweep and lazy queue in this process: the catch-up after it asks nothing for that tenant.
        const machine = require('../server/jobs/work-machine');
        assert.strictEqual(asked.filter((t) => t === 'object.sprite').length, 1, 'the enrichment asks once, the catch-up after it not at all');
        assert.deepStrictEqual([machine.status().reason, machine.status().full], ['queue_full', ['live']]);

        const hls = require('../server/objects/hls');
        const model = require('../server/objects/model');
        const played = await measure('HLS of the 20-hour recording', async () => hls.discoveryForObject(await model.getObject(big)));
        assert.ok(played && played.hls_url, 'the 20-hour recording plays');
        await measure('lazy HLS of 200 recordings', async () => { for (let g = 100; g < 300; g++) await hls.discovery(`med_${String(g).padStart(26, '0')}`); });
        assert.strictEqual(asked.filter((t) => t === 'object.cmaf').length, 0, 'the lazy cuts ask nothing: the lane is known full');
        // The control, from a fresh state (nothing known yet): the first lazy cut asks and is refused, the rest do not.
        machine._reset();
        await measure('lazy HLS of 200 recordings, nothing known', async () => { for (let g = 300; g < 500; g++) await hls.discovery(`med_${String(g).padStart(26, '0')}`); });
        assert.strictEqual(asked.filter((t) => t === 'object.cmaf').length, 1, 'from a fresh state the lazy cuts ask once while the heavy lane is full');
        assert.strictEqual(warned.filter((w) => /\[HLS\] Queue failed/.test(w)).length, 0, 'no refusal per object in the log');
        // The tenant recovers (its heavy lane has room again): the next look says so and a lazy read queues again.
        await db.run("UPDATE media_jobs SET status = 'cancelled', finished_at = ov_now() WHERE job_type = 'object.cmaf' AND created_by = 'system:test'");
        assert.strictEqual((await machine.check({ force: true })).away, false, 'back once the lane has room');
        const again = `med_${String(500).padStart(26, '0')}`;
        await hls.discovery(again);
        assert.strictEqual(asked.filter((t) => t === 'object.cmaf').length, 2, 'the recovered tenant is asked again');
        assert.ok(await db.get("SELECT 1 AS x FROM media_jobs WHERE object_id = ? AND job_type = 'object.cmaf' AND status = 'queued'", [again]), 'and its cut is queued');

        await measure('removing a finished cut', async () => {
            const removal = derive.cleanupWork(path.basename(cut));
            assert.strictEqual(fs.existsSync(cut), false, 'the job path is free at once');
            await removal;
        });
        await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, request_hash, params, created_by) VALUES (?, 'live', 'object.cmaf', 'failed', 'x', '{}', 'system:test')`, [finished]);
        const sweep = await measure('work directory sweep', () => derive.sweepWork());
        assert.deepStrictEqual(sweep.removed, [finished]);
        assert.strictEqual(sweep.bytes, SEGMENTS * 1024);
        const aside = path.join(process.env.OBJECTS_PATH, '.jobs-gone');
        assert.deepStrictEqual(fs.existsSync(aside) ? fs.readdirSync(aside) : [], [], 'nothing is left aside');
        queue.enqueue = enqueue;

        log(`  longest pause per step: ${steps.map(([n, ms]) => `${n} ${ms} ms`).join(', ')}`);
        assert.ok(longest.ms <= LIMIT_MS, `the event loop stood still ${longest.ms} ms during ${longest.step} (at most ${LIMIT_MS})`);
        log('✅ backfills, lazy cuts and work directory removal over the filled copy: no pause past 200 ms');

        // ── The longest pause of the last minute, in /api/ready, and a log line past one second naming the work ──
        loopWatch.start();
        await new Promise((r) => setTimeout(r, 250));
        await loopWatch.during('object.cmaf mjob_TEST', async () => {
            await new Promise((r) => setTimeout(r, 20));
            const until = Date.now() + 1100;
            while (Date.now() < until) { /* stand still */ }
        });
        await new Promise((r) => setTimeout(r, 250));
        const body = await require('../server/observability').createMediaReadiness({
            release: 'x', db, config, auth: { jwksLoaded: () => true }, recorder: { activeCount: () => 0 },
            events: { status: () => ({ enabled: false }) }, remote: { configured: () => false },
        }).run();
        loopWatch.stop();
        assert.ok(body.event_loop.longest_pause_ms_1m >= 1000, JSON.stringify(body.event_loop));
        assert.deepStrictEqual(body.event_loop.during, ['object.cmaf mjob_TEST']);
        assert.ok(Date.parse(body.event_loop.at) <= Date.now());
        assert.ok(warned.some((w) => /^\[Loop\] the event loop stood still \d{4,} ms, during: object\.cmaf mjob_TEST$/.test(w)), warned.join('\n'));
        const later = loopWatch.status(Date.now() + 61 * 1000);
        assert.deepStrictEqual([later.longest_pause_ms_1m, later.at], [null, null], 'a minute later it is gone (stopped: unknown)');
        log('✅ /api/ready names the longest pause of the last minute; past one second it is logged with the job that ran');
    } finally {
        console.warn = warn;
        console.log = log;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    await db.close();
})().catch((e) => { console.error(e); process.exit(1); });
