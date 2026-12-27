/**
 * OpenVibe.Media — the audio-description track for a watch page (X1, consent plan 2026-10-31, "AI and data").
 *
 * Live owns the scene notes and the speech timeline, and serves the WebVTT at
 * /api/vods/:id/descriptions.vtt and /api/clips/:id/descriptions.vtt. This module puts the track on the same
 * origin as the page (`/v/:id/descriptions.vtt`) so the shared player can load it without cross-origin track
 * rules, and so Media applies its own visibility rule before asking:
 *
 *   public / unlisted  anyone may read it (the page and its track are cacheable);
 *   private            only when the viewer is signed in to this site: that Network session cookie is forwarded
 *                      to Live, the one service that can check this person owns the item. Nothing private is cached.
 *
 * Only Live's media is described: other apps have no scene-note timeline behind them. A missing item, another
 * app's item, a private item the caller cannot prove, Live being down, or no notes to describe all answer the
 * same 404 as a missing media id.
 */
'use strict';

const db = require('../db/database');
const frames = require('../thumbnails/live-frame-service');

const CACHE_TTL_MS = 60_000;
const _cache = new Map();      // "vod:100" → { at, vtt }
const _inFlight = new Map();

function notFound(res) {
    return res.status(404).json({ error: 'Not found' });
}

function recordVisibility(record) {
    return record.visibility || (record.is_public ? 'public' : 'private');
}

/**
 * A private item's caller: the site's own Network session, forwarded to Live, which is the service that knows
 * whether this person owns the item. An app key or a signed playback URL proves playback to Media (serveMediaRecord
 * uses them), but it does not prove the owner to Live, so it cannot ask Live for the private description.
 */
function mayAskPrivate(record, req, kind) {
    const token = req.cookies && req.cookies.ov_token;
    return typeof token === 'string' && token.length > 0 && token.length < 4096;
}

async function fromLive(kind, id, req) {
    const base = frames.APP_INTERNAL_URLS.live;
    if (!base) return null;
    const path = `${String(base).replace(/\/+$/, '')}/api/${kind === 'clip' ? 'clips' : 'vods'}/${encodeURIComponent(id)}/descriptions.vtt`;
    const headers = {};
    const token = req.cookies && req.cookies.ov_token;
    if (typeof token === 'string' && token.length > 0 && token.length < 4096) headers.Authorization = `Bearer ${token}`;
    try {
        const res = await fetch(path, { headers, signal: AbortSignal.timeout(5000) });
        if (!res.ok) return null;
        const vtt = await res.text();
        return /^WEBVTT\r?\n/.test(vtt) ? vtt : null;
    } catch (err) {
        console.warn('[Descriptions] Live fetch failed:', err.message);
        return null;
    }
}

async function handle(kind, req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return notFound(res);
    const record = kind === 'clip' ? await db.getClipById(id) : await db.getVodById(id);
    if (!record) return notFound(res);
    const visibility = recordVisibility(record);
    const isPrivate = visibility === 'private';
    if (isPrivate && !mayAskPrivate(record, req, kind)) return notFound(res);
    if ((record.app_id || 'live') !== 'live') return notFound(res);
    // Scene notes of the uploader's video: noai, noimageai on the track when they (or, for a clip, its source's owner)
    // said no to AI training (server/ai-training.js; the kept answer only, as the bytes). Set on the 200 only.
    const aiTraining = require('../ai-training');
    if (aiTraining.enabled()) res.locals.aiTrain = await aiTraining.mayTrain(await aiTraining.ownersOfRecord(kind, record), { wait: false });

    const cacheKey = `${kind}:${id}`;
    const mayUseCache = !isPrivate && !(req.cookies && req.cookies.ov_token);
    if (mayUseCache) {
        const hit = _cache.get(cacheKey);
        if (hit && Date.now() - hit.at < CACHE_TTL_MS) return send(res, hit.vtt, false);
        if (_inFlight.has(cacheKey)) {
            const vtt = await _inFlight.get(cacheKey);
            return vtt ? send(res, vtt, false) : notFound(res);
        }
    }
    const pending = fromLive(kind, id, req);
    if (mayUseCache) {
        _inFlight.set(cacheKey, pending);
        pending.finally(() => _inFlight.delete(cacheKey)).catch(() => {});
    }
    const vtt = await pending;
    if (!vtt) return notFound(res);
    if (mayUseCache) {
        if (_cache.size > 500) {
            const cutoff = Date.now() - CACHE_TTL_MS;
            for (const [k, v] of _cache) { if (v.at < cutoff) _cache.delete(k); }
        }
        _cache.set(cacheKey, { at: Date.now(), vtt });
    }
    return send(res, vtt, isPrivate);
}

function send(res, vtt, isPrivate) {
    if (res.locals && res.locals.aiTrain === false) require('../ai-training').markText(res, false);
    res.set({
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': isPrivate ? 'private, no-store' : 'public, max-age=60',
        'X-Content-Type-Options': 'nosniff',
    });
    return res.send(vtt);
}

module.exports = { handle, mayAskPrivate, CACHE_TTL_MS };
