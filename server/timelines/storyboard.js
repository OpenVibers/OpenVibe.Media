'use strict';
/**
 * The completed-media storyboard source for timeline snapshots (08:26): a recording's
 * `sprite` variant (the object.sprite job: one JPEG sheet, its layout in metadata) becomes
 * the WebVTT storyboard the snapshot advertises as `thumbnails` and the watch bar paints.
 *
 * The provider only NAMES the storyboard. The bytes ride the timeline's own routes
 * (storyboard.vtt / sprite.jpg) under the timeline's access decision, because the variant
 * object itself is private: a public recording's sheet must answer to anonymous readers
 * exactly when its timeline does, and never to anyone else.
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
    return Object.values(out).every((v) => v != null) ? out : null;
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

const ts = (ms) => {
    const total = Math.max(0, Math.round(ms));
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(Math.floor(total / 3600000))}:${p(Math.floor(total / 60000) % 60)}:${p(Math.floor(total / 1000) % 60)}.${p(total % 1000, 3)}`;
};

/** The storyboard WebVTT: cue i covers [i*interval, (i+1)*interval) at its tile's #xywh. */
function vttFor(objectId, layout) {
    const lines = ['WEBVTT', ''];
    for (let i = 0; i < layout.count; i++) {
        const x = (i % layout.columns) * layout.tile_width;
        const y = Math.floor(i / layout.columns) * layout.tile_height;
        lines.push(`${ts(i * layout.interval_seconds * 1000)} --> ${ts((i + 1) * layout.interval_seconds * 1000)}`);
        lines.push(`/v1/timelines/${objectId}/sprite.jpg#xywh=${x},${y},${layout.tile_width},${layout.tile_height}`);
        lines.push('');
    }
    return lines.join('\n');
}

/** The snapshot preview provider: what the object has, or null (the snapshot then omits it). */
async function spritePreview(object) {
    if (!object || !object.id) return null;
    const sp = await spriteOf(object.id).catch(() => null);
    if (!sp) return null;
    return { vtt_url: `/v1/timelines/${object.id}/storyboard.vtt`, interval_seconds: sp.layout.interval_seconds };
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

module.exports = { spritePreview, spriteOf, vttFor, spriteBytes, layoutOf };
