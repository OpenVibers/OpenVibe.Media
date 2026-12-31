/**
 * OpenVibe.Media — clip cut reliability.
 *
 *   recutClip(clipId, { reason })   the ONE code path that (re)cuts an existing clip row:
 *                                   resolves the source, cuts, updates the row, thumbnails,
 *                                   commits the outcome with its event. Records cut_error / cut_attempts and
 *                                   schedules an automatic retry on failure.
 *   spec                            the media job clip.cut (lane clips; roadmap WS-G task 3): a new clip's
 *                                   cut and every re-cut run as a job, so they carry media.job.* events and a
 *                                   job id the UI can reattach to (GET /api/v2/:app/jobs/:id). The queue
 *                                   owns the retries (backoff 2, 10, 30 min; a hopeless source fails at once).
 *   settleRecordingClip             a pending clip across a recording's parts (clip.cut reason 'recording'): virtual
 *                                   once the parts its window touches are cut, failed if one cannot be.
 *   timelineWindow / makeVirtual    a clip over a source that has a CMAF timeline (F3.5) is virtual: no cut, no
 *                                   file; ready at once (storage_provider 'timeline') and played as its window of
 *                                   the source's segments. clip.cut is the materialized path (asked for, or no
 *                                   timeline); materializing a virtual clip keeps it playing until the file is in.
 *   materialize (F3.6)              with MEDIA_HLS_ENABLED + MEDIA_MATERIALIZED_CLIPS on and a source timeline, the
 *                                   cut keeps the source's interior segments (copied rows) and re-encodes only the
 *                                   two edges (vod/clip-materialize.js); the full re-encode is unchanged otherwise.
 *   start()                         sweeper: every 3 min, failed clips that still have
 *                                   attempts left are re-cut (or turned virtual, as a recut is,
 *                                   when the source now has a timeline). From the second attempt on, a
 *                                   VOD that lives in cloud storage is first pulled back to
 *                                   local disk (moveToHot) — cutting a multi-hour recording
 *                                   over HTTP is what used to time out — as long as there is
 *                                   comfortable free space for it.
 *                                   A failed clip over a recording is pending again on the recording's
 *                                   parts instead (retryRecording, the clip.cut reason 'recording' job).
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const db = require('../db/database');
const config = require('../config');
const cutter = require('./clip-cutter');
const vodStorage = require('./vod-storage');
const { announce } = require('../announce');
const objects = () => require('../objects/model');

const MAX_ATTEMPTS = 4;
const BACKOFF_MIN = [2, 10, 30, 90];           // minutes before attempt 2, 3, 4, …
const SWEEP_MS = 3 * 60 * 1000;
const HOT_FETCH_FREE_MULTIPLE = 3;             // need free space ≥ 3× the VOD size to pull it back
let _timer = null, _busy = false;

function freeBytes() {
    try { const st = fs.statfsSync(path.resolve(config.vod.path)); return Number(st.bavail) * Number(st.bsize); } catch { return 0; }
}
async function _clipPublic(clip) { try { return await require('./clips-routes').clipPublic(clip, { hls: false }); } catch { return clip; } }

const RECUT_CAP_MS = 30 * 60 * 1000;         // one clip can never hold the queue longer than this

/** (Re)cut one clip row. Returns { ok, error }. Hard-capped so a hung download/cut can't wedge the sweeper. */
async function recutClip(clipId, opts = {}) {
    let timer = null;
    const cap = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: 'timed out', capped: true }), RECUT_CAP_MS); });
    const result = await Promise.race([_recutClip(clipId, opts), cap]);
    clearTimeout(timer);
    if (result && result.capped) {
        const clip = await db.getClipById(clipId);
        if (clip && clip.status === 'processing') return await fail(clipId, clip, Number(clip.cut_attempts) || 1, `gave up after ${Math.round(RECUT_CAP_MS / 60000)} min (hung download or cut)`);
    }
    return result;
}

async function _recutClip(clipId, { reason = 'recut', viaJob = false, job = null, ctx = null } = {}) {
    const clip = await db.getClipById(clipId);
    if (!clip) return { ok: false, error: 'Clip not found' };
    if (clip.utc_clip) return { ok: false, error: 'UTC clips use their verified job', hopeless: true };
    if (!clip.vod_id) return { ok: false, error: 'Clip has no source VOD' };
    const vod = await db.get('SELECT * FROM vods WHERE id = ?', [clip.vod_id]);
    if (!vod) {
        await objects().withObject('clip', clipId, async () => await db.run("UPDATE clips SET status = 'failed', cut_error = ?, cut_next_at = NULL WHERE id = ?", ['Source VOD no longer exists', clipId]));
        return { ok: false, error: 'Source VOD no longer exists' };
    }
    const attempt = (Number(clip.cut_attempts) || 0) + 1;
    // Row and object (back to uploading) together. A virtual clip being materialized stays ready and playing meanwhile.
    if (isVirtual(clip)) await db.run('UPDATE clips SET cut_attempts = ?, cut_next_at = NULL WHERE id = ?', [attempt, clipId]);
    else await objects().withObject('clip', clipId, async () => await db.run("UPDATE clips SET status = 'processing', cut_attempts = ?, cut_next_at = NULL WHERE id = ?", [attempt, clipId]));

    const startTime = Number(clip.start_time) || 0;
    const duration = Math.max(1, (Number(clip.end_time) || 0) - startTime);

    // Materialized clips (docs/materialized-clips.md, F3.6): with MEDIA_HLS_ENABLED + MEDIA_MATERIALIZED_CLIPS and a
    // source that has a source-rendition timeline, the clip's interior rows reference the source's segments and only
    // its two edges are re-encoded — the VOD's own file is not needed. materialize() answers null when the path does
    // not apply (flag off, no timeline, an empty window, not under a job), and the full re-encode below runs exactly
    // as before. A failed or racing attempt goes through fail() like a failed cut: the job retries, and a virtual
    // clip being materialized keeps playing.
    if (job && config.hls.enabled && config.hls.materialized) {
        let mat = null;
        try { mat = await require('./clip-materialize').materialize({ job, ctx, clip, vod }); }
        catch (err) { return await fail(clipId, clip, attempt, err.message, { viaJob, hopeless: !!err.permanent }); }
        if (mat && mat.ok) {
            await markMaterialized(clip, { duration: mat.duration, startTime, endMs: mat.end_ms });
            console.log(`[Clips] Clip ${clipId} materialized over vod ${clip.vod_id}'s timeline (${startTime.toFixed(1)}-${(startTime + mat.duration).toFixed(1)}s, attempt ${attempt})`);
            await require('../indexnow-notify').pingWatch('clip', await db.getClipById(clipId));
            return { ok: true, duration_seconds: mat.duration };
        }
    }

    // Attempt 2+: bring a cloud-stored VOD home first when the disk can take it.
    let source = await vodStorage.resolveMediaSource(vod);
    if (source && source.kind === 'url' && attempt >= 2) {
        const need = (Number(vod.file_size) || 0) * HOT_FETCH_FREE_MULTIPLE;
        if (need && freeBytes() > need) {
            console.log(`[Clips] clip ${clipId}: pulling vod ${vod.id} (${(vod.file_size / 1048576).toFixed(0)} MB) back to local disk for a reliable cut`);
            const r = await vodStorage.moveToHot(vod.id, { trigger: 'clip', reason: `fetched to local disk to cut clip ${clipId}` }).catch(e => ({ ok: false, error: e.message }));
            if (r && r.ok) source = await vodStorage.resolveMediaSource(await db.get('SELECT * FROM vods WHERE id = ?', [vod.id]));
            else console.warn(`[Clips] clip ${clipId}: hot fetch ${r && r.held ? 'refused (the VOD is under a retention hold, its placement stays)' : `failed: ${r && r.error}`} — cutting from the cloud copy`);
        } else {
            console.log(`[Clips] clip ${clipId}: not enough free disk to pull vod ${vod.id} home — cutting from the cloud copy`);
        }
    }
    if (!source) return await fail(clipId, clip, attempt, 'VOD media unavailable (not on disk and no cloud copy)', { viaJob });

    const cut = await cutter.cutClipFile({ source: source.value, startTime, duration });
    if (!cut.ok) return await fail(clipId, clip, attempt, cut.error, { viaJob });
    // Thumbnail first (the clip.ready payload carries it), then the ready transition, the clip's
    // object and its event in one transaction (announce).
    try { await require('../thumbnails/thumbnail-service').generateClipThumbnail(clipId, cut.filePath); } catch { /* */ }
    try { await require('../jobs/preview').queuePreview(clip.app_id, 'clip', clipId); } catch { /* */ }
    await announce(clip.app_id, 'clip.ready', {
        change: async () => {
            await objects().withObject('clip', clipId, async () => await db.run(`UPDATE clips SET file_path = ?, duration_seconds = ?, end_time = ?, status = 'ready', cut_error = NULL, cut_next_at = NULL,
                storage_provider = CASE WHEN storage_provider = 'timeline' THEN 'local' ELSE storage_provider END WHERE id = ?`,
                [cut.filePath, cut.duration, startTime + cut.duration, clipId]));
            // A clip that had been materialized and now has a file of its own is no longer timeline-backed: project()
            // would otherwise preserve metadata.materialized (the clips row has no column to derive it from).
            await db.run(`UPDATE media_objects SET metadata = (COALESCE(NULLIF(metadata, ''), '{}')::jsonb - 'materialized')::text,
                updated_at = ov_now() WHERE id = ?`, [clip.object_id]);
        },
        payload: async () => await _clipPublic(await db.getClipById(clipId)),
    });
    // The file supersedes any rows a previous materialization left. removeObject drops the clip's rows after the
    // commit and deletes only the edge locations no other object's rows still name (F3.4) — the source's interior
    // bytes stay. No rows is a no-op, so the ordinary file cut is unchanged.
    const tl = await require('../objects/timeline').removeObject(clip.object_id)
        .catch(err => { console.warn(`[Clips] Clip ${clipId} timeline cleanup failed: ${err.message}`); return null; });
    if (tl && tl.pending) console.warn(`[Clips] Clip ${clipId}: ${tl.pending} timeline segment row(s) kept — their durable copy could not be deleted; the object sweep retries`);
    // A clip that played as HLS (its rows just went with the old cut) gets the new file's timeline now, not on a later read.
    if (tl && tl.removed > 0 && config.hls.enabled) {
        await require('../objects/timeline-queue').queueCmaf(clip.app_id, clip.object_id)
            .catch(err => console.warn(`[Clips] Clip ${clipId}: queueing the new cut's timeline failed: ${err.message}`));
    }
    // Its enrichment (the seek sprite) is queued now, not on the timed run (MEDIA_ENRICH_ON_READY; never fails the cut).
    await require('../jobs/enrich-backfill').queueReady(clip.object_id)
        .catch(err => { if (!require('../jobs/queue').isFull(err)) console.warn(`[Clips] Clip ${clipId}: queueing its enrichment failed: ${err.message}`); });
    // A clip that had a file already (a trim, a re-cut of a ready clip) leaves its previous cut behind: the row names the new one now.
    // Under a retention hold (its own or its source VOD's) the previous cut is kept: a hold keeps bytes, whatever the row says.
    const old = clip.file_path ? path.resolve(clip.file_path) : null;
    if (old && old !== path.resolve(cut.filePath) && path.dirname(old) === cutter.CLIPS_DIR) {
        // The new cut is in already, so a hold that could not be read only keeps the previous one.
        if (await objects().isHeldRow(clip).catch(() => true)) console.warn(`[Clips] Clip ${clipId} is (or may be) under a retention hold: its previous cut ${path.basename(old)} is kept`);
        else { try { fs.unlinkSync(old); } catch { /* already gone */ } }
    }
    console.log(`[Clips] Clip ${clipId} ${reason} OK from vod ${clip.vod_id} (${startTime.toFixed(1)}-${(startTime + cut.duration).toFixed(1)}s, attempt ${attempt})`);
    // A public, person-made clip that just became ready is indexable: announce its watch page and the sitemap.
    await require('../indexnow-notify').pingWatch('clip', await db.getClipById(clipId));
    return { ok: true, duration_seconds: cut.duration };
}

/**
 * The materialized ready transition (docs/materialized-clips.md step 4): row, object and clip.ready in one
 * transaction. file_path stays NULL and storage_provider stays 'timeline' (it has no location of its own); the
 * object's metadata gains materialized: true, and clipProjection keeps virtual: true beside it, so readiness,
 * playableSql and the verify job treat it as they treat a virtual clip.
 */
async function markMaterialized(clip, { duration, startTime, endMs }) {
    await announce(clip.app_id, 'clip.ready', {
        change: async () => await objects().withObject('clip', clip.id, async () => {
            // end_time is the planned (snapped) end in source seconds, not startTime + duration: an edge that snapped
            // back to its segment boundary, or a window clamped to the first segment, made originMs < startTime, so the
            // old sum overshot the end and every re-cut started from the drifted value.
            await db.run(`UPDATE clips SET file_path = NULL, storage_provider = 'timeline', duration_seconds = ?, end_time = ?,
                status = 'ready', cut_error = NULL, cut_next_at = NULL WHERE id = ?`, [duration, endMs / 1000, clip.id]);
            await db.run(`UPDATE media_objects SET metadata = jsonb_set(COALESCE(NULLIF(metadata, ''), '{}')::jsonb, '{materialized}', 'true'::jsonb)::text,
                updated_at = ov_now() WHERE id = ?`, [clip.object_id]);
        }),
        payload: async () => await _clipPublic(await db.getClipById(clip.id)),
    });
}

/** A failed attempt. Under a job the queue schedules the retry, so nothing is left for the sweeper. */
async function fail(clipId, clip, attempt, error, { viaJob = false, hopeless: hopelessOverride = null } = {}) {
    const msg = String(error || 'cut failed').slice(0, 500);
    // Nothing to retry when the source itself has no footage there (empty recording, window
    // past the end of what was captured): give up now instead of burning the whole ladder. A materialize
    // error that was permanent (codec_unsupported) is passed through as hopeless the same way.
    const hopeless = hopelessOverride != null ? hopelessOverride
        : /No decodable footage|Error opening input: End of file|Source VOD no longer exists|Invalid data found when processing input/i.test(msg);
    const more = !viaJob && attempt < MAX_ATTEMPTS && !hopeless;
    const mins = BACKOFF_MIN[Math.min(attempt - 1, BACKOFF_MIN.length - 1)];
    const nextAt = more ? new Date(Date.now() + mins * 60000).toISOString().replace('T', ' ').slice(0, 19) : null;
    // A virtual clip whose materialization failed still plays from the timeline: it keeps its status and says why.
    if (isVirtual(clip)) {
        await db.run('UPDATE clips SET cut_error = ?, cut_next_at = NULL WHERE id = ?', [msg, clipId]);
        console.warn(`[Clips] Clip ${clipId} materialization attempt ${attempt} failed: ${msg} — it stays virtual`);
        return { ok: false, error: msg, retry_at: null, hopeless };
    }
    await announce(clip.app_id, 'clip.failed', {
        change: async () => await objects().withObject('clip', clipId, async () => await db.run("UPDATE clips SET status = 'failed', cut_error = ?, cut_next_at = ? WHERE id = ?", [msg, nextAt, clipId])),
        payload: async () => await _clipPublic(await db.getClipById(clipId)),
    });
    console.warn(`[Clips] Clip ${clipId} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${msg}${viaJob ? (hopeless ? ' — giving up' : ' — the job retries') : more ? ` — retry in ${mins} min` : ' — giving up'}`);
    return { ok: false, error: msg, retry_at: nextAt, hopeless };
}

// ── Virtual clips (docs/media-fabric.md §4, F3.5) ────────────

function isVirtual(clip) { return !!clip && !clip.file_path && clip.storage_provider === 'timeline' && clip.status === 'ready'; }

/**
 * The window [startTime, endTime) seconds over the source timeline of a VOD → { objectId, endTime } (endTime clamped to
 * the timeline's end), or null: MEDIA_HLS_ENABLED off (nothing would play it), no ready object, no timeline yet, or no
 * segment inside the window. Null means the clip is cut (clip.cut).
 */
async function timelineWindow(vod, startTime, endTime) {
    if (!config.hls.enabled || !vod || !vod.object_id || vod.is_recording) return null;
    const obj = await objects().getObject(vod.object_id);
    if (!obj || obj.lifecycle_status !== 'ready') return null;
    const timeline = require('../objects/timeline');
    const rows = timeline.clipRows(await timeline.list(obj.id, timeline.SOURCE), Math.round(startTime * 1000), Math.round(endTime * 1000));
    if (!rows.some((r) => Number(r.seq) > 0)) return null;
    const last = rows[rows.length - 1];
    return { objectId: obj.id, endTime: startTime + Number(last.end_ms) / 1000 };
}

/** Make a clip row virtual and ready (no ffmpeg): row, object and clip.ready event in one transaction. */
async function makeVirtual(clipId, win) {
    const clip = await db.getClipById(clipId);
    if (!clip) return { ok: false, error: 'Clip not found' };
    if (clip.utc_clip) return { ok: false, error: 'UTC clips use their verified job', hopeless: true };
    const startTime = Number(clip.start_time) || 0;
    const endTime = Math.min(Number(clip.end_time) || 0, win.endTime);
    await announce(clip.app_id, 'clip.ready', {
        change: async () => await objects().withObject('clip', clipId, async () => await db.run(`UPDATE clips SET file_path = NULL, storage_provider = 'timeline',
            duration_seconds = ?, end_time = ?, status = 'ready', cut_error = NULL, cut_next_at = NULL WHERE id = ?`, [endTime - startTime, endTime, clipId])),
        payload: async () => await _clipPublic(await db.getClipById(clipId)),
    });
    console.log(`[Clips] Clip ${clipId} virtual over vod ${clip.vod_id}'s timeline (${startTime.toFixed(1)}-${endTime.toFixed(1)}s)`);
    // A public, person-made clip that just became ready is indexable: announce its watch page and the sitemap.
    await require('../indexnow-notify').pingWatch('clip', await db.getClipById(clipId));
    return { ok: true, duration_seconds: endTime - startTime };
}

/** A file-less clip over a source with a timeline → made virtual (true); otherwise false and it is cut. */
async function retryVirtual(clipId) {
    const clip = await db.getClipById(clipId);
    if (!clip || clip.utc_clip || clip.file_path || !clip.vod_id) return false;
    const win = await timelineWindow(await db.getVodById(clip.vod_id), Number(clip.start_time) || 0, Number(clip.end_time) || 0);
    if (!win) return false;
    await makeVirtual(clipId, win);
    return true;
}

/**
 * The sweep's retry of a failed clip over a recording that no active job follows (its job was refused, or a restart failed
 * it after its job was cancelled or failed): processing again (row and object together, one more of its cut_attempts) under
 * the clip.cut job reason 'recording' (settleRecordingClip), which makes it virtual once the parts its window touches play,
 * or fails it. The active job keeps the sweep from retrying it again, cut_attempts bounds the retries, and a job that gave
 * up on it marks it spent; a queue that refuses the job leaves the clip failed, for the next sweep.
 */
async function retryRecording(row) {
    const set = await objects().withObject('clip', row.id, async () => await db.run(
        "UPDATE clips SET status = 'processing', cut_attempts = COALESCE(cut_attempts, 0) + 1, cut_error = NULL, cut_next_at = NULL WHERE id = ? AND status = 'failed'", [row.id]));
    if (!(set && set.changes)) return;
    try {
        await enqueueCut(row.app_id, row.id, { reason: 'recording', maxAttempts: 10, ownerUserId: row.user_id ?? null, createdBy: `app:${row.app_id}` });
    } catch (err) {
        await objects().withObject('clip', row.id, async () => await db.run(
            "UPDATE clips SET status = 'failed', cut_error = ? WHERE id = ? AND status = 'processing'", [String(err.message).slice(0, 500), row.id]));
        throw err;
    }
}

async function sweep() {
    if (_busy) return;
    _busy = true;
    try {
        const due = await db.all(`SELECT id, app_id, user_id, recording_object_id FROM clips WHERE status = 'failed' AND NOT utc_clip AND vod_id IS NOT NULL
            AND COALESCE(cut_attempts, 0) < ? AND (cut_next_at IS NULL OR cut_next_at <= ov_now())
            AND created_at >= datetime('now', '-30 days')
            AND NOT EXISTS (SELECT 1 FROM media_jobs j WHERE j.job_type = 'clip.cut' AND j.app_id = clips.app_id AND CAST(json_extract(j.params, '$.clip_id') AS INTEGER) = clips.id
                AND (clips.recording_object_id IS NULL OR j.status IN ('proposed', 'queued', 'running')))
            ORDER BY created_at DESC LIMIT 4`, [MAX_ATTEMPTS]) || [];
        for (const row of due) {
            try {
                // A clip over a recording is in recording time: it is pending again on the recording's parts (as its re-cut
                // is), never a window of nor a cut from its first part alone.
                if (row.recording_object_id) { await retryRecording(row); continue; }
                // The same recovery as POST /api/clips/:id/recut: a failed clip whose source now has a timeline turns virtual.
                if (!(await retryVirtual(row.id))) await recutClip(row.id, { reason: 'auto-retry' });
            } catch (e) { console.warn(`[Clips] auto-retry ${row.id}:`, e.message); }
        }
    } finally { _busy = false; }
}

async function start() {
    if (_timer) return;
    try { vodStorage.cleanupStaleDownloads(); } catch { /* */ }
    // Anything left 'processing' by a crash/restart is really failed — queue it for a retry. The rows
    // and their objects (uploading -> failed) in one transaction.
    try {
        await objects().withObject('clip', (ids) => ids, async () => {
            // A pending clip over a recording is not a cut a restart broke while its job goes on waiting for the parts;
            // one whose job is gone (cancelled, failed without a run) is, or it would be pending forever.
            const ids = (await db.all(`SELECT id FROM clips WHERE status = 'processing' AND NOT utc_clip AND (recording_object_id IS NULL
                OR NOT EXISTS (SELECT 1 FROM media_jobs j WHERE j.job_type = 'clip.cut' AND j.app_id = clips.app_id AND j.status IN ('proposed', 'queued', 'running')
                    AND CAST(json_extract(j.params, '$.clip_id') AS INTEGER) = clips.id))`)).map(r => r.id);
            if (ids.length) await db.run(`UPDATE clips SET status = 'failed', cut_error = COALESCE(cut_error, 'interrupted by a restart') WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
            return ids;
        });
    } catch (err) { console.warn('[Clips] marking interrupted cuts failed:', err.message); }
    setTimeout(() => sweep().catch(() => {}), 40 * 1000);
    _timer = setInterval(() => sweep().catch(e => console.warn('[Clips] retry sweep:', e.message)), SWEEP_MS);
    if (_timer.unref) _timer.unref();
    console.log('[Clips] cut retry sweeper started (every 3 min, up to 4 attempts, hot-fetch from attempt 2)');
}

// ── clip.cut as a media job ──────────────────────────────────

/** The clip's media object (legacy:<app>:clip:<id>), the job's object. */
async function clipObjectId(appId, clipId) {
    const row = await db.get('SELECT id FROM media_objects WHERE legacy_ref = ?', [`legacy:${appId}:clip:${clipId}`]);
    return row ? row.id : null;
}

/**
 * Queue the cut of a clip row → { job, created }. A repeated request for the same clip reuses its active job. `prev` (a
 * trim) is the window the clip had before it was narrowed, { start_time, end_time, duration_seconds }: a trim whose cut
 * fails for good puts it back (restoreTrim), so the clip plays its previous cut again instead of turning failed.
 */
async function enqueueCut(appId, clipId, { reason = 'cut', createdBy = null, ownerUserId = null, prev = null, maxAttempts = null } = {}) {
    const queue = require('../jobs/queue');
    if ((await db.getClipById(clipId, appId))?.utc_clip) {
        throw new queue.JobError('timeline.immutable_clip', 'UTC clips cannot be re-cut by the legacy worker', { status: 409, permanent: true });
    }
    const params = { clip_id: Number(clipId), reason, ...(prev ? { prev } : {}) };
    const out = await queue.enqueue({ appId, type: 'clip.cut', objectId: await clipObjectId(appId, clipId), params, dedupeActive: true, createdBy, ownerUserId, maxAttempts });
    try { require('../jobs/worker').kick(); } catch { /* the poll picks it up */ }
    return out;
}

/** The queued or running clip.cut job of a clip, or null. */
async function activeCut(appId, clipId) {
    return await db.get(`SELECT id, status FROM media_jobs WHERE app_id = ? AND job_type = 'clip.cut' AND status IN ('queued', 'running')
        AND CAST(json_extract(params, '$.clip_id') AS INTEGER) = ? ORDER BY id DESC LIMIT 1`, [appId, Number(clipId)]) || null;
}

/**
 * A trim whose cut failed for good: the clip gets the window it had before (`prev`) and, a file clip, is ready again on
 * the file it already had (the superseded file is only removed once a new cut is in, so it is still there), with its
 * clip.ready event. A virtual or materialized clip never left ready; it only gets its window back. Nothing changes when
 * the previous file is gone or the row no longer looks like this trim's failure. → true when the clip was restored.
 */
async function restoreTrim(clipId, prev, error) {
    const clip = await db.getClipById(clipId);
    if (!clip || clip.utc_clip || !prev) return false;
    const w = [Number(prev.start_time) || 0, Number(prev.end_time) || 0, Number(prev.duration_seconds) || 0];
    if (!(w[1] > w[0])) return false;
    if (!clip.file_path) {
        if (!isVirtual(clip)) return false;
        await objects().withObject('clip', clipId, async () => await db.run('UPDATE clips SET start_time = ?, end_time = ?, duration_seconds = ? WHERE id = ?', [...w, clipId]));
        console.warn(`[Clips] Clip ${clipId}: the trim could not be cut (${error}) — it keeps its previous window`);
        return true;
    }
    if (clip.status !== 'failed' || !fs.existsSync(clip.file_path)) return false;
    await announce(clip.app_id, 'clip.ready', {
        change: async () => await objects().withObject('clip', clipId, async () => await db.run(`UPDATE clips SET start_time = ?, end_time = ?, duration_seconds = ?,
            status = 'ready', cut_error = NULL, cut_next_at = NULL WHERE id = ? AND status = 'failed'`, [...w, clipId])),
        payload: async () => await _clipPublic(await db.getClipById(clipId)),
    });
    console.warn(`[Clips] Clip ${clipId}: the trim could not be cut (${error}) — it is ready again on its previous cut`);
    return true;
}

/**
 * One step of a pending clip over a recording (clips-routes _createRecordingClip): virtual and ready once every part its
 * window touches plays; else the touched parts' cuts are queued again (idempotent) and the job waits (retryable
 * media.recording.pending, 2 min doubling to 30). A touched part whose cut failed, or the last attempt, fails the clip.
 */
async function settleRecordingClip(clip, job, ctx) {
    const { JobError } = require('../jobs/queue');
    const recordings = require('./recordings');
    const startTime = Number(clip.start_time) || 0;
    const [startMs, endMs] = [Math.round(startTime * 1000), Math.round((Number(clip.end_time) || 0) * 1000)];
    const recObj = await objects().getObject(clip.recording_object_id);
    const rows = recObj ? await recordings.windowRows(recObj, startMs, endMs, { derive: false }) : [];
    if (rows.some((r) => Number(r.seq) > 0)) {
        const r = await makeVirtual(clip.id, { objectId: recObj.id, endTime: startTime + Number(rows[rows.length - 1].end_ms) / 1000 });
        return { clip_id: clip.id, status: 'ready', duration_seconds: r.duration_seconds ?? null };
    }
    const attempt = Number((ctx && ctx.attempt) ?? job.attempts) || 1;
    const plan = recObj ? await recordings.windowPlan(recObj, startMs, endMs) : null;
    let why = plan && plan.missing.length ? null : 'The recording no longer has these parts';
    for (const p of (why ? [] : plan.missing)) {
        // An earlier cut that failed or was cancelled (an old stream's, a transient failure) is not this clip's answer: a
        // fresh one is queued, keyed on this job (retryTag), and only that cut failing fails the clip.
        const cutId = await require('../objects/timeline-queue').queueCmaf(clip.app_id, p.object_id, { retryTag: job.id }).catch(() => null);
        const cut = cutId ? await db.get('SELECT status FROM media_jobs WHERE id = ?', [cutId]) : null;
        if (cut && ['failed', 'cancelled'].includes(cut.status)) { why = `Part ${p.vod_id} could not be recovered`; break; }
    }
    if (!why && attempt >= (Number(job.max_attempts) || MAX_ATTEMPTS)) why = 'The recording\'s parts were not recovered in time';
    if (why) {
        // Given up by its job, not broken by a restart: the retry sweep leaves it (a re-cut starts it again).
        await db.run('UPDATE clips SET cut_attempts = GREATEST(COALESCE(cut_attempts, 0), ?::integer) WHERE id = ?', [MAX_ATTEMPTS, clip.id]);
        await fail(clip.id, clip, attempt, why, { viaJob: true, hopeless: true });
        throw new JobError('media.recording.unavailable', why, { permanent: true });
    }
    throw new JobError('media.recording.pending', `Waiting for ${plan.missing.length} part(s) of the recording to be recovered`,
        { retryAfterS: Math.min(1800, 60 * 2 ** attempt) });
}

const spec = {
    lane: 'clips',
    maxAttempts: MAX_ATTEMPTS,
    timeoutMs: RECUT_CAP_MS + 5 * 60 * 1000,
    needsObject: false,
    backoffS: (attempt) => BACKOFF_MIN[Math.min(Math.max(0, attempt - 1), BACKOFF_MIN.length - 1)] * 60,   // after attempt 1: 2 min, then 10, 30
    validate({ params }) {
        const id = Number(params && params.clip_id);
        if (!Number.isInteger(id) || id < 1) throw new (require('../jobs/queue').JobError)('media.job.invalid', 'clip.cut needs params.clip_id', { permanent: true });
        return { clip_id: id, reason: String((params && params.reason) || 'cut').slice(0, 40) };
    },
    async run(job, ctx) {
        const { JobError } = require('../jobs/queue');
        const clip = await db.getClipById(job.params.clip_id);
        if (!clip || clip.app_id !== job.app_id) throw new JobError('not_found', 'The clip no longer exists', { permanent: true });
        if (job.params.reason === 'recording' && clip.recording_object_id) return await settleRecordingClip(clip, job, ctx);
        const r = await recutClip(clip.id, { reason: job.params.reason || 'cut', viaJob: true, job, ctx });
        if (!r.ok) {
            // The last attempt of a trim (the worker retries only a non-permanent failure with attempts left): the
            // clip gets its previous window back instead of staying failed.
            const attempts = Number((ctx && ctx.attempt) ?? job.attempts) || 0;
            const last = !!r.hopeless || attempts >= (Number(job.max_attempts) || MAX_ATTEMPTS);
            if (last && job.params.reason === 'trim' && job.params.prev) {
                try { await restoreTrim(clip.id, job.params.prev, r.error); } catch (err) { console.warn(`[Clips] Clip ${clip.id}: restoring the window before the trim failed: ${err.message}`); }
            }
            throw new JobError('clip_cut_failed', r.error || 'cut failed', { permanent: !!r.hopeless });
        }
        return { clip_id: clip.id, status: 'ready', duration_seconds: r.duration_seconds ?? null };
    },
};

module.exports = { recutClip, sweep, start, enqueueCut, activeCut, restoreTrim, clipObjectId, timelineWindow, makeVirtual, isVirtual, spec, MAX_ATTEMPTS };
