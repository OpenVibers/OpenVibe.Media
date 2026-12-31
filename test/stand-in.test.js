'use strict';
// While no work machine takes the heavy jobs, this server makes the hover pictures of new recordings itself
// (server/jobs/stand-in.js). Over the real job table, with a fake clock, a fake headroom and a fake machine state: only
// the newest public or unlisted recording's own hover pictures, one at a time, only on the host's "run", paced to a
// quarter of one core; stopped at once when the headroom says defer or a machine comes back, the job put back as it
// was and no half work kept; a finished one is never the machine's again, and never counted as a machine. Then once
// with a real short file and ffmpeg: nice 19, the idle disk class, one thread, key frames only.
//   node --import ./test/helpers/pg-preload.mjs test/stand-in.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// A run that never stops leaves a promise nobody settles: the event loop drains and node would exit 0 before the last
// check. That is a failure, never a pass.
let completed = false;
process.on('exit', (code) => { if (!completed && code === 0) { console.error('stand-in test: ended before its last check (a run that never stopped?)'); process.exitCode = 1; } });

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-stand-in-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        OBJECTS_PATH: dir('objects'), MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_INVARIANT_SCAN_HOURS: '0',
        MEDIA_JOBS_ENABLED: '0', MEDIA_UPLOAD_MIN_FREE_MB: '0',
    });
    if (!globalThis.__ovMediaTestDb) await import('./helpers/pg-preload.mjs');
    const db = require('../server/db/database');
    const config = require('../server/config');
    const model = require('../server/objects/model');
    const queue = require('../server/jobs/queue');
    require('../server/jobs/types');
    const machine = require('../server/jobs/work-machine');
    const d = require('../server/jobs/derive');
    const standIn = require('../server/jobs/stand-in');
    const lines = [];
    const log = console.log, warn = console.warn;
    console.log = (...a) => { const s = a.join(' '); if (s.includes('stand-in')) lines.push(s); else log(...a); };
    console.warn = (...a) => { const s = a.join(' '); if (s.includes('stand-in')) lines.push(s); else warn(...a); };
    try {
        assert.strictEqual(config.jobs.standIn, true, 'on from the start');
        assert.deepStrictEqual([config.jobs.standInMaxHours, config.jobs.standInCpuShare], [8, 0.25]);
        await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
        const T0 = Date.now();
        const at = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
        const file = path.join(process.env.VOD_PATH, 'rec.mp4');
        fs.writeFileSync(file, 'not read by the fake runs');
        const mk = async (name, { hoursAgo = 1, visibility = 'public', kind = 'vod', seconds = 600, local = true } = {}) => {
            const id = await model.createObject({ app_id: 'live', kind, mime_type: 'video/mp4', lifecycle_status: 'ready', visibility,
                size_bytes: 1000, metadata: { title: name, duration_seconds: seconds }, created_at: at(T0 - hoursAgo * 3600 * 1000) });
            if (local) await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: 1000, verified: true });
            return id;
        };
        const job = async (type, objectId, createdBy) => (await queue.enqueue({ appId: 'live', type, objectId, params: {}, idempotencyKey: `${type}:${objectId}:${createdBy}`, createdBy })).job.id;

        const pub = await mk('public, 1 h old', { hoursAgo: 1 });
        const unl = await mk('unlisted, 30 min old', { hoursAgo: 0.5, visibility: 'unlisted' });
        const pubPics = await job('object.sprite', pub, 'system:enrich-live');
        const unlPics = await job('object.sprite', unl, 'system:enrich-new');
        const pubCut = await job('object.cmaf', unl, 'system:timeline');   // a lower size or a cut: never here
        await job('object.sprite', await mk('private', { hoursAgo: 0.1, visibility: 'private' }), 'system:enrich-new');
        await job('object.sprite', await mk('20 hours long', { hoursAgo: 0.1, seconds: 20 * 3600 }), 'system:enrich-live');
        await job('object.sprite', await mk('length unknown', { hoursAgo: 0.1, seconds: 0 }), 'system:enrich-live');
        await job('object.sprite', await mk('only in B2', { hoursAgo: 0.1, local: false }), 'system:enrich-new');
        await job('object.sprite', await mk('a clip', { hoursAgo: 0.1, kind: 'clip' }), 'system:enrich-new');
        await job('object.sprite', await mk('two days old', { hoursAgo: 48 }), 'system:enrich-new');
        await job('object.sprite', await mk('the old backfill', { hoursAgo: 0.1 }), 'system:enrich-backfill');

        // ── The fakes: a clock, its sleep, the host's answer, the machine's state and a sprite run ──
        let now = T0;
        const sleeps = [];
        let answer = { gate: 'on', batch: 'run', reasons: [] };
        let idle = false;
        let machineTook = false;
        let run = null;
        // One ffmpeg run of `ms` as previews.js ff() does it: wait for the share, run, count.
        const ffmpegRun = async (ctx, ms) => { await ctx.standIn.pace(ctx.signal); now += ms; ctx.standIn.spent(ms); };
        standIn._reset({
            now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; },
            headroom: async () => answer, idle: () => idle, taken: async () => machineTook,
            run: (j, ctx) => run(j, ctx),
        });
        const finish = async () => { const c = standIn._current(); if (c) await c.done; };

        // ── Nothing while a machine takes jobs, without the host's answer, or while it says defer ──
        assert.strictEqual(await standIn.tick(), null, 'a machine takes jobs: nothing here');
        idle = true;
        answer = { gate: 'off', batch: 'run', reasons: [] };
        assert.strictEqual(await standIn.tick(), null, 'no headroom answer from the host: nothing here');
        assert.ok(lines.some((l) => l.includes('no headroom answer from the host')), lines.join('\n'));
        answer = { gate: 'on', batch: 'defer', reasons: ['load 3.1 over 2.0'] };
        assert.strictEqual(await standIn.tick(), null, 'the host says defer: nothing here');
        config.jobs.standIn = false;
        answer = { gate: 'on', batch: 'run', reasons: [] };
        assert.strictEqual(await standIn.tick(), null, 'the setting off: nothing here');
        config.jobs.standIn = true;
        assert.strictEqual((await standIn.pick()).id, unlPics, 'the newest public or unlisted recording first');
        console.log('✅ only while no machine takes jobs and the host says run; the newest new recording first');

        // ── It makes one, paced to a quarter of one core, and the machine never makes it again ──
        let seen = null;
        run = async (j, ctx) => {
            seen = { j, standIn: !!ctx.standIn };
            await ffmpegRun(ctx, 1000);   // 1 s of ffmpeg: the next run waits until 1 s is a quarter of the time
            await ffmpegRun(ctx, 1000);
            return { source_id: j.object_id, method: 'sprite', object_id: 'mobj_sheet' };
        };
        assert.strictEqual(await standIn.tick(), unlPics);
        assert.strictEqual(await standIn.tick(), null, 'one at a time');
        await finish();
        assert.deepStrictEqual(seen, { j: seen.j, standIn: true });
        assert.deepStrictEqual(sleeps, [3000], 'after 1 s of ffmpeg the second run waits 3 s: 1 of 4 s');
        const made = await queue.get(unlPics);
        assert.deepStrictEqual([made.status, made.decided_by, JSON.parse(made.result).made_here], ['succeeded', 'system:stand-in', true]);
        assert.strictEqual(await standIn.tick(), null, 'it rests after the job until 2 s of ffmpeg are a quarter of the time');
        assert.ok(standIn.status().rest_until, 'the rest is in its status');
        assert.strictEqual(await machine.takenSince(T0 - 60000), false, 'a job made here is never counted as a machine');
        const heavy = queue.typesInLane('heavy');
        const claimed = [];
        for (let r; (r = await queue.claim(heavy, { leaseS: 30 }));) claimed.push(r.id);
        assert.ok(claimed.includes(pubCut) && !claimed.includes(unlPics), 'the machine takes the rest, never what was made here');
        await db.run("UPDATE media_jobs SET status = 'queued', lease_until = NULL, lease_token = NULL, started_at = NULL, worked_at = NULL, attempts = 0 WHERE id IN (" + claimed.map(() => '?').join(', ') + ')', claimed);
        console.log('✅ one made here, a quarter of one core, never made again by the machine');

        // ── Stopped at once when the headroom says defer: put back as it was, no half work kept ──
        now += 10000;
        const halfWay = async (j, ctx) => {
            await ffmpegRun(ctx, 500);
            fs.writeFileSync(path.join(d.workDir(j.id), 'f0000.jpg'), 'half');
            await ctx.saveCheckpoint({ sprite_sheets: [] });
            await new Promise((resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }));
        };
        run = halfWay;
        assert.strictEqual(await standIn.tick(), pubPics);
        await new Promise((r) => setTimeout(r, 50));
        assert.strictEqual((await queue.get(pubPics)).decided_by, 'system:stand-in');
        await standIn._current().watch();
        assert.ok(standIn._current(), 'still running while the host says run and no machine takes a job');
        answer = { gate: 'on', batch: 'defer', reasons: ['disk busy'] };
        await standIn._current().watch();
        await finish();
        const back = await queue.get(pubPics);
        assert.deepStrictEqual([back.status, back.started_at, back.worked_at, back.decided_by, back.checkpoint, Number(back.attempts), back.run_after],
            ['queued', null, null, null, null, 0, null], 'queued again exactly as it was');
        assert.ok(!fs.existsSync(path.join(process.env.OBJECTS_PATH, '.jobs', pubPics)), 'its half work is gone');
        assert.strictEqual(await machine.takenSince(T0 - 60000), false, 'a run stopped here is not a machine either');
        assert.ok(lines.some((l) => l.includes('stand-in stopped (the host has no headroom)')), lines.join('\n'));
        console.log('✅ stopped at once on defer: queued again as it was, nothing half kept');

        // ── … and when a machine takes jobs again ──
        answer = { gate: 'on', batch: 'run', reasons: [] };
        now += 60000;
        assert.strictEqual(await standIn.tick(), pubPics);
        await new Promise((r) => setTimeout(r, 50));
        machineTook = true;
        await standIn._current().watch();
        await finish();
        assert.deepStrictEqual([(await queue.get(pubPics)).status, (await queue.get(pubPics)).started_at], ['queued', null]);
        assert.ok(lines.some((l) => l.includes('a work machine takes jobs again')));
        machineTook = false;
        console.log('✅ stopped at once when a machine comes back');

        // ── A failure here leaves it to the machine ──
        now += 60000;
        run = async () => { throw new Error('ffmpeg exited 1'); };
        assert.strictEqual(await standIn.tick(), pubPics);
        await finish();
        assert.deepStrictEqual([(await queue.get(pubPics)).status, (await queue.get(pubPics)).error], ['queued', null]);
        now += 60000;
        assert.strictEqual(await standIn.tick(), null, 'not tried here again while the machine is away');
        idle = false;
        await standIn.tick();
        idle = true;
        assert.strictEqual((await standIn.pick()).id, pubPics, 'after the machine was there it may be tried again');

        // A run a restart interrupted: the machine's claim clears the stand-in's mark.
        await db.run("UPDATE media_jobs SET decided_by = 'system:stand-in', started_at = ov_now() WHERE id = ?", [pubPics]);
        assert.strictEqual(await standIn.pick(), null, 'a job once started is the machine\'s');
        const r = await queue.claim([], { id: pubPics, leaseS: 30 });
        assert.strictEqual(r.decided_by, null, "the machine's claim is the machine's");
        await db.run("UPDATE media_jobs SET status = 'succeeded', lease_token = NULL, finished_at = ov_now() WHERE id = ?", [pubPics]);
        console.log('✅ a failure is left to the machine; an interrupted run is the machine\'s');

        // ── A page of too long or unknown ones never hides an older one it may take ──
        const older = await job('object.sprite', await mk('ten minutes, 3 h old', { hoursAgo: 3 }), 'system:enrich-new');
        for (let i = 0; i < 50; i++) await job('object.sprite', await mk(`length unknown ${i}`, { hoursAgo: 0.2, seconds: 0 }), 'system:enrich-new');
        assert.strictEqual((await standIn.pick()).id, older, 'past fifty newer ones of unknown length');
        console.log('✅ fifty newer ones it may not take do not hide an older one');

        // ── Stopped while its sheets are adopted: the adopted sheets stay the job's, and the next run reuses them ──
        now += 60000;
        const sheets = { sprite_sheets: [{ object_id: 'mobj_sheet_two', first: 60, count: 60 }] };
        run = async (j, ctx) => {
            ctx.standIn.finishing = true;
            await ctx.saveCheckpoint(sheets);
            await new Promise((resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }));
        };
        assert.strictEqual(await standIn.tick(), older);
        await new Promise((r) => setTimeout(r, 50));
        standIn.stop();
        await finish();
        const kept = await queue.get(older);
        assert.deepStrictEqual([kept.status, kept.started_at, JSON.parse(kept.checkpoint)], ['queued', null, sheets], 'queued again with the sheets it adopted');
        let resumed = null;
        run = async (j, ctx) => { resumed = ctx.checkpoint; return { source_id: j.object_id, method: 'sprite', object_id: 'mobj_sheet_one' }; };
        now += 60000;
        assert.strictEqual(await standIn.tick(), older);
        await finish();
        assert.deepStrictEqual(resumed, sheets, 'the next run starts from the sheets already adopted');
        console.log('✅ stopped while adopting: the adopted sheets are kept and reused');

        // ── An owner's cancel that comes while the run fails is a cancel, never queued again ──
        now += 60000;
        const toCancel = await job('object.sprite', await mk('cancelled by its owner', { hoursAgo: 0.1 }), 'system:enrich-new');
        let go;
        const gate = new Promise((r) => { go = r; });
        run = async () => { await gate; throw new Error('ffmpeg exited 1'); };
        assert.strictEqual(await standIn.tick(), toCancel);
        await new Promise((r) => setTimeout(r, 50));
        assert.ok((await queue.cancel(toCancel, { by: 'usr_owner' })).pending);
        go();
        await finish();
        assert.strictEqual((await queue.get(toCancel)).status, 'cancelled', "the owner's cancel stands");
        console.log("✅ an owner's cancel that comes while it fails stands");

        // ── A run that hangs ends at the type's own deadline and is left to the machine ──
        now += 60000;
        const hangs = await job('object.sprite', await mk('a read that never answers', { hoursAgo: 0.09 }), 'system:enrich-new');
        const untilAborted = async (j, ctx) => { await new Promise((resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true })); };
        run = untilAborted;
        assert.strictEqual(await standIn.tick(), hangs);
        await new Promise((r) => setTimeout(r, 50));
        await standIn._current().watch();
        assert.ok(standIn._current(), 'still running inside its deadline');
        now += queue.typeSpec('object.sprite').timeoutMs;
        await standIn._current().watch();
        await finish();
        assert.deepStrictEqual([(await queue.get(hangs)).status, (await queue.get(hangs)).started_at], ['queued', null]);
        assert.notStrictEqual((await standIn.pick() || {}).id, hangs, 'left to the machine');
        assert.ok(lines.some((l) => l.includes('left to the work machine: timed out')), lines.join('\n'));
        console.log("✅ a hung run ends at the type's deadline and is left to the machine");

        // ── Made private or deleted while it runs: it stops and the job goes back ──
        for (const [i, change] of [["visibility = 'private'"], ['deleted_at = ov_now()']].entries()) {
            now += 60000;
            const rec = await mk(`changed while it runs ${i}`, { hoursAgo: 0.08 - i * 0.01 });
            const pics = await job('object.sprite', rec, 'system:enrich-new');
            run = untilAborted;
            assert.strictEqual(await standIn.tick(), pics);
            await new Promise((r) => setTimeout(r, 50));
            await db.run(`UPDATE media_objects SET ${change} WHERE id = ?`, [rec]);
            await standIn._current().watch();
            await finish();
            assert.deepStrictEqual([(await queue.get(pics)).status, (await queue.get(pics)).started_at], ['queued', null], change);
        }
        assert.ok(lines.some((l) => l.includes('stand-in stopped (its recording is private or gone)')), lines.join('\n'));
        console.log('✅ made private or deleted while it runs: stopped and put back');

        // ── Its own claim is not a machine's return: the real look, with the only due job held here ──
        // Before: the claim took the only due job out of the queue, the next look found nothing due and said "work
        // machine back" (no machine anywhere), and the run here was stopped as "a work machine takes jobs again".
        // A clean queue: the sections above end, and their pretend machine's work is an hour old.
        await db.run("UPDATE media_jobs SET status = 'cancelled', cancel_requested = 0, lease_until = NULL, lease_token = NULL, worked_at = NULL, started_at = NULL, finished_at = ?",
            [at(Date.now() - 3600 * 1000)]);
        const only = await job('object.sprite', await mk('the only due job', { hoursAgo: 0.05 }), 'system:enrich-new');
        // Queued 11 min ago; the clock is the database's own (a lease is compared with it).
        await db.run('UPDATE media_jobs SET created_at = ? WHERE id = ?', [at(Date.now() - machine.NO_TAKER_MS - 60000), only]);
        let clock = Date.now();
        machine._reset({ now: () => clock });
        await machine.check({ force: true });
        assert.deepStrictEqual([machine.status().away, machine.idle()], [true, true], 'one job due for 11 min, no machine: away');
        standIn._reset({ now: () => clock, sleep: async (ms) => { clock += ms; }, headroom: async () => answer, run: untilAborted });
        assert.strictEqual(await standIn.tick(), only);
        await new Promise((r) => setTimeout(r, 50));
        clock = Date.now();
        await machine.check({ force: true });
        assert.deepStrictEqual([machine.status().away, machine.idle()], [true, true], 'the job held here still waits for a machine');
        await standIn._current().watch();
        assert.ok(standIn._current(), 'its own claim does not stop its run');
        assert.ok(!lines.some((l) => l.includes(`stopped (a work machine takes jobs again): ${only}`)), lines.join('\n'));
        standIn._current().abort('the test ends', true);
        await finish();
        machine._reset();
        console.log('✅ its own claim of the only due job is not a machine coming back');

        // ── Changed between its pick and its claim: a machine started it and put it back for a retry ──
        // Before: the claim by id asked only for 'queued', so the stand-in took a job the machine had started, hid that
        // attempt behind its own mark, and its put-back erased the attempt and the machine's retry wait.
        await db.run("UPDATE media_jobs SET status = 'cancelled', lease_until = NULL, lease_token = NULL WHERE status IN ('queued', 'running')");
        const raced = await job('object.sprite', await mk('a machine took it meanwhile', { hoursAgo: 0.01 }), 'system:enrich-new');
        standIn._reset({ now: () => Date.now(), sleep: async () => {}, headroom: async () => answer, idle: () => true, taken: async () => false, run: untilAborted });
        const realClaim = queue.claim;
        queue.claim = async (types, opts) => {
            const m = await realClaim([], { id: opts.id, leaseS: 30 });   // the machine, between pick() and the claim
            await queue.fail(m.id, { message: 'the machine could not read it', retryInS: 600, token: m.lease_token });
            return realClaim(types, opts);
        };
        let tookRaced;
        try { tookRaced = await standIn.tick(); } finally { queue.claim = realClaim; }
        if (standIn._current()) { standIn._current().abort('the test ends', true); await finish(); }
        assert.strictEqual(tookRaced, null, 'a job a machine started is never taken here');
        const machines = await queue.get(raced);
        assert.deepStrictEqual([machines.status, !!machines.started_at, !!machines.run_after, machines.decided_by, Number(machines.attempts)],
            ['queued', true, true, null, 1], "the machine's attempt and its retry wait stay");
        console.log('✅ a job a machine started between the pick and the claim is left to it');

        // ── cancel-before-putBack: the owner cancels after the run failed and after it read no cancel, before the put-back ──
        // Before: the put-back did not look again, so the job went back to the queue (retrying) with cancel_requested = 1.
        const evs = require('../server/events');
        const realRecord = evs.recordJob;
        const said = [];
        evs.recordJob = async (t, j) => { said.push([j.id, t]); return realRecord(t, j); };
        const freshStandIn = () => standIn._reset({ now: () => Date.now(), sleep: async () => {}, headroom: async () => answer, idle: () => true, taken: async () => false, run: (j, ctx) => run(j, ctx) });
        const clean = () => db.run("UPDATE media_jobs SET status = 'cancelled', lease_until = NULL, lease_token = NULL WHERE status IN ('queued', 'running')");
        const realPutBack = queue.putBack;
        try {
            for (const [i, ownerCancels] of [true, false].entries()) {
                await clean();
                const late = await job('object.sprite', await mk(`cancelled at the put-back ${i}`, { hoursAgo: 0.01 }), 'system:enrich-new');
                freshStandIn();
                run = async () => { throw new Error('ffmpeg exited 1'); };
                queue.putBack = async (id, opts) => {
                    if (ownerCancels) assert.ok((await queue.cancel(id, { by: 'usr_owner' })).pending, 'still running when the owner cancels');
                    return realPutBack(id, opts);
                };
                assert.strictEqual(await standIn.tick(), late);
                await finish();
                queue.putBack = realPutBack;
                const row = await queue.get(late);
                const mine = said.filter(([id]) => id === late).map(([, t]) => t);
                if (ownerCancels) {
                    assert.deepStrictEqual([row.status, row.error_code], ['cancelled', 'cancelled'], 'a cancel at the put-back is a cancel');
                    assert.deepStrictEqual(mine.slice(-1), ['cancelled'], `its event: ${mine}`);
                } else {
                    assert.deepStrictEqual([row.status, Number(row.cancel_requested), row.started_at], ['queued', 0, null], 'no cancel: put back as it was');
                    assert.deepStrictEqual(mine.slice(-1), ['retrying']);
                }
            }
            // The owner's cancel read the job running, and the holder put it back before the flag was written: the flag
            // would sit on a queued job. Before: { pending } and a queued job with cancel_requested = 1.
            await clean();
            const passed = await job('object.sprite', await mk('put back under the cancel', { hoursAgo: 0.01 }), 'system:enrich-new');
            const held = await queue.claim([], { id: passed, leaseS: 30, by: 'system:stand-in', fresh: true });
            const realRun = db.run;
            let once = true;
            db.run = async (sql, params) => {
                if (once && /SET cancel_requested = 1/.test(sql)) { once = false; await realPutBack(passed, { token: held.lease_token }); }
                return realRun(sql, params);
            };
            let answered;
            try { answered = await queue.cancel(passed, { by: 'usr_owner' }); } finally { db.run = realRun; }
            assert.ok(!once, 'the race was played');
            const after = await queue.get(passed);
            assert.deepStrictEqual([after.status, answered.pending || false], ['cancelled', false], "the owner's cancel stands after a put-back");
            // The worker's twin: its retry decides the same way under the row lock.
            await clean();
            const twin = await job('object.sprite', await mk('worker retry under the cancel', { hoursAgo: 0.01 }), 'system:enrich-new');
            const wHeld = await queue.claim([], { id: twin, leaseS: 30 });
            assert.ok((await queue.cancel(twin, { by: 'usr_owner' })).pending);
            await queue.fail(twin, { message: 'ffmpeg exited 1', retryInS: 60, token: wHeld.lease_token });
            assert.strictEqual((await queue.get(twin)).status, 'cancelled', "the worker's retry after a cancel is a cancel");
        } finally { queue.putBack = realPutBack; evs.recordJob = realRecord; }
        console.log("✅ an owner's cancel up to the put-back itself stands; no cancel: put back as it was");

        // ── stop-during-headroom: the service stops while a look waits for the host's answer, or for its claim ──
        // Before: the look went on, claimed and started a run after the stop.
        for (const where of ['headroom', 'claim', null]) {
            await clean();
            const pics = await job('object.sprite', await mk(`stopped during the ${where || 'nothing'}`, { hoursAgo: 0.01 }), 'system:enrich-new');
            let starts = 0;
            let release;
            const answered = new Promise((r) => { release = r; });
            standIn._reset({ now: () => Date.now(), sleep: async () => {}, idle: () => true, taken: async () => false,
                headroom: async () => { if (where === 'headroom') await answered; return answer; },
                run: async (j, ctx) => { starts++; await untilAborted(j, ctx); } });
            const realClaim2 = queue.claim;
            if (where === 'claim') queue.claim = async (types, opts) => { const r = await realClaim2(types, opts); standIn.stop(); return r; };
            let took;
            try {
                const look = standIn.tick();
                if (where === 'headroom') { standIn.stop(); release(); }
                took = await look;
            } finally { queue.claim = realClaim2; }
            const row = await queue.get(pics);
            if (where) {
                assert.deepStrictEqual([took, starts, standIn._current()], [null, 0, null], `stopped during the ${where}: nothing starts`);
                assert.deepStrictEqual([row.status, row.started_at, row.decided_by, Number(row.attempts)], ['queued', null, null, 0], `stopped during the ${where}: the job as it was`);
            } else {
                assert.strictEqual(took, pics);
                await new Promise((r) => setImmediate(r));
                assert.strictEqual(starts, 1, 'no stop: one start');
                standIn._current().abort('the test ends', true);
                await finish();
            }
        }
        console.log('✅ the service stops during a look: nothing is claimed or started after it');

        // ── stop-during-resume-claim: the job already holds adopted sheets and the service stops at its claim ──
        // Before: the pre-start put-back cleared the checkpoint, so the next run made sheet 2 again.
        {
            await clean();
            const sheets = { sprite_sheets: [{ object_id: 'mobj_sheet_two', first: 60, count: 60 }] };
            const resumeJob = await job('object.sprite', await mk('stopped at the claim of a resumed job', { hoursAgo: 0.01 }), 'system:enrich-new');
            await queue.saveCheckpoint(resumeJob, sheets);
            let starts2 = 0;
            standIn._reset({ now: () => Date.now(), sleep: async () => {}, idle: () => true, taken: async () => false, headroom: async () => answer,
                run: async (j, ctx) => { starts2++; await untilAborted(j, ctx); } });
            const realClaim3 = queue.claim;
            queue.claim = async (types, opts) => { const r = await realClaim3(types, opts); standIn.stop(); return r; };
            let took2;
            try { took2 = await standIn.tick(); } finally { queue.claim = realClaim3; }
            const back = await queue.get(resumeJob);
            assert.deepStrictEqual([took2, starts2, back.status, back.started_at, Number(back.attempts), JSON.parse(back.checkpoint)], [null, 0, 'queued', null, 0, sheets],
                'stopped at the claim: no start, the sheets it already held are kept');
            // The service runs again: the next run receives the same sheets.
            standIn._reset({ now: () => Date.now(), sleep: async () => {}, idle: () => true, taken: async () => false, headroom: async () => answer,
                run: async (j, ctx) => { starts2++; got = ctx.checkpoint; await untilAborted(j, ctx); } });
            let got = null;
            assert.strictEqual(await standIn.tick(), resumeJob);
            await new Promise((r) => setImmediate(r));
            assert.deepStrictEqual(got, sheets, 'the next run starts from the sheets already adopted');
            standIn._current().abort('the test ends', true);
            await finish();
            // Control: a job that had no checkpoint stays without one.
            await clean();
            const plain = await job('object.sprite', await mk('stopped at the claim, nothing adopted', { hoursAgo: 0.01 }), 'system:enrich-new');
            queue.claim = async (types, opts) => { const r = await realClaim3(types, opts); standIn.stop(); return r; };
            try { await standIn.tick(); } finally { queue.claim = realClaim3; }
            assert.strictEqual((await queue.get(plain)).checkpoint, null, 'no checkpoint before, none after');
        }
        console.log('✅ stopped at the claim of a resumed job: the adopted sheets are kept');

        // ── stale-local: a local row whose file is gone, with a readable R2 copy: never a remote read here ──
        // Before: the pick went by the location row only, and the run took the router's next candidate, a presigned R2 link.
        await clean();
        const vodStorage = require('../server/vod/vod-storage');
        const router = require('../server/placement/router');
        const realPresign = vodStorage.presignGet, realRoute = router.route;
        const presigned = [];
        vodStorage.presignGet = async (provider, key) => { presigned.push(`${provider}:${key}`); return path.join(tmp, 'no-such-remote.mp4'); };
        router.route = async ({ locations }) => ({ candidates: [...locations.filter((l) => l.provider === 'local'), { provider: 'r2', key: 'vods/stale.mp4', state: 'present' }] });
        try {
            const goneFile = path.join(process.env.VOD_PATH, 'gone.mp4');
            const stale = await model.createObject({ app_id: 'live', kind: 'vod', mime_type: 'video/mp4', lifecycle_status: 'ready', visibility: 'public',
                size_bytes: 1000, metadata: { title: 'stale local row', duration_seconds: 30 }, created_at: at(T0 - 0.01 * 3600 * 1000) });
            await model.upsertLocation(stale, { provider: 'local', key: goneFile, state: 'present', size_bytes: 1000, verified: true });
            await model.upsertLocation(stale, { provider: 'r2', key: 'vods/stale.mp4', state: 'present', size_bytes: 1000, verified: true });
            const stalePics = (await queue.enqueue({ appId: 'live', type: 'object.sprite', objectId: stale, params: require('../server/jobs/previews').sprite.validate({ obj: await model.getObject(stale), params: {} }), createdBy: 'system:enrich-new' })).job.id;
            standIn._reset({ now: () => Date.now(), sleep: async () => {}, headroom: async () => answer, idle: () => true, taken: async () => false, run: untilAborted });
            assert.strictEqual(await standIn.pick(), null, 'a local row without its file: not taken here');
            // The file is there at the pick and gone at the run (offloaded meanwhile): the run reads nothing remote.
            fs.writeFileSync(goneFile, 'there at the pick');
            assert.strictEqual((await standIn.pick()).id, stalePics, 'a real local file: taken here');
            standIn._reset({ now: () => Date.now(), sleep: async () => {}, headroom: async () => answer, idle: () => true, taken: async () => false,
                run: (j, ctx) => { fs.unlinkSync(goneFile); return require('../server/jobs/previews').sprite.run(j, ctx); } });
            assert.strictEqual(await standIn.tick(), stalePics);
            await finish();
            assert.deepStrictEqual(presigned, [], 'no remote link made here');
            const row = await queue.get(stalePics);
            assert.deepStrictEqual([row.status, row.started_at], ['queued', null], 'put back for the machine');
            assert.notStrictEqual((await standIn.pick() || {}).id, stalePics, 'left to the machine');
            assert.ok(lines.some((l) => l.includes(`${stale} is left to the work machine: The source bytes are not on this disk`)), lines.join('\n'));
        } finally { vodStorage.presignGet = realPresign; router.route = realRoute; }
        console.log('✅ a stale local row with an R2 copy: nothing remote is read here, the job is the machine\'s');

        // ── The documented limits: 0 hours is 0 (nothing made here), a share under 0.05 is 0.05 ──
        const limits = spawnSync(process.execPath, ['-e', "const c = require('./server/config').jobs; process.stdout.write(JSON.stringify([c.standInMaxHours, c.standInCpuShare]))"],
            { cwd: path.join(__dirname, '..'), env: { ...process.env, MEDIA_STAND_IN_MAX_HOURS: '0', MEDIA_STAND_IN_CPU_SHARE: '0' }, encoding: 'utf8' });
        assert.deepStrictEqual(JSON.parse(limits.stdout), [0, 0.05], String(limits.stderr));
        console.log('✅ MEDIA_STAND_IN_MAX_HOURS=0 is 0 and a share of 0 is the floor');

        // ── A real short recording: nice 19, idle disk class, one thread, key frames only ──
        if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('stand-in real file: skipped (ffmpeg not found)'); completed = true; return; }
        const real = path.join(process.env.VOD_PATH, 'real.mp4');
        const enc = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=30:size=320x180:rate=10', '-c:v', 'mpeg4', '-g', '20', '-movflags', '+faststart', real]);
        assert.strictEqual(enc.status, 0, String(enc.stderr));
        const recId = await model.createObject({ app_id: 'live', kind: 'vod', mime_type: 'video/mp4', lifecycle_status: 'ready', visibility: 'public',
            size_bytes: fs.statSync(real).size, metadata: { title: 'thirty seconds', duration_seconds: 30 }, created_at: at(Date.now() - 60000) });
        await model.upsertLocation(recId, { provider: 'local', key: real, state: 'present', size_bytes: fs.statSync(real).size, verified: true });
        const spec = require('../server/jobs/previews').sprite;
        const realJob = (await queue.enqueue({ appId: 'live', type: 'object.sprite', objectId: recId, params: spec.validate({ obj: await model.getObject(recId), params: {} }), createdBy: 'system:enrich-new' })).job.id;
        const calls = [];
        const ffmpeg = d.ffmpeg;
        d.ffmpeg = async (args, opts) => { const t = Date.now(); const out = await ffmpeg(args, opts); calls.push({ args, opts, ms: Date.now() - t }); return out; };
        standIn._reset({ idle: () => true, headroom: async () => ({ gate: 'on', batch: 'run', reasons: [] }), taken: async () => false });
        const t1 = Date.now();
        assert.strictEqual(await standIn.tick(), realJob);
        await finish();
        const elapsed = Date.now() - t1;
        d.ffmpeg = ffmpeg;
        const done = queue.jobPublic(await queue.get(realJob));
        assert.strictEqual(done.status, 'succeeded', JSON.stringify(done));
        assert.strictEqual(done.result.made_here, true);
        assert.strictEqual(done.result.sprite.count, 6, '30 s, never closer than 5 s');
        assert.strictEqual((await model.getVariant(recId, 'sprite')).derived_object_id, done.result.object_id, 'the hover pictures are the recording\'s');
        assert.ok(calls.length >= 7, `six seeks and a sheet: ${calls.length}`);
        for (const c of calls) {
            assert.deepStrictEqual([c.opts.niceness, c.opts.idleIo], [19, true], 'nice 19 and the idle disk class');
            assert.deepStrictEqual(c.args.slice(0, 4), ['-filter_threads', '1', '-threads', '1'], 'one thread');
        }
        const seeks = calls.filter((c) => c.args.includes('-ss'));
        assert.strictEqual(seeks.length, 6);
        for (const c of seeks) assert.ok(c.args.indexOf('-skip_frame') >= 0 && c.args.indexOf('-skip_frame') < c.args.indexOf('-i'), 'key frames only');
        const busy = calls.reduce((n, c) => n + c.ms, 0);
        const last = Math.max(...calls.map((c) => c.ms));
        assert.ok(busy <= 0.25 * elapsed + last + 50, `a quarter of one core: ${busy} ms of ffmpeg in ${elapsed} ms`);
        assert.ok(!fs.existsSync(path.join(process.env.OBJECTS_PATH, '.jobs', realJob)), 'its work directory is gone');
        console.log(`✅ a real short recording: made here at nice 19, idle disk, one thread, key frames (${busy} ms of ffmpeg in ${elapsed} ms)`);
    } finally {
        console.log = log; console.warn = warn;
    }
    completed = true;
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
