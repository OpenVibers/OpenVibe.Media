'use strict';

const { projectBroadcast, projectLifecycle } = require('./projection');
const { planMergeDryRun } = require('./merge-dry-run');
const { createEventReader } = require('./verified-events');
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const has = (re, x) => typeof x === 'string' && re.test(x);
const bounded = (n) => Number.isInteger(n) && n >= 1 && n <= 50;
const fault = (status, message) => Object.assign(new Error(message), { status });
const notFound = () => fault(404, 'Broadcast not found');

// One SQL statement gives current ownership, object safety, the lifecycle and
// sealed parts from the very same committed snapshot. No write locks or caches.
const OWNED = `FROM media_broadcasts b JOIN media_objects o ON o.id=b.object_id
    WHERE b.owner_subject=? AND o.owner_subject=b.owner_subject AND b.dedicated_revoked_at IS NULL
    AND o.app_id='live' AND o.kind IN ('vod', 'asset')
    AND o.lifecycle_status IN ('ready','uploading') AND (o.review_status IS NULL OR o.review_status='clear')
    AND (o.review_category IS NULL OR o.review_category NOT IN ('minor_sexual','sex_acts'))`;

const GAP_CAUSES = new Set(['restart', 'network', 'away', 'unknown']);

/** Per-broadcast interruption health from one canonical snapshot: count, total/longest gap and causes. */
function summarizeHealth(broadcast) {
    let count = 0;
    let totalMs = 0;
    let longestMs = 0;
    const causes = {};
    for (const gap of Array.isArray(broadcast.gaps) ? broadcast.gaps : []) {
        const ms = Number(gap.to_ms) - Number(gap.from_ms);
        if (!Number.isFinite(ms) || ms <= 0) continue;
        const cause = GAP_CAUSES.has(gap.reason) ? gap.reason : 'unknown';
        count += 1;
        totalMs += ms;
        if (ms > longestMs) longestMs = ms;
        const bucket = causes[cause] || { count: 0, total_ms: 0 };
        bucket.count += 1;
        bucket.total_ms += ms;
        causes[cause] = bucket;
    }
    return { object_id: broadcast.object_id, revision: broadcast.revision, snapshot_at: broadcast.snapshot_at,
        lifecycle: broadcast.lifecycle, interruptions: { count, total_ms: totalMs, longest_ms: longestMs, causes } };
}

function createReadService({ db = require('../db/database'), eventSecret = null, now = Date.now } = {}) {
    const needSubject = (actor) => {
        if (!has(SUBJECT, actor)) throw fault(401, 'A verified owner token is required');
    };
    let eventReader = null;
    let eventReaderFailed = false;
    const verifiedEvents = () => {
        if (eventReader || eventReaderFailed) return eventReader;
        if (!eventSecret) return null;
        try { eventReader = createEventReader({ db, secret: eventSecret, now }); } catch { eventReaderFailed = true; }
        return eventReader;
    };

    async function get(actor, objectId) {
        needSubject(actor);
        if (!has(OBJECT, objectId)) throw notFound();
        const row = await db.get(`SELECT b.object_id,b.revision,b.state,b.interrupted_at,b.rejoin_until_at,
            b.interruption_reason,b.ended_at,b.end_reason,b.changed_at,
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'part_id', q.part_id, 'from_ms', q.from_ms, 'to_ms', q.to_ms, 'gap_reason', q.gap_reason
            ) ORDER BY q.generation) FROM media_broadcast_parts q
                WHERE q.object_id=b.object_id AND q.state='sealed'), '[]'::jsonb) AS sealed
            ${OWNED} AND b.object_id=?`, [actor, objectId]);
        if (!row) throw notFound();
        return projectBroadcast(row, row.sealed);
    }

    async function list(actor, { limit = 20, before } = {}) {
        needSubject(actor);
        if (!bounded(limit) || (before !== undefined && !has(OBJECT, before))) throw fault(400, 'Invalid page');
        const rows = await db.all(`SELECT b.object_id,b.revision,b.state,b.interrupted_at,b.rejoin_until_at,
            b.interruption_reason,b.ended_at,b.end_reason ${OWNED}
            ${before ? 'AND b.object_id<?' : ''} ORDER BY b.object_id DESC LIMIT ?`,
        [actor, ...(before ? [before] : []), limit + 1]);
        // Same lifecycle shape as get(): why a broadcast ended (creator_end vs grace_expired) is what
        // decides whether it can ever join another, and a list that hides it forces a get per row.
        const broadcasts = rows.slice(0, limit).map((r) => ({
            object_id: r.object_id, revision: Number(r.revision), state: r.state, lifecycle: projectLifecycle(r),
        }));
        return { broadcasts, next_before: rows.length > limit ? broadcasts.at(-1).object_id : null };
    }

    async function parts(actor, id) {
        const { object_id, revision, parts, gaps } = await get(actor, id);
        return { object_id, revision, parts, gaps };
    }

    async function events(actor, id, query = {}) {
        needSubject(actor);
        if (!has(OBJECT, id)) throw notFound();
        // Without the stable cursor secret the verified event history stays dark; an absent or malformed secret never
        // advertises an empty history. Do not mistake pruned internal outbox invalidations for durable timeline events.
        const readEvents = verifiedEvents();
        if (!readEvents) {
            await get(actor, id);
            throw fault(503, 'Verified broadcast event history is unavailable');
        }
        return await readEvents(actor, id, query);
    }

    async function health(actor, id) {
        return summarizeHealth(await get(actor, id));
    }

    // Whether any broadcast row exists for this canonical object, regardless of who owns it, whether it was revoked or
    // whether it has ended. Owner-only frame tools use this to keep the non-broadcast object fallback narrow: a 404
    // from get() can mean revoked, not absent.
    async function isBroadcast(objectId) {
        if (!has(OBJECT, objectId)) return false;
        return !!(await db.get('SELECT 1 AS found FROM media_broadcasts WHERE object_id = ? LIMIT 1', [objectId]));
    }

    /** Read-only continuity dry run for the caller's own broadcasts: no merge, no writes. */
    async function mergeDryRun(actor, { days, gap_minutes: gapMinutes } = {}) {
        needSubject(actor);
        return await planMergeDryRun({
            database: db, owner: actor, now: typeof now === 'function' ? now() : Date.now(),
            ...(days === undefined ? {} : { days }), ...(gapMinutes === undefined ? {} : { gap_minutes: gapMinutes }),
        });
    }

    return { list, get, parts, events, health, isBroadcast, mergeDryRun };
}

module.exports = { createReadService, summarizeHealth, SUBJECT, OBJECT };
