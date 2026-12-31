'use strict';
// Whether a work machine takes the heavy jobs (server/jobs/work-machine.js). On 2026-12-30 the machine was off the
// network from 13:11; fifty jobs filled the heavy lane and every sweep asked again per item. Here, with a fake queue
// reading and a fake clock: a full queue and a queue nobody takes from are said once (one log line per change) and
// make /api/ready's work_machine check degraded ("work machine away since …"); the sweeps stop asking for a full
// tenant; the state is looked at again every 3 min while away; the machine's return is said once; the worker's own
// holds (the host's headroom says defer) are not "away"; and over the real job table a full lane is read and an
// enqueue refused for it marks the tenant at once.
//   node --import ./test/helpers/pg-preload.mjs test/work-machine.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-work-machine-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), OBJECTS_PATH: dir('objects'),
        MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });
    if (!globalThis.__ovMediaTestDb) await import('./helpers/pg-preload.mjs');
    const config = require('../server/config');
    const machine = require('../server/jobs/work-machine');
    const headroom = require('../server/jobs/headroom');

    const lines = [];
    const log = console.log, warn = console.warn;
    console.log = (...a) => { const s = a.join(' '); if (s.includes('work machine')) lines.push(s); else log(...a); };
    console.warn = (...a) => { const s = a.join(' '); if (s.includes('work machine')) lines.push(s); else warn(...a); };
    try {
        // ── A fake queue reading and a fake clock ──
        const T0 = Date.parse('2026-12-30T13:11:00Z');
        let reading = { full: [], dueSinceMs: null, taken: false };
        let reads = 0;
        let fakeNow = T0;
        const tick = (t) => (fakeNow = t);
        machine._reset({ read: async () => { reads++; return reading; }, now: () => fakeNow });
        const min = 60 * 1000;

        let s = await machine.check({ now: tick(T0) });
        assert.strictEqual(s.away, false, 'an empty queue: nothing is away');
        assert.deepStrictEqual(await machine.readyCheck({ now: tick(T0) }), { ok: true, detail: machine.status() });
        assert.strictEqual(lines.length, 0, 'nothing to say while it works');

        // No taker: a job due 9 min is not yet away; at 10 min it is, since the job became due.
        reading = { full: [], dueSinceMs: T0, taken: false };
        s = await machine.check({ now: tick(T0 + 9 * min) });
        assert.strictEqual(s.away, false, 'due for 9 min: not away yet');
        s = await machine.check({ now: tick(T0 + 10 * min) });
        assert.deepStrictEqual([s.away, s.reason, s.since], [true, 'no_taker', '2026-12-30T13:11:00.000Z']);
        assert.strictEqual(machine.noTaker(), true, 'the enrichment sweeps wait');
        assert.strictEqual(machine.asking('live'), true, 'a tenant with room may still queue: the job waits for the machine');
        const ready = await machine.readyCheck({ now: tick(T0 + 10 * min) });
        assert.strictEqual(ready.ok, false);
        assert.strictEqual(ready.error, 'work machine away since 2026-12-30T13:11:00.000Z: no machine has taken a job for 10 min');
        assert.strictEqual(lines.length, 1, 'said once');
        assert.match(lines[0], /^\[Jobs\] work machine away since 2026-12-30T13:11:00\.000Z: no machine has taken a job for 10 min; the sweeps stop asking per item and look again every 3 min$/);

        // While away the state is looked at every 3 min, not on every tick; nothing new is said.
        const before = reads;
        for (let t = 1; t < 18; t++) await machine.check({ now: tick(T0 + 10 * min + t * 10 * 1000) });
        assert.strictEqual(reads, before, 'no reading within the 3 min');
        await machine.check({ now: tick(T0 + 13 * min) });
        assert.strictEqual(reads, before + 1, 'one look after 3 min');
        assert.strictEqual(lines.length, 1, 'still away: nothing new is said');

        // The queue fills meanwhile: the reason changes (one line), the since stays, the full tenant is not asked.
        reading = { full: ['live'], dueSinceMs: T0, taken: false };
        s = await machine.check({ now: tick(T0 + 16 * min) });
        assert.deepStrictEqual([s.reason, s.since, s.full], ['queue_full', '2026-12-30T13:11:00.000Z', ['live']]);
        assert.strictEqual(lines.length, 2);
        assert.match(lines[1], /the heavy job queue is full \(live\)/);
        assert.strictEqual(machine.asking('live'), false, 'the full tenant is not asked per item');
        assert.strictEqual(machine.asking('games'), true, 'another tenant is');
        assert.strictEqual(machine.noTaker(), false);
        assert.match((await machine.readyCheck({ now: tick(T0 + 16 * min) })).error, /^work machine away since 2026-12-30T13:11:00\.000Z: the heavy job queue is full \(live\)$/);
        machine.noteFull('live', { now: tick(T0 + 17 * min) });
        assert.strictEqual(lines.length, 2, 'a refusal for a tenant already known full says nothing');

        // It returns: a job was taken and there is room again. Said once, and every tenant is asked again.
        reading = { full: [], dueSinceMs: T0 + 18 * min, taken: true };
        s = await machine.check({ now: tick(T0 + 17 * min) });
        assert.strictEqual(s.away, true, 'the next look is 3 min after the last one');
        s = await machine.check({ now: tick(T0 + 19 * min) });
        assert.strictEqual(s.away, false, 'back');
        assert.strictEqual(lines.length, 3);
        assert.match(lines[2], /^\[Jobs\] work machine back after 19 min \(away since 2026-12-30T13:11:00\.000Z\)$/);
        assert.strictEqual(machine.asking('live'), true);
        assert.strictEqual((await machine.readyCheck({ now: tick(T0 + 19 * min) })).ok, true);
        assert.strictEqual(machine.status().looked_at, new Date(T0 + 19 * min).toISOString());

        // A refusal while it works: away at once for that tenant, without waiting for a look.
        machine.noteFull('live', { now: tick(T0 + 20 * min) });
        assert.deepStrictEqual([machine.status().away, machine.status().reason, machine.asking('live')], [true, 'queue_full', false]);
        assert.strictEqual(lines.length, 4);
        // Where no worker ticks (MEDIA_JOBS_ENABLED=0), asking() itself starts the look once one is due.
        reading = { full: [], dueSinceMs: null, taken: true };
        tick(T0 + 21 * min);
        const early = reads;
        assert.strictEqual(machine.asking('live'), false);
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(reads, early, 'not before 3 min');
        tick(T0 + 23 * min);
        assert.strictEqual(machine.asking('live'), false, 'answered from what is known');
        for (let i = 0; i < 5 && machine.status().away; i++) await new Promise((r) => setImmediate(r));
        assert.strictEqual(machine.status().away, false, 'the look asking() started found room');
        assert.strictEqual(machine.asking('live'), true);
        assert.strictEqual(lines.length, 5);

        // The host's headroom says defer: this server's worker holds the lane on purpose, which is not "away".
        config.jobs.headroomCmd = 'ovhost headroom --json';
        headroom._setRunner(async () => ({ code: 1, stdout: JSON.stringify({ decision: { batch: { action: 'defer', reasons: ['cpu'] }, storage: { action: 'keep' } } }) }));
        await headroom.ask({ now: Date.now() });
        assert.strictEqual(headroom.last().batch, 'defer');
        reading = { full: [], dueSinceMs: T0, taken: false };
        s = await machine.check({ now: tick(T0 + 60 * min) });
        assert.strictEqual(s.away, false, 'a due job the headroom holds is not a machine away');
        assert.strictEqual(lines.length, 5);
        config.jobs.headroomCmd = '';

        // cold-defer: this server's worker is on and the host's headroom answers defer, but nothing has asked it yet (the
        // first tick, before the heavy lane asks): the look asks it before it says no_taker. Held, never "away".
        config.jobs.enabled = true;
        config.jobs.headroomCmd = 'ovhost headroom --json';
        let hostRuns = 0;
        const hostSays = (action) => headroom._setRunner(async () => { hostRuns++; return { code: action === 'defer' ? 1 : 0, stdout: JSON.stringify({ decision: { batch: { action, reasons: ['cpu'] }, storage: { action: 'keep' } } }) }; });
        hostSays('defer');
        assert.strictEqual(headroom.last(), null, 'a cold headroom cache');
        reading = { full: [], dueSinceMs: T0, taken: false };
        machine._reset({ read: async () => reading, now: () => fakeNow });
        const coldLines = lines.length;
        s = await machine.check({ now: tick(T0 + 11 * min) });
        assert.deepStrictEqual([s.away, s.reason, machine.noTaker()], [false, null, false], 'cold cache, host says defer: held, not away');
        assert.strictEqual(hostRuns, 1, 'the look asked the host once');
        assert.strictEqual((await machine.readyCheck({ now: tick(T0 + 11 * min) })).ok, true, 'ready is not degraded by the hold');
        assert.strictEqual(lines.length, coldLines, 'no away line');
        // Two looks at once while the host answers, and a refusal meanwhile: one host run, and the refusal stands.
        let answer = null;
        headroom._setRunner(() => { hostRuns++; return new Promise((r) => { answer = () => r({ code: 1, stdout: JSON.stringify({ decision: { batch: { action: 'defer' } } }) }); }); });
        hostRuns = 0;
        machine._reset({ read: async () => reading, now: () => fakeNow });
        const both = [machine.check({ now: tick(T0 + 11 * min), force: true }), machine.check({ now: tick(T0 + 11 * min), force: true })];
        for (let i = 0; i < 5 && !answer; i++) await new Promise((r) => setImmediate(r));
        machine.noteFull('live', { now: tick(T0 + 11 * min) });
        answer();
        for (const r of await Promise.all(both)) assert.deepStrictEqual([r.reason, r.full], ['queue_full', ['live']], 'a refusal while the host answers is not undone');
        assert.deepStrictEqual([hostRuns, machine.asking('live')], [1, false]);
        // The opposite run: the host says run, so nothing holds the lane here and the due job is a machine away.
        hostSays('run');
        machine._reset({ read: async () => reading, now: () => fakeNow });
        const runLines = lines.length;
        s = await machine.check({ now: tick(T0 + 11 * min) });
        assert.deepStrictEqual([s.away, s.reason], [true, 'no_taker'], 'the host says run: away');
        assert.strictEqual(lines.length, runLines + 1);
        // While the machine works the host is not asked by the look.
        hostSays('defer');
        hostRuns = 0;
        machine._reset({ read: async () => ({ full: [], dueSinceMs: T0, taken: true }), now: () => fakeNow });
        await machine.check({ now: tick(T0 + 11 * min) });
        assert.strictEqual(hostRuns, 0, 'no host command while a job was taken');
        config.jobs.enabled = false;
        config.jobs.headroomCmd = '';
        headroom._setRunner(null);
        tick(T0 + 11 * min);

        // A failed reading keeps what was known and says why.
        machine._reset({ read: async () => { throw new Error('database gone'); }, now: () => fakeNow });
        s = await machine.check({ now: tick(T0) });
        assert.strictEqual(s.away, false);
        assert.ok(/work machine look: database gone/.test(lines[lines.length - 1]), lines.join('\n'));
        assert.deepStrictEqual(await machine.readyCheck({ now: tick(T0 + min) }), { skipped: 'media_jobs could not be read yet' }, 'never read: skipped, not ok');

        // A look read before a refusal (the lane had 49; the 50th was queued and the next refused while it read): the
        // refusal is newer and stands, no "back" is said, the tenant is still not asked.
        let release = null;
        machine._reset({ read: () => new Promise((r) => { release = () => r({ full: [], dueSinceMs: null, taken: true }); }), now: () => fakeNow });
        const inFlight = machine.check({ now: tick(T0) });
        machine.noteFull('live', { now: tick(T0 + 1000) });
        release();
        s = await inFlight;
        assert.deepStrictEqual([s.away, s.reason, s.full, machine.asking('live')], [true, 'queue_full', ['live'], false], 'a refusal during the look is not undone by its older reading');
        assert.strictEqual(lines.filter((l) => /work machine back/.test(l)).length, 2, 'no "back" while the lane is full');
        // The same with the tenant already known full: its refusal during the look keeps it full.
        reading = { full: ['live'], dueSinceMs: null, taken: true };
        machine._reset({ read: async () => reading, now: () => fakeNow });
        await machine.check({ now: tick(T0) });
        machine._reset({ read: () => new Promise((r) => { release = () => r({ full: [], dueSinceMs: null, taken: true }); }), now: () => fakeNow });
        machine.noteFull('live', { now: tick(T0) });
        const again = machine.check({ now: tick(T0 + 4 * min), force: true });
        machine.noteFull('live', { now: tick(T0 + 4 * min) });
        release();
        assert.deepStrictEqual((await again).full, ['live']);
        // The next look that reads room clears it.
        machine._reset({ read: async () => ({ full: [], dueSinceMs: null, taken: true }), now: () => fakeNow });
        assert.strictEqual((await machine.check({ now: tick(T0) })).away, false);

        // A good look, then media_jobs cannot be read: /api/ready is skipped, never "ok" from the old reading.
        let failing = false;
        let tries = 0;
        machine._reset({ read: async () => { tries++; if (failing) throw new Error('database gone'); return { full: ['live'], dueSinceMs: null, taken: true }; }, now: () => fakeNow });
        await machine.check({ now: tick(T0) });
        failing = true;
        const ready2 = await machine.readyCheck({ now: tick(T0 + 4 * min) });
        assert.strictEqual(ready2.skipped, 'media_jobs could not be read at the last look', 'a failed read is not a pass');
        assert.strictEqual(ready2.ok, undefined);
        // ...and the sweeps' per-item asking() does not read (and log) once per item: one try per look interval.
        const triesBefore = tries;
        const linesBefore = lines.length;
        for (let i = 0; i < 20; i++) { machine.asking('live'); await new Promise((r) => setImmediate(r)); }
        assert.strictEqual(tries, triesBefore, 'no read per item after a failed look');
        assert.strictEqual(lines.length, linesBefore, 'no line per item');
        tick(T0 + 7 * min);
        for (let i = 0; i < 20; i++) { machine.asking('live'); await new Promise((r) => setImmediate(r)); }
        assert.strictEqual(tries, triesBefore + 1, 'one try once the look is due');
        assert.strictEqual(lines.length, linesBefore + 1, 'one line for it');
        assert.strictEqual(machine.asking('live'), false, 'what was known still holds for the sweeps');
        failing = false;
        assert.strictEqual((await machine.readyCheck({ now: tick(T0 + 10 * min) })).ok, false, 'read again: away, reported');

        // decide() itself, pure.
        assert.deepStrictEqual(machine.decide({ full: [], dueSinceMs: T0, taken: false }, { now: T0 + 30 * min, graceMs: 30 * min }), { reason: null, full: [] }, 'a recording\'s hour of waiting is added');
        assert.deepStrictEqual(machine.decide({ full: [], dueSinceMs: T0, taken: true }, { now: T0 + 60 * min }), { reason: null, full: [] }, 'a job was taken lately');
        assert.deepStrictEqual(machine.decide({ full: ['a'], dueSinceMs: null, taken: true }, { now: T0 }), { reason: 'queue_full', full: ['a'] });

        // ── The real job table ──
        const db = require('../server/db/database');
        const queue = require('../server/jobs/queue');
        await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
        const now = Date.now();
        const at = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
        machine._reset();
        let r = await machine.readJobs({ now });
        assert.deepStrictEqual(r, { full: [], dueSinceMs: null, taken: false });
        for (let i = 0; i < queue.MAX_ACTIVE_PER_TENANT; i++) {
            await db.run('INSERT INTO media_jobs (id, app_id, job_type, status, params, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [`mjob_wm_${String(i).padStart(3, '0')}`, 'live', 'object.remux', 'queued', '{}', at(now - (60 - i) * min), 'system:test']);
        }
        // The enrichment's own jobs take none of the tenant's room, and are not counted here either.
        await db.run('INSERT INTO media_jobs (id, app_id, job_type, status, params, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
            ['mjob_wm_enrich', 'games', 'object.sprite', 'queued', '{}', at(now - 70 * min), 'system:enrich-new']);
        r = await machine.readJobs({ now });
        assert.deepStrictEqual(r.full, ['live']);
        assert.strictEqual(r.dueSinceMs, Math.floor((now - 70 * min) / 1000) * 1000, 'the oldest due job, the enrichment\'s included');
        assert.strictEqual(r.taken, false);
        s = await machine.check({ now, force: true });
        assert.deepStrictEqual([s.away, s.reason, s.full], [true, 'queue_full', ['live']]);
        // A job a machine took a minute ago: taken.
        await db.run("UPDATE media_jobs SET status = 'succeeded', started_at = ?, finished_at = ? WHERE id = 'mjob_wm_000'", [at(now - 2 * min), at(now - min)]);
        r = await machine.readJobs({ now });
        assert.deepStrictEqual([r.full, r.taken], [[], true]);
        // The tenant's enqueue that finds its lane full marks it at once.
        await db.run("UPDATE media_jobs SET status = 'queued' WHERE id = 'mjob_wm_000'");
        machine._reset();
        await assert.rejects(queue.enqueue({ appId: 'live', type: 'object.remux', objectId: null, params: {}, createdBy: 'system:test' }), (err) => queue.isFull(err));
        assert.deepStrictEqual([machine.status().reason, machine.asking('live')], ['queue_full', false]);

        // recent-retry: one heavy job due 11 min; another was started 60 s ago and put back 10 s ago (retryInS 30), so
        // it holds no lease and is not running. A machine is taking jobs: its recent start counts, whatever the status.
        await db.run('DELETE FROM media_jobs');
        const ins = (id, createdMs) => db.run('INSERT INTO media_jobs (id, app_id, job_type, status, params, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [id, 'live', 'object.remux', 'queued', '{}', at(createdMs), 'system:test']);
        const take = async (id) => (await queue.claim(['object.remux'], { id, leaseS: 120 })).lease_token;
        await ins('mjob_wm_due', now - 11 * min);
        const read = async () => (await machine.readJobs({ now: Date.now() })).taken;
        assert.strictEqual(await read(), false, 'a due job and nothing else: not taken');
        // A job cancelled before it ever started is no machine's work.
        await ins('mjob_wm_never', now - 5 * min);
        await queue.cancel('mjob_wm_never', { by: 'test' });
        assert.strictEqual(await read(), false, 'a never-started cancellation is not a start');
        // Started, then put back for a retry: status queued again, started_at kept.
        await ins('mjob_wm_retry', now - 5 * min);
        await queue.fail('mjob_wm_retry', { message: 'busy', retryInS: 30, token: await take('mjob_wm_retry') });
        await db.run("UPDATE media_jobs SET started_at = ?, updated_at = ?, worked_at = ? WHERE id = 'mjob_wm_retry'", [at(Date.now() - 60 * 1000), at(Date.now() - 10 * 1000), at(Date.now() - 10 * 1000)]);
        let row = await db.get("SELECT status, lease_until FROM media_jobs WHERE id = 'mjob_wm_retry'");
        assert.deepStrictEqual([row.status, row.lease_until], ['queued', null]);
        assert.strictEqual(await read(), true, 'started 60 s ago and requeued: taken');
        machine._reset();
        s = await machine.check({ now: Date.now(), force: true });
        assert.deepStrictEqual([s.away, s.reason], [false, null], 'no no_taker: the enrichment goes on');
        // A second attempt of a job first started long ago, put back now (fail's retry, defer): the attempt counts.
        await db.run("UPDATE media_jobs SET started_at = ? WHERE id = 'mjob_wm_retry'", [at(Date.now() - 30 * min)]);
        assert.strictEqual(await read(), true, 'an attempt put back 10 s ago counts though its first start is old');
        // Its owner cancels it while it waits for the retry (routes.js → queue.cancel): cancelled, finished now,
        // cancel_requested 0, started_at its first start. The machine's attempt 10 s ago still counts.
        await queue.cancel('mjob_wm_retry', { by: 'app:live' });
        row = await db.get("SELECT status, cancel_requested, started_at, worked_at FROM media_jobs WHERE id = 'mjob_wm_retry'");
        assert.deepStrictEqual([row.status, Number(row.cancel_requested)], ['cancelled', 0]);
        assert.ok(row.started_at < at(Date.now() - 11 * min), 'its first start is out of the 10 min');
        assert.strictEqual(await read(), true, 'an attempt put back 10 s ago and then cancelled by its owner: taken');
        // The machine's last work 601 s ago, its owner's cancel now: out of the 10 min, not taken.
        await db.run("UPDATE media_jobs SET worked_at = ?, updated_at = ? WHERE id = 'mjob_wm_retry'", [at(Date.now() - 601 * 1000), at(Date.now() - 601 * 1000)]);
        assert.strictEqual(await read(), false, 'the last attempt 601 s ago: not taken, though its owner cancelled it now');
        // The same for a queued attempt: 601 s since it was put back.
        await ins('mjob_wm_retry2', now - 5 * min);
        await queue.fail('mjob_wm_retry2', { message: 'busy', retryInS: 30, token: await take('mjob_wm_retry2') });
        await db.run("UPDATE media_jobs SET started_at = ?, updated_at = ?, worked_at = ? WHERE id = 'mjob_wm_retry2'", [at(Date.now() - 30 * min), at(Date.now() - 601 * 1000), at(Date.now() - 601 * 1000)]);
        assert.strictEqual(await read(), false, 'no start and no attempt in the 10 min: not taken');
        // The machine's return cleaning a moot job away (queue.dropMoot) after an attempt put back 10 s ago: still taken.
        await db.run("INSERT INTO media_jobs (id, app_id, object_id, job_type, status, params, created_at, created_by) VALUES ('mjob_wm_moot', 'live', 'mobj_wm_gone', 'object.remux', 'queued', '{}', ?, 'system:test')", [at(now - 5 * min)]);
        await queue.fail('mjob_wm_moot', { message: 'busy', retryInS: 30, token: await take('mjob_wm_moot') });
        await db.run("UPDATE media_jobs SET started_at = ? WHERE id = 'mjob_wm_moot'", [at(Date.now() - 30 * min)]);
        assert.deepStrictEqual(await queue.dropMoot(['object.remux']), { gone: 1, private: 0 });
        assert.strictEqual((await queue.get('mjob_wm_moot')).status, 'cancelled');
        assert.strictEqual(await read(), true, 'an attempt put back 10 s ago and then cleaned away: taken');
        await db.run("UPDATE media_jobs SET worked_at = ? WHERE id = 'mjob_wm_moot'", [at(Date.now() - 601 * 1000)]);
        assert.strictEqual(await read(), false, 'cleaned away now, its last attempt 601 s ago: not taken');
        // Recovery putting back a lease nobody renewed is no machine's work.
        await ins('mjob_wm_dead', now - 5 * min);
        await take('mjob_wm_dead');
        await db.run("UPDATE media_jobs SET started_at = ?, worked_at = ?, lease_until = ? WHERE id = 'mjob_wm_dead'", [at(Date.now() - 30 * min), at(Date.now() - 30 * min), at(Date.now() - 60 * 1000)]);
        assert.strictEqual(await queue.recoverInterrupted(), 1);
        assert.strictEqual((await db.get("SELECT status FROM media_jobs WHERE id = 'mjob_wm_dead'")).status, 'queued');
        assert.strictEqual(await read(), false, 'a recovered lease is not a start');
        // Nor is its owner's cancel of that recovered job afterwards.
        await queue.cancel('mjob_wm_dead', { by: 'app:live' });
        assert.strictEqual(await read(), false, 'a recovered lease cancelled by its owner is not a start');
        // The worker stopping a running job its owner cancelled: the machine took it.
        await ins('mjob_wm_cancel', now - 5 * min);
        const tok = await take('mjob_wm_cancel');
        await db.run("UPDATE media_jobs SET started_at = ? WHERE id = 'mjob_wm_cancel'", [at(Date.now() - 30 * min)]);
        await queue.cancel('mjob_wm_cancel', { by: 'test' });
        await queue.markCancelled('mjob_wm_cancel', { token: tok });
        row = await db.get("SELECT status, cancel_requested FROM media_jobs WHERE id = 'mjob_wm_cancel'");
        assert.deepStrictEqual([row.status, Number(row.cancel_requested)], ['cancelled', 1]);
        assert.strictEqual(await read(), true, 'a running job stopped for its owner in the 10 min: taken');
        console.log = log; console.warn = warn;
        console.log('work-machine: ok');
        process.exit(0);
    } catch (err) {
        console.log = log; console.warn = warn;
        console.error(err);
        process.exit(1);
    }
})();
