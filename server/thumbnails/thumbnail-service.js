/**
 * OpenVibe.Media — Universal Thumbnail Service
 *
 * Handles thumbnail generation, storage, and serving for:
 *   • Live streams  — JPEG frames POSTed by the owning app's broadcaster
 *                     (stable per-app/id filename, refreshed in place)
 *   • VODs          — extracted via ffmpeg at ~10% into the video
 *   • Clips         — extracted via ffmpeg near the first frames
 *
 * Thumbnails are stored as JPEGs in THUMBNAILS_PATH and served publicly at
 * GET /t/:id (id = filename). The vods/clips `thumbnail_url` column holds the
 * public path (e.g. "/t/vod-3-1672531200.jpg").
 *
 * The predecessor's server-side live grabbers (RTMP-FLV / JSMPEG-WS / SFU
 * PlainRTP) are dropped — live sources belong to the apps now; apps push
 * frames via POST /api/v1/:app/thumbnails/live/:id instead.
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('child_process');
const config = require('../config');
const db = require('../db/database');
const { signJpegFile } = require('../c2pa/sign');

// ── Constants ────────────────────────────────────────────────
const THUMB_DIR = path.resolve(config.thumbnails.path);
const THUMB_WIDTH = 640;
const THUMB_QUALITY = 6; // ffmpeg qscale:v  (2=best, 31=worst, 6 is good balance)
const CLIENT_THUMB_WRITE_MIN_INTERVAL_MS = 15000;

// (A restore drill writes nothing, directories included.)
if (!require('../drill').enabled && !fs.existsSync(THUMB_DIR)) {
    fs.mkdirSync(THUMB_DIR, { recursive: true });
}

// ── Generate Thumbnail from Video File (VODs & Clips) ────────
const _activeThumbJobs = new Set(); // Dedup concurrent VOD/clip thumbnail generation

// How far behind the live edge to grab a frame for an in-progress recording.
// The recorder is still writing the tail fragment, so back off a few seconds to
// stay inside data that has actually been flushed to disk.
const LIVE_EDGE_BACKOFF_SEC = 3;

/**
 * Duration of a file whose container header has no usable duration.
 *
 * A recording that is still being written (fragmented mp4, and especially WebM/
 * Matroska) carries NO duration in its header — it is only written when the
 * muxer finalizes the file. `ffprobe -show_format` therefore reports "N/A", and
 * `parseFloat('N/A')` is NaN, which silently fails every `duration > 2` check.
 *
 * Reading the timestamp of the LAST video packet gives the real position instead.
 * `-read_intervals 999999%+#1` makes ffprobe seek to (effectively) the end and
 * read a single packet, so this costs ~0.1s even on a multi-GB growing file
 * rather than decoding it.
 *
 * @returns {Promise<number>} seconds, or 0 when it cannot be determined
 */
function _probeLastPts(videoPath) {
    return new Promise((resolve) => {
        let out = '';
        let p;
        try {
            p = spawn('ffprobe', [
                '-v', 'error',
                '-select_streams', 'v:0',
                '-show_entries', 'packet=pts_time',
                '-of', 'csv=p=0',
                '-read_intervals', '999999%+#1',
                videoPath,
            ]);
        } catch { return resolve(0); }
        const to = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* */ } resolve(0); }, 10000);
        p.stdout.on('data', (d) => { out += d; });
        p.on('close', () => {
            clearTimeout(to);
            // The interval can yield a few packets; the last non-empty one wins.
            const last = String(out).trim().split(/\s+/).filter(Boolean).pop();
            const v = parseFloat(last);
            resolve(Number.isFinite(v) && v > 0 ? v : 0);
        });
        p.on('error', () => { clearTimeout(to); resolve(0); });
    });
}

/**
 * Whether a file (or presigned URL) has a video stream: true, false, or null when ffprobe could not tell.
 * An audio-only recording (a browser broadcast with no camera) has no frame to take; asking ffmpeg for one
 * fails every time, so the job refuses it as permanent instead (two such VODs answered 500 on 2026-10-12).
 */
function hasVideoStream(videoPath) {
    return new Promise((resolve) => {
        let out = '';
        let p;
        try {
            p = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=index', '-of', 'csv=p=0', videoPath]);
        } catch { return resolve(null); }
        const to = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* */ } resolve(null); }, 15000);
        p.stdout.on('data', (d) => { out += d; });
        p.on('close', (code) => { clearTimeout(to); resolve(code === 0 ? String(out).trim() !== '' : null); });
        p.on('error', () => { clearTimeout(to); resolve(null); });
    });
}

/**
 * A picture's average colour, as six hex digits ("1a2b3c"), or null. ffmpeg scales the JPEG to one pixel (area
 * averaging) and prints its RGB bytes. Used to name a new thumbnail <prefix>-<id>-<time>-<colour>.jpg, so every page
 * that shows it can paint that colour behind the image before it arrives (plan L52: "a fake thumbnail… so it is not
 * jarring"), with no field to carry and nothing to migrate.
 */
function colourOf(file) {
    return new Promise((resolve) => {
        let out = Buffer.alloc(0);
        let ff;
        try { ff = spawn('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=1:1:flags=area', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return resolve(null); }
        const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
        ff.stdout.on('data', (d) => { out = Buffer.concat([out, d]); });
        ff.on('error', () => { clearTimeout(timer); resolve(null); });
        ff.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0 || out.length < 3) return resolve(null);
            resolve([out[0], out[1], out[2]].map((v) => v.toString(16).padStart(2, '0')).join(''));
        });
    });
}

/** The colour a thumbnail's name carries ("…-1a2b3c.jpg" → "#1a2b3c"), or null. */
const COLOUR_NAME_RE = /-\d{10,}-([0-9a-f]{6})\.(?:jpe?g|webp|avif|png)(?:[?#].*)?$/i;
function colourFromName(name) {
    const m = COLOUR_NAME_RE.exec(String(name || ''));
    return m ? `#${m[1].toLowerCase()}` : null;
}

async function prepareVideoName(file, filename) {
    const hex = await colourOf(file);
    await signJpegFile(file, { action: 'c2pa.created' });
    return hex ? filename.replace(/\.jpg$/, `-${hex}.jpg`) : filename;
}

/** Sign a staged frame, then publish the complete file under its final name. */
async function nameWithColour(file, filename) {
    const name = await prepareVideoName(file, filename);
    fs.renameSync(file, path.join(THUMB_DIR, name));
    return name;
}

let lastThumbnailStamp = 0;
// Take a shared version at the start of the operation, not after an input lookup, render or sign.
function reserveThumbnailVersion() {
    lastThumbnailStamp = Math.max(lastThumbnailStamp + 1, Date.now());
    return lastThumbnailStamp;
}

function thumbnailWorkDir() {
    return fs.mkdtempSync(path.join(THUMB_DIR, '.thumb-'));
}

function isPublishedThumbnailName(name) {
    return /\.(?:jpe?g|png|webp|avif)$/i.test(name) &&
        !name.startsWith('.') && !name.includes('.c2pa-') &&
        !/^(?:vod|clip)-\d+-\d+-try\d+\.jpg$/i.test(name);
}

/**
 * The seek points to try for a picture, best first. A frame at second 0 (or 10% of a two-second recording) can be
 * black, and the tail of a still-writing recording can be a partial frame: a failed or all-black grab moves on to the
 * next point instead of leaving the item without a picture. (VOD 6292, 4.7 GB and healthy, failed three times at the
 * 10% mark on 2026-11-10.) Exported for the tests.
 */
function frameSeekCandidates(duration, { liveEdge = false, lastPts = 0, seekSeconds = 0 } = {}) {
    if (seekSeconds) return [Math.max(0, Number(seekSeconds) || 0.5)];
    const dur = Number.isFinite(duration) && duration > 0 ? duration : (Number(lastPts) || 0);
    let points;
    if (liveEdge) {
        if (dur > 0) points = [Math.max(0, dur - LIVE_EDGE_BACKOFF_SEC), Math.max(0, dur - 1), 0.5];
        else points = [0.5, 0.2, 0];
    } else if (dur > 20) {
        // A few seconds in, not the very first frame: the start is often a fade-in or a black leader.
        points = [Math.max(3, Math.min(dur * 0.1, dur - 1)), Math.max(3, Math.min(dur * 0.25, dur - 1)), dur * 0.5, dur * 0.75, 5, 1, 0.5];
    } else if (dur >= 6) {
        points = [Math.max(2, dur * 0.15), Math.max(1, dur * 0.5), 0.5];
    } else if (dur >= 2) {
        points = [Math.max(0.6, dur * 0.25), 0.5, Math.max(0.5, dur - 0.4)];
    } else {
        points = [0.4, 0.1, 0];
    }
    const seen = new Set();
    return points
        .map((p) => Math.round(Math.max(0, Math.min(dur > 0 ? dur - 0.05 : p, p)) * 1000) / 1000)
        .filter((p) => { if (seen.has(p)) return false; seen.add(p); return true; });
}

/** The average colour's luminance, 0–255 (a black frame is under ~14; a fade-in or dark scene is not). */
async function frameIsBlack(file) {
    const hex = await colourOf(file);
    if (!hex) return false;
    const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 14;
}

/** One ffmpeg grab of one frame; true when a usable file was written. */
function grabFrame(videoPath, isUrl, seekTime, outPath) {
    return new Promise((resolve) => {
        const args = [
            '-y',
            '-ss', String(Math.max(0, seekTime)),
            '-i', videoPath,
            '-vframes', '1',
            '-vf', `scale=${THUMB_WIDTH}:-1`,
            '-q:v', String(THUMB_QUALITY),
            outPath,
        ];
        const ff = spawn('ffmpeg', args, { stdio: 'ignore' });
        const killTimer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } }, isUrl ? 35000 : 20000);
        ff.on('close', (code) => {
            clearTimeout(killTimer);
            let ok = false;
            try { ok = code === 0 && fs.statSync(outPath).size > 256; } catch { ok = false; }
            resolve(ok);
        });
        ff.on('error', () => { clearTimeout(killTimer); resolve(false); });
    });
}

/**
 * Extract a thumbnail frame from a video file using ffmpeg.
 * @param {string} videoPath  – Absolute path (or presigned URL) of the video
 * @param {string} prefix     – Filename prefix ('vod' or 'clip')
 * @param {number} entityId   – DB id (vod or clip id)
 * @param {object} opts       – { seekPercent?, seekSeconds?, liveEdge? }
 *   liveEdge: the file is an in-progress recording — grab the newest frame
 *   available instead of a percentage of a duration the header does not have.
 * @returns {Promise<string|null>} public thumbnail URL (/t/<file>), or null
 */
function generateFromVideo(videoPath, prefix, entityId, opts = {}) {
    const jobKey = `${prefix}-${entityId}`;
    if (_activeThumbJobs.has(jobKey)) {
        return Promise.resolve(null); // Already generating for this entity
    }
    _activeThumbJobs.add(jobKey);

    let workDir;
    return new Promise((resolve) => {
        const isUrl = /^https?:\/\//i.test(String(videoPath || ''));
        if (!videoPath || (!isUrl && !fs.existsSync(videoPath))) {
            _activeThumbJobs.delete(jobKey);
            return resolve(null);
        }

        const version = opts.thumbnailVersion ?? reserveThumbnailVersion();
        const outFilename = `${prefix}-${entityId}-${version}.jpg`;
        const finish = async (file) => {
            if (!opts.publish) return resolve(`/t/${await nameWithColour(file, outFilename)}`);
            const name = await prepareVideoName(file, outFilename);
            // Adopt the publication promise so a DB/write failure still rejects the caller,
            // while the close handler below can turn failed frame extraction into null.
            return resolve(opts.publish(file, name));
        };

        // First, probe the duration
        const probe = spawn('ffprobe', [
            '-v', 'quiet', '-print_format', 'json', '-show_format', videoPath,
        ]);
        let probeData = '';
        probe.stdout.on('data', (d) => (probeData += d));

        const onProbeClose = async (probeCode) => {
            let duration = 0;
            let lastPts = 0;
            if (!opts.seekSeconds && probeCode === 0) {
                try {
                    const info = JSON.parse(probeData);
                    // parseFloat('N/A') is NaN — normalize so the checks below
                    // treat "no usable duration" as 0 rather than silently
                    // falling through to the default 1-second seek.
                    const d = parseFloat(info.format?.duration);
                    if (Number.isFinite(d) && d > 0) duration = d;
                } catch { /* */ }
            }
            // A still-recording file has no header duration; find the real tail position from the last video packet.
            if (!opts.seekSeconds && (opts.liveEdge || duration <= 0)) {
                lastPts = await _probeLastPts(videoPath);
            }
            const candidates = frameSeekCandidates(duration, { liveEdge: !!opts.liveEdge, lastPts, seekSeconds: opts.seekSeconds });
            workDir = thumbnailWorkDir();
            let fallback = null;   // the first frame that decoded at all, kept when every candidate is black
            for (let i = 0; i < candidates.length; i++) {
                const tryPath = path.join(workDir, `frame-${i}.jpg`);
                const made = await grabFrame(videoPath, isUrl, candidates[i], tryPath);
                if (!made) continue;
                if (!fallback) fallback = tryPath;
                if (!await frameIsBlack(tryPath)) {
                    return finish(tryPath);
                }
            }
            // A night stream or a black screen still gets the first frame that decoded.
            if (fallback) return finish(fallback);
            return resolve(null);
        };
        // A throw inside the handler (e.g. spawn failing) must resolve the request, not hang it.
        let probeFailed = false;
        probe.once('error', () => { probeFailed = true; resolve(null); });
        probe.once('close', (probeCode) => {
            if (!probeFailed) onProbeClose(probeCode).catch(() => resolve(null));
        });
    }).finally(() => {
        _activeThumbJobs.delete(jobKey);
        if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    });
}

// ── Generate VOD Thumbnail (~10% in, or the live edge while recording) ───────
// While a stream is live, OpenVibe.Live regenerates this VOD's thumbnail every
// ~2 min and uses it as the stream's card image. "10% in" is the wrong frame for
// that: on a growing file the header carries no duration, so every regeneration
// produced the identical 1-second frame and the card looked frozen for the whole
// broadcast. An in-progress recording therefore grabs the live edge instead.
async function generateVodThumbnail(vodId, filePath, opts = {}) {
    const thumbnailVersion = opts.thumbnailVersion ?? reserveThumbnailVersion();
    const row = await db.get('SELECT is_recording, audio_only, thumbnail_url, title, user_id, object_id FROM vods WHERE id = ?', [vodId]);
    if (!row) return null;
    if (opts.audioOnly || row.audio_only) return generateAudioThumbnail('vod', vodId, row, thumbnailVersion, opts.verifyAudioSource);
    const isRecording = opts.liveEdge != null ? !!opts.liveEdge : !!row.is_recording;
    return generateFromVideo(filePath, 'vod', vodId, {
        ...(isRecording ? { liveEdge: true } : { seekPercent: 10 }), thumbnailVersion,
        publish: (file, name) => publishItemThumbnail('vod', vodId, file, name),
    });
}

// An audio-only recording has no frame. The avatar card and custom image use the same private
// staging and row publication as video, including when they complete in the opposite order.
async function generateAudioThumbnail(kind, id, row = null, version = reserveThumbnailVersion(), verifyAudioSource) {
    const table = kind === 'vod' ? 'vods' : 'clips';
    const r = row || await db.get(`SELECT title, user_id, object_id${kind === 'clip' ? ', channel_user_id' : ''} FROM ${table} WHERE id = ?`, [id]);
    if (!r) return null;
    const buffer = await require('./audio-card').renderItemAudioCard({
        title: r.title,
        userId: kind === 'clip' ? (r.channel_user_id != null ? r.channel_user_id : r.user_id) : r.user_id,
        objectId: r.object_id || null,
    });
    return stageItemThumbnail(kind, id, buffer, version, { title: r.title || undefined, audioOnly: true, verifyAudioSource });
}

// ── Generate Clip Thumbnail (first frames) ───────────────────
// opts.seekSeconds: where the clip starts in filePath (a virtual clip's picture comes from its VOD).
// opts.audioOnly: the clip has no picture (an audio-only recording's clip); the avatar card is its picture.
async function generateClipThumbnail(clipId, filePath, opts = {}) {
    const thumbnailVersion = opts.thumbnailVersion ?? reserveThumbnailVersion();
    const row = await db.get('SELECT audio_only, thumbnail_url, title, user_id, channel_user_id, object_id FROM clips WHERE id = ?', [clipId]);
    if (!row) return null;
    if (opts.audioOnly || row.audio_only) return generateAudioThumbnail('clip', clipId, row, thumbnailVersion, opts.verifyAudioSource);
    return generateFromVideo(filePath, 'clip', clipId, {
        seekSeconds: opts.seekSeconds || 0.5, thumbnailVersion,
        publish: (file, name) => publishItemThumbnail('clip', clipId, file, name),
    });
}

function storedThumbStamp(url, kind, id) {
    const name = path.basename(String(url || '').split('?')[0]);
    const prefix = `${kind}-${id}-`;
    if (!name.startsWith(prefix)) return 0;
    return Number(/^\d+/.exec(name.slice(prefix.length))?.[0] || 0);
}

async function publishItemThumbnail(kind, id, file, name, { audioOnly = false, verifyAudioSource } = {}) {
    const table = kind === 'vod' ? 'vods' : 'clips';
    const url = `/t/${name}`;
    const stamp = storedThumbStamp(url, kind, id);
    let linked = false;
    let result;
    try {
        result = await db.withObject(kind, id, async () => {
            const row = await db.get(`SELECT * FROM ${table} WHERE id = ? FOR UPDATE`, [id]);
            if (!row) return { current: null };
            if (verifyAudioSource) await verifyAudioSource(row);
            const old = row.thumbnail_url;
            if (storedThumbStamp(old, kind, id) >= stamp) {
                // A newer cover wins the picture, not the fact FFprobe established about this same source.
                if (verifyAudioSource && !row.audio_only) await db.run(`UPDATE ${table} SET audio_only = TRUE WHERE id = ?`, [id]);
                return { current: old };
            }
            await db.run(`UPDATE ${table} SET thumbnail_url = ?${audioOnly ? ', audio_only = TRUE' : ''} WHERE id = ?`, [url, id]);
            // The update is still private to this transaction. Link the complete signed (or intentionally
            // unsigned) file before commit, without replacing bytes at any previously issued URL.
            fs.linkSync(file, path.join(THUMB_DIR, name));
            linked = true;
            return { current: url, old };
        });
    } catch (err) {
        // The transaction failed after the file was linked (a projection or the commit): the bytes may name nothing.
        if (linked) await _dropUncommittedThumb(table, id, url, name);
        throw err;
    }
    if (result.current === url) _removeOldThumb(result.old, url);
    return result.current;
}

/** A linked file whose transaction failed goes unless the row names it: when the commit landed but its acknowledgement
 *  was lost, it is the winner. When the row cannot be read the outcome is unknown and the file stays (the gallery lists
 *  only the revision a row names). The row's current picture, whichever it is, is never touched here. */
async function _dropUncommittedThumb(table, id, url, name) {
    let row;
    try { row = await db.get(`SELECT thumbnail_url FROM ${table} WHERE id = ?`, [id]); } catch { return; }
    if (row && row.thumbnail_url === url) return;
    try { fs.unlinkSync(path.join(THUMB_DIR, name)); } catch { /* already gone */ }
}

/**
 * A recording's bytes are about to be replaced where they lie (an in-place remux put back over the same key): the
 * audio-only fact proved for the old revision will no longer hold. One transaction clears it on the VOD and on the
 * virtual clips that read it, and marks the replacement (bytes_replacing_since); it throws, with nothing written, when
 * it cannot be made, and the bytes must then stay as they are. Call it before the replacement, unless FFprobe says the
 * new bytes have no video stream either. While the mark stands the thumbnail job's audio proof of this recording is
 * refused under the row lock (jobs/thumbnail.js), so neither a proof of the old revision committed in between nor a
 * write after the replacement can be lost. The picture is left as it is, so a newer cover keeps winning.
 */
async function beginByteReplacement(vodId) {
    const since = new Date().toISOString().replace('T', ' ').slice(0, 19);
    await db.withObject('vod', vodId, async () => {
        // The VOD row first: its lock holds back a clip proof (which reads it FOR SHARE) until this commits.
        await db.run('UPDATE vods SET audio_only = FALSE, bytes_replacing_since = ? WHERE id = ?', [since, vodId]);
        const clips = await db.all('SELECT id FROM clips WHERE vod_id = ? AND file_path IS NULL AND audio_only', [vodId]);
        if (clips.length) {
            await db.withObject('clip', clips.map((c) => c.id), async () => await db.run(
                'UPDATE clips SET audio_only = FALSE WHERE vod_id = ? AND file_path IS NULL AND audio_only', [vodId]));
        }
    });
}

/** The replacement is over (done, or given up): proofs of the bytes the recording now holds may commit again. Only the
 *  mark is cleared: a fact proved since is the current revision's and stays. → true when a mark was cleared. */
async function endByteReplacement(vodId) {
    const r = await db.withObject('vod', vodId, async () => await db.run(
        'UPDATE vods SET bytes_replacing_since = NULL WHERE id = ? AND bytes_replacing_since IS NOT NULL', [vodId]));
    return Number(r && r.changes) > 0;
}

async function stageItemThumbnail(kind, id, buffer, version, { title, audioOnly = false, verifyAudioSource } = {}) {
    const name = `${kind}-${id}-${version}.jpg`;
    const dir = thumbnailWorkDir();
    try {
        const input = path.join(dir, name);
        fs.writeFileSync(input, buffer);
        await signJpegFile(input, title ? { title } : undefined);
        return await publishItemThumbnail(kind, id, input, name, { audioOnly, verifyAudioSource });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function saveItemThumbnail(kind, id, buffer, version = reserveThumbnailVersion()) {
    return stageItemThumbnail(kind, id, buffer, version);
}

function _removeOldThumb(oldUrl, newUrl) {
    if (!oldUrl || oldUrl === newUrl) return;
    const oldFile = path.join(THUMB_DIR, path.basename(oldUrl));
    try { if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile); } catch { /* */ }
}

// ── Save Live Stream Thumbnail (POSTed by the owning app) ────
/**
 * Save a live-stream thumbnail for an app's stream. Accepts a Buffer of
 * JPEG/PNG data or a base64 string (with or without data: prefix). Stored
 * under a STABLE filename (stream-<app>-<id>.jpg) refreshed in place so the
 * URL is stable and files never accumulate.
 * @returns {string|null} public thumbnail URL, or null on failure
 */
function saveLiveThumbnail(appId, streamId, imageData) {
    try {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(streamId)) || !/^[A-Za-z0-9_-]{1,64}$/.test(String(appId))) return null;
        const filename = `stream-${appId}-${streamId}.jpg`;
        const outPath = path.join(THUMB_DIR, filename);
        if (path.dirname(path.resolve(outPath)) !== path.resolve(THUMB_DIR)) return null;

        // Rate-limit rewrites (the predecessor's client-write cooldown)
        try {
            const stat = fs.statSync(outPath);
            if (Date.now() - stat.mtimeMs < CLIENT_THUMB_WRITE_MIN_INTERVAL_MS) {
                return `/t/${filename}`;
            }
        } catch { /* no existing file */ }

        let buffer;
        if (Buffer.isBuffer(imageData)) {
            buffer = imageData;
        } else if (typeof imageData === 'string') {
            const base64 = imageData.replace(/^data:image\/\w+;base64,/, '');
            buffer = Buffer.from(base64, 'base64');
        } else {
            return null;
        }

        // Validate it's a JPEG (FF D8) or PNG (89 50)
        if (buffer.length < 3 || buffer[0] !== 0xFF || buffer[1] !== 0xD8) {
            if (buffer.length < 4 || buffer[0] !== 0x89 || buffer[1] !== 0x50) {
                console.warn('[Thumbnails] Invalid image data for stream', streamId);
                return null;
            }
        }

        const dir = thumbnailWorkDir();
        try {
            const staged = path.join(dir, filename);
            fs.writeFileSync(staged, buffer);
            fs.renameSync(staged, outPath);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        signJpegFile(outPath).catch(() => {});
        return `/t/${filename}`;
    } catch (err) {
        console.error('[Thumbnails] Save live thumbnail error:', err.message);
        return null;
    }
}

// ── Serve Thumbnail File (public /t/:id) ─────────────────────
let _variants = null;
const variants = () => _variants || (_variants = require('./variants').createVariants({
    dir: config.thumbnails.variants.path, maxBytes: config.thumbnails.variants.maxBytes, concurrency: config.thumbnails.variants.concurrency,
}));

/** Open before collecting metadata: live publication replaces the pathname, never the open file. */
async function openThumbnail(filePath) {
    let file;
    try {
        file = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const stat = await file.stat({ bigint: true });
        if (stat.isFile()) {
            const opened = { file, stat };
            file = null;
            return opened;
        }
    } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    } finally {
        if (file) await file.close();
    }
    return null;
}

/** Both headers and the payload come from the same open file, including after an atomic rename. */
async function sendFile(req, res, { file, stat }, contentType, cacheControl) {
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': String(stat.size), 'Cache-Control': cacheControl, 'X-Robots-Tag': 'noindex' });
    if (req.method === 'HEAD') return res.end();
    // Start from byte zero even if a failed variant already read this handle.
    await pipeline(file.createReadStream({ start: 0 }), res);
}

// A recording's or clip's thumbnail is named for it (vod-<id>-<time>.jpg, clip-<id>-<time>.jpg). Once the item is deleted
// its row is gone (every delete path removes it) and the thumbnail is no longer served: 57 thumbnails of deleted
// recordings still answered on 2026-10-20. The file stays on disk. Asked per item, remembered for a minute.
const ITEM_THUMB_RE = /^(vod|clip)-(\d{1,15})-/;
const ITEM_TTL_MS = 60 * 1000;
const _itemExists = new Map();   // 'vod:12' → { at, exists }
async function thumbnailItemGone(filename) {
    const m = ITEM_THUMB_RE.exec(filename);
    if (!m) return false;
    const key = `${m[1]}:${m[2]}`;
    const hit = _itemExists.get(key);
    if (hit && Date.now() - hit.at < ITEM_TTL_MS) return !hit.exists;
    let exists;
    try {
        exists = Boolean(await require('../db/database').get(`SELECT 1 AS x FROM ${m[1] === 'vod' ? 'vods' : 'clips'} WHERE id = ?`, [Number(m[2])]));
    } catch { return false; }   // no database to ask (a test, a drill): serve as before
    if (_itemExists.size > 5000) _itemExists.clear();
    _itemExists.set(key, { at: Date.now(), exists });
    return !exists;
}

/**
 * Whether a thumbnail file is on disk: 'present', 'absent' (the filesystem said so: ENOENT/ENOTDIR inside a readable
 * thumbnail folder), or 'unknown' (the read failed for another reason: an I/O error, a permission flip, the folder
 * itself gone for a moment). Only 'absent' is proof. fs.existsSync answered false for every error, so one failed read
 * made a finished picture look missing: it was made again under a new name and the old file deleted, or the public
 * route answered the 1x1 pixel that never fires a page's onerror.
 */
function fileState(name) {
    const base = path.basename(String(name || ''));
    if (!base || base === '.' || base === '..') return 'absent';
    try { return fs.statSync(path.join(THUMB_DIR, base)).isFile() ? 'present' : 'absent'; } catch (err) {
        if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) return 'unknown';
        // A file is only proven gone when the folder that holds it can be read.
        try { return fs.statSync(THUMB_DIR).isDirectory() ? 'absent' : 'unknown'; } catch { return 'unknown'; }
    }
}

/** fileState() of a stored thumbnail URL ("/t/<name>"); no URL, or one with no name, is 'absent'. */
function pictureState(url) {
    if (!url) return 'absent';
    let name;
    try { name = path.basename(new URL(String(url), 'http://media.invalid').pathname); } catch { return 'absent'; }
    return fileState(name);
}

/** The stored thumbnail URL's file is on disk (a URL whose file is gone answers the empty pixel). */
function hasPicture(url) {
    return pictureState(url) === 'present';
}

// A stale name: the item's picture was made again (a new name; the old file is deleted), but a page, a feed or a cache
// built before still names the old one. It answers the item's CURRENT picture by a redirect, for a public or unlisted
// item, instead of the empty pixel, which never fires the page's onerror and left the card empty (11-18: the owner's
// openvibe.video feed, built from a list cached for minutes, showed empty cards after the pictures were remade).
async function currentThumbFor(filename) {
    const m = ITEM_THUMB_RE.exec(filename);
    if (!m) return null;
    let row;
    try {
        row = await require('../db/database').get(`SELECT thumbnail_url, visibility, is_public FROM ${m[1] === 'vod' ? 'vods' : 'clips'} WHERE id = ?`, [Number(m[2])]);
    } catch { return null; }   // no database to ask (a test, a drill): the pixel, as before
    if (!row || !row.thumbnail_url) return null;
    const visibility = row.visibility || (Number(row.is_public) ? 'public' : 'private');
    if (visibility !== 'public' && visibility !== 'unlisted') return null;
    let name;
    try { name = path.basename(new URL(String(row.thumbnail_url), 'http://media.invalid').pathname); } catch { return null; }
    const same = ITEM_THUMB_RE.exec(name || '');
    if (!same || same[1] !== m[1] || same[2] !== m[2] || name === filename) return null;   // only the same item's picture
    return fs.existsSync(path.join(THUMB_DIR, name)) ? name : null;
}

async function serveThumbnail(req, res, { noStore = false } = {}) {
    if (require('../drill').refuseBytes(res)) return;   // a restore drill serves no stored file
    let original;
    let derivative;
    try {
        const filename = path.basename(req.params.id || req.params.filename || ''); // prevent traversal
        const publishable = isPublishedThumbnailName(filename);
        const filePath = path.join(THUMB_DIR, filename);
        // ?w=&fmt= asks for a variant (Media Fabric F4): a bad value is a 400; the original answers when no variant is
        // asked, the cache is busy, or the variant cannot be made.
        const spec = require('./variants').parse(req.query);
        if (spec && spec.error) return res.status(400).json({ error: spec.error });

        // Only a file proven gone (ENOENT inside a readable folder) is missing; any other failed read is a short 503
        // the page's onerror sees and no cache keeps, never the blank pixel or a redirect away from a picture still there.
        let state = publishable ? fileState(filename) : 'absent';
        if (state === 'present') {
            try { original = await openThumbnail(filePath); } catch { original = null; state = 'unknown'; }
            if (!original && state === 'present') state = fileState(filename) === 'unknown' ? 'unknown' : 'absent';
        }
        if (state === 'unknown') {
            res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
            return res.end('Thumbnail storage is unavailable right now');
        }
        if (publishable && !original && !noStore) {
            const current = await currentThumbFor(filename);
            if (current) {
                const qs = String(req.originalUrl || req.url || '').split('?')[1];
                res.writeHead(302, {
                    Location: `/t/${encodeURIComponent(current)}${qs ? `?${qs}` : ''}`,
                    // Short: the picture may be made again, and the old name must then lead to the newer one.
                    'Cache-Control': 'public, max-age=300',
                    'X-Robots-Tag': 'noindex',
                });
                return res.end();
            }
        }
        if (!original || await thumbnailItemGone(filename)) {
            // Return a 1x1 transparent pixel JPEG as fallback
            const pixel = Buffer.from(
                '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AKwA=',
                'base64'
            );
            res.writeHead(200, {
                'Content-Type': 'image/jpeg',
                'Content-Length': pixel.length,
                'Cache-Control': 'no-cache',
                'X-Robots-Tag': 'noindex',
            });
            return res.end(pixel);
        }

        const ext = path.extname(filename).toLowerCase();
        const contentType = ext === '.png' ? 'image/png' : 'image/jpeg';

        // Cache briefly for live thumbnails; VOD/clip filenames are timestamped
        // (a regenerated thumb gets a NEW name), so those bytes never change —
        // mark them immutable so browsers stop revalidating on every render.
        const isLive = filename.startsWith('stream-');
        // A Specific-people recording's picture is part of the recording: its member's request must never
        // enter a shared cache under a public header.
        const cacheControl = noStore ? 'private, no-store' : isLive ? 'public, max-age=30' : 'public, max-age=604800, immutable';

        if (spec) {
            let v = null;
            try {
                v = await variants().getThumbnail(filename, original.stat, spec, () => original.file.readFile());
                if (v) derivative = await openThumbnail(v.file);
            } catch { /* busy, retired or unmakeable variant */ }
            if (derivative) return await sendFile(req, res, derivative, v.type, cacheControl);
            // Busy or unmakeable: the original, cached briefly so the variant is made on a later request.
            return await sendFile(req, res, original, contentType, noStore ? 'private, no-store' : 'public, max-age=60');
        }
        await sendFile(req, res, original, contentType, cacheControl);
    } catch (err) {
        if (!res.headersSent && !res.destroyed) res.status(500).json({ error: 'Failed to serve thumbnail' });
    } finally {
        if (derivative) await derivative.file.close();
        if (original) await original.file.close();
    }
}

// ── Cleanup Old Live Thumbnails ──────────────────────────────
/**
 * Remove live-stream thumbnails not refreshed within `maxAgeMs` (default 24h —
 * filenames are stable per stream, so this only reaps dead streams).
 */
function cleanupOldThumbnails(maxAgeMs = 24 * 3600000) {
    try {
        const files = fs.readdirSync(THUMB_DIR);
        const now = Date.now();
        let cleaned = 0;

        for (const file of files) {
            // Only auto-clean live stream thumbs (vod/clip thumbs are permanent)
            if (!file.startsWith('stream-')) continue;

            const filePath = path.join(THUMB_DIR, file);
            const stat = fs.statSync(filePath);
            if (now - stat.mtimeMs > maxAgeMs) {
                fs.unlinkSync(filePath);
                cleaned++;
            }
        }

        if (cleaned > 0) {
            console.log(`[Thumbnails] Cleaned up ${cleaned} old live thumbnails`);
        }
    } catch (err) {
        console.error('[Thumbnails] Cleanup error:', err.message);
    }
}

/**
 * Extract one frame to an arbitrary file. `source` may be a local path OR an
 * http(s) URL (e.g. a presigned B2/R2 URL) — with `-ss` before `-i`, ffmpeg
 * seeks via HTTP range requests and only pulls the bytes around that
 * timestamp, so remote/cold VODs work without downloading. Resolves boolean.
 */
function extractFrameToFile(source, seekSeconds, outAbsPath) {
    return new Promise((resolve) => {
        const isUrl = /^https?:\/\//i.test(String(source || ''));
        if (!source || (!isUrl && !fs.existsSync(source))) return resolve(false);
        try { fs.mkdirSync(path.dirname(outAbsPath), { recursive: true }); } catch { /* */ }
        const args = ['-y', '-ss', String(Math.max(0.5, Number(seekSeconds) || 1)), '-i', source,
            '-vframes', '1', '-vf', `scale=${THUMB_WIDTH}:-1`, '-q:v', String(THUMB_QUALITY), outAbsPath];
        const ff = spawn('ffmpeg', args, { stdio: 'ignore' });
        const to = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } resolve(false); }, isUrl ? 35000 : 15000);
        ff.on('close', (code) => { clearTimeout(to); resolve(code === 0 && fs.existsSync(outAbsPath)); });
        ff.on('error', () => { clearTimeout(to); resolve(false); });
    });
}

module.exports = {
    generateFromVideo,
    colourOf,
    colourFromName,
    nameWithColour,
    isPublishedThumbnailName,
    reserveThumbnailVersion,
    saveItemThumbnail,
    beginByteReplacement,
    endByteReplacement,
    hasVideoStream,
    generateVodThumbnail,
    generateClipThumbnail,
    generateAudioThumbnail,
    saveLiveThumbnail,
    serveThumbnail,
    hasPicture,
    pictureState,
    cleanupOldThumbnails,
    extractFrameToFile,
    frameSeekCandidates,
    frameIsBlack,
    THUMB_DIR,
};
