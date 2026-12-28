/**
 * OpenVibe.Media — the media enrichment backfill queue (plan-media-brain §4: live first, then new, then backfill).
 *
 * Each run queues one enrichment step, the seek sprite (object.sprite, server/jobs/previews.js; the storyboard of
 * server/timelines/storyboard.js reads it), for a few ready video objects that do not have one yet. Eligible: ready
 * and not deleted, a vod/clip or a video/* object (never audio-only), not a virtual clip or recording (they play their
 * source's bytes), not an audio-only recording or clip (vods/clips.audio_only: their file is still video/webm), not
 * under a hold, not a developer project's tenant (a project pays for its own compute), no `sprite` variant yet, no
 * object.sprite job of anyone's already waiting or running, and never queued by this backfill before. At run time a
 * backfill job whose object has since been held or got its sprite ends skipped (skipReason, previews.js runSprite).
 * Its jobs do not count against a tenant's active-job cap (queue.js enqueue), so they never refuse the tenant's work.
 *
 * Order, in three lanes: `live` (made in the last MEDIA_ENRICH_NEW_HOURS from a live stream: a recording that has
 * just ended), then `new` (any other object made in that window), then `backfill` (older), newest first within each.
 * The jobs say their lane in created_by (system:enrich-live|new|backfill); the worker's claim takes a
 * system:enrich-backfill job only when no other job of its lane is due (queue.js claim), so a backlog of old objects
 * never delays a live or a new one, even one queued after it.
 *
 * Idempotent: the key `enrich.sprite:<object id>` is used once per object, so a second run (or two at once) queues
 * nothing new for an object already queued, done, failed or skipped, and an object that has a sprite is never
 * picked. At most MEDIA_ENRICH_BACKFILL_BATCH of these jobs are queued or running at a time; a run fills the room.
 *
 * Off by default: MEDIA_ENRICH_BACKFILL_MIN = 0 (the worker never runs it). sweep() → { queued: [{ id, app_id,
 * lane, job_id }], active, room }. The ready path (queueReady, on by default) and its catch-up (sweepReady, run by the
 * worker every READY_SWEEP_MS while it is on) queue live and new objects only.
 */
'use strict';

const db = require('../db/database');
const config = require('../config');

const STEP = 'sprite';
const TYPE = 'object.sprite';
const LANES = ['live', 'new', 'backfill'];
const keyFor = (objectId) => `enrich.${STEP}:${objectId}`;
// A video shorter than this gets no hover pictures when it is ready (at 5 s apart, fewer than 4 of them).
const READY_MIN_SECONDS = 20;

/** created_at text (YYYY-MM-DD HH:MM:SS UTC, or ISO) → ms, NaN when unreadable. */
function timeMs(value) {
    if (!value) return NaN;
    const t = String(value);
    return Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(' ', 'T') + 'Z');
}

/** Which lane an object is in: live, new or backfill. Pure. A stream's recording counts from when it ended (its
 *  start, created_at, plus its duration): a 30 h stream that ended a minute ago is live, not a day-old backlog item. */
function laneOf(row, { now = Date.now(), newHours = config.jobs.enrichNewHours } = {}) {
    const created = timeMs(row.created_at);
    if (!Number.isFinite(created)) return 'backfill';
    let md = {};
    try { md = JSON.parse(row.metadata || '{}') || {}; } catch { /* no metadata */ }
    const stream = md.managed_stream_id != null || md.recording === true;
    const since = stream ? created + Math.max(0, Number(md.duration_seconds) || 0) * 1000 : created;
    if (now - since > newHours * 3600 * 1000) return 'backfill';
    return stream ? 'live' : 'new';
}

/** The eligible objects, newest first: at most `window` rows (only `objectId` when it is given). Under a content review
 *  (pending, hidden or quarantined, objects/review.js) an object is not eligible: no frames are drawn from it. */
async function candidates(window, objectId = null) {
    return await db.all(`SELECT o.id, o.app_id, o.kind, o.mime_type, o.metadata, o.created_at FROM media_objects o
        WHERE o.lifecycle_status = 'ready' AND o.deleted_at IS NULL${objectId ? ' AND o.id = ?' : ''}
          AND COALESCE(o.review_status, 'clear') = 'clear'
          AND (o.kind IN ('vod', 'clip') OR o.mime_type LIKE 'video/%')
          AND COALESCE(o.mime_type, '') NOT LIKE 'audio/%'
          AND o.app_id NOT LIKE 'prj\\_%'
          AND o.metadata NOT LIKE '%"virtual":true%'
          AND NOT ${db.heldSql('o.id')}
          AND NOT EXISTS (SELECT 1 FROM vods vo WHERE vo.object_id = o.id AND vo.audio_only)
          AND NOT EXISTS (SELECT 1 FROM clips c WHERE c.object_id = o.id AND c.audio_only)
          AND NOT EXISTS (SELECT 1 FROM media_variants v WHERE v.object_id = o.id AND v.variant_name = ?)
          AND NOT EXISTS (SELECT 1 FROM media_jobs j WHERE j.app_id = o.app_id AND j.idempotency_key = ? || o.id)
          AND NOT EXISTS (SELECT 1 FROM media_jobs s WHERE s.object_id = o.id AND s.job_type = ? AND s.status IN ('proposed', 'queued', 'running'))
        ORDER BY o.created_at DESC, o.id DESC LIMIT ?`, [...(objectId ? [objectId] : []), STEP, `enrich.${STEP}:`, TYPE, window]);
}

/** A backfill job about to run: why it should not, or null. Checked again at run time (previews.js runSprite), since
 *  between the queueing and the run the object may have been put under a hold or got its sprite another way. */
async function skipReason(job, src) {
    if (!job || !String(job.created_by || '').startsWith('system:enrich-')) return null;
    if (await require('../objects/model').isHeld(src.id)) return 'held';
    if ((src.review_status || 'clear') !== 'clear') return 'under_review';
    if (await db.get('SELECT 1 AS x FROM media_variants WHERE object_id = ? AND variant_name = ?', [src.id, STEP])) return 'has_sprite';
    return null;
}

/** The room's count and the enqueues that fill it run one at a time, across requests and the timed run (an advisory lock
 *  held to the commit): two uploads completing at once, or one beside the sweep, would otherwise both read the same
 *  count and together queue past MEDIA_ENRICH_BACKFILL_BATCH. */
const ROOM_LOCK = 'media.enrich.room';
async function inRoom(fn) {
    return await db.getDb().tx(async () => {
        await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [ROOM_LOCK]);
        return await fn();
    });
}
const activeCount = async (lanes = null) => Number((await db.get(`SELECT COUNT(*) AS n FROM media_jobs
    WHERE ${lanes ? `created_by IN (${lanes.map(() => '?').join(', ')})` : "created_by LIKE 'system:enrich-%'"} AND status IN ('queued', 'running')`,
lanes ? lanes.map((l) => `system:enrich-${l}`) : [])).n);

/** The objects a run would queue, in order (live, new, backfill; newest first in each). */
async function plan({ limit, now = Date.now() } = {}) {
    const rows = await candidates(Math.max(100, limit * 10));
    const ranked = rows.map((row, i) => ({ row, i, lane: laneOf(row, { now }) }))
        .sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane) || a.i - b.i);
    return ranked.slice(0, limit).map(({ row, lane }) => ({ id: row.id, app_id: row.app_id, lane, row }));
}

async function sweep({ now = Date.now(), batch = config.jobs.enrichBackfillBatch } = {}) {
    let active = 0, room = 0;
    const queued = [];
    await inRoom(async () => {
        active = await activeCount();
        room = Math.max(0, batch - active);
        if (!room) return;
        const queue = require('./queue');
        const spec = require('./previews').sprite;
        for (const { row, ...item } of await plan({ limit: room, now })) {
            try {
                const r = await queue.enqueue({
                    appId: item.app_id, type: TYPE, objectId: item.id, params: spec.validate({ obj: row, params: {} }),
                    idempotencyKey: keyFor(item.id), createdBy: `system:enrich-${item.lane}`,
                });
                if (r.created) queued.push({ ...item, job_id: r.job.id });
            } catch (err) {
                console.warn(`[Enrich] backfill could not queue ${item.id}: ${err.message}`);
            }
        }
    });
    if (queued.length) {
        console.log(`[Enrich] backfill: queued ${queued.length} sprite job(s) (${LANES.map((l) => `${l} ${queued.filter((q) => q.lane === l).length}`).join(', ')})`);
        try { require('./worker').kick(); } catch { /* the next tick */ }
    }
    return { queued, active, room };
}

/** The lane an eligible row is queued in when it is ready: live or new, or null (an older object is the backfill's; a
 *  video known to be shorter than READY_MIN_SECONDS gets no hover pictures). Pure. queueReady and sweepReady both. */
function readyLane(row, now) {
    const seconds = Number(require('../objects/model').parseJson(row.metadata, {}).duration_seconds) || 0;
    if (seconds > 0 && seconds < READY_MIN_SECONDS) return null;
    const lane = laneOf(row, { now });
    return lane === 'backfill' ? null : lane;
}

async function enqueueReady(row, lane) {
    return await require('./queue').enqueue({
        appId: row.app_id, type: TYPE, objectId: row.id, params: require('./previews').sprite.validate({ obj: row, params: {} }),
        idempotencyKey: keyFor(row.id), createdBy: `system:enrich-${lane}`,
    });
}

/**
 * Queue the step for one object the moment it is ready (a recording finalized, a clip cut, an upload completed), so a
 * new video does not wait for the timed run. On unless MEDIA_ENRICH_ON_READY=0; a video known to be shorter than
 * READY_MIN_SECONDS is not queued (one of unknown length is, the job reads it). The same eligibility, key and lanes as
 * the sweep, read again here (the object may have been deleted, held or put under review since it became ready); only
 * a live or new object is queued (an older one is the backfill's, in its turn). At most MEDIA_ENRICH_BACKFILL_BATCH of
 * these live and new jobs are queued or running at a time: past it the object is left to sweepReady (the worker's
 * catch-up). A failed read throws (the caller logs it; sweepReady takes the object later). → { job_id, lane } or null.
 */
async function queueReady(objectId, { now = Date.now(), batch = config.jobs.enrichBackfillBatch } = {}) {
    if (!config.jobs.enrichOnReady || !objectId) return null;
    const out = await inRoom(async () => {
        if (await activeCount(['live', 'new']) >= batch) return null;
        const [row] = await candidates(1, objectId);
        if (!row) return null;
        const lane = readyLane(row, now);
        if (!lane) return null;
        const r = await enqueueReady(row, lane);
        return r.created ? { job_id: r.job.id, lane } : null;
    });
    if (out) { try { require('./worker').kick(); } catch { /* the next tick */ } }
    return out;
}

/** How often the worker runs sweepReady while MEDIA_ENRICH_ON_READY is on (worker.js enrichSweeps). */
const READY_SWEEP_MS = 5 * 60 * 1000;

/**
 * The ready path's catch-up: every live or new object queueReady would queue and has not (its room was full, its read
 * failed, the process stopped between the object becoming ready and the queueing), newest first, live before new,
 * into the room the live and new jobs leave under MEDIA_ENRICH_BACKFILL_BATCH. The same eligibility, key, lanes and
 * 20 s floor as queueReady, so it never queues what the ready path would not, and an object already queued (by
 * either) is not queued again. Only while MEDIA_ENRICH_ON_READY is on; the timed backfill (MEDIA_ENRICH_BACKFILL_MIN)
 * stays off by default and is the only one that takes older objects. A failed read throws (the worker logs it and
 * runs it again next time). → { queued: [{ id, app_id, lane, job_id }], room }.
 */
async function sweepReady({ now = Date.now(), batch = config.jobs.enrichBackfillBatch } = {}) {
    const queued = [];
    let room = 0;
    if (!config.jobs.enrichOnReady) return { queued, room };
    await inRoom(async () => {
        room = Math.max(0, batch - await activeCount(['live', 'new']));
        if (!room) return;
        const ranked = (await candidates(Math.max(100, room * 10)))
            .map((row, i) => ({ row, i, lane: readyLane(row, now) }))
            .filter((r) => r.lane)
            .sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane) || a.i - b.i);
        for (const { row, lane } of ranked) {
            if (queued.length >= room) break;
            try {
                const r = await enqueueReady(row, lane);
                if (r.created) queued.push({ id: row.id, app_id: row.app_id, lane, job_id: r.job.id });
            } catch (err) {
                console.warn(`[Enrich] ready catch-up could not queue ${row.id}: ${err.message}`);
            }
        }
    });
    if (queued.length) {
        console.log(`[Enrich] ready catch-up: queued ${queued.length} sprite job(s) the ready path had left`);
        try { require('./worker').kick(); } catch { /* the next tick */ }
    }
    return { queued, room };
}

module.exports = { sweep, plan, queueReady, sweepReady, READY_SWEEP_MS, laneOf, keyFor, skipReason, LANES, READY_MIN_SECONDS, BACKFILL_CREATOR: 'system:enrich-backfill' };
