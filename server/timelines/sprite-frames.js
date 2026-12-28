'use strict';
/**
 * The seek bar's hover pictures for a finished recording or clip, from its `sprite` variant, without the live
 * timeline service (the owner, 12-27: "make sure video, vods, live ..." all have it).
 *
 * Every watch page (openvibe.video, Media's own /v and /c) asks GET /v1/timelines/<med_ id> for a frames index. With
 * MEDIA_TIMELINE_ENABLED off (production) that path answered 404 for all of them. Here it answers the index the
 * players already read (openvibe-shared ov-timeline.js; the shape Live serves at /api/streams/:id/dvr-frames/:vod):
 *
 *   { frames: { status, max_distance_ms, sheets: [{ url, from_ms, to_ms, cols, rows, tile_w, tile_h,
 *               tiles: [{ index, at_ms }] }], recent: [] }, gaps: [] }
 *
 * and each sheet at /v1/timelines/<id>/sheets/<name>, where the name changes with the sheet's content (a sprite of
 * several sheets lists them all; an older single-sheet sprite is one). A
 * recording with no sheet yet answers status "pending" (200): the bar shows the time alone, never an error. Tiles the
 * sprite job filled black for missing footage are left out, so a gap shows no fake picture. No `ranges`: the page then
 * paints the whole duration of the video it plays.
 *
 * Access is the object's own, asked on every read of the index and of each sheet, by the watch page's rules
 * (server/public/routes.js serveMediaRecord): the share row's audience when it has one, else the visibility column;
 * public and unlisted open to anyone with the link; private and Specific people only to the owning app, the owner,
 * staff and the share list (thumbnails/private-pictures.js mayReadClosed); a developer project's sandbox is closed
 * like private. The object must be ready and clear of review. Anyone refused gets exactly the "not found" a missing id
 * gets. Only a public item is cacheable (index a minute, sheets an hour under their content name); everything else is
 * `private, no-store`. A share lookup that fails answers 503, never the pictures.
 */
const crypto = require('node:crypto');
const db = require('../db/database');
const model = require('../objects/model');
const storyboard = require('./storyboard');
const { safe } = require('./access');
const { resolveObjectId } = require('./alias');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const SHEET = /^([a-f0-9]{16})\.(jpg|webp)$/;
const PENDING_DISTANCE_MS = 10000;
const INDEX_PUBLIC = 'public, max-age=60';
// An hour, not a year: an item made private keeps its old public copy at the edge at most this long.
const SHEET_PUBLIC = 'public, max-age=3600, immutable';

/** The finished recording or clip behind an object id, or null (still recording, not ready, under review, gone). */
async function targetOf(objectId) {
    if (!OBJECT.test(String(objectId || ''))) return null;
    const obj = await model.getObject(objectId);
    if (!obj || obj.lifecycle_status !== 'ready' || !safe(obj)) return null;
    const vod = await db.get('SELECT * FROM vods WHERE object_id = ? ORDER BY id LIMIT 1', [objectId]);
    if (vod) return vod.clips_only || Number(vod.is_recording) ? null : { kind: 'vod', record: vod, object: obj };
    const clip = await db.get('SELECT * FROM clips WHERE object_id = ? ORDER BY id LIMIT 1', [objectId]);
    if (clip) return (clip.status || 'ready') !== 'ready' ? null : { kind: 'clip', record: clip, object: obj };
    return null;
}

/** The request's identity, as the watch page reads it (an app key, a Network sign-in), once per request. */
async function identify(req) {
    if (req._ovSpriteIdentified) return;
    req._ovSpriteIdentified = true;
    const run = (mw) => new Promise((resolve, reject) => {
        Promise.resolve(mw(req, null, (err) => (err ? reject(err) : resolve()))).catch(reject);
    });
    await run(require('../auth').optionalIdentity);
    await run(require('../sharing').attachViewer);
}

/** { allowed, cacheable } for this request and item. A failed lookup throws (the route answers 503). */
async function decide(req, { kind, record }) {
    const visibility = record.visibility || (Number(record.is_public) ? 'public' : 'private');
    let audience = visibility === 'private' ? 'private' : visibility === 'unlisted' ? 'link' : 'public';
    const sharing = req.app && req.app.locals ? req.app.locals.sharing : null;
    if (sharing) {
        const share = await sharing.shareOf(kind, record.id);
        if (share && ['public', 'link', 'people', 'private'].includes(share.audience)) audience = share.audience;
    }
    const sandbox = await db.isSandboxTenant(record.app_id);
    if (sandbox || audience === 'people' || audience === 'private') {
        await identify(req);
        const allowed = await require('../thumbnails/private-pictures').mayReadClosed(req, kind, record);
        return { allowed, cacheable: false };
    }
    return { allowed: true, cacheable: audience === 'public' && visibility === 'public' };
}

/** The sheet's content name: it changes whenever a new sheet replaces the old one. */
function sheetName(variant) {
    const token = crypto.createHash('sha256')
        .update([variant.id, variant.content_hash || '', variant.size_bytes || 0, variant.updated_at || variant.created_at || ''].join(':'))
        .digest('hex').slice(0, 16);
    return `${token}.${variant.mime_type === 'image/webp' ? 'webp' : 'jpg'}`;
}

/** The frames block for an object: "ready" with its sheets, or "pending" while it has none the route can serve. */
async function framesOf(objectId, record) {
    const pending = { status: 'pending', max_distance_ms: PENDING_DISTANCE_MS, sheets: [], recent: [] };
    const set = await storyboard.sheetsOf(objectId);
    if (!set || !(await storyboard.sheetsReadable(set.sheets))) return pending;
    const { layout } = set;
    const meta = model.parseJson(set.object.metadata, {});
    const durationS = Number(meta.source_duration_seconds) > 0 ? Number(meta.source_duration_seconds) : Number(record.duration_seconds) || 0;
    const { sampleAt } = require('../jobs/previews');
    const black = new Set(layout.black_tiles);
    const endMs = Math.round((durationS > 0 ? durationS : layout.count * layout.interval_seconds) * 1000);
    const sheets = [];
    for (const s of set.sheets) {
        const tiles = [];
        for (let i = s.first; i < s.first + s.count; i++) {
            if (black.has(i)) continue;
            const at = durationS > 0 ? sampleAt(layout, durationS, i) : i * layout.interval_seconds + layout.interval_seconds / 2;
            // A sheet's own tile index: its column and row on that sheet.
            tiles.push({ index: i - s.first, at_ms: Math.max(0, Math.round(at * 1000)) });
        }
        if (!tiles.length) continue;
        const last = s.first + s.count >= layout.count;
        sheets.push({
            url: `/v1/timelines/${objectId}/sheets/${sheetName(s.object)}`,
            from_ms: Math.round(s.first * layout.interval_seconds * 1000),
            to_ms: last ? endMs : Math.round((s.first + s.count) * layout.interval_seconds * 1000),
            cols: layout.columns, rows: s.rows, tile_w: layout.tile_width, tile_h: layout.tile_height, tiles,
        });
    }
    if (!sheets.length) return pending;
    return { status: 'ready', max_distance_ms: Math.max(5000, Math.ceil(layout.interval_seconds * 1000)), sheets, recent: [] };
}

function notFound(res) {
    res.set('Cache-Control', 'private, no-store');
    return require('openvibe-contracts').http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
}

function unavailable(res, err) {
    console.warn('[Timeline] seek-bar pictures:', err && err.message);
    res.set({ 'Cache-Control': 'private, no-store', 'Retry-After': '30' });
    return require('openvibe-contracts').http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Try again shortly' });
}

/** The frames block for a request that may read the object, else null (the timeline service's fallback). */
async function framesFor(req, objectId) {
    const target = await targetOf(objectId);
    if (!target || !(await decide(req, target)).allowed) return null;
    return await framesOf(objectId, target.record);
}

/** GET /v1/timelines/:objectId → the frames index. */
async function index(req, res) {
    try {
        const objectId = await resolveObjectId(req.params.objectId);
        const target = await targetOf(objectId);
        if (!target) return notFound(res);
        const d = await decide(req, target);
        if (!d.allowed) return notFound(res);
        const frames = await framesOf(objectId, target.record);
        res.set('Cache-Control', d.cacheable ? INDEX_PUBLIC : 'private, no-store');
        if (d.cacheable) res.set('Access-Control-Allow-Origin', '*');
        return res.json({ frames, gaps: [] });
    } catch (err) { return res.headersSent ? res.end() : unavailable(res, err); }
}

/** GET /v1/timelines/:objectId/sheets/:name → the sheet, only under its current name. */
async function sheet(req, res) {
    if (require('../drill').refuseBytes(res)) return undefined;
    try {
        const m = SHEET.exec(String(req.params.name || ''));
        const objectId = await resolveObjectId(req.params.objectId);
        const target = m && await targetOf(objectId);
        if (!target) return notFound(res);
        const d = await decide(req, target);
        if (!d.allowed) return notFound(res);
        const set = await storyboard.sheetsOf(objectId);
        const one = set && set.sheets.find((s) => sheetName(s.object) === req.params.name);
        if (!one) return notFound(res);
        const bytes = await storyboard.sheetBytes(one.object);
        if (!bytes) return notFound(res);
        res.set({
            'Cache-Control': d.cacheable ? SHEET_PUBLIC : 'private, no-store',
            'Content-Type': m[2] === 'webp' ? 'image/webp' : 'image/jpeg',
            'Content-Length': String(bytes.length),
            'X-Content-Type-Options': 'nosniff',
            // Another site's player may paint a public sheet; a closed one stays on this site.
            'Cross-Origin-Resource-Policy': d.cacheable ? 'cross-origin' : 'same-site',
        });
        if (d.cacheable) res.set('Access-Control-Allow-Origin', '*');
        return req.method === 'HEAD' ? res.end() : res.end(bytes);
    } catch (err) { return res.headersSent ? res.end() : unavailable(res, err); }
}

module.exports = { index, sheet, framesFor, targetOf, decide, sheetName };
