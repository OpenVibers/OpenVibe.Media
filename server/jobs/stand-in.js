/**
 * OpenVibe.Media — while no work machine takes the heavy jobs, this server makes the hover pictures of new recordings
 * itself (docs/object-model.md#jobs). The poster needs no machine: finalize makes it here (vod/finalize.js).
 *
 * What it takes: the queued hover pictures (object.sprite of the ready path: system:enrich-live | system:enrich-new,
 * enrich-backfill.js) of a ready public or unlisted recording that ended in the last MEDIA_ENRICH_NEW_HOURS (24), with its
 * file on this disk (the bytes themselves, at the pick and again at the run: nothing is read remotely here; gone since,
 * it is the machine's) and a known length up to MEDIA_STAND_IN_MAX_HOURS (8), never started, newest first. Not the lower
 * sizes, cuts or timelines, not the old backfill, not a clip or an upload.
 * When: the work machine's last look found no machine taking a job (work-machine.js idle()), and the host's headroom
 * answers run (headroom.js, MEDIA_HEADROOM_CMD: without the host's answer nothing is made here).
 * How: one job at a time, claimed by `system:stand-in` (decided_by: the work machine's look never counts it as a
 * machine); every ffmpeg at nice 19 in the idle disk class on one thread, seeking to key frames only; before each run
 * it waits until its ffmpeg time is at most MEDIA_STAND_IN_CPU_SHARE (a quarter) of the time since the job started,
 * and after the job it rests until the same holds. A single-threaded ffmpeg uses at most its own run time of one
 * core (measured: 1.26 CPU-s over 1.54 s on a 20-hour file), so that is a quarter of one core on average at most.
 * Stopped at once (checked every WATCH_MS) when the headroom says defer or a machine takes a heavy job again: the job
 * goes back exactly as it was (queue.js putBack: never started, no checkpoint, no attempt counted) and its work
 * directory is removed, so no half picture is kept and the machine makes it from the start. Only the last seconds,
 * while the finished sheets are adopted, are not stopped (the service's stop, a lost lease or a cancel still stop them:
 * the checkpoint naming the sheets already adopted then stays, so the next run reuses them). The service's stop also
 * ends a look still under way: it takes nothing, and a claim it made goes back before anything starts, keeping the checkpoint the job already had. Each look also checks the
 * recording again (made private, deleted or taken back: it goes back the same way) and the type's own deadline (a run
 * that hangs ends and is left to the machine); an owner's cancel that comes while a run fails or stops is a cancel.
 * A job made here succeeds like any other (result made_here), so the machine never makes it again; one that fails here
 * is put back the same way and left to the machine.
 */
'use strict';

const config = require('../config');
const queue = require('./queue');

const WATCH_MS = 5000;
const CREATORS = ['system:enrich-live', 'system:enrich-new'];
const cfg = () => config.jobs;
const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const STAND_IN = () => require('./work-machine').STAND_IN;

function sleep(ms, signal) {
    return new Promise((resolve) => {
        const done = () => { clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); };
        const t = setTimeout(done, ms);
        if (signal) { if (signal.aborted) done(); else signal.addEventListener('abort', done, { once: true }); }
    });
}

const defaults = () => ({
    now: () => Date.now(),
    sleep,
    headroom: () => require('./headroom').ask(),
    idle: () => require('./work-machine').idle(),
    taken: (sinceMs) => require('./work-machine').takenSince(sinceMs),
    run: (job, ctx) => require('./previews').sprite.run(job, ctx),
});
let deps = defaults();
let current = null;          // { id, done, watch, abort }
let epoch = 0;               // stop() moves it on: a look still under way then takes nothing (tick)
let restUntil = 0;
let lastWhy = null;
const leftToMachine = new Set();   // objects that failed here in this away period

function say(why, line) {
    if (why === lastWhy) return;
    lastWhy = why;
    if (line) console.log(`[Jobs] stand-in: ${line}`);
}

const PAGE = 50;

/** The next job it would take at `now`, or null. Reads only. Read in pages, newest first: the length, the lane and a
 *  failure here are judged in code, so a page of too long, unknown or failed ones never hides an older one it may take. */
async function pick({ now = deps.now() } = {}) {
    const db = require('../db/database');
    const enrich = require('./enrich-backfill');
    for (let offset = 0; ; offset += PAGE) {
        const rows = await db.all(`SELECT j.id, j.object_id, o.created_at, o.metadata, o.legacy_ref, o.canonical_key FROM media_jobs j JOIN media_objects o ON o.id = j.object_id
            WHERE j.status = 'queued' AND j.job_type = 'object.sprite' AND j.created_by IN (?, ?) AND j.started_at IS NULL
              AND j.cancel_requested = 0 AND (j.run_after IS NULL OR j.run_after <= ?)
              AND o.kind = 'vod' AND o.visibility IN ('public', 'unlisted') AND o.deleted_at IS NULL AND o.lifecycle_status = 'ready'
              AND o.created_at >= ?
              AND EXISTS (SELECT 1 FROM media_locations l WHERE l.object_id = o.id AND l.provider = 'local' AND l.state = 'present')
            ORDER BY o.created_at DESC, j.id LIMIT ${PAGE} OFFSET ${offset}`, [...CREATORS, sqlTime(now), sqlTime(now - (cfg().enrichNewHours + 48) * 3600 * 1000)]);
        for (const r of rows) {
            if (leftToMachine.has(r.object_id)) continue;
            if (enrich.laneOf(r, { now }) === 'backfill') continue;   // ended more than MEDIA_ENRICH_NEW_HOURS ago
            const seconds = Number(require('../objects/model').parseJson(r.metadata, {}).duration_seconds) || 0;
            if (!(seconds > 0 && seconds <= cfg().standInMaxHours * 3600)) continue;   // unknown or too long: the machine's
            // The bytes themselves on this disk, as the run reads them (derive.js resolveSource localOnly): a location row
            // that says local while the file is gone (a stale row, a VOD offloaded under it) is the machine's, never a
            // remote read here.
            if (await require('./derive').resolveSource({ id: r.object_id, legacy_ref: r.legacy_ref, canonical_key: r.canonical_key }, { localOnly: true }).catch(() => null)) return r;
        }
        if (rows.length < PAGE) return null;
    }
}

/** Whether the recording may still get its hover pictures here: there, ready, public or unlisted (as pick()). */
async function stillWanted(objectId) {
    const o = await require('../db/database').get('SELECT visibility, deleted_at, lifecycle_status FROM media_objects WHERE id = ?', [objectId]);
    return !!(o && !o.deleted_at && o.lifecycle_status === 'ready' && ['public', 'unlisted'].includes(o.visibility));
}

// A checkpoint that names objects already adopted (sprite sheets, or the sprite itself): it is kept when the job goes back.
const adopted = (cp) => !!(cp && (cp.object_id || (Array.isArray(cp.sprite_sheets) && cp.sprite_sheets.length)));
const CANCELLED = 'cancelled by its owner';
const LEASE_LOST = 'lease lost';
const TIMED_OUT = 'timed out';

/** One look (the worker's tick): take the next job when everything allows it. → the job id taken, or null. */
async function tick({ now = deps.now() } = {}) {
    if (!cfg().standIn || current || require('../drill').enabled || now < restUntil) return null;
    if (!deps.idle()) { leftToMachine.clear(); say(null); return null; }
    // Stopped while this look waits (the service stops between the worker's check and here): it takes nothing, and a
    // claim it already made goes back as it was before anything starts (nothing ran yet, so a checkpoint the job
    // already had, the sheets an earlier stop left adopted, is not this claim's to clear).
    const mine = epoch;
    const h = await deps.headroom();
    if (mine !== epoch) return null;
    if (h.gate !== 'on') { say('no_answer', 'makes nothing while the work machine is away: no headroom answer from the host (MEDIA_HEADROOM_CMD)'); return null; }
    if (h.batch !== 'run') { say('defer', `waits for headroom: ${(h.reasons || []).join('; ') || 'defer'}`); return null; }
    const row = await pick({ now });
    if (!row || mine !== epoch || current) return null;
    const job = await queue.claim([], { id: row.id, leaseS: cfg().leaseS, by: STAND_IN(), fresh: true });
    if (!job) return null;
    if (mine !== epoch || current) {
        try { await queue.putBack(job.id, { token: job.lease_token, keepCheckpoint: true }); } catch (e) { console.warn(`[Jobs] stand-in: ${job.id} could not be put back: ${e.message}`); }
        return null;
    }
    say('working', 'the work machine is away: the hover pictures of new recordings are made here meanwhile');
    start(job);
    return job.id;
}

function start(row) {
    const ac = new AbortController();
    const token = row.lease_token;
    const startedAt = deps.now();
    const share = cfg().standInCpuShare;
    // The type's own deadline, as the worker's (worker.js execute): a run that hangs (a read that never answers) ends.
    const spec = queue.typeSpec(row.job_type) || {};
    const limitMs = typeof spec.timeoutMs === 'function' ? spec.timeoutMs(row) : (spec.timeoutMs || 3 * 3600 * 1000);
    const st = {
        now: () => deps.now(), busyMs: 0, finishing: false,
        spent(ms) { st.busyMs += Math.max(0, ms); },
        async pace(signal) {
            const wait = st.busyMs / share - (deps.now() - startedAt);
            if (wait > 0) await deps.sleep(wait, signal);
            if (signal && signal.aborted) throw signal.reason || new Error('aborted');
        },
    };
    let stopped = null;
    let ended = false;   // a look still under way when the job ended renews nothing (it would be refused as stale)
    const abort = (why, always = false) => {
        if (stopped || (st.finishing && !always)) return;
        stopped = why;
        ac.abort(new Error(`stopped: ${why}`));
    };
    const watch = async () => {
        if (stopped || ended) return;
        if (deps.now() - startedAt >= limitMs) return abort(TIMED_OUT, true);
        const r = await queue.renew(row.id, { leaseS: cfg().leaseS, token });
        if (ended) return;
        if (!r.held) return abort(LEASE_LOST, true);
        if (r.cancelRequested) return abort(CANCELLED, true);
        // Changed while it runs: made private, deleted or taken back. It goes back (the machine's return drops it).
        if (!await stillWanted(row.object_id)) return abort('its recording is private or gone');
        if ((await deps.headroom()).batch !== 'run') return abort('the host has no headroom');
        if (!deps.idle() || await deps.taken(startedAt)) abort('a work machine takes jobs again');
    };
    const timer = setInterval(() => { watch().catch(() => { /* next look */ }); }, WATCH_MS);
    if (timer.unref) timer.unref();
    const ctx = {
        signal: ac.signal, checkpoint: queue.parseJson(row.checkpoint, null), attempt: row.attempts, standIn: st, cancelled: () => stopped === CANCELLED,
        saveCheckpoint: async (cp, alsoInTx) => { await queue.saveCheckpoint(row.id, cp, alsoInTx, { token }); ctx.checkpoint = cp; },
    };
    const done = (async () => {
        try {
            const result = await require('../loop-watch').during(`stand-in ${row.job_type} ${row.id}`, () => deps.run(queue.jobPublic(row), ctx));
            if (ac.signal.aborted && !st.finishing) throw ac.signal.reason;
            await queue.succeed(row.id, { ...result, made_here: true }, { token });
            console.log(`[Jobs] stand-in: made the hover pictures of ${row.object_id} here (${(st.busyMs / 1000).toFixed(1)} s of ffmpeg in ${Math.round((deps.now() - startedAt) / 1000)} s)`);
        } catch (err) {
            try { require('./derive').cleanupWork(row.id); } catch { /* nothing there */ }
            // An owner's cancel the last look did not see yet (it came while the run failed or stopped, up to the put-back
            // itself) is still a cancel: putBack reads it under the row's lock and ends the job cancelled (queue.js
            // requeueOrCancel), never queued again.
            let cancelled = stopped === CANCELLED;
            const cp = ctx.checkpoint ? { checkpoint: ctx.checkpoint } : null;
            try {
                if (cancelled) await queue.markCancelled(row.id, { result: cp, token });
                else if (stopped !== LEASE_LOST) {
                    const back = await queue.putBack(row.id, { token, keepCheckpoint: adopted(ctx.checkpoint), cancelResult: cp });
                    cancelled = !!(back && back.status === 'cancelled');
                }
            } catch (e) { console.warn(`[Jobs] stand-in: ${row.id} could not be put back: ${e.message}`); }
            if (cancelled) console.log(`[Jobs] stand-in stopped (${CANCELLED}): ${row.id} is cancelled`);
            else if (stopped && stopped !== TIMED_OUT) console.log(`[Jobs] stand-in stopped (${stopped}): ${row.id} is queued again as it was`);
            else { leftToMachine.add(row.object_id); console.warn(`[Jobs] stand-in: ${row.object_id} is left to the work machine: ${(stopped === TIMED_OUT ? `timed out after ${Math.round(limitMs / 1000)} s` : (err && err.message)) || err}`); }
        } finally {
            ended = true;
            clearInterval(timer);
            restUntil = deps.now() + Math.max(0, st.busyMs / share - (deps.now() - startedAt));
            current = null;
        }
    })();
    current = { id: row.id, done, watch, abort };
}

/** The service stops: the running job is stopped (put back, or recovered at the next boot). */
function stop() { epoch++; if (current) current.abort('the service is stopping', true); }

function status() { return { enabled: cfg().standIn, running: current ? current.id : null, rest_until: restUntil > deps.now() ? new Date(restUntil).toISOString() : null }; }

/** Tests: replace the clock, sleep, headroom, machine state or runner (omitted: the real one) and forget the state. */
function _reset(over = {}) { deps = { ...defaults(), ...over }; current = null; restUntil = 0; lastWhy = null; leftToMachine.clear(); }
const _current = () => current;

module.exports = { tick, pick, stop, status, WATCH_MS, _reset, _current };
