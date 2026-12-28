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
 * sprite job filled black for missing footage are left out, and max_distance_ms stops at the edges of their half-open
 * intervals (reachOf, the tile before a gap listed up to 1 ms early), so a gap shows no fake picture and no
 * neighbour's either, from its first ms to its last. No `ranges`: the page then paints the whole duration of the
 * video it plays.
 *
 * Access is the object's own, asked on every read of the index and of each sheet, by the watch page's rules
 * (server/public/routes.js serveMediaRecord): the share row's audience when it has one, else the visibility column;
 * public and unlisted open to anyone with the link; private and Specific people only to the owning app, the owner,
 * staff and the share list (thumbnails/private-pictures.js mayReadClosed); a developer project's sandbox is closed
 * like private, whatever its share row says. The object must be ready and clear of review, and so must every source
 * of a clip (sourcesOf, the timeline service's rule). Anyone refused gets exactly the "not found" a missing id gets.
 * Only a public item with public sources is cacheable (a ready index a minute, never a pending one; sheets an hour
 * under their content name); everything else is `private, no-store`. A share lookup that fails answers 503, never
 * the pictures.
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
// An hour, not a year: an item made private is purged at the edge with its pictures (private-pictures.js rename), and
// where no purge is configured keeps its old public copy at most this long.
const SHEET_PUBLIC = 'public, max-age=3600, immutable';

const visibilityOf = (record) => record.visibility || (Number(record.is_public) ? 'public' : 'private');

/** The vods or clips row of an object, as { kind, record }, or null. */
async function recordOf(objectId) {
    const vod = await db.get('SELECT * FROM vods WHERE object_id = ? ORDER BY id LIMIT 1', [objectId]);
    if (vod) return { kind: 'vod', record: vod };
    const clip = await db.get('SELECT * FROM clips WHERE object_id = ? ORDER BY id LIMIT 1', [objectId]);
    return clip ? { kind: 'clip', record: clip } : null;
}

/**
 * What a clip's (or a joined recording's) sources add to its access, by the timeline service's rule
 * (service.js sourcePolicy): each source (its clip_of edge, the clip row's vod_id, a recording's parts, and theirs in
 * turn) must exist and be clear of review, or the item is missing; a private source opens it only to whoever may read
 * that source; a source that is not public makes it uncacheable. null when a source refuses.
 */
async function sourcesOf(obj, record, out = { closed: false, gates: [] }, seen = new Set()) {
    if (seen.size >= 4 || seen.has(obj.id)) return null;
    seen = new Set(seen).add(obj.id);
    const sources = [];
    if (require('../vod/recordings').isRecording(obj)) {
        const parts = await db.all('SELECT v.object_id, v.visibility FROM media_recording_parts p LEFT JOIN vods v ON v.id = p.vod_id AND v.app_id = ? WHERE p.recording_object_id = ? ORDER BY p.seq',
            [obj.app_id, obj.id]);
        if (!parts.length || parts.length > 200) return null;
        sources.push(...parts);
    }
    if (obj.kind === 'clip') {
        const ancestry = await db.all("SELECT to_object_id AS object_id FROM media_relationships WHERE from_object_id = ? AND relation = 'clip_of' LIMIT 2", [obj.id]);
        if (ancestry.length > 1 || (model.parseJson(obj.metadata, {}).utc_clip === true && !ancestry.length)) return null;
        sources.push(...ancestry);
    }
    if (record && record.vod_id != null) {
        const vod = await db.get('SELECT * FROM vods WHERE id = ?', [Number(record.vod_id)]);
        if (vod && !sources.some((p) => p.object_id && p.object_id === vod.object_id)) {
            if (!vod.object_id) {
                // A source with no object has no review state to ask: its own visibility still closes the clip.
                if (visibilityOf(vod) === 'private') out.gates.push({ kind: 'vod', record: vod });
                if (visibilityOf(vod) !== 'public') out.closed = true;
            } else sources.push({ object_id: vod.object_id });
        }
    }
    for (const p of sources) {
        const src = p.object_id ? await model.getObject(p.object_id) : null;
        if (!src || !safe(src)) return null;
        const row = await recordOf(src.id);
        const isPrivate = src.visibility === 'private' || p.visibility === 'private' || (row && visibilityOf(row.record) === 'private');
        if (isPrivate) {
            if (!row) return null;   // nobody can be shown to read a private source that has no row
            out.gates.push(row);
        }
        if (src.visibility !== 'public' || (p.visibility && p.visibility !== 'public') || (row && visibilityOf(row.record) !== 'public')) out.closed = true;
        if (!(await sourcesOf(src, row && row.record, out, seen))) return null;
    }
    return out;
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
    const sources = await sourcesOf(obj, record);
    return sources ? { kind, record, object: obj, sources } : null;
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
async function decide(req, { kind, record, sources = { closed: false, gates: [] } }) {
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
    if (closed || sources.gates.length) await identify(req);
    if (closed && !(await mayReadClosed(req, kind, record))) return { allowed: false, cacheable: false, open: false };
    for (const gate of sources.gates) {
        if (!(await mayReadClosed(req, gate.kind, gate.record))) return { allowed: false, cacheable: false, open: false };
    }
    const open = !closed && !sources.gates.length;
    return { allowed: true, open, cacheable: open && !sources.closed && audience === 'public' && visibility === 'public' };
}

/** The sheet's content name: it changes whenever a new sheet replaces the old one. */
function sheetName(variant) {
    const token = crypto.createHash('sha256')
        .update([variant.id, variant.content_hash || '', variant.size_bytes || 0, variant.updated_at || variant.created_at || ''].join(':'))
        .digest('hex').slice(0, 16);
    return `${token}.${variant.mime_type === 'image/webp' ? 'webp' : 'jpg'}`;
}

/**
 * How far from its own moment a tile may illustrate the bar (max_distance_ms), and the moment it is listed at (at_ms).
 * The player shows the nearest tile no farther than this distance, the distance itself included (ov-timeline frameFor
 * `best.d <= maxD`), and the index has no ranges to fence a missing tile off, so the distance alone keeps a gap
 * empty. A missing tile's interval is half-open, [j·interval, (j+1)·interval) in whole ms: its first ms must be out of
 * reach of the tile before it, and the first ms after it within reach of the tile after it. A tile listed exactly at
 * the reach from the gap's first ms (mid-interval tiles always are) would still show there. So that tile is listed
 * 1 ms earlier, never more: the last ms before the gap still shows it, the gap's first ms no longer does. The
 * contract's integers leave no other way: one reach for the whole bar, the edge after the gap needs it equal to the
 * next tile's distance and the edge before needs one less. A tile alone between two missing intervals has to be more
 * than the reach from both, so its interval must be at least twice the reach plus 1 ms. When it is not (an even
 * number of ms), the reach drops to fit: the gaps stay empty, and each tile edge loses 1 ms. Without a missing
 * tile it stays a full interval (at least 5 s); never above the contract's 30 s (media/frames-preview.v1.json),
 * never below its 1 ms. Returns { reach, anchors } (anchors: tile index → at_ms).
 */
function reachOf(layout, black, atMs) {
    const intervalMs = layout.interval_seconds * 1000;
    const startOf = (j) => Math.round(j * intervalMs);
    const missing = (j) => j >= 0 && j < layout.count && black.has(j);
    let reach = Math.min(30000, Math.max(5000, Math.ceil(intervalMs)));
    for (const j of black) {
        if (j >= layout.count) continue;
        if (atMs.has(j - 1)) reach = Math.min(reach, startOf(j) - atMs.get(j - 1));
        if (atMs.has(j + 1)) reach = Math.min(reach, atMs.get(j + 1) - startOf(j + 1));
    }
    for (const i of atMs.keys()) {
        if (missing(i - 1) && missing(i + 1)) reach = Math.min(reach, Math.floor((startOf(i + 1) - startOf(i) - 1) / 2));
    }
    reach = Math.max(1, reach);
    const anchors = new Map(atMs);
    for (const [i, at] of atMs) {
        if (missing(i + 1)) anchors.set(i, Math.max(0, Math.min(at, startOf(i + 1) - reach - 1)));
    }
    return { reach, anchors };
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
    const atMs = new Map();
    for (let i = 0; i < layout.count; i++) {
        if (black.has(i)) continue;
        const at = durationS > 0 ? sampleAt(layout, durationS, i) : i * layout.interval_seconds + layout.interval_seconds / 2;
        atMs.set(i, Math.max(0, Math.round(at * 1000)));
    }
    if (!atMs.size) return pending;
    // One reach for the whole bar, over the sprite's own tile numbers: the player picks the nearest tile from every
    // sheet at once (ov-timeline frameFor), so a gap at a sheet's edge is fenced off like one inside a sheet.
    const { reach, anchors } = reachOf(layout, black, atMs);
    const endMs = Math.round((durationS > 0 ? durationS : layout.count * layout.interval_seconds) * 1000);
    const sheets = [];
    for (const s of set.sheets) {
        const tiles = [];
        for (let i = s.first; i < s.first + s.count; i++) {
            // A sheet's own tile index: its column and row on that sheet.
            if (anchors.has(i)) tiles.push({ index: i - s.first, at_ms: anchors.get(i) });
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
    return { status: 'ready', max_distance_ms: reach, sheets, recent: [] };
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
        const one = set && set.sheets.find((s) => sheetName(s.object) === req.params.name);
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
