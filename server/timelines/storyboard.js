'use strict';
/**
 * The completed-media storyboard source for timeline snapshots (08:26, contract-fixed 08:48):
 * a recording's `sprite` variant (the object.sprite job: one sheet, its layout in
 * metadata; a sprite of several sheets has no VTT and rides the frames index) becomes the WebVTT storyboard the snapshot advertises as `thumbnails` and the
 * watch bar paints -- inside the pinned contract (Contracts media/timeline.v1.json):
 * an https `vtt_url` and a nominal interval of 5-10 s, with cues at actual frame times.
 *
 * The provider only NAMES the storyboard, and only when the serving path can actually read
 * the sheet. The bytes ride the timeline's own routes (storyboard.vtt / sprite.jpg) under
 * the timeline's access decision, because the variant object itself is private: a public
 * recording's sheet must answer to anonymous readers exactly when its timeline does, and
 * never to anyone else. Tiles the sprite job had to fill black for missing footage
 * (recorded as black_tiles) get no cue: their intervals stay empty rather than showing a
 * fake preview of a gap.
 */
const fs = require('node:fs/promises');
const model = require('../objects/model');

function layoutOf(variantObject) {
    const layout = model.parseJson(variantObject && variantObject.metadata, {}).sprite;
    if (!layout || typeof layout !== 'object') return null;
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
    const out = {
        count: num(layout.count), interval_seconds: num(layout.interval_seconds),
        columns: num(layout.columns), rows: num(layout.rows),
        tile_width: num(layout.tile_width), tile_height: num(layout.tile_height),
    };
    if (!Object.values(out).every((v) => v != null)) return null;
    out.black_tiles = Array.isArray(layout.black_tiles)
        ? layout.black_tiles.filter((n) => Number.isInteger(n) && n >= 0) : [];
    // Several sheets (object.sprite since 12-28): sheet_rows rows a sheet. An older layout is one sheet.
    if (Number.isInteger(layout.sheet_rows) && layout.sheet_rows > 0 && layout.sheet_rows < out.rows) out.sheet_rows = layout.sheet_rows;
    // An app's own stills (vod/stills-sprite.js): each sheet its own grid and each tile the moment it was taken.
    if (layout.source === 'stills') {
        const sheets = stillsSheetsOf(layout.sheets, out.count);
        if (!sheets) return null;
        out.sheets = sheets;
    }
    return out;
}

/**
 * A stills layout's sheets as stored ([{ first, count, cols, rows, tiles: [{ index, at_ms }] }]), or null: each sheet's
 * declared count must be its tile count and the layout's count the tiles of all sheets together.
 */
function stillsSheetsOf(sheets, total) {
    if (!Array.isArray(sheets) || !sheets.length) return null;
    const ok = (n) => Number.isInteger(n) && n >= 0;
    let first = 0;
    for (const s of sheets) {
        if (!s || s.first !== first || !(s.cols > 0) || !(s.rows > 0) || !Array.isArray(s.tiles) || !s.tiles.length) return null;
        if (s.count !== s.tiles.length) return null;
        if (!s.tiles.every((t) => t && ok(t.index) && ok(t.at_ms))) return null;
        first += s.tiles.length;
    }
    if (first !== total) return null;
    return sheets.map((s) => ({ first: s.first, count: s.tiles.length, cols: s.cols, rows: s.rows, tiles: s.tiles.map((t) => ({ index: t.index, at_ms: t.at_ms })) }));
}

/** The object's sprite variant and its layout, or null when it has none usable. */
async function spriteOf(objectId) {
    const variant = await model.getVariant(objectId, 'sprite').catch(() => null);
    if (!variant || !variant.derived_object_id) return null;
    const obj = await model.getObject(variant.derived_object_id).catch(() => null);
    // The picture itself can be put under review (server/objects/review.js) while its recording stays clear.
    if (!obj || obj.lifecycle_status === 'deleted' || !require('./access').safe(obj)) return null;
    const layout = layoutOf(obj);
    return layout ? { layout, object: obj } : null;
}

/**
 * Every sheet of the object's sprite, in order: [{ object, first, count, rows }], or null when it has none or one of its
 * sheets is gone (a half set is never shown). An older single-sheet sprite is one entry.
 */
async function sheetsOf(objectId) {
    const sp = await spriteOf(objectId);
    if (!sp) return null;
    const { sheetsOf: split } = require('../jobs/previews');
    const parts = sp.layout.sheets || split(sp.layout);
    const named = model.parseJson(sp.object.metadata, {}).sprite_sheets;
    const more = Array.isArray(named) ? named : [];
    const out = [];
    for (let k = 0; k < parts.length; k++) {
        let object = sp.object;
        if (k > 0) {
            const ref = more.find((x) => x && Number(x.first) === parts[k].first);
            object = ref && await model.getObject(String(ref.object_id)).catch(() => null);
            if (!object || object.lifecycle_status === 'deleted' || !require('./access').safe(object)) return null;
        }
        out.push({ object, ...parts[k] });
    }
    return { layout: sp.layout, object: sp.object, sheets: out };
}

/** The tiles the sprite job filled black (gaps), as a set. */
function blackSetOf(layout) {
    const arr = layout && Array.isArray(layout.black_tiles) ? layout.black_tiles : [];
    return new Set(arr.filter((n) => Number.isInteger(n) && n >= 0));
}

/**
 * The first stride phase that samples at least one real frame (09:21): phase 0 stays the
 * default when it has cues, but a sheet whose every phase-0 tile is a filled gap must not
 * advertise a cue-less VTT while another phase holds real frames. -1 when no phase has a
 * real tile (the phases partition the sheet, so that means every tile is black).
 */
function populatedPhase(layout, stride) {
    const black = blackSetOf(layout);
    const count = Number(layout && layout.count) || 0;
    for (let p = 0; p < stride; p++) {
        for (let i = p; i < count; i += stride) if (!black.has(i)) return p;
    }
    return -1;
}

/**
 * The cue plan inside the pinned 5-10 s window: every k-th tile, the first stride whose
 * effective interval lands in it, sampled through a populated phase. A layout already at
 * 5-10 s rides stride 1; denser sheets stride up; sparser sheets (>10 s between tiles) and
 * all-black sheets cannot be advertised honestly -- null.
 */
function planOf(layout) {
    const base = Number(layout && layout.interval_seconds);
    const count = Number(layout && layout.count);
    if (!(base > 0) || !Number.isInteger(count) || count < 1) return null;
    // The VTT names one sheet (sprite.jpg): a sprite of several sheets rides the frames index instead (sprite-frames.js).
    if (layout.sheet_rows || layout.sheets) return null;
    for (let k = 1; k <= count; k++) {
        const eff = Math.round(base * k * 1000) / 1000;
        if (eff > 10) break;
        if (eff >= 5) {
            const phase = populatedPhase(layout, k);
            if (phase < 0) return null;
            return { stride: k, interval_seconds: eff, phase };
        }
    }
    return null;
}

const ts = (ms) => {
    const total = Math.max(0, Math.round(ms));
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(Math.floor(total / 3600000))}:${p(Math.floor(total / 60000) % 60)}:${p(Math.floor(total / 1000) % 60)}.${p(total % 1000, 3)}`;
};

/** The storyboard WebVTT: cues at the stride's actual frame times, black tiles omitted. */
function vttFor(objectId, layout, plan) {
    const stride = (plan && plan.stride) || 1;
    const black = blackSetOf(layout);
    const lines = ['WEBVTT', ''];
    // Sample through a populated phase (09:21), never a fixed phase 0 of pure gaps.
    const phase = plan && Number.isInteger(plan.phase) ? plan.phase : populatedPhase(layout, stride);
    if (phase < 0) return lines.join('\n');
    for (let i = phase; i < layout.count; i += stride) {
        if (black.has(i)) continue;   // a filled-black tile is a gap, not a preview (08:48)
        const x = (i % layout.columns) * layout.tile_width;
        const y = Math.floor(i / layout.columns) * layout.tile_height;
        // A sampled cue must not span a known missing tile (08:58): clip it at the hole.
        let endIdx = i + stride;
        for (let j = i + 1; j < endIdx; j++) if (black.has(j)) { endIdx = j; break; }
        lines.push(`${ts(i * layout.interval_seconds * 1000)} --> ${ts(endIdx * layout.interval_seconds * 1000)}`);
        lines.push(`/v1/timelines/${objectId}/sprite.jpg#xywh=${x},${y},${layout.tile_width},${layout.tile_height}`);
        lines.push('');
    }
    return lines.join('\n');
}

/**
 * The sheet's local copy opened as a bounded regular file, or null (09:21): present, a
 * regular file with bytes, and actually readable. The descriptor and the serving route
 * share this one check, so a directory (which opens fine on POSIX) or a file that cannot
 * be read is never advertised and never served.
 */
async function openSheet(objectId) {
    const sp = await spriteOf(objectId).catch(() => null);
    return sp ? openSheetObject(sp.object) : null;
}

/** The same check for one sheet's own object (a sprite of several sheets). */
async function openSheetObject(sheet) {
    if (!sheet) return null;
    const loc = (await model.listLocations(sheet.id).catch(() => []))
        .find((l) => l.provider === 'local' && l.state === 'present');
    if (!loc || !loc.key) return null;
    let handle = null;
    try {
        const st = await fs.stat(loc.key);
        if (!st.isFile() || st.size <= 0) return null;
        handle = await fs.open(loc.key, 'r');
        const opened = await handle.stat();
        if (!opened.isFile() || opened.size <= 0) { await handle.close().catch(() => {}); return null; }
        const probe = Buffer.alloc(1);
        const { bytesRead } = await handle.read(probe, 0, 1, 0);
        if (bytesRead < 1) { await handle.close().catch(() => {}); return null; }
        return { handle, size: opened.size };
    } catch {
        if (handle) await handle.close().catch(() => {});
        return null;
    }
}

/** Can the serving route actually read this sheet's bytes (a present local copy stands)? */
async function spriteReadable(objectId) {
    const opened = await openSheet(objectId);
    if (!opened) return false;
    await opened.handle.close().catch(() => {});
    return true;
}

/**
 * The snapshot preview provider: an absolute https storyboard URL inside the pinned
 * contract, published only when the plan fits and the route can read the sheet.
 */
async function spritePreview(object, publicUrl) {
    if (!object || !object.id) return null;
    let origin;
    try { origin = new URL(publicUrl || ''); } catch { return null; }
    if (origin.protocol !== 'https:') return null;
    const sp = await spriteOf(object.id).catch(() => null);
    if (!sp) return null;
    const plan = planOf(sp.layout);
    if (!plan) return null;
    if (!(await spriteReadable(object.id))) return null;
    return { vtt_url: new URL(`/v1/timelines/${object.id}/storyboard.vtt`, origin).href, interval_seconds: plan.interval_seconds };
}

/** The sheet's bytes from its local copy, or null when no usable local copy stands. */
async function spriteBytes(objectId) {
    return readOpened(await openSheet(objectId));
}

/** Can every sheet be read? (A sprite whose second sheet is unreadable is not advertised.) */
async function sheetsReadable(sheets) {
    for (const s of sheets) {
        const opened = await openSheetObject(s.object);
        if (!opened) return false;
        await opened.handle.close().catch(() => {});
    }
    return true;
}

/** One sheet object's bytes, or null. */
async function sheetBytes(sheet) {
    return readOpened(await openSheetObject(sheet));
}

async function readOpened(opened) {
    if (!opened) return null;
    try {
        // Bounded by the size from the same check: a file that shrinks mid-read answers
        // nothing rather than a torn sheet.
        const chunks = [];
        let read = 0;
        const buf = Buffer.allocUnsafe(Math.min(opened.size, 1024 * 1024));
        while (read < opened.size) {
            const { bytesRead } = await opened.handle.read(buf, 0, Math.min(buf.length, opened.size - read), read);
            if (!bytesRead) return null;
            chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
            read += bytesRead;
        }
        return Buffer.concat(chunks, read);
    } catch { return null; }
    finally { await opened.handle.close().catch(() => {}); }
}

module.exports = { spritePreview, spriteOf, sheetsOf, vttFor, spriteBytes, sheetBytes, sheetsReadable, layoutOf, planOf, spriteReadable, populatedPhase };
