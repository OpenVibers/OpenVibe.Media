'use strict';
/**
 * Metrics and readiness for OpenVibe.Media (roadmap Track O, openvibe-shared/metrics + /ready).
 *
 *   GET /metrics     Prometheus text; direct loopback callers only (404 through nginx)
 *   GET /api/ready   named checks; 503 only when a required one fails, optional failures → degraded
 *
 * Required (Media cannot serve without them): the store the app serves from (PostgreSQL, or PGlite in development and
 * tests) answers a real query, and every
 * local storage directory accepts a write. Optional (one capability degrades, the rest keeps
 * working): the Network public key (user-JWT and service-token routes; app-key tenants are
 * unaffected), each CONFIGURED remote tier (B2 cold storage, R2 cache; a HeadBucket at most once a
 * minute), the Events outbox, and object_copies: every
 * ready object has a good copy somewhere (server/objects/verify-job.js records it; objects with no
 * good copy are listed by scripts/no-good-copy-report.js). object_copies never fails readiness —
 * Media keeps serving everything else.
 *
 * `instrument()` must run before any route is mounted; `mountReady()` any time after.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const metrics = require('openvibe-shared/metrics');
const { createReadiness, skip } = require('openvibe-shared/ready');

const copyReport = require('./objects/copy-report');
const chunkSessions = require('./vod/chunk-sessions');
const uploadSessions = require('./objects/upload-sessions');
const protectedSessions = require('./protected-sessions');

const OUTBOX_BACKLOG_LIMIT = 1000;

// The generic receipt cache keeps its existing cadence. The expensive
// missing-copy count has its own shared five-minute presentation snapshot.
const NO_GOOD_COPY_MS = copyReport.NO_GOOD_COPY_MS;
const RECEIPTS_CACHE_MS = Math.max(0, Number(process.env.MEDIA_NO_GOOD_COPY_CACHE_MS || (process.env.NODE_ENV === 'production' ? 60_000 : 0)) || 0);
function kept(read, keepMs = RECEIPTS_CACHE_MS, now = () => Date.now()) {
    if (!(keepMs > 0)) return read;
    let hold = null;
    return () => {
        const t = now();
        if (hold && (hold.pending || t - hold.at < keepMs)) return hold.pending || Promise.resolve(hold.value);
        const pending = Promise.resolve().then(read);
        hold = { at: t, pending };
        return pending.then((value) => { if (hold && hold.pending === pending) hold = { at: t, value }; return value; },
            (err) => { if (hold && hold.pending === pending) hold = null; throw err; });
    };
}

/**
 * A count that cannot be answered is unknown (null), never zero: ovhost reads null as unknown and
 * holds the restart. The count is bounded, so a slow database cannot make the whole /api/ready
 * answer late (its own timeout is 2 s) and lose every field.
 */
async function countOrUnknown(fn, timeoutMs = 1500) {
    let timer;
    try {
        const n = Number(await Promise.race([
            Promise.resolve().then(() => fn()),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs); }),
        ]));
        return Number.isFinite(n) ? n : null;
    } catch (err) {
        console.warn('[Ready] protected-session count failed:', err.message);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function instrument(app, { release }) {
    return metrics.instrument(app, {
        service: 'media',
        release,
        // Static brand files: one label for the directory, never the file name.
        normalize: (req) => (!req.route && req.path.startsWith('/assets/') ? '/assets/*' : null),
    });
}

/** Write and remove a probe file: the directory exists and accepts writes. */
function writable(dir) {
    const probe = path.join(dir, `.ready-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
}

function storageDirs(config) {
    return {
        vods: config.vod.path,
        clips: config.vod.clipsPath,
        pastes: config.pastes.path,
        thumbnails: config.thumbnails.path,
        files: config.files.path,
        objects: config.objects.path,
    };
}

/**
 * The store the app serves from, taken from what the caller supplied: the database module (server/db/database.js,
 * its process-wide handle, as server/index.js passes it) or an openvibe-sdk/db handle itself (PGlite or PostgreSQL).
 * Every readiness check and gauge asks that store; a working one is never reported down or degraded because the
 * readiness code reached for a different shape or a second handle.
 */
function storeOf(db) {
    if (db && typeof db.getDb === 'function') {
        return { handle: () => db.getDb(), get: (sql, params) => db.get(sql, params), all: (sql, params) => db.all(sql, params) };
    }
    if (db && typeof db.prepare === 'function') {
        const args = (params = []) => (Array.isArray(params) ? params : [params]);
        return { handle: () => db, get: async (sql, params) => await db.prepare(sql).get(...args(params)), all: async (sql, params) => await db.prepare(sql).all(...args(params)) };
    }
    throw new TypeError('readiness: db must be the database module or an openvibe-sdk/db handle');
}

/** A real round trip on the supplied store that names it (postgresql / pglite); its own ready() when it has one. */
async function storeReady(handle) {
    if (typeof handle.ready === 'function') return await handle.ready();
    const store = handle.store || null;
    try {
        const r = await handle.prepare('SELECT 1 AS ok').get();
        return r && Number(r.ok) === 1 ? { ok: true, detail: { store } } : { ok: false, error: 'unexpected answer' };
    } catch (err) { return { ok: false, error: `${store || 'database'}: ${err.message}` }; }
}

function noGoodCopyReader(db, opts) {
    return copyReport.noGoodCopyReader(db, opts);
}

function domainMetrics(registry, { db: supplied, recorder, events }) {
    const db = storeOf(supplied);
    const noGoodCopy = noGoodCopyReader(db);
    registry.gauge({ name: 'media_recordings_in_progress', help: 'Recordings ffmpeg is writing right now', collect: () => recorder.activeCount() });
    const timelineCache = require('./objects/timeline-cache');
    registry.gauge({ name: 'media_timeline_local_bytes', help: 'Bytes used by local timeline files, including orphan files', collect: () => timelineCache.status().bytes });
    registry.gauge({ name: 'media_timeline_local_evictions', help: 'Local timeline files evicted since process start', collect: () => timelineCache.evictions() });
    // Receipts (plan new 118, objects/tiering.js receipts24h, the reader /me/ops and the tiering report use): the native
    // object decisions of the last 24 hours by action and receipt, so an alert can watch held and failed moves on their
    // own, and the moves waiting out a failed move's back-off now. One read serves both gauges (kept 60 s in
    // production). A read that fails leaves both out of the scrape: unknown, never 0 (alert on absent() as well).
    const receipts = kept(() => require('./objects/tiering').receipts24h({ list: false }));
    registry.gauge({
        name: 'media_tier_object_receipts_24h', help: 'Native object R2 decisions of the last 24 hours as receipts, by action (promote, demote) and receipt (decided = dry run, applied, already, held, refused = other refusals, failed)', labelNames: ['action', 'receipt'],
        collect: async () => {
            const r = await receipts();
            return ['promote', 'demote'].flatMap((action) => Object.entries(r[action]).map(([receipt, n]) => ({ labels: { action, receipt }, value: n })));
        },
    });
    registry.gauge({
        name: 'media_tier_object_moves_waiting_retry', help: 'Native object R2 moves still open whose last try failed within the back-off, so the sweep skips them now, by action', labelNames: ['action'],
        collect: async () => { const r = await receipts(); return ['promote', 'demote'].map((action) => ({ labels: { action }, value: r.backoff[action] })); },
    });
    // target vod: media_tier_decisions (VODs); object: media_object_tier_decisions (native v2 objects), whose
    // outcome dry_run is what the object sweep would have done while its activation gate is off.
    registry.gauge({
        name: 'media_tier_decisions_24h', help: 'R2 promotions and demotions decided in the last 24 hours, by target (vod, object), action and outcome', labelNames: ['target', 'action', 'outcome'],
        collect: async () => {
            const out = [];
            for (const [target, table] of [['vod', 'media_tier_decisions'], ['object', 'media_object_tier_decisions']]) {
                for (const r of await db.all(`SELECT action, outcome, COUNT(*) AS n FROM ${table} WHERE decided_at >= ov_now_iso('-1 day') GROUP BY action, outcome`)) {
                    out.push({ labels: { target, action: r.action, outcome: r.outcome }, value: r.n });
                }
            }
            return out;
        },
    });
    // The last object sweep's count of objects with the demand to promote but over promoteMaxSizeMb (plan new 118,
    // objects/tiering.js oversizeBlockedCount). No series before the first sweep or when its count failed: unknown,
    // never 0. Alert on it together with the sweep's timestamp: the count holds still while no sweep completes.
    const lastObjectSweep = () => require('./objects/tiering').lastSweep();
    registry.gauge({
        name: 'media_tier_oversize_blocked', help: 'Native objects the last object sweep found with the demand to promote to R2 but over promoteMaxSizeMb',
        collect: () => { const s = lastObjectSweep(); const o = s && s.result.oversize_blocked; return o && Number.isFinite(o.count) ? o.count : null; },
    });
    registry.gauge({
        name: 'media_tier_object_sweep_last_run_timestamp_seconds', help: 'When the native object tiering sweep last completed in this process',
        collect: () => { const s = lastObjectSweep(); return s && s.at ? Math.floor(s.at / 1000) : null; },
    });
    registry.gauge({
        name: 'media_object_locations', help: 'Stored copies of media objects by provider and verification state', labelNames: ['provider', 'state'],
        collect: async () => (await db.all('SELECT provider, state, COUNT(*) AS n FROM media_locations GROUP BY provider, state')).map((r) => ({ labels: { provider: r.provider, state: r.state }, value: r.n })),
    });
    registry.gauge({
        name: 'media_objects', help: 'Media objects by lifecycle status', labelNames: ['lifecycle_status'],
        collect: async () => (await db.all('SELECT lifecycle_status, COUNT(*) AS n FROM media_objects GROUP BY lifecycle_status')).map((r) => ({ labels: { lifecycle_status: r.lifecycle_status }, value: r.n })),
    });
    registry.gauge({
        name: 'media_objects_no_good_copy', help: 'Ready media objects with no present or unverified copy anywhere (see scripts/no-good-copy-report.js)',
        collect: async () => (await noGoodCopy()).count ?? undefined,
    });
    registry.gauge({
        name: 'media_objects_no_good_copy_as_of_timestamp_seconds', help: 'When the last known missing-copy count was read (Unix seconds)',
        collect: async () => {
            const { as_of } = await noGoodCopy();
            return as_of == null ? undefined : Date.parse(as_of) / 1000;
        },
    });
    registry.gauge({
        name: 'media_verify_last_run_timestamp_seconds', help: 'When the scheduled copy verification last finished a run',
        collect: async () => {
            const r = await db.get('SELECT finished_at FROM media_verify_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1');
            const t = r ? Date.parse(r.finished_at) : NaN;
            return Number.isFinite(t) ? Math.floor(t / 1000) : null;   // no run yet: no series
        },
    });
    registry.gauge({
        name: 'media_jobs', help: 'Media jobs by type and status (proposed = waiting for the owner; see scripts/media-jobs.js)', labelNames: ['type', 'status'],
        collect: async () => (await db.all('SELECT job_type, status, COUNT(*) AS n FROM media_jobs GROUP BY job_type, status')).map((r) => ({ labels: { type: r.job_type, status: r.status }, value: r.n })),
    });
    // Job writes the lease-token fence refused (server/jobs/queue.js): a holder that lost its job tried to
    // renew, checkpoint or finish it. Anything above zero means two claimants overlapped.
    const stale = registry.counter({ name: 'media_job_stale_completions_total', help: 'Media job writes refused because the writer no longer held the job (lease-token fencing), by action', labelNames: ['action'] });
    for (const action of ['succeed', 'fail', 'cancel', 'renew', 'checkpoint']) stale.inc({ action }, 0);
    require('./jobs/queue').bus.on('stale', (e) => stale.inc({ action: e.action }));
    registry.gauge({
        name: 'media_uploads_open', help: 'Multipart upload sessions still open (active or completing)',
        collect: async () => (await db.get("SELECT COUNT(*) AS n FROM media_uploads WHERE status IN ('active', 'completing')")).n,
    });
    registry.gauge({
        name: 'media_events_outbox', help: 'Events outbox rows waiting to reach OpenVibe.Events, and rows Events rejected', labelNames: ['status'],
        collect: async () => {
            const s = await events.status();
            if (!s.enabled) return null;   // no outbox running: no series, never a made-up zero
            return [{ labels: { status: 'pending' }, value: s.pending }, { labels: { status: 'rejected' }, value: s.rejected }];
        },
    });

    registry.gauge({ name: 'media_b2_read_cap_refused', help: 'Whether the paid store refused the UTC daily read allowance', collect: async () => (await require('./placement/b2-reads').capRefused()) ? 1 : 0 });
    registry.gauge({ name: 'media_b2_background_reads_paused', help: 'Whether counted reads or a refusal have paused background reads', collect: async () => (await require('./placement/b2-reads').room('move')) ? 0 : 1 });

    // ── Placement (F1 part A) ───────────────────────────────────────────
    // The router / signals / presign-cache / providers modules expose bindMetric hooks; collect()'s
    // by-name lookup lets each module emit its own increments while keeping the registry as the single
    // source of truth (one HELP/TYPE per metric name across the whole process).
    const placement = require('./placement/metrics-binding');
    placement.bind(registry);
    // The host's headroom answers and the batch jobs they held back (plan card 75; off unless MEDIA_HEADROOM_CMD).
    require('./jobs/headroom').bind(registry);
    // Hover pictures an app sent from its own stills (vod/stills-sprite.js): answers and bytes stored.
    require('./vod/stills-sprite').bind(registry);
}

function createMediaReadiness({ release, db: supplied, config, auth, recorder, events, remote, drill = false }) {
    const db = storeOf(supplied);
    const checks = [
        // A real round trip on the store the app serves from, naming it (postgresql / pglite), and the tenants it holds.
        { name: 'db', required: true, check: async () => {
            const handle = db.handle();
            const r = await storeReady(handle);
            if (!r || !r.ok) return (r && r.error) || 'no answer';
            const n = Number((await handle.prepare('SELECT COUNT(*) AS n FROM apps').get()).n);
            return Number.isInteger(n) ? { ok: true, detail: { ...r.detail, apps: n } } : { ok: false, error: 'apps count unreadable', detail: r.detail };
        } },
        { name: 'valkey', required: false, check: async () => { const v = require('./actor-limits').valkey(); return v ? v.ready() : { skipped: 'VALKEY_URL not set (or a drill): per-actor limits count in this process only' }; } },
    ];
    // A restore drill (MEDIA_DRILL) writes no file and asks no remote tier anything: neither is checked.
    if (!drill) {
        for (const [name, dir] of Object.entries(storageDirs(config))) {
            checks.push({ name: `storage_${name}`, required: true, check: () => writable(dir) });
        }
        checks.push({ name: 'timeline_cache', required: false, check: () => {
            if (!config.hls.enabled) return { skipped: 'MEDIA_HLS_ENABLED off: no timeline is cut, nothing is cached' };
            const s = require('./objects/timeline-cache').status();
            const ok = s.bytes <= s.max_bytes && s.free_bytes >= s.min_free_bytes;
            return { ok, ...(ok ? {} : { error: 'Timeline cache over budget or disk below free-space floor' }), detail: s };
        } });
    }
    // Whether a work machine takes the heavy jobs (jobs/work-machine.js): degraded "work machine away since …". Not in a
    // drill: it runs no job.
    if (!drill) checks.push({ name: 'work_machine', required: false, description: 'a machine takes the heavy jobs (lower sizes, HLS, hover pictures)', check: () => require('./jobs/work-machine').readyCheck() });
    checks.push({ name: 'network_jwks', required: false, description: 'user sign-in and service tokens (app keys work without it)', check: () => auth.jwksLoaded() || 'Network public key not loaded yet' });
    for (const name of require('./vod/vod-storage').REMOTE_PROVIDERS) {
        if (drill) continue;
        // Not configured: listed as skipped (never a pretend pass), so the status shows the tier is not in use.
        if (!remote.configured(name)) { checks.push({ name: `remote_${name}`, required: false, check: () => skip('not configured') }); continue; }
        checks.push({ name: `remote_${name}`, required: false, cacheMs: 60 * 1000, timeoutMs: 5000, check: () => remote.probe(name) });
    }
    // Popular recordings copied to R2: degraded ("fast copies: refused by the store") once a promotion round stopped on
    // R2 refusing the copies themselves, until a copy or a probe passes (vod-storage fastCopiesReady).
    if (!drill && remote.fastCopies && remote.configured('r2')) {
        checks.push({ name: 'fast_copies', required: false, description: 'popular recordings copied to R2', check: () => remote.fastCopies() });
    }
    checks.push({
        name: 'events_outbox', required: false, description: 'durable outcome events to OpenVibe.Events',
        check: async () => {
            const s = await events.status();
            if (!s.enabled) return skip('relay off (EVENTS_URL or the service credentials unset)', { enabled: false });   // verified nothing: never ok (WS-Q task 7)
            if (s.pending > OUTBOX_BACKLOG_LIMIT) return { ok: false, error: `${s.pending} events waiting (limit ${OUTBOX_BACKLOG_LIMIT})`, detail: { pending: s.pending } };
            return { ok: true, detail: { pending: s.pending, rejected: s.rejected } };
        },
    });
    checks.push({
        name: 'object_copies', required: false, description: 'every ready object has a good copy (scheduled verification)',
        check: async () => {
            const sample = await noGoodCopyReader(db)();
            const n = sample.count;
            const last = await db.get('SELECT id, finished_at, objects_checked, reuploaded FROM media_verify_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1');
            const detail = { no_good_copy: n, as_of: sample.as_of, stale: sample.stale, last_verify_run: last ? last.finished_at : null };
            if (n == null) return { ok: false, error: 'Missing-copy count not known yet', detail };
            if (n) return { ok: false, error: `${n} ready object(s) with no good copy (scripts/no-good-copy-report.js)`, detail };
            if (sample.stale) return { ok: false, error: 'Last missing-copy count is stale', detail };
            return { ok: true, detail };
        },
    });
    return createReadiness({
        service: 'media',
        release,
        checks,
        // ovhost's protected-session probe sums these: an ffmpeg recording (RTP/RTMP ingest), an open
        // browser chunk session, a recording the database still holds (a chunked upload that resumed
        // after a restart) and an object upload whose bytes are moving are protected sessions alike.
        // Every field but the first is additive, so a Host that predates one keeps reading the others;
        // a Media that predates one omits it, and the Host counts what it does report. A count that
        // cannot be answered is null (unknown), never zero: the Host treats unknown as active.
        details: async () => ({
            ...(drill ? { mode: 'drill' } : {}),
            recordings_in_progress: recorder.activeCount(),
            chunked_recordings_in_progress: chunkSessions.countActive(),
            // A drill looks at no stored file (that is the drill's own rule: the copy is read, the bytes
            // are not), so it cannot tell which recordings the database still holds: unknown, not zero.
            recordings_untracked_in_progress: drill ? null : await countOrUnknown(() => protectedSessions.untrackedRecordings({ db, recorder, chunkSessions })),
            uploads_in_progress: uploadSessions.countActive(),
            // The longest stop of the event loop in the last minute and what ran then (server/loop-watch.js).
            event_loop: require('./loop-watch').status(),
        }),
    });
}

/** Everything after instrument(): domain gauges and GET /api/ready. */
function mountReady(app, registry, deps) {
    domainMetrics(registry, deps);
    const readiness = createMediaReadiness(deps);
    app.get('/api/ready', readiness.handler);
    return readiness;
}

module.exports = { instrument, mountReady, createMediaReadiness, domainMetrics, storageDirs, kept, noGoodCopyReader, storeOf, NO_GOOD_COPY_MS };
