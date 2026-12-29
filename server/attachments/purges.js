/**
 * OpenVibe.Media — a deleted composer attachment leaves Cloudflare's cache too.
 *
 * /a/<id>/<name>, /a/<id>/thumb.jpg and /a/<id>/playback.mp4 are answered `public, max-age=31536000, immutable`, and
 * openvibe.media sits behind Cloudflare, so a copy stays at the edge after the row and folder are gone. Every way an
 * attachment goes (DELETE /api/v1/attachments/:id, the expiry sweep, account erasure) calls:
 *
 *   remember(ids)   before anything is deleted: the ids are written down in media_attachment_purges (a failure throws,
 *                   so the caller deletes nothing and tries again).
 *   send(ids)       after: the prefix <host>/a/<id>/ of each is purged at Cloudflare; a failed one is sent again by
 *                   sweepPurges() with backoff (1 min, doubling, at most 6 h) until Cloudflare confirms or the year's
 *                   max-age has run out at the edge.
 *
 * A response that was already being read when the folder went still finishes (the open file outlives its removal)
 * and Cloudflare may store it after the first purge. So an id is crossed off only once Cloudflare has confirmed a
 * purge sent at least SETTLE_MS after it was written down: a confirmed purge before that is sent once more, by the
 * sweep, when the hour is up.
 *
 * Off (nothing written, nothing sent) while MEDIA_CLOUDFLARE_PURGE_TOKEN and MEDIA_CLOUDFLARE_ZONE_ID are unset, the same
 * switch server/thumbnails/private-pictures.js uses.
 */
'use strict';

const config = require('../config');
const db = require('../db/database');

const configured = () => !!(config.cloudflare && config.cloudflare.purgeToken && config.cloudflare.zoneId);
// The answer was `max-age=31536000`: past that (and a day's margin) the edge has dropped it by itself.
const EDGE_MAX_AGE_MS = 366 * 24 * 3600 * 1000;
const BATCH = 30;
const RETRY_MAX_MS = 6 * 3600 * 1000;
// Longer than any response of a file of at most 300 MB that was already running when the attachment went.
const SETTLE_MS = 3600 * 1000;

// Written again by a delete tried again (one that failed after it was written down): the hour then counts from this
// try, when the folder really goes, and the purge is due at once.
// An erased account can hold tens of thousands: written REMEMBER_BATCH at a time, so no insert passes PostgreSQL's
// 65,535 bind parameters. One that fails throws after the earlier batches went in; the caller deletes nothing and
// the next try writes them again.
const REMEMBER_BATCH = 1000;
async function remember(ids, nowMs = Date.now()) {
    if (!ids.length || !configured()) return;
    for (let i = 0; i < ids.length; i += REMEMBER_BATCH) {
        const part = ids.slice(i, i + REMEMBER_BATCH);
        await db.run(`INSERT INTO media_attachment_purges (attachment_id, created_ms, next_ms) VALUES ${part.map(() => '(?, ?, ?)').join(', ')}
            ON CONFLICT (attachment_id) DO UPDATE SET created_ms = EXCLUDED.created_ms, next_ms = EXCLUDED.next_ms`, part.flatMap((id) => [id, nowMs, nowMs]));
    }
}

/** Purge the ids' prefixes at Cloudflare; throws on anything but a confirmed success. */
async function purge(ids, fetchImpl) {
    const { purgeToken, zoneId } = config.cloudflare;
    const host = new URL(config.publicUrl).host;
    for (let i = 0; i < ids.length; i += BATCH) {
        const r = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache`, {
            method: 'POST', headers: { Authorization: `Bearer ${purgeToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ prefixes: ids.slice(i, i + BATCH).map((id) => `${host}/a/${encodeURIComponent(id)}/`) }),
            signal: AbortSignal.timeout(10000),
        });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j || j.success !== true) throw new Error(`Cloudflare answered ${r.status}`);
    }
}

/** Send the purge of these ids now. Never throws: a failure stays written down for the sweep. */
async function send(ids, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    if (!ids.length || !configured()) return { ok: null };
    const sentMs = now();
    try {
        await purge(ids, fetchImpl);
        // Crossed off when this purge went out after the settle time; one sent sooner is sent again when it is up.
        await db.run('DELETE FROM media_attachment_purges WHERE attachment_id = ANY(?) AND created_ms <= ?', [ids, sentMs - SETTLE_MS])
            .catch((err) => console.warn(`[Attachments] purge done, not crossed off (${err.message})`));
        await db.run('UPDATE media_attachment_purges SET next_ms = created_ms + ? WHERE attachment_id = ANY(?) AND created_ms > ?', [SETTLE_MS, ids, sentMs - SETTLE_MS])
            .catch((err) => console.warn(`[Attachments] purge done, second purge not scheduled (${err.message})`));
        return { ok: true };
    } catch (err) {
        console.warn(`[Attachments] Cloudflare purge failed (${err.message}); ${ids.length} attachment address(es) are sent again`);
        await db.run(`UPDATE media_attachment_purges SET attempts = attempts + 1, last_error = ?,
                next_ms = (? + LEAST(?, 60000 * POWER(2, LEAST(attempts, 20))))::bigint WHERE attachment_id = ANY(?)`,
        [String(err.message).slice(0, 300), sentMs, RETRY_MAX_MS, ids]).catch((e) => console.warn(`[Attachments] purge retry not scheduled (${e.message})`));
        return { ok: false };
    }
}

/** The purges Cloudflare has not confirmed, sent again when due (server/index.js, every 5 minutes). */
async function sweepPurges({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    const out = { sent: 0, failed: 0, expired: 0 };
    if (!configured()) return out;
    const t = now();
    out.expired = (await db.all('DELETE FROM media_attachment_purges WHERE created_ms < ? RETURNING attachment_id', [t - EDGE_MAX_AGE_MS])).length;
    for (let round = 0; round < 20; round++) {
        const ids = (await db.all('SELECT attachment_id FROM media_attachment_purges WHERE next_ms <= ? ORDER BY next_ms, attachment_id LIMIT ?', [t, BATCH]))
            .map((r) => r.attachment_id);
        if (!ids.length) break;
        const r = await send(ids, { fetchImpl, now });
        if (!r.ok) { out.failed += ids.length; break; }   // Cloudflare is still failing: the rest wait their turn
        out.sent += ids.length;
    }
    return out;
}

module.exports = { remember, send, sweepPurges, SETTLE_MS, REMEMBER_BATCH };
