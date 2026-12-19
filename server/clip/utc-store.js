'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const db = require('../db/database');
const config = require('../config');
const queue = require('../jobs/queue');
const timeline = require('../objects/timeline');
const model = require('../objects/model');
const { JOB, isObjectId, missing, unavailable, uncovered, windowOf } = require('./utc-service');
const { exactRows, MAX_ROWS } = require('./utc-window');

const SELECT = `
    SELECT u.*, c.status AS clip_status, c.watch_id, c.vod_id, c.title, c.created_at,
           c.start_time, c.end_time, c.duration_seconds, j.status AS job_status
    FROM media_utc_clips u
    JOIN clips c ON c.id = u.clip_id AND c.object_id = u.clip_object_id AND c.app_id = u.app_id AND c.utc_clip
    JOIN media_objects o ON o.id = u.clip_object_id AND o.app_id = u.app_id AND o.lifecycle_status <> 'deleted'
    LEFT JOIN media_jobs j ON j.id = u.job_id AND j.app_id = u.app_id
    WHERE u.clip_object_id = ?
`;

function clipView(row, status) {
    return {
        id: Number(row.clip_id), app_id: row.app_id, title: row.title || 'Clip', status,
        visibility: 'private', is_public: false, playback_url: status === 'ready' ? `${config.publicUrl}/c/${row.clip_id}` : '',
        ...(row.watch_id ? { watch_id: row.watch_id } : {}),
        ...(row.vod_id != null ? { vod_id: Number(row.vod_id) } : {}),
        start_time: Number(row.start_time), end_time: Number(row.end_time),
        duration_seconds: Number(row.duration_seconds), created_at: row.created_at,
    };
}

function result(row) {
    const from = Number(row.from_ms), to = Number(row.to_ms);
    const a = Number(row.actual_from_ms), b = Number(row.actual_to_ms);
    const ready = row.clip_status === 'ready' && row.actual_from_ms != null && row.actual_to_ms != null
        && Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= from && b <= to && a < b;
    const failed = row.clip_status === 'failed' || row.clip_status === 'ready' || ['cancelled', 'failed', 'succeeded'].includes(row.job_status);
    return {
        object_id: row.object_id, ...windowOf(row.axis, from, to), clip_object_id: row.clip_object_id,
        actual: ready ? windowOf(row.axis, a, b) : null,
        clip: clipView(row, ready ? 'ready' : failed ? 'failed' : 'processing'),
    };
}

function safeObject(o) {
    return o && ['ready', 'uploading'].includes(o.lifecycle_status)
        && (o.review_status == null || o.review_status === 'clear')
        && !['minor_sexual', 'sex_acts'].includes(o.review_category);
}

/** Lock the authorized canonical object and verify the witness before reserving or publishing a clip. */
async function lockedResource(resource) {
    const current = await db.get(`SELECT id, app_id, namespace, owner_user_id, owner_app, owner_subject, visibility, lifecycle_status, review_status, review_category
        FROM media_objects WHERE id = ? AND app_id = ? FOR SHARE`, [resource.objectId, resource.appId]);
    if (!safeObject(current) || current.visibility !== resource.visibility
        || (current.owner_user_id == null ? null : Number(current.owner_user_id)) !== resource.ownerUserId
        || (resource.namespace != null && current.namespace !== resource.namespace)) throw missing();
    return current;
}

/** The broadcast owner and non-revocation rule, checked while the broadcast/object rows are share-locked. */
async function lockedBroadcast(request, canonical) {
    const row = await db.get(`SELECT owner_subject, dedicated_revoked_at FROM media_broadcasts
        WHERE object_id = ? FOR SHARE`, [request.objectId]);
    if (!row) {
        if (request.principal.requiresBroadcast === true) throw missing();
        return null;
    }
    if (row.owner_subject !== canonical.owner_subject || row.dedicated_revoked_at != null) throw missing();
    const authority = request.principal.authority || (request.principal.subject != null ? 'user' : 'service');
    if (authority === 'user') {
        if (!request.principal.subject || row.owner_subject !== request.principal.subject) throw missing();
    } else if (authority === 'service') {
        if (request.principal.key !== 'svc:' + canonical.app_id + '@' + canonical.namespace
            || request.principal.userId == null || canonical.owner_user_id == null
            || Number(request.principal.userId) !== Number(canonical.owner_user_id)
            || canonical.owner_app !== canonical.app_id) throw missing();
    } else throw missing();
    return row;
}

async function lockedPin(request, source, canonical) {
    const pin = source.pinObjectId === canonical.id ? canonical
        : await db.get(`SELECT id, app_id, namespace, owner_user_id, lifecycle_status, review_status, review_category FROM media_objects
            WHERE id = ? AND app_id = ? FOR SHARE`, [source.pinObjectId, request.appId]);
    if (!safeObject(pin) || pin.namespace !== canonical.namespace
        || pin.owner_user_id !== canonical.owner_user_id) throw uncovered();
    if (source.vodId != null) {
        const vod = await db.get('SELECT id, object_id FROM vods WHERE app_id = ? AND id = ? FOR SHARE', [request.appId, source.vodId]);
        if (!vod || vod.object_id !== pin.id) throw uncovered();
    }
    return pin;
}

/** Seed the idempotency record, private object and durable job in one root transaction. */
async function accept(request, source) {
    return db.getDb().tx(async () => {
        await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.timeline-clip:${request.scopeKey}`]);
        const prior = await find(request.scopeKey, request.appId);
        if (prior) return { replayed: true, row: prior };
        if (!config.hls.enabled) throw unavailable();
        const canonical = await lockedResource(request.resource);
        await lockedBroadcast(request, canonical);
        await lockedPin(request, source, canonical);
        const clip = await db.createClip({
            app_id: request.appId, user_id: request.principal.userId, channel_user_id: request.resource.ownerUserId,
            title: 'Clip', start_time: source.startMs / 1000, end_time: source.endMs / 1000,
            duration_seconds: (source.endMs - source.startMs) / 1000,
            visibility: 'private', is_public: 0, status: 'processing', audio_only: source.audioOnly,
            // The legacy VOD cutter never claims a timeline-created clip.
            vod_id: null,
        });
        const id = clip.lastInsertRowid;
        await db.run('UPDATE clips SET utc_clip = true WHERE app_id = ? AND id = ?', [request.appId, id]);
        const row = await db.getClipById(id, request.appId);
        if (!isObjectId(row?.object_id)) throw unavailable();

        // Inherit the namespace, not just the public site id. Preserve the verified caller's subject when available.
        await db.run('UPDATE media_objects SET namespace = ?, owner_subject = COALESCE(?, owner_subject) WHERE id = ? AND app_id = ?',
            [canonical.namespace, request.principal.subject, row.object_id, request.appId]);
        const { job } = await queue.enqueue({
            appId: request.appId, type: JOB, objectId: row.object_id, params: { clip_object_id: row.object_id },
            createdBy: request.principal.key, ownerUserId: request.principal.userId,
        });
        const accepted = result({ ...row, object_id: request.objectId, clip_id: id, clip_object_id: row.object_id,
            axis: request.axis, from_ms: request.fromMs, to_ms: request.toMs, clip_status: 'processing', job_status: 'queued' });
        await db.run(`INSERT INTO media_utc_clips
            (scope_key, request_hash, app_id, object_id, principal, axis, from_ms, to_ms, source, clip_id, clip_object_id, job_id, accepted)
            VALUES (?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?::jsonb, ?, ?, ?, ?::jsonb)`, [
            request.scopeKey, request.requestHash, request.appId, request.objectId, JSON.stringify(request.principal),
            request.axis, request.fromMs, request.toMs, JSON.stringify(source), id, row.object_id, job.id, JSON.stringify(accepted),
        ]);
        db.getDb().afterCommit(() => { require('../jobs/worker').kick(); });
        return { replayed: false, row: { accepted } };
    });
}

function find(scopeKey, appId) {
    return db.get('SELECT request_hash, accepted FROM media_utc_clips WHERE scope_key = ? AND app_id = ?', [scopeKey, appId]);
}

function findClip(objectId) { return db.get(SELECT, [objectId]); }

async function durationLimitMs() {
    const seconds = Number(await db.getSetting('max_clip_duration'));
    return Number.isFinite(seconds) && seconds >= 1 ? Math.floor(seconds * 1000) : 60_000;
}

/** V1 pins verified local immutable bytes, never a RAM pathname that can be evicted outside the Media index. */
async function confirmLocal(row, root) {
    if (!row.local_path) throw unavailable();
    try {
        const real = await fs.realpath(row.local_path);
        const rel = path.relative(root, real);
        if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) throw unavailable();
        const st = await fs.stat(real);
        const offset = Number(row.byte_offset || 0), length = Number(row.byte_length || 0);
        if (!st.isFile() || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
            || offset < 0 || length <= 0 || offset + length > st.size
            || (!row.packed_object_id && (offset !== 0 || length !== st.size))) throw unavailable();
    } catch { throw unavailable(); }
}

async function staticRefs(source) {
    const from = source.startMs, to = source.endMs;
    const init = await db.get('SELECT * FROM media_timeline WHERE object_id = ? AND rendition = ? AND seq = 0 FOR SHARE',
        [source.pinObjectId, timeline.SOURCE]);
    const rows = await db.all(`SELECT * FROM media_timeline WHERE object_id = ? AND rendition = ? AND seq > 0
        AND start_ms >= ? AND start_ms < ? ORDER BY start_ms, seq LIMIT ? FOR SHARE`,
    [source.pinObjectId, timeline.SOURCE, from, to, MAX_ROWS + 1]);
    return exactRows(init, rows, from, to, timeline);
}

/** Called in the worker claim's saveCheckpoint transaction. A stale claim rolls back all publication writes. */
async function publish({ id, jobId, request, source }, projectWindow) {
    if (!config.hls.enabled) throw unavailable();
    await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.timeline:${source.pinObjectId}`]);
    const running = await db.get(`SELECT id FROM media_jobs WHERE id = ? AND app_id = ?
        AND object_id = ? AND status = 'running' AND cancel_requested = 0 FOR UPDATE`, [jobId, request.appId, id]);
    const clip = await db.get(`SELECT id, object_id FROM clips WHERE object_id = ? AND app_id = ? AND utc_clip FOR UPDATE`, [id, request.appId]);
    if (!running || !clip) throw unavailable();
    const canonical = await lockedResource(request.resource);
    await lockedBroadcast(request, canonical);
    await lockedPin(request, source, canonical);
    const clipObject = await db.get('SELECT * FROM media_objects WHERE id = ? AND app_id = ? FOR UPDATE', [id, request.appId]);
    if (!safeObject(clipObject) || clipObject.visibility !== 'private' || clipObject.namespace !== canonical.namespace) throw missing();

    let refs;
    if (source.format === 'static-v1') refs = await staticRefs(source);
    else {
        if (typeof projectWindow !== 'function') throw unavailable();
        const projected = await projectWindow({ source, request, clipObject, jobId });
        if (!Array.isArray(projected) || !projected.length) throw uncovered();
        const [init, ...segments] = projected;
        refs = exactRows(init, segments, 0, request.toMs - request.fromMs, timeline);
    }
    const root = await fs.realpath(timeline.localRoot()).catch(() => { throw unavailable(); });
    for (const ref of refs) await confirmLocal(ref, root);
    await timeline.replace(id, timeline.SOURCE, refs, { jobId });
    const changed = await db.run(`UPDATE media_utc_clips SET actual_from_ms = ?, actual_to_ms = ?
        WHERE app_id = ? AND clip_object_id = ? AND job_id = ? AND actual_from_ms IS NULL`,
    [request.fromMs, request.toMs, request.appId, id, jobId]);
    if (changed.changes !== 1) throw unavailable();
    await db.withObject('clip', clip.id, () => db.run(`UPDATE clips SET status = 'ready',
        storage_provider = 'timeline', cut_error = NULL, cut_next_at = NULL WHERE object_id = ? AND app_id = ? AND utc_clip`,
    [id, request.appId]));
    // Keep the canonical relationship for source holds and provenance, but do not create a legacy
    // virtual-cut fallback. Older binaries must also fail closed if these pinned refs disappear.
    await model.setRelationship(id, 'clip_of', request.objectId, { verified_timeline: true });
    const view = result(await findClip(id));
    await require('../events').record('clip.ready', request.appId, view.clip);
}

async function fail({ id, appId, jobId }) {
    const claim = await db.get(`SELECT u.clip_id FROM media_utc_clips u JOIN media_jobs j ON j.id = u.job_id
        WHERE u.app_id = ? AND u.clip_object_id = ? AND u.job_id = ? AND u.actual_from_ms IS NULL AND j.cancel_requested = 0 FOR UPDATE OF u, j`,
    [appId, id, jobId]);
    if (!claim?.clip_id) return;
    const changed = await db.withObject('clip', claim.clip_id, () => db.run(`UPDATE clips SET status = 'failed',
        cut_error = 'Verified timeline media unavailable', cut_next_at = NULL
        WHERE object_id = ? AND app_id = ? AND utc_clip AND status = 'processing'`, [id, appId]));
    if (changed.changes) await require('../events').record('clip.failed', appId, result(await findClip(id)).clip);
}

function wake() { try { require('../events').kick(); } catch { /* the relay polls */ } }

function createStore({ projectWindow } = {}) {
    return { accept, find, findClip, result, durationLimitMs, publish: (args) => publish(args, projectWindow), fail, wake,
        jobError: (code, detail, options) => new queue.JobError(code, detail, options) };
}

module.exports = { createStore, findClip };
