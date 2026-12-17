/**
 * OpenVibe.Media — the captions track for a watch page (M31; media-brain §2.6).
 *
 * AI stores caption tracks per Media object and language (the source transcript's captions
 * and per-language translations written by /v1/audio/translate). This module serves one as
 * same-origin WebVTT at /v/:id/captions.vtt?lang=xx, so the shared player adopts it
 * (OVCaptions) with its language menu — the render path every Media player already has.
 * Watch pages emit <track kind="subtitles"> only for languages AI reports existing
 * (languagesFor, probed by the page handler and passed into the sync render), so a video
 * with no captions advertises none.
 *
 * Visibility mirrors descriptions.js: public/unlisted items anyone may read (cacheable);
 * a private item only when the viewer carries this site's Network session, forwarded to AI
 * as the caller so AI's own readability check decides — nothing private is cached.
 * AI being unreachable, an unknown language, or no stored track all answer the same 404
 * as a missing media id. Segment times are seconds (the audio-lines translate contract).
 */
'use strict';

const db = require('../db/database');

const CACHE_TTL_MS = 60_000;
const LANG_CACHE_TTL_MS = 60_000;
const _cache = new Map();       // "vod:100:es" → { at, vtt }
const _inFlight = new Map();
const _langCache = new Map();   // "vod:100" → { at, langs }
let tokenClient = null;

function notFound(res) {
    return res.status(404).json({ error: 'Not found' });
}

function recordVisibility(record) {
    return record.visibility || (record.is_public ? 'public' : 'private');
}

function cookieToken(req) {
    const token = req && req.cookies && req.cookies.ov_token;
    return typeof token === 'string' && token.length > 0 && token.length < 4096 ? token : null;
}

function cleanLang(v) {
    const s = String(v || '');
    return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(s) ? s : null;
}

function aiBase() {
    try { return String((require('../config').ai || {}).internalUrl || '').replace(/\/+$/, ''); } catch { return ''; }
}

/** The viewer's own session forwarded (AI checks readability as that person), else Media's
 *  service token (the orientation detector's pattern). Null when neither exists. */
async function aiHeaders(req) {
    const person = cookieToken(req);
    if (person) return { Authorization: `Bearer ${person}` };
    try {
        const config = require('../config');
        const ai = config.ai || {};
        if (!ai.internalUrl || !ai.clientSecret) return null;
        if (!tokenClient) {
            const { createServiceTokenClient } = require('openvibe-sdk/auth');
            tokenClient = createServiceTokenClient({
                tokenUrl: `${config.network.internalUrl}/oauth/token`,
                clientId: ai.clientId || 'media', clientSecret: ai.clientSecret,
                audience: ai.audience || 'openvibe.ai', scope: 'ai.run.create',
            });
        }
        const token = await tokenClient.getToken();
        return token ? { Authorization: `Bearer ${token}` } : null;
    } catch { return null; }
}

/** One AI captions read ({found, segments, langs} or null when unreachable/refused). */
async function fromAi(objectId, lang, req, timeoutMs) {
    const base = aiBase();
    if (!base || !objectId) return null;
    const headers = await aiHeaders(req);
    if (!headers) return null;
    try {
        const res = await fetch(`${base}/v1/audio/captions`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ object_id: objectId, lang, kind: 'captions' }),
            signal: AbortSignal.timeout(timeoutMs || 5000),
        });
        if (!res.ok) return null;
        const body = await res.json();
        return body && typeof body === 'object' ? body : null;
    } catch (err) {
        console.warn('[Captions] AI fetch failed:', err.message);
        return null;
    }
}

function ts(sec) {
    const ms = Math.max(0, Math.round(sec * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor(ms % 3600000 / 60000);
    const s = Math.floor(ms % 60000 / 1000);
    const x = ms % 1000;
    const p = (n, w) => String(n).padStart(w, '0');
    return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)}.${p(x, 3)}`;
}

const escapeText = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Stored segments (seconds; translation carries the target-language words) → WebVTT. */
function renderVtt(segments) {
    if (!Array.isArray(segments)) return null;
    const cues = [];
    for (const s of segments) {
        if (!s || typeof s !== 'object') continue;
        const from = Number(s.from), to = Number(s.to);
        const text = String((typeof s.translation === 'string' && s.translation.trim()) ? s.translation : (s.text || '')).replace(/\s+/g, ' ').trim();
        if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || from < 0 || !text) continue;
        cues.push({ from, to, text });
    }
    if (!cues.length) return null;
    cues.sort((a, b) => a.from - b.from);
    return `WEBVTT\n\n${cues.map((c) => `${ts(c.from)} --> ${ts(c.to)}\n${escapeText(c.text)}`).join('\n\n')}\n`;
}

function langLabel(lang) {
    try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(lang) || lang; } catch { return lang; }
}

/**
 * The caption languages AI holds for this record: [{lang, label, isDefault}]. The source
 * track (its stored source_lang is itself) is default; else the first. Probed with the
 * caller's credentials and cached 60 s for public items without a caller token.
 */
async function languagesForRecord(record, req) {
    const objectId = record && record.object_id;
    if (!objectId) return [];
    const isPrivate = recordVisibility(record) === 'private';
    const mayUseCache = !isPrivate && !cookieToken(req);
    const key = `${record.id}`;
    if (mayUseCache) {
        const hit = _langCache.get(key);
        if (hit && Date.now() - hit.at < LANG_CACHE_TTL_MS) return hit.langs;
    }
    const data = await fromAi(objectId, 'en', req, 2500);
    const raw = data && Array.isArray(data.langs) ? data.langs : [];
    const langs = raw
        .filter((e) => e && cleanLang(e.lang))
        .map((e) => ({ lang: e.lang, label: langLabel(e.lang), isDefault: false }));
    if (langs.length) {
        const source = raw.find((e) => e && e.lang === e.source_lang);
        const def = langs.find((e) => source && e.lang === source.lang) || langs[0];
        def.isDefault = true;
    }
    if (mayUseCache) {
        if (_langCache.size > 500) {
            const cutoff = Date.now() - LANG_CACHE_TTL_MS;
            for (const [k, v] of _langCache) { if (v.at < cutoff) _langCache.delete(k); }
        }
        _langCache.set(key, { at: Date.now(), langs });
    }
    return langs;
}

async function handle(kind, req, res) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return notFound(res);
    const record = kind === 'clip' ? await db.getClipById(id) : await db.getVodById(id);
    if (!record || !record.object_id) return notFound(res);
    const isPrivate = recordVisibility(record) === 'private';
    if (isPrivate && !cookieToken(req)) return notFound(res);

    let lang = cleanLang(req.query && req.query.lang);
    const mayUseCache = !isPrivate && !cookieToken(req);
    const cacheKeyFor = (l) => `${kind}:${id}:${l}`;
    if (!lang) {
        // No language asked: the source track AI reports, nothing invented.
        const langs = await languagesForRecord(record, req);
        const def = langs.find((e) => e.isDefault) || langs[0];
        if (!def) return notFound(res);
        lang = def.lang;
    }
    if (mayUseCache) {
        const hit = _cache.get(cacheKeyFor(lang));
        if (hit && Date.now() - hit.at < CACHE_TTL_MS) return send(res, hit.vtt, false);
        if (_inFlight.has(cacheKeyFor(lang))) {
            const vtt = await _inFlight.get(cacheKeyFor(lang));
            return vtt ? send(res, vtt, false) : notFound(res);
        }
    }
    const pending = (async () => {
        const data = await fromAi(record.object_id, lang, req);
        if (!data || !data.found) return null;
        return renderVtt(data.segments);
    })();
    if (mayUseCache) {
        _inFlight.set(cacheKeyFor(lang), pending);
        pending.finally(() => _inFlight.delete(cacheKeyFor(lang))).catch(() => {});
    }
    const vtt = await pending;
    if (!vtt) return notFound(res);
    if (mayUseCache) {
        if (_cache.size > 500) {
            const cutoff = Date.now() - CACHE_TTL_MS;
            for (const [k, v] of _cache) { if (v.at < cutoff) _cache.delete(k); }
        }
        _cache.set(cacheKeyFor(lang), { at: Date.now(), vtt });
    }
    return send(res, vtt, isPrivate);
}

function send(res, vtt, isPrivate) {
    res.set({
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': isPrivate ? 'private, no-store' : 'public, max-age=60',
        'X-Content-Type-Options': 'nosniff',
    });
    return res.send(vtt);
}

module.exports = { handle, languagesForRecord, renderVtt, cleanLang, CACHE_TTL_MS };
