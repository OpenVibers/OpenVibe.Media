/**
 * OpenVibe.Media — Clips API routes (mounted at /api/v1/:app/clips)
 *
 * POST   /        { vod_id, start_s, end_s, title?, user_id? } → { id, status }
 *                 Multipart `video` uploads a cut clip; a vod_id it names caps its visibility.
 *                 The cut runs in the background (works on the local file or a
 *                 presigned B2/R2 URL); clip.ready|clip.failed events are queued on
 *                 completion. Also accepts a live cut against a still-recording
 *                 VOD (clamped to flushed footage, like the predecessor).
 * GET    /:id     clip meta (status: processing | ready | failed)
 * GET    /        list (?limit&offset&vod_id&stream_id&user_id&auto_generated&status&since)
 * POST   /:id/trim { start_s, end_s } (seconds into the clip) → narrowed in place, cut again from the source
 * PUT    /:id     update title/visibility (and auto_generated, app key only)
 * DELETE /:id     delete file + offloaded objects + row
 */
'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const config = require('../config');
const db = require('../db/database');
const tools = require('./media-tools');
const { tenantAuth, tenantCors } = require('../auth');
const cache = require('openvibe-shared/cache-policy');
const objects = require('../objects/model');
const labels = require('../labels');

const router = express.Router({ mergeParams: true });
router.use(tenantCors);

/** The sharing handle the app mounted (server/sharing.js), or null in a bare test app. */
const sharingOf = (req) => (req.app && req.app.locals ? req.app.locals.sharing : null);
/**
 * Register a fresh clip with the sharing system at its visibility's audience. In its own savepoint: inside the create's
 * transaction (_createCapped) a share row that fails is left out, as before, and the clip is still made.
 */
async function registerClip(req, id, visibility) {
    const sharing = sharingOf(req);
    if (sharing) await db.getDb().tx(async () => await sharing.register('clip', id, visibility)).catch((err) => console.warn('[Clips] share row not registered:', err.message));
}

/**
 * Insert a clip never more visible than its VOD (and, given `recordingId`, its recording) is now, and register its
 * share row, in one transaction: the recording and the VOD are locked, in the order recordings.syncPart takes them, and
 * read again right before the insert. A VOD made private while the clip was being prepared (a slow source, a probe)
 * caps it here; one made private after sees the clip and its share row together once this commits (vod-clip-caps.js
 * locks the VOD first), so a share row is never registered at an audience the VOD has taken back. A VOD gone meanwhile
 * counts as private. → { result, visibility }.
 */
async function _createCapped(req, fields, { vodId = null, recordingId = null } = {}) {
    return await db.getDb().tx(async () => {
        let visibility = fields.visibility;
        if (recordingId) await db.get('SELECT object_id FROM media_recordings WHERE object_id = ? FOR UPDATE', [recordingId]);
        if (vodId) {
            const vod = await db.get('SELECT visibility, is_public FROM vods WHERE id = ? AND app_id = ? FOR UPDATE', [vodId, fields.app_id]);
            visibility = capVisibility(visibility, vod ? _sourceVisibility(vod) : 'private');
        }
        if (recordingId) visibility = capVisibility(visibility, await require('./recordings').visibilityOf(recordingId));
        const result = await db.createClip({ ...fields, visibility, is_public: visibility === 'public' ? 1 : 0 });
        await registerClip(req, result.lastInsertRowid, visibility);
        return { result, visibility };
    });
}

// ── Direct clip upload (browser MediaRecorder blob → multipart `video`) ──
// Blobs can arrive with codec-qualified types, empty types, or
// application/octet-stream depending on the browser/platform.
const CLIP_MIME_TO_EXT = { 'video/webm': '.webm', 'video/mp4': '.mp4', 'video/x-matroska': '.mkv', 'video/ogg': '.ogg' };
function baseMediaType(mime) { return (mime || '').split(';')[0].trim().toLowerCase(); }
const clipUploadStorage = multer.diskStorage({
    destination: (_req, _file, cb) => {
        const dir = path.resolve(config.vod.clipsPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
    },
    filename: (req, file, cb) => {
        const ext = CLIP_MIME_TO_EXT[baseMediaType(file.mimetype)] || '.webm';
        cb(null, `clip-${req.params.app}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
    },
});
const clipUpload = multer({
    storage: clipUploadStorage,
    limits: { fileSize: config.vod.maxSizeMb * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const base = baseMediaType(file.mimetype);
        if (CLIP_MIME_TO_EXT[base] || base === 'application/octet-stream' || base === '' || base.startsWith('video/')) cb(null, true);
        else cb(new Error('Only video files are allowed for clips'));
    },
});

// { readiness: true } (API responses) adds the object's readiness levels (server/objects/readiness.js);
// the clip.ready / clip.failed payloads leave them out, as vodPublic's do. `hls` selects the playlist
// fields: undefined = discover them for this row (a single-item read), false = omit them (an event payload
// must never carry a signed URL into the outbox), an object = the answer a list route already batched.
const pictureUrl = (...a) => require('../thumbnails/private-pictures').pictureUrl(...a);
async function clipPublic(clip, { readiness = false, hls, counts = false, realFor = null } = {}) {
    if (!clip) return null;
    // The distinct-visitor count is the creator's number as much as the real counts are: it is published only to a
    // caller that may read this item's real numbers (server/views/real.js).
    const reader = typeof realFor === 'function' ? realFor : (counts === 'real' ? () => true : null);
    const mayReal = reader ? reader(null, { service: 'media', kind: 'clip', id: String(clip.id) }) : true;
    const out = {
        ...(mayReal ? { unique_views: clip.unique_views || 0 } : {}),

        id: clip.id,
        app_id: clip.app_id,
        // The id its watch page is addressed by (openvibe.video/watch?v=<watch_id>), in the same id space as a VOD's.
        watch_id: clip.watch_id || await require('../watch-ids').ensure('clip', clip.id),
        vod_id: clip.vod_id,
        // A clip over a recording (docs/recordings.md): start_time/end_time are in the recording's time.
        ...(clip.recording_object_id && { recording_id: clip.recording_object_id, time_base: 'recording' }),
        stream_id: clip.stream_id,
        channel_user_id: clip.channel_user_id || null,
        user_id: clip.user_id,
        title: clip.title,
        description: clip.description,
        status: clip.status || (clip.file_path ? 'ready' : 'processing'),
        cut_error: clip.cut_error || null,
        cut_attempts: Number(clip.cut_attempts) || 0,
        cut_next_at: clip.cut_next_at || null,
        will_retry: clip.status === 'failed' && !!clip.cut_next_at,
        start_time: clip.start_time,
        end_time: clip.end_time,
        duration: clip.duration_seconds || 0,
        duration_seconds: clip.duration_seconds || 0,
        // Basename only — the inherited SPA derives its playback URL from this.
        file_path: clip.file_path ? path.basename(clip.file_path) : null,
        // Absolute URLs — cross-origin consumers render these directly.
        playback_url: `${config.publicUrl}/c/${clip.id}`,
        // A private clip's pictures are signed for its own answer (server/thumbnails/private-pictures.js), never an event's.
        thumbnail_url: pictureUrl('clip', clip, require('./finalize')._absUrl(clip.thumbnail_url), { hls }),
        preview_url: pictureUrl('clip', clip, require('./finalize')._absUrl(require('../thumbnails/preview-service').normalizePreviewUrl(clip.preview_url)), { hls }),
        preview_webm_url: pictureUrl('clip', clip, require('./finalize')._absUrl(require('../thumbnails/preview-service').normalizePreviewUrl(clip.preview_webm_url)), { hls }),
        // No picture in the source (an audio-only recording's clip): the player shows the avatar card, not a black box.
        audio_only: !!clip.audio_only,
        // The video is black all the way (its picture job looked over the whole length): the card can say so. Only
        // while the picture is still that judged frame (thumbnail-service pictureDark).
        picture_dark: require('../thumbnails/thumbnail-service').pictureDark(clip),
        visibility: clip.visibility || 'public',
        audience: clip.audience || ({ public: 'public', unlisted: 'link', private: 'private' }[clip.visibility || (clip.is_public ? 'public' : 'private')] || 'private'),
        ...(clip.share_members ? { members: clip.share_members } : {}),
        is_public: (clip.visibility || (clip.is_public ? 'public' : 'private')) === 'public',
        storage_provider: clip.storage_provider || 'local',
        auto_generated: !!clip.auto_generated,
        // L1 content labels: `{ labels, suggested }`, the shape common.content-labels@1. A suggestion is not applied.
        content_labels: labels.labelsOf(clip),
        ai_overview: clip.ai_overview || null,
        ai_analyzed_at: clip.ai_analyzed_at || null,
        view_count: clip.view_count || 0,
        created_at: clip.created_at,
    };
    // The HLS master playlist of the clip's object, when it has one (objects/hls.js): the same field and access rules as
    // GET /o/:id/download?format=json — unsigned for an open object, a signed playlist (+ hls_expires_at) for a private
    // or sandbox one. Absent with MEDIA_HLS_ENABLED off, before the object is ready, and until its timeline (or, for a
    // virtual clip, its source's window) has a segment; object.cmaf is queued for a materialized clip that has none.
    // Never throws.
    if (hls === undefined) Object.assign(out, await require('../objects/hls').discovery(clip.object_id) || {});
    else if (hls) Object.assign(out, hls);
    if (readiness) out.readiness = await require('../objects/readiness').forRow(clip);
    // The one view store's numbers (server/views/unified.js); see vodPublic's note on why this is opt-in.
    if (counts) out.counts = await require('../views/unified').countsFor({ service: 'media', kind: 'clip', id: String(clip.id) },
        { realFor: typeof realFor === 'function' ? realFor : (counts === 'real' ? () => true : () => false) });
    return out;
}

/** Sanitize user-provided title: strip HTML tags, limit length */
function sanitizeClipTitle(title, fallback = 'Untitled Clip') {
    if (!title || typeof title !== 'string') return fallback;
    return title.replace(/<[^>]*>/g, '').replace(/&[a-z]+;/gi, '').trim().slice(0, 200) || fallback;
}

/** Private, including legacy rows that have no visibility and is_public = 0. */
function _isPrivate(row) {
    return (row.visibility || (row.is_public ? 'public' : 'private')) === 'private';
}

/** A recording's visibility as stored ('public' | 'unlisted' | 'private'; legacy rows by is_public). */
function _sourceVisibility(row) {
    return VALID_VIS_ORDER[row && row.visibility] != null ? row.visibility : (row && row.is_public ? 'public' : 'private');
}
const VALID_VIS_ORDER = { private: 0, unlisted: 1, public: 2 };
/** The lower of what was asked and what the source allows. */
function capVisibility(wanted, source) {
    const w = VALID_VIS_ORDER[wanted] != null ? wanted : 'public';
    const c = VALID_VIS_ORDER[source] != null ? source : 'private';
    return VALID_VIS_ORDER[w] <= VALID_VIS_ORDER[c] ? w : c;
}

async function _getClipScoped(req, res) {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) { res.status(404).json({ error: 'Clip not found' }); return null; }
    const clip = await db.getClipById(id, req.appId);
    if (!clip) { res.status(404).json({ error: 'Clip not found' }); return null; }
    return clip;
}

/**
 * The clip a write names (update, delete, re-cut). The app key alone is trusted; a call acting for one
 * of its users (X-OV-User-Id) writes only that user's own clips: someone else's private one answers
 * exactly as a missing one would, anything else 403.
 */
async function _getClipForWrite(req, res) {
    const clip = await _getClipScoped(req, res);
    if (!clip || req.authType !== 'user') return clip;
    if (clip.user_id != null && String(clip.user_id) === String(req.userId)) return clip;
    if (_isPrivate(clip)) res.status(404).json({ error: 'Clip not found' });
    else res.status(403).json({ error: 'Not your clip' });
    return null;
}

/**
 * Whose earlier clip a new one may reuse: a person's own (the signed-in person, whatever the body names), or, for the
 * app's key, the person it acts for, or the app's own clips (null) when it names none.
 */
const dedupeMaker = (req, userId) => (req.authType === 'user' ? (req.userId ?? null) : (userId ?? null));

const VALID_VIS = new Set(['public', 'unlisted', 'private']);
/** A boolean query/body field: 1, 0, or null when absent or unreadable. */
const flag = (v) => (['1', 'true'].includes(String(v)) ? 1 : ['0', 'false'].includes(String(v)) ? 0 : null);

// ── Create clip ──────────────────────────────────────────────
// JSON body: a window of a VOD. Over a source with a CMAF timeline (MEDIA_HLS_ENABLED) the clip is virtual: ready at
// once (201, clip.ready event), no ffmpeg, played as HLS over the source's segments (docs/media-fabric.md §4, F3.5).
// With `materialize: true`, or a source without a timeline, it is cut into its own file (202, background clip.cut event).
// Multipart `video`: direct upload of an already-cut blob (201, ready) —
// inherited browser-MediaRecorder clip path.
/**
 * How much of a recording in progress is in its file: the end of its last whole fragment (vod/fmp4-index.js, exact and
 * a few small reads) for the recorder's fragmented MP4, else ffprobe's duration.
 */
async function recordedSeconds(filePath) {
    if (/\.mp4$/i.test(filePath)) {
        try {
            const index = await require('./fmp4-index').refresh(filePath);
            const first = !index.broken && index.fragments[0];
            const last = first && index.fragments[index.fragments.length - 1];
            if (last) return last.start + last.duration - first.start;   // like ffprobe's duration: from the first frame
        } catch { /* probe it */ }
    }
    try { return (await tools.probeVodInfo(filePath)).duration || 0; } catch { return 0; }
}

router.post('/', tenantAuth({ verb: 'write', allowUser: true }), clipUpload.single('video'), async (req, res) => {
    try {
        const body = req.body || {};
        if (req.file) return await _createUploadedClip(req, res);
        let vodId = parseInt(body.vod_id, 10);
        if (!Number.isFinite(vodId)) return res.status(400).json({ error: 'vod_id is required' });
        let vod = await db.getVodById(vodId, req.appId);
        if (!vod) return res.status(404).json({ error: 'VOD not found' });
        // An acting user cannot cut someone else's private VOD, and is not told it exists.
        if (req.authType === 'user' && _isPrivate(vod) && !(vod.user_id != null && String(vod.user_id) === String(req.userId))) {
            return res.status(404).json({ error: 'VOD not found' });
        }

        let startTime = Number.parseFloat(body.start_s ?? body.start_time);
        let endTime = Number.parseFloat(body.end_s ?? body.end_time);
        if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
            return res.status(400).json({ error: 'start_s and end_s are required' });
        }
        if (startTime < 0 || endTime < 0) return res.status(400).json({ error: 'Time values cannot be negative' });

        let duration = endTime - startTime;
        const maxClipDuration = await db.getSetting('max_clip_duration') || 60;
        if (duration < 1) return res.status(400).json({ error: 'Clip must be at least 1 second' });
        if (duration > maxClipDuration) return res.status(400).json({ error: `Clips are limited to ${maxClipDuration} seconds` });

        // recording_time: the times are in the recording vod_id is part of (docs/recordings.md), the video people saw.
        if (flag(body.recording_time) === 1) {
            const made = await _createRecordingClip(req, res, vod, startTime, endTime, body);
            if (made && made.part) {
                // The joined timeline is not ready: the part the window sits in, in that part's own time.
                vod = await db.getVodById(made.part.vod_id, req.appId);
                vodId = vod.id;
                startTime -= made.part.start_ms / 1000;
                endTime -= made.part.start_ms / 1000;
            } else if (made !== false) return made;
            // false: not part of a recording, so the times are this VOD's own, as without the flag.
        }

        // Duplicate detection — reuse a just-made clip for the same window by the same maker.
        const userId = body.user_id != null ? body.user_id : (req.userId ?? null);
        const duplicate = await db.findDuplicateClip({
            appId: req.appId, userId: dedupeMaker(req, userId), vodId, streamId: vod.stream_id || null,
            startTime, endTime,
        });
        if (duplicate && !duplicate.utc_clip && duplicate.status !== 'failed') {
            return res.status(200).json({ id: duplicate.id, status: duplicate.status, deduplicated: true });
        }

        const clipJobs = require('./clip-jobs');
        const win = flag(body.materialize) !== 1 && await clipJobs.timelineWindow(vod, startTime, endTime);
        // Resolve a source ffmpeg can read: local file, or presigned B2/R2 URL (a virtual clip reads no file).
        const vodStorage = require('./vod-storage');
        const source = win ? null : await vodStorage.resolveMediaSource(vod);
        if (!win && !source) return res.status(404).json({ error: 'VOD media unavailable' });

        // Live recording: clamp to what's ACTUALLY on disk, not wall-clock — a
        // seek past end-of-file emits a header-only "broken clip". The window keeps its length: it moves back to end at
        // the recorded edge. Clip 505 (2026-10-26) asked for 30 s past a recording whose newest keyframe was 70 s old,
        // and squeezing the start up to the edge left a 1 s window whose cut failed three times.
        if (vod.is_recording && source && source.kind === 'file') {
            const recordedDur = await recordedSeconds(source.value);
            if (recordedDur > 0) {
                const safeEdge = Math.max(0, recordedDur - 0.5);
                if (endTime > safeEdge) {
                    endTime = safeEdge;
                    startTime = Math.max(0, Math.min(startTime, endTime - duration));
                }
                duration = endTime - startTime;
                if (duration < 1) {
                    return res.status(422).json({ error: 'Not enough recorded footage yet — try again in a moment.' });
                }
            }
        } else if (vod.duration_seconds && Number.isFinite(vod.duration_seconds)) {
            if (startTime > vod.duration_seconds + 5) return res.status(400).json({ error: 'Start time exceeds video duration' });
            if (endTime > vod.duration_seconds + 10) endTime = vod.duration_seconds;
            duration = endTime - startTime;
            if (duration < 1) return res.status(400).json({ error: 'Clip window is outside the video' });
        }

        // A new clip is never more visible than its recording (item 151, C17): a private recording's clip is private
        // and an unlisted one's at most unlisted, whatever was asked (the default, public, included). Its owner can still
        // open it later with PUT, on purpose.
        const visibility = capVisibility(VALID_VIS.has(body.visibility) ? body.visibility : 'public', _sourceVisibility(vod));
        // The app's own automation (an AI auto-clip) says so with auto_generated; a call acting for
        // one of its users is a person's clip whatever it claims. The flag and the description used
        // to be dropped here, so every auto-clip was stored as if a person had made it.
        const byApp = req.authType === 'app';
        const { result } = await _createCapped(req, {
            app_id: req.appId,
            vod_id: vodId,
            stream_id: vod.stream_id || (body.stream_id != null ? parseInt(body.stream_id, 10) || null : null),
            user_id: userId,
            channel_user_id: body.channel_user_id != null ? body.channel_user_id : (vod.user_id ?? null),
            title: sanitizeClipTitle(body.title, vod.title ? `Clip: ${vod.title}`.slice(0, 200) : 'Untitled Clip'),
            description: typeof body.description === 'string' ? body.description.replace(/<[^>]*>/g, '').trim().slice(0, 1000) : '',
            auto_generated: byApp && flag(body.auto_generated) === 1,
            file_path: '',
            start_time: startTime,
            end_time: endTime,
            duration_seconds: duration,
            is_public: visibility === 'public' ? 1 : 0,
            visibility,
            status: 'processing',
            audio_only: !!vod.audio_only,
        }, { vodId });   // the row, its object (uploading) and its share row in one transaction, capped under the VOD's lock
        const clipId = result.lastInsertRowid;
        const appId = req.appId;
        if (win) {
            await clipJobs.makeVirtual(clipId, win);
            return res.status(201).json(require('../views/real').privateAnswer(res, { ...await clipPublic(await db.getClipById(clipId, appId), { readiness: true, realFor: require('../views/real').tenantRealFor(req) }) }));
        }

        // The cut is a media job (clip.cut, WS-G task 3): media.job.* events, retries with backoff, and a
        // job id the caller's UI follows (GET /api/v2/:app/jobs/:id) and reattaches to after a reload.
        // clip.ready / clip.failed events come from the cut itself.
        let job;
        try {
            ({ job } = await clipJobs.enqueueCut(appId, clipId, {
                reason: 'cut', createdBy: req.authType === 'user' ? `app:${appId}:user:${req.userId}` : `app:${appId}`, ownerUserId: userId ?? null,
            }));
        } catch (err) { await _dropJobless(clipId); throw err; }

        res.status(202).json({ id: clipId, status: 'processing', job_id: job.id });
    } catch (err) {
        if (_queueRefused(res, err)) return;
        console.error('[Clips] Create error:', err.message);
        if (req.file) tools.cleanupTempFile(req.file.path);
        res.status(500).json({ error: 'Failed to create clip' });
    }
});

/**
 * A clip over a recording (docs/recordings.md): a virtual window in recording time over the recording's object, which
 * may cross a join between parts. vod_id is the recording's first part (the video's public face); the row carries the
 * recording's object, so its clip_of edge and playlists use the joined timeline. Before every part has a timeline, a
 * window that sits inside one part is that part's ordinary clip, in its own time ({ part }: the caller moves its window
 * there). A window across a join whose parts are not cut yet is pending (202 with a clip.cut job to follow): only the
 * parts it touches are recovered, from their verified copies, and the job makes it virtual once they play. A part with
 * no verified copy is still 409. Answers false when vod is in no recording (the caller goes on with its own times).
 * The clip is never more visible than the recording.
 */
async function _createRecordingClip(req, res, vod, startTime, endTime, body) {
    const recordings = require('./recordings');
    const found = await recordings.forVod(req.appId, vod.id);
    if (!found) return false;
    const rec = found.recording;
    const total = rec.duration_ms / 1000;
    if (startTime > total + 5) return res.status(400).json({ error: 'Start time exceeds video duration' });
    if (endTime > total) endTime = total;
    if (endTime - startTime < 1) return res.status(400).json({ error: 'Clip window is outside the video' });
    const userId = body.user_id != null ? body.user_id : (req.userId ?? null);
    const byApp = req.authType === 'app';
    const first = await db.getVodById(rec.vod_id, req.appId) || vod;
    const recObj = await require('../objects/model').getObject(rec.id);
    // Never more visible than the recording it plays, as on the VOD path above: its first part, its own object and
    // every other part (recordings.visibilityOf; a missing one counts as private).
    const visibility = capVisibility(capVisibility(VALID_VIS.has(body.visibility) ? body.visibility : 'public', _sourceVisibility(first)), await recordings.visibilityOf(rec.id));
    const [startMs, endMs] = [Math.round(startTime * 1000), Math.round(endTime * 1000)];
    const rows = config.hls.enabled ? await recordings.windowRows(recObj, startMs, endMs, { derive: false }) : [];
    let recover = null;
    if (!rows.some((r) => Number(r.seq) > 0)) {
        // The window's parts are not cut yet: one part alone is that part's clip, in its own time.
        const part = rec.parts.find((p) => startTime * 1000 >= p.start_ms && endTime * 1000 <= p.start_ms + p.duration_ms);
        if (part) return { part };
        recover = config.hls.enabled ? await _recoverableParts(recObj, startMs, endMs) : null;
        if (!recover) return res.status(409).json({ error: 'This recording is still being prepared; a clip across its parts works in a few minutes.', code: 'media.recording.not_ready' });
    }
    const duplicate = await db.findDuplicateClip({ appId: req.appId, userId: dedupeMaker(req, userId), vodId: first.id, streamId: first.stream_id || null, startTime, endTime });
    if (duplicate && duplicate.status !== 'failed') {
        const job = duplicate.status === 'processing' ? await require('./clip-jobs').activeCut(req.appId, duplicate.id) : null;
        return res.status(200).json({ id: duplicate.id, status: duplicate.status, deduplicated: true, ...(job && { job_id: job.id }) });
    }
    const last = rows[rows.length - 1];
    const { result } = await _createCapped(req, {
        app_id: req.appId, vod_id: first.id, recording_object_id: rec.id,
        stream_id: first.stream_id || (body.stream_id != null ? parseInt(body.stream_id, 10) || null : null),
        user_id: userId, channel_user_id: body.channel_user_id != null ? body.channel_user_id : (first.user_id ?? null),
        title: sanitizeClipTitle(body.title, first.title ? `Clip: ${recordings.baseTitle(first.title)}`.slice(0, 200) : 'Untitled Clip'),
        description: typeof body.description === 'string' ? body.description.replace(/<[^>]*>/g, '').trim().slice(0, 1000) : '',
        auto_generated: byApp && flag(body.auto_generated) === 1,
        file_path: '', start_time: startTime, end_time: endTime, duration_seconds: endTime - startTime,
        is_public: visibility === 'public' ? 1 : 0, visibility, status: 'processing', audio_only: !!first.audio_only,
    }, { vodId: first.id, recordingId: rec.id });
    const clipId = result.lastInsertRowid;
    if (recover) {
        let job;
        try { job = await _queueRecovery(req, clipId, recover, userId ?? null); } catch (err) { await _dropJobless(clipId); throw err; }
        return res.status(202).json({ id: clipId, status: 'processing', pending: true, code: 'media.recording.pending', job_id: job.id,
            recovering: recover.map((p) => p.vod_id) });
    }
    await require('./clip-jobs').makeVirtual(clipId, { objectId: rec.id, endTime: startTime + Number(last.end_ms) / 1000 });
    return res.status(201).json(require('../views/real').privateAnswer(res, { ...await clipPublic(await db.getClipById(clipId, req.appId), { readiness: true, realFor: require('../views/real').tenantRealFor(req) }) }));
}

/**
 * Pending: only the touched parts are cut (each from its verified copy, afresh when an earlier cut failed), and the
 * clip.cut job (reason 'recording') makes the clip virtual once they play. The caller follows the job (GET /api/v2/:app/jobs/:id). → the job.
 */
async function _queueRecovery(req, clipId, recover, ownerUserId) {
    const queueCmaf = require('../objects/timeline-queue').queueCmaf;
    const { job } = await require('./clip-jobs').enqueueCut(req.appId, clipId, {
        reason: 'recording', maxAttempts: 10, ownerUserId,
        createdBy: req.authType === 'user' ? `app:${req.appId}:user:${req.userId}` : `app:${req.appId}`,
    });
    // Each part's cut is keyed on the clip's job (as settleRecordingClip queues it): a cut that failed before is cut afresh,
    // not replayed.
    for (const p of recover) await queueCmaf(req.appId, p.object_id, { retryTag: job.id }).catch((err) => console.warn(`[Clips] queueing part ${p.vod_id}'s cut failed: ${err.message} — the clip's job queues it again`));
    return job;
}

/**
 * A new clip whose cut job the queue refused is not made: nothing would follow it, so it would stay processing with no
 * job (a repeat answered with it) until a restart failed it and the sweep cut it after all. Its object goes with the row,
 * as DELETE's does.
 */
async function _dropJobless(clipId) {
    await db.run("DELETE FROM clips WHERE id = ? AND status = 'processing'", [clipId]);
}

/** A queue refusal (too many cuts queued) answered as the queue says: 429 with Retry-After. → true when answered. */
function _queueRefused(res, err) {
    if (!err || err.code !== 'media.job.too_many') return false;
    if (err.retryAfterS) res.set('Retry-After', String(err.retryAfterS));
    res.status(429).json({ error: err.message, code: err.code });
    return true;
}

/**
 * The re-cut of a clip over a recording without a file of its own (failed, or virtual): its window is recording time,
 * so it is never cut from, nor made virtual over, its first part alone. It turns virtual over the recording when the
 * parts its window touches play (200, the clip), is pending again while they are recovered (202, as at its creation),
 * and is 409 media.recording.not_ready when a touched part has no verified copy to recover from. A refused job is 429
 * and leaves the clip as it was.
 */
async function _recutRecordingClip(req, res, clip) {
    const clipJobs = require('./clip-jobs');
    const recordings = require('./recordings');
    const recObj = await objects.getObject(clip.recording_object_id);
    const startTime = Number(clip.start_time) || 0;
    const [startMs, endMs] = [Math.round(startTime * 1000), Math.round((Number(clip.end_time) || 0) * 1000)];
    const ok = config.hls.enabled && recObj && recObj.app_id === req.appId;
    const rows = ok ? await recordings.windowRows(recObj, startMs, endMs, { derive: false }) : [];
    if (rows.some((r) => Number(r.seq) > 0)) {
        await clipJobs.makeVirtual(clip.id, { objectId: recObj.id, endTime: startTime + Number(rows[rows.length - 1].end_ms) / 1000 });
        return res.json(require('../views/real').privateAnswer(res, { ...await clipPublic(await db.getClipById(clip.id, req.appId), { readiness: true, realFor: require('../views/real').tenantRealFor(req) }) }));
    }
    const recover = ok ? await _recoverableParts(recObj, startMs, endMs) : null;
    if (!recover) return res.status(409).json({ error: 'This recording is still being prepared; a clip across its parts works in a few minutes.', code: 'media.recording.not_ready' });
    // A failed clip is pending again (row and object together, as a re-cut's start is); a virtual one keeps playing.
    const virtual = clipJobs.isVirtual(clip);
    if (virtual) await db.run('UPDATE clips SET cut_attempts = 0 WHERE id = ?', [clip.id]);
    else await objects.withObject('clip', clip.id, async () => await db.run("UPDATE clips SET status = 'processing', cut_attempts = 0, cut_error = NULL, cut_next_at = NULL WHERE id = ?", [clip.id]));
    let job;
    try { job = await _queueRecovery(req, clip.id, recover, clip.user_id ?? null); } catch (err) {
        // Never pending with no job to follow: a failed clip is failed again, as it was, for the sweep or another re-cut.
        if (!virtual) {
            await objects.withObject('clip', clip.id, async () => await db.run(`UPDATE clips SET status = 'failed', cut_error = ?, cut_attempts = ?, cut_next_at = ?
                WHERE id = ? AND status = 'processing'`, [clip.cut_error ?? null, Number(clip.cut_attempts) || 0, clip.cut_next_at ?? null, clip.id]));
        }
        throw err;
    }
    return res.status(202).json({ id: clip.id, status: virtual ? 'ready' : 'processing', pending: true, code: 'media.recording.pending', job_id: job.id,
        recovering: recover.map((p) => p.vod_id) });
}

/**
 * The window [startTime, endTime) seconds of recording time over the recording's parts it touches → { objectId, endTime }
 * (endTime clamped to the last segment), or null: MEDIA_HLS_ENABLED off, the recording gone or another tenant's, or a
 * touched part not playing.
 */
async function _recordingWindow(req, recordingObjectId, startTime, endTime) {
    const recObj = config.hls.enabled ? await objects.getObject(recordingObjectId) : null;
    if (!recObj || recObj.app_id !== req.appId) return null;
    const rows = await require('./recordings').windowRows(recObj, Math.round(startTime * 1000), Math.round(endTime * 1000), { derive: false });
    if (!rows.some((r) => Number(r.seq) > 0)) return null;
    return { objectId: recObj.id, endTime: startTime + Number(rows[rows.length - 1].end_ms) / 1000 };
}

/**
 * The parts a recording window still needs cut, when every one can be: a ready part object with a verified copy that is
 * present (local, B2 or R2). → [{ vod_id, object_id }], or null (nothing to recover, or a part with no verified copy).
 */
async function _recoverableParts(recObj, startMs, endMs) {
    const plan = await require('./recordings').windowPlan(recObj, startMs, endMs);
    if (!plan || !plan.missing.length) return null;
    const ok = await db.all(`SELECT o.id FROM media_objects o WHERE o.id = ANY(?) AND o.lifecycle_status = 'ready' AND EXISTS (
        SELECT 1 FROM media_locations l WHERE l.object_id = o.id AND l.state = 'present' AND l.verified_at IS NOT NULL)`, [plan.missing.map((p) => p.object_id)]);
    return ok.length === plan.missing.length ? plan.missing : null;
}

/**
 * Direct clip upload: the blob is already cut client-side — remux it for
 * seeking (rebases cluster timestamps hours from zero on long streams),
 * probe the real duration, store as ready. There is no asynchronous outcome.
 */
async function _createUploadedClip(req, res) {
    const body = req.body || {};
    const clipPath = req.file.path;
    try {
        await tools.remuxForSeeking(clipPath);

        let duration = 0, audioOnly = false;
        try {
            const info = await tools.probeVodInfo(clipPath);
            duration = info.duration || 0;
            audioOnly = Array.isArray(info.streams) && info.streams.length > 0 && !info.streams.some((st) => st.codec_type === 'video');
        } catch { /* */ }
        if (!duration || tools.getFileSizeSafe(clipPath) === 0) {
            tools.cleanupTempFile(clipPath);
            return res.status(422).json({ error: 'Clip upload was corrupt or empty. Please try again.' });
        }
        const maxClipDuration = await db.getSetting('max_clip_duration') || 60;
        if (duration > maxClipDuration + 5) {
            tools.cleanupTempFile(clipPath);
            return res.status(400).json({ error: `Clips are limited to ${maxClipDuration} seconds` });
        }

        const startTime = Number.parseFloat(body.start_s ?? body.start_time);
        const endTime = Number.parseFloat(body.end_s ?? body.end_time);
        // A clip that names its VOD is never more visible than it, as on the cut paths above (the default, public,
        // included). Looked up after the slow remux and probe, right before the write, so a VOD made private meanwhile
        // counts. A VOD that isn't there, or someone else's private one for an acting user, answers as missing.
        let visibility = VALID_VIS.has(body.visibility) ? body.visibility : 'public';
        let vodId = null;
        if (body.vod_id != null && String(body.vod_id).trim() !== '') {
            vodId = /^\d+$/.test(String(body.vod_id).trim()) ? Number(String(body.vod_id).trim()) : 0;
            const vod = vodId > 0 ? await db.getVodById(vodId, req.appId) : null;
            if (!vod || (req.authType === 'user' && _isPrivate(vod) && !(vod.user_id != null && String(vod.user_id) === String(req.userId)))) {
                tools.cleanupTempFile(clipPath);
                return res.status(404).json({ error: 'VOD not found' });
            }
            visibility = capVisibility(visibility, _sourceVisibility(vod));
        }
        const { result } = await _createCapped(req, {
            app_id: req.appId,
            vod_id: vodId,
            stream_id: body.stream_id != null ? parseInt(body.stream_id, 10) || null : null,
            user_id: body.user_id != null ? body.user_id : (req.userId ?? null),
            channel_user_id: body.channel_user_id != null ? body.channel_user_id : null,
            title: sanitizeClipTitle(body.title, 'Untitled Clip'),
            file_path: clipPath,
            start_time: Number.isFinite(startTime) ? startTime : 0,
            end_time: Number.isFinite(endTime) ? endTime : duration,
            duration_seconds: duration,
            is_public: visibility === 'public' ? 1 : 0,
            visibility,
            status: 'ready',
            audio_only: audioOnly,
        }, { vodId });   // the row, its object (ready, local copy present) and its share row, capped under the VOD's lock
        const clipId = result.lastInsertRowid;

        require('../thumbnails/thumbnail-service').generateClipThumbnail(clipId, clipPath)
            .then(() => require('../jobs/preview').queuePreview(req.appId, 'clip', clipId))
            .catch(err => console.warn(`[Clips] Thumbnail failed for clip ${clipId}:`, err.message));

        console.log(`[Clips] Direct upload: clip ${clipId} (${req.appId}, ${duration.toFixed ? duration.toFixed(1) : duration}s)`);
        res.status(201).json(require('../views/real').privateAnswer(res, { ...await clipPublic(await db.getClipById(clipId, req.appId), { readiness: true, realFor: require('../views/real').tenantRealFor(req) }) }));
    } catch (err) {
        console.error('[Clips] Upload error:', err.message);
        tools.cleanupTempFile(clipPath);
        res.status(500).json({ error: 'Failed to save uploaded clip' });
    }
}

// ── List ─────────────────────────────────────────────────────
// Filters follow the inherited query shapes: vod_id, stream_id, user_id
// (creator), channel_user_id / source_streamer_id (owner of the clipped
// channel), hide_self, include_private, order, limit/offset. Also:
//   auto_generated=1|0   clips the app's automation cut (1) or a person made (0)
//   status=ready         playable clips only (no processing / failed rows)
//   since=<datetime>     created at or after (ISO 8601 or 'YYYY-MM-DD HH:MM:SS', UTC)
router.get('/', tenantAuth({ verb: 'list', allowUser: true }), async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit || '50', 10), 1), 500);
        const offset = Math.max(parseInt(req.query.offset || '0', 10), 0);
        const channelUserId = req.query.channel_user_id ?? req.query.source_streamer_id;
        const filters = {
            limit, offset,
            vod_id: req.query.vod_id != null ? parseInt(req.query.vod_id, 10) : null,
            stream_id: req.query.stream_id != null ? parseInt(req.query.stream_id, 10) : null,
            user_id: req.query.user_id != null ? req.query.user_id : null,
            channel_user_id: channelUserId != null ? channelUserId : null,
            hide_self: ['1', 'true'].includes(String(req.query.hide_self || '')),
            // Only the owning app may list private/unlisted rows (see vods list).
            include_private: req.authType === 'app' && ['1', 'true'].includes(String(req.query.include_private || '')),
            order: req.query.order || req.query.sort,   // `sort` = inherited alias
            auto_generated: flag(req.query.auto_generated),
            // A public list (not the owning app's private one) shows only clips that play: a failed or unfinished cut
            // was a broken card on Live's home (clips 493-498, 2026-10-27). status=any asks for every one.
            ready_only: String(req.query.status || '') === 'ready'
                || (String(req.query.status || '') !== 'any' && !(req.authType === 'app' && ['1', 'true'].includes(String(req.query.include_private || '')))),
            since: req.query.since || null,
            before: req.query.before || null,
            // Whether any person ever opened a clip is the owning app's to ask (Live hides its stale auto-clips).
            unvisited: req.authType === 'app' && ['1', 'true'].includes(String(req.query.unvisited || '')),
        };
        const clips = await db.listClips(req.appId, filters);
        const total = await db.countClips(req.appId, filters);
        const hls = await require('../objects/hls').discoveryMany(clips);
        const outClips = await Promise.all(clips.map(async c => await clipPublic(c, { readiness: true, hls: hls.get(String(c.object_id)) || null, realFor: require('../views/real').tenantRealFor(req) })));
        // One batched read of the view store for the page the app renders (never one query a card).
        // The real numbers are the creator's, an admin's and a first-party service's (server/views/real.js): the
        // reader asks per item, so ?real=1 never publishes another creator's numbers to this caller.
        const viewCounts = await require('../views/unified').countsMany(outClips.map((c) => ({ service: 'media', kind: 'clip', id: String(c.id) })), { realFor: require('../views/real').tenantRealFor(req) });
        for (const c of outClips) c.counts = viewCounts[`media:clip:${c.id}`];
        res.json(require('../views/real').privateAnswer(res, { clips: outClips, total, limit, offset, hasMore: offset + clips.length < total }));
    } catch (err) {
        console.error('[Clips] List error:', err.message);
        res.status(500).json({ error: 'Failed to list clips' });
    }
});

// ── Get clip ─────────────────────────────────────────────────
// A short-lived URL of a clip's bytes for a reader with no key (OpenVibe.AI transcribing it); the owning app only.
router.get('/:id/signed-url', tenantAuth({ verb: 'read' }), async (req, res) => {
    if (req.authType !== 'app') return res.status(403).json({ error: 'only the owning app signs a playback URL' });
    const clip = await _getClipScoped(req, res);
    if (!clip) return;
    res.set('Cache-Control', cache.htmlHeaders({ private: true }));
    res.json(require('../objects/signing').signedMediaUrl('clip', clip.id, req.query.ttl));
});

router.get('/:id', tenantAuth({ verb: 'read', allowUser: true }), async (req, res) => {
    try {
        const clip = await _getClipScoped(req, res);
        if (!clip) return;
        const sharing = sharingOf(req);
        if (sharing) {
            clip.audience = await sharing.audienceOf('clip', clip.id);
            if (clip.audience === 'people') {
                clip.share_members = (await require('../db/database').all(
                    `SELECT subject->>'id' AS id FROM share_members WHERE service = 'media' AND kind = 'clip' AND resource_id = ? AND (expires_at IS NULL OR expires_at > NOW())`,
                    [String(clip.id)])).map((r) => r.id).filter(Boolean);
            }
        }
        // Acting for one of the app's users: another user's private clip looks missing (see GET /vods/:id).
        if (req.authType === 'user' && _isPrivate(clip) && !(clip.user_id != null && String(clip.user_id) === String(req.userId))) {
            return res.status(404).json({ error: 'Clip not found' });
        }
        // Bare object, mirroring GET /vods/:id per CONTRACTS.md.
        // Detail responses carry the transcript too (lists stay light).
        res.json(require('../views/real').privateAnswer(res, { ...await clipPublic(clip, { readiness: true, counts: true, realFor: require('../views/real').tenantRealFor(req) }), ai_transcript: clip.ai_transcript || null }));
    } catch (err) {
        res.status(500).json({ error: 'Failed to get clip' });
    }
});

// ── Update (title / visibility) ──────────────────────────────
/**
 * Re-cut a clip whose cut failed. The row already carries everything needed
 * (vod_id, start_time, end_time), so a failure is recoverable rather than
 * permanent — previously a failed clip stayed broken forever with no retry path,
 * and the viewer was shown "the server is cutting your clip" indefinitely.
 * A clip without a file, over a source with a timeline, becomes virtual instead (200, ready); `materialize: true` (body or query)
 * always cuts its own file (clip.cut), and a virtual clip keeps playing while it is cut.
 */
router.post('/:id/recut', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const clip = await _getClipForWrite(req, res);
        if (!clip) return;
        if (clip.utc_clip) return res.status(409).json({ error: 'UTC clips cannot be trimmed or re-cut' });
        const clipId = clip.id;
        if (clip.status === 'processing') return res.status(409).json({ error: 'Clip is already being cut' });
        if (!clip.vod_id) return res.status(422).json({ error: 'Clip has no source VOD to re-cut from' });
        const clipJobs = require('./clip-jobs');
        const materialize = flag((req.body || {}).materialize ?? req.query.materialize) === 1;
        // A clip over a recording is in recording time: a failed one, or a virtual one not asked to materialize, is
        // re-made over the recording's parts, never over its first part alone.
        if (clip.recording_object_id && !clip.file_path && !(materialize && clipJobs.isVirtual(clip))) return await _recutRecordingClip(req, res, clip);
        // A clip that has a file of its own keeps it: only a file-less one (failed, or already virtual) turns virtual.
        if (!materialize && !clip.file_path) {
            const vod = await db.getVodById(clip.vod_id, req.appId);
            const win = await clipJobs.timelineWindow(vod, Number(clip.start_time) || 0, Number(clip.end_time) || 0);
            if (win) {
                await clipJobs.makeVirtual(clipId, win);
                return res.json(require('../views/real').privateAnswer(res, { ...await clipPublic(await db.getClipById(clipId, req.appId), { readiness: true, realFor: require('../views/real').tenantRealFor(req) }) }));
            }
        }
        // A manual retry resets the attempt counter so it gets the full ladder again (not projected: no object change).
        await db.run("UPDATE clips SET cut_attempts = 0 WHERE id = ?", [clipId]);
        let job;
        try { ({ job } = await clipJobs.enqueueCut(req.appId, clipId, { reason: materialize ? 'materialize' : 're-cut', createdBy: `app:${req.appId}` })); } catch (err) {
            await db.run('UPDATE clips SET cut_attempts = ? WHERE id = ?', [Number(clip.cut_attempts) || 0, clipId]);   // refused: as it was
            throw err;
        }
        res.status(202).json({ id: clipId, status: clipJobs.isVirtual(clip) ? 'ready' : 'processing', job_id: job.id });
    } catch (err) {
        if (_queueRefused(res, err)) return;
        console.error('[Clips] Re-cut error:', err.message);
        res.status(500).json({ error: 'Failed to re-cut clip' });
    }
});

// ── Trim ─────────────────────────────────────────────────────
/**
 * Narrow a ready clip in place: { start_s, end_s } are seconds into the clip (at least 1 s apart, inside it). The clip
 * keeps its id, title and links; its window of the source VOD shrinks to that part and it is cut again from the source
 * (202 { id, status: 'processing', job_id }, clip.cut; the superseded file is removed once the new one is in), or, a
 * virtual clip, it plays the narrower window of the source's timeline at once (200, the clip). Asking for the whole
 * clip changes nothing (200, the clip, unchanged: true). A clip with no source VOD (a browser upload, already cut),
 * whose file has moved to cloud storage, or whose source recording cannot be read is not trimmed (422). A clip under a
 * retention hold (its own or its source VOD's, as DELETE decides) is not trimmed (409 media.object.held), nor one that
 * is being cut (409: a cut job that already read the old window would finish it with the old end). A file clip is
 * `processing` from the answer until its cut is in (clip.ready); a cut that fails for good gives the clip its previous
 * window and file back (clip.ready again). An app-key call acting for a user trims only that user's own clips, as for
 * every write.
 */
router.post('/:id/trim', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const clip = await _getClipForWrite(req, res);
        if (!clip) return;
        if (clip.utc_clip) return res.status(409).json({ error: 'UTC clips cannot be trimmed or re-cut' });
        if (clip.status !== 'ready') return res.status(409).json({ error: clip.status === 'processing' ? 'Clip is still being cut' : 'Clip has no footage to trim' });
        const len = Number(clip.duration_seconds) || 0;
        const from = Number.parseFloat((req.body || {}).start_s);
        let to = Number.parseFloat((req.body || {}).end_s);
        if (!Number.isFinite(from) || !Number.isFinite(to)) return res.status(400).json({ error: 'start_s and end_s are required' });
        if (from < 0 || to > len + 0.5) return res.status(400).json({ error: `start_s and end_s must lie inside the clip (0 to ${len.toFixed(1)} s)` });
        to = Math.min(to, len);
        if (to - from < 1) return res.status(400).json({ error: 'Clip must be at least 1 second' });
        // The whole clip: nothing changes. The distinct-visitor count is the creator's number, so it goes only to a
        // caller that may read this item's real numbers, and an answer that carries a creator's number is never cached.
        if (from < 0.05 && to > len - 0.05) return res.json(require('../views/real').privateAnswer(res,
            { ...await clipPublic(clip, { readiness: true, realFor: require('../views/real').tenantRealFor(req) }), unchanged: true }));
        if (await objects.isHeldRow(clip)) return res.status(409).json({ error: 'Clip is under a retention hold', code: 'media.object.held' });
        const clipJobs = require('./clip-jobs');
        if (await clipJobs.activeCut(req.appId, clip.id)) return res.status(409).json({ error: 'Clip is still being cut' });
        const vod = clip.vod_id ? await db.getVodById(clip.vod_id, req.appId) : null;
        if (!vod) return res.status(422).json({ error: 'Clip has no source VOD to trim from' });
        const virtual = clipJobs.isVirtual(clip);
        const vodStorage = require('./vod-storage');
        if (!virtual && vodStorage.isRemote(clip)) return res.status(422).json({ error: 'Clip has moved to cloud storage and can no longer be trimmed' });

        const start = (Number(clip.start_time) || 0) + from, end = (Number(clip.start_time) || 0) + to;
        // A plain virtual clip plays the narrower window at once; a materialized one has rows of its own, which the cut rebuilds.
        const obj = virtual ? await objects.getObject(clip.object_id) : null;
        const materialized = !!(obj && /"materialized":\s*true/.test(String(obj.metadata || '')));
        // A clip over a recording is in recording time: it plays the narrower window of the recording's parts, never of its
        // first part alone, and it is not cut again from its first part's file at recording times.
        if (clip.recording_object_id) {
            if (!virtual || materialized) return res.status(422).json({ error: 'A clip over a recording can be trimmed only while it plays from the recording' });
            const rwin = await _recordingWindow(req, clip.recording_object_id, start, end);
            if (!rwin) return res.status(409).json({ error: 'This recording is still being prepared; a clip across its parts works in a few minutes.', code: 'media.recording.not_ready' });
            await objects.withObject('clip', clip.id, async () => await db.run('UPDATE clips SET start_time = ?, end_time = ?, duration_seconds = ?, cut_attempts = 0 WHERE id = ?',
                [start, end, end - start, clip.id]));
            await clipJobs.makeVirtual(clip.id, rwin);
            return res.json(require('../views/real').privateAnswer(res,
                { ...await clipPublic(await db.getClipById(clip.id, req.appId), { readiness: true, realFor: require('../views/real').tenantRealFor(req) }) }));
        }
        const win = virtual && !materialized && await clipJobs.timelineWindow(vod, start, end);
        // Anything else is cut again: refuse now, before the window changes, when there is nothing to cut it from (no
        // readable source file, and no source timeline for a materialized cut either).
        if (!win && !await vodStorage.resolveMediaSource(vod)
            && !(config.hls.enabled && config.hls.materialized && await clipJobs.timelineWindow(vod, start, end))) {
            return res.status(422).json({ error: 'The source recording is unavailable, so the clip cannot be cut again' });
        }

        // A file clip is processing until the new cut is in (a second trim waits, and so does whoever waits for clip.ready);
        // a virtual one keeps playing. The status condition makes a concurrent trim of the same clip find nothing to update.
        const file = !virtual;
        const prev = { start_time: clip.start_time, end_time: clip.end_time, duration_seconds: clip.duration_seconds };
        const setWindow = async (w, { forward }) => await objects.withObject('clip', clip.id, async () => await db.run(
            `UPDATE clips SET start_time = ?, end_time = ?, duration_seconds = ?, cut_attempts = 0${file ? `, status = '${forward ? 'processing' : 'ready'}'` : ''}
             WHERE id = ?${file && forward ? " AND status = 'ready'" : ''}`, [...w, clip.id]));
        const set = await setWindow([start, end, end - start], { forward: true });
        if (file && !(set && set.changes)) return res.status(409).json({ error: 'Clip is still being cut' });
        if (win) {
            await clipJobs.makeVirtual(clip.id, win);
            return res.json(require('../views/real').privateAnswer(res,
                { ...await clipPublic(await db.getClipById(clip.id, req.appId), { readiness: true, realFor: require('../views/real').tenantRealFor(req) }) }));
        }
        let job;
        try { ({ job } = await clipJobs.enqueueCut(req.appId, clip.id, { reason: 'trim', createdBy: `app:${req.appId}`, prev })); }
        catch (err) { await setWindow([prev.start_time, prev.end_time, prev.duration_seconds], { forward: false }); throw err; }
        console.log(`[Clips] Clip ${clip.id} trimmed to ${start.toFixed(1)}-${end.toFixed(1)}s of vod ${clip.vod_id}`);
        res.status(202).json({ id: clip.id, status: 'processing', job_id: job.id });
    } catch (err) {
        // A queue refusal (too many cuts queued: 429 with Retry-After) is answered as the queue says; the window is back.
        if (_queueRefused(res, err)) return;
        console.error('[Clips] Trim error:', err.message);
        res.status(500).json({ error: 'Failed to trim clip' });
    }
});

router.put('/:id', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const clip = await _getClipForWrite(req, res);
        if (!clip) return;
        if (clip.utc_clip && req.body?.visibility != null && req.body.visibility !== 'private') {
            return res.status(409).json({ error: 'UTC clips remain private' });
        }
        const { title, description, visibility, auto_generated: autoGen } = req.body || {};
        // One of three words, refused before any field is written (an audience word or a typo is not a visibility).
        if (visibility !== undefined && !VALID_VIS.has(visibility)) return res.status(400).json({ error: 'visibility must be public, unlisted or private', code: 'media.clip.invalid_visibility' });
        // L1: the creator sets the labels (a confirmed suggestion leaves `suggested`); labels never hide the clip.
        const nextLabels = req.body && req.body.labels !== undefined ? labels.parseLabels(req.body.labels) : undefined;
        if (nextLabels === null) return res.status(400).json({ error: 'labels must be a list of known labels' });
        if (title !== undefined) {
            const t = sanitizeClipTitle(title, '');
            if (!t) return res.status(400).json({ error: 'Title must be 1-200 characters' });
            await objects.withObject('clip', clip.id, async () => await db.run('UPDATE clips SET title = ? WHERE id = ?', [t, clip.id]));
        }
        // The same cleaning as a create: no markup, at most 1000 characters; null or '' clears it.
        if (description !== undefined) {
            if (description !== null && typeof description !== 'string') return res.status(400).json({ error: 'description must be a string' });
            const d = (description || '').replace(/<[^>]*>/g, '').trim().slice(0, 1000);
            await objects.withObject('clip', clip.id, async () => await db.run('UPDATE clips SET description = ? WHERE id = ?', [d, clip.id]));
        }
        // Only the app itself (its automation's own records) may say a clip was machine-made.
        if (autoGen !== undefined && flag(autoGen) !== null) {
            if (req.authType !== 'app') return res.status(403).json({ error: 'auto_generated is set by the app only' });
            await objects.withObject('clip', clip.id, async () => await db.run('UPDATE clips SET auto_generated = ? WHERE id = ?', [flag(autoGen), clip.id]));
        }
        if (nextLabels !== undefined) {
            await objects.withObject('clip', clip.id, async () => await db.run('UPDATE clips SET content_labels = ? WHERE id = ?', [JSON.stringify(labels.confirmed(clip.content_labels, nextLabels)), clip.id]));
        }
        if (visibility !== undefined) {
            await db.setClipVisibility(clip.id, visibility);
            const sharing = sharingOf(req);
            if (sharing) await sharing.syncAudience('clip', clip.id, visibility).catch((err) => console.warn('[Clips] share row not synced:', err.message));
            // Made private: its thumbnail and previews get new names and the old addresses leave Cloudflare's cache.
            if ((clip.visibility || (clip.is_public ? 'public' : 'private')) !== 'private') await require('../thumbnails/private-pictures').rename('clip', clip.id).catch((err) => console.warn('[Clips] pictures not renamed:', err.message));
            // Made public (or already public): its watch page and the sitemap are indexable now.
            await require('../indexnow-notify').pingWatch('clip', await db.getClipById(clip.id));
        }
        // Search has its new words, or its tombstone, now (search-documents.js), not at the next 10-minute sync.
        // A clip the app marks machine-made is never indexed (pages.isAiClip): it leaves at once too.
        if (visibility !== undefined || title !== undefined || description !== undefined || autoGen !== undefined) await require('../public/search-documents').syncNow('clip', clip.id);
        res.json(require('../views/real').privateAnswer(res, { clip: await clipPublic(await db.getClipById(clip.id, req.appId), { readiness: true, counts: true, realFor: require('../views/real').tenantRealFor(req) }) }));
    } catch (err) {
        res.status(500).json({ error: 'Failed to update clip' });
    }
});

/**
 * A clip's bytes: its local file, any offloaded B2/R2 object, and its own media_timeline rows. DELETE /clips/:id and a
 * VOD delete that chose this clip (related-delete.js) both remove a clip this way.
 */
async function removeClipBytes(clip) {
    // Delete the local file + any offloaded B2/R2 object (clips carry
    // storage_provider/storage_key like VODs).
    if (clip.file_path && fs.existsSync(clip.file_path)) {
        try { fs.unlinkSync(clip.file_path); } catch { /* ignore */ }
    }
    if (clip.storage_provider && clip.storage_provider !== 'local' && clip.storage_key) {
        require('./vod-storage').deleteVodObjects(clip).catch(err =>
            console.warn(`[Clips] Remote object cleanup failed for clip ${clip.id}:`, err.message));
    }
    // The clip's own bytes are its media_timeline rows (F3.5/F3.6): remove them and the bytes only it names. A
    // location another object's rows still name — a materialized clip's interior, the source's segments — is kept
    // (timeline.removeObject, F3.4), so deleting a clip never deletes its source's bytes. Every clip object is
    // asked, not only a `timeline` one: a materialized clip that got a file of its own keeps its provider 'local'
    // while its rows are still there (removeObject returns early when it has none, so a normal file clip is a no-op).
    if (clip.object_id) {
        const tl = await require('../objects/timeline').removeObject(clip.object_id)
            .catch(err => { console.warn(`[Clips] Timeline cleanup failed for clip ${clip.id}:`, err.message); return null; });
        // A durable delete that failed keeps its rows (removeObject) so it is not lost; the clips row (and its
        // object) go after this, and the hourly object sweep retries the rows for a projected object whose row is gone.
        if (tl && tl.pending) console.warn(`[Clips] Clip ${clip.id}: ${tl.pending} timeline segment row(s) kept — their durable copy could not be deleted; the object sweep retries`);
    }
}

// ── Delete ───────────────────────────────────────────────────
router.delete('/:id', tenantAuth({ verb: 'delete' }), async (req, res) => {
    try {
        const clip = await _getClipForWrite(req, res);
        if (!clip) return;
        if (await objects.isHeldRow(clip)) return res.status(409).json({ error: 'Clip is under a retention hold', code: 'media.object.held' });

        await removeClipBytes(clip);
        await db.run('DELETE FROM clips WHERE id = ?', [clip.id]);   // its object is marked deleted by the row-delete trigger, same statement
        await require('../public/search-documents').syncNow('clip', clip.id);   // out of Search now
        res.json({ message: 'Clip deleted' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete clip' });
    }
});

module.exports = router;
module.exports.clipPublic = clipPublic;
module.exports.removeClipBytes = removeClipBytes;
module.exports.capVisibility = capVisibility;
module.exports.sourceVisibility = _sourceVisibility;
