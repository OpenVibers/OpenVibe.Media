/**
 * OpenVibe.Media — job queue (media_jobs; docs/object-model.md#jobs)
 *
 * States:
 *   proposed   waiting for its owner to decide (approve -> queued, cancel -> cancelled). The worker never
 *              picks it up: the size-invariant validator proposes split/remux jobs this way.
 *   queued     due when run_after has passed
 *   running    held by the worker (lease_until renewed while it runs; lease_token names the claim)
 *   succeeded | failed | cancelled   finished
 *
 * Every state change and its media.job.<transition> event commit in ONE PostgreSQL transaction (the same
 * rule as announce(), see events.js): an event exists if and only if its change committed.
 * The relay is woken after the commit. Job events go to OpenVibe.Events.
 *
 * Fencing: a claim writes a fresh random lease_token on the row and hands it to its holder. Renewing
 * the lease, saving a checkpoint and every way out of 'running' (succeed, fail, markCancelled) match
 * the job id AND that token, so a holder that lost the job (its lease ran out and recovery requeued
 * it, and maybe another claim took it) can no longer write it: its completion is refused, logged and
 * counted (staleStats(), the bus event 'stale', media_job_stale_completions_total) instead of
 * overwriting what the current holder does. Rows claimed before the column existed have a NULL token,
 * which only a NULL token matches (boot recovery reads the row's token and passes it back).
 *
 * Idempotency: a key is unique per tenant. A repeat with the same key and the same request (type,
 * object, params) answers with the job it made; a different request under a used key is a conflict.
 * `dedupeActive` instead joins an identical job that is still queued or running (thumbnail requests).
 */
'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { ids } = require('openvibe-contracts');
const db = require('../db/database');
const events = require('../events');

const STATUSES = ['proposed', 'queued', 'running', 'succeeded', 'failed', 'cancelled'];
const FINISHED = ['succeeded', 'failed', 'cancelled'];
const ACTIVE = ['queued', 'running'];
// Queued + running jobs one tenant may have IN ONE LANE (proposals excluded). Per lane: the heavy lane waits while a
// recording runs (worker.js), and on 2026-10-13 a day of back-to-back streams left 50 paused transcodes holding a single
// tenant-wide cap, so every thumbnail and content hash of the new recordings was refused (429) for hours.
const MAX_ACTIVE_PER_TENANT = 50;
// Service-wide maintenance jobs (storage.orphans.scan) belong to no tenant: they run under this app id,
// which has no apps row, so no API credential reaches them, and they announce no events.
const SYSTEM_APP = '_media';

const bus = new EventEmitter();
bus.setMaxListeners(0);

class JobError extends Error {
    /** code: stable machine code; permanent: never retried; status: HTTP status for API answers. */
    constructor(code, message, { permanent = false, status = 400, retryAfterS = null } = {}) {
        super(message);
        this.code = code;
        this.permanent = permanent;
        this.status = status;
        this.retryAfterS = retryAfterS;
    }
}

// ── Types (registered by server/jobs/types.js) ───────────────

const TYPES = new Map();
let builtinsLoaded = false;
function loadBuiltins() {
    if (builtinsLoaded) return;
    builtinsLoaded = true;
    require('./types');
}

/**
 * spec: { lane: 'light'|'heavy', maxAttempts, timeoutMs, needsObject, validate(ctx) -> params, run(job, ctx) -> result,
 *         backoffS(attempt) }
 */
function register(type, spec) {
    TYPES.set(type, { lane: 'light', maxAttempts: 3, timeoutMs: 10 * 60 * 1000, needsObject: false, ...spec, type });
}
function typeSpec(type) {
    loadBuiltins();
    return TYPES.get(type) || null;
}
/** The job types that run in `lane` (the per-tenant cap counts one lane). */
function typesInLane(lane) {
    loadBuiltins();
    return [...TYPES.values()].filter((s) => s.lane === lane).map((s) => s.type);
}
function typeNames() {
    loadBuiltins();
    return [...TYPES.keys()];
}

// ── Helpers ──────────────────────────────────────────────────

function parseJson(s, fallback) {
    if (s == null || s === '') return fallback;
    try { return JSON.parse(s); } catch { return fallback; }
}

/** JSON with sorted keys, so the same params always hash the same. */
function canonical(v) {
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
    return JSON.stringify(v === undefined ? null : v);
}
function requestHash(type, objectId, params) {
    return crypto.createHash('sha256').update(canonical({ type, object_id: objectId || null, params: params || {} })).digest('hex');
}

async function get(id) {
    return id ? await db.get('SELECT * FROM media_jobs WHERE id = ?', [String(id)]) : null;
}
async function getForApp(id, appId) {
    const row = await get(id);
    return row && row.app_id === appId ? row : null;
}

function jobPublic(row) {
    if (!row) return null;
    return {
        id: row.id,
        app_id: row.app_id,
        object_id: row.object_id || null,
        type: row.job_type,
        status: row.status,
        params: parseJson(row.params, {}),
        result: parseJson(row.result, null),
        error: row.error || null,
        error_code: row.error_code || null,
        attempts: row.attempts,
        max_attempts: row.max_attempts,
        run_after: row.run_after || null,
        cancel_requested: !!row.cancel_requested,
        idempotency_key: row.idempotency_key || null,
        created_by: row.created_by || null,
        owner_user_id: row.owner_user_id ?? null,
        decided_by: row.decided_by || null,
        decided_at: row.decided_at || null,
        created_at: row.created_at,
        updated_at: row.updated_at,
        started_at: row.started_at || null,
        finished_at: row.finished_at || null,
    };
}

/** An ISO 8601 UTC ('…T…Z') time from a `YYYY-MM-DD HH:MM:SS` (UTC) text timestamp, as the migrations store them, or null. */
function isoTime(v) {
    if (v == null || v === '') return null;
    const s = String(v);
    const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * The media.job.<transition> event payload: the job's identity, state, counters and times, and whether
 * it has a result. Deliberately not the tenant's params, the idempotency key, the free-text error, the
 * result (a thumbnail URL of a private VOD, for one), created_by/decided_by or owner_user_id (tenant-local
 * user ids): events travel beyond the tenant, and a consumer that needs those GETs the job with its own
 * tenant-scoped token (GET /api/v2/:app/jobs/:id, queue.jobPublic, unchanged).
 */
function jobEvent(row) {
    if (!row) return null;
    return {
        id: row.id,
        app_id: row.app_id,
        object_id: row.object_id || null,
        type: row.job_type,
        status: row.status,
        attempts: row.attempts,
        max_attempts: row.max_attempts,
        error_code: row.error_code || null,
        cancel_requested: !!row.cancel_requested,
        has_result: parseJson(row.result, null) != null,
        run_after: isoTime(row.run_after),
        decided_at: isoTime(row.decided_at),
        created_at: isoTime(row.created_at),
        updated_at: isoTime(row.updated_at),
        started_at: isoTime(row.started_at),
        finished_at: isoTime(row.finished_at),
    };
}

/**
 * Run `change()` and, when it reports a change, queue media.job.<transition> for the job, in one
 * transaction; wake the relay and tell waiters after the commit. Returns the job row, or null when
 * `change()` changed nothing (a lost race: the caller decides what that means).
 */
async function commit(id, transition, change) {
    let row = null;
    let said = null;
    await db.getDb().tx(async () => {
        if (!await change()) return;
        row = await get(id);
        // A function: the transition the change chose under its lock (requeueOrCancel).
        said = typeof transition === 'function' ? transition() : transition;
        if (said) await events.recordJob(said, jobEvent(row));
    });
    if (row) {
        if (said) events.kick();
        bus.emit('change', row);
        if (FINISHED.includes(row.status)) bus.emit(`finished:${row.id}`, row);
    }
    return row;
}

/**
 * `fence`: { token } adds AND lease_token IS <token> (a NULL token matches only an unleased row);
 * { expired: true } also requires the lease to have run out (recovery taking a job over).
 */
async function update(id, fromStatuses, sets, params = [], fence = null) {
    const from = Array.isArray(fromStatuses) ? fromStatuses : [fromStatuses];
    let where = `id = ? AND status IN (${from.map(() => '?').join(', ')})`;
    const args = [...params, id, ...from];
    if (fence) {
        where += ' AND lease_token IS NOT DISTINCT FROM ?';
        args.push(fence.token == null ? null : String(fence.token));
        if (fence.expired) where += " AND (lease_until IS NULL OR lease_until < datetime('now'))";
    }
    return (await db.run(`UPDATE media_jobs SET ${sets}, updated_at = ov_now() WHERE ${where}`, args)).changes > 0;
}

// ── Fencing ──────────────────────────────────────────────────

const stale = { succeed: 0, fail: 0, cancel: 0, renew: 0, checkpoint: 0 };
function newLeaseToken() { return crypto.randomBytes(16).toString('hex'); }

/** A holder's write was refused because its claim no longer holds the job: log, count, tell listeners. */
async function refuseStale(action, id) {
    stale[action] = (stale[action] || 0) + 1;
    const now = await get(id);
    const where = !now ? 'it no longer exists' : now.status === 'running' ? 'another claim holds it' : `it is ${now.status} now`;
    console.warn(`[Jobs] refused a stale ${action} of ${id} from a holder that lost it (${where})`);
    bus.emit('stale', { action, id, status: now ? now.status : null });
}
/** Stale writes refused since boot, by action. */
function staleStats() { return { ...stale }; }

/** The holder's own write marks the machine's work (worked_at, work-machine.js readJobs); recovery taking an expired
 *  lease over is nobody's work, and an owner's decision (cancel, approve) never touches it. */
function worked(fence) { return fence && fence.takeover ? '' : ', worked_at = ov_now()'; }

/** The fence a worker-side call passes: its claim's token (required: undefined is refused as stale). */
function holder(opts, action, id) {
    if (!opts || !Object.prototype.hasOwnProperty.call(opts, 'token')) throw new Error(`queue.${action}(${id}) needs the claim's { token }`);
    return { token: opts.token, expired: !!opts.expired, takeover: !!opts.takeover };
}

// ── Enqueue ──────────────────────────────────────────────────

/**
 * enqueue({ appId, type, objectId, params, status: 'queued'|'proposed', idempotencyKey, dedupeActive,
 *           createdBy, ownerUserId, maxAttempts, runAfterS, unless })
 *   -> { job, created, replayed, deduped, blocked }
 * `unless`: an async check run under the tenant's enqueue lock, after the key: a row it returns means the work is
 * already on record, so nothing is written ({ job: that row, created: false, blocked: true }). A scan checks again
 * there, so two scans at once cannot both find "nothing on record" and both propose.
 * Throws JobError: media.job.unknown_type, media.job.idempotency_conflict (409), media.job.too_many (429).
 * `params` must already be validated (routes.js / the validator do that through the type's validate()).
 */
async function enqueue({ appId, type, objectId = null, params = {}, status = 'queued', idempotencyKey = null, dedupeActive = false,
    createdBy = null, ownerUserId = null, maxAttempts = null, runAfterS = 0, unless = null }) {
    const spec = typeSpec(type);
    if (!spec) throw new JobError('media.job.unknown_type', `Unknown job type ${type}`, { status: 400, permanent: true });
    if (!['queued', 'proposed'].includes(status)) throw new Error(`a job starts queued or proposed, not ${status}`);
    const key = idempotencyKey == null || idempotencyKey === '' ? null : String(idempotencyKey).slice(0, 200);
    const hash = requestHash(type, objectId, params);
    let out = null;
    const id = `mjob_${ids.ulid()}`;
    await db.getDb().tx(async () => {
        // One enqueue per tenant at a time (an advisory lock per tenant serialises them): the key, the identical active job and the
        // active count below are read with every earlier enqueue of the tenant committed.
        await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.jobs:${appId}`]);
        if (key) {
            const prior = await db.get('SELECT * FROM media_jobs WHERE app_id = ? AND idempotency_key = ?', [appId, key]);
            if (prior) {
                if (prior.request_hash !== hash) {
                    throw new JobError('media.job.idempotency_conflict', 'This Idempotency-Key was used for a different job request', { status: 409, permanent: true });
                }
                out = { job: prior, created: false, replayed: true, deduped: false };
                return;
            }
        }
        if (unless) {
            const there = await unless();
            if (there) { out = { job: there, created: false, replayed: false, deduped: false, blocked: true }; return; }
        }
        if (dedupeActive) {
            const same = await db.get(`SELECT * FROM media_jobs WHERE app_id = ? AND job_type = ? AND request_hash = ? AND status IN ('queued', 'running')
                                 ORDER BY id DESC LIMIT 1`, [appId, type, hash]);
            if (same) { out = { job: same, created: false, replayed: false, deduped: true }; return; }
        }
        if (status === 'queued') {
            const lane = typesInLane(spec.lane);
            // The enrichment backfill's jobs (enrich-backfill.js, at most its batch across all tenants) take none of the tenant's room.
            const active = (await db.get(`SELECT COUNT(*) AS n FROM media_jobs WHERE app_id = ? AND status IN ('queued', 'running')
                                          AND job_type IN (${lane.map(() => '?').join(', ')}) AND COALESCE(created_by, '') NOT LIKE 'system:enrich-%'`, [appId, ...lane])).n;
            if (active >= MAX_ACTIVE_PER_TENANT) {
                // A full heavy lane is said once (work-machine.js), not by every caller per item.
                if (spec.lane === 'heavy') require('./work-machine').noteFull(appId);
                throw new JobError('media.job.too_many', `At most ${MAX_ACTIVE_PER_TENANT} ${spec.lane} jobs may be queued or running per tenant`, { status: 429, retryAfterS: 60 });
            }
        }
        await db.run(`INSERT INTO media_jobs (id, app_id, object_id, job_type, status, idempotency_key, request_hash, params, max_attempts,
                    run_after, created_by, owner_user_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${runAfterS > 0 ? `datetime('now', '+${Math.round(runAfterS)} seconds')` : 'NULL'}, ?, ?)`,
        [id, appId, objectId, type, status, key, hash, JSON.stringify(params || {}),
            Math.max(1, Math.min(10, Number(maxAttempts) || spec.maxAttempts)), createdBy, ownerUserId ?? null]);
        const row = await get(id);
        await events.recordJob(status, jobEvent(row));
        out = { job: row, created: true, replayed: false, deduped: false };
    });
    if (out.created) {
        const notify = () => { events.kick(); bus.emit('change', out.job); };
        const dbHandle = db.getDb();
        if (dbHandle.inTransaction()) dbHandle.afterCommit(notify);
        else notify();
    }
    return out;
}

// ── Owner decisions ──────────────────────────────────────────

/** proposed -> queued. Returns the job, or null when it is not a proposal (any more). */
async function approve(id, { by = null } = {}) {
    return await commit(id, 'queued', async () => await update(id, 'proposed', "status = 'queued', decided_by = ?, decided_at = ov_now(), run_after = NULL", [by]));
}

/**
 * A proposal taken back by the system that made it: proposed -> cancelled, and only while it is still a proposal.
 * Returns the job, or null when it is not a proposal any more (the owner approved it, it runs, it was decided): the
 * owner's decision stands, where cancel() would take back an approved or running job too.
 */
async function withdraw(id, { by = null, reason = null } = {}) {
    return await commit(id, 'cancelled', async () => await update(id, 'proposed',
        `status = 'cancelled', finished_at = ov_now(), decided_by = ?, decided_at = ov_now(),
         error = COALESCE(?::text, error), error_code = CASE WHEN ?::text IS NULL THEN error_code ELSE 'cancelled' END`, [by, reason, reason]));
}

/**
 * Cancel by the owner. proposed/queued -> cancelled at once. A running job gets cancel_requested and
 * stops at its next check (the worker also aborts it in-process); { job, pending: true } until then.
 * Finished jobs: { job, finished: true } and nothing changes.
 */
async function cancel(id, { by = null, reason = null } = {}) {
    const row = await get(id);
    if (!row) return null;
    if (FINISHED.includes(row.status)) return { job: row, finished: true };
    if (row.status === 'running') {
        // Only while it still runs: a holder that sent it back to the queue meanwhile (a retry, a stand-in's put-back)
        // left a queued job, and a flag on that would cancel nothing; it is cancelled from its new state instead.
        const asked = (await db.run("UPDATE media_jobs SET cancel_requested = 1, decided_by = COALESCE(decided_by, ?), updated_at = ov_now() WHERE id = ? AND status = 'running'", [by, id])).changes > 0;
        if (!asked) return await cancel(id, { by, reason });
        try { require('./worker').abort(id); } catch { /* the heartbeat sees the flag */ }
        return { job: await get(id), pending: true };
    }
    const done = await commit(id, 'cancelled', async () => await update(id, ['proposed', 'queued'],
        `status = 'cancelled', finished_at = ov_now(), decided_by = ?, decided_at = ov_now(),
         error = COALESCE(?::text, error), error_code = CASE WHEN ?::text IS NULL THEN error_code ELSE 'cancelled' END`, [by, reason, reason]));
    if (done) return { job: done };
    return await cancel(id, { by, reason });          // it moved on meanwhile (picked up): try again from its new state
}

// ── Worker side ──────────────────────────────────────────────

/** The WHERE of a queued, due job of these types (one ? per type) that claim() may take; `waitedS` as claim(). */
function dueWhere(types, waitedS = 0, p = '') {
    return `${p}status = 'queued' AND ${p}job_type IN (${types.map(() => '?').join(', ')})
                        AND (${p}run_after IS NULL OR ${p}run_after <= datetime('now'))${waitedS > 0 ? ` AND COALESCE(${p}decided_at, ${p}created_at) <= datetime('now', '-${Math.round(waitedS)} seconds')` : ''}`;
}

// Jobs queued because somebody opened the item (a play or a download of an older video), not by a sweep.
const OPENED_BY = ['system:timeline-backfill', 'system:rendition', 'system:startup-tier', 'system:download'];
/**
 * The heavy lane's order (claim byNeed, worker.js), for the backlog a work machine finds when it comes back:
 *   0  somebody waits for it: an API caller's job, or one queued by a play or a download (OPENED_BY), oldest first
 *   1  a public recording or clip made in the last MEDIA_ENRICH_NEW_HOURS: its own work (cut, sizes), newest first
 *   2  the same recordings' hover pictures (system:enrich-*), newest first
 *   3  any other system work, oldest first
 *   4  the hover pictures of other live and new objects, oldest first
 *   5  the hover pictures of older objects (system:enrich-backfill), oldest first
 * A recording counts from its start (created_at), so a stream longer than the window goes with the other work (3).
 */
function needOrder(newSince) {
    const fresh = "o.kind IN ('vod', 'clip') AND o.visibility = 'public' AND o.deleted_at IS NULL AND o.created_at >= ?";
    const opened = `COALESCE(j.created_by, '') NOT LIKE 'system:%' OR j.created_by IN (${OPENED_BY.map(() => '?').join(', ')})`;
    const rank = `CASE WHEN ${opened} THEN 0
        WHEN ${fresh} THEN CASE WHEN j.created_by LIKE 'system:enrich-%' THEN 2 ELSE 1 END
        WHEN j.created_by = 'system:enrich-backfill' THEN 5 WHEN j.created_by LIKE 'system:enrich-%' THEN 4 ELSE 3 END`;
    // Newest first only within 1 and 2: what somebody opened (0) goes oldest first, whether its object is new or not.
    return { sql: `${rank}, CASE WHEN ${opened} THEN NULL WHEN ${fresh} THEN o.created_at END DESC NULLS LAST, j.id`,
        params: [...OPENED_BY, newSince, ...OPENED_BY, newSince] };
}

/**
 * Take the oldest due queued job of these types (or exactly `id`): running, attempts + 1, leased, with
 * a fresh lease_token. Returns the row (its lease_token is the holder's fence) or null. `waitedS`: only a job
 * queued at least that long ago (an approved proposal is queued when it was approved, decided_at, not when proposed).
 * An enrichment job (created_by system:enrich-*, enrich-backfill.js: the hover pictures) waits while any other job of
 * these types is due, so a recording's own work goes first even when it was queued later; of those, one of an older
 * object (system:enrich-backfill) waits behind a live or new one. `byNeed` (the worker's heavy lane): needOrder instead.
 * `by`: written as decided_by (stand-in.js: system:stand-in), so the work machine's look does not take it for a machine;
 * any other claim clears that mark (a stand-in's run a restart interrupted is the machine's then). `fresh` (with `id`,
 * stand-in.js): only a job never started, not cancelled and due, checked under the row's lock in the claim's own
 * transaction, so one a machine started and put back for a retry after the caller read the queue stays the machine's.
 */
async function claim(types, { leaseS = 120, id = null, waitedS = 0, byNeed = false, by = null, fresh = false } = {}) {
    if (!id && !types.length) return null;
    let row = null;
    const need = byNeed && !id ? needOrder(new Date(Date.now() - require('../config').jobs.enrichNewHours * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19)) : null;
    await db.getDb().tx(async () => {
        const next = id
            ? await db.get(`SELECT id FROM media_jobs WHERE id = ? AND status = 'queued'${fresh
                ? " AND started_at IS NULL AND cancel_requested = 0 AND (run_after IS NULL OR run_after <= datetime('now')) FOR UPDATE" : ''}`, [id])
            : need
                ? await db.get(`SELECT j.id FROM media_jobs j LEFT JOIN media_objects o ON o.id = j.object_id WHERE ${dueWhere(types, waitedS, 'j.')}
                        ORDER BY ${need.sql} LIMIT 1`, [...types, ...need.params])
                : await db.get(`SELECT id FROM media_jobs WHERE ${dueWhere(types, waitedS)}
                        ORDER BY CASE WHEN created_by = 'system:enrich-backfill' THEN 2 WHEN created_by LIKE 'system:enrich-%' THEN 1 ELSE 0 END, id LIMIT 1`, types);
        if (!next) return;
        if (!await update(next.id, 'queued', `status = 'running', attempts = attempts + 1, started_at = COALESCE(started_at, ov_now()), worked_at = ov_now(),
                                          lease_until = datetime('now', '+${Math.round(leaseS)} seconds'), run_after = NULL, lease_token = ?${by ? ', decided_by = ?' : ", decided_by = NULLIF(decided_by, 'system:stand-in')"}`,
        by ? [newLeaseToken(), String(by)] : [newLeaseToken()])) return;
        row = await get(next.id);
        await events.recordJob('started', jobEvent(row));
    });
    if (row) { events.kick(); bus.emit('change', row); }
    return row;
}

// A queued system job whose object is gone, or (only the hover pictures) whose recording or clip is private now.
const MOOT_SQL = `(o.id IS NULL OR o.deleted_at IS NOT NULL OR o.lifecycle_status = 'deleted'
    OR (j.created_by LIKE 'system:enrich-%' AND o.kind IN ('vod', 'clip') AND o.visibility = 'private'))`;
/**
 * The work machine is back (work-machine.js): the system's own queued jobs of these types that no longer serve anybody
 * leave the queue (cancelled, with their event): those whose object is gone (no row, deleted), and the hover pictures
 * of a recording or clip made private (nobody else sees them; the enrichment queues one job per object, so a recording
 * made public again gets them by request). A cut or a size of a private recording stays: its owner plays it, and a
 * clip may wait for that cut. A tenant's own jobs are never touched. Each is checked again in its cancel's transaction.
 * → { gone, private } (how many left).
 */
async function dropMoot(types, { by = 'system:work-machine' } = {}) {
    const out = { gone: 0, private: 0 };
    if (!types.length) return out;
    const rows = await db.all(`SELECT j.id FROM media_jobs j LEFT JOIN media_objects o ON o.id = j.object_id
        WHERE j.status = 'queued' AND j.object_id IS NOT NULL AND j.job_type IN (${types.map(() => '?').join(', ')})
          AND j.created_by LIKE 'system:%' AND ${MOOT_SQL} ORDER BY j.id`, types);
    for (const { id } of rows) {
        let why = null;
        const left = await commit(id, 'cancelled', async () => {
            // Changed while it waited (the object restored or made public again): it stays.
            const now = await db.get(`SELECT CASE WHEN o.id IS NULL OR o.deleted_at IS NOT NULL OR o.lifecycle_status = 'deleted' THEN 'gone' ELSE 'private' END AS why
                FROM media_jobs j LEFT JOIN media_objects o ON o.id = j.object_id WHERE j.id = ? AND j.status = 'queued' AND ${MOOT_SQL} FOR UPDATE OF j`, [id]);
            if (!now) return false;
            why = now.why;
            return await update(id, 'queued', `status = 'cancelled', finished_at = ov_now(), decided_by = ?, decided_at = ov_now(),
                error = ?, error_code = 'cancelled'`, [by, why === 'gone' ? 'its object is gone' : 'its recording is private']);
        });
        if (left) out[why]++;
    }
    return out;
}

/**
 * The ids claim() would take next for these types (queued and due; `waitedS` as claim()), oldest first; reads only.
 * `limit` null: every one, read in pages by id (the headroom count needs them all: a held job stays queued, so any cut
 * keeps returning the same oldest ids and never shows one queued after them).
 */
async function dueIds(types, { limit = 100, waitedS = 0 } = {}) {
    if (!types.length) return [];
    if (limit != null) return (await db.all(`SELECT id FROM media_jobs WHERE ${dueWhere(types, waitedS)} ORDER BY id LIMIT ?`, [...types, Math.max(1, Math.floor(limit))])).map((r) => r.id);
    const out = [];
    for (let after = '';;) {
        const page = (await db.all(`SELECT id FROM media_jobs WHERE ${dueWhere(types, waitedS)} AND id > ? ORDER BY id LIMIT ?`, [...types, after, DUE_PAGE])).map((r) => r.id);
        out.push(...page);
        if (page.length < DUE_PAGE) return out;
        after = page[page.length - 1];
    }
}
const DUE_PAGE = 5000;

/**
 * Extend a running job's lease, for the holder of `token` only. Returns { running, held, cancelRequested }:
 * held false = this claim lost the job (refused as stale; the worker aborts its handler).
 */
async function renew(id, opts = {}) {
    const fence = holder(opts, 'renew', id);
    const leaseS = opts.leaseS == null ? 120 : opts.leaseS;
    const held = (await db.run(`UPDATE media_jobs SET lease_until = datetime('now', '+${Math.round(leaseS)} seconds')
                         WHERE id = ? AND status = 'running' AND lease_token IS NOT DISTINCT FROM ?`, [id, fence.token == null ? null : String(fence.token)])).changes > 0;
    if (!held) await refuseStale('renew', id);
    const row = await get(id);
    return { running: !!row && row.status === 'running', held, cancelRequested: !!(row && row.cancel_requested) };
}

/**
 * Save handler progress; `alsoInTx()` (optional) runs in the same transaction (e.g. the object a part
 * became). With `{ token }` (the worker) only the job's holder may: a stale holder's checkpoint and
 * everything alsoInTx did roll back, and it throws media.job.lease_lost.
 */
async function saveCheckpoint(id, checkpoint, alsoInTx = null, opts = null) {
    const fenced = !!(opts && Object.prototype.hasOwnProperty.call(opts, 'token'));
    let lost = false;
    try {
        await db.getDb().tx(async () => {
            if (alsoInTx) await alsoInTx();
            const changes = fenced
                ? (await db.run("UPDATE media_jobs SET checkpoint = ?, updated_at = ov_now() WHERE id = ? AND status = 'running' AND lease_token IS NOT DISTINCT FROM ?",
                    [JSON.stringify(checkpoint), id, opts.token == null ? null : String(opts.token)])).changes
                : (await db.run('UPDATE media_jobs SET checkpoint = ?, updated_at = ov_now() WHERE id = ?', [JSON.stringify(checkpoint), id])).changes;
            if (fenced && !changes) { lost = true; throw new JobError('media.job.lease_lost', 'This worker no longer holds the job', { permanent: true, status: 409 }); }
        });
    } catch (err) {
        if (lost) await refuseStale('checkpoint', id);
        throw err;
    }
}

/** The holder's result: running → succeeded. { token } is the claim's; a stale holder is refused (null). */
async function succeed(id, result, opts) {
    const fence = holder(opts, 'succeed', id);
    const row = await commit(id, 'succeeded', async () => await update(id, 'running',
        "status = 'succeeded', result = ?, error = NULL, error_code = NULL, lease_until = NULL, lease_token = NULL, finished_at = ov_now()" + worked(fence),
        [JSON.stringify(result ?? null)], fence));
    if (!row && !fence.takeover) await refuseStale('succeed', id);
    return row;
}

/**
 * A failed attempt: queued again after `retryInS` (media.job.retrying), or failed for good. { token } is
 * the claim's; a stale holder is refused (null). Recovery passes the token it read with { takeover: true }
 * (and { expired: true } past boot: only while the lease is still run out).
 */
async function fail(id, { message, code = null, retryInS = null, result = null, ...opts }) {
    const fence = holder(opts, 'fail', id);
    const msg = String(message || 'failed').slice(0, 1000);
    let row;
    if (retryInS != null) {
        row = await requeueOrCancel(id, fence,
            `status = 'queued', error = ?, error_code = ?, lease_until = NULL, lease_token = NULL, run_after = datetime('now', '+${Math.max(0, Math.round(retryInS))} seconds')` + worked(fence),
            [msg, code]);
    } else {
        row = await commit(id, 'failed', async () => await update(id, 'running',
            "status = 'failed', error = ?, error_code = ?, result = COALESCE(?, result), lease_until = NULL, lease_token = NULL, finished_at = ov_now()" + worked(fence),
            [msg, code, result == null ? null : JSON.stringify(result)], fence));
    }
    if (!row && !fence.takeover) await refuseStale('fail', id);
    return row;
}

/** Budget waiting is not a failed attempt. Keep the checkpoint, refund only this claim's attempt and lease-fence it. */
async function defer(id, { retryInS, ...opts }) {
    const fence = holder(opts, 'fail', id);
    const row = await requeueOrCancel(id, fence,
        `status = 'queued', error = NULL, error_code = NULL, attempts = GREATEST(0, attempts - 1), lease_until = NULL, lease_token = NULL, run_after = datetime('now', '+${Math.max(1, Math.round(retryInS))} seconds')` + worked(fence),
        []);
    if (!row && !fence.takeover) await refuseStale('fail', id);
    return row;
}

/** A job this server's stand-in took (stand-in.js, claimed `by` it) back to exactly what it was before: queued, due,
 *  never started, no checkpoint, the attempt not counted, so the machine starts it afresh and no half work is kept.
 *  `keepCheckpoint`: a checkpoint that names objects already adopted (sprite sheets) stays, so the next run reuses
 *  them instead of leaving them behind as objects of nobody's sprite. */
async function putBack(id, { keepCheckpoint = false, cancelResult = null, ...opts } = {}) {
    const fence = holder(opts, 'fail', id);
    const row = await requeueOrCancel(id, fence,
        `status = 'queued', error = NULL, error_code = NULL, attempts = GREATEST(0, attempts - 1), lease_until = NULL, lease_token = NULL,
        run_after = NULL, started_at = NULL, worked_at = NULL, decided_by = NULL, decided_at = NULL${keepCheckpoint ? '' : ', checkpoint = NULL'}`, [], { cancelResult });
    if (!row && !fence.takeover) await refuseStale('fail', id);
    return row;
}

const CANCELLED_SETS = "status = 'cancelled', error = 'cancelled by its owner', error_code = 'cancelled', result = COALESCE(?, result), lease_until = NULL, lease_token = NULL, finished_at = ov_now()";

/**
 * A holder sends its running job back to the queue (fail's retry, defer, putBack): under the row's lock, fenced on the
 * claim's token, it reads whether its owner asked to cancel it, and if so the job ends cancelled (media.job.cancelled)
 * instead of queued (media.job.retrying). A cancel between the holder's last read and this write is never queued again;
 * cancel() asks a running job only while it still runs, so the two cannot pass each other. → the row, or null (stale).
 */
async function requeueOrCancel(id, fence, requeueSets, params, { cancelResult = null } = {}) {
    let transition = null;
    return await commit(id, () => transition, async () => {
        const now = await db.get(`SELECT cancel_requested FROM media_jobs WHERE id = ? AND status = 'running' AND lease_token IS NOT DISTINCT FROM ?${fence.expired
            ? " AND (lease_until IS NULL OR lease_until < datetime('now'))" : ''} FOR UPDATE`, [id, fence.token == null ? null : String(fence.token)]);
        if (!now) return false;
        if (Number(now.cancel_requested)) {
            transition = 'cancelled';
            return await update(id, 'running', CANCELLED_SETS + worked(fence), [cancelResult == null ? null : JSON.stringify(cancelResult)], fence);
        }
        transition = 'retrying';
        return await update(id, 'running', requeueSets, params, fence);
    });
}

/** A running job that stopped because its owner cancelled it. { token } as for fail(). */
async function markCancelled(id, { result = null, ...opts } = {}) {
    const fence = holder(opts, 'cancel', id);
    const row = await commit(id, 'cancelled', async () => await update(id, 'running', CANCELLED_SETS + worked(fence),
        [result == null ? null : JSON.stringify(result)], fence));
    if (!row && !fence.takeover) await refuseStale('cancel', id);
    return row;
}

/**
 * Running jobs nobody holds any more: every one at boot (`all`), otherwise those whose lease ran out.
 * `except` = ids this process is running. Each is retried if it has attempts left, else failed.
 */
async function recoverInterrupted({ all = false, except = new Set(), retryInS = 30 } = {}) {
    const rows = await db.all(`SELECT * FROM media_jobs WHERE status = 'running'${all ? '' : " AND (lease_until IS NULL OR lease_until < datetime('now'))"}`);
    let n = 0;
    for (const row of rows) {
        if (except.has(row.id)) continue;
        const why = all ? 'interrupted by a restart' : 'the worker stopped renewing its lease';
        // A takeover, fenced on the token it read (and, past boot, on the lease still being expired):
        // a holder that renewed or finished meanwhile keeps its job.
        const fence = { token: row.lease_token, takeover: true, expired: !all };
        let done;
        if (row.cancel_requested) done = await markCancelled(row.id, fence);
        else if (row.attempts < row.max_attempts) done = await fail(row.id, { message: why, code: 'interrupted', retryInS, ...fence });
        else done = await fail(row.id, { message: why, code: 'interrupted', ...fence });
        if (done) n++;
    }
    return n;
}

/** Wait until the job is finished (or `timeoutMs` passes). Resolves with the row as it is then. */
async function waitFor(id, timeoutMs = 60000) {
    const now = await get(id);
    if (!now || FINISHED.includes(now.status)) return Promise.resolve(now);
    return new Promise((resolve) => {
        const ev = `finished:${id}`;
        const done = async (row) => {
            clearTimeout(t);
            bus.removeListener(ev, done);
            try { resolve(row || await get(id)); }
            catch (err) { console.warn(`[Jobs] wait for ${id}: reading its final state failed: ${err.message}`); resolve(row || null); }
        };
        const t = setTimeout(async () => await done(null), timeoutMs);
        if (t.unref) t.unref();
        bus.on(ev, done);
    });
}

// ── Reads ────────────────────────────────────────────────────

/** Cursor list, newest first. filters: status, type, objectId, ownerUserId (acting user: own jobs + jobs on own objects). */
async function list(appId, { status, type, objectId, cursor, limit = 50, actingUserId = null, soundOwner = null } = {}) {
    const conds = ['j.app_id = ?'], params = [appId];
    if (cursor) { conds.push('j.id < ?'); params.push(String(cursor)); }
    if (status) { conds.push('j.status = ?'); params.push(String(status)); }
    if (type) { conds.push('j.job_type = ?'); params.push(String(type)); }
    if (objectId) { conds.push('j.object_id = ?'); params.push(String(objectId)); }
    if (actingUserId != null) {
        conds.push('(j.owner_user_id = ? OR EXISTS (SELECT 1 FROM media_objects o WHERE o.id = j.object_id AND o.owner_user_id = ?))');
        params.push(actingUserId, actingUserId);
    }
    // soundOwner ({ subject, userId }, a caller acting for a person): a sound's render jobs only of that person's sounds.
    // A restore drill over a backup from before sounds has no media_sounds table (sounds/schema.js): no such job is shown.
    if (soundOwner && !(await require('../sounds/schema').schema()).soundsTable) conds.push("j.job_type != 'sound.render'");
    else if (soundOwner) {
        conds.push(`(j.job_type != 'sound.render' OR EXISTS (SELECT 1 FROM media_sounds s WHERE s.app_id = j.app_id
                      AND s.id = (j.params::jsonb ->> 'sound_id') AND (s.owner_subject = ? OR s.owner_user_id = ?)))`);
        params.push(soundOwner.subject, soundOwner.userId == null ? null : String(soundOwner.userId));
    }
    const n = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const rows = await db.all(`SELECT j.* FROM media_jobs j WHERE ${conds.join(' AND ')} ORDER BY j.id DESC LIMIT ?`, [...params, n + 1]);
    const page = rows.slice(0, n);
    return { jobs: page, next_cursor: rows.length > n ? page[page.length - 1].id : null, limit: n };
}

async function counts() {
    const out = Object.fromEntries(STATUSES.map(s => [s, 0]));
    for (const r of await db.all('SELECT status, COUNT(*) AS n FROM media_jobs GROUP BY status')) out[r.status] = r.n;
    return out;
}

/** Delete finished jobs of high-volume types older than `days` (thumbnail requests, scheduled hashing). Others are kept. */
async function prune({ days = 30, types = ['thumbnail.regenerate', 'object.hash'] } = {}) {
    return (await db.run(`DELETE FROM media_jobs WHERE status IN ('succeeded', 'failed', 'cancelled') AND job_type IN (${types.map(() => '?').join(', ')})
                   AND finished_at < datetime('now', ?)`, [...types, `-${Math.max(1, days)} days`])).changes;
}

/** Whether an enqueue was refused because the tenant's lane is full: every next one is refused the same way for now. */
const isFull = (err) => !!err && err.code === 'media.job.too_many';

module.exports = {
    STATUSES, FINISHED, ACTIVE, MAX_ACTIVE_PER_TENANT, SYSTEM_APP, JobError, bus, isFull,
    register, typeSpec, typeNames, typesInLane, requestHash, parseJson, canonical,
    get, getForApp, jobPublic, jobEvent, list, counts,
    enqueue, approve, cancel, withdraw,
    claim, dueIds, dropMoot, putBack, renew, saveCheckpoint, succeed, fail, defer, markCancelled, recoverInterrupted, waitFor, prune, staleStats,
};
