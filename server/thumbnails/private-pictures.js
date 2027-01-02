/**
 * OpenVibe.Media — a recording or clip made private takes its pictures with it (the owner's card, 12-23).
 *
 * /t/<name> answered anyone who had saved the address of a private item's thumbnail or hover preview, and Cloudflare
 * kept the public copy for a week (`public, max-age=604800, immutable`); on 12-23 1,031 files were renamed by hand.
 *
 *   rename(kind, id)        each of thumbnail_url, preview_url and preview_webm_url that names the item's own file gets
 *                           a new random name: a hard link, the row updated (only while it is still private and still
 *                           names the old files), then the old name unlinked. The old addresses are purged at
 *                           Cloudflare (when configured), written down first in media_picture_purges so a purge that
 *                           fails is sent again. A missing file keeps its column; nothing fails the change.
 *   closeObject(id)         a native object made private: /o/<id> (and its seek-bar index) purged the same way.
 *   sweepPurges()           the purges Cloudflare has not confirmed, sent again with backoff until it does, or until
 *                           the old answer's max-age (7 days) has run out at the edge.
 *   gate(req, kind, id, n)  /t/ of an item's picture: a private (or developer sandbox) item's answers only its owning app (key), the owner
 *                           or a staff member signed in to Media, a member of its share list, or a signed picture URL.
 *   pictureUrl(kind, row, url, { hls })  a private row's picture URL, signed, for the item's own API answer (never an
 *                           event payload: `hls: false`), so the owner's pages keep their pictures.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('../db/database');
const signing = require('../objects/signing');

const COLUMNS = ['thumbnail_url', 'preview_url', 'preview_webm_url'];
const tableOf = (kind) => (kind === 'clip' ? 'clips' : 'vods');
const dir = () => path.resolve(config.thumbnails.path);
const isPrivate = (row) => (row.visibility || (Number(row.is_public) ? 'public' : 'private')) === 'private';
const OPEN_AUDIENCES = ['public', 'link'];
// A recording's or clip's seek-bar index and sheet (server/timelines/sprite-frames.js) live under its object id.
const OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const TIMELINE_MOUNTS = ['/v1/timelines', '/api/v1/timelines'];
const PRIVATE_SQL = "COALESCE(NULLIF(visibility, ''), CASE WHEN is_public = 1 THEN 'public' ELSE 'private' END) = 'private'";

/** The file name a stored picture URL names when it is this item's own (/t/, or the first preview release's /p/). */
function ownName(kind, id, url) {
    if (!url) return null;
    const s = String(url);
    if (/^https?:\/\//i.test(s) && !s.startsWith(`${config.publicUrl}/`)) return null;
    let p;
    try { p = new URL(s, 'http://media.invalid').pathname; } catch { return null; }
    const m = /^\/(?:t|p|api\/thumbnails)\/([A-Za-z0-9._-]+)$/.exec(p);
    return m && m[1].startsWith(`${kind}-${id}-`) ? m[1] : null;
}

/** A name nobody can work out from the old one: the item's prefix (the routes find the item by it), the time and 20
 *  random digits (the shape preview and colour names already have), and the colour a thumbnail's name carried. */
function freshName(kind, id, old) {
    const digits = (BigInt(`0x${crypto.randomBytes(9).toString('hex')}`) % (10n ** 20n)).toString().padStart(20, '0');
    const colour = /-\d{10,}(-[0-9a-f]{6})\.[a-z]+$/i.exec(old);
    return `${kind}-${id}-${Date.now()}${digits}${colour ? colour[1] : ''}${path.extname(old)}`;
}

async function rename(kind, id, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    const out = { renamed: 0, missing: 0, purge: Promise.resolve(null) };
    const table = tableOf(kind);
    const row = await db.get(`SELECT id, visibility, is_public, object_id, ${COLUMNS.join(', ')} FROM ${table} WHERE id = ?`, [Number(id)]);
    if (!row || !isPrivate(row)) return out;
    const old = [];
    // Its seek-bar index and sheet were cacheable while it was public: they leave Cloudflare's cache with the pictures.
    if (OBJECT_ID.test(String(row.object_id || ''))) old.push(String(row.object_id));
    const moves = [];
    for (const col of COLUMNS) {
        const from = ownName(kind, row.id, row[col]);
        if (!from || old.includes(from)) continue;
        old.push(from);
        const to = freshName(kind, row.id, from);
        try {
            fs.linkSync(path.join(dir(), from), path.join(dir(), to));
            moves.push({ col, from, to });
        } catch (err) {
            if (err.code === 'ENOENT') out.missing++;
            else console.warn(`[Pictures] ${kind} ${row.id}: ${from} not linked (${err.code || err.message}); its route still refuses strangers`);
        }
    }
    if (moves.length) {
        // Compare and set: a second change at the same time, a new picture or an undo to public in between wins, and
        // this one takes its links back.
        let done = null;
        try {
            done = await db.withObject(kind, row.id, async () => await db.get(
                `UPDATE ${table} SET ${moves.map((m) => `${m.col} = ?`).join(', ')} WHERE id = ? AND ${PRIVATE_SQL} AND ${moves.map((m) => `${m.col} = ?`).join(' AND ')} RETURNING id`,
                [...moves.map((m) => `/t/${m.to}`), row.id, ...moves.map((m) => row[m.col])]));
        } catch (err) { console.warn(`[Pictures] ${kind} ${row.id}: row not renamed (${err.message})`); }
        for (const m of moves) {
            try { fs.unlinkSync(path.join(dir(), done ? m.from : m.to)); } catch { /* gone already */ }
        }
        if (done) out.renamed = moves.length;
    }
    // The old addresses leave Cloudflare's cache whatever happened above: a cached copy is the leak. They are written
    // down before the purge is sent, so one that fails, times out or dies with the process is sent again by sweepPurges().
    await remember(old, now());
    out.purge = settle(old, fetchImpl, now, `${kind} ${row.id}`);
    return out;
}

const purgeConfigured = () => !!(config.cloudflare && config.cloudflare.purgeToken && config.cloudflare.zoneId);
// The old public answer was `max-age=604800`: past that (and an hour's margin) the edge has dropped it by itself.
const EDGE_MAX_AGE_MS = (7 * 24 + 1) * 3600 * 1000;
const PURGE_BATCH = 30;
const RETRY_MAX_MS = 6 * 3600 * 1000;

/** Write down the names whose purge Cloudflare has still to confirm (only while the purge is configured). */
async function remember(names, nowMs) {
    if (!names.length || !purgeConfigured()) return;
    try {
        await db.run(`INSERT INTO media_picture_purges (name, created_ms, next_ms) VALUES ${names.map(() => '(?, ?, ?)').join(', ')}
            ON CONFLICT (name) DO NOTHING`, names.flatMap((n) => [n, nowMs, nowMs]));
    } catch (err) { console.warn(`[Pictures] ${names.length} purge(s) not written down (${err.message}); they are sent once`); }
}

/** Send one purge; a confirmed one is crossed off, a failed one waits for the sweep (1 min, doubling, at most 6 h). */
async function settle(names, fetchImpl, now, label) {
    try {
        const r = await purge(names, fetchImpl);
        if (r) await db.run('DELETE FROM media_picture_purges WHERE name = ANY(?)', [names]).catch((err) => console.warn(`[Pictures] purge done, not crossed off (${err.message})`));
        return r;
    } catch (err) {
        console.warn(`[Pictures] ${label}: Cloudflare purge failed (${err.message}); ${names.length} old address(es) are sent again`);
        await db.run(`UPDATE media_picture_purges SET attempts = attempts + 1, last_error = ?,
                next_ms = (? + LEAST(?, 60000 * POWER(2, LEAST(attempts, 20))))::bigint WHERE name = ANY(?)`,
        [String(err.message).slice(0, 300), now(), RETRY_MAX_MS, names]).catch((e) => console.warn(`[Pictures] purge retry not scheduled (${e.message})`));
        return { ok: false };
    }
}

/** The purges Cloudflare has not confirmed, sent again when due (server/index.js, every 5 minutes). */
async function sweepPurges({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    const out = { sent: 0, failed: 0, expired: 0 };
    if (!purgeConfigured()) return out;
    const t = now();
    out.expired = (await db.all('DELETE FROM media_picture_purges WHERE created_ms < ? RETURNING name', [t - EDGE_MAX_AGE_MS])).length;
    for (let round = 0; round < 20; round++) {
        const names = (await db.all('SELECT name FROM media_picture_purges WHERE next_ms <= ? ORDER BY next_ms, name LIMIT ?', [t, PURGE_BATCH])).map((r) => r.name);
        if (!names.length) break;
        const r = await settle(names, fetchImpl, now, 'retry');
        if (!r || !r.ok) { out.failed += names.length; break; }   // Cloudflare is still failing: the rest wait their turn
        out.sent += names.length;
    }
    return out;
}

/** Purge the old names' URLs (/t/ and /p/) and their ?w=&fmt= variants (by prefix), and for an object id its seek-bar
 *  index and every sheet under it (by prefix). Off when not configured. */
async function purge(names, fetchImpl) {
    const { purgeToken, zoneId } = config.cloudflare || {};
    if (!names.length || !purgeToken || !zoneId) return null;
    const base = config.publicUrl;
    const host = new URL(base).host;
    const call = async (body) => {
        const r = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache`, {
            method: 'POST', headers: { Authorization: `Bearer ${purgeToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
        });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j || j.success !== true) throw new Error(`Cloudflare answered ${r.status}`);
    };
    const pictures = names.filter((n) => !OBJECT_ID.test(n));
    const objects = names.filter((n) => OBJECT_ID.test(n));
    // An object's own bytes at /o/<id> too (public answers are `max-age=3600`), with its sizes and HLS under it by prefix.
    const files = [...pictures.flatMap((n) => [`${base}/t/${n}`, `${base}/p/${n}`]),
        ...objects.flatMap((id) => [...TIMELINE_MOUNTS.map((m) => `${base}${m}/${id}`), `${base}/o/${id}`])];
    const prefixes = [...pictures.map((n) => `${host}/t/${n}`),
        ...objects.flatMap((id) => [...TIMELINE_MOUNTS.map((m) => `${host}${m}/${id}/`), `${host}/o/${id}`])];
    for (let i = 0; i < files.length; i += 30) await call({ files: files.slice(i, i + 30) });
    for (let i = 0; i < prefixes.length; i += 30) await call({ prefixes: prefixes.slice(i, i + 30) });
    return { ok: true, files: files.length };
}

/** { private, allowed } for /t/<name> of an item; a lookup that failed throws (the route answers 503, never the file). */
async function gate(req, kind, id, name) {
    const row = await db.get(`SELECT id, app_id, user_id, visibility, is_public FROM ${tableOf(kind)} WHERE id = ?`, [Number(id)]);
    // A developer project's sandbox item is never public (ADR-014), whatever its column says: its pictures are closed
    // like a private item's, as its bytes are on /v and /c.
    if (!row || (!isPrivate(row) && !(await db.isSandboxTenant(row.app_id)))) return { private: false, allowed: true };
    return { private: true, allowed: await mayReadClosed(req, kind, row, name) };
}

/** May this request read a closed (private or Specific-people) item's pictures: its owning app (key), the owner or a
 *  staff member signed in to Media, a member of its share list, or (with `name`) a signed picture URL. A lookup that
 *  failed throws. Also the seek-bar sheets' check (server/timelines/sprite-frames.js). */
async function mayReadClosed(req, kind, row, name = null) {
    if ((req.authType === 'app' || req.authType === 'user') && req.appId === row.app_id) {
        if (req.authType === 'app' || (req.userId != null && String(row.user_id) === String(req.userId))) return true;
    }
    if (name && req.query && req.query.sig && signing.verifyPicture(name, req.query.exp, String(req.query.sig))) return true;
    const claims = req.shareClaims;
    if (claims) {
        const sharingLib = require('../sharing');
        const viewer = sharingLib.shareViewer(claims);
        if (viewer && viewer.staff) return true;
        const obj = await db.get('SELECT owner_subject FROM media_objects WHERE legacy_ref = ?', [`legacy:${row.app_id}:${kind}:${row.id}`]);
        if (viewer && obj && obj.owner_subject && obj.owner_subject === viewer.subject.id) return true;
        const sharing = req.app && req.app.locals ? req.app.locals.sharing : null;
        // canView admits everybody to a public or link audience: a closed item whose share row says so (a sandbox's,
        // or a row the column has not caught up with yet) does not ask it, so only the checks above open it. A people
        // or private row asks it for its list and a pending transfer.
        if (sharing) {
            const share = typeof sharing.shareOf === 'function' ? await sharing.shareOf(kind, row.id) : null;
            if (share && OPEN_AUDIENCES.includes(share.audience)) return false;
            if (await sharing.canView(kind, row.id, claims)) return true;
        }
    }
    return false;
}

// A developer project's sandbox tenant id (db.projectTenantId): its pictures are closed like a private item's (gate).
// Only ever signs more: a sandbox item's own answer and its signed watch page keep their pictures.
const SANDBOX_TENANT = /^prj_[0-9A-Za-z]+-sandbox$/;
function pictureUrl(kind, row, url, { hls } = {}) {
    if (!url || !row || hls === false || (!isPrivate(row) && !SANDBOX_TENANT.test(String(row.app_id || '')))) return url;
    const name = ownName(kind, row.id, url);
    return name ? `${url}${String(url).includes('?') ? '&' : '?'}${signing.signedPictureQuery(name)}` : url;
}

/**
 * A native object made private (PUT /api/v2/:app/objects/:id/visibility): its public answers leave Cloudflare's cache,
 * written down first so a purge that fails is sent again by sweepPurges(). Never throws; off when not configured.
 */
async function closeObject(id, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    if (!OBJECT_ID.test(String(id || ''))) return null;
    await remember([String(id)], now());
    return await settle([String(id)], fetchImpl, now, `object ${id}`);
}

module.exports = { rename, closeObject, gate, mayReadClosed, pictureUrl, ownName, purge, sweepPurges, COLUMNS };
