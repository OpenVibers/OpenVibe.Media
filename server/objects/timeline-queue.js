/**
 * OpenVibe.Media — queue a finished video's timeline and its packing (docs/media-fabric.md §3, F3)
 *
 * queueCmaf(appId, objectId) enqueues `object.cmaf` for a ready media object that has no source timeline yet: from the
 * finalize of a recording (server/vod/finalize.js), and lazily from GET …/download?format=json so a VOD older than F3.1
 * gets one on its first request. Nothing happens (null) with MEDIA_HLS_ENABLED off, for a missing, unready or non-media
 * object, or once the timeline exists. One job per object: dedupeActive joins a queued or running cut, and the
 * idempotency key `object.cmaf:<id>` (or `:transcode` when first queued with transcoding on) answers a later call with
 * the same job. A clip's key also names its file (`object.cmaf:<id>:<file version>`, derive.fileVersion): a trim or
 * re-cut gives the clip a new file and drops its rows, and its next request queues a job for the new file instead of
 * replaying the old one. With { retryTag } (a pending recording clip's job id), a job under the key that failed or was
 * cancelled is not replayed: a fresh cut is queued under `<key>:retry:<tag>`, which a repeat with the same tag replays.
 * → the job id, or null.
 *
 * queuePack(appId, objectId, { rendition }) enqueues `object.pack` once a cut's rows are committed (server/jobs/cmaf.js,
 * server/jobs/rendition.js), so packing follows the cut by itself instead of an operator's hand. Nothing happens (null)
 * with MEDIA_HLS_ENABLED off or for a missing or non-media object. One job at a time per object and rendition:
 * dedupeActive joins a queued or running pack, so a rerun while it is active joins it and a later cut queues a new one.
 * → the job id, or null.
 *
 * queueRendition(appId, objectId, { rendition }) enqueues `rendition.create` for a ready media object that does not have
 * that rendition yet (docs/media-fabric.md §5, F4): lazily, from the master playlist route and from
 * GET …/download?format=json (objects/hls.js). Nothing happens (null) with MEDIA_HLS_ENABLED or MEDIA_RENDITIONS off,
 * for a missing, unready, held or non-media object, for a virtual clip (it plays its source's window), for a rung no
 * administrator approved for this object (objects/rendition-grants.js), or once the rows exist. One job per object,
 * rendition, source cut AND approval: dedupeActive joins a queued or running one, and the idempotency key
 * `rendition.create:<id>:<name>:<srcver>:<grant>` (srcver = a short hash of the source rows) answers a later request with
 * the same job — so a source below the rung's height settles after the one job that decided to skip it, while a re-cut
 * source gets a new key and is queued again. → the job id, or null.
 */
'use strict';

const crypto = require('crypto');
const config = require('../config');
const lazyQueuedAt = [];
let pendingLazy = 0;

/**
 * The identity of the source cut a rendition is made against: the first 16 hex of sha256 over the source rows' (seq,
 * sha256) in seq order. A re-cut changes the rows and so the key; the same cut keeps deduping a skipped or failed job.
 */
function sourceVersion(rows) {
    const h = crypto.createHash('sha256');
    for (const r of rows) h.update(`${Number(r.seq)}:${r.sha256 || ''}\n`);
    return h.digest('hex').slice(0, 16);
}

async function queueCmaf(appId, objectId, { segment_seconds = null, lazy = false, now = Date.now(), retryTag = null } = {}) {
    if (!config.hls.enabled || !appId || !objectId) return null;
    const obj = await require('./model').getObject(objectId);
    if (!obj || obj.lifecycle_status !== 'ready' || !require('../jobs/derive').isMediaObject(obj)) return null;
    if (await require('./timeline').has(obj.id)) return null;
    // Count persisted jobs (including those from before a restart) and successful queues in this process. Reserve
    // synchronously after the count so concurrent reads cannot overshoot it while their enqueues are in flight.
    let recent = 0;
    if (lazy) {
        while (lazyQueuedAt.length && lazyQueuedAt[0] <= now - 3600000) lazyQueuedAt.shift();
        const row = await require('../db/database').get("SELECT COUNT(*) AS n FROM media_jobs WHERE created_by = 'system:timeline-backfill' AND created_at >= ov_now_iso('-1 hour')");
        recent = Number(row.n);
    }
    const queue = require('../jobs/queue');
    const params = require('../jobs/cmaf').spec.validate({ appId, obj, params: segment_seconds != null ? { segment_seconds } : {} });
    // Mark jobs first queued with transcoding on. An older copy-only codec failure gets this one new key on a lazy
    // request. A failed transcode job already has the key and is replayed, so lazy reads cannot start a retry loop.
    // A clip is keyed on its file as well (derive.fileVersion): a trim or re-cut replaces the file under the same object and
    // drops its rows, and the old key would only replay the job that cut the superseded file.
    const version = await require('../jobs/derive').fileVersion(obj);
    let idempotencyKey = version ? `object.cmaf:${obj.id}:${version}` : `object.cmaf:${obj.id}`;
    if (config.hls.transcode) {
        const last = await require('../db/database').get(`SELECT status, error_code, idempotency_key FROM media_jobs
            WHERE app_id = ? AND object_id = ? AND job_type = 'object.cmaf'${version ? ' AND idempotency_key IN (?, ?)' : ''}
            ORDER BY created_at DESC, id DESC LIMIT 1`, version ? [appId, obj.id, idempotencyKey, `${idempotencyKey}:transcode`] : [appId, obj.id]);
        if (!last || String(last.idempotency_key || '').startsWith(`${idempotencyKey}:transcode`) ||
            (lazy && last.status === 'failed' && last.error_code === 'codec_unsupported')) idempotencyKey += ':transcode';
    }
    // A caller that waits on the cut (a pending recording clip's job) gets a fresh one when the job under the key failed or
    // was cancelled, instead of its replay: keyed on the caller's tag, so a repeat replays that one cut and its failure is
    // the caller's answer.
    if (retryTag) {
        const prior = await require('../db/database').get('SELECT status FROM media_jobs WHERE app_id = ? AND idempotency_key = ?', [appId, idempotencyKey]);
        if (prior && ['failed', 'cancelled'].includes(prior.status)) idempotencyKey += `:retry:${String(retryTag).slice(0, 60)}`;
    }
    if (lazy) {
        if (Math.max(recent, lazyQueuedAt.length) + pendingLazy >= config.hls.backfillPerHour) return null;
        pendingLazy++;
    }
    try {
        const r = await queue.enqueue({
            appId, type: 'object.cmaf', objectId: obj.id, params,
            dedupeActive: true, idempotencyKey, createdBy: lazy ? 'system:timeline-backfill' : 'system:timeline',
        });
        if (r.created && lazy) lazyQueuedAt.push(now);
        if (r.created) require('../jobs/worker').kick();
        return r.job ? r.job.id : null;
    } finally { if (lazy) pendingLazy--; }
}

async function queuePack(appId, objectId, { rendition = null } = {}) {
    if (!config.hls.enabled || !appId || !objectId) return null;
    const obj = await require('./model').getObject(objectId);
    if (!obj || !require('../jobs/derive').isMediaObject(obj)) return null;
    const queue = require('../jobs/queue');
    const params = await require('../jobs/pack').spec.validate({ appId, obj, params: rendition ? { rendition } : {} });
    const r = await queue.enqueue({
        appId, type: 'object.pack', objectId: obj.id, params,
        dedupeActive: true, createdBy: 'system:timeline',
    });
    if (r.created) require('../jobs/worker').kick();
    return r.job ? r.job.id : null;
}

/**
 * The renditions this server ships for the master playlist: the ladder names of rendition.create. Kept here so the
 * routes and this module agree without objects/hls.js requiring the job.
 */
function renditionNames() { return require('../jobs/rendition').renditionNames(); }

/**
 * Whether an object is a clip that plays without a file of its own: a virtual clip (F3.5) or a materialized one
 * (F3.6), both given metadata.virtual by clipProjection. rendition.create needs a file (resolveSource answers null
 * without file_path), so neither one can ever be cut a rendition.
 */
function isVirtualClip(obj) {
    if (!obj) return false;
    const md = require('./model').parseJson(obj.metadata, {});
    // A recording (docs/recordings.md) is virtual the same way: its parts are cut, renditioned and moved, never it.
    return md.virtual === true && (obj.kind === 'clip' || md.recording === true);
}

/**
 * Queue `rendition.create` for each rung the object does not have yet (one, '720p'), joined per object and rendition.
 * `rendition` names a single rung instead of the whole ladder. → the first job id, or null when nothing was queued.
 */
async function queueRendition(appId, objectId, { rendition = null } = {}) {
    if (!config.hls.enabled || !config.hls.renditions || !appId || !objectId) return null;
    const obj = await require('./model').getObject(objectId);
    if (!obj || obj.lifecycle_status !== 'ready' || !require('../jobs/derive').isMediaObject(obj)) return null;
    // A held object is left alone (as the rendition job itself refuses it): queue nothing, so a hold does not burn jobs.
    if (await require('./model').isHeld(obj.id)) return null;
    const timeline = require('./timeline');
    // A clip that plays without a file of its own gets no rendition of its own: a virtual clip (no rows, F3.5) plays
    // its source's window; a materialized one (own rows over the source's bytes, F3.6) has no file to transcode from.
    if (isVirtualClip(obj) || (obj.kind === 'clip' && !await timeline.has(obj.id))) return null;
    const queue = require('../jobs/queue');
    const names = rendition ? [String(rendition)] : renditionNames();
    // Only a rung an administrator approved for this object (objects/rendition-grants.js); a failed lookup queues none.
    let grants;
    try { grants = await require('./rendition-grants').grantsOf(obj.id); } catch (err) {
        console.warn(`[HLS] Rendition approvals unreadable for ${obj.id}:`, err.message);
        return null;
    }
    const srcVer = sourceVersion(await timeline.list(obj.id, timeline.SOURCE));
    let first = null;
    for (const name of names) {
        if (!grants.has(name) || await timeline.has(obj.id, name)) continue;
        const params = await require('../jobs/rendition').spec.validate({ appId, obj, params: { rendition: name } });
        const r = await queue.enqueue({
            appId, type: 'rendition.create', objectId: obj.id, params,
            dedupeActive: true, idempotencyKey: `rendition.create:${obj.id}:${name}:${srcVer}${require('./rendition-grants').keySuffix(grants.get(name))}`, createdBy: 'system:rendition',
        });
        if (r.created) require('../jobs/worker').kick();
        if (first == null && r.job) first = r.job.id;
    }
    return first;
}

/**
 * Cut a ready object's timeline again from its current bytes, even when a source timeline already exists. A repair
 * after a bad recording replaces the file (server/vod/vod-repair.js), so the old rows name the broken copy: this queues
 * object.cmaf under a key unique to that file version. The job replaces the source rows in one transaction and deletes
 * the previous cut's bytes, so the same hls_url starts serving the repaired video. → the job id, or null.
 */
async function queueRecut(appId, objectId, { reason = 'repair', version = null, segmentSeconds = null } = {}) {
    if (!config.hls.enabled || !appId || !objectId) return null;
    const obj = await require('./model').getObject(objectId);
    if (!obj || obj.lifecycle_status !== 'ready' || !require('../jobs/derive').isMediaObject(obj)) return null;
    const queue = require('../jobs/queue');
    const params = require('../jobs/cmaf').spec.validate({ appId, obj, params: segmentSeconds != null ? { segment_seconds: segmentSeconds } : {} });
    const idempotencyKey = `object.cmaf:${obj.id}:${reason}${version ? `:${version}` : ''}`;
    const r = await queue.enqueue({
        appId, type: 'object.cmaf', objectId: obj.id, params,
        dedupeActive: true, idempotencyKey, createdBy: `system:${reason}`,
    });
    if (r.created) require('../jobs/worker').kick();
    return r.job ? r.job.id : null;
}

module.exports = { queueCmaf, queuePack, queueRendition, queueRecut, isVirtualClip, sourceVersion };
