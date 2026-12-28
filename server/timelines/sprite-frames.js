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
 * sprite job filled black for missing footage are left out; there the bar shows the nearest picture, at most one
 * interval away, as it does on a live stream, and nothing in the middle of a wide gap. (The index has one reach for
 * the whole bar, so an exact edge at every gap cannot be said in it.) No `ranges`: the page then paints the whole
 * duration of the video it plays.
 *
 * Access is one sentence: whoever may watch the item's page may see its hover pictures, and nobody else. They are cut
 * from the item's own video, so they show nothing that video does not. The rule is the watch page's
 * (server/public/routes.js serveMediaRecord), asked on every read of the index and of each sheet: the share row's
 * audience when it has one, else the visibility column; public and unlisted open to anyone with the link; private and
 * Specific people only to the owning app, the owner, staff and the share list (thumbnails/private-pictures.js
 * mayReadClosed). A public clip of a closed recording therefore has its pictures, as it has its page: its owner
 * published that clip. test/timeline-sprite-frames.test.js asks both addresses and compares.
 * Two things are stricter than the page: a developer project's sandbox is closed like private whatever its share row
 * says, and an item under review, or cut from something under review, has none.
 *
 * Anyone refused gets exactly the "not found" a missing id gets. Only a public item is cacheable: a ready index for a
 * minute, never a pending one; a sheet for five minutes under its content name, so one that is closed or put under
 * review afterwards is gone from every cache in that time even where nothing purges it. Everything else is `private,
 * no-store`. A share lookup that fails answers 503, never the pictures.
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
const SHEET_PUBLIC = 'public, max-age=300';

const visibilityOf = (record) => record.visibility || (Number(record.is_public) ? 'public' : 'private');

/** The vods or clips row of an object, as { kind, record }, or null. */
async function recordOf(objectId) {
    const vod = await db.get('SELECT * FROM vods WHERE object_id = ? ORDER BY id LIMIT 1', [objectId]);
    if (vod) return { kind: 'vod', record: vod };
    const clip = await db.get('SELECT * FROM clips WHERE object_id = ? ORDER BY id LIMIT 1', [objectId]);
    return clip ? { kind: 'clip', record: clip } : null;
}

/**
 * Is everything an item was cut or joined from there and clear of review? Its clip_of edge, a clip row's vod_id, a
 * recording's parts, and theirs in turn, four deep. Who may see a source does not matter here (see above): review does.
 */
async function sourcesClear(obj, record, seen = new Set()) {
    if (seen.size >= 4 || seen.has(obj.id)) return false;
    seen = new Set(seen).add(obj.id);
    const ids = [];
    if (require('../vod/recordings').isRecording(obj)) {
        const parts = await db.all('SELECT v.object_id FROM media_recording_parts p LEFT JOIN vods v ON v.id = p.vod_id AND v.app_id = ? WHERE p.recording_object_id = ? ORDER BY p.seq',
            [obj.app_id, obj.id]);
        if (!parts.length || parts.length > 200) return false;
        ids.push(...parts.map((x) => x.object_id));
    }
    if (obj.kind === 'clip') {
        const ancestry = await db.all("SELECT to_object_id AS object_id FROM media_relationships WHERE from_object_id = ? AND relation = 'clip_of' LIMIT 2", [obj.id]);
        if (ancestry.length > 1 || (model.parseJson(obj.metadata, {}).utc_clip === true && !ancestry.length)) return false;
        ids.push(...ancestry.map((x) => x.object_id));
    }
    if (record && record.vod_id != null) {
        // A source row that is gone, or has no object, has no review state to ask.
        const vod = await db.get('SELECT object_id FROM vods WHERE id = ?', [Number(record.vod_id)]);
        if (vod && vod.object_id) ids.push(vod.object_id);
    }
    for (const id of new Set(ids)) {
        const src = id ? await model.getObject(id) : null;
        if (!src || !safe(src)) return false;
        const row = await recordOf(src.id);
        if (!(await sourcesClear(src, row && row.record, seen))) return false;
    }
    return true;
}

/** The finished recording or clip behind an object id, or null (still recording, not ready, under review, gone, or a
 *  source that is under review or gone). */
async function targetOf(objectId) {
    if (!OBJECT.test(String(objectId || ''))) return null;
    const obj = await model.getObject(objectId);
    if (!obj || obj.lifecycle_status !== 'ready' || !safe(obj)) return null;
    const found = await recordOf(objectId);
    if (!found) return null;
    const { kind, record } = found;
    if (kind === 'vod' && (record.clips_only || Number(record.is_recording))) return null;
    if (kind === 'clip' && (record.status || 'ready') !== 'ready') return null;
    return await sourcesClear(obj, record) ? { kind, record, object: obj } : null;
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

/** { allowed, cacheable, open } for this request and item (open: anyone with the link may read it, so another site's
 *  player may paint its sheet). A failed lookup throws (the route answers 503). */
async function decide(req, { kind, record }) {
    const visibility = visibilityOf(record);
    let audience = visibility === 'private' ? 'private' : visibility === 'unlisted' ? 'link' : 'public';
    const sharing = req.app && req.app.locals ? req.app.locals.sharing : null;
    if (sharing) {
        const share = await sharing.shareOf(kind, record.id);
        if (share && ['public', 'link', 'people', 'private'].includes(share.audience)) audience = share.audience;
    }
    const { mayReadClosed } = require('../thumbnails/private-pictures');
    const sandbox = await db.isSandboxTenant(record.app_id);
    const closed = sandbox || audience === 'people' || audience === 'private';
    if (closed) {
        await identify(req);
        if (!(await mayReadClosed(req, kind, record))) return { allowed: false, cacheable: false, open: false };
    }
    return { allowed: true, open: !closed, cacheable: !closed && audience === 'public' && visibility === 'public' };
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
    if (layout.sheets) return stillsFrames(objectId, set, durationS);
    const { sampleAt } = require('../jobs/previews');
    const black = new Set(layout.black_tiles);
    const atMs = new Map();
    for (let i = 0; i < layout.count; i++) {
        if (black.has(i)) continue;
        const at = durationS > 0 ? sampleAt(layout, durationS, i) : i * layout.interval_seconds + layout.interval_seconds / 2;
        atMs.set(i, Math.max(0, Math.round(at * 1000)));
    }
    if (!atMs.size) return pending;
    const endMs = Math.round((durationS > 0 ? durationS : layout.count * layout.interval_seconds) * 1000);
    const sheets = [];
    for (const one of set.sheets) {
        const tiles = [];
        for (let i = one.first; i < one.first + one.count; i++) {
            // A sheet's own tile index: its column and row on that sheet.
            if (atMs.has(i)) tiles.push({ index: i - one.first, at_ms: atMs.get(i) });
        }
        if (!tiles.length) continue;
        const last = one.first + one.count >= layout.count;
        sheets.push({
            url: `/v1/timelines/${objectId}/sheets/${sheetName(one.object)}`,
            from_ms: Math.round(one.first * layout.interval_seconds * 1000),
            to_ms: last ? endMs : Math.round((one.first + one.count) * layout.interval_seconds * 1000),
            cols: layout.columns, rows: one.rows, tile_w: layout.tile_width, tile_h: layout.tile_height, tiles,
        });
    }
    // One interval, 5 to 30 s (the contract's most, media/frames-preview.v1.json).
    return { status: 'ready', max_distance_ms: Math.min(30000, Math.max(5000, Math.ceil(layout.interval_seconds * 1000))), sheets, recent: [] };
}

/**
 * The frames block of an app's own stills (vod/stills-sprite.js): every tile at the moment it was taken, as sent. A
 * sheet reaches from its first tile to the next sheet's first (the first from 0, the last to the end); the reach is
 * the widest half-gap between two stills, or the edge to the first or last one, 5 to 30 s.
 */
function stillsFrames(objectId, set, durationS) {
    const ats = set.sheets.flatMap((one) => one.tiles.map((t) => t.at_ms));
    const endMs = Math.max(Math.round(durationS * 1000), ats[ats.length - 1]);
    let reach = Math.max(ats[0], endMs - ats[ats.length - 1]);
    for (let i = 1; i < ats.length; i++) reach = Math.max(reach, Math.ceil((ats[i] - ats[i - 1]) / 2));
    const sheets = set.sheets.map((one, k) => ({
        url: `/v1/timelines/${objectId}/sheets/${sheetName(one.object)}`,
        from_ms: k ? one.tiles[0].at_ms : 0,
        to_ms: k + 1 < set.sheets.length ? set.sheets[k + 1].tiles[0].at_ms : endMs,
        cols: one.cols, rows: one.rows, tile_w: set.layout.tile_width, tile_h: set.layout.tile_height,
        tiles: one.tiles.map((t) => ({ index: t.index, at_ms: t.at_ms })),
    }));
    return { status: 'ready', max_distance_ms: Math.min(30000, Math.max(5000, reach)), sheets, recent: [] };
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
        // A pending answer is never kept: the player asks again in 30 s and must see the sheet that finished meanwhile.
        res.set('Cache-Control', d.cacheable && frames.status === 'ready' ? INDEX_PUBLIC : 'private, no-store');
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
        const one = set && set.sheets.find((x) => sheetName(x.object) === req.params.name);
        if (!one) return notFound(res);
        const bytes = await storyboard.sheetBytes(one.object);
        if (!bytes) return notFound(res);
        res.set({
            'Cache-Control': d.cacheable ? SHEET_PUBLIC : 'private, no-store',
            'Content-Type': m[2] === 'webp' ? 'image/webp' : 'image/jpeg',
            'Content-Length': String(bytes.length),
            'X-Content-Type-Options': 'nosniff',
            // Another site's player (openvibe.video) may paint a public or unlisted sheet; a closed one stays on this site.
            'Cross-Origin-Resource-Policy': d.open ? 'cross-origin' : 'same-site',
        });
        if (d.cacheable) res.set('Access-Control-Allow-Origin', '*');
        return req.method === 'HEAD' ? res.end() : res.end(bytes);
    } catch (err) { return res.headersSent ? res.end() : unavailable(res, err); }
}

module.exports = { index, sheet, framesFor, targetOf, decide, sheetName };
