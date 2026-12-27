'use strict';
/**
 * Media → OpenVibe.Events (roadmap Wave 3, ADR-004): Media announces outcomes as durable events
 * written to its own `event_outbox` table and relayed to OpenVibe.Events with Media's service
 * token (audience openvibe.events, capability
 * events.event.publish). Events are the only announcement path.
 *
 *   vod.ready | vod.failed           → media.vod.ready | media.vod.failed      (subject vod <id>)
 *   clip.ready | clip.failed         → media.clip.ready | media.clip.failed    (subject clip <id>)
 *   media.object.uploaded            → media.object.uploaded                   (subject object <id>)
 *   storage.alert | storage.recovered → media.storage.alert | media.storage.recovered
 *   job state changes (server/jobs/queue.js) → media.job.proposed | queued | started | retrying |
 *                                             succeeded | failed | cancelled   (subject job <id>;
 *                                             payload queue.jobEvent, not the tenant's params/result/error)
 *   an object deleted / its visibility changed → media.object.deleted | media.object.visibility_changed
 *                                             (subject object <id>; payload object id, tenant,
 *                                             kind, legacy_ref and the times/visibilities, nothing else)
 *   ai.activity (verified public image AI work) → ai.activity (anonymous internal envelope: service actor and
 *                                             subject media, Contracts ai.activity@1 payload with actor null;
 *                                             server/ai-activity.js; never picture-linked or public)
 *
 * The outbox row is written INSIDE the PostgreSQL transaction that makes the state change it describes
 * (record(), called from announce()): the event exists if and only if the change committed,
 * so a crash can neither lose an outcome nor announce one that rolled back. Delivery from the outbox
 * is at least once. Every event is `internal` visibility: a VOD's own visibility decides who may see it,
 * consumers (Live, Search) apply it, and `ai.activity` is anonymous service-only so Network publishes only
 * its rollups. Before delivering an `ai.activity` row the relay rechecks the internal object binding: a
 * picture deleted, held, moderated or made non-public before delivery is skipped, not sent. Lifecycle
 * outcomes are `important` (roadmap §6.3); only storage.recovered is `low`.
 *
 * Off unless EVENTS_URL and OV_OAUTH_CLIENT_SECRET are set (EVENTS_PUBLISH=off disables it).
 */
const { createClient } = require('openvibe-sdk/core');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createEventsClient, createPgOutbox } = require('openvibe-sdk/events');
const db = require('./db/database');

const TYPES = {
    'vod.ready': ['media.vod.ready', 'vod'],
    'vod.failed': ['media.vod.failed', 'vod'],
    'clip.ready': ['media.clip.ready', 'clip'],
    'clip.failed': ['media.clip.failed', 'clip'],
    'media.object.uploaded': ['media.object.uploaded', 'object'],
    'storage.alert': ['media.storage.alert', 'storage'],
    'storage.recovered': ['media.storage.recovered', 'storage'],
};

// Placement decisions are recorded in the outbox transaction.
const PLACEMENT_TYPES = new Set([
    'media.replica.requested', 'media.replica.ready', 'media.replica.draining', 'media.replica.evicted',
    'media.object.hot', 'media.region.hot', 'media.delivery.surge', 'media.delivery.degraded',
    'media.provider.health_degraded', 'media.provider.capacity_warning', 'media.provider.cost_threshold',
]);

// media.job.<transition>: progress is low priority, the outcome (and a proposal waiting for its owner) important.
const JOB_TRANSITIONS = {
    proposed: 'important', queued: 'low', started: 'low', retrying: 'low',
    succeeded: 'important', failed: 'important', cancelled: 'important',
};

let outbox = null;
let pruneTimer = null;
let drainTimer = null;
const stats = { queued: 0, lastError: null };

const RETRYABLE_EVENT_STATUSES = new Set([401, 408, 409, 425, 429]);

/** Mirrors openvibe-sdk/events outbox isPermanent: only Events refusing the envelope is terminal. */
function isPermanentEventRejection(err) {
    const status = err && err.status;
    if (err && typeof err.url === 'string' && /\/oauth\/token(\?|$)/.test(err.url)) return false;
    if (status === 409 && err.code === 'events.loop_detected') return true;
    return Number.isInteger(status) && status >= 400 && status < 500 && !RETRYABLE_EVENT_STATUSES.has(status);
}

/**
 * The activity lane sends one envelope per claim; check its full bound state at the HTTP
 * handoff, after token resolution, with no subsequent lookups before fetch. Definitive
 * withdrawal settles that row without publishing; a read error retries only it. Anything
 * that is not an activity Events POST is unrelated traffic and passes straight through.
 */
function handoffActivityFetch(raw, baseFetch) {
    return async (url, opts = {}) => {
        const requestUrl = String(url);
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        if (method !== 'POST' || !/\/api\/v1\/events(?:\?|$)/.test(requestUrl) || typeof (opts && opts.body) !== 'string') {
            return await baseFetch(url, opts);
        }
        let parsed;
        try { parsed = JSON.parse(opts.body); } catch { return await baseFetch(url, opts); }
        const many = parsed && Array.isArray(parsed.events);
        const envs = many ? parsed.events : [parsed];
        if (!envs.some((env) => env && env.event_type === 'ai.activity')) return await baseFetch(url, opts);
        const kept = [];
        let dropped = false;
        for (const env of envs) {
            if (!env || env.event_type !== 'ai.activity') { kept.push(env); continue; }
            const binding = await raw.prepare('SELECT object_id FROM media_ai_activity_bindings WHERE event_id = ?').get(env.event_id);
            // A pending activity event always has its binding until the outbox row is settled atomically. Do not
            // synthesize a successful sent result for a missing binding: let the row retry instead.
            if (!binding) throw new Error(`activity binding missing for pending event ${String(env.event_id)}`);
            if (await require('./ai-activity').eligibilityState(raw, binding.object_id)) kept.push(env);
            else dropped = true;
        }
        if (!kept.length) {
            const result = many ? { results: [] } : { event_id: envs[0] && envs[0].event_id, duplicate: true, cursor: null };
            return Response.json(result);
        }
        if (dropped) {
            return await baseFetch(url, { ...opts, body: JSON.stringify(many ? { ...parsed, events: kept } : kept[0]) });
        }
        return await baseFetch(url, opts);
    };
}

/**
 * The activity outbox settles each claimed row (sent_at or rejected_at) locally after Events answers. Clean
 * the picture binding in the same SQL statement as that settlement, so a failed local settlement can never
 * combine with early binding cleanup to make a retry look sent: both commit together or neither does.
 * Every other statement passes straight through to the handle.
 */
function activityOutboxDb(raw) {
    const settle = async (sql, params = []) => {
        const text = String(sql);
        if (/^\s*UPDATE\s+media_activity_event_outbox\s+SET\s+sent_at\b/i.test(text)) {
            return await raw.query(`WITH updated AS (${text} RETURNING event_id)
                DELETE FROM media_ai_activity_bindings WHERE event_id IN (SELECT event_id FROM updated)`, params);
        }
        if (/^\s*UPDATE\s+media_activity_event_outbox\s+SET\s+rejected_at\b/i.test(text)) {
            return await raw.query(`WITH updated AS (${text} RETURNING event_id)
                DELETE FROM media_ai_activity_bindings WHERE event_id IN (SELECT event_id FROM updated)`, params);
        }
        return await raw.query(sql, params);
    };
    return new Proxy(raw, {
        get(target, prop) {
            if (prop === 'query') return settle;
            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

function activityEvents(raw, client) {
    return {
        prepare: (...args) => client.prepare(...args),
        // Delivery only talks to Events; the binding is removed atomically with the outbox settlement above.
        publish: (env, opts) => client.publish(env, opts),
    };
}

function combineRelays(normal, activity) {
    async function both(method, ...args) {
        return Promise.all([normal[method](...args), activity[method](...args)]);
    }
    return {
        enqueue(t, env) { return (env.event_type === 'ai.activity' ? activity : normal).enqueue(t, env); },
        start() { normal.start(); activity.start(); },
        kick() { normal.kick(); activity.kick(); },
        stop: () => both('stop'),
        async flush() {
            const [a, b] = await both('flush');
            return { sent: a.sent + b.sent, failed: a.failed + b.failed, rejected: a.rejected + b.rejected };
        },
        async pending() { const [a, b] = await both('pending'); return Number(a) + Number(b); },
        async rejected() { const [a, b] = await both('rejected'); return Number(a) + Number(b); },
        prune: (...args) => both('prune', ...args),
    };
}

function init({
    eventsUrl = (process.env.EVENTS_URL || '').replace(/\/+$/, ''),
    clientSecret = process.env.OV_OAUTH_CLIENT_SECRET || '',
    clientId = process.env.OV_OAUTH_CLIENT_ID || 'media',
    networkUrl = (process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, ''),
    fetchImpl, intervalMs = 2000,
} = {}) {
    if (outbox) return outbox;
    // A restore drill (MEDIA_DRILL) relays nothing: its outbox rows describe a restored copy.
    if (require('./drill').enabled) return null;
    if (process.env.EVENTS_PUBLISH === 'off' || !eventsUrl || !clientSecret) {
        // No outbox: object changes staged by the triggers are not events here; drop them hourly.
        if (!drainTimer) {
            drainTimer = setInterval(() => { discardObjectChanges().catch(() => { /* next hour */ }); }, 60 * 60 * 1000);
            if (drainTimer.unref) drainTimer.unref();
        }
        return null;
    }
    const fetch = (url, opts) => (fetchImpl || globalThis.fetch)(url, opts);
    const tokens = createServiceTokenClient({ tokenUrl: `${networkUrl}/oauth/token`, clientId, clientSecret, fetch });
    const raw = db.getDb();
    const clientOptions = { baseUrls: { events: eventsUrl }, tokenProvider: tokens, retries: 0 };
    const eventsClient = (fetch) => createEventsClient(createClient({ ...clientOptions, fetch }), { source: 'media' });
    const onError = (err) => {
        const msg = err && err.message;
        if (msg !== stats.lastError) console.warn('[Events] publish failed (will retry):', msg);
        stats.lastError = msg;
    };
    const normal = createPgOutbox(raw, {
        events: eventsClient(fetch), intervalMs, onError, table: 'media_normal_event_outbox',
    });
    const activity = createPgOutbox(activityOutboxDb(raw), {
        events: activityEvents(raw, eventsClient(handoffActivityFetch(raw, fetch))),
        intervalMs, onError, table: 'media_activity_event_outbox', batchSize: 1,
    });
    outbox = combineRelays(normal, activity);
    outbox.start();
    pruneTimer = setInterval(() => { outbox.prune().catch(() => { /* next time */ }); }, 6 * 60 * 60 * 1000);
    if (pruneTimer.unref) pruneTimer.unref();
    // Object changes that no Media transaction recorded (a row deleted outside one, operator SQL).
    if (drainTimer) clearInterval(drainTimer);
    drainTimer = setInterval(() => { drainObjectChanges().catch((err) => console.warn('[Events] object changes:', err.message)); }, intervalMs);
    if (drainTimer.unref) drainTimer.unref();
    drainObjectChanges().catch(() => { /* the timer retries */ });
    outbox.pending().then((n) => console.log(`[Events] media outcomes to ${eventsUrl} (${n} pending)`), () => {});
    return outbox;
}

// Events caps payloads (64 KB by default): the free-text fields stay behind the Media API.
function slim(appId, data) {
    const { meta, ai_overview, ...rest } = data || {};
    return { app_id: appId || null, ...rest };
}

/**
 * Queue the durable event for an outcome. MUST run inside the transaction that makes the change
 * (the SDK outbox refuses otherwise), and throws if the insert fails, so the change rolls back with
 * it. Returns the envelope (with event_id), or null when the outbox is off, the tenant is a sandbox
 * or the outcome has no mapped event type.
 */
async function record(outcome, appId, data) {
    const map = TYPES[outcome];
    if (!map) return null;
    const [eventType, subjectType] = map;
    const id = data && (data.object_id || data.id);
    const subject = subjectType === 'storage'
        ? { type: 'storage', id: String((data && data.kind) || 'storage') }
        : { type: subjectType, id: String(id == null ? 'unknown' : id) };
    return await enqueue(eventType, appId, subject, data, eventType === 'media.storage.recovered' ? 'low' : 'important');
}

/**
 * Queue one counted view or first engagement (media.viewed / media.engaged) inside the transaction that updates the
 * counters. Its payload is the Contracts projection (ref, how, times, site, creator, concurrent) and carries no IP,
 * user agent or raw session id. Low priority: a view is never an alert.
 */
async function recordView(eventType, subject, payload) {
    if (!outbox) return null;
    return await outbox.enqueue(inTx(), {
        event_type: eventType,
        actor: { type: 'service', id: 'media' },
        subject,
        visibility: 'internal',
        priority: 'low',
        payload,
    });
}

/** Queue one placement decision inside its transaction; disabled and sandbox outboxes return null. */
async function recordPlacement(eventType, appId, subject, payload, { priority = 'low' } = {}) {
    if (!PLACEMENT_TYPES.has(eventType)) throw new Error(`unknown placement event ${eventType}`);
    return await enqueue(eventType, appId, subject, payload, priority);
}

// Timeline invalidation events keep the contract payload exact (no app_id field); the object subject carries identity.
const TIMELINE_TYPES = new Set(['media.timeline.marker', 'media.timeline.range']);
const FRAME_TYPES = new Set(['media.frame.scene']);

/**
 * Queue a timeline marker/range invalidation inside the transaction that changes the timeline.
 * Internal consumers reconcile with an authorized GET; payloads carry no storage keys, URLs or user data.
 */
async function recordTimeline(eventType, objectId, payload, { priority = 'low' } = {}) {
    if (!TIMELINE_TYPES.has(eventType)) throw new Error(`unknown timeline event ${eventType}`);
    if (!outbox) return null;
    const raw = inTx();
    const obj = await raw.prepare('SELECT app_id FROM media_objects WHERE id = ?').get(String(objectId));
    if (!obj) return null;
    if (await db.isSandboxTenant(obj.app_id)) return null;
    const env = await outbox.enqueue(raw, {
        event_type: eventType,
        actor: { type: 'service', id: 'media' },
        subject: { type: 'object', id: String(objectId) },
        visibility: 'internal',
        priority,
        payload,
    });
    stats.queued++;
    return env;
}

/**
 * Queue a media.frame.scene scene-change notification (plan-frames-1217) inside the transaction that commits
 * the preview/scan that found it. Keyed to the canonical Media object and elapsed frame time; never a URL, raw
 * signal, hash, subject identity, query or embedding.
 */
async function recordFrameScene(objectId, payload, { priority = 'low' } = {}) {
    if (!FRAME_TYPES.has('media.frame.scene')) throw new Error('unknown frame event media.frame.scene');
    if (!outbox) return null;
    const raw = inTx();
    const obj = await raw.prepare('SELECT app_id, visibility, lifecycle_status FROM media_objects WHERE id = ?').get(String(objectId));
    if (!obj || obj.lifecycle_status === 'deleted' || obj.visibility === 'private') return null;
    if (await db.isSandboxTenant(obj.app_id)) return null;
    const key = payload && typeof payload === 'object' ? [payload.object_id == null ? '' : String(payload.object_id), payload.id == null ? '' : String(payload.id), payload.at_ms == null ? '' : String(payload.at_ms)] : null;
    if (key && key[1] && (await raw.prepare(`SELECT 1 FROM event_outbox WHERE envelope->>'event_type' = 'media.frame.scene' AND envelope->'subject'->>'id' = ? AND envelope->'payload'->>'id' = ? AND envelope->'payload'->>'at_ms' = ? LIMIT 1`).get(String(objectId), key[1], key[2]))) return null;
    const env = await outbox.enqueue(raw, {
        event_type: 'media.frame.scene',
        actor: { type: 'service', id: 'media' },
        subject: { type: 'object', id: String(objectId) },
        visibility: 'internal',
        priority,
        payload,
    });
    stats.queued++;
    return env;
}

/**
 * Queue media.job.<transition> for a job (queue.jobEvent: ids, state, counters, ISO times and
 * has_result; never params, result, error text, idempotency key or who created/decided it; the
 * tenant-scoped GET /api/v2/:app/jobs/:id has those). Same rule as record(): call it inside the
 * transaction that changes the job's state; it throws when the insert fails.
 */
async function recordJob(transition, job) {
    const priority = JOB_TRANSITIONS[transition];
    if (!priority) throw new Error(`unknown job transition ${transition}`);
    // A service-wide maintenance job (queue.SYSTEM_APP) is no tenant's: nothing to announce.
    if (job.app_id === require('./jobs/queue').SYSTEM_APP) return null;
    return await enqueue(`media.job.${transition}`, job.app_id, { type: 'job', id: String(job.id) }, job, priority);
}

/** The handle an event is written through: only inside the transaction that makes the change (it commits with it or not at all). */
function inTx() {
    const h = db.getDb();
    if (!h.inTransaction()) throw new Error('an event must be recorded inside the transaction that makes the change');
    return h;
}

async function enqueue(eventType, appId, subject, data, priority) {
    if (!outbox) return null;
    // Developer-project sandbox tenants (ADR-014) produce no platform events: sandbox activity must
    // never reach production consumers.
    if (appId && await db.isSandboxTenant(appId)) return null;
    const env = await outbox.enqueue(inTx(), {
        event_type: eventType,
        actor: { type: 'service', id: 'media' },
        subject,
        visibility: 'internal',
        priority,
        payload: slim(appId, data),
    });
    stats.queued++;
    return env;
}

/**
 * Queue one closed hour of a zone's usage (media.usage.recorded, common.usage-recorded@1; server/s3/usage.js) inside the
 * transaction that marks it sent. Unlike outcomes, sandbox zones count too: the rollup says its env, and only the
 * project's usage views (Network, Zone) read it. Subject: the project.
 */
async function recordUsage(payload) {
    if (!outbox) return null;
    const env = await outbox.enqueue(inTx(), {
        event_type: 'media.usage.recorded',
        actor: { type: 'service', id: 'media' },
        subject: { type: 'project', id: payload.project_id },
        visibility: 'internal',
        priority: 'low',
        payload,
    });
    stats.queued++;
    return env;
}

/** Does a rollup match media.usage.recorded@1 and name a resource of its own project? { valid, errors } */
function checkUsage(payload) {
    const contracts = require('openvibe-contracts');
    const v = contracts.validate('media.usage.recorded@1', payload);
    if (!v.valid) return { valid: false, errors: v.errors.map((e) => `${e.path || '/'} ${e.message}`).join('; ') };
    const c = contracts.usage && contracts.usage.checkUsageRecorded ? contracts.usage.checkUsageRecorded(payload) : { valid: true, errors: [] };
    return c.valid ? { valid: true, errors: '' } : { valid: false, errors: c.errors.map((e) => `${e.path || '/'} ${e.message}`).join('; ') };
}

/**
 * Queue a share.* envelope from openvibe-sdk/share (server/sharing.js) as it is built: the SDK has
 * already allow-listed its payload (ids, audiences and roles, never a title or a description), and the
 * outbox relays it like every other media event. Off with the outbox.
 */
async function publish(envelope) {
    if (!outbox) return null;
    const env = await outbox.enqueue(inTx(), {
        event_type: envelope.event_type,
        actor: envelope.actor,
        subject: envelope.subject,
        visibility: 'internal',
        priority: 'low',
        payload: envelope.payload,
    });
    stats.queued++;
    return env;
}

/**
 * Queue a Search document or tombstone (media.index_document.*, ./public/search-documents.js) as is:
 * no tenant field, low priority. Same rule as record(): inside the transaction that records the push.
 */
async function recordIndexDocument(eventType, subject, payload) {
    if (!outbox) return null;
    const env = await outbox.enqueue(inTx(), { event_type: eventType, actor: { type: 'service', id: 'media' }, subject, visibility: 'internal', priority: 'low', payload });
    stats.queued++;
    return env;
}

/**
 * Queue one verified public image AI activity event (ai.activity@1, server/ai-activity.js) inside the
 * transaction that records the work. The envelope must be anonymous and internal (service actor and
 * subject media, payload actor null); the object id stays only in Media's internal binding table so the
 * relay can recheck eligibility before delivery. Returns the prepared envelope (with event_id), or null
 * when the outbox is off. Throws outside a transaction or when the insert fails, so the caller's
 * transaction can roll back its part.
 */
async function recordAiActivity(envelope, { objectId } = {}) {
    if (!outbox) return null;
    if (!envelope || envelope.event_type !== 'ai.activity') throw new Error('recordAiActivity expects an ai.activity envelope');
    if (envelope.visibility !== 'internal'
        || envelope.actor?.type !== 'service' || envelope.actor?.id !== 'media'
        || envelope.subject?.type !== 'service' || envelope.subject?.id !== 'media') {
        throw new Error('recordAiActivity expects an anonymous internal service ai.activity envelope');
    }
    if (typeof objectId !== 'string' || !objectId || objectId.length > 128) throw new Error('recordAiActivity expects a bounded internal object binding');
    const t = inTx();
    const env = await outbox.enqueue(t, {
        event_type: envelope.event_type,
        actor: envelope.actor,
        subject: envelope.subject,
        visibility: envelope.visibility,
        priority: envelope.priority,
        payload: envelope.payload,
    });
    await t.query('INSERT INTO media_ai_activity_bindings (event_id, object_id) VALUES ($1, $2)', [env.event_id, objectId]);
    stats.queued++;
    return env;
}

/**
 * Queue a staff action on someone else's media (media.moderation.action, common.moderation-action@1) for
 * Network's moderation audit. Same rule as record(): inside the transaction that performs the action.
 * Sandbox tenants announce nothing.
 */
async function recordModeration(appId, payload) {
    if (!outbox) return null;
    if (appId && await db.isSandboxTenant(appId)) return null;
    const env = await outbox.enqueue(inTx(), {
        event_type: 'media.moderation.action',
        actor: payload.actor_subject ? { type: 'user', id: payload.actor_subject } : { type: 'service', id: 'media' },
        subject: { type: 'moderation_action', id: `${payload.target.type}:${payload.target.id}` },
        visibility: 'internal', priority: 'important', payload,
    });
    stats.queued++;
    return env;
}

/**
 * Operator scripts (scripts/media-jobs.js) change job state in the same database as the running
 * service. When the service's outbox table exists (the outbox is on there), the script writes its
 * events into it too, and the service's relay publishes them. No relay runs in the script.
 */
async function initWriter() {
    if (outbox) return outbox;
    // Explicitly disabled publishing, or a restore drill: the running service relays nothing, so write no rows.
    if (process.env.EVENTS_PUBLISH === 'off' || require('./drill').enabled) return null;
    const raw = db.getDb();
    if (!await raw.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'event_outbox'").get()) return null;
    const client = createClient({ baseUrls: { events: 'http://127.0.0.1:9' }, retries: 0 });
    outbox = createPgOutbox(raw, { events: createEventsClient(client, { source: 'media' }) });
    return outbox;
}

const isoTime = (v) => {
    if (!v) return new Date().toISOString();
    const s = String(v);
    const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
};

/**
 * The event for one staged object change: [event_type, payload]. Minimal on purpose: which object
 * (id, tenant, kind, the inherited row it projects) and what changed. Never its title, metadata,
 * owner, storage keys or size: consumers GET the object with a tenant-scoped token when they need more.
 */
function objectChangeEvent(change, obj) {
    const base = { object_id: obj.id, app_id: obj.app_id, kind: obj.kind, legacy_ref: obj.legacy_ref || null };
    if (change.change === 'deleted') return ['media.object.deleted', { ...base, deleted_at: isoTime(change.changed_at) }];
    return ['media.object.visibility_changed', {
        ...base, ...(change.audience ? { audience: change.audience } : {}),
        ...(change.members ? { members: change.members } : {}),
        visibility: change.visibility, previous_visibility: change.previous_visibility, changed_at: isoTime(change.changed_at),
    }];
}

/**
 * media.object.deleted / media.object.visibility_changed. The media_objects triggers
 * (server/db/database.js) stage one media_object_changes row per change inside the transaction that
 * makes it, whatever path made it. This turns the staged rows into outbox envelopes and removes
 * them; it MUST run inside a transaction (throws otherwise), so each event and the removal of its
 * staged row commit together. Media calls it at the end of its own transactions (projection sync,
 * announce(), soft delete), so those events commit with their change; the relay's drain takes the
 * rest. With the outbox off it does nothing (the rows wait, or the service drops them hourly).
 * Returns how many rows it turned into events (sandbox tenants' rows are removed without one).
 */
async function recordObjectChanges({ limit = 1000 } = {}) {
    if (!outbox) return 0;
    const raw = db.getDb();
    if (!raw.inTransaction()) throw new Error('recordObjectChanges() must run inside the transaction that changed the objects');
    const rows = await raw.prepare('SELECT * FROM media_object_changes ORDER BY id LIMIT ?').all(limit);
    let n = 0;
    for (const c of rows) {
        const obj = await raw.prepare('SELECT id, app_id, kind, legacy_ref FROM media_objects WHERE id = ?').get(c.object_id);
        if (obj) {
            // The share row is the audience authority (openvibe-sdk/share): an item whose column moved to
            // private for `people` still tells consumers which people, so Live's Rundown follows it. The
            // payload carries subject ids only, never a title or a member's name.
            const m = /^legacy:[^:]+:(vod|clip):(\d+)$/.exec(String(obj.legacy_ref || ''));
            if (m) {
                const share = await raw.prepare('SELECT audience FROM shares WHERE service = ? AND kind = ? AND resource_id = ?').get('media', m[1], m[2]);
                if (share && share.audience !== c.visibility) {
                    c.audience = share.audience;
                    if (share.audience === 'people') {
                        const list = await raw.prepare(`SELECT subject->>'id' AS id FROM share_members
                            WHERE service = ? AND kind = ? AND resource_id = ? AND (expires_at IS NULL OR expires_at > NOW())`).all('media', m[1], m[2]);
                        c.members = list.map((r) => r.id).filter(Boolean);
                    }
                }
            }
            const [type, payload] = objectChangeEvent(c, obj);
            if (await enqueue(type, obj.app_id, { type: 'object', id: obj.id }, payload, 'important')) n++;
        }
        await raw.prepare('DELETE FROM media_object_changes WHERE id = ?').run(c.id);
    }
    // Every path that changes an object's visibility or deletes it stages a row here: once this commits, the
    // transcripts Search holds are asked again and the ones no longer public are tombstoned (transcripts/index-document.js).
    if (rows.length && typeof raw.afterCommit === 'function') raw.afterCommit(() => require('./transcripts/index-document').schedule());
    return n;
}

/** Drain staged object changes in a transaction of their own (the relay's timer). */
async function drainObjectChanges() {
    if (!outbox) return 0;
    const n = await db.getDb().tx(async () => await recordObjectChanges());
    if (n) kick();
    return n;
}

async function discardObjectChanges() {
    return (await db.run('DELETE FROM media_object_changes')).changes;
}

/** Wake the relay once the transaction that queued events has committed. */
function kick() {
    if (outbox) db.getDb().afterCommit(() => outbox && outbox.kick());
}

async function status() {
    if (!outbox) return { enabled: false };
    return { enabled: true, pending: await outbox.pending(), rejected: await outbox.rejected(), queued_since_boot: stats.queued, last_error: stats.lastError };
}

function _reset() {
    if (outbox) outbox.stop();
    outbox = null;
    if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
    if (drainTimer) { clearInterval(drainTimer); drainTimer = null; }
    stats.queued = 0; stats.lastError = null;
}

module.exports = {
    recordView, init, initWriter, record, publish, recordPlacement, recordTimeline, recordFrameScene, recordIndexDocument, recordAiActivity, recordModeration, recordJob, recordUsage, checkUsage, recordObjectChanges, drainObjectChanges, discardObjectChanges, objectChangeEvent, kick, status, TYPES, PLACEMENT_TYPES, TIMELINE_TYPES, FRAME_TYPES, JOB_TRANSITIONS, _reset };
