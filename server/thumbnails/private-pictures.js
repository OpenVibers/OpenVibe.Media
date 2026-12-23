/**
 * OpenVibe.Media — a recording or clip made private takes its pictures with it (the owner's card, 12-23).
 *
 * /t/<name> answered anyone who had saved the address of a private item's thumbnail or hover preview, and Cloudflare
 * kept the public copy for a week (`public, max-age=604800, immutable`); on 12-23 1,031 files were renamed by hand.
 *
 *   rename(kind, id)        each of thumbnail_url, preview_url and preview_webm_url that names the item's own file gets
 *                           a new random name: a hard link, the row updated (only while it is still private and still
 *                           names the old files), then the old name unlinked. The old addresses are purged at
 *                           Cloudflare (when configured). A missing file keeps its column; nothing fails the change.
 *   gate(req, kind, id, n)  /t/ of an item's picture: a private item's answers only its owning app (key), the owner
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

async function rename(kind, id, { fetchImpl = globalThis.fetch } = {}) {
    const out = { renamed: 0, missing: 0, purge: Promise.resolve(null) };
    const table = tableOf(kind);
    const row = await db.get(`SELECT id, visibility, is_public, ${COLUMNS.join(', ')} FROM ${table} WHERE id = ?`, [Number(id)]);
    if (!row || !isPrivate(row)) return out;
    const old = [];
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
    // The old addresses leave Cloudflare's cache whatever happened above: a cached copy is the leak.
    out.purge = purge(old, fetchImpl).catch((err) => {
        console.warn(`[Pictures] ${kind} ${row.id}: Cloudflare purge failed (${err.message}); ${old.length} old address(es) may stay cached`);
        return { ok: false };
    });
    return out;
}

/** Purge the old names' URLs (/t/ and /p/) and their ?w=&fmt= variants (by prefix). Off when not configured. */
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
    const files = names.flatMap((n) => [`${base}/t/${n}`, `${base}/p/${n}`]);
    for (let i = 0; i < files.length; i += 30) await call({ files: files.slice(i, i + 30) });
    await call({ prefixes: names.map((n) => `${host}/t/${n}`) });
    return { ok: true, files: files.length };
}

/** { private, allowed } for /t/<name> of an item; a lookup that failed throws (the route answers 503, never the file). */
async function gate(req, kind, id, name) {
    const row = await db.get(`SELECT id, app_id, user_id, visibility, is_public FROM ${tableOf(kind)} WHERE id = ?`, [Number(id)]);
    if (!row || !isPrivate(row)) return { private: false, allowed: true };
    const yes = { private: true, allowed: true };
    if ((req.authType === 'app' || req.authType === 'user') && req.appId === row.app_id) {
        if (req.authType === 'app' || (req.userId != null && String(row.user_id) === String(req.userId))) return yes;
    }
    if (req.query && req.query.sig && signing.verifyPicture(name, req.query.exp, String(req.query.sig))) return yes;
    const claims = req.shareClaims;
    if (claims) {
        const sharingLib = require('../sharing');
        const viewer = sharingLib.shareViewer(claims);
        if (viewer && viewer.staff) return yes;
        const obj = await db.get('SELECT owner_subject FROM media_objects WHERE legacy_ref = ?', [`legacy:${row.app_id}:${kind}:${row.id}`]);
        if (viewer && obj && obj.owner_subject && obj.owner_subject === viewer.subject.id) return yes;
        const sharing = req.app && req.app.locals ? req.app.locals.sharing : null;
        if (sharing && await sharing.canView(kind, row.id, claims)) return yes;
    }
    return { private: true, allowed: false };
}

function pictureUrl(kind, row, url, { hls } = {}) {
    if (!url || !row || hls === false || !isPrivate(row)) return url;
    const name = ownName(kind, row.id, url);
    return name ? `${url}${String(url).includes('?') ? '&' : '?'}${signing.signedPictureQuery(name)}` : url;
}

module.exports = { rename, gate, pictureUrl, ownName, purge, COLUMNS };
