/**
 * OpenVibe.Media — is a work machine taking the heavy jobs? (docs/object-model.md#jobs)
 *
 * On 2026-12-30 the machine that runs the heavy lane (lower sizes, HLS, hover pictures, enrichment) was off the network
 * from 13:11 for the rest of the day. Fifty jobs filled a tenant's heavy lane (queue.js MAX_ACTIVE_PER_TENANT), and from
 * then on every sweep asked again for the same recordings, once per item, and every new recording's queueing was
 * refused and logged. This module says it once instead.
 *
 * Away, read from media_jobs (so it holds wherever the worker runs):
 *   queue_full  a tenant's heavy lane holds MAX_ACTIVE_PER_TENANT queued or running jobs (the enrichment's own jobs
 *               excluded, as enqueue counts them), or an enqueue was just refused for it (noteFull)
 *   no_taker    a heavy job has been due for NO_TAKER_MS, no heavy job holds a live lease and none started, finished,
 *               was stopped while running or was put back after an attempt in that time, whatever its owner did with it
 *               since (readJobs: media_jobs.worked_at). This server's own worker holds the lane on purpose while somebody records (at most
 *               MEDIA_JOBS_HEAVY_MAX_WAIT_MIN, added to the wait) and while the host's headroom says defer (never
 *               counted then: that is the headroom's own report; asked before no_taker is said, headroomHolds)
 * One log line per change. While away the state is looked at again every LOOK_AWAY_MS (every PRESENT_LOOK_MS while
 * not), and the sweeps ask nothing per item: asking(appId) is false for a full tenant, and the worker's enrichment
 * sweeps wait while no machine takes a job. /api/ready lists `work_machine` as degraded: "work machine away since …".
 * API callers are never refused from this state: only the system's own sweeps and lazy queueing read it.
 * Back: the jobs of a deleted item and the hover pictures of a private recording leave the queue (leaveQueue), and the
 * heavy lane takes the backlog in need order (queue.js needOrder): what somebody opened, then the newest public
 * recordings, the old backfill last.
 */
'use strict';

const config = require('../config');

const NO_TAKER_MS = 10 * 60 * 1000;
const LOOK_AWAY_MS = 3 * 60 * 1000;
const PRESENT_LOOK_MS = 60 * 1000;
const STAND_IN = 'system:stand-in';   // decided_by of a job this server took while the machine was away (stand-in.js)
const WHY = { queue_full: 'the heavy job queue is full', no_taker: 'no machine has taken a job for 10 min' };

const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const timeMs = (t) => (t ? Date.parse(String(t).replace(' ', 'T') + (/Z$/.test(String(t)) ? '' : 'Z')) : NaN);

/** The default reading of media_jobs at `now`: { full: [app ids], dueSinceMs: ms | null, taken: bool }. */
async function readJobs({ now = Date.now() } = {}) {
    const db = require('../db/database');
    const queue = require('./queue');
    const types = queue.typesInLane('heavy');
    const inTypes = types.map(() => '?').join(', ');
    const full = (await db.all(`SELECT app_id FROM media_jobs WHERE status IN ('queued', 'running') AND job_type IN (${inTypes})
        AND COALESCE(created_by, '') NOT LIKE 'system:enrich-%' GROUP BY app_id HAVING COUNT(*) >= ? ORDER BY app_id`,
    [...types, queue.MAX_ACTIVE_PER_TENANT])).map((r) => r.app_id);
    // A job this server's stand-in holds (stand-in.js, decided_by STAND_IN, its lease live) still waits for a machine:
    // its claim takes it out of the queue, and without it the only due job, or the oldest, would read as "back" and stop
    // the stand-in's own run (claim clears run_after, so it counts from when it was queued).
    const due = await db.get(`SELECT MIN(CASE WHEN status = 'queued' THEN COALESCE(run_after, decided_at, created_at) ELSE COALESCE(decided_at, created_at) END) AS at
        FROM media_jobs WHERE job_type IN (${inTypes}) AND ((status = 'queued' AND (run_after IS NULL OR run_after <= ?))
          OR (status = 'running' AND decided_by = ? AND lease_until > ?))`, [...types, sqlTime(now), STAND_IN, sqlTime(now)]);
    const dueSinceMs = timeMs(due && due.at);
    return { full, dueSinceMs: Number.isFinite(dueSinceMs) ? dueSinceMs : null, taken: await takenSince(now - NO_TAKER_MS, { now }) };
}

/** Whether a machine took a heavy job since `sinceMs` (readJobs; stand-in.js asks it while it runs one). A job this
 *  server's stand-in took (decided_by STAND_IN) is never a machine's. */
async function takenSince(sinceMs, { now = Date.now() } = {}) {
    const db = require('../db/database');
    const types = require('./queue').typesInLane('heavy');
    const inTypes = types.map(() => '?').join(', ');
    const since = sqlTime(sinceMs);
    // Taken: a live lease, or a machine's own work in that time whatever the job's state since. worked_at (0077) is
    // that work, kept apart from the owner's writes: each claim, and the holder's succeed, fail, retry, defer and the
    // stop of an owner's cancel, so an attempt put back and then cancelled or cleaned away by its owner still counts.
    // Not a job cancelled before it ever started, nor recovery taking over a lease nobody renewed. The other clauses
    // read rows a release before worked_at wrote (and a machine still running one): a start (claim keeps the first
    // started_at), a finish, a cancel it stopped while running (cancel_requested), an attempt it put back (fail's
    // retry, defer; not recovery's 'interrupted').
    const taken = await db.get(`SELECT 1 AS x FROM media_jobs WHERE job_type IN (${inTypes}) AND COALESCE(decided_by, '') <> ? AND (
            (status = 'running' AND lease_until > ?) OR worked_at >= ? OR started_at >= ?
            OR (status IN ('succeeded', 'failed') AND finished_at >= ?)
            OR (status = 'cancelled' AND started_at IS NOT NULL AND cancel_requested = 1 AND finished_at >= ?)
            OR (status = 'queued' AND started_at IS NOT NULL AND updated_at >= ? AND COALESCE(error_code, '') <> 'interrupted')) LIMIT 1`,
    [...types, STAND_IN, sqlTime(now), since, since, since, since, since]);
    return !!taken;
}

/** How much longer than NO_TAKER_MS this server's own worker may leave a due job on purpose while somebody records
 *  (Infinity: as long as it holds). Pure but for the recorder. The headroom's hold is headroomHolds(). */
function holdMs() {
    let recording = false;
    try { recording = require('../vod/recorder').activeCount() > 0; } catch { /* no recorder */ }
    if (!recording || config.jobs.heavyWhileRecording) return 0;
    return config.jobs.heavyMaxWaitMin > 0 ? config.jobs.heavyMaxWaitMin * 60 * 1000 : Infinity;
}

/** Whether the host's headroom holds this server's heavy lane now (never "away" then: that is the headroom's own
 *  report). With this server's worker on it asks (headroom.js: cached, shared, off unless MEDIA_HEADROOM_CMD), so a
 *  cold cache at the first look is not read as "no hold": the worker asks only after this look, in the same tick.
 *  With it off nothing here holds the lane; an answer something else asked for is still taken as given. */
async function headroomHolds() {
    const headroom = require('./headroom');
    if (config.jobs.enabled) return (await headroom.ask()).batch === 'defer';
    return ((headroom.last() || {}).batch) === 'defer';
}

/** A reading → { reason: 'queue_full' | 'no_taker' | null, full: [app ids] }. Pure. */
function decide(reading, { now = Date.now(), graceMs = 0 } = {}) {
    const full = Array.isArray(reading && reading.full) ? reading.full : [];
    if (full.length) return { reason: 'queue_full', full };
    const due = reading && reading.dueSinceMs;
    if (due != null && !reading.taken && now - due >= NO_TAKER_MS + graceMs) return { reason: 'no_taker', full };
    return { reason: null, full };
}

let reader = readJobs;
let clock = () => Date.now();
let state = { away: false, reason: null, since: null, full: new Set(), lookedAt: null, triedAt: null, failed: false, idle: false };
let pending = null;
// Tenants refused as full while a look reads (noteFull): newer than that reading, so they stay full after it.
let refusedDuringLook = null;

function note(next, now, sinceMs = now) {
    if (next.reason === state.reason && (!next.reason || [...next.full].join() === [...state.full].join())) {
        state.full = new Set(next.full);
        return;
    }
    if (!next.reason) {
        console.log(`[Jobs] work machine back after ${Math.max(0, Math.round((now - state.since) / 60000))} min (away since ${new Date(state.since).toISOString()})`);
        state = { ...state, away: false, reason: null, since: null, full: new Set() };
        return;
    }
    const since = state.away ? state.since : Math.min(now, sinceMs);
    const who = next.full.length ? ` (${next.full.join(', ')})` : '';
    console.warn(`[Jobs] work machine away since ${new Date(since).toISOString()}: ${WHY[next.reason]}${who}; the sweeps stop asking per item and look again every ${LOOK_AWAY_MS / 60000} min`);
    state = { ...state, away: true, reason: next.reason, since, full: new Set(next.full) };
}

/** Look now when one is due (every LOOK_AWAY_MS while away, PRESENT_LOOK_MS otherwise); → status(). A failed read
 *  keeps the last state for the sweeps (the ready check is skipped then) and is tried again at the next due look, not
 *  per call. A tenant refused as full while a look reads stays full after it: the refusal is newer. `force` looks
 *  whatever the time. */
async function check({ now = clock(), force = false } = {}) {
    const every = state.away ? LOOK_AWAY_MS : PRESENT_LOOK_MS;
    // A failed look waits its turn too: otherwise every asking() (one per item) read again and logged the failure.
    if (!force && state.triedAt != null && now >= state.triedAt && now - state.triedAt < every) return status();
    if (pending) return await pending;
    pending = (async () => {
        state.triedAt = now;
        refusedDuringLook = new Set();
        try {
            const reading = await reader({ now });
            // The headroom is asked only when it decides the answer (no host command per look while the machine
            // works), and before the refusals made during this look are merged: one made while it answers stands.
            // No machine takes a job, whether or not a full lane is the reason said (stand-in.js reads it: idle()).
            const idle = decide({ ...reading, full: [] }, { now, graceMs: holdMs() }).reason === 'no_taker';
            const held = idle && await headroomHolds();
            const late = [...refusedDuringLook].filter((a) => !(reading.full || []).includes(a));
            const merged = late.length ? { ...reading, full: [...(reading.full || []), ...late].sort() } : reading;
            state.lookedAt = now;
            state.failed = false;
            state.idle = idle && !held;
            let next = decide(merged, { now, graceMs: holdMs() });
            if (next.reason === 'no_taker' && held) next = { reason: null, full: next.full };
            const wasAway = state.away;
            note(next, now, next.reason === 'no_taker' ? reading.dueSinceMs : now);
            if (wasAway && !state.away) await leaveQueue();
        } catch (err) {
            state.failed = true;
            state.idle = false;   // an unread state is never "no machine": the stand-in waits
            console.warn('[Jobs] work machine look:', err.message);
        } finally { refusedDuringLook = null; }
        return status();
    })();
    try { return await pending; } finally { pending = null; }
}

/** The machine is back: the backlog's jobs that serve nobody any more leave the queue (queue.js dropMoot), said once.
 *  Its order is the heavy lane's claim (queue.js needOrder). A failure is logged; the next return tries again. */
async function leaveQueue() {
    if (require('../drill').enabled) return;   // a restore drill writes nothing
    try {
        const queue = require('./queue');
        const r = await queue.dropMoot(queue.typesInLane('heavy'));
        if (r.gone + r.private) console.log(`[Jobs] work machine back: ${r.gone + r.private} job(s) left the queue (${r.gone} of a deleted item, ${r.private} hover pictures of a private recording)`);
    } catch (err) { console.warn('[Jobs] work machine back: the queue could not be cleaned:', err.message); }
}

/** An enqueue of this tenant's heavy lane was refused as full (queue.js): away at once, without waiting for a look. */
function noteFull(appId, { now = clock() } = {}) {
    if (!appId) return;
    if (refusedDuringLook) refusedDuringLook.add(appId);
    if (state.full.has(appId)) return;
    note({ reason: 'queue_full', full: [...state.full, appId].sort() }, now);
}

/** Whether the system's own sweeps and lazy queueing may ask for this tenant now (false while its lane is full). While
 *  away it also starts the next look when one is due, so the state clears where no worker ticks (MEDIA_JOBS_ENABLED=0). */
function asking(appId) {
    if (state.away) check().catch(() => {});
    return !state.full.has(appId);
}
/** Whether no machine takes heavy jobs (the worker's enrichment sweeps wait then). */
function noTaker() { return state.reason === 'no_taker'; }
/** Whether no machine has taken a heavy job for NO_TAKER_MS at the last look, also while a full lane is the reason
 *  said (stand-in.js makes the hover pictures of new recordings itself then). */
function idle() { return state.idle; }

function status() {
    return {
        away: state.away, reason: state.reason, since: state.since == null ? null : new Date(state.since).toISOString(),
        full: [...state.full], looked_at: state.lookedAt == null ? null : new Date(state.lookedAt).toISOString(),
        read_failed: state.failed,
    };
}

/** The /api/ready check (optional): ok, or "work machine away since …" (degraded). */
async function readyCheck({ now = clock() } = {}) {
    const s = await check({ now });
    if (s.looked_at == null) return { skipped: 'media_jobs could not be read yet' };   // never a pretend pass
    if (s.read_failed) return { skipped: 'media_jobs could not be read at the last look', detail: s };   // nor a stale one
    if (!s.away) return { ok: true, detail: s };
    return { ok: false, error: `work machine away since ${s.since}: ${WHY[s.reason]}${s.full.length ? ` (${s.full.join(', ')})` : ''}`, detail: s };
}

function _reset({ read = readJobs, now = () => Date.now() } = {}) {
    reader = read;
    clock = now;
    pending = null;
    refusedDuringLook = null;
    state = { away: false, reason: null, since: null, full: new Set(), lookedAt: null, triedAt: null, failed: false, idle: false };
}

module.exports = { check, decide, noteFull, asking, noTaker, idle, status, readyCheck, readJobs, takenSince, STAND_IN, NO_TAKER_MS, LOOK_AWAY_MS, PRESENT_LOOK_MS, _reset };
