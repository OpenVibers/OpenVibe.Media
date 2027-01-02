/**
 * OpenVibe.Media — job type thumbnail.regenerate (light lane)
 *
 * The thumbnail (re)generation POST /api/v1/:app/thumbnails/:kind/:id did inline now runs as a job:
 * the route enqueues it (joining an identical job that is still queued or running) and waits for it,
 * so its answer is unchanged. The v2 jobs API can queue it too, for a vod or clip object.
 *
 *   params { kind: 'vod' | 'clip', id: <row id> }   (derived from the object's legacy ref when omitted)
 *   result { url, kind, id }
 * A virtual clip (clip-jobs makeVirtual: a window over its VOD's timeline, no file of its own) takes its
 * picture from its VOD, half a second after the clip's start.
 * Failures: media_unavailable (no local file and no cloud copy, an empty file, or a recording the
 * health scan found zero-byte / missing; permanent, answered 404 by the v1 route), no_video (an
 * audio-only recording: no frame exists; permanent, 404), not_found (permanent), generate_failed
 * (ffmpeg produced no frame from real media; retried).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../db/database');
const config = require('../config');
const { JobError } = require('./queue');
const { latestAttempts } = require('./attempts');

function targetOf(obj, params = {}) {
    let kind = params.kind != null ? String(params.kind) : null;
    let id = params.id != null ? Number(params.id) : null;
    if ((!kind || id == null) && obj) {
        const ref = require('../objects/model').parseLegacyRef(obj.legacy_ref);
        if (ref && (ref.kind === 'vod' || ref.kind === 'clip')) { kind = kind || ref.kind; id = id != null ? id : Number(ref.id); }
    }
    if (kind !== 'vod' && kind !== 'clip') throw new JobError('media.job.invalid', "thumbnail.regenerate needs a vod or clip (params.kind 'vod' | 'clip' and params.id, or a vod/clip object)", { permanent: true });
    if (!Number.isInteger(id) || id < 1) throw new JobError('media.job.invalid', 'thumbnail.regenerate needs params.id (the vod or clip id)', { permanent: true });
    return { kind, id };
}

async function rowOf(appId, kind, id) {
    return kind === 'vod' ? await db.getVodById(id, appId) : await db.getClipById(id, appId);
}

/** Normalized params, or JobError (400). The row must exist in this tenant (and match the object when one is named). */
async function validate({ appId, obj, params }) {
    const t = targetOf(obj, params || {});
    const row = await rowOf(appId, t.kind, t.id);
    if (!row) throw new JobError('media.job.not_found', `${t.kind} ${t.id} not found`, { status: 404, permanent: true });
    if (obj && row.object_id && row.object_id !== obj.id) throw new JobError('media.job.invalid', `the object is not ${t.kind} ${t.id}`, { permanent: true });
    return t;
}

/**
 * The canonical object of the VOD or clip itself, for the jobs API to authorize before queueing (server/jobs/routes.js):
 * a caller acting for a user may regenerate only the picture of an item they own, whether it names the object or only
 * params { kind, id }. The row's own object (by its object_id, else its legacy ref), never its VOD's: a clip someone
 * else made of a recording is not the recording owner's. null when there is none in this tenant (refused for a user).
 */
async function targetObject({ appId, params }) {
    const t = targetOf(null, params || {});
    const row = await rowOf(appId, t.kind, t.id);
    if (!row) return null;
    const model = require('../objects/model');
    const obj = row.object_id ? await model.getObject(row.object_id) : await model.resolveObject(model.legacyRef(appId, t.kind, t.id), appId);
    return obj && obj.app_id === appId ? obj : null;
}

function isRemoteRow(v) {
    return String((v && v.storage_provider) || 'local').toLowerCase() !== 'local' || Boolean(v && v.storage_key);
}

/** A source row the health scan has not marked empty or gone. */
const healthOk = (v) => !['zero_byte', 'missing_file'].includes(String((v && v.health_status) || ''));
/** A present local file with any bytes; too-small files still queue when no sibling is usable. */
function fileSize(file) {
    try { const st = fs.statSync(file); return st.isFile() ? st.size : 0; } catch { return 0; }
}
const fileUsable = (file) => fileSize(file) > 0;
/** The identity of the bytes on disk (not just their length), so a same-size replacement is a new source. */
function fileFingerprint(file) {
    try {
        const st = fs.statSync(file, { bigint: true });
        if (!st.isFile()) return 'none';
        return `${st.size}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`;
    } catch { return 'none'; }
}
/** The stored copy a non-file source names: its provider and key (the copy resolveMediaSource chose, else the row's). */
function copyOf(src, row) {
    const provider = String((src && src.provider) || (row && row.storage_provider) || 'local').toLowerCase();
    const key = src && src.key ? String(src.key) : (row && row.storage_key ? String(row.storage_key) : (provider !== 'local' ? require('../vod/vod-storage').keyForVod(row) : ''));
    return { provider, key };
}
/** The provider's HEAD of one stored copy: { size, etag }, null (it has none, or no client), or 'unknown' (the HEAD
 *  failed). Asked once per check: `heads` is shared by resolveSource, the fingerprint and the size check. */
async function storedHead(provider, key, heads = null) {
    if (provider === 'local' || !key) return null;
    const k = `${provider}\n${key}`;
    if (heads && heads.has(k)) return heads.get(k);
    const storage = require('../vod/vod-storage');
    let head = 'unknown';
    if (typeof storage.headObject === 'function') {
        try { head = await storage.headObject(provider, key); } catch { head = 'unknown'; }
    }
    if (heads) heads.set(k, head);
    return head;
}
/** The bytes the chosen copy really holds, whatever stores it: the file on disk, the provider's HEAD of a stored object,
 *  and only when neither can say, the size the row recorded (it may be missing or stale: a remote VOD with no recorded
 *  size went to ffmpeg every few hours, and one recorded small after its copy was replaced was rated empty). A HEAD
 *  with no length (0) is not a size. NaN when nothing is known. */
async function storedSize(src, row, heads = null) {
    if (src && src.kind === 'file') return fileSize(src.value);
    const { provider, key } = copyOf(src, row);
    const head = await storedHead(provider, key, heads);
    if (head && head !== 'unknown' && Number(head.size) > 0) return Number(head.size);
    return Number(row && row.file_size);
}
/** What was actually checked for a source: row, kind, and the file or stored object version. Lets a healed or replaced
 *  source clear an old skip. A remote copy is identified by its provider ETag/version (a same-key, same-size replacement
 *  changes it), falling back to the resolved path when the provider cannot be asked. */
async function fingerprint(resolved, row, heads = null) {
    if (!row || row.id == null) return null;
    const id = Number(row.id);
    const src = resolved && resolved.source;
    if (!src) return `${id}:none:0`;
    if (src.kind === 'file') return `${id}:file:${fileFingerprint(src.value)}`;
    const { provider, key } = copyOf(src, row);
    // No ETag/version from the provider (failed HEAD, missing client/object) is unknown, never a guessed generation:
    // a transient HEAD failure must not look like a replacement, nor its recovery look like a new one.
    let version = 'unknown';
    const head = await storedHead(provider, key, heads);
    if (head && head !== 'unknown' && head.etag != null) version = `${String(head.etag)}:${Number(head.size) || 0}`;
    return `${id}:${src.kind || ''}:${provider}:${key}:${version}`;
}
// The old row may have acquired an object ID through normal projection (e.g. a custom cover).
// Other changes to which media this row names invalidate a pending probe; cover and title changes do not.
function sameMediaSource(before, after) {
    return after && ['id', 'app_id', 'file_path', 'storage_provider', 'storage_key', 'vod_id', 'recording_object_id']
        .every(key => before[key] === after[key]) && (!before.object_id || before.object_id === after.object_id);
}

/** A fingerprint of bytes that were really seen (a file's identity, a provider ETag): never a failed HEAD or no source. */
function verifiedSig(sig) {
    return sig != null && !String(sig).endsWith(':unknown') && !/:none(:|$)/.test(String(sig));
}
/** The item gave up on exactly these bytes before (vods/clips.thumbnail_gave_up, 0060): no new draw, no new job. */
function gaveUpOn(row, sig) {
    return Boolean(row && row.thumbnail_gave_up != null && verifiedSig(sig) && String(row.thumbnail_gave_up) === String(sig));
}
const gaveUpMessage = (kind) => `No frame could be drawn from this ${kind} (${GIVE_UP_AFTER} tries on the same file)`;
/** The usable source for a thumbnail: the row's own file/remote copy, or a surviving part of the same recording. */
async function resolveSource(kind, row, target, virtual, heads = null) {
    if (kind === 'clip' && !virtual && row.file_path && healthOk(row) && fileUsable(row.file_path)) return { source: { kind: 'file', value: row.file_path }, row };
    const storage = require('../vod/vod-storage');
    let tinyDirect = null;
    const direct = await storage.resolveMediaSource(target);
    if (direct) {
        if (direct.kind === 'file' ? healthOk(target) && fileUsable(direct.value) : healthOk(target)) {
            const bytes = await storedSize(direct, target, heads);
            // A tiny original does not win over a healthy sibling part; keep it as the fallback the job reports.
            if (!(bytes > 0 && bytes < TOO_SMALL_FOR_A_FRAME)) return { source: direct, row: target };
            tinyDirect = { source: direct, row: target };
        }
    }
    // A clip's window belongs to its own file. Never treat a sibling recording part as the clip's VOD source: a
    // materialized clip would use its own id as a VOD id, and a virtual clip would seek to the wrong place.
    let remotePart = null;
    if (kind !== 'clip') {
        // A missing or zero-byte original (local or R2) may still have a healthy sibling part; keep looking before giving up.
        const rows = await db.all(`SELECT v.* FROM media_recording_parts p JOIN vods v ON v.id = p.vod_id
            WHERE p.recording_object_id = (SELECT recording_object_id FROM media_recording_parts WHERE vod_id = ?)
              AND v.app_id = ?`, [Number(target.id), target.app_id]);
        for (const v of rows) {
            if (Number(v.id) === Number(target.id) || !healthOk(v)) continue;
            if (isRemoteRow(v)) {
                const remote = await storage.resolveMediaSource(v);
                if (!(await storedSize(remote, v, heads) >= TOO_SMALL_FOR_A_FRAME)) continue;
                if (remote) return { source: remote, row: v };
                if (!remotePart) remotePart = v;
                continue;
            }
            if (!v.file_path) continue;
            try { if (fs.statSync(v.file_path).size >= TOO_SMALL_FOR_A_FRAME) return { source: { kind: 'file', value: v.file_path }, row: v }; } catch { /* try another part */ }
        }
    }
    if (tinyDirect) return tinyDirect;
    // A stored R2 copy the row names may fail to presign for now: keep it as a retryable storage source.
    if (isRemoteRow(target) && healthOk(target)) return { source: { kind: 'remote', value: null }, row: target };
    if (remotePart) return { source: { kind: 'remote', value: null }, row: remotePart };
    return null;
}

async function checkSource(appId, kind, id) {
    const row = await rowOf(appId, kind, id);
    if (!row) return { ok: false, message: `${kind} ${id} not found`, notFound: true };
    if (kind === 'clip' && row.status === 'failed' && !row.file_path && row.vod_id == null) {
        return { ok: false, message: 'The clip was never cut, so it has no picture' };
    }
    const virtual = kind === 'clip' && !row.file_path && row.vod_id != null;
    let target = row;
    if (kind === 'clip' && virtual) {
        target = await db.getVodById(row.vod_id, appId);
        if (!target) return { ok: false, message: `The clip's recording (vod ${row.vod_id}) is gone` };
    }
    const heads = new Map();
    const resolved = await resolveSource(kind, row, target, virtual, heads);
    if (resolved) {
        const sourceId = resolved.row && resolved.row.id != null ? Number(resolved.row.id) : null;
        const sourceSig = await fingerprint(resolved, resolved.row, heads);
        // The route and the backfill ask this before queuing: an item that gave up on these bytes gets no job.
        if (gaveUpOn(row, sourceSig)) return { ok: false, gaveUp: true, message: gaveUpMessage(kind), sourceId, sourceSig };
        return { ok: true, source: resolved.source, sourceId, sourceSig };
    }
    if (target.health_status === 'zero_byte') return { ok: false, message: 'The recording is empty (0 bytes)' };
    if (target.health_status === 'missing_file') return { ok: false, message: 'The recording is missing' };
    const localPath = kind === 'clip' && !virtual ? (row.file_path || null) : (target.file_path || null);
    let localSize = null;
    if (localPath) {
        try { localSize = fs.statSync(localPath).size; } catch { localSize = null; }
    }
    if (localSize === 0) return { ok: false, message: 'The media file is empty (0 bytes)' };
    return { ok: false, message: 'Media file unavailable' };
}

async function run(job) {
    try { return await runInner(job); } catch (err) {
        if (err && err.code === 'media_unavailable') {
            let kind = null, id = null;
            try { ({ kind, id } = targetOf(null, job.params)); } catch { /* keep the reason */ }
            const out = { skipped: true, reason: 'media_unavailable', message: err.message, kind, id };
            if (err.sourceId != null) out.source_id = Number(err.sourceId);
            if (err.sourceSig != null) out.source_sig = String(err.sourceSig);
            return out;
        }
        throw err;
    }
}

async function runInner(job) {
    const { kind, id } = targetOf(null, job.params);
    const thumbService = require('../thumbnails/thumbnail-service');
    const thumbnailVersion = thumbService.reserveThumbnailVersion();
    const row = await rowOf(job.app_id, kind, id);
    if (!row) throw new JobError('not_found', `${kind} ${id} not found`, { permanent: true });
    // A job of the dark redo pass redoes the black picture it was queued for, and nothing else: one the owner uploaded,
    // or one judged, since it was queued stays (checked again here, before anything is read, and by the write below).
    const redo = job.created_by === DARK_REDO_BY;
    if (redo) {
        const luma = thumbService.lumaFromName(row.thumbnail_url);
        if (row.picture_dark != null || luma == null || luma >= thumbService.NEARLY_BLACK_LUMA) {
            return { url: row.thumbnail_url || null, kind, id, skipped: true, reason: 'picture_changed' };
        }
    }
    const replaces = redo ? { replaces: row.thumbnail_url } : {};
    let failedSourceId = row && row.id != null ? Number(row.id) : null;
    let failedSourceSig = await fingerprint(null, row);
    const unavailable = (message) => {
        const err = new JobError('media_unavailable', message, { permanent: true, status: 404 });
        err.sourceId = failedSourceId;
        if (failedSourceSig != null) err.sourceSig = failedSourceSig;
        return err;
    };
    // noFrame: ffmpeg read these bytes and found no frame in them (the drawer's outcome `no_frame`). Only such failures
    // may save a give-up: a draw the store did not answer (5xx, a timeout), one that found another draw of the item
    // running, or one where ffmpeg did not start says nothing about the bytes.
    const generationFailed = (message, noFrame = false) => {
        const err = new JobError('generate_failed', message);
        err.sourceId = failedSourceId;
        if (failedSourceSig != null) err.sourceSig = failedSourceSig;
        if (noFrame) err.noFrame = true;
        return err;
    };
    // A recording the health scan found empty or gone has no frame to take (five such VODs failed as
    // generate_failed on 2026-09-23: ffmpeg was run on 0-byte files and Live got a 500).
    // A virtual clip has no file: its frame comes from its VOD (five such clips failed every page view as
    // generate_failed on 2026-10-17: ffmpeg was pointed at the clip row's own path, which never existed).
    // A clip whose cut failed has no file of its own, but it may still name its recording: its window is then read
    // from the VOD (the virtual path below), which is the only picture it can have (clips 533/317, where the cut never
    // wrote a file). Refuse only a failed clip with no file AND no recording to read (clips 495-498 of VOD 6010,
    // 2026-10-27: their window lies in the recording's damaged end).
    if (kind === 'clip' && row.status === 'failed' && !row.file_path && row.vod_id == null) {
        throw unavailable('The clip was never cut, so it has no picture');
    }
    const virtual = kind === 'clip' && !row.file_path && row.vod_id != null;
    const recording = virtual ? await db.getVodById(row.vod_id, job.app_id) : (kind === 'vod' ? row : null);
    if (virtual && !recording) throw unavailable(`The clip's recording (vod ${row.vod_id}) is gone`);
    const heads = new Map();
    const resolved = await resolveSource(kind, row, virtual ? recording : row, virtual, heads);
    const sourceRow = resolved ? resolved.row : recording;
    if (sourceRow && sourceRow.id != null) failedSourceId = Number(sourceRow.id);
    failedSourceSig = await fingerprint(resolved, sourceRow || row, heads);
    if (sourceRow && ['zero_byte', 'missing_file'].includes(sourceRow.health_status)) {
        throw unavailable(`The ${sourceRow === recording ? 'recording' : 'source part'} is ${sourceRow.health_status === 'zero_byte' ? 'empty (0 bytes)' : 'missing'}`);
    }
    const source = resolved && resolved.source;
    let sourceFileSize = null;
    if (source && source.kind === 'file') {
        try { const st = fs.statSync(source.value); sourceFileSize = st.isFile() ? st.size : 0; } catch { sourceFileSize = 0; }
    }
    // The bytes the chosen copy holds, by whatever stores it: the file on disk, the provider's HEAD of a stored object; the
    // recorded size only when neither answers (VOD 1803: 526 bytes on R2, where no local file exists; asked for a
    // picture 109 times on 2026-11-02).
    const recordedSize = sourceFileSize != null ? sourceFileSize
        : source ? await storedSize(source, sourceRow || row, heads) : Number((sourceRow || row).file_size);
    if (Number.isFinite(recordedSize) && recordedSize > 0 && recordedSize < TOO_SMALL_FOR_A_FRAME) {
        // A recording of a few hundred bytes is a header and nothing else: rated empty, so lists, players and this
        // backfill stop offering it (12-11: VODs 1801 and 1803, 526 bytes each, were asked for a picture six times a day).
        if (recording && kind === 'vod' && !virtual && sourceRow && Number(sourceRow.id) === Number(recording.id) && recording.health_status !== 'zero_byte') {
            try { await db.updateVodHealth(recording.id, { status: 'zero_byte', issues: [`file is ${recordedSize} bytes: too small to hold a frame`] }); } catch { /* the job still answers unavailable */ }
        }
        throw unavailable(`The media file is too small to hold a picture (${recordedSize} bytes)`);
    }
    // A recording ffmpeg could draw no frame from three times this week will not give one on the fourth try (VOD 6030,
    // 907 KB on B2 with a clean health scan: 47 failed jobs in two days). It is answered as unavailable (404), which the
    // callers keep for a long while, instead of a 500 that every page asks about again.
    // The give-up is saved on the item with the bytes it was about (vods/clips.thumbnail_gave_up), so it outlives the week
    // the failures are counted over and the pruned job history: a restart or a later ask draws nothing from the same file,
    // while a replaced or healed source (a new fingerprint) is tried again. A failed HEAD is never a verified file.
    if (gaveUpOn(row, failedSourceSig)) throw unavailable(gaveUpMessage(kind));
    if (await failedBefore(job.app_id, kind, id, failedSourceSig) >= GIVE_UP_AFTER) {
        // Kept for good only when each of those failures read the bytes and found no frame: three draws the store did
        // not answer (a B2 outage), or that met another draw of the item, still answer 404 for the week, as before, but
        // the file is tried again once they age out.
        if (verifiedSig(failedSourceSig) && await failedBefore(job.app_id, kind, id, failedSourceSig, { noFrame: true }) >= GIVE_UP_AFTER) {
            try {
                await db.run(`UPDATE ${kind === 'vod' ? 'vods' : 'clips'} SET thumbnail_gave_up = ? WHERE id = ? AND app_id = ?`, [String(failedSourceSig), id, job.app_id]);
            } catch (err) { console.warn(`[Thumbnails] could not save the give-up of ${kind} ${id}: ${err.message}`); }
        }
        throw unavailable(`No frame could be drawn from this ${kind} (${GIVE_UP_AFTER} tries this week)`);
    }
    if (!source) throw unavailable('Media file unavailable');
    // A remote copy that could not be presigned right now is a temporary storage failure: retryable, not a permanent skip.
    if (source.kind === 'remote') throw new JobError('storage_unavailable', 'The stored copy could not be reached right now', { status: 503 });
    if (source.kind === 'file') {
        const size = sourceFileSize == null ? 0 : sourceFileSize;
        if (!size) throw unavailable('The media file is empty (0 bytes)');
        // A few hundred bytes hold a container header and no frame (VOD 1803: 526 bytes for "51 seconds", health "ok"):
        // ffmpeg fails every time, and a retryable failure had every page that shows it ask again (2026-11-02).
        if (size < TOO_SMALL_FOR_A_FRAME) throw unavailable(`The media file is too small to hold a picture (${size} bytes)`);
    }
    // An audio-only source (a browser broadcast with no camera, Media#240) has no frame to take. Its picture is the
    // streamer's avatar card, made once here and stored like any thumbnail, and the row is marked audio_only. This used
    // to be a permanent `no_video` failure, which every page then asked about again (Live backed off to once a day).
    // Only the source selected for an actual draw/probe, using its known bytes (not the rejected candidates).
    if (source.kind === 'url') require('../placement/b2-reads').estimateJobRead(source.provider, 'thumbnail', recordedSize);
    if (await thumbService.hasVideoStream(source.value) === false) {
        const verifyAudioSource = async (current) => {
            const changed = () => new JobError('storage_unavailable', 'The thumbnail source changed; retry with the current media', { status: 503 });
            if (!sameMediaSource(row, current)) throw changed();
            // The source recording's bytes are being replaced (health-job _replaceBytes): what FFprobe read is no proof
            // of what it holds next. The repair cleared the fact; a later job proves the bytes it then holds.
            if (!(virtual || Number(sourceRow.id) !== id) && current.bytes_replacing_since != null) throw changed();
            if (virtual || Number(sourceRow.id) !== id) {
                const part = await db.get('SELECT * FROM vods WHERE id = ? AND app_id = ? FOR SHARE', [sourceRow.id, job.app_id]);
                if (!sameMediaSource(sourceRow, part)) throw changed();
                if (part.bytes_replacing_since != null) throw changed();
                if (!virtual && !await db.get(`SELECT 1 FROM media_recording_parts a
                    JOIN media_recording_parts b ON a.recording_object_id = b.recording_object_id
                    WHERE a.vod_id = ? AND b.vod_id = ?`, [id, part.id])) throw changed();
            }
            // The proof holds only for the revision FFprobe read: the same file on disk, or the same stored object
            // version at the same key (a storage repair can replace the bytes and the ETag under an unchanged key and row).
            // Checked under the row lock; a repair that lands after this commit re-proves the fact itself (health-job).
            // An unknown remote version proves nothing about which bytes were read.
            const revision = source.kind === 'file'
                ? `${Number(sourceRow.id)}:file:${fileFingerprint(source.value)}`
                : await fingerprint({ source }, sourceRow);
            if (revision == null || revision !== failedSourceSig || revision.endsWith(':unknown')) throw changed();
        };
        const options = { audioOnly: true, thumbnailVersion, verifyAudioSource };
        const url = kind === 'vod'
            ? await thumbService.generateVodThumbnail(id, source.value, options)
            : await thumbService.generateClipThumbnail(id, source.value, options);
        if (!url) throw generationFailed('Failed to make the audio-only picture');
        return { url, kind, id, audio_only: true };
    }
    const outcome = {};
    const url = kind === 'vod'
        ? await thumbService.generateVodThumbnail(id, source.value, { thumbnailVersion, ...replaces, outcome })
        : await thumbService.generateClipThumbnail(id, source.value, { thumbnailVersion, ...replaces, outcome, ...(virtual ? { seekSeconds: (Number(row.start_time) || 0) + 0.5, window: clipWindow(row) } : {}) });
    // A recording the health scan flagged for review that gives no frame is damaged where the frame was taken (VOD 6013,
    // 2026-10-27: no duration, VP9 data ffmpeg cannot decode): that is not going to change by asking again.
    if (!url && recording && recording.health_status === 'needs_review') {
        throw unavailable('The recording is damaged where a frame would be taken (its health scan flagged it for review)');
    }
    if (!url) throw generationFailed('Failed to generate thumbnail', outcome.reason === 'no_frame');
    return { url, kind, id };
}

/** Where a virtual clip lies in its VOD's file, for the search over its length when its first frame is nearly black. */
function clipWindow(row) {
    const start = Math.max(0, Number(row.start_time) || 0);
    const end = Number(row.end_time) > start ? Number(row.end_time) : start + (Number(row.duration_seconds) || 0);
    return end > start ? { start, end } : false;
}

// Under 1 KB is a container header at most, with no frame in it: no picture to take.
const TOO_SMALL_FOR_A_FRAME = 1024;
// Failed draws of one recording in the last week after which the job stops trying.
const GIVE_UP_AFTER = 3;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** This recording's thumbnail jobs that failed to draw a frame (generate_failed) in the last week, for one verified
 *  source generation when sourceSig is given: failures of an older/replaced source never exhaust a replacement.
 *  noFrame: only those where ffmpeg read the bytes and found no frame (result.no_frame; none before 0060's release). */
async function failedBefore(appId, kind, id, sourceSig = null, { noFrame = false } = {}) {
    const since = new Date(Date.now() - WEEK_MS).toISOString().replace('T', ' ').slice(0, 19);
    const rows = await db.all(`SELECT result FROM media_jobs WHERE job_type = 'thumbnail.regenerate' AND status = 'failed'
        AND error_code = 'generate_failed' AND app_id = ? AND params = ? AND created_at > ?`, [appId, JSON.stringify({ kind, id }), since]);
    if (sourceSig == null) return rows.length;
    const want = String(sourceSig);
    // Unknown remote proof (a failed HEAD) is not a verified generation: it never consumes the give-up budget.
    if (want.endsWith(':unknown')) return 0;
    let n = 0;
    for (const r of rows) {
        let result = null;
        try { result = typeof r.result === 'string' ? JSON.parse(r.result) : r.result; } catch { /* no provenance */ }
        if (!result || result.source_sig == null) continue;
        if (noFrame && result.no_frame !== true) continue;
        const sig = String(result.source_sig);
        if (sig === want && !sig.endsWith(':unknown')) n++;
    }
    return n;
}

// ── Missing-picture backfill (due based, small batches) ──────
// Most pictures are made at finalize (server/vod/finalize.js). One whose generation failed there, whose
// files were lost, or whose row was made before thumbnails existed had no picture forever: the page then
// showed Media's 1×1 fallback (the owner's empty grey boxes, 2026-11-10). This sweep asks the existing
// thumbnail.regenerate job for a few of them at a time, never retrying one too soon, and logs its count.
const TYPE = 'thumbnail.regenerate';
const MIN_AGE_MS = 10 * 60 * 1000;             // a just-finalized recording may still be working on its picture
const RETRY_FAILED_MS = 6 * 3600 * 1000;        // ffmpeg produced no frame; try again in six hours
const RETRY_UNAVAILABLE_MS = 24 * 3600 * 1000;  // the file is gone/empty/too small; once a day is enough
const RETRY_SUCCEEDED_MS = 60 * 60 * 1000;      // the row had a picture but its file is missing again
const CANDIDATE_WINDOW = 400;                   // rows looked at per sweep per tenant
const cursorKey = (appId) => `thumbnail_backfill.cursor.${appId}`;

function dbTimeMs(value) {
    if (!value) return NaN;
    const t = String(value);
    const ms = Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(' ', 'T') + 'Z');
    return Number.isFinite(ms) ? ms : NaN;
}

/** The stored thumbnail's file is on disk: a URL whose file is gone is not a picture (it answers 1×1). */
/** Whether a thumbnail's name says its average colour is near black (luminance under 14, as frameIsBlack). */
function isBlackName(url) {
    const luma = require('../thumbnails/thumbnail-service').lumaFromName(url);
    return luma != null && luma < 14;
}

function hasPicture(row) {
    return require('../thumbnails/thumbnail-service').pictureState(row && row.thumbnail_url) === 'present';
}

/** The sweep leaves a stored picture alone unless its file is proven gone: a read that failed for another reason (an
 *  I/O error, the folder unreadable for a moment) is not a missing picture, and remaking it would delete the old file. */
function pictureUnreadable(row) {
    return require('../thumbnails/thumbnail-service').pictureState(row && row.thumbnail_url) === 'unknown';
}

/** Whether this job drew a picture: only a successful draw (a frame produced) stops a dark picture being redone; a
 *  skipped job drew nothing (media_unavailable) and a cancelled or failed try produced nothing. */
function drew(last) {
    if (!last || last.status !== 'succeeded') return false;
    let result = null;
    try { result = typeof last.result === 'string' ? JSON.parse(last.result) : last.result; } catch { /* legacy draw */ }
    return !(result && result.skipped === true);
}

/** The earliest moment the next attempt may run; Infinity while one is queued or running. */
function dueAt(last, sourceId = null, sourceSig = null) {
    if (!last) return 0;
    if (last.status === 'queued' || last.status === 'running') return Infinity;
    const result = typeof last.result === 'string' ? (() => { try { return JSON.parse(last.result); } catch { return null; } })() : last.result;
    const skippedUnavailable = (result && result.reason === 'media_unavailable') || (last.status === 'failed' && last.error_code === 'media_unavailable');
    // A skip is tied to the source that was unusable, not the whole recording: a sibling, or a healed replacement, that
    // becomes usable later is checked.
    if (skippedUnavailable) {
        // An entry from before provenance was recorded is revalidated once (bounded by the sweep's batch/candidate
        // window); its new result carries the source identity, so a genuinely dead source then stays skipped.
        const failed = result && result.source_id != null ? Number(result.source_id) : null;
        const failedSig = result && result.source_sig != null ? String(result.source_sig) : null;
        if (failed == null || failedSig == null) return 0;
        if (sourceId == null || sourceSig == null) return Infinity;
        if (Number(sourceId) !== failed) return 0;
        // Missing remote proof is unknown on either side: an unknown version is never a terminal skip. A flaky HEAD
        // and its recovery do not look like a new source (no immediate retry), but the sweep revalidates after the
        // normal failed delay, so a later read that proves new bytes are available can still be used.
        if (failedSig.endsWith(':unknown') || String(sourceSig).endsWith(':unknown')) {
            const at = dbTimeMs(last.created_at);
            return (Number.isFinite(at) ? at : 0) + RETRY_FAILED_MS;
        }
        if (failedSig !== String(sourceSig)) return 0;
        return Infinity;
    }
    const at = dbTimeMs(last.created_at);
    if (!Number.isFinite(at)) return 0;
    if (last.status === 'failed') {
        return at + (last.error_code === 'no_video' ? RETRY_UNAVAILABLE_MS : RETRY_FAILED_MS);
    }
    return at + RETRY_SUCCEEDED_MS;
}

/**
 * Queue one small batch of thumbnail.regenerate jobs for public, finished VODs whose stored picture is
 * missing or gone. A VOD is due when no job is active and enough time has passed since its last attempt.
 * → { missing, queued }
 */
async function sweepMissing({ now = Date.now(), limit = null, appId = null, minAgeMs = MIN_AGE_MS } = {}) {
    const batch = Math.max(1, Math.min(20, Number(limit) || config.jobs.thumbnailBackfillBatch || 3));
    const apps = appId ? [{ app_id: appId }]
        : await db.all(`SELECT DISTINCT app_id FROM vods WHERE (is_public = 1 OR visibility IN ('public', 'unlisted'))
              AND COALESCE(is_recording, 0) = 0 AND COALESCE(clips_only, 0) = 0
            UNION SELECT DISTINCT app_id FROM clips WHERE is_public = 1 OR visibility IN ('public', 'unlisted')`);
    let missing = 0, queued = 0;
    for (const { app_id: app } of apps) {
        const v = await sweepKind(app, 'vod', { now, batch, minAgeMs });
        missing += v.missing; queued += v.queued;
        if (v.full) continue;   // the clips share the tenant's full lane
        const c = await sweepKind(app, 'clip', { now, batch, minAgeMs });
        missing += c.missing; queued += c.queued;
    }
    return { missing, queued };
}

/**
 * One kind's walk: the whole library a window at a time (newest first, then older), not just the newest rows: an old
 * item with a lost or never-made picture is a stored VOD/clip too. The cursor wraps when the walk ends.
 */
async function sweepKind(app, kind, { now, batch, minAgeMs }) {
    const cursorKeyFor = kind === 'vod' ? cursorKey(app) : `thumbnail_backfill.clips.${app}`;
    const cursor = Number(await db.getSetting(cursorKeyFor)) || 0;
    const rows = kind === 'vod'
        ? await db.all(`SELECT v.id, v.created_at, v.thumbnail_url FROM vods v
            WHERE v.app_id = ? AND (v.is_public = 1 OR v.visibility IN ('public', 'unlisted'))
              AND COALESCE(v.is_recording, 0) = 0 AND COALESCE(v.clips_only, 0) = 0
              AND (v.file_path IS NOT NULL OR v.object_id IS NOT NULL)
              AND (COALESCE(v.health_status, '') NOT IN ('missing_file', 'zero_byte')
                OR EXISTS (SELECT 1 FROM media_recording_parts p
                    JOIN media_recording_parts sib ON sib.recording_object_id = p.recording_object_id AND sib.vod_id <> p.vod_id
                    JOIN vods sv ON sv.id = sib.vod_id AND sv.app_id = v.app_id
                    WHERE p.vod_id = v.id AND COALESCE(sv.health_status, '') NOT IN ('missing_file', 'zero_byte')))
              AND v.id < ?
            ORDER BY v.id DESC LIMIT ?`, [app, cursor || '9223372036854775807', CANDIDATE_WINDOW])
        : await db.all(`SELECT id, created_at, thumbnail_url FROM clips
            WHERE app_id = ? AND (is_public = 1 OR visibility IN ('public', 'unlisted'))
              AND (file_path IS NOT NULL OR vod_id IS NOT NULL)
              AND id < ?
            ORDER BY id DESC LIMIT ?`, [app, cursor || '9223372036854775807', CANDIDATE_WINDOW]);
    // → { dark } for a row whose picture is missing or black, null for one the sweep leaves alone.
    const look = (row) => {
        // A black picture is a missing one too, once (the owner, 12-05: openvibe.video's cards were black; their names end
        // in -000000, a frame from the black start of a stream still live). After one regeneration of the finished
        // recording, a black picture stays: that recording really is dark.
        if (pictureUnreadable(row)) return null;
        const pic = hasPicture(row);
        const dark = pic && isBlackName(row.thumbnail_url);
        if (pic && !dark) return null;
        const created = dbTimeMs(row.created_at);
        if (Number.isFinite(created) && now - created < minAgeMs) return null;   // finalize/cut may still make it
        return { dark };
    };
    const looks = rows.map(look);
    // Every candidate's last attempt in one read (it was one read per item, every sweep: server/jobs/attempts.js).
    const lasts = await latestAttempts(app, TYPE, kind, rows.filter((row, i) => looks[i]).map((row) => row.id));
    let missing = 0, queued = 0, examined = 0, lastId = 0, full = false;
    for (const [i, row] of rows.entries()) {
        examined++;
        lastId = Number(row.id);
        if (!looks[i]) continue;
        const { dark } = looks[i];
        const last = lasts.get(String(row.id)) || null;
        if (dark && drew(last)) continue;
        missing++;
        if (last && (last.status === 'queued' || last.status === 'running')) continue;
        try {
            const source = await checkSource(app, kind, row.id);
            if (!source.ok) continue;
            if (now < dueAt(last, source.sourceId, source.sourceSig)) continue;
            // Asked again right before the write: the list above was read at the start of the window and the source
            // checks before this one take time (a stored copy's HEAD), so a job of this item may have ended since.
            const fresh = (await latestAttempts(app, TYPE, kind, [row.id])).get(String(row.id)) || null;
            if (dark && drew(fresh)) { missing--; continue; }
            if (now < dueAt(fresh, source.sourceId, source.sourceSig)) continue;
            const out = await require('./queue').enqueue({
                appId: app, type: TYPE, params: { kind, id: row.id },
                dedupeActive: true, createdBy: 'system:thumbnail-backfill',
            });
            if (out && out.created && queued < batch) queued++;
            if (queued >= batch) break;
        } catch (err) {
            // The tenant's lane is full: the next items would be refused the same way. Stop; this item comes first next run.
            if (require('./queue').isFull(err)) { full = true; lastId = Number(row.id) + 1; break; }
            console.warn(`[Thumbnails] backfill could not queue ${kind} ${row.id}: ${err.message}`);
        }
    }
    // A stopped batch resumes at the row after the one it stopped on; a finished walk wraps to the top.
    const done = !full && examined === rows.length && rows.length < CANDIDATE_WINDOW;
    await db.setSetting(cursorKeyFor, done ? 0 : lastId, 'number');
    if (queued) console.log(`[Thumbnails] backfill: queued ${queued} ${kind} thumbnail job(s); ${missing} on ${app} have no usable picture`);
    if (full) console.log(`[Thumbnails] backfill: ${app}'s job queue is full; it goes on from there next run`);
    return { missing, queued, full };
}

// ── The one-time redo of black pictures (12-24) ─────────────
// Pictures made before the search over the whole length (generatePicture) stayed black when the first frame was: clip
// 604 had a succeeded job, so the sweep above never asked again. This pass asks once for each VOD and clip of the last
// 30 days whose stored picture is nearly black and not yet judged (picture_dark NULL), newest first, one job at a time:
// nothing while one of its jobs is queued or running. An item it asked about once is never asked again (its job, even a
// failed one, is the mark), and when none is left the pass says it is done and stops. Off unless
// MEDIA_THUMBNAIL_DARK_REDO is on.
const DARK_REDO_BY = 'system:thumbnail-dark-redo';
const DARK_REDO_DONE = 'thumbnail_dark_redo.done';
const DARK_REDO_DAYS = 30;

let _darkRedoBusy = false;
/** One step of the pass; a second call while one runs waits for the next tick, so two never queue two jobs. */
async function sweepDarkRedo(opts = {}) {
    if (_darkRedoBusy) return { done: false, queued: 0, waiting: true };
    _darkRedoBusy = true;
    try { return await darkRedoStep(opts); } finally { _darkRedoBusy = false; }
}

async function darkRedoStep({ now = Date.now() } = {}) {
    if (await db.getSetting(DARK_REDO_DONE) === true) return { done: true, queued: 0 };
    const active = await db.get(`SELECT 1 AS x FROM media_jobs WHERE job_type = ? AND created_by = ? AND status IN ('queued', 'running') LIMIT 1`, [TYPE, DARK_REDO_BY]);
    if (active) return { done: false, queued: 0, waiting: true };
    const since = new Date(now - DARK_REDO_DAYS * 24 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const notAsked = (t, kind) => `NOT EXISTS (SELECT 1 FROM media_jobs j WHERE j.app_id = ${t}.app_id AND j.job_type = '${TYPE}'
        AND j.created_by = '${DARK_REDO_BY}' AND j.params::jsonb ->> 'kind' = '${kind}' AND j.params::jsonb ->> 'id' = ${t}.id::text)`;
    const rows = await db.all(`SELECT 'vod' AS kind, v.id, v.app_id, v.thumbnail_url, v.created_at FROM vods v
            WHERE v.created_at > ? AND v.picture_dark IS NULL AND v.thumbnail_url IS NOT NULL AND v.audio_only IS NOT TRUE
              AND COALESCE(v.is_recording, 0) = 0 AND ${notAsked('v', 'vod')}
        UNION ALL SELECT 'clip', c.id, c.app_id, c.thumbnail_url, c.created_at FROM clips c
            WHERE c.created_at > ? AND c.picture_dark IS NULL AND c.thumbnail_url IS NOT NULL AND c.audio_only IS NOT TRUE
              AND ${notAsked('c', 'clip')}
        ORDER BY created_at DESC`, [since, since]);
    const thumbService = require('../thumbnails/thumbnail-service');
    let unsure = false;   // a picture that could not be read now, or one another job has: not done while one is left
    for (const row of rows) {
        const luma = thumbService.lumaFromName(row.thumbnail_url);
        // A name with no colour cannot be judged from here, and a picture that is not on disk is the sweep above's.
        if (luma == null || luma >= thumbService.NEARLY_BLACK_LUMA) continue;
        if (pictureUnreadable(row)) { unsure = true; continue; }
        if (!hasPicture(row)) continue;
        // Asked again right before the write: the row may have been judged, emptied or deleted since the list was read.
        const fresh = await rowOf(row.app_id, row.kind, Number(row.id));
        if (!fresh || fresh.picture_dark != null || fresh.thumbnail_url !== row.thumbnail_url) continue;
        const out = await require('./queue').enqueue({
            appId: row.app_id, type: TYPE, params: { kind: row.kind, id: Number(row.id) },
            dedupeActive: true, createdBy: DARK_REDO_BY,
        });
        if (out && out.created) {
            console.log(`[Thumbnails] dark redo: queued ${row.kind} ${row.id} (its picture is black)`);
            return { done: false, queued: 1 };
        }
        // A job of another sweep already active for it does not carry this pass's mark, and it may fail: the item is
        // still to be asked about, so the pass is not done while it is left (the next tick finds it again).
        unsure = true;
    }
    if (unsure) return { done: false, queued: 0 };
    await db.setSetting(DARK_REDO_DONE, '1', 'boolean');
    console.log('[Thumbnails] dark redo: no black picture of the last 30 days is left to redo; the pass is done');
    return { done: true, queued: 0 };
}

module.exports = {
    sweepDarkRedo,
    spec: { lane: 'light', maxAttempts: 2, timeoutMs: 2 * 60 * 1000, needsObject: false, backoffS: () => 20, validate, targetObject, run },
    targetOf,
    failedBefore,
    checkSource,
    GIVE_UP_AFTER,
    sweepMissing,
    hasPicture,
    isBlackName,
    dueAt,
};
