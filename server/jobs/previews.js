/**
 * OpenVibe.Media — job types object.waveform and object.sprite (heavy lane; roadmap WS-G task 13)
 *
 * Preview variants of a ready vod/clip (or a native video/audio object). Like object.remux they never
 * touch the source: each output is a new private `asset` object in the same tenant, owned like the
 * source, with a verified local copy, a `derived_from` relationship and the source's variant of that name
 * (GET /api/v2/objects/:id lists variants).
 *
 *   object.waveform  params { width?, height? }   a PNG of the audio's waveform (ffmpeg showwavespic), 1800×140
 *                    by default. It decodes the whole audio track, so a remote source over
 *                    MEDIA_PREVIEW_REMOTE_MAX_MB (2048) is refused: the egress would cost more than the preview.
 *                    result { source_id, object_id, size_bytes, width, height, method: 'waveform' }
 *   object.sprite    params { frames?, columns?, tile_width?, min_gap_s?, sheet_rows? }   sheets of evenly spaced
 *                    frames for seek previews: up to 240 frames by default, never closer than 5 s (an
 *                    explicit `frames` keeps the old floor of 2 s), 10 columns, 160 px wide tiles, at most
 *                    6 rows (60 tiles) a sheet. Each sheet is the smaller of a JPEG and a WebP, re-encoded
 *                    smaller once when it passes 400 KB. Sheet 1 is the `sprite` variant and is adopted last,
 *                    so the variant only appears once every sheet is in; the others are its own assets,
 *                    named in its metadata (sprite_sheets: [{ object_id, first, count }]). With MEDIA_HLS_ENABLED and a source timeline the sheet is cut from the timeline's
 *                    own segments: each sample time picks its row and one frame is decoded from that row's
 *                    bytes (this node's file, or the packed chunk's byte range), so a packed long VOD is never
 *                    decoded end to end. A source without a timeline falls back to one fast seek per frame.
 *                    The layout is in the object's metadata (sprite: { interval_seconds, count, columns,
 *                    rows, tile_width, tile_height, sheet_rows? }): frame i covers [i × interval, (i + 1) ×
 *                    interval) and sits at column i % columns, row ⌊i / columns⌋ (with sheet_rows: on sheet
 *                    ⌊i / (columns × sheet_rows)⌋, at that sheet's own row).
 *                    result { source_id, object_id, size_bytes, sprite, sheets: [object ids], method: 'sprite' }
 *   object.frames    params { times: [seconds…] (1-12), width? }   the frames at those seconds, full size (1280 px wide
 *                    by default, 160-1920), as one JPEG sheet, 4 columns, the `frames` variant (never the seek
 *                    sprite). Same two paths as the sprite (the timeline's own segments, else one seek per frame);
 *                    the times are sorted and clamped to the duration, and the layout says which tile is which:
 *                    metadata frames: { times, count, columns, rows, tile_width, tile_height }, tile i at column
 *                    i % columns, row ⌊i / columns⌋. A frame that cannot be read is black. Made for pictures built
 *                    from a recording's moments (Live's Rundown episode art, 12-12).
 *                    result { source_id, object_id, size_bytes, frames, method: 'frames' }
 *
 * Refused before any work: a source that is not ready or not a video/audio object, a waveform of a source
 * with no audio or a sprite of one with no video (permanent), not enough disk or quota (as the other
 * derive jobs).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const timeline = require('../objects/timeline');
const { JobError } = require('./queue');
const d = require('./derive');

const MB = 1024 * 1024;
const REMOTE_MAX_BYTES = (Number(process.env.MEDIA_PREVIEW_REMOTE_MAX_MB) || 2048) * MB;
const int = (v, dflt, min, max, name) => {
    if (v == null) return dflt;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new JobError('media.job.invalid', `params.${name} must be an integer from ${min} to ${max}`, { permanent: true });
    return n;
};

/** Which streams the source has: { audio, video, duration }. */
async function streamsOf(input) {
    const info = await require('../vod/media-tools').probeVodInfo(input).catch(() => null);
    const streams = (info && info.streams) || [];
    // An unreadable probe says nothing: ffmpeg itself decides then.
    if (!streams.length) return { audio: null, video: null, duration: Number(info && info.duration) || 0 };
    return { audio: streams.some((s) => s.codec_type === 'audio'), video: streams.some((s) => s.codec_type === 'video'), duration: Number(info.duration) || 0 };
}

// ── object.waveform ─────────────────────────────────────────

function validateWaveform({ obj, params }) {
    if (!obj) throw new JobError('media.job.invalid', 'object.waveform needs object_id', { permanent: true });
    if (!d.isMediaObject(obj)) throw new JobError('media.job.invalid', 'Only vod/clip objects (or video/audio objects) have a waveform', { permanent: true });
    const p = params || {};
    return { width: int(p.width, 1800, 200, 4000, 'width'), height: int(p.height, 140, 40, 600, 'height') };
}

async function runWaveform(job, ctx) {
    const src = await d.loadSource(job);
    const p = validateWaveform({ obj: src, params: job.params });
    if (ctx.checkpoint && ctx.checkpoint.object_id) { d.cleanupWork(job.id); return { source_id: src.id, method: 'waveform', ...ctx.checkpoint }; }
    const source = await d.resolveSource(src);
    if (!source) throw new JobError('media_unavailable', 'The source bytes are unavailable (no local file and no cloud copy)', { permanent: true });
    if (source.remote && Number(src.size_bytes) > REMOTE_MAX_BYTES) {
        throw new JobError('too_large', `A waveform decodes the whole audio track; this source is only in cloud storage and larger than ${REMOTE_MAX_BYTES / MB} MB`, { permanent: true });
    }
    await d.checkRoom(src, 8 * MB);
    if (source.remote) require('../placement/b2-reads').estimateJobRead(source.provider, 'preview', source.readSize);
    const out = path.join(d.workDir(job.id), 'waveform.png');
    const r = await d.ffmpeg(['-y', '-nostdin', '-v', 'error', ...d.inputArgs(source), '-i', source.input,
        '-filter_complex', `[0:a:0]aformat=channel_layouts=mono,showwavespic=s=${p.width}x${p.height}:colors=#60a5fa:scale=sqrt[w]`, '-map', '[w]', '-frames:v', '1', out],
    { signal: ctx.signal, timeoutMs: 2 * 3600 * 1000 });
    if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted');
    if (!r.ok || !d.existing(out) || fs.statSync(out).size === 0) {
        d.cleanupWork(job.id);
        const noAudio = /matches no streams|0:a:0/i.test(r.stderr);
        throw new JobError(noAudio ? 'no_audio' : 'ffmpeg_failed', noAudio ? 'The source has no audio track' : `ffmpeg exited ${r.code}: ${String(r.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`, { permanent: noAudio });
    }
    const made = await d.adopt({
        src, file: out, ext: '.png', job, variant: 'waveform', kind: 'asset', suffix: 'waveform',
        relation: { method: 'waveform', width: p.width, height: p.height },
        metadata: { waveform: { width: p.width, height: p.height } },
        saveCheckpoint: ctx.saveCheckpoint,
        checkpointFor: (id, size) => ({ object_id: id, size_bytes: size, width: p.width, height: p.height }),
    });
    d.cleanupWork(job.id);
    return { source_id: src.id, method: 'waveform', object_id: made.id, size_bytes: made.size, width: p.width, height: p.height };
}

// ── object.sprite ───────────────────────────────────────────

function validateSprite({ obj, params }) {
    if (!obj) throw new JobError('media.job.invalid', 'object.sprite needs object_id', { permanent: true });
    if (!d.isMediaObject(obj)) throw new JobError('media.job.invalid', 'Only vod/clip objects (or video objects) have a preview sprite', { permanent: true });
    const p = params || {};
    return {
        frames: int(p.frames, 240, 4, 400, 'frames'), columns: int(p.columns, 10, 1, 40, 'columns'), tile_width: int(p.tile_width, 160, 64, 480, 'tile_width'),
        // The hover pictures (no frames asked): never closer than 5 s. A caller that names its frames keeps the 2 s floor.
        min_gap_s: int(p.min_gap_s, p.frames == null ? 5 : 2, 1, 60, 'min_gap_s'), sheet_rows: int(p.sheet_rows, 6, 1, 40, 'sheet_rows'),
    };
}

/** The layout for a duration: evenly spaced frames, at most one per min_gap_s; past sheet_rows rows, several sheets. */
function spriteLayout(duration, { frames, columns, tile_width, min_gap_s = 2, sheet_rows = 0 }) {
    const count = Math.max(1, Math.min(frames, Math.floor(duration / min_gap_s) || 1));
    const interval = duration > 0 ? duration / count : 0;
    const cols = Math.min(columns, count);
    const out = { count, interval_seconds: Math.round(interval * 1000) / 1000, columns: cols, rows: Math.ceil(count / cols), tile_width, tile_height: Math.round(tile_width * 9 / 16 / 2) * 2 };
    if (sheet_rows > 0 && out.rows > sheet_rows) out.sheet_rows = sheet_rows;
    return out;
}

/** The sheets of a layout: [{ first, count, rows }], one unless it has sheet_rows. */
function sheetsOf(layout) {
    const per = layout.sheet_rows ? layout.columns * layout.sheet_rows : layout.count;
    const out = [];
    for (let first = 0; first < layout.count; first += per) {
        const count = Math.min(per, layout.count - first);
        out.push({ first, count, rows: Math.ceil(count / layout.columns) });
    }
    return out;
}

function validateFrames({ obj, params }) {
    if (!obj) throw new JobError('media.job.invalid', 'object.frames needs object_id', { permanent: true });
    if (!d.isMediaObject(obj)) throw new JobError('media.job.invalid', 'Only vod/clip objects (or video objects) have frames', { permanent: true });
    const p = params || {};
    const times = Array.isArray(p.times) ? p.times.map(Number) : [];
    if (!times.length || times.length > 12 || !times.every((s) => Number.isFinite(s) && s >= 0 && s < 48 * 3600)) {
        throw new JobError('media.job.invalid', 'times must be 1 to 12 seconds (numbers from 0)', { permanent: true });
    }
    return { times, width: int(p.width, 1280, 160, 1920, 'width') };
}

/** The frames layout: the asked seconds in order, clamped inside the duration, 4 to a row, 16:9 tiles. */
function framesLayout(duration, { times, width }) {
    const at = [...new Set(times.map((s) => Math.round(Math.max(0, duration > 0 ? Math.min(duration - 0.1, s) : s) * 1000) / 1000))].sort((a, b) => a - b);
    const cols = Math.min(4, at.length);
    return { times: at, count: at.length, columns: cols, rows: Math.ceil(at.length / cols), tile_width: width, tile_height: Math.round(width * 9 / 16 / 2) * 2 };
}

/** Where sample i is: a frames layout's own seconds, else the sprite's even spread. */
const sampleAt = (layout, duration, i) => (layout.times
    ? layout.times[i]
    : Math.min(duration - 0.1, i * layout.interval_seconds + layout.interval_seconds / 2));

const tileFilter = (layout) => `scale=${layout.tile_width}:${layout.tile_height}:force_original_aspect_ratio=decrease,pad=${layout.tile_width}:${layout.tile_height}:(ow-iw)/2:(oh-ih)/2`;

/** The black-tile sidecar in the work dir: which tiles had to be filled (08:48). It rides
 *  alongside the frame checkpoints so a retry keeps marks the files alone cannot show. */
const blackSidecar = (dir) => path.join(dir, 'black-tiles.json');
function loadBlack(dir) {
    try {
        const arr = JSON.parse(fs.readFileSync(blackSidecar(dir), 'utf8'));
        return new Set(Array.isArray(arr) ? arr.filter((n) => Number.isInteger(n) && n >= 0) : []);
    } catch { return new Set(); }
}
function markBlack(dir, black, i) {
    black.add(i);
    try { fs.writeFileSync(blackSidecar(dir), JSON.stringify([...black].sort((a, b) => a - b))); } catch { /* the marks are best-effort */ }
}
function clearBlack(dir, black, i) {
    if (!black.delete(i)) return;
    try { fs.writeFileSync(blackSidecar(dir), JSON.stringify([...black].sort((a, b) => a - b))); } catch { /* best-effort */ }
}

/** Which slots actually decoded (08:58): a retry counts only these as decoded frames, so its
 *  own black placeholders can never inflate the count into publishing an all-black sheet.
 *  Real dark footage counts -- the decode succeeded, whatever the pixels look like. */
const decodedSidecar = (dir) => path.join(dir, 'decoded-tiles.json');
function loadDecoded(dir) {
    try {
        const arr = JSON.parse(fs.readFileSync(decodedSidecar(dir), 'utf8'));
        return new Set(Array.isArray(arr) ? arr.filter((n) => Number.isInteger(n) && n >= 0) : []);
    } catch { return new Set(); }
}
function saveDecoded(dir, decoded) {
    try { fs.writeFileSync(decodedSidecar(dir), JSON.stringify([...decoded].sort((a, b) => a - b))); } catch { /* best-effort */ }
}
function markDecoded(dir, decoded, i) { decoded.add(i); saveDecoded(dir, decoded); }
function clearDecoded(dir, decoded, i) { if (decoded.delete(i)) saveDecoded(dir, decoded); }

/** A retry's decode target (09:32): ffmpeg can exit 0 yet write nothing when the seek
 *  lands in a garbage tail, leaving the old black checkpoint byte-for-byte in place. So a
 *  retry decodes to a fresh temp file and the checkpoint is replaced only by a newly
 *  written nonempty frame -- an exit code alone never "recovers" a placeholder. */
const tryFrame = (frame) => `${frame}.try.jpg`;   // keeps the .jpg ending ffmpeg picks the muxer by
function freshTry(frame) {
    const tmp = tryFrame(frame);
    try { fs.unlinkSync(tmp); } catch { /* nothing stale */ }
    return tmp;
}
function takeFrame(tmp, frame) {
    try {
        if (fs.statSync(tmp).size <= 0) return false;
        fs.renameSync(tmp, frame);
        return true;
    } catch { return false; }
}
function dropTry(tmp) { try { fs.unlinkSync(tmp); } catch { /* gone */ } }

/** ffmpeg for a sheet. An older object's (ctx.gentle: a job of the enrichment backfill) runs at nice 15 on one thread
 *  (decoder, filters and encoder), so it never takes a core a recording needs. This server's stand-in (ctx.standIn,
 *  stand-in.js) runs at nice 19 in the idle disk class on one thread, and waits before each run for its CPU share. */
async function ff(ctx, args, opts) {
    if (!ctx.gentle && !ctx.standIn) return d.ffmpeg(args, opts);
    const one = ['-filter_threads', '1', '-threads', '1', ...args.slice(0, -1), '-threads', '1', args[args.length - 1]];
    if (!ctx.standIn) return d.ffmpeg(one, { ...opts, niceness: 15 });
    await ctx.standIn.pace(ctx.signal);
    const t0 = ctx.standIn.now();
    try { return await d.ffmpeg(one, { ...opts, niceness: 19, idleIo: true }); } finally { ctx.standIn.spent(ctx.standIn.now() - t0); }
}

/** The stand-in's bytes are not on this disk (any more): not a failure of the job, it is left to the work machine. */
const notLocal = () => new JobError('not_local', 'The source bytes are not on this disk; the work machine reads them', { permanent: false });

/** The stand-in's seeks decode the key frame only (-skip_frame nokey): a third of the CPU of an exact seek on a
 *  1080p recording, and the frame is at most one key interval early (docs/object-model.md#jobs). */
const seekArgs = (ctx) => (ctx.standIn ? ['-skip_frame', 'nokey'] : []);

/** A frame that cannot be read (a gap in a recording) is black rather than failing the sheet. */
async function blackTile(file, layout, ctx) {
    await ff(ctx, ['-y', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `color=c=black:s=${layout.tile_width}x${layout.tile_height}`, '-frames:v', '1', file], { signal: ctx.signal, timeoutMs: 60000 });
}

const SHEET_MAX_BYTES = 400 * 1024;

/**
 * One sheet from tiles [first, first + count): the smaller of a JPEG and a WebP; past SHEET_MAX_BYTES both are made
 * again at a lower quality and the smallest of all is kept. A frames sheet (object.frames) stays one JPEG. → { file, ext }
 */
async function encodeSheet({ job, ctx, dir, layout, sheet, k }) {
    const input = ['-y', '-nostdin', '-v', 'error', '-framerate', '1', '-start_number', String(sheet.first), '-i', path.join(dir, 'f%04d.jpg'),
        '-vf', `tile=${layout.columns}x${sheet.rows}`, '-frames:v', '1'];
    const tries = layout.times ? [[['.jpg', ['-q:v', '4']]]]
        : [[['.jpg', ['-q:v', '4']], ['.webp', ['-c:v', 'libwebp', '-quality', '70']]], [['.jpg', ['-q:v', '9']], ['.webp', ['-c:v', 'libwebp', '-quality', '40']]]];
    let best = null, last = null;
    for (const round of tries) {
        for (const [ext, args] of round) {
            const out = path.join(dir, `sheet-${k}-${args[args.length - 1]}${ext}`);
            const r = await ff(ctx, [...input, ...args, out], { signal: ctx.signal, timeoutMs: 10 * 60 * 1000 });
            if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted');
            const size = r.ok && d.existing(out) ? fs.statSync(out).size : 0;
            if (!size) { last = r; continue; }   // no WebP encoder in this ffmpeg: the JPEG stands
            if (!best || size < best.size) best = { file: out, ext, size };
        }
        if (best && best.size <= SHEET_MAX_BYTES) break;
    }
    if (!best) {
        d.cleanupWork(job.id);
        throw new JobError('ffmpeg_failed', `ffmpeg exited ${last && last.code}: ${String(last && last.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
    }
    return best;
}

/**
 * Assemble the sheets from the per-frame tiles, adopt them (sheet 1, the source's variant, last), return the job
 * result. A retry keeps the sheets an earlier attempt adopted (its checkpoint's sprite_sheets).
 */
async function finishSprite({ src, job, ctx, dir, layout, duration, black = null }) {
    // A frames sheet is its own variant: the seek sprite the player reads is never replaced by a handful of moments.
    const name = layout.times ? 'frames' : 'sprite';
    // From here the sheets are adopted: a stand-in does not stop in the middle of it (a few seconds), or its first
    // sheets would stay behind as objects of nobody's sprite.
    if (ctx.standIn) ctx.standIn.finishing = true;
    // Tiles filled black for missing footage are recorded in the layout (08:48) so
    // storyboard consumers leave those cue intervals empty instead of showing fakes.
    const finalLayout = black && black.size ? { ...layout, black_tiles: [...black].sort((a, b) => a - b) } : layout;
    const sheets = sheetsOf(layout);
    const done = (ctx.checkpoint && Array.isArray(ctx.checkpoint.sprite_sheets) ? ctx.checkpoint.sprite_sheets : []);
    const extra = [];
    for (let k = 1; k < sheets.length; k++) {
        const had = done.find((x) => x.first === sheets[k].first && x.count === sheets[k].count);
        if (had) { extra.push(had); continue; }
        const enc = await encodeSheet({ job, ctx, dir, layout, sheet: sheets[k], k });
        await d.adopt({
            src, file: enc.file, ext: enc.ext, job, variant: null, kind: 'asset', suffix: `${name}-${k + 1}`,
            relation: { method: name, sheet: k + 1, first: sheets[k].first, count: sheets[k].count },
            metadata: { sprite_sheet: { of: src.id, first: sheets[k].first, count: sheets[k].count, rows: sheets[k].rows } },
            saveCheckpoint: ctx.saveCheckpoint,
            checkpointFor: (id) => { extra.push({ object_id: id, first: sheets[k].first, count: sheets[k].count }); return { sprite_sheets: [...extra] }; },
        });
    }
    const enc = await encodeSheet({ job, ctx, dir, layout, sheet: sheets[0], k: 0 });
    const ids = (id) => [id, ...extra.map((x) => x.object_id)];
    const made = await d.adopt({
        src, file: enc.file, ext: enc.ext, job, variant: name, kind: 'asset', suffix: name,
        relation: { method: name, ...finalLayout },
        metadata: { [name]: finalLayout, source_duration_seconds: duration, ...(extra.length ? { sprite_sheets: extra } : {}) },
        saveCheckpoint: ctx.saveCheckpoint,
        checkpointFor: (id, size) => ({ object_id: id, size_bytes: size, [name]: finalLayout, sheets: ids(id) }),
    });
    d.cleanupWork(job.id);
    return { source_id: src.id, method: name, object_id: made.id, size_bytes: made.size, [name]: finalLayout, sheets: ids(made.id) };
}

/** The old path: one fast seek per frame over the source itself. A source with no timeline uses it. */
async function runSeekSprite(job, ctx, src, p) {
    // The stand-in (ctx.standIn, stand-in.js) reads only this disk: a file gone since its pick is left to the machine.
    const source = await d.resolveSource(src, { localOnly: !!ctx.standIn });
    if (!source && ctx.standIn) throw notLocal();
    if (!source) throw new JobError('media_unavailable', 'The source bytes are unavailable (no local file and no cloud copy)', { permanent: true });
    if (source.remote) {
        // ffmpeg ranges are not measured (the B2 source-size estimate is conservative), so an older object's
        // job does not start one once the background share of today's B2 reads is used; it waits for the next day.
        ctx.readUncounted = true;
        if (ctx.gentle) await require('../placement/b2-reads').requireRoom('b2', 'preview');
    }
    await d.checkRoom(src, 16 * MB);
    // Count only after the existing allowance/room checks: a deferred job has not read its selected source.
    if (source.remote) require('../placement/b2-reads').estimateJobRead(source.provider, 'preview', source.readSize);
    const meta = await streamsOf(source.input);
    const md = require('../objects/model').parseJson(src.metadata, {});
    const duration = meta.duration || Number(md.duration_seconds) || 0;
    if (!(duration > 0)) throw new JobError('no_duration', 'The source has no known duration to spread frames over', { permanent: true });
    if (meta.video === false) throw new JobError('no_video', 'The source has no video track', { permanent: true });
    const layout = p.times ? framesLayout(duration, p) : spriteLayout(duration, p);
    const dir = d.workDir(job.id);
    const black = loadBlack(dir);
    const decodedSet = loadDecoded(dir);
    const tile = tileFilter(layout);
    for (let i = 0; i < layout.count; i++) {
        if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted');
        const frame = path.join(dir, `f${String(i).padStart(4, '0')}.jpg`);
        // A frame on disk stands only when a decode produced it (08:58). A black-marked
        // placeholder is re-sampled below on every attempt (09:21): a retry after the
        // media comes back must recover the tile, not reuse the placeholder forever.
        if (d.existing(frame) && decodedSet.has(i) && !black.has(i)) continue;
        const at = sampleAt(layout, duration, i);
        const tmp = freshTry(frame);
        const r = await ff(ctx, ['-y', '-nostdin', '-v', 'error', ...d.inputArgs(source), ...seekArgs(ctx), '-ss', String(Math.max(0, at).toFixed(3)), '-i', source.input,
            '-frames:v', '1', '-vf', tile, '-q:v', '5', tmp], { signal: ctx.signal, timeoutMs: 5 * 60 * 1000 });
        if (!r.ok || !takeFrame(tmp, frame)) { dropTry(tmp); await blackTile(frame, layout, ctx); markBlack(dir, black, i); clearDecoded(dir, decodedSet, i); }
        else { markDecoded(dir, decodedSet, i); clearBlack(dir, black, i); }
    }
    if (![...decodedSet].some((i) => i < layout.count && !black.has(i))) {
        throw new JobError('segment_unreadable', 'No frame could be read from the source; a retry may read it', { retryAfterS: 1800 });
    }
    return finishSprite({ src, job, ctx, dir, layout, duration, black });
}

/** `length` bytes at `offset` of a local file, or null (short read, gone). */
function readRange(file, offset, length) {
    let fd = null;
    try {
        fd = fs.openSync(file, 'r');
        const b = Buffer.allocUnsafe(length);
        let read = 0;
        while (read < length) {
            const n = fs.readSync(fd, b, read, length - read, offset + read);
            if (!n) break;
            read += n;
        }
        return read === length ? b : null;
    } catch { return null; } finally { if (fd != null) { try { fs.closeSync(fd); } catch { /* gone */ } } }
}

/**
 * A row's bytes, checked against the row's sha256: this node's file (a segment, or the packed chunk's byte range
 * [byte_offset, byte_offset + byte_length)), else a ranged read of the durable copy through the placement router.
 * null = no verified copy (the frame falls back to black).
 */
async function rowBuffer(row, ctx) {
    const length = Number(row.byte_length);
    if (row.local_path && d.existing(row.local_path)) {
        const b = row.packed_object_id ? readRange(row.local_path, Number(row.byte_offset), length) : fs.readFileSync(row.local_path);
        if (b && b.length === length && crypto.createHash('sha256').update(b).digest('hex') === row.sha256) return b;
    }
    if (row.durable_provider && row.durability === 'durable' && row.key) {
        // The stand-in reads nothing remote: a segment only in the store is the machine's work (stand-in.js).
        if (ctx && ctx.standIn) throw notLocal();
        const vodStorage = require('../vod/vod-storage');
        const reads = require('../placement/b2-reads');
        await reads.requireRoom(row.durable_provider, 'preview');
        const url = await vodStorage.presignGet(row.durable_provider, row.key, 900).catch(() => null);
        if (!url) return null;
        const packed = !!row.packed_object_id;
        const headers = packed ? { range: `bytes=${Number(row.byte_offset)}-${Number(row.byte_offset) + length - 1}` } : {};
        const res = await fetch(url, { headers, signal: ctx.signal }).catch(() => null);
        if (!res) return null;
        if (await reads.noteResponse(row.durable_provider, res)) throw reads.waitError();
        // A packed row is a byte range of the chunk: a server that ignores Range answers 200 with the whole
        // (many MB) chunk. Refuse that without reading a byte, and never read past the length we asked for.
        const refuse = () => {
            try { const p = res.body && res.body.cancel ? res.body.cancel() : null; if (p && typeof p.catch === 'function') p.catch(() => { /* gone */ }); } catch { /* gone */ }
            return null;
        };
        if (packed) {
            if (res.status !== 206) return refuse();
            if (Number(res.headers.get('content-length')) !== length) return refuse();
        } else if (!res.ok) return refuse();
        const b = await require('../placement/b2-reads').readResponse(row.durable_provider, 'preview', res);
        if (ctx) ctx.readBytes = (ctx.readBytes || 0) + b.length;
        if (b.length === length && crypto.createHash('sha256').update(b).digest('hex') === row.sha256) return b;
    }
    return null;
}

/**
 * The layout duration for a timeline sprite: the object's own duration (the seek path's metadata first, then its
 * probe), never the timeline end unless neither is known. A truncated or in-progress cut must not shrink the sheet
 * or its seek metadata; sample times past the timeline end already fall back to black tiles.
 */
async function spriteDuration(src, segs, ctx = null) {
    const md = require('../objects/model').parseJson(src.metadata, {});
    const known = Number(md.duration_seconds) || 0;
    if (known > 0) return known;
    const source = await d.resolveSource(src, { localOnly: !!(ctx && ctx.standIn), readPurpose: 'preview' }).catch(() => null);
    if (source) {
        const meta = await streamsOf(source.input).catch(() => ({ duration: 0 }));
        if (Number(meta.duration) > 0) return Number(meta.duration);
    }
    return Number(segs[segs.length - 1].end_ms) / 1000;
}

/** Remove the sampled pieces of a failed run; the frame checkpoints (f*.jpg) stay, so a retry resumes. */
function sweepPieces(dir) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) if (/^seg-\d+\.mp4$/.test(n)) { try { fs.unlinkSync(path.join(dir, n)); } catch { /* gone */ } }
}

/**
 * The init row a media segment decodes with: the row its init_name names (a materialized clip's re-encoded edges have
 * their own init), else the rendition's seq 0 init (a NULL init_name, every pre-F3.6 row). null = no init at all.
 */
function initRowFor(rows, row) {
    const named = row && row.init_name ? rows.find((r) => Number(r.seq) <= 0 && r.name === row.init_name) : null;
    return named || rows.find((r) => Number(r.seq) === 0) || null;
}

/**
 * The sheet from the timeline (F3.1): each sample time picks the row covering it (segmentAt) and one frame is
 * decoded from that row's bytes — its init segment + the segment as one small file, never the source, never a
 * full-file decode. Layout, metadata and the player contract are the seek path's.
 */
async function runTimelineSprite(job, ctx, src, p, rows, segs) {
    // Pieces are deleted as the samples move past them, so only one or two are on disk at once.
    const maxInit = rows.filter((r) => Number(r.seq) <= 0).reduce((m, r) => Math.max(m, Number(r.byte_length) || 0), 0);
    const maxSeg = segs.reduce((m, r) => Math.max(m, Number(r.byte_length) || 0), 0);
    await d.checkRoom(src, 2 * (maxSeg + maxInit) + 4 * MB);
    const duration = await spriteDuration(src, segs, ctx);
    if (!(duration > 0)) throw new JobError('no_duration', 'The timeline has no duration to spread frames over', { permanent: true });
    const layout = p.times ? framesLayout(duration, p) : spriteLayout(duration, p);
    const dir = d.workDir(job.id);
    const black = loadBlack(dir);
    const decodedSet = loadDecoded(dir);
    // Each init segment is read once and prepended to the pieces that decode with it; a media segment alone is not
    // playable. A materialized clip's edges name their own init (initRowFor), the interior uses the seq 0 init.
    const initBodies = new Map();
    const initBodyFor = async (row) => {
        const init = initRowFor(rows, row);
        if (!init) return null;
        if (!initBodies.has(init.name)) initBodies.set(init.name, await rowBuffer(init, ctx));
        return initBodies.get(init.name);
    };
    const pieceFile = (seq) => path.join(dir, `seg-${String(seq).padStart(6, '0')}.mp4`);
    const dropPiece = (seq) => { if (seq != null) { try { fs.unlinkSync(pieceFile(seq)); } catch { /* already gone */ } } };
    sweepPieces(dir);   // pieces a previous attempt left behind are rebuilt from the rows as needed
    const cache = new Map();
    const piece = async (row) => {
        const seq = Number(row.seq);
        if (cache.has(seq)) return cache.get(seq);
        const body = await rowBuffer(row, ctx);
        let file = null;
        if (body) {
            file = pieceFile(seq);
            const initBody = await initBodyFor(row);
            fs.writeFileSync(file, initBody && seq !== 0 ? Buffer.concat([initBody, body]) : body);
        }
        cache.set(seq, file);
        return file;
    };
    const tile = tileFilter(layout);
    let decoded = 0;
    let lastSeq = null;
    try {
        // An audio-only source has a timeline but no frame to cut: permanent, like the seek path's `no_video`.
        const first = await piece(segs[0]);
        if (first) {
            const info = await require('../vod/media-tools').probeVodInfo(first);
            if (info.streams.length && !info.streams.some((s) => s.codec_type === 'video')) {
                d.cleanupWork(job.id);
                throw new JobError('no_video', 'The source has no video track', { permanent: true });
            }
        }
        for (let i = 0; i < layout.count; i++) {
            if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted');
            const frame = path.join(dir, `f${String(i).padStart(4, '0')}.jpg`);
            if (d.existing(frame) && decodedSet.has(i) && !black.has(i)) { decoded++; continue; }
            // A black-marked placeholder falls through and is re-sampled (09:21): the
            // retry reads the recovered segment instead of keeping the placeholder.
            const at = sampleAt(layout, duration, i);
            const row = await timeline.segmentAt(src.id, timeline.SOURCE, Math.max(0, at) * 1000);
            let ok = false;
            if (row) {
                const seq = Number(row.seq);
                // Samples are in time order: once the row advances, the previous piece has taken its last sample.
                if (lastSeq != null && seq > lastSeq) dropPiece(lastSeq);
                lastSeq = seq;
                const file = await piece(row);
                if (file) {
                    // Seek is relative to the segment's own start (ffmpeg shifts the fMP4 segment's tfdt to 0 with the init).
                    const rel = Math.max(0, at - Number(row.start_ms) / 1000);
                    const tmp = freshTry(frame);
                    const r = await ff(ctx, ['-y', '-nostdin', '-v', 'error', ...seekArgs(ctx), ...(rel > 0 ? ['-ss', rel.toFixed(3)] : []), '-i', file,
                        '-frames:v', '1', '-vf', tile, '-q:v', '5', tmp], { signal: ctx.signal, timeoutMs: 5 * 60 * 1000 });
                    ok = r.ok && takeFrame(tmp, frame);
                    if (!ok) dropTry(tmp);
                }
            }
            if (ok) { decoded++; markDecoded(dir, decodedSet, i); clearBlack(dir, black, i); }
            else { await blackTile(frame, layout, ctx); markBlack(dir, black, i); clearDecoded(dir, decodedSet, i); }
        }
        if (!decoded) throw new JobError('segment_unreadable', 'No frame could be read from the timeline segments; a retry reads the durable copies', { retryAfterS: 1800 });
        return await finishSprite({ src, job, ctx, dir, layout, duration, black });
    } finally {
        // However the run ends (abort, ffmpeg, no_video), the pieces go: hundreds of MB must not be left behind.
        // The frame checkpoints stay for a retry.
        dropPiece(lastSeq);
        sweepPieces(dir);
    }
}

/** Does the object's sprite come from its app's own stills (and stand: not deleted, not under review)? */
async function hasStills(objectId) {
    const sp = await require('../timelines/storyboard').spriteOf(objectId).catch(() => null);
    return !!(sp && sp.layout.sheets);
}

async function runSprite(job, ctx) {
    const src = await d.loadSource(job);
    const frames = job.type === 'object.frames';
    const p = frames ? validateFrames({ obj: src, params: job.params }) : validateSprite({ obj: src, params: job.params });
    if (ctx.checkpoint && ctx.checkpoint.object_id) { d.cleanupWork(job.id); return { source_id: src.id, method: frames ? 'frames' : 'sprite', ...ctx.checkpoint }; }
    // An enrichment backfill job (enrich-backfill.js) is checked again now: a hold or a sprite since it was queued ends it.
    const skipped = frames ? null : await require('./enrich-backfill').skipReason(job, src);
    if (skipped) { d.cleanupWork(job.id); return { source_id: src.id, method: 'sprite', skipped: true, reason: skipped }; }
    // The app sent the stills it took (vod/stills-sprite.js): those are the hover pictures, nothing is decoded.
    if (!frames && await hasStills(src.id)) { d.cleanupWork(job.id); return { source_id: src.id, method: 'sprite', skipped: true, reason: 'has_stills' }; }
    // Sprites ride the timeline when there is one (MEDIA_HLS_ENABLED); a source without one keeps the seek path.
    const started = Date.now();
    Object.assign(ctx, { gentle: job.created_by === require('./enrich-backfill').BACKFILL_CREATOR, readBytes: 0, readUncounted: false });
    const rows = config.hls.enabled ? await timeline.list(src.id) : [];
    const segs = rows.filter((r) => Number(r.seq) > 0);
    const out = segs.length ? await runTimelineSprite(job, ctx, src, p, rows, segs) : await runSeekSprite(job, ctx, src, p);
    // What it cost: the bytes read from the store (B2/R2, counted as they came; uncounted: ffmpeg read a presigned link
    // too) and how long it took.
    return { ...out, read: { store_bytes: ctx.readBytes, seconds: Math.round((Date.now() - started) / 100) / 10, ...(ctx.readUncounted ? { uncounted: true } : {}) } };
}

module.exports = {
    waveform: { lane: 'heavy', maxAttempts: 3, timeoutMs: 3 * 3600 * 1000, needsObject: true, validate: validateWaveform, run: runWaveform },
    sprite: { lane: 'heavy', maxAttempts: 3, timeoutMs: 3 * 3600 * 1000, needsObject: true, validate: validateSprite, run: runSprite },
    // At most 12 frames: the light work of a sprite, on the same lane and paths.
    frames: { lane: 'heavy', maxAttempts: 3, timeoutMs: 30 * 60 * 1000, needsObject: true, validate: validateFrames, run: runSprite },
    spriteLayout,
    sheetsOf,    // where tile i sits: the seek-bar index (timelines/sprite-frames.js) lists the same sheets
    sampleAt,    // where tile i was taken: the seek-bar index (timelines/sprite-frames.js) names the same times
    framesLayout,
    initRowFor,  // tested directly: each segment decodes with its own init (materialized clips, F3.6)
    rowBuffer,   // tested directly: the durable ranged-GET guards
};
