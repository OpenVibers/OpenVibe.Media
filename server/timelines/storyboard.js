'use strict';
/**
 * The completed-media storyboard source for timeline snapshots (08:26, contract-fixed 08:48):
 * a recording's `sprite` variant (the object.sprite job: one JPEG sheet, its layout in
 * metadata) becomes the WebVTT storyboard the snapshot advertises as `thumbnails` and the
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
    return out;
}

/** The object's sprite variant and its layout, or null when it has none usable. */
async function spriteOf(objectId) {
    const variant = await model.getVariant(objectId, 'sprite').catch(() => null);
    if (!variant || !variant.derived_object_id) return null;
    const obj = await model.getObject(variant.derived_object_id).catch(() => null);
    if (!obj || obj.lifecycle_status === 'deleted') return null;
    const layout = layoutOf(obj);
    return layout ? { layout, object: obj } : null;
}

/**
 * The cue plan inside the pinned 5-10 s window: every k-th tile, the first stride whose
 * effective interval lands in it. A layout already at 5-10 s rides stride 1; denser sheets
 * stride up; sparser sheets (>10 s between tiles) cannot be advertised honestly -- null.
 */
function planOf(layout) {
    const base = Number(layout && layout.interval_seconds);
    const count = Number(layout && layout.count);
    if (!(base > 0) || !Number.isInteger(count) || count < 1) return null;
    for (let k = 1; k <= count; k++) {
        const eff = Math.round(base * k * 1000) / 1000;
        if (eff > 10) break;
        if (eff >= 5) return { stride: k, interval_seconds: eff };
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
    const black = new Set(layout.black_tiles || []);
    const lines = ['WEBVTT', ''];
    for (let i = 0; i < layout.count; i += stride) {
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

/** Can the serving route actually read this sheet's bytes (a present local copy stands)? */
async function spriteReadable(objectId) {
    const sp = await spriteOf(objectId).catch(() => null);
    if (!sp) return false;
    const loc = (await model.listLocations(sp.object.id).catch(() => []))
        .find((l) => l.provider === 'local' && l.state === 'present');
    if (!loc || !loc.key) return false;
    // Stat alone is not readability (08:58): a file that cannot be opened must not advertise.
    let handle = null;
    try { handle = await fs.open(loc.key, 'r'); return (await handle.stat()).size > 0; }
    catch { return false; }
    finally { if (handle) await handle.close().catch(() => {}); }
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
    const sp = await spriteOf(objectId).catch(() => null);
    if (!sp) return null;
    const loc = (await model.listLocations(sp.object.id).catch(() => []))
        .find((l) => l.provider === 'local' && l.state === 'present');
    if (!loc || !loc.key) return null;
    try { return await fs.readFile(loc.key); } catch { return null; }
}

module.exports = { spritePreview, spriteOf, vttFor, spriteBytes, layoutOf, planOf, spriteReadable };
