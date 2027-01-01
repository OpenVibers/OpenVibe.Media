/**
 * OpenVibe.Media — VOD finalization pipeline
 *
 * Ported from the predecessor's finalizeVodRecording/_doFinalize, keyed by
 * vodId (there is no stream registry here — apps own stream state):
 *   merge pending chunk segments → seekable remux → probe → master recovery
 *   (truncated-webm rebuild) → thumbnail → DB update + vod.ready event (one
 *   transaction).
 *
 * Guarded against double-invocation; refuses to finalize while the recorder
 * still holds the file open (stops it gracefully instead — its ffmpeg exit
 * handler re-invokes finalize on the fully-flushed file).
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const db = require('../db/database');
const config = require('../config');
const tools = require('./media-tools');
const labels = require('../labels');
const { announce } = require('../announce');
const objects = () => require('../objects/model');

/** Absolute-ize a stored Media-relative URL (/t/…). */
function _absUrl(u) {
    if (!u) return null;
    if (/^https?:\/\//i.test(u)) return u;
    return `${config.publicUrl}${u.startsWith('/') ? '' : '/'}${u}`;
}

const _finalizing = new Set();

function isFinalizing(vodId) {
    return _finalizing.has(Number(vodId));
}

// Callers waiting on a read of a VOD that must know whether a finalize of it began meanwhile (vodId → Set of marks).
const _watchers = new Map();

/**
 * Watch for a finalize of the VOD that begins from now on: `ran` turns true when one starts, even if it has ended by the
 * time the caller looks. `stop()` when done. (A row read before the finalize wrote it still says recording.)
 */
function watchFinalize(vodId) {
    vodId = Number(vodId);
    const mark = { ran: false, stop: () => {
        const set = _watchers.get(vodId);
        if (set && set.delete(mark) && !set.size) _watchers.delete(vodId);
    } };
    if (!_watchers.has(vodId)) _watchers.set(vodId, new Set());
    _watchers.get(vodId).add(mark);
    return mark;
}

// Public shape of a vod row for API responses + events. { readiness: true } (API responses) adds the
// object's readiness levels (server/objects/readiness.js); event payloads leave them out.
// `hls` selects the playlist fields: undefined = discover
// them for this row (a single-item read), false = omit them (an event payload must never carry a signed
// URL into the outbox), an object = the answer the list route already batched (objects/hls.discoveryMany).
const pictureUrl = (...a) => require('../thumbnails/private-pictures').pictureUrl(...a);
async function vodPublic(vod, { readiness = false, revision = false, hls, counts = false, realFor = null } = {}) {
    if (!vod) return null;
    // The distinct-visitor count (how many different people looked) is the creator's number as much as the real
    // counts are: it is published only to a caller that may read this item's real numbers. The tenant routes cannot
    // name a creator, so the reader's answer there does not depend on one.
    const reader = typeof realFor === 'function' ? realFor : (counts === 'real' ? () => true : null);
    const mayReal = reader ? reader(null, { service: 'media', kind: 'vod', id: String(vod.id) }) : true;
    const out = {
        ...(mayReal ? { unique_views: vod.unique_views || 0 } : {}),

        id: vod.id,
        app_id: vod.app_id,
        // The id its watch page is addressed by (openvibe.video/watch?v=<watch_id>), minted by Media and fixed for the
        // row's life. A row that predates the ids has one filled here if the backfill has not reached it yet.
        watch_id: vod.watch_id || await require('../watch-ids').ensure('vod', vod.id),
        stream_id: vod.stream_id,
        managed_stream_id: vod.managed_stream_id || null,
        user_id: vod.user_id,
        title: vod.title,
        description: vod.description,
        status: db.vodStatus(vod),
        duration: vod.duration_seconds || 0,
        duration_seconds: vod.duration_seconds || 0,
        // Where the duration came from: probe (ffprobe), remux (packet timeline) or unknown (stored 0).
        duration_source: vod.duration_source || null,
        file_size: vod.file_size || 0,
        // Basename only (server paths stay private) — the inherited SPA derives
        // its /file/<name> playback URL from this.
        file_path: vod.file_path ? path.basename(vod.file_path) : null,
        // Absolute URLs — consumers on other origins (app SPAs) render these
        // directly; relative paths resolved against the app's origin and broke.
        playback_url: `${config.publicUrl}/v/${vod.id}`,
        // A private row's pictures are signed for the item's own answer (its route refuses strangers), never an event's.
        thumbnail_url: pictureUrl('vod', vod, _absUrl(vod.thumbnail_url), { hls }),
        // The hover preview (preview.make): 6 s muted MP4, with the WebM of the same moment beside it. Null until made.
        preview_url: pictureUrl('vod', vod, _absUrl(require('../thumbnails/preview-service').normalizePreviewUrl(vod.preview_url)), { hls }),
        preview_webm_url: pictureUrl('vod', vod, _absUrl(require('../thumbnails/preview-service').normalizePreviewUrl(vod.preview_webm_url)), { hls }),
        // No picture in the source (an audio-only browser broadcast, Media#240): one probe at finalize says so once.
        audio_only: !!vod.audio_only,
        // The video is black all the way (its picture job looked over the whole length): the card can say so. Only
        // while the picture is still that judged frame (thumbnail-service pictureDark).
        picture_dark: require('../thumbnails/thumbnail-service').pictureDark(vod),
        storage_provider: vod.storage_provider || 'local',
        visibility: vod.visibility || 'public',
        // The share.v1 audience, when the caller looked it up: `people` has no visibility column of its own
        // and is the one Live's Rundown needs to follow a recording shared with named people.
        audience: vod.audience || ({ public: 'public', unlisted: 'link', private: 'private' }[vod.visibility || (vod.is_public ? 'public' : 'private')] || 'private'),
        ...(vod.share_members ? { members: vod.share_members } : {}),
        // Kept alongside visibility — inherited SPA surfaces (manager badges,
        // visibility toggles) read the boolean, and omitting it rendered every
        // VOD as "Private" in the owner's manager.
        is_public: (vod.visibility || (vod.is_public ? 'public' : 'private')) === 'public',
        health_status: vod.health_status,
        clips_only: !!vod.clips_only,
        is_recording: !!vod.is_recording,
        ai_overview: vod.ai_overview || null,
        ai_analyzed_at: vod.ai_analyzed_at || null,
        view_count: vod.view_count || 0,
        created_at: vod.created_at,
        // L1 content labels: `{ labels, suggested }`, the shape common.content-labels@1. A suggestion is not applied.
        content_labels: labels.labelsOf(vod),
        meta: (() => { try { return JSON.parse(vod.meta_json || '{}'); } catch { return {}; } })(),
    };
    // The HLS master playlist of the VOD's object, when it has one (objects/hls.js): the same field and access rules as
    // GET /o/:id/download?format=json — unsigned for an open object, a signed playlist (+ hls_expires_at) for a private
    // or sandbox one. Absent with MEDIA_HLS_ENABLED off, before the object is ready, and until its timeline exists
    // (object.cmaf is queued for it, idempotently). Never throws.
    if (hls === undefined) Object.assign(out, await require('../objects/hls').discovery(vod.object_id) || {});
    else if (hls) Object.assign(out, hls);
    if (readiness) {
        // Detail reads (revision: true) load the canonical object once and share it with
        // readiness + the content revision; lists keep readiness only, no second lookup
        // per row and no revision field.
        const obj = revision && vod.object_id ? await objects().getObject(vod.object_id).catch(() => null) : undefined;
        out.readiness = await require('../objects/readiness').forRow(vod, obj);
        if (revision) {
            // Proof about the bytes actually served (#692): serving selects the on-disk
            // local copy whenever one exists, else presigns the canonical remote -- so
            // prove the candidates playback can actually serve: the canonical copy
            // itself (a pending remote can still be presigned), every present copy,
            // and any on-disk local file (served from disk even with no proving row).
            // The hash basis is also re-checked at read time (path, size, mtime): a
            // legacy basis without mtime certifies by path/size alone -- withhold.
            let servedProven = false;
            if (obj && obj.content_hash && obj.canonical_provider) {
                const locs = await objects().listLocations(obj.id).catch(() => []);
                const proven = (l) => !!l && l.state === 'present' && !!l.verified_at && l.checksum === obj.content_hash;
                const present = locs.filter(l => l.state === 'present');
                const canon = locs.find(l => l.provider === obj.canonical_provider && (obj.canonical_key == null || l.key === obj.canonical_key));
                servedProven = proven(canon) && present.every(proven);
                if (servedProven && vod.storage_key && vod.storage_provider && vod.storage_provider !== 'local'
                    && !(vod.storage_provider === obj.canonical_provider && vod.storage_key === obj.canonical_key)) {
                    // The row's own legacy copy: the placement resolver synthesizes it as
                    // present (servable) when its location is pending or has no row at
                    // all, so it must prove itself like every other selectable copy.
                    const legacy = locs.find(l => l.provider === vod.storage_provider && l.key === vod.storage_key);
                    if (!proven(legacy)) servedProven = false;
                }
                if (servedProven) {
                    const candidates = [require('./vod-storage').localPathForVod(vod), vod.file_path].filter(Boolean);
                    const onDisk = candidates.find(p => fs.existsSync(p));
                    if (onDisk && !proven(locs.find(l => l.provider === 'local' && l.key === path.resolve(onDisk)))) servedProven = false;
                }
                if (servedProven) {
                    const basis = (objects().parseJson(obj.metadata, {}) || {}).hash_basis;
                    if (basis && locs.some(l => l.provider === 'local' && l.state === 'present')) {
                        if (basis.mtime_ms == null) servedProven = false;
                        else {
                            try {
                                const st = fs.statSync(basis.key);
                                if (!st.isFile() || st.size !== Number(basis.size) || st.mtimeMs !== Number(basis.mtime_ms)) servedProven = false;
                            } catch { servedProven = false; }
                        }
                    }
                }
            }
            out.content_revision = servedProven ? objects().contentRevisionOf(obj) : null;
        }
    }
    // The one view store's numbers (server/views/unified.js): views, engaged viewers, preview share and live peak.
    // Off by default: an event payload (vod.ready) must not carry a number that is not its state change.
    // counts adds the public counts; counts.real is added only when the caller's reader says this item's real
    // numbers are theirs (server/views/real.js: the creator, an admin or a first-party service). A route passes
    // that reader; counts: 'real' is for an internal read whose caller has already been checked.
    if (counts) out.counts = await require('../views/unified').countsFor({ service: 'media', kind: 'vod', id: String(vod.id) },
        { realFor: typeof realFor === 'function' ? realFor : (counts === 'real' ? () => true : () => false) });
    return out;
}

// Re-encode the lossless master into the served WebM format. Heavy (a real
// transcode), so it only runs on the recovery path when the primary webm came
// out truncated.
function rebuildWebmFromMaster(masterPath, webmPath) {
    return new Promise((resolve) => {
        const tmp = webmPath + '.recover.webm';
        const args = ['-y', '-i', masterPath,
            '-c:v', 'libvpx', '-b:v', '1500k', '-crf', '20', '-deadline', 'good', '-cpu-used', '2',
            '-force_key_frames', 'expr:gte(t,n_forced*2)', '-g', '240',
            '-c:a', 'libvorbis', '-b:a', '128k', '-f', 'webm', tmp];
        let ff;
        try { ff = spawn('ffmpeg', args, { stdio: 'ignore' }); } catch { return resolve(false); }
        const to = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } }, 45 * 60 * 1000);
        ff.on('close', async (code) => {
            clearTimeout(to);
            try {
                if (code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 1024) {
                    await fs.promises.rename(tmp, webmPath);
                    return resolve(true);
                }
            } catch { /* fall through */ }
            await tools.removeFile(tmp);
            resolve(false);
        });
        ff.on('error', () => { clearTimeout(to); tools.removeFile(tmp).then(() => resolve(false)); });
    });
}

/**
 * The state change for a VOD outcome, the VOD's object and the event commit together
 * (announce around objects.withObject). `row()` gives the row the payload describes (read
 * inside the transaction). Returns the payload, or null when the transaction failed (then nothing
 * changed and nothing was announced). A deleted row's object is marked deleted by its trigger.
 */
async function _commitVodOutcome(vod, event, change, row = async () => await db.getVodById(vod.id)) {
    try {
        return (await announce(vod.app_id, event, { change: async () => await objects().withObject('vod', vod.id, change), payload: async () => await vodPublic(row(), { hls: false }) })).data;
    } catch (err) {
        console.error(`[VOD] vod ${vod.id}: ${event} not committed:`, err.message);
        return null;
    }
}

/**
 * Finalize a VOD recording. Returns the updated vod row (or null).
 * @param {number} vodId
 * @param {object} [opts]
 * @param {number} [opts.startTimeMs]  wall-clock recording start (for duration sanity)
 * @param {boolean} [opts.ffmpegCorrupted]  recorder flagged heavy corruption
 * @param {string} [opts.segmentPath]  trailing chunk segment not yet merged
 * @param {boolean} [opts.fromJob]  run by the vod.finalize job (which retries itself; queue no retry)
 */
async function finalizeVod(vodId, opts = {}) {
    vodId = Number(vodId);
    if (_finalizing.has(vodId)) return null;
    // Reserve before any await so an in-process parallel legacy finalize
    // cannot pass the same ownership check and enter remux with us.
    _finalizing.add(vodId);
    for (const mark of _watchers.get(vodId) || []) mark.ran = true;
    try {
        // Canonical live parts can be unknown in this process after a restart.
        // Legacy finalization must not stop, remux or publish an owned source.
        if (await require('../broadcasts/legacy-protection').isProtected(vodId)) return null;

        // If the recorder still holds this VOD open, stop it gracefully instead of
        // locking in a truncated duration — its exit handler re-finalizes.
        try {
            const recorder = require('./recorder');
            if (recorder.isRecording(vodId)) {
                console.log(`[VOD] finalize requested for vod ${vodId} while still recording — stopping gracefully first`);
                recorder.stopRecording(vodId);
                return null;
            }
        } catch { /* proceed */ }
        return await _doFinalize(vodId, opts);
    } catch (err) {
        // A finalize that throws leaves the recording unsettled: the vod.finalize job tries again.
        await _queueRetry(vodId, 'finalize_failed', opts);
        throw err;
    } finally {
        _finalizing.delete(vodId);
    }
}

/**
 * Queue a vod.finalize retry (server/jobs/vod-finalize.js; first attempt in 5 minutes), unless this
 * finalize IS that job (it retries itself with backoff).
 */
async function _queueRetry(vodId, reason, opts = {}) {
    if (opts.fromJob) return;
    try { await require('../jobs/vod-finalize').queueFinalize(vodId, reason, { runAfterS: 300 }); } catch { /* the orphan sweep and the reconcile job remain */ }
}

// Health issues finalize itself records when it cannot settle a recording. A later successful
// finalize (the vod.finalize retry job) lifts the quarantine they caused.
const FINALIZE_ISSUES = ['probe_failed', 'inflated_duration', 'stat_failed', 'finalize_failed', 'decode_failed', 'merge_failed'];

function _issuesOf(vod) {
    try { const v = JSON.parse(vod.health_issues_json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

/** Quarantined by finalize (not by the health job or an operator): a good finalize lifts it. */
function _finalizeQuarantined(vod) {
    return !!vod.quarantined_at && _issuesOf(vod).some(i => FINALIZE_ISSUES.includes(i));
}

async function _doFinalize(vodId, opts) {
    const vod = await db.getVodById(vodId);
    if (!vod) return null;
    const filePath = vod.file_path;
    // The recorder's own start time bounds the duration (a container claiming more than the
    // recorder ran is corrupt). An orphan has none: created_at is when the row was made, and
    // now - created_at says nothing about the footage, so it is never used.
    const wallClockSeconds = opts.startTimeMs ? Math.max(0, Math.round((Date.now() - opts.startTimeMs) / 1000)) : null;

    // Ephemeral clips-only recording: it existed only to serve live clips. Never
    // published — delete the file (+ any offloaded object) and its row.
    if (vod.clips_only) {
        await tools.removeFile(filePath);
        await tools.cleanupSeekableFile(filePath);
        await tools.removeFile(vod.master_file_path);
        try { if (vod.storage_provider && vod.storage_provider !== 'local') require('./vod-storage').deleteVodObjects(vod).catch(() => {}); } catch { /* */ }
        try { await db.run('DELETE FROM vods WHERE id = ?', [vodId]); } catch { /* */ }
        console.log(`[VOD] Discarded ephemeral clips-only recording (vod ${vodId})`);
        return null;
    }

    // A recording under a retention hold is never deleted here (the empty-row and zero-byte cases
    // below): it is settled as failed and quarantined instead, file and row kept.
    const keepHeld = async (status) => {
        console.warn(`[VOD] vod ${vodId}: ${status} recording under a retention hold — keeping its row and file, quarantined`);
        await _commitVodOutcome(vod, 'vod.failed', async () => await db.run(`UPDATE vods SET is_recording = 0, health_status = ?, health_issues_json = ?,
                quarantined_at = COALESCE(quarantined_at, datetime('now')), is_public = 0, last_health_scan_at = datetime('now') WHERE id = ?`,
        [status, JSON.stringify([status, held === 'unknown' ? 'retention_hold_unknown' : 'retention_hold']), vodId]));
        return null;
    };
    // A hold that could not be read counts as one: the row and file stay, for a person to look at.
    const held = await objects().isHeldRow(vod).catch((err) => { console.warn(`[VOD] vod ${vodId}: could not check for a hold (${err.message})`); return 'unknown'; });

    if (!filePath || !fs.existsSync(filePath)) {
        if (held) return await keepHeld('missing_file');
        // Not on this disk because the storage sweep moved it to B2/R2 (a recording waiting for its merge retry is not
        // moved, but one moved before that rule may be): that is media, not a recording that never got any. Nothing
        // to do here; the row stays.
        if (filePath && require('./vod-storage').isRemote(vod)) {
            console.warn(`[VOD] vod ${vodId}: the recording is on ${vod.storage_provider}, not this disk — left as it is`);
            return vod;
        }
        // No media was ever written (ingest started but produced nothing, or the
        // process died before ffmpeg opened the file). Nothing to review — delete
        // the row so a 0:00 ghost never reaches listings.
        // What was read above may be old: a first chunk that had already passed its checks commits its file after it
        // (another connection, another process). The row is locked and read again before it goes; one that has a
        // file now is a recording, not an empty row.
        let now = null;
        await _commitVodOutcome(vod, 'vod.failed', async () => {
            const row = await db.get('SELECT file_path, storage_provider FROM vods WHERE id = ? FOR UPDATE', [vodId]);
            if (row && (row.file_path !== vod.file_path || row.storage_provider !== vod.storage_provider
                || (row.file_path && fs.existsSync(row.file_path)))) {
                now = row;
                throw new Error('the row has a recording file now');
            }
            console.warn(`[VOD] vod ${vodId}: no recording file — deleting empty row`);
            await db.run('DELETE FROM vods WHERE id = ?', [vodId]);
        }, () => vod);
        if (!now) return null;
        // A session open here writes to it still: its own Stop finalizes it. Otherwise finalize what is there now (once).
        if (require('./chunk-sessions').sessions.has(vodId) || opts.reread) return await db.getVodById(vodId);
        console.warn(`[VOD] vod ${vodId}: a recording file was written while it was finalized — finalizing that`);
        return await _doFinalize(vodId, { ...opts, reread: true });
    }

    const issues = [];
    // Merge the waiting browser-chunk segments before remuxing, in recording order: the trailing segment the upload was
    // writing (opts.segmentPath) is one of them, and it goes after any earlier one that did not merge at its segment
    // switch, never before it. A segment that would not merge stays on the disk, and the ones after it wait behind it;
    // the pass is tried once more. A segment still there afterwards (or a directory that could not be read) means the
    // file is not the whole recording yet.
    const segment = opts.segmentPath && opts.segmentPath !== filePath ? opts.segmentPath : null;
    let waiting = await tools.mergePendingSegments(filePath);
    if (waiting > 0) waiting = await tools.mergePendingSegments(filePath);
    if (!waiting && segment && fs.existsSync(segment) && !(await tools.concatWebmFiles(filePath, segment))) waiting = 1;
    if (waiting > 0 || (segment && fs.existsSync(segment))) issues.push('merge_failed');

    // A recording that never received media (e.g. an RTP ingest that was
    // started and stopped without packets) leaves a zero-byte file. There is
    // nothing to review, so treat it like a missing file: report the failure and
    // delete the row and file — a 0:00 ghost must never reach listings. Not while a segment that did not merge is
    // still waiting: that is media, and the retry below may still merge it.
    if (tools.getFileSizeSafe(filePath) === 0 && !issues.includes('merge_failed')) {
        if (held) return await keepHeld('zero_byte');
        console.warn(`[VOD] vod ${vodId}: zero-byte recording — deleting empty recording`);
        await tools.removeFile(filePath);
        await tools.cleanupSeekableFile(filePath);
        await tools.removeFile(vod.master_file_path);
        await _commitVodOutcome(vod, 'vod.failed', async () => await db.run('DELETE FROM vods WHERE id = ?', [vodId]),
            () => ({ ...vod, health_status: 'zero_byte', is_public: 0 }));
        return null;
    }

    // The live seekable copy is no longer needed: drop it (and stop a live pass still writing one)
    // before the final remux, whose own copy of the recording needs that room on the disk.
    await tools.cleanupSeekableFile(filePath);
    require('./fmp4-index').forget(filePath);   // the DVR playlist's index: the remux below rewrites the file

    // Remux for proper seeking support (fast copy-mode, no re-encode). Its last packet time is a
    // measurement of the file (source 'remux'); a failed remux measures nothing.
    const remux = await tools.remuxForSeekingDetailed(filePath);
    if (!remux.ok && remux.error !== 'unsupported container') issues.push('remux_failed');

    // The duration is what the file says: ffprobe's, else the packets' (a stream-copy pass when the
    // remux gave none), never the wall clock. Nothing measurable: 0 and needs_review.
    const measure = async (p, remuxS) => {
        const probe = await tools.probeDuration(p);
        let packets = remuxS || 0;
        if (!packets && !(probe.seconds > 0)) packets = (await tools.streamCopyDuration(p)).seconds;
        return { probe, choice: tools.chooseDuration({ probeS: probe.seconds, remuxS: packets, wallS: wallClockSeconds }) };
    };
    let { probe, choice } = await measure(filePath, remux.ok ? remux.seconds : 0);
    let durationSeconds = choice.seconds;
    let probeFormatJson = JSON.stringify(probe.format || {});
    if (!probe.ok) console.warn(`[VOD] ffprobe failed for vod ${vodId}: ${probe.error}`);

    // ── Recover from the lossless master if the served webm came out truncated ──
    // Only WebM recordings have a separate lossless master; an RTMP/H.264 MP4 is
    // ITSELF a lossless stream-copy, so the .webm regex must NOT fall through.
    const masterPath = filePath.endsWith('.webm')
        ? (vod.master_file_path || filePath.replace(/\.webm$/, '.master.mkv'))
        : null;
    let masterDur = 0;
    if (masterPath && fs.existsSync(masterPath)) {
        try { const mi = await tools.probeDuration(masterPath); masterDur = mi.seconds || 0; } catch { /* */ }
        if (masterDur > 0 && masterDur > durationSeconds + 15 && masterDur > durationSeconds * 1.15) {
            console.warn(`[VOD] vod ${vodId}: webm ${durationSeconds}s is short vs master ${masterDur}s — rebuilding webm from master`);
            const ok = await rebuildWebmFromMaster(masterPath, filePath);
            if (ok) {
                let again = { ok: false, seconds: 0 };
                try { again = await tools.remuxForSeekingDetailed(filePath); await tools.cleanupSeekableFile(filePath); } catch { /* */ }
                const rebuilt = await measure(filePath, again.ok ? again.seconds : 0);
                if (rebuilt.choice.seconds > durationSeconds) {
                    ({ probe, choice } = rebuilt);
                    durationSeconds = choice.seconds;
                    probeFormatJson = JSON.stringify(probe.format || {});
                }
                console.log(`[VOD] vod ${vodId}: recovered from master, ${durationSeconds}s`);
            } else {
                console.warn(`[VOD] vod ${vodId}: master recovery failed — keeping master for manual recovery`);
            }
        }
    }

    for (const i of choice.issues) if (!issues.includes(i)) issues.push(i);
    const durationSource = choice.source;
    const stored = Math.round(durationSeconds);
    const measured = durationSeconds > 0 ? durationSeconds : 0;

    if (opts.ffmpegCorrupted) {
        console.warn(`[VOD] Finalized VOD ${vodId} marked corrupt by FFmpeg diagnostics; quarantining without deletion`);
        await _commitVodOutcome(vod, 'vod.failed', async () => await db.run(`UPDATE vods SET is_recording = 0, duration_seconds = ?, duration_source = ?, health_status = ?, health_issues_json = ?, probe_duration_seconds = ?, probe_format_json = ?, last_health_scan_at = datetime('now'), quarantined_at = datetime('now'), is_public = 0 WHERE id = ?`,
            [stored, durationSource, 'corrupt', JSON.stringify(['ffmpeg-corruption-detected', ...issues]), measured, probeFormatJson, vodId]));
        return await db.getVodById(vodId);
    }

    // Nothing measurable (ffprobe and the packet pass both failed, or every value is impossible):
    // the stored duration is 0 and the recording waits for review, hidden. Never the wall clock.
    if (durationSource === 'unknown') {
        console.warn(`[VOD] vod ${vodId}: no measurable duration (${issues.join(', ')}) — stored 0, needs_review`);
        await _commitVodOutcome(vod, 'vod.failed', async () => await db.run(`UPDATE vods SET is_recording = 0, duration_seconds = 0, duration_source = 'unknown', health_status = 'needs_review', health_issues_json = ?, probe_duration_seconds = 0, probe_format_json = ?, last_health_scan_at = datetime('now'), quarantined_at = datetime('now'), is_public = 0 WHERE id = ?`,
            [JSON.stringify(issues), probeFormatJson, vodId]));
        await _queueRetry(vodId, issues.includes('probe_failed') ? 'probe_failed' : 'inflated_duration', opts);
        return await db.getVodById(vodId);
    }

    // A chunk segment that would not merge is still on the disk, so the file is not the whole recording: it is not
    // published as ready. It keeps the duration measured from what did merge (never the wall clock), waits hidden in
    // needs_review, and the vod.finalize job merges again (the segments stay for it). A later good finalize lifts it.
    if (issues.includes('merge_failed')) {
        console.warn(`[VOD] vod ${vodId}: a chunk segment did not merge — ${stored}s (${durationSource}) measured so far, needs_review until a retry merges it`);
        await _commitVodOutcome(vod, 'vod.failed', async () => await db.run(`UPDATE vods SET is_recording = 0, duration_seconds = ?, duration_source = ?, health_status = 'needs_review', health_issues_json = ?, probe_duration_seconds = ?, probe_format_json = ?, last_health_scan_at = datetime('now'), quarantined_at = COALESCE(quarantined_at, datetime('now')), is_public = 0 WHERE id = ?`,
            [stored, durationSource, JSON.stringify(issues), measured, probeFormatJson, vodId]));
        await _queueRetry(vodId, 'merge_failed', opts);
        return await db.getVodById(vodId);
    }

    // Very short recordings are quarantined for review instead of deleted.
    const MIN_VOD_SECONDS = parseInt(process.env.MIN_VOD_SECONDS || '2', 10);
    if (durationSeconds < MIN_VOD_SECONDS) {
        console.log(`[VOD] Quarantining short vod ${vodId}: duration ${durationSeconds}s`);
        await _commitVodOutcome(vod, 'vod.failed', async () => await db.run(`UPDATE vods SET is_recording = 0, duration_seconds = ?, duration_source = ?, health_status = ?, health_issues_json = ?, probe_duration_seconds = ?, probe_format_json = ?, last_health_scan_at = datetime('now'), quarantined_at = datetime('now'), is_public = 0 WHERE id = ?`,
            [stored, durationSource, 'needs_review', JSON.stringify(['short_duration', ...issues]), measured, probeFormatJson, vodId]));
        return await db.getVodById(vodId);
    }

    // ── Does it decode? ──
    // A stream copy can carry a truncated access unit (a lost RTP fragment): ffmpeg's muxer writes it without decoding,
    // ffprobe sees a healthy file, and Chrome stops the whole playback on the first bad frame (VODs 6297/6298,
    // 2026-11-10). Decode the opening seconds before the ready transition. A recording that fails is marked
    // needs_repair and hidden; the health job re-encodes it (server/vod/vod-repair.js), lifts the quarantine and
    // re-cuts its timeline. Failure here is never fatal to the bytes: the file stays for that repair.
    // A check that could not run proves nothing: it is not a pass (the master below stays for the health job).
    let decode = { ok: false };
    try { decode = await require('./decode-check').scan(filePath); }
    catch (err) { console.warn(`[VOD] vod ${vodId}: decode check could not run (${err.message})`); }
    if (decode.fault) {
        console.warn(`[VOD] vod ${vodId}: first ${decode.seconds}s do not decode (${decode.errors[0] || `exit ${decode.code}${decode.timedOut ? ', timed out' : ''}`}) — needs_repair`);
        await _commitVodOutcome(vod, 'vod.failed', async () => await db.run(`UPDATE vods SET is_recording = 0, duration_seconds = ?, duration_source = ?, health_status = 'needs_repair', health_issues_json = ?, probe_duration_seconds = ?, probe_format_json = ?, last_health_scan_at = datetime('now'), quarantined_at = datetime('now'), is_public = 0 WHERE id = ?`,
            [stored, durationSource, JSON.stringify(['decode_failed', ...issues]), measured, probeFormatJson, vodId]));
        return await db.getVodById(vodId);
    }

    let stat;
    try {
        stat = fs.statSync(filePath);
    } catch (err) {
        // The file vanished between the probe and here. Record it (no wall-clock duration left
        // behind by the live updates) and leave it for review.
        console.error(`[VOD] Failed to stat finalized VOD ${vodId}:`, err.message);
        await objects().withObject('vod', vodId, async () => await db.run(`UPDATE vods SET is_recording = 0, duration_seconds = 0, duration_source = 'unknown', health_status = 'needs_review',
                health_issues_json = ?, last_health_scan_at = datetime('now') WHERE id = ?`, [JSON.stringify(['stat_failed', ...issues]), vodId]));
        await _queueRetry(vodId, 'stat_failed', opts);
        return null;
    }
    // The lossless .master.mkv archive is the crash-repair copy. Delete it ONLY on positive evidence
    // (server/vod/master-retention.js): the master was measured, the served webm is as long, it decoded, finalize
    // noted nothing and no hold applies. Otherwise KEEP it; the health job's clean scan asks again later.
    if (masterPath) {
        try {
            if (fs.existsSync(masterPath)) {
                const v = await require('./master-retention').verdict(await db.getVodById(vodId) || vod,
                    { masterPath, masterSeconds: masterDur, servedSeconds: durationSeconds, issues, decodeOk: !!decode.ok });
                if (v.remove) {
                    await fs.promises.unlink(masterPath);
                    console.log(`[VOD] Removed master archive for vod ${vodId} (${path.basename(masterPath)}, ${v.reason})`);
                    await db.run('UPDATE vods SET master_file_path = NULL WHERE id = ?', [vodId]);   // not projected: no object change
                } else {
                    console.warn(`[VOD] vod ${vodId}: KEEPING master (${v.reason}; webm ${durationSeconds}s, master ${masterDur}s)`);
                }
            } else {
                await db.run('UPDATE vods SET master_file_path = NULL WHERE id = ?', [vodId]);
            }
        } catch (e) {
            console.warn(`[VOD] Master cleanup failed for vod ${vodId}:`, e.message);
        }
    }

    // The streams ffprobe saw: an audio-only recording has no video stream and gets an avatar card, not a frame.
    const audioOnly = !!(probe.ok && Array.isArray(probe.streams) && probe.streams.length > 0
        && !probe.streams.some((s) => s.codec_type === 'video'));
    // Thumbnail BEFORE the ready commit, so the vod.ready payload has it (failure is non-fatal).
    // The row is still is_recording = 1 here, so ask for the 10%-in frame, not the live edge.
    try {
        const thumbService = require('../thumbnails/thumbnail-service');
        await thumbService.generateVodThumbnail(vodId, filePath, { liveEdge: false, audioOnly });
    } catch (err) {
        console.warn(`[VOD] Thumbnail generation failed for vod ${vodId}:`, err.message);
    }

    // A quarantine an earlier finalize attempt left (nothing measurable then) is lifted: the
    // recording is back to the visibility its owner chose.
    const lift = _finalizeQuarantined(await db.getVodById(vodId) || vod);

    // The ready transition, the VOD's object and the vod.ready event commit together.
    // A failed commit throws, as the plain UPDATE did before.
    await announce(vod.app_id, 'vod.ready', {
        change: async () => await objects().withObject('vod', vodId, async () => await db.run(`UPDATE vods SET is_recording = 0, duration_seconds = ?, duration_source = ?, file_size = ?, probe_duration_seconds = ?, probe_format_json = ?, health_status = ?, health_issues_json = ?, audio_only = ?${lift ? ", quarantined_at = NULL, is_public = CASE WHEN COALESCE(visibility, 'public') = 'public' THEN 1 ELSE 0 END" : ''} WHERE id = ?`,
            [stored, durationSource, stat.size, measured, probeFormatJson, 'ok', JSON.stringify(issues), audioOnly ? 1 : 0, vodId])),
        payload: async () => await vodPublic(await db.getVodById(vodId), { hls: false }),
    });
    const ready = await db.getVodById(vodId);
    // The hover preview waits in the queue behind the row's own finalize; a preview is an extra, never a failure.
    try { require('../jobs/preview').queuePreview(vod.app_id, 'vod', vodId).catch(() => {}); } catch { /* jobs off */ }
    // Segment-native video (MEDIA_HLS_ENABLED): the finished recording's timeline is cut by object.cmaf. A queue error
    // never fails the finalize; GET …/download?format=json queues it again on the first request.
    try {
        if (ready && ready.object_id) await require('../objects/timeline-queue').queueCmaf(vod.app_id, ready.object_id);
    } catch (err) {
        // A full heavy lane is said once (jobs/work-machine.js), not per recording.
        if (!require('../jobs/queue').isFull(err)) console.warn(`[VOD] Timeline queue failed for vod ${vodId}:`, err.message);
    }
    // Its enrichment (the seek sprite) is queued now, not on the timed run (MEDIA_ENRICH_ON_READY; never fails the finalize).
    try {
        if (ready && ready.object_id) await require('../jobs/enrich-backfill').queueReady(ready.object_id);
    } catch (err) {
        if (!require('../jobs/queue').isFull(err)) console.warn(`[VOD] Enrichment queue failed for vod ${vodId}:`, err.message);
    }
    // The recording is finished (and, when it is public and not a sandbox's, indexable): tell the
    // engines about its watch page and the sitemap (server/indexnow-notify.js).
    await require('../indexnow-notify').pingWatch('vod', ready);
    console.log(`[VOD] Finalized: vod ${vodId}, ${stored}s (${durationSource}), ${(stat.size / 1024 / 1024).toFixed(1)}MB`);
    return ready;
}

module.exports = { finalizeVod, isFinalizing, watchFinalize, vodPublic, rebuildWebmFromMaster, _absUrl, FINALIZE_ISSUES };
