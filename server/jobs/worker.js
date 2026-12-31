/**
 * OpenVibe.Media — job worker (docs/object-model.md#jobs)
 *
 * Runs media_jobs in-process, in two lanes so a long split never holds up a thumbnail:
 *   light  thumbnail.regenerate, invariant.scan      MEDIA_JOBS_LIGHT_CONCURRENCY (2)
 *   heavy  object.split, object.remux, object.cmaf, object.pack, rendition.create    MEDIA_JOBS_HEAVY_CONCURRENCY (1); waits while a
 *                                                     recording runs unless MEDIA_JOBS_HEAVY_WHILE_RECORDING=1 (at
 *                                                     most MEDIA_JOBS_HEAVY_MAX_WAIT_MIN each, 60; then one at a time),
 *                                                     and while the host's headroom says defer (MEDIA_HEADROOM_CMD, off)
 *   finalize  vod.finalize                            MEDIA_JOBS_FINALIZE_CONCURRENCY (1); runs while recording
 *                                                     (it is the work the recorder does when a stream ends)
 *   clips  clip.cut                                   MEDIA_JOBS_CLIPS_CONCURRENCY (2); runs while recording (people
 *                                                     clip live streams and wait for the result)
 *   playback attachment.playback                        MEDIA_JOBS_PLAYBACK_CONCURRENCY (1); the composer's web copy of a
 *                                                     video (one ffmpeg run; it must not hold the heavy lane)
 *   sound  sound.render                               MEDIA_JOBS_SOUND_CONCURRENCY (1); runs while recording (an audio-only
 *                                                     decode is small, and a moment is cut while the stream goes on)
 *
 * A running job holds a lease (MEDIA_JOBS_LEASE_S) that a heartbeat renews; the heartbeat also notices
 * an owner's cancel request. Every write about the job carries the claim's lease_token (queue.js,
 * Fencing): a heartbeat that finds the job taken from it aborts the handler, and whatever it reports
 * then is refused as stale. At start every job left `running` by the previous process is retried (or
 * failed when out of attempts). A failed attempt is retried with backoff unless the handler says the
 * failure is permanent. Handlers get { signal, checkpoint, saveCheckpoint(cp, alsoInTx) } and resume
 * from the checkpoint on a retry.
 *
 * Scheduling: the size-invariant validator (invariant.scan) is enqueued per tenant every
 * MEDIA_INVARIANT_SCAN_HOURS (it proposes split/remux jobs; it never runs them). Orphaned recordings
 * get a vod.finalize every MEDIA_FINALIZE_SWEEP_S (server/jobs/vod-finalize.js). The storage orphan
 * report (storage.orphans.scan, report only) runs every MEDIA_ORPHAN_SCAN_DAYS under queue.SYSTEM_APP;
 * storage.move.cleanup (alerts on placement moves that failed three times) every MEDIA_MOVE_CLEANUP_MINUTES.
 * Stored VODs with no usable picture get a thumbnail.regenerate a few at a time every
 * MEDIA_THUMBNAIL_BACKFILL_MIN (server/jobs/thumbnail.js sweepMissing; 0 = never). Each tick may look whether a work
 * machine takes the heavy jobs (work-machine.js: every minute, every 3 min while away); the enrichment sweeps wait while none does,
 * and the hover pictures of new recordings are made here meanwhile (stand-in.js, MEDIA_STAND_IN_PICTURES).
 */
'use strict';

const config = require('../config');
const db = require('../db/database');
const queue = require('./queue');
const headroom = require('./headroom');
const loopWatch = require('../loop-watch');

const cfg = () => config.jobs;
const running = new Map();        // job id -> { ac, lane }
let timer = null;
let started = false;
let ticking = false;
let lastScheduleAt = 0;
let lastSweepAt = 0;

/** The work directories of finished or vanished jobs (derive.sweepWork), at start and hourly. */
async function sweepWorkDirs() {
    try {
        const r = await loopWatch.during('work directory sweep', () => require('./derive').sweepWork());
        if (r.removed.length) console.log(`[Jobs] removed ${r.removed.length} leftover work director${r.removed.length === 1 ? 'y' : 'ies'} (${(r.bytes / 1e9).toFixed(2)} GB) of finished or vanished jobs`);
    } catch (err) { console.warn('[Jobs] work directory sweep:', err.message); }
}
let lastPruneAt = 0;
let lastThumbBackfillAt = 0;
let lastPreviewBackfillAt = 0;
let lastEnrichBackfillAt = 0;
let lastEnrichReadyAt = 0;
let kicked = false;

function lanes() {
    const types = queue.typeNames();
    const by = (lane) => types.filter(t => queue.typeSpec(t).lane === lane);
    return [
        { name: 'light', types: by('light'), max: cfg().lightConcurrency },
        { name: 'heavy', types: by('heavy'), max: cfg().heavyConcurrency },
        { name: 'finalize', types: by('finalize'), max: cfg().finalizeConcurrency },
        { name: 'clips', types: by('clips'), max: cfg().clipsConcurrency || 2 },
        { name: 'playback', types: by('playback'), max: cfg().playbackConcurrency || 1 },
        { name: 'sound', types: by('sound'), max: cfg().soundConcurrency || 1 },
    ];
}

function inLane(name) {
    let n = 0;
    for (const r of running.values()) if (r.lane === name) n++;
    return n;
}

function recordingActive() {
    try { return require('../vod/recorder').activeCount() > 0; } catch { return false; }
}

function backoffS(spec, attempt) {
    if (typeof spec.backoffS === 'function') return spec.backoffS(attempt);
    return Math.min(3600, 30 * 4 ** Math.max(0, attempt - 1));   // 30 s, 2 min, 8 min, 32 min, 1 h
}

/** Run one claimed job to its end. Never throws. */
async function execute(row, laneName) {
    const spec = queue.typeSpec(row.job_type);
    const ac = new AbortController();
    running.set(row.id, { ac, lane: laneName });
    const leaseS = cfg().leaseS;
    const token = row.lease_token;
    let cancelRequested = !!row.cancel_requested;
    const beat = setInterval(async () => {
        try {
            const r = await queue.renew(row.id, { leaseS, token });
            if (!r.held) { clearInterval(beat); ac.abort(new queue.JobError('media.job.lease_lost', 'this worker no longer holds the job', { permanent: true })); return; }
            if (r.cancelRequested && !cancelRequested) { cancelRequested = true; ac.abort(new Error('cancelled by its owner')); }
        } catch { /* next beat */ }
    }, Math.max(1000, Math.floor(leaseS * 1000 / 3)));
    if (beat.unref) beat.unref();
    const timeoutMs = spec ? (typeof spec.timeoutMs === 'function' ? spec.timeoutMs(row) : spec.timeoutMs) : 1000;
    const limit = setTimeout(() => ac.abort(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    if (limit.unref) limit.unref();
    if (cancelRequested) ac.abort(new Error('cancelled by its owner'));

    const ctx = {
        signal: ac.signal,
        checkpoint: queue.parseJson(row.checkpoint, null),
        attempt: row.attempts,
        saveCheckpoint: async (cp, alsoInTx) => { await queue.saveCheckpoint(row.id, cp, alsoInTx, { token }); ctx.checkpoint = cp; },
        cancelled: () => cancelRequested,
    };
    try {
        if (!spec) throw new queue.JobError('media.job.unknown_type', `No handler for ${row.job_type}`, { permanent: true });
        const result = await loopWatch.during(`${row.job_type} ${row.id}`, () => spec.run(queue.jobPublic(row), ctx));
        await queue.succeed(row.id, result, { token });
    } catch (err) {
        const fresh = await queue.get(row.id);
        if (cancelRequested || (fresh && fresh.cancel_requested)) {
            await queue.markCancelled(row.id, { result: ctx.checkpoint ? { checkpoint: ctx.checkpoint } : null, token });
        } else if (require('../placement/b2-reads').isDeferred(err)) {
            await queue.defer(row.id, { retryInS: err.retryAfterS, token });
        } else {
            const permanent = !!(err && err.permanent);
            const attempts = fresh ? fresh.attempts : row.attempts;
            const code = (err && err.code) || null;
            const more = !permanent && code !== 'media_unavailable' && attempts < (fresh ? fresh.max_attempts : row.max_attempts);
            const retryIn = err && err.retryAfterS != null ? err.retryAfterS : backoffS(spec || {}, attempts);
            const provenance = { ...(err && err.sourceId != null ? { source_id: Number(err.sourceId) } : {}), ...(err && err.sourceSig != null ? { source_sig: String(err.sourceSig) } : {}), ...(err && err.noFrame === true ? { no_frame: true } : {}) };
            const failResult = code === 'media_unavailable'
                ? { skipped: true, reason: 'media_unavailable', message: (err && err.message) || String(err), ...provenance }
                : (Object.keys(provenance).length ? provenance : null);
            const failed = await queue.fail(row.id, { message: (err && err.message) || String(err), code, retryInS: more ? retryIn : null, token, ...(failResult ? { result: failResult } : {}) });
            if (failed && !more) console.warn(`[Jobs] ${row.job_type} ${row.id} failed: ${(err && err.message) || err}`);
        }
    } finally {
        clearInterval(beat);
        clearTimeout(limit);
        running.delete(row.id);
        kick();
    }
}

/**
 * Run this queued job now, outside the lane limits: the v1 thumbnail route does this so a request
 * is answered as promptly as before the job system (ffmpeg per request, deduplicated per item).
 * Resolves when it finishes; resolves null when someone else already took it.
 */
async function runNow(id) {
    const row = await queue.claim([], { id, leaseS: cfg().leaseS });
    if (!row) return null;
    await execute(row, 'direct');
    return await queue.get(id);
}

async function scheduleInvariantScans(nowMs = Date.now()) {
    const hours = cfg().invariantScanHours;
    if (!hours || hours <= 0) return 0;
    const periodMs = hours * 3600 * 1000;
    const period = Math.floor(nowMs / periodMs);
    let n = 0;
    const tenants = await db.all(`SELECT DISTINCT app_id FROM media_objects WHERE kind IN ('vod', 'clip') AND visibility != 'private' AND lifecycle_status = 'ready'`);
    for (const { app_id: appId } of tenants) {
        try {
            const r = await queue.enqueue({ appId, type: 'invariant.scan', params: {}, idempotencyKey: `invariant.scan:${hours}h:${period}`, createdBy: 'system:schedule' });
            if (r.created) n++;
        } catch (err) { console.warn(`[Jobs] could not schedule invariant.scan for ${appId}: ${err.message}`); }
    }
    return n;
}

/** The enrichment runs due at `now` (tick): the timed backfill (enrich-backfill.js sweep; off unless
 *  MEDIA_ENRICH_BACKFILL_MIN): live, new, then older; and, while MEDIA_ENRICH_ON_READY is on, the ready path's
 *  catch-up (sweepReady): a new video whose queueing found its room full or failed is queued once room opens, not
 *  left without hover pictures. Both run from the first tick after boot. A failure is logged and tried next time. */
async function enrichSweeps(now = Date.now()) {
    // While no machine takes heavy jobs they ask nothing: the work machine's look (work-machine.js) says when it is back.
    if (require('./work-machine').noTaker()) return;
    const enrich = require('./enrich-backfill');
    const enrichMs = cfg().enrichBackfillMin * 60 * 1000;
    if (enrichMs > 0 && now - lastEnrichBackfillAt > enrichMs) {
        lastEnrichBackfillAt = now;
        try { await loopWatch.during('enrichment backfill', () => enrich.sweep({ now })); }
        catch (err) { console.warn('[Jobs] enrichment backfill:', err.message); }
    }
    if (cfg().enrichOnReady && now - lastEnrichReadyAt > enrich.READY_SWEEP_MS) {
        lastEnrichReadyAt = now;
        try { await loopWatch.during('enrichment catch-up', () => enrich.sweepReady({ now })); }
        catch (err) { console.warn('[Jobs] enrichment catch-up:', err.message); }
    }
}

async function tick() {
    if (ticking) { kicked = true; return; }
    ticking = true;
    try {
        do {
            kicked = false;
            await queue.recoverInterrupted({ except: new Set(running.keys()) });
            const now = Date.now();
            if (now - lastScheduleAt > 10 * 60 * 1000) {
                lastScheduleAt = now;
                await scheduleInvariantScans(now);
                try { await require('./duration-reconcile').schedule(now); } catch (err) { console.warn('[Jobs] duration reconcile schedule:', err.message); }
                try { await require('./content-hash').schedule(now); } catch (err) { console.warn('[Jobs] content hash schedule:', err.message); }
                try { await require('./storage-orphans').schedule(now); } catch (err) { console.warn('[Jobs] storage orphan scan schedule:', err.message); }
                try { await require('./move-cleanup').schedule(now); } catch (err) { console.warn('[Jobs] move cleanup schedule:', err.message); }
                try { await require('./recording-cleanup').schedule(now); } catch (err) { console.warn('[Jobs] recording clean-up schedule:', err.message); }
            }
            try { await require('./vod-finalize').sweepOrphans({ now }); } catch (err) { console.warn('[Jobs] orphan sweep:', err.message); }
            // Stored VODs with no usable picture: a few thumbnail.regenerate jobs at a time (due based, so a
            // broken file is not retried every sweep). Runs from the first tick after boot.
            const backfillMs = cfg().thumbnailBackfillMin * 60 * 1000;
            if (backfillMs > 0 && now - lastThumbBackfillAt > backfillMs) {
                lastThumbBackfillAt = now;
                try { await loopWatch.during('thumbnail backfill', () => require('./thumbnail').sweepMissing({ now, limit: cfg().thumbnailBackfillBatch })); }
                catch (err) { console.warn('[Jobs] thumbnail backfill:', err.message); }
                if (cfg().thumbnailDarkRedo) {
                    try { await require('./thumbnail').sweepDarkRedo({ now }); }
                    catch (err) { console.warn('[Jobs] thumbnail dark redo:', err.message); }
                }
            }
            // Hover previews for recent recordings and clips first: a small batch each time (server/jobs/preview.js).
            const previewMs = cfg().previewBackfillMin * 60 * 1000;
            if (previewMs > 0 && now - lastPreviewBackfillAt > previewMs) {
                lastPreviewBackfillAt = now;
                try { await loopWatch.during('preview backfill', () => require('./preview').sweepMissing({ now, limit: cfg().previewBackfillBatch })); }
                catch (err) { console.warn('[Jobs] preview backfill:', err.message); }
            }
            try { await require('./work-machine').check({ now }); } catch (err) { console.warn('[Jobs] work machine look:', err.message); }
            // While no machine takes a job, the hover pictures of new recordings are made here, gently (stand-in.js).
            if (started) { try { await require('./stand-in').tick({ now }); } catch (err) { console.warn('[Jobs] stand-in:', err.message); } }
            await enrichSweeps(now);
            if (now - lastSweepAt > 3600 * 1000) {
                lastSweepAt = now;
                await sweepWorkDirs();
            }
            if (now - lastPruneAt > 6 * 3600 * 1000) {
                lastPruneAt = now;
                try { const n = await queue.prune({ days: cfg().retentionDays }); if (n) console.log(`[Jobs] pruned ${n} finished thumbnail/hash job(s)`); } catch { /* next time */ }
            }
            for (const lane of lanes()) {
                // While somebody records, only a heavy job that has waited its hour goes, and one at a time.
                const held = lane.name === 'heavy' && !cfg().heavyWhileRecording && recordingActive();
                if (held && !cfg().heavyMaxWaitMin) continue;
                const max = held ? 1 : lane.max;
                const waited = held ? { waitedS: cfg().heavyMaxWaitMin * 60 } : {};
                // Batch work asks the host first (headroom.js; off unless MEDIA_HEADROOM_CMD): the other lanes never wait.
                if (lane.name === 'heavy' && inLane('heavy') < max && (await headroom.ask()).batch === 'defer') {
                    // Each job it leaves queued counts once per defer run: media_headroom_held_total{work="heavy_job"}.
                    // Only the jobs this tick could have claimed (while somebody records, those that waited their hour),
                    // all of them (limit null): any cut kept returning the same oldest ids, so a job queued after them never
                    // counted (at 100, then at 10,000). At most 50 per tenant and lane are queued, read every poll only while deferred.
                    try { headroom.held('heavy_job', await queue.dueIds(lane.types, { ...waited, limit: null }), { all: true }); } catch (err) { console.warn('[Jobs] headroom held count:', err.message); }
                    continue;
                }
                // A stopped worker claims nothing more (11-18: a tick already under way when stop() ran claimed a job
                // queued after it, so runNow found it taken; at a deploy's stop it left a job leased until expiry).
                while (started && inLane(lane.name) < max) {
                    const row = await queue.claim(lane.types, { leaseS: cfg().leaseS, ...waited, byNeed: lane.name === 'heavy' });
                    if (!row) break;
                    execute(row, lane.name).catch((err) => console.warn(`[Jobs] ${row.id}: ${err.message}`));   // runs in its lane; the loop claims the next
                }
            }
        } while (kicked && started);
    } catch (err) {
        console.warn('[Jobs] tick:', err.message);
    } finally {
        ticking = false;
    }
}

/** Look for work now (after an enqueue or approval). */
function kick() {
    if (!started) return;
    setImmediate(() => { tick().catch(() => {}); });
}

/** Ask a job running in this process to stop (its owner cancelled it). */
function abort(id) {
    const r = running.get(id);
    if (r) r.ac.abort(new Error('cancelled by its owner'));
    return !!r;
}

async function start() {
    if (started || !cfg().enabled) return false;
    started = true;
    // Every running row is from a dead process — except one this process is running right now (runNow on a request,
    // or a job claimed before start()): failing it here would refuse its own result as stale (jobs.test.js flaked on it).
    const n = await queue.recoverInterrupted({ all: true, except: new Set(running.keys()) });
    if (n) console.log(`[Jobs] ${n} job(s) interrupted by the restart were requeued or failed`);
    // A job the restart failed for good left its work directory behind: sweep it now (and hourly from tick()).
    lastSweepAt = Date.now();
    await sweepWorkDirs();
    lastScheduleAt = Date.now();           // the first scheduled scan waits a few minutes after boot
    timer = setInterval(() => { tick().catch(() => {}); }, cfg().pollMs);
    if (timer.unref) timer.unref();
    setTimeout(() => { tick().catch(() => {}); }, 1000).unref?.();
    console.log(`[Jobs] worker started (light ${cfg().lightConcurrency}, heavy ${cfg().heavyConcurrency}, poll ${cfg().pollMs} ms)`);
    return true;
}

/** Stop polling and abort running jobs; they are requeued at the next start. */
function stop() {
    started = false;
    if (timer) clearInterval(timer);
    timer = null;
    for (const r of running.values()) r.ac.abort(new Error('the service is stopping'));
    require('./stand-in').stop();
}

async function status() {
    return { enabled: cfg().enabled, started, running: [...running.entries()].map(([id, r]) => ({ id, lane: r.lane })), counts: await queue.counts(), stale_refused: queue.staleStats(), headroom: headroom.last(), stand_in: require('./stand-in').status() };
}

module.exports = { start, stop, kick, tick, abort, runNow, execute, status, scheduleInvariantScans, enrichSweeps, isStarted: () => started, _running: running };
