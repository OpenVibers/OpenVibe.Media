'use strict';
/**
 * POST /api/v1/:app/vods/:id/sprite — a finished recording's hover pictures from the stills its app already took, so
 * Media does not decode the recording again (Live #2081: server/streaming/stills-to-media.js, media-client.js
 * uploadVodSprite; 368 MB read for 47 minutes before).
 *
 * Multipart: one `layout` JSON field and up to 48 `sheet` images (each at most 512 KB, 8 MB in all), in the order of
 * layout.sheets. The layout is the frames index's own shape:
 *   { version: 1, tile_w: 160, tile_h: 90, duration_ms?, sheets: [{ cols, rows, tiles: [{ index, at_ms }] }] }
 * cols and rows 1 to 10, every index inside its sheet and used once, every at_ms rising across the whole layout and
 * within the recording's duration. Each image is decoded (its pixels limited first) and encoded again as a JPEG with
 * sharp, and its size must be exactly cols × 160 by rows × 90.
 *
 *   404  not this app's recording, or the call acts for one of its users (only the app's own credentials)
 *   409  the recording is not ready yet (Retry-After)
 *   400  anything else wrong, one plain sentence, nothing stored
 *   201  stored as the recording's `sprite` variant (sheet 1; the others in its sprite_sheets), layout.source 'stills'
 *   200  nothing changed: it already has a sprite Media decoded itself, or one of stills with as many tiles or more
 *
 * The sheets are stored as today's sprites are (derive.js adopt: private assets under OBJECTS_PATH, the same disk and
 * quota checks), so they take the recording's access through it, as every sprite does (timelines/sprite-frames.js).
 */
const multer = require('multer');
const db = require('../db/database');
const model = require('../objects/model');
const { tenantAuth } = require('../auth');

const KB = 1024;
const MAX_SHEETS = 48;
const MAX_SHEET_BYTES = 512 * KB;
const MAX_TOTAL_BYTES = 8 * KB * KB;
const TILE_W = 160;
const TILE_H = 90;
const MAX_GRID = 10;
const FORMATS = new Set(['jpeg', 'png', 'webp']);

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: MAX_SHEETS, fileSize: MAX_SHEET_BYTES, fields: 1, fieldSize: 256 * KB, parts: MAX_SHEETS + 1 },
}).array('sheet', MAX_SHEETS);

const MULTER_SAYS = {
    LIMIT_FILE_SIZE: 'Each sheet may be at most 512 KB.',
    LIMIT_FILE_COUNT: 'At most 48 sheets may be sent.',
    LIMIT_UNEXPECTED_FILE: 'Send at most 48 images, each in a field named sheet.',
    LIMIT_PART_COUNT: 'Send one layout field and at most 48 sheets.',
    LIMIT_FIELD_COUNT: 'Send one layout field and nothing else.',
    LIMIT_FIELD_VALUE: 'The layout is too long.',
};

let counters = null;
/** On /metrics (observability.js): every answer by outcome, and the bytes stored. */
function bind(registry) {
    counters = {
        answers: registry.counter({ name: 'media_stills_sprite_total', help: 'Hover pictures an app sent from its own stills, by outcome (stored, unchanged, refused, not_ready)', labelNames: ['outcome'] }),
        bytes: registry.counter({ name: 'media_stills_sprite_bytes_total', help: 'Bytes of hover-picture sheets stored from an app\'s own stills' }),
    };
    for (const outcome of ['stored', 'unchanged', 'refused', 'not_ready']) counters.answers.inc({ outcome }, 0);
}
const count = (outcome) => { if (counters) counters.answers.inc({ outcome }); };

class Refusal extends Error {}
const refuse = (sentence) => { throw new Refusal(sentence); };
const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** The layout as sent, checked against the sheets and the recording's duration, or a Refusal. */
function checkLayout(text, files, durationMs) {
    let layout;
    try { layout = JSON.parse(String(text || '')); } catch { refuse('The layout must be JSON.'); }
    if (!layout || typeof layout !== 'object' || Array.isArray(layout)) refuse('The layout must be a JSON object.');
    if (layout.version !== 1) refuse('The layout version must be 1.');
    if (layout.tile_w !== TILE_W || layout.tile_h !== TILE_H) refuse('Tiles must be 160 by 90 pixels.');
    const sheets = layout.sheets;
    if (!Array.isArray(sheets) || !sheets.length) refuse('The layout must list at least one sheet.');
    if (sheets.length !== files.length) refuse('Send one sheet image for every sheet in the layout.');
    let last = -1;
    return sheets.map((s) => {
        if (!s || !int(s.cols, 1, MAX_GRID) || !int(s.rows, 1, MAX_GRID)) refuse('Every sheet needs cols and rows from 1 to 10.');
        if (!Array.isArray(s.tiles) || !s.tiles.length || s.tiles.length > s.cols * s.rows) refuse('Every sheet needs between one tile and cols times rows tiles.');
        const used = new Set();
        const tiles = s.tiles.map((t) => {
            if (!t || !int(t.index, 0, s.cols * s.rows - 1) || used.has(t.index)) refuse('Every tile index must be inside its sheet and used once.');
            used.add(t.index);
            if (!int(t.at_ms, 0, Number.MAX_SAFE_INTEGER) || t.at_ms <= last) refuse('Tile times must be whole milliseconds that rise from tile to tile.');
            if (t.at_ms > durationMs) refuse('Every tile time must be within the recording.');
            last = t.at_ms;
            return { index: t.index, at_ms: t.at_ms };
        });
        return { cols: s.cols, rows: s.rows, tiles };
    });
}

/** Every sheet decoded and encoded again (pixels limited before decoding), its size the layout's. → [Buffer] */
async function reencode(files, sheets) {
    const sharp = require('sharp');
    const out = [];
    for (let k = 0; k < files.length; k++) {
        const w = sheets[k].cols * TILE_W, h = sheets[k].rows * TILE_H;
        const img = sharp(files[k].buffer, { limitInputPixels: MAX_GRID * TILE_W * MAX_GRID * TILE_H, failOn: 'error', animated: false });
        const meta = await img.metadata().catch(() => null);
        if (!meta || !FORMATS.has(meta.format)) refuse(`Sheet ${k + 1} is not a JPEG, PNG or WebP image.`);
        if (meta.width !== w || meta.height !== h) refuse(`Sheet ${k + 1} must be ${w} by ${h} pixels, as its layout says.`);
        const bytes = await img.jpeg({ quality: 80 }).toBuffer().catch(() => null);
        if (!bytes) refuse(`Sheet ${k + 1} could not be read.`);
        out.push(bytes);
    }
    return out;
}

/** The recording's sprite now: null, { stills: false } (Media decoded it) or { stills: true, count }. */
async function currentSprite(objectId) {
    const variant = await model.getVariant(objectId, 'sprite');
    if (!variant || !variant.derived_object_id) return null;
    const obj = await model.getObject(variant.derived_object_id);
    if (!obj || obj.lifecycle_status === 'deleted') return null;
    const layout = model.parseJson(obj.metadata, {}).sprite || {};
    return layout.source === 'stills' ? { stills: true, count: Number(layout.count) || 0 } : { stills: false };
}

/** Store the sheets under the recording's object: the others first, sheet 1 (the variant) last, all in one go. */
async function store(src, sheets, images, durationS) {
    const fs = require('fs');
    const path = require('path');
    const crypto = require('crypto');
    const config = require('../config');
    const { adopt, checkRoom } = require('../jobs/derive');
    const total = sheets.reduce((n, s) => n + s.tiles.length, 0);
    let first = 0;
    const placed = sheets.map((s) => { const p = { first, count: s.tiles.length, ...s }; first += s.tiles.length; return p; });
    const layout = {
        source: 'stills', count: total, interval_seconds: Math.max(0.001, Math.round((durationS / total) * 1000) / 1000),
        columns: Math.max(...sheets.map((s) => s.cols)), rows: sheets[0].rows, tile_width: TILE_W, tile_height: TILE_H, sheets: placed,
    };
    const bytes = images.reduce((n, b) => n + b.length, 0);
    // Today's sprite rule: the free disk floor and every quota from the recording's namespace up must have the room.
    await checkRoom(src, bytes);
    const job = { id: null, type: 'stills' };
    // On the objects disk, so each sheet is renamed into place, never copied across disks.
    const tmp = path.join(config.objects.path, '.stills', crypto.randomUUID());
    fs.mkdirSync(tmp, { recursive: true });
    const made = [];
    try {
        return await db.getDb().tx(async () => {
            // One at a time per recording: the same request twice stores once.
            await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.stills-sprite:${src.id}`]);
            const now = await currentSprite(src.id);
            if (now && (!now.stills || now.count >= total)) return { stored: false, reason: now.stills ? 'has_as_many_tiles' : 'has_own_sprite' };
            const extra = [];
            const put = async (k, variant, metadata) => {
                const file = path.join(tmp, `sheet-${k}.jpg`);
                fs.writeFileSync(file, images[k]);
                const r = await adopt({
                    src, file, ext: '.jpg', job, variant, kind: 'asset', suffix: k ? `sprite-${k + 1}` : 'sprite',
                    relation: { method: 'stills', sheet: k + 1, first: placed[k].first, count: placed[k].count }, metadata,
                    saveCheckpoint: async (_cp, inTx) => { await inTx(); }, checkpointFor: () => null,
                });
                made.push(path.join(config.objects.path, src.app_id, r.id));
                return r.id;
            };
            for (let k = 1; k < placed.length; k++) {
                const id = await put(k, null, { sprite_sheet: { of: src.id, first: placed[k].first, count: placed[k].count, rows: placed[k].rows } });
                extra.push({ object_id: id, first: placed[k].first, count: placed[k].count });
            }
            const id = await put(0, 'sprite', { sprite: layout, source_duration_seconds: durationS, ...(extra.length ? { sprite_sheets: extra } : {}) });
            return { stored: true, object_id: id, sheets: images.length, tiles: total, bytes };
        }, { retries: 0 });   // a retry would move the sheets in again
    } catch (err) {
        for (const f of made) { try { fs.unlinkSync(f); } catch { /* not there */ } }
        throw err;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

const plain = (res, status, error, outcome) => { count(outcome); return res.status(status).json({ error }); };

async function handle(req, res) {
    try {
        // Only the app's own credentials (its key or its service token), never a call acting for one of its users.
        const id = /^\d{1,15}$/.test(String(req.params.id)) ? Number(req.params.id) : null;
        const vod = req.authType === 'app' && id ? await db.getVodById(id, req.appId) : null;
        if (!vod) return plain(res, 404, 'VOD not found', 'refused');
        const obj = vod.object_id ? await model.getObject(vod.object_id) : null;
        if (obj && obj.lifecycle_status === 'deleted') return plain(res, 404, 'VOD not found', 'refused');
        const durationS = Number(vod.duration_seconds) || 0;
        if (vod.is_recording || !obj || obj.lifecycle_status !== 'ready' || !(durationS > 0)) {
            res.set('Retry-After', '60');
            return plain(res, 409, 'The recording is not ready yet.', 'not_ready');
        }
        if (vod.clips_only) return plain(res, 400, 'This recording keeps only its clips, so it has no hover pictures.', 'refused');
        if (!require('../timelines/access').safe(obj)) return plain(res, 400, 'This recording is under review.', 'refused');
        const files = req.files || [];
        if (files.reduce((n, f) => n + f.size, 0) > MAX_TOTAL_BYTES) refuse('The sheets may be at most 8 MB in all.');
        const sheets = checkLayout(req.body && req.body.layout, files, Math.floor(durationS * 1000));
        const images = await reencode(files, sheets);
        const r = await store(obj, sheets, images, durationS);
        if (!r.stored) { count('unchanged'); return res.status(200).json({ stored: false, reason: r.reason }); }
        count('stored');
        if (counters) counters.bytes.inc(r.bytes);
        return res.status(201).json(r);
    } catch (err) {
        if (err instanceof Refusal) return plain(res, 400, err.message, 'refused');
        if (err && err.code === 'insufficient_disk') { res.set('Retry-After', '1800'); return plain(res, 503, 'There is no disk room for the sheets now.', 'not_ready'); }
        if (err && err.code === 'quota_exceeded') return plain(res, 400, 'The storage quota has no room for these sheets.', 'refused');
        console.error('[VOD] stills sprite:', err.message);
        return res.status(500).json({ error: 'The sheets could not be stored.' });
    }
}

/** multer's own refusals as one plain sentence; nothing is stored. */
function parse(req, res, next) {
    upload(req, res, (err) => {
        if (!err) return next();
        return plain(res, 400, MULTER_SAYS[err.code] || 'Send a multipart form with a layout and its sheets.', 'refused');
    });
}

module.exports = { handlers: [tenantAuth({ verb: 'write' }), parse, handle], bind, checkLayout };
