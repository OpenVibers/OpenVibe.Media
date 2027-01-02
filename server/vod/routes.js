/**
 * OpenVibe.Media — VOD API routes (mounted at /api/v1/:app/vods)
 *
 * POST   /                       create VOD               → { id }
 * POST   /:id/ingest/rtmp        { rtmp_url }             → 202 (ffmpeg pulls it)
 * POST   /:id/ingest/mpegts      { url, audio_url? }      → 202 (Media pulls the MPEG-TS, ffmpeg encodes H.264/AAC)
 * POST   /:id/ingest/rtp/start   { video, audio }         → { videoPort, audioPort }
 * POST   /:id/ingest/rtp/stop    finalize RTP recording   → 200
 * GET    /:id/ingest             is this process recording it now → { recording, row_recording, kind, … }
 * POST   /:id/chunks             multipart chunk append (user JWT ok)
 * POST   /:id/complete           finalize chunked upload
 * POST   /:id/finalize           close recording, kick off thumbnail+probe
 * POST   /:id/sprite             the app's own stills as the hover pictures (multipart layout + sheet; ./stills-sprite.js)
 * GET    /:id                    VOD meta
 * GET    /                       list (?limit&offset&user_id&stream_id)
 * PUT    /:id                    update title/description/visibility
 * GET    /:id/deletion-preview   what a delete would remove, block or leave (reads only; ./deletion-preview.js)
 * DELETE /:id                    delete everywhere (local + B2 + R2); also_delete [clips|clip:<id>|transcript|analysis|thumbnails]
 *                                removes only the related items the owner chose (related-delete.js) → { related }
 */
'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db/database');
const config = require('../config');
const recorder = require('./recorder');
const chunkSessions = require('./chunk-sessions');
const tools = require('./media-tools');
const { finalizeVod, vodPublic } = require('./finalize');
const { tenantAuth, tenantCors } = require('../auth');
const cache = require('openvibe-shared/cache-policy');
const objects = require('../objects/model');
const labels = require('../labels');

const router = express.Router({ mergeParams: true });
router.use(tenantCors);

/** The sharing handle the app mounted (server/sharing.js), or null in a bare test app. */
const sharingOf = (req) => (req.app && req.app.locals ? req.app.locals.sharing : null);
/** The people on a Specific-people item's list, as canonical subject ids. */
async function membersOf(kind, id) {
    try {
        const rows = await require('../db/database').all(
            `SELECT subject->>'id' AS id FROM share_members WHERE service = 'media' AND kind = ? AND resource_id = ? AND (expires_at IS NULL OR expires_at > NOW())`,
            [kind, String(id)]);
        return rows.map((r) => r.id).filter(Boolean);
    } catch { return []; }
}

// ── Chunk upload storage (browser MediaRecorder chunks) ──────
const VOD_MIME_TO_EXT = { 'video/webm': '.webm', 'video/mp4': '.mp4', 'video/x-matroska': '.mkv', 'video/ogg': '.ogg' };

/** Strip codec params from MIME types like "video/webm;codecs=vp9,opus" → "video/webm" */
function baseMediaType(mime) {
    return (mime || '').split(';')[0].trim().toLowerCase();
}

const chunkStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        const vodDir = path.resolve(config.vod.path);
        if (!fs.existsSync(vodDir)) fs.mkdirSync(vodDir, { recursive: true });
        cb(null, vodDir);
    },
    filename: (req, file, cb) => {
        const ext = VOD_MIME_TO_EXT[baseMediaType(file.mimetype)] || '.webm';
        cb(null, `chunk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
    },
});
const chunkUpload = multer({
    storage: chunkStorage,
    limits: { fileSize: config.vod.maxSizeMb * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const base = baseMediaType(file.mimetype);
        if (VOD_MIME_TO_EXT[base] || base === 'application/octet-stream' || base === '' || base.startsWith('video/')) cb(null, true);
        else cb(new Error('Only video chunks are allowed'));
    },
});

// Active chunked uploads live in ./chunk-sessions so /api/ready can count them. A session is rebuilt
// from the DB row if the server restarted mid-upload.
const activeChunkUploads = chunkSessions.sessions;

/** Private, including legacy rows that have no visibility and is_public = 0. */
function _isPrivate(row) {
    return (row.visibility || (row.is_public ? 'public' : 'private')) === 'private';
}

async function _getVodScoped(req, res) {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) { res.status(404).json({ error: 'VOD not found' }); return null; }
    const vod = await db.getVodById(id, req.appId);
    if (!vod) { res.status(404).json({ error: 'VOD not found' }); return null; }
    return vod;
}

/**
 * The VOD a write names (ingest, chunks, finalize, update, delete). The app key alone is trusted: it
 * proxies server-side and owns its app-local user-id space (Live does). A call acting for one of its
 * users (X-OV-User-Id) writes only that user's own VODs: someone else's private one answers exactly
 * as a missing one would, anything else 403.
 */
async function _getVodForWrite(req, res) {
    const vod = await _getVodScoped(req, res);
    if (!vod || req.authType !== 'user') return vod;
    if (vod.user_id != null && String(vod.user_id) === String(req.userId)) return vod;
    if (_isPrivate(vod)) res.status(404).json({ error: 'VOD not found' });
    else res.status(403).json({ error: 'Not your VOD' });
    return null;
}

// ── Create VOD ───────────────────────────────────────────────
// A visibility is one of three words; anything else (an audience word, a typo) is refused before a row is written.
const VISIBILITY_WORDS = 'visibility must be public, unlisted or private';
router.post('/', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const { title, stream_id, stream_key, managed_stream_id, user_id, meta, visibility, clips_only } = req.body || {};
        if (visibility != null && !db.isVisibility(visibility)) return res.status(400).json({ error: VISIBILITY_WORDS, code: 'media.vod.invalid_visibility' });
        const result = await db.createVod({
            app_id: req.appId,
            stream_id: stream_id != null ? parseInt(stream_id, 10) || null : null,
            stream_key: stream_key || null,
            managed_stream_id: managed_stream_id != null ? parseInt(managed_stream_id, 10) || null : null,
            user_id: user_id != null ? user_id : null,
            title: (title || 'Recording').toString().slice(0, 300),
            meta,
            visibility: visibility || null,
            clips_only: !!clips_only,
        });   // the row (visibility and clips_only included) and its object in one transaction
        const id = result.lastInsertRowid;
        const sharing = sharingOf(req);
        if (sharing) {
            await sharing.register('vod', id, visibility || 'public').catch((err) => console.warn('[VOD] share row not registered:', err.message));
        }
        res.status(201).json({ id });
    } catch (err) {
        console.error('[VOD] Create error:', err.message);
        res.status(500).json({ error: 'Failed to create VOD' });
    }
});

// ── RTMP ingest ──────────────────────────────────────────────
router.post('/:id/ingest/rtmp', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) return;
        const why = _chunkRefusal(vod.id, vod);
        if (why) return res.status(409).json({ error: why });
        const result = await recorder.startRtmp(vod, req.body?.rtmp_url);
        if (!result.ok) return res.status(result.status || 409).json({ error: result.error });
        res.status(202).json({ id: vod.id, status: 'recording' });
    } catch (err) {
        console.error('[VOD] RTMP ingest error:', err.message);
        res.status(500).json({ error: 'Failed to start RTMP ingest' });
    }
});

// ── MPEG-TS ingest (JSMPEG) ──────────────────────────────────
router.post('/:id/ingest/mpegts', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) return;
        const why = _chunkRefusal(vod.id, vod);
        if (why) return res.status(409).json({ error: why });
        const result = await recorder.startMpegts(vod, req.body?.url, req.body?.audio_url);
        if (!result.ok) return res.status(result.status || 409).json({ error: result.error });
        res.status(202).json({ id: vod.id, status: 'recording' });
    } catch (err) {
        console.error('[VOD] MPEG-TS ingest error:', err.message);
        res.status(500).json({ error: 'Failed to start MPEG-TS ingest' });
    }
});

// ── Ingest status ────────────────────────────────────────────
// Whether this process is recording the VOD right now. A restart ends every ingest (its ffmpeg goes with the old
// process) while the row keeps is_recording = 1 until the orphan sweep finalizes it minutes later; an app that asks
// here (OpenVibe.Live's recorder, every 15 s while a stream records) resumes in a new part at once instead of losing
// those minutes. `bytes` and `file_age_ms` say whether the file is still growing.
router.get('/:id/ingest', tenantAuth({ verb: 'read' }), async (req, res) => {
    try {
        const vod = await _getVodScoped(req, res);
        if (!vod) return;
        // Until authoritative recorder RPC is wired, these rows cannot
        // prove inactivity from this web process's local map.
        if (await require('../broadcasts/legacy-protection').isProtected(vod.id)) {
            return res.set('Cache-Control', 'no-store').status(503).json({ error: 'Recording status is unknown' });
        }
        const rec = recorder.activeRecordings.get(Number(vod.id)) || null;
        let bytes = null, fileAgeMs = null;
        const file = (rec && rec.filePath) || vod.file_path || null;
        if (file) { try { const st = fs.statSync(file); bytes = st.size; fileAgeMs = Math.max(0, Date.now() - st.mtimeMs); } catch { /* not on disk */ } }
        res.set('Cache-Control', 'no-store').json({
            id: vod.id,
            recording: !!rec,
            row_recording: !!vod.is_recording,
            kind: rec ? (rec.protocol || rec.kind || null) : null,
            since: rec ? new Date(rec.startTime).toISOString() : null,
            bytes, file_age_ms: fileAgeMs,
        });
    } catch (err) {
        console.error('[VOD] Ingest status error:', err.message);
        res.status(500).json({ error: 'Failed to read the ingest status' });
    }
});

// ── RTP ingest ───────────────────────────────────────────────
router.post('/:id/ingest/rtp/start', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) return;
        const why = _chunkRefusal(vod.id, vod);
        if (why) return res.status(409).json({ error: why });
        const { video, audio } = req.body || {};
        const result = await recorder.startRtp(vod, video, audio);
        if (!result.ok) return res.status(409).json({ error: result.error });
        res.json({ videoPort: result.videoPort, audioPort: result.audioPort || null });
    } catch (err) {
        console.error('[VOD] RTP start error:', err.message);
        res.status(500).json({ error: 'Failed to start RTP ingest' });
    }
});

router.post('/:id/ingest/rtp/stop', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) return;
        const stopped = recorder.stopRecording(vod.id);
        if (!stopped && !vod.is_recording) return res.status(409).json({ error: 'VOD is not recording' });
        // Finalization runs from the ffmpeg exit handler.
        res.json({ id: vod.id, status: 'finalizing' });
    } catch (err) {
        console.error('[VOD] RTP stop error:', err.message);
        res.status(500).json({ error: 'Failed to stop RTP ingest' });
    }
});

// ── Chunked upload (browser MediaRecorder; user JWT ok) ──────
/**
 * Why a new ingest or a chunk with no open session may not be written, or null. A finalize of it is running, or the recording is
 * finished: appending would change a published file and its length. A recording that waits for its finalize retry
 * (jobs/vod-finalize.js needsFinalize) still takes a late chunk; that retry waits for it. No `row`: finalize
 * only (the caller answers a row that is gone as a missing VOD).
 */
function _chunkRefusal(vodId, row) {
    if (require('./finalize').isFinalizing(vodId)) return 'VOD is being finalized';
    if (!row) return null;
    if (row.file_path && !row.is_recording && !require('../jobs/vod-finalize').needsFinalize(row)) return 'VOD is already finished';
    return null;
}

// The millisecond stamp a new chunked recording's file is named by, never one this process gave before: two first
// chunks of a VOD in the same millisecond would otherwise name the same file (vod-<app>-<id>-<ms><ext>, the shape
// recording-cleanup.js and orphans-report.js read).
let _lastFileStamp = 0;
/** Copy `src` to a new VOD file that did not exist before (never over another's); its path. */
function _newVodFile(src, appId, vodId, ext) {
    for (let tries = 0; ; tries++) {
        _lastFileStamp = Math.max(Date.now(), _lastFileStamp + 1);
        const p = path.resolve(config.vod.path, `vod-${appId}-${vodId}-${_lastFileStamp}${ext}`);
        try { fs.copyFileSync(src, p, fs.constants.COPYFILE_EXCL); return p; } catch (err) {
            if (err.code !== 'EEXIST' || tries >= 100) throw err;   // taken (a recorder of it, another process): the next
        }
    }
}

// Chunk writers of one VOD take turns, each through its commit or its undo (vodId → the last one's turn). An opener
// shows its session before it commits (finalize and the idle checks see the upload); a chunk that appended to it
// then would lose its bytes to the opener's undo, which truncates the file to its length before the opener wrote.
// Stop (/complete, /finalize) takes a turn too, so it never takes an opener's session or reads the row before the
// opener's commit or undo.
const _chunkTurns = new Map();
/** Run `fn` when every earlier chunk writer of the VOD in this process has finished. */
async function _chunkTurn(vodId, fn) {
    const before = _chunkTurns.get(vodId) || Promise.resolve();
    let done;
    const turn = before.then(() => new Promise((r) => { done = r; }));
    _chunkTurns.set(vodId, turn);
    await before;
    try { return await fn(); } finally {
        done();
        if (_chunkTurns.get(vodId) === turn) _chunkTurns.delete(vodId);
    }
}

router.post('/:id/chunks', tenantAuth({ verb: 'write', allowUser: true }), chunkUpload.single('chunk'), async (req, res) => {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) { if (req.file) tools.cleanupTempFile(req.file.path); return; }
        if (!req.file) return res.status(400).json({ error: 'No chunk data' });
        const segmentId = Math.max(1, parseInt(req.body?.segmentId || req.query.segmentId || '1', 10) || 1);

        let rec = activeChunkUploads.get(vod.id);
        if (!rec) {
            // No session here: a new recording, a resume after a restart, or a retried chunk that came after Stop.
            // Read the row again after checking for a finalize, so a finalize that ended meanwhile is seen.
            // A finalize that began during the read (and may have ended) wrote after it: what the read says is stale.
            const busy = _chunkRefusal(vod.id);
            const watch = require('./finalize').watchFinalize(vod.id);
            let now = null;
            try { if (!busy) now = await db.getVodById(vod.id, req.appId); } finally { watch.stop(); }
            rec = activeChunkUploads.get(vod.id);
            const why = busy || (!rec && (watch.ran ? 'VOD is being finalized' : _chunkRefusal(vod.id, now)));
            if (!why && !rec && !now) {
                tools.cleanupTempFile(req.file.path);
                return res.status(404).json({ error: 'VOD not found' });
            }
            if (why) {
                tools.cleanupTempFile(req.file.path);
                return res.status(409).json({ error: why, code: 'media.vod.not_recording' });
            }
        }
        // From here one chunk writer of this VOD at a time. The session is read again: one found above may be an
        // opener's that has been undone since, and one opened since is committed now.
        return await _chunkTurn(vod.id, async () => await _writeChunk(req, res, vod, segmentId));
    } catch (err) {
        console.error('[VOD] Chunk upload error:', err.message);
        if (req.file) tools.cleanupTempFile(req.file.path);
        res.status(500).json({ error: 'Failed to save chunk' });
    }
});

/** Write one chunk of `vod` (its turn, see _chunkTurn): open the session, or append to the open one. */
async function _writeChunk(req, res, vod, segmentId) {
    try {
        let rec = activeChunkUploads.get(vod.id);
        if (!rec) {
            // This chunk opens the session: a resume against the existing file (the server restarted mid-upload) or
            // the first chunk. The row is locked from here through the write and its update, so a delete waits for
            // them; one that came after the read above leaves no row here (404, nothing written). What is written
            // goes by this locked row, not the one read before.
            const ext = VOD_MIME_TO_EXT[baseMediaType(req.file.mimetype)] || '.webm';
            // The session is opened before the commit (finalize and the idle checks see the upload); no other chunk
            // of this VOD writes until this one has committed or undone (_chunkTurn). A failed write takes the
            // session back, and the bytes with it. A retried transaction writes once. Only a file this request made
            // is removed: a chunk that finds another's session leaves that one's file alone.
            let resumed = null;   // { path, before }: the file appended to, and its length before
            let made = null;      // the new file this attempt made
            let opened = null;
            const undo = () => {
                if (opened && activeChunkUploads.get(vod.id) === opened) activeChunkUploads.delete(vod.id);
                opened = null;
                if (resumed) { try { fs.truncateSync(resumed.path, resumed.before); } catch { /* */ } }
                resumed = null;
                if (made) tools.cleanupTempFile(made);
                made = null;
            };
            let out;
            try {
                out = await objects.withObject('vod', (o) => (o.wrote ? vod.id : null), async () => {
                    undo();
                    const row = await db.get('SELECT * FROM vods WHERE id = ? AND app_id = ? FOR UPDATE', [vod.id, req.appId]);
                    if (!row) return { gone: true };
                    const why = _chunkRefusal(vod.id, row);
                    if (why) return { why };
                    const open = activeChunkUploads.get(vod.id);
                    if (open) return { rec: open };   // another chunk opened it while this one waited for the row
                    if (row.file_path && fs.existsSync(row.file_path)) {
                        resumed = { path: row.file_path, before: fs.statSync(row.file_path).size };
                        fs.appendFileSync(row.file_path, fs.readFileSync(req.file.path));
                        opened = {
                            filePath: row.file_path,
                            startTime: new Date(String(row.created_at).replace(' ', 'T') + 'Z').getTime(),
                            chunkCount: 1,
                            currentSegmentId: segmentId,
                            currentSegmentPath: row.file_path,
                        };
                        activeChunkUploads.set(vod.id, opened);
                        const elapsed = Math.round((Date.now() - opened.startTime) / 1000);
                        await db.run('UPDATE vods SET file_size = ?, duration_seconds = ? WHERE id = ?', [tools.getFileSizeSafe(row.file_path), elapsed, vod.id]);
                        return { wrote: true, chunkIndex: 1, status: 'appended' };
                    }
                    // First chunk — establish the VOD file (contains the WebM header).
                    made = _newVodFile(req.file.path, req.appId, vod.id, ext);
                    opened = { filePath: made, startTime: Date.now(), chunkCount: 1, currentSegmentId: segmentId, currentSegmentPath: made };
                    activeChunkUploads.set(vod.id, opened);
                    await db.run('UPDATE vods SET file_path = ?, file_size = ?, is_recording = 1 WHERE id = ?', [made, fs.statSync(made).size, vod.id]);
                    return { wrote: true, chunkIndex: 0, status: 'created' };
                });
            } catch (err) {
                undo();
                throw err;
            }
            if (!out.rec) tools.cleanupTempFile(req.file.path);
            if (out.gone) return res.status(404).json({ error: 'VOD not found' });
            if (out.why) return res.status(409).json({ error: out.why, code: 'media.vod.not_recording' });
            if (out.wrote) {
                chunkSessions.markChunk(opened);
                if (out.status === 'created') console.log(`[VOD] Chunked recording started: vod ${vod.id} (${req.appId})`);
                return res.json({ vodId: vod.id, chunkIndex: out.chunkIndex, status: out.status });
            }
            rec = out.rec;
        }

        if (rec.currentSegmentId !== segmentId) {
            // New MediaRecorder segment (fresh WebM header) — buffer separately,
            // concat into the base file (ffmpeg concat demuxer) between segments. Every waiting segment, in recording
            // order: one that did not merge at an earlier switch goes first, and none is appended past one that still
            // does not merge (they wait for the next switch or finalize).
            if (rec.currentSegmentPath && rec.currentSegmentPath !== rec.filePath) {
                await tools.mergePendingSegments(rec.filePath);
            }
            rec.currentSegmentId = segmentId;
            rec.currentSegmentPath = tools.makeSegmentPath(rec.filePath, segmentId);
            fs.copyFileSync(req.file.path, rec.currentSegmentPath);
            tools.cleanupTempFile(req.file.path);
            rec.chunkCount++;
        } else {
            // Append chunk to the current file/segment
            const targetPath = rec.currentSegmentPath || rec.filePath;
            const chunkData = fs.readFileSync(req.file.path);
            fs.appendFileSync(targetPath, chunkData);
            tools.cleanupTempFile(req.file.path);
            rec.chunkCount++;
        }
        chunkSessions.markChunk(rec);

        // Update file size and duration estimate in DB
        const size = tools.getFileSizeSafe(rec.filePath)
            + (rec.currentSegmentPath && rec.currentSegmentPath !== rec.filePath ? tools.getFileSizeSafe(rec.currentSegmentPath) : 0);
        const elapsed = Math.round((Date.now() - rec.startTime) / 1000);
        await objects.withObject('vod', vod.id, async () => await db.run('UPDATE vods SET file_size = ?, duration_seconds = ? WHERE id = ?', [size, elapsed, vod.id]));

        // Seekable sidecar for live DVR (every 2 chunks ≈ ~60s)
        if (rec.chunkCount >= 2 && rec.chunkCount % 2 === 0) {
            tools.remuxForLiveSeeking(rec.filePath).catch(() => {});
        }

        res.json({ vodId: vod.id, chunkIndex: rec.chunkCount, status: 'appended' });
    } catch (err) {
        console.error('[VOD] Chunk upload error:', err.message);
        if (req.file) tools.cleanupTempFile(req.file.path);
        res.status(500).json({ error: 'Failed to save chunk' });
    }
}

// VODs whose Stop (/complete, /finalize) is queued or running in this process, from before it takes its turn until
// that turn ends.
const _stopping = new Set();
const NOTHING_TO_FINALIZE = 'Nothing to finalize (finalization already in progress or VOD discarded)';

async function _finalizeHandler(req, res) {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) return;

        // Live ffmpeg recording → stop gracefully; its exit handler finalizes.
        if (recorder.isRecording(vod.id)) {
            recorder.stopRecording(vod.id);
            return res.status(202).json({ id: vod.id, status: 'finalizing' });
        }

        // A chunk writer's turn (_chunkTurn): Stop takes the session and the finalize reads the row only after every
        // chunk of this VOD that came before it has committed or undone. A first chunk shows its session before it
        // commits; a finalize that read the row then saw no file, deleted the row the chunk committed a moment later
        // (answered 200) and left its file behind.
        // One Stop of a VOD at a time, reserved before it queues: a second Stop queued behind the first's turn would
        // run its own finalize once the first's had cleared its busy flag, and announce the recording twice. It is
        // refused now, as it was when the busy flag alone answered it; so is a Stop while another finalize runs.
        if (_stopping.has(vod.id) || require('./finalize').isFinalizing(vod.id)) {
            return res.status(409).json({ error: NOTHING_TO_FINALIZE });
        }
        _stopping.add(vod.id);
        let result;
        try {
            result = await _chunkTurn(vod.id, async () => {
                const chunkRec = activeChunkUploads.get(vod.id);
                activeChunkUploads.delete(vod.id);
                return await finalizeVod(vod.id, {
                    startTimeMs: chunkRec?.startTime,
                    segmentPath: chunkRec && chunkRec.currentSegmentPath !== chunkRec.filePath ? chunkRec.currentSegmentPath : null,
                });
            });
        } finally {
            _stopping.delete(vod.id);
        }
        if (!result) return res.status(409).json({ error: NOTHING_TO_FINALIZE });
        res.json(require('../views/real').privateAnswer(res, { vod: await vodPublic(result, { readiness: true, counts: true, realFor: require('../views/real').tenantRealFor(req) }) }));
    } catch (err) {
        console.error('[VOD] Finalize error:', err.message);
        res.status(500).json({ error: 'Failed to finalize VOD' });
    }
}

router.post('/:id/complete', tenantAuth({ verb: 'write', allowUser: true }), _finalizeHandler);
router.post('/:id/finalize', tenantAuth({ verb: 'write' }), _finalizeHandler);
router.post('/:id/sprite', ...require('./stills-sprite').handlers);

// ── List ─────────────────────────────────────────────────────
// Filters follow the inherited query shapes: user_id, stream_id,
// managed_stream_id, include_private (private+unlisted too), order
// (newest|oldest|views|peak_viewers), since (created at or after), limit/offset.
router.get('/', tenantAuth({ verb: 'list', allowUser: true }), async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit || '50', 10), 1), 500);
        const offset = Math.max(parseInt(req.query.offset || '0', 10), 0);
        const filters = {
            limit, offset,
            user_id: req.query.user_id != null ? req.query.user_id : null,
            stream_id: req.query.stream_id != null ? parseInt(req.query.stream_id, 10) : null,
            managed_stream_id: req.query.managed_stream_id != null ? parseInt(req.query.managed_stream_id, 10) : null,
            // Only the owning app may list private/unlisted rows — it enforces its
            // own ownership checks (app-local user ids are opaque to Media).
            include_private: req.authType === 'app' && ['1', 'true'].includes(String(req.query.include_private || '')),
            // In-progress recordings are excluded from listings unless asked for —
            // apps surface the live recording via their own dedicated card.
            includeRecording: ['1', 'true'].includes(String(req.query.include_recording || '')),
            order: req.query.order || req.query.sort,   // `sort` = inherited alias
            // Created at or after (ISO 8601 or 'YYYY-MM-DD HH:MM:SS', UTC): "top this week".
            since: req.query.since || null,
            // A recording's parts after its first (docs/recordings.md) are listed only when asked for.
            includeParts: ['1', 'true'].includes(String(req.query.include_parts || '')),
        };
        const vods = await db.listVods(req.appId, filters);
        const total = await db.countVods(req.appId, filters);
        const hls = await require('../objects/hls').discoveryMany(vods);
        const recs = await require('./recordings').summaries(vods.map((v) => v.id));
        const sharing = sharingOf(req);
        const audiences = sharing ? await sharing.audiencesOf('vod', vods.map((v) => v.id)) : new Map();
        const outVods = (await Promise.all(vods.map(async v => ({ ...await vodPublic({ ...v, audience: audiences.get(Number(v.id)) }, { readiness: true, hls: hls.get(String(v.object_id)) || null, realFor: require('../views/real').tenantRealFor(req) }),
            ...(recs.has(Number(v.id)) && { recording: recs.get(Number(v.id)) }) }))));
        // One batched read of the view store for the page the app renders (never one query a card).
        // The real numbers are the creator's, an admin's and a first-party service's (server/views/real.js): the
        // reader asks per item, so ?real=1 never publishes another creator's numbers to this caller.
        const viewCounts = await require('../views/unified').countsMany(outVods.map((v) => ({ service: 'media', kind: 'vod', id: String(v.id) })), { realFor: require('../views/real').tenantRealFor(req) });
        for (const v of outVods) v.counts = viewCounts[`media:vod:${v.id}`];
        res.json(require('../views/real').privateAnswer(res, { vods: outVods, total, limit, offset, hasMore: offset + vods.length < total }));
    } catch (err) {
        console.error('[VOD] List error:', err.message);
        res.status(500).json({ error: 'Failed to list VODs' });
    }
});

// ── Latest VOD thumbnail per managed stream (batch) ──────────
// GET /latest-thumbs?managed_stream_ids=1,2,3 → { "<msid>": { vod_id, thumbnail_url, audio_only, picture_dark } }
// audio_only: the recording has no frame to show (a camera-less broadcast); its picture is the avatar card.
// picture_dark: the video is black all the way and the picture is that black frame (as the VOD answer says it).
router.get('/latest-thumbs', tenantAuth({ verb: 'list', allowUser: true }), async (req, res) => {
    try {
        const ids = String(req.query.managed_stream_ids || '').split(',').filter(Boolean);
        res.json({ thumbs: await db.latestVodThumbsByManagedStreams(req.appId, ids) });
    } catch (err) {
        console.error('[VOD] latest-thumbs error:', err.message);
        res.status(500).json({ error: 'Failed to resolve thumbnails' });
    }
});

// ── A signed playback URL for a reader with no key ───────────
// The owning app (its key alone, not a call acting for one of its users) asks for a short-lived URL of a VOD's bytes
// to hand to a reader that holds no key: OpenVibe.AI transcribing it (roadmap WS-O task 2). ttl in seconds, 30 s to
// 6 h (default 1 h). Public VODs get the same kind of URL; it works for any visibility.
router.get('/:id/signed-url', tenantAuth({ verb: 'read' }), async (req, res) => {
    if (req.authType !== 'app') return res.status(403).json({ error: 'only the owning app signs a playback URL' });
    const vod = await _getVodScoped(req, res);
    if (!vod) return;
    res.set('Cache-Control', cache.htmlHeaders({ private: true }));
    res.json(require('../objects/signing').signedMediaUrl('vod', vod.id, req.query.ttl));
});

// Live's read-only resolution path is separate from ordinary VOD detail read-repair.
router.get('/:id/rundown-authority', ...require('./rundown-authority'));

// ── Get VOD meta ─────────────────────────────────────────────
router.get('/:id', tenantAuth({ verb: 'read', allowUser: true }), async (req, res) => {
    try {
        const vod = await _getVodScoped(req, res);
        if (!vod) return;
        // Acting for one of the app's users (X-OV-User-Id): their private VODs only — anyone
        // else's answers exactly like a missing id. The app key alone sees the namespace.
        if (req.authType === 'user' && _isPrivate(vod) && !(vod.user_id != null && String(vod.user_id) === String(req.userId))) {
            return res.status(404).json({ error: 'VOD not found' });
        }

        // Self-heal a missing duration on a finished local VOD.
        // (Never in a restore drill: it opens no stored file and runs no ffprobe.)
        if (!require('../drill').enabled && !vod.is_recording && (!vod.duration_seconds || vod.duration_seconds <= 0) && vod.file_path && fs.existsSync(vod.file_path)) {
            const duration = await tools.probeVodDuration(vod.file_path);
            if (duration > 0) {
                const fileSize = tools.getFileSizeSafe(vod.file_path);
                await objects.withObject('vod', vod.id, async () => await db.run("UPDATE vods SET duration_seconds = ?, file_size = ?, duration_source = 'probe' WHERE id = ?", [duration, fileSize, vod.id]));
                vod.duration_seconds = duration;
                vod.file_size = fileSize;
            }
        }

        // Bare object per CONTRACTS.md: { id, title, status, duration, … }
        // Detail responses carry the transcript too (lists stay light).
        // A part of a recording (docs/recordings.md) names it: the whole video's id, length, parts and playlist.
        const rec = await require('./recordings').forVod(req.appId, vod.id);
        const sharing = sharingOf(req);
        if (sharing) {
            vod.audience = await sharing.audienceOf('vod', vod.id);
            if (vod.audience === 'people') vod.share_members = await membersOf('vod', vod.id);
        }
        res.json(require('../views/real').privateAnswer(res, { ...await vodPublic(vod, { readiness: true, revision: true, counts: true, realFor: require('../views/real').tenantRealFor(req) }), ai_transcript: vod.ai_transcript || null,
            ...(rec && { recording: { ...rec.recording, this_part: rec.part } }) }));
    } catch (err) {
        console.error('[VOD] Get error:', err.message);
        res.status(500).json({ error: 'Failed to get VOD' });
    }
});

// ── Update ───────────────────────────────────────────────────
router.put('/:id', tenantAuth({ verb: 'write' }), async (req, res) => {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) return;
        const { title, description, visibility } = req.body || {};
        if (visibility !== undefined && !db.isVisibility(visibility)) return res.status(400).json({ error: VISIBILITY_WORDS, code: 'media.vod.invalid_visibility' });
        // L1: the creator sets the labels (a suggestion they confirm leaves `suggested`); labels never hide the VOD.
        const nextLabels = req.body && req.body.labels !== undefined ? labels.parseLabels(req.body.labels) : undefined;
        if (nextLabels === null) return res.status(400).json({ error: 'labels must be a list of known labels' });
        const updates = [];
        const params = [];
        if (title !== undefined) { updates.push('title = ?'); params.push(String(title).slice(0, 300)); }
        if (description !== undefined) { updates.push('description = ?'); params.push(String(description)); }
        if (nextLabels !== undefined) { updates.push('content_labels = ?'); params.push(JSON.stringify(labels.confirmed(vod.content_labels, nextLabels))); }
        // The app's own stream id, set once by the app (never a person): a recording another service started before the
        // app had a stream row for it (OpenRestream's robot and WHIP sessions, 12-05: Live listed 47 of 90 recordings
        // under no stream, so their streams read "Not recorded"). A VOD already filed under a stream keeps it.
        const linkStream = req.body && req.body.stream_id !== undefined ? Number(req.body.stream_id) : undefined;
        if (linkStream !== undefined) {
            if (req.authType !== 'app') return res.status(403).json({ error: 'stream_id is set by the app' });
            if (!Number.isInteger(linkStream) || linkStream <= 0) return res.status(400).json({ error: 'stream_id must be a positive integer' });
            if (vod.stream_id != null && Number(vod.stream_id) !== linkStream) {
                return res.status(409).json({ error: 'VOD is already filed under another stream', code: 'media.vod.stream_linked' });
            }
            if (vod.stream_id == null) { updates.push('stream_id = ?'); params.push(linkStream); }
        }
        // Title, description and visibility, and the object, in one transaction.
        await objects.withObject('vod', vod.id, async () => {
            if (updates.length) {
                params.push(vod.id);
                await db.run(`UPDATE vods SET ${updates.join(', ')} WHERE id = ?`, params);
            }
            if (visibility !== undefined) {
                await db.setVodVisibility(vod.id, visibility);
                const sharing = sharingOf(req);
                if (sharing) await sharing.syncAudience('vod', vod.id, visibility).catch((err) => console.warn('[VOD] share row not synced:', err.message));
            }
        });
        // A part of a recording (docs/recordings.md): who may see it is the whole video's, and the first part's title is
        // the recording's.
        if (visibility !== undefined || title !== undefined) {
            const sharing = sharingOf(req);
            await require('./recordings').syncPart(vod.id, { visibility, title, syncAudience: sharing ? sharing.syncAudience : null });
        }
        // Made private: its thumbnail and previews get new names and the old addresses leave Cloudflare's cache.
        if (visibility !== undefined && (vod.visibility || (vod.is_public ? 'public' : 'private')) !== 'private') await require('../thumbnails/private-pictures').rename('vod', vod.id).catch((err) => console.warn('[VOD] pictures not renamed:', err.message));
        // Search has its new words, or its tombstone, now (search-documents.js), not at the next 10-minute sync.
        if (visibility !== undefined || title !== undefined || description !== undefined) await require('../public/search-documents').syncNow('vod', vod.id);
        // Made public (or already public): its watch page and the sitemap are indexable now.
        if (visibility !== undefined) await require('../indexnow-notify').pingWatch('vod', await db.getVodById(vod.id));
        res.json(require('../views/real').privateAnswer(res, { vod: await vodPublic(await db.getVodById(vod.id, req.appId), { readiness: true, counts: true, realFor: require('../views/real').tenantRealFor(req) }) }));
    } catch (err) {
        console.error('[VOD] Update error:', err.message);
        res.status(500).json({ error: 'Failed to update VOD' });
    }
});

/**
 * Delete a VOD's media everywhere (local + B2 + R2). The remote part runs beside whatever the caller does next; it
 * returns what to report (deletionOutcome below): the stored copies' promise and the local master's result.
 */
function _removeVodBytes(vod) {
    let stored = null, master = null;
    if (!vod.file_path) return { stored, master };
    stored = require('./vod-storage').deleteVodObjects(vod).catch((err) => {
        console.warn(`[VOD] Object cleanup failed for VOD ${vod.id}:`, err.message);
        return { state: 'incomplete', copies: [] };
    });
    tools.cleanupSeekableFile(vod.file_path);
    if (vod.master_file_path && fs.existsSync(vod.master_file_path)) {
        try { fs.unlinkSync(vod.master_file_path); } catch { /* reported below */ }
        master = { where: 'local', file: 'master', primary: false, result: fs.existsSync(vod.master_file_path) ? 'failed' : 'deleted' };
    }
    return { stored, master };
}

// ── Delete ───────────────────────────────────────────────────
// Before the delete: what it would remove with the VOD, what blocks or stops it, and every clip cut from it with what
// happens to that clip, so the creator chooses what else to delete. The delete's own rights; it changes nothing.
router.get('/:id/deletion-preview', tenantAuth({ verb: 'delete' }), async (req, res) => {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) return;
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        // The clips it lists are the ones this caller may see (the app key: all; acting for a user: theirs and public).
        const viewer = req.authType === 'app' ? { app: true } : { userId: req.authType === 'user' ? req.userId : null };
        res.json(await require('./deletion-preview').previewOf(vod, { viewer, clipsLimit: req.query.clips_limit, clipsAfter: req.query.clips_after }));
    } catch (err) {
        console.error('[VOD] Deletion preview error:', err.message);
        res.status(500).json({ error: 'Failed to preview the delete' });
    }
});

// The delete waits this long for its stored copies before it answers; a slower remote is reported as in_progress.
let DELETE_REPORT_WAIT_MS = 15_000;
async function deletionOutcome(stored, master) {
    let out = { state: 'nothing_stored', copies: [] };
    if (stored) {
        let timer;
        const late = new Promise((r) => { timer = setTimeout(() => r({ state: 'in_progress', copies: [] }), DELETE_REPORT_WAIT_MS); });
        out = await Promise.race([stored, late]).finally(() => clearTimeout(timer));
    }
    if (!master) return out;
    const copies = [...out.copies, master];
    const state = master.result === 'failed' && (out.state === 'deleted' || out.state === 'nothing_stored') ? 'incomplete' : out.state === 'nothing_stored' ? 'deleted' : out.state;
    return { state, copies };
}
function deletionMessage({ state, copies }) {
    const n = (result) => copies.filter((c) => c.result === result).length;
    const copiesWord = (k) => `${k} stored ${k === 1 ? 'copy' : 'copies'}`;
    if (state === 'retrying') return `VOD deleted; ${copiesWord(n('retrying'))} still being deleted (retrying)`;
    if (state === 'in_progress') return 'VOD deleted; its stored copies are still being deleted';
    if (state === 'held') return 'VOD deleted; its stored copies are kept under a retention hold';
    const unconfigured = copies.filter((c) => c.reason === 'not_configured').map((c) => c.where);
    if (state === 'incomplete' && unconfigured.length) return `VOD deleted; ${copiesWord(n('failed'))} not deleted (${unconfigured.join(', ')} ${unconfigured.length === 1 ? 'is' : 'are'} not configured here)`;
    if (state === 'incomplete') return `VOD deleted; ${n('failed') ? copiesWord(n('failed')) : 'some stored copies'} not deleted yet (the daily clean-up removes them)`;
    return 'VOD deleted';
}

router.delete('/:id', tenantAuth({ verb: 'delete' }), async (req, res) => {
    try {
        const vod = await _getVodForWrite(req, res);
        if (!vod) return;
        // The related items the owner chose to remove too (related-delete.js); none named, none removed.
        const related = require('./related-delete');
        const asked = related.parse(req);
        if (asked && asked.status) return res.status(asked.status).json(asked.body);
        if (await objects.isHeldRow(vod)) return res.status(409).json({ error: 'VOD is under a retention hold', code: 'media.object.held' });
        const plan = asked && await related.plan(req, vod, asked.choice);
        if (plan && plan.refuse) return res.status(plan.refuse.status).json(plan.refuse.body);

        const stopIngest = () => {
            if (recorder.isRecording(vod.id)) recorder.stopRecording(vod.id);
            activeChunkUploads.delete(vod.id);
        };

        if (plan) {
            // A refusal below changes nothing, so the recording and its chunk uploads stop, and the VOD's bytes go,
            // only once the delete committed.
            const done = await related.apply(vod, asked.choice, plan);
            if (!done) return res.status(404).json({ error: 'VOD not found' });   // a delete that ran at the same time won
            if (done.held) return res.status(409).json({ error: 'A chosen item is under a retention hold', code: 'media.object.held' });
            if (done.changed) return res.status(409).json({ error: 'A clip was cut from this VOD just now: look again before deleting', code: 'media.delete.related_changed' });
            stopIngest();
            const bytes = _removeVodBytes(vod);
            // Out of Search now: the VOD and each clip deleted with it.
            const search = require('../public/search-documents');
            await search.syncNow('vod', vod.id);
            await search.syncNow('clip', done.related.clips.filter((c) => c.result === 'deleted').map((c) => c.id));
            const deletion = await deletionOutcome(bytes.stored, bytes.master);
            const left = done.notDone ? `; ${done.notDone} chosen item${done.notDone === 1 ? '' : 's'} kept (see related)` : '';
            return res.json({ message: `${deletionMessage(deletion)}${left}`, deletion, related: done.related });
        }

        // Delete media everywhere (local + B2 + R2). It runs beside the row delete, as before; the answer then says
        // what really happened to each stored copy (plan 16) instead of a bare "VOD deleted".
        stopIngest();
        const { stored, master } = _removeVodBytes(vod);
        await db.run('DELETE FROM vods WHERE id = ?', [vod.id]);   // its object is marked deleted by the row-delete trigger, same statement
        await require('../public/search-documents').syncNow('vod', vod.id);   // out of Search now
        const deletion = await deletionOutcome(stored, master);
        res.json({ message: deletionMessage(deletion), deletion });
    } catch (err) {
        console.error('[VOD] Delete error:', err.message);
        res.status(500).json({ error: 'Failed to delete VOD' });
    }
});

router.activeChunkUploads = activeChunkUploads;
router._setDeleteReportWait = (ms) => { DELETE_REPORT_WAIT_MS = ms; };
router.activeChunkCount = chunkSessions.countActive;
module.exports = router;
