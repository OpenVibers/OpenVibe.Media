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
 * Visibility is the WATCH ROUTE's effective share audience (Review 5): the share row where
 * one exists (public/link/people/private), else the legacy column — never the column alone,
 * so a share tightened after a track was cached cannot leak through the cache. On top of the
 * audience, the CURRENT Media object is checked before either cache read (Review 6): an object
 * in moderation review (pending/hidden/quarantined), a barred review category, a non-ready
 * lifecycle or a deleted object closes its public presence however the legacy row and share read
 * (the objects/model.js public_url rule) — only owner access still serves. The audience
 * is computed before any cache serve; only an effective-public anonymous answer may use or
 * fill the shared cache, everything restricted or person-authorized is fetched fresh. Every
 * answer is private, no-store: no browser or CDN copy can outlive a revocation (the origin
 * cache still coalesces AI reads for anonymous public items). Authorization is a verified
 * user (auth middleware), never a cookie's mere presence. Sound descriptions ride inside
 * the captions track (M34): the description cues AI stored for the object merge in as
 * "[laughter]"-style segments interleaved by time — the same treatment MediaHub's VOD
 * captions get. Descriptions are stored only in the SOURCE language (Live writes them
 * there), so they are always read in the track's source language: sound cues are
 * language-neutral and merge into translations too, but scene prose merges only into the
 * source track itself — prose must never pass itself off as translated. A descriptions
 * miss never fails the captions themselves.
 * Who may be served mirrors the bytes route: public/link anyone
 * with the URL, people only its list or the owner, private only the owner — by app key, user
 * JWT, signed URL, or a forwarded Network session AI itself accepts. Segment times are
 * seconds (the audio-lines translate contract).
 */
'use strict';

const db = require('../db/database');
const { shareViewer } = require('../sharing');   // the canonical verified subject (subject_id), never raw sub
const drill = require('../drill');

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

// The owner question is the watch route's own (owner-access.js): the owning app, the owning app acting
// for the owning user, or a short-lived signed URL.
const { canAccessPrivate: ownerAccessOf } = require('./owner-access');
const parseSubject = (v) => {
    if (!v) return null;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
    return v && typeof v === 'object' && typeof v.type === 'string' && typeof v.id === 'string' ? v : null;
};
const sameSubject = (a, b) => !!a && !!b && a.type === b.type && a.id === b.id;

/** The effective share audience, computed as serveMediaRecord computes it (share row wins
 *  over the column; people/private then ask the share list). */
async function effectiveAudience(kind, record, req) {
    // A developer project's sandbox tenant is never public (ADR-014): the watch route reads its row as private and asks
    // no share row, so only the owning app, its own user or a signed URL for the row reads it (owner-access.js). The
    // captions ask the same, no more: no share list, no claims owner. A lookup that fails throws (fail closed).
    if (await db.isSandboxTenant(record.app_id)) {
        return { audience: 'private', onList: false, ownerAccess: ownerAccessOf(record, req, kind), sandbox: true };
    }
    const visibility = recordVisibility(record);
    let audience = visibility === 'private' ? 'private' : visibility === 'unlisted' ? 'link' : 'public';
    let onList = false;
    const sharing = req && req.app && req.app.locals ? req.app.locals.sharing : null;
    let claimsOwner = false;
    let shareAnswered = false;   // a share row answered (even to deny): no object fallback then (08:09)
    if (sharing) {
        let share = null;
        try {
            share = await sharing.shareOf(kind, record.id);
        } catch (err) { console.warn('[Captions] share audience:', err.message); audience = 'private'; }   // fail closed (Review 8): a lookup error never retains the column's public audience
        if (share) {
            // The share row is authoritative and read FIRST (08:21): its audience and owner
            // stand even if the membership lookup below fails -- a canView error must not
            // discard an answered share row into the object-owner fallback.
            shareAnswered = true;
            if (['public', 'link', 'people', 'private'].includes(share.audience)) audience = share.audience;
            // The owner arriving via verified Network claims (06:58): attachViewer verified the
            // token into req.shareClaims, and the share row names its owner by subject. A claims
            // session whose subject is the share's owner IS the owner here -- app-local ownership
            // (ownerAccessOf) knows nothing of it, and the watch route serves this viewer.
            const who = verifiedSubjectOf(req);
            if (who) claimsOwner = sameSubject(parseSubject(share.owner_subject), who);
        }
        if (audience === 'people' || audience === 'private') {
            try { onList = await sharing.canView(kind, record.id, req.shareClaims); }
            catch (err) { console.warn('[Captions] share membership:', err.message); onList = false; }   // membership unknown: loses list access only, the share row stands
        }
    }
    // Owner fallback when the share row cannot answer (07:29 follow-up, found by the real-auth
    // fixture): the object's own owner_subject names the same owner, so a claims-verified
    // owner still reads during a share-store outage -- anonymously owned scope stays closed.
    if (!claimsOwner && !shareAnswered && record.object_id) {
        const who = verifiedSubjectOf(req);
        if (who) {
            try {
                const obj = await db.get('SELECT owner_subject FROM media_objects WHERE id = ?', [record.object_id]);
                const raw = obj && obj.owner_subject;
                const subj = parseSubject(raw) || (typeof raw === 'string' && /^(usr_|gst_)/.test(raw) ? { type: raw.startsWith('gst_') ? 'guest' : 'user', id: raw } : null);
                if (subj) claimsOwner = sameSubject(subj, who);
            } catch { /* fail closed */ }
        }
    }
    return { audience, onList: !!onList, ownerAccess: claimsOwner || ownerAccessOf(record, req, kind) };
}

// A verified person: Media's auth middleware accepted the session cookie (authType user
// with a user id). A raw cookie's mere presence is never authorization (dot review): an
// expired or foreign token must not pass the gate on its say-so.
function verifiedUserOf(req) {
    return !!(req && req.authType === 'user' && req.userId != null);
}

/** A verified VIEWER for forwarding: the auth-middleware user, or the share-claims
 *  session a real invited browser actually arrives with (06:46) -- attachViewer
 *  verified that token into req.shareClaims, so the cookie bound to it is the
 *  invitee's own authority at the AI hop. App-local ownership stays separate. */
/** The verified subject exactly as sharing derives it (08:09): Network's canonical
 *  subject_id -- a legacy sub alone is not an identity here. */
function verifiedSubjectOf(req) {
    if (!req || !req.shareClaims) return null;
    const v = shareViewer(req.shareClaims);
    return v ? v.subject : null;
}
function verifiedViewerOf(req) {
    return verifiedUserOf(req) || !!verifiedSubjectOf(req);
}

/** Anonymous eligibility for the shared (origin) cache: no credentials of any kind rode
 *  along — no session cookie, no verified user, no app auth, no forwarded share claims.
 *  Only then may a serve use or fill the shared cache (dot review: the owner asking with
 *  a JWT header must not produce a publicly cacheable answer). */
function anonymousEligible(req) {
    return !cookieToken(req) && !bearerToken(req) && !verifiedUserOf(req)
        && !(req && req.authType === 'app') && !(req && req.shareClaims);
}

// Access rechecked after awaited caption work (03:27): a share tightened or an object
/// moderated while AI answered must not still ship bytes or metadata. Re-reads the record
/// fresh (the legacy column may have moved too) and re-runs the whole gate; named readers
/// (owner, share list) pass through the same checks, unchanged.
async function gateStillServes(kind, record, req) {
    const fresh = kind === 'clip' ? await db.getClipById(record.id) : await db.getVodById(record.id);
    if (!fresh || !fresh.object_id) return false;
    // Bound to the immutable object originally fetched (03:48): if the row now points at
    // a different object (or app), the awaited bytes belong to the old one -- never serve.
    if (String(fresh.object_id) !== String(record.object_id)) return false;
    if (record.app_id != null && fresh.app_id != null && String(fresh.app_id) !== String(record.app_id)) return false;
    const gate = await effectiveAudience(kind, fresh, req);
    if (!mayServeTrack(gate, req)) return false;
    if (await objectBlocksAnon(fresh, gate.ownerAccess, gate.audience, sandboxOwner(gate))) return false;
    return gate;
}

function mayServeTrack(gate, req) {
    if (gate.sandbox) return gate.ownerAccess;   // the watch route's sandbox gate: owning app, own user, signed URL
    if (gate.audience === 'public' || gate.audience === 'link') return true;
    if (gate.audience === 'people') return gate.onList || gate.ownerAccess;
    return gate.ownerAccess || gate.onList || verifiedUserOf(req);   // private: owner or a canView-listed viewer (the claims owner), else a verified person -- then AI accepts or refuses the forwarded session
}

/** The sandbox bar's one exemption: the row is its sandbox tenant's and the watch route's own owner test passed. */
function sandboxOwner(gate) {
    return !!(gate && gate.sandbox && gate.ownerAccess);
}

/** Is a non-owner read barred by the CURRENT Media object right now (Reviews 6-7)?
 *  Authoritative eligibility, mirroring objects/model.js's public_url rule: a missing object
 *  row, a private object, a sandbox tenant, a pending/hidden/quarantined review, a barred
 *  category, or a deleted object all bar. Bytes-pipeline lifecycle faults short of deletion
 *  still do not close captions the watch route serves. Fails closed. */
const BARRED_CATEGORIES = new Set(['sex_acts', 'minor_sexual']);
async function objectBlocksAnon(record, ownerAccess, audience, sandboxOwnerAccess = false) {
    if (!record || !record.object_id) return false;
    try {
        const obj = await db.get('SELECT app_id, visibility, lifecycle_status, review_status, review_category, deleted_at FROM media_objects WHERE id = ?', [record.object_id]);
        // Hard bars first (06:26): a missing, deleted or moderated object bars EVERYONE,
        // owner included -- the owner exemption below only ever waives the private-object
        // visibility bar. A sandbox object bars everyone but the reader the watch route lets
        // in to its own sandbox row (owning app, own user, signed URL: sandboxOwnerAccess). No authoritative object: nothing may be
        // served from cache or AI under its id.
        if (!obj) return true;
        if (obj.deleted_at || obj.lifecycle_status === 'deleted') return true;
        // Moderated outcomes bar everyone, owner included; a merely PENDING review
        // still lets the owner read their own captions (the publishing flow), and
        // bars everyone else below.
        if (obj.review_status === 'quarantined' || obj.review_status === 'hidden') return true;
        if (obj.review_status && obj.review_status !== 'clear' && obj.review_status !== 'pending') return true;
        if (BARRED_CATEGORIES.has(obj.review_category)) return true;
        if (await db.isSandboxTenant(obj.app_id) && !(sandboxOwnerAccess && String(obj.app_id) === String(record.app_id))) return true;
        if (ownerAccess) return false;
        if (obj.review_status && obj.review_status !== 'clear') return true;
        // A private OBJECT bars only public/link audiences (03:48): a people share is
        // mirrored as private on the object, and its invited readers are named readers
        // the share gate already admitted. Moderation bars above apply to everyone.
        if (obj.visibility === 'private' && (audience === 'public' || audience === 'link')) return true;
    } catch (err) { console.warn('[Captions] object state:', err.message); return true; }
    return false;
}

/** Fetch credentials for an authorized reader (06:26): a verified invitee's own
 *  session is forwarded across the AI hop, so AI reads the private track AS that
 *  person; the service identity stands in only when no verified viewer session
 *  exists to forward (replacing the invitee with the service let AI deny them). */
function fetchOptsFor(gate, req) {
    return gate.audience === 'people' && gate.onList && !gate.ownerAccess && !verifiedViewerOf(req) ? { serviceOnly: true } : undefined;
}

function cookieToken(req) {
    const token = req && req.cookies && req.cookies.ov_token;
    return typeof token === 'string' && token.length > 0 && token.length < 4096 ? token : null;
}

/** The Authorization bearer, when one rode along. Forwarded across the AI hop only for a
 *  verified viewer (07:06): a bearer-only owner/invitee is still that person at AI, where
 *  the service identity would be refused for their private track. */
function bearerToken(req) {
    const h = req && req.headers && req.headers.authorization;
    if (typeof h !== 'string') return null;
    const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
    return m && m[1].length < 4096 ? m[1] : null;
}

// Canonical language tag (same Intl rule as AI's cleanLang): script+region tags
// (zh-Hant-TW) are real stored languages; old lowercase-only grandfathered tags
// (zh-cmn, i-klingon) map to the valid tag they mean before canonicalizing.
const GRANDFATHERED_LANGS = new Map([
    ['zh-cmn', 'zh'], ['zh-cmn-hans', 'zh-hans'], ['zh-cmn-hant', 'zh-hant'],
    ['zh-yue', 'yue'], ['zh-gan', 'gan'], ['zh-wuu', 'wuu'], ['zh-hakka', 'hak'],
    ['zh-min-nan', 'nan'], ['zh-guoyu', 'zh'], ['zh-xiang', 'hsn'],
    ['i-klingon', 'tlh'], ['i-lux', 'lb'], ['i-navajo', 'nv'], ['i-pwn', 'pwn'],
    ['i-tao', 'tao'], ['i-tay', 'tay'], ['i-tsu', 'tsu'],
    ['art-lojban', 'jbo'], ['cel-gaulish', 'xtg'], ['en-gb-oed', 'en-gb-oxendict'],
    ['sgn-be-fr', 'sfb'], ['sgn-be-nl', 'vgt'], ['sgn-ch-de', 'sgg'],
]);
function cleanLang(v) {
    const raw = String(v || '').trim();
    if (!raw || raw.length > 35) return null;
    try {
        const input = GRANDFATHERED_LANGS.get(raw.toLowerCase()) || raw;
        const [c] = Intl.getCanonicalLocales(input);
        return c && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(c) ? c : null;
    } catch { return null; }
}

function aiBase() {
    try { return String((require('../config').ai || {}).internalUrl || '').replace(/\/+$/, ''); } catch { return ''; }
}

/** The viewer's own session forwarded (AI checks readability as that person), else Media's
 *  service token (the orientation detector's pattern). Null when neither exists. */
async function aiHeaders(req, opts) {
    // The credential Media verified (07:29), stashed by viewerClaims at verification time --
    // never a re-parse of the headers, which can pick a different credential than the one
    // that was verified (a stale cookie beside a valid bearer, or the reverse).
    const person = (opts && opts.serviceOnly) || !verifiedViewerOf(req) ? null
        : (typeof req.verifiedToken === 'string' && req.verifiedToken ? req.verifiedToken : null);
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

// A retryable AI failure is not an empty track: keep it distinct from a confirmed
// missing/refused answer so no caller caches emptiness or reports 404 for an outage.
const AI_UNAVAILABLE = Symbol('captions unavailable');

/** One AI captions read: a body object, null for a confirmed refusal/absence, AI_UNAVAILABLE
 *  for an operational failure (network/timeout/5xx/429 or unreadable success). */
async function fromAi(objectId, lang, req, timeoutMs, fetchOpts, kind = 'captions') {
    const base = aiBase();
    if (!base || !objectId) return null;
    const headers = await aiHeaders(req, fetchOpts);
    if (!headers) return null;
    try {
        const res = await fetch(`${base}/v1/audio/captions`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ object_id: objectId, lang, kind }),
            signal: AbortSignal.timeout(timeoutMs || 5000),
        });
        if (!res.ok) {
            if (res.status >= 500 || res.status === 408 || res.status === 425 || res.status === 429) return AI_UNAVAILABLE;
            return null;
        }
        let body;
        try { body = await res.json(); } catch { return AI_UNAVAILABLE; }
        return body && typeof body === 'object' && !Array.isArray(body) ? body : AI_UNAVAILABLE;
    } catch (err) {
        console.warn('[Captions] AI fetch failed:', err.message);
        return AI_UNAVAILABLE;
    }
}

/** A stored caption track marked found must carry usable segments, not junk the renderer
 *  would silently drop into an empty/missing track. */
function validCaptionSegments(segments) {
    return Array.isArray(segments) && segments.length > 0 && segments.every((s) =>
        !!s && typeof s === 'object' && !Array.isArray(s)
        && Number.isFinite(s.from) && Number.isFinite(s.to) && s.from >= 0 && s.to > s.from
        && (s.text === undefined || typeof s.text === 'string')
        && (s.translation === undefined || typeof s.translation === 'string')
        && ((typeof s.text === 'string' && s.text.trim()) || (typeof s.translation === 'string' && s.translation.trim())));
}

/** Sound/scene description cues as caption segments (M34): sounds read "[laughter]",
 *  scene notes as written. renderVtt interleaves them by time with the spoken lines. */
function descriptionSegments(cues, includeProse) {
    const out = [];
    for (const c of cues || []) {
        if (!c || typeof c !== 'object') continue;
        const isSound = c.kind === 'sound' && typeof c.sound === 'string' && c.sound.trim();
        if (!isSound && !includeProse) continue;   // scene prose only rides in its own language (Review 8)
        const text = isSound ? `[${c.sound.trim()}]` : (typeof c.text === 'string' ? c.text : '');
        if (!text.trim()) continue;
        out.push({ from: c.start, to: c.end, text });
    }
    return out;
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

function unavailable(res) {
    res.set('Cache-Control', 'private, no-store');
    return res.status(503).json({ error: 'Captions are temporarily unavailable' });
}

/**
 * The caption languages AI holds for this record: { langs: [{lang, label, isDefault}], unavailable }.
 * The source track (its stored source_lang canonicalizes to its own language) is default; else
 * the first. Probed with the caller's credentials; only a valid AI answer is cached for public
 * anonymous callers -- an outage is never cached as an empty inventory and never poisons recovery.
 */
async function readLanguages(kind, record, req) {
    if (drill.enabled) return { langs: [] };   // offline in drill mode: no AI probe (Review 7)
    const objectId = record && record.object_id;
    if (!objectId) return { langs: [] };
    const gate = await effectiveAudience(kind, record, req);
    if (!mayServeTrack(gate, req)) return { langs: [] };
    if (await objectBlocksAnon(record, gate.ownerAccess, gate.audience, sandboxOwner(gate))) return { langs: [] };
    const mayUseCache = gate.audience === 'public' && anonymousEligible(req);
    const key = objectId;
    if (mayUseCache) {
        const hit = _langCache.get(key);
        if (hit && Date.now() - hit.at < LANG_CACHE_TTL_MS) return { langs: hit.langs };
    }
    const data = await fromAi(objectId, 'en', req, 2500, fetchOptsFor(gate, req));
    if (!(await gateStillServes(kind, record, req))) return { langs: [] };   // revalidated after the await (03:27)
    if (data === AI_UNAVAILABLE) return { langs: [], unavailable: true };
    if (!data) return { langs: [] };   // confirmed refusal/absence: never cached as an empty inventory
    const raw = Array.isArray(data.langs) ? data.langs : [];
    const seen = new Map();
    for (const e of raw) {
        const lang = cleanLang(e && e.lang);
        if (!lang) continue;
        const sourceLang = e && e.source_lang != null ? cleanLang(e.source_lang) : null;
        const entryKey = lang.toLowerCase();
        const prev = seen.get(entryKey);
        if (!prev) seen.set(entryKey, { lang, sourceLang });
        else if (!prev.sourceLang && sourceLang) prev.sourceLang = sourceLang;
    }
    const entries = [...seen.values()];
    const langs = entries.map((e) => ({ lang: e.lang, label: langLabel(e.lang), isDefault: false }));
    if (langs.length) {
        const source = entries.findIndex((e) => e.sourceLang && e.sourceLang.toLowerCase() === e.lang.toLowerCase());
        (source >= 0 ? langs[source] : langs[0]).isDefault = true;
    }
    if (mayUseCache) {
        if (_langCache.size > 500) {
            const cutoff = Date.now() - LANG_CACHE_TTL_MS;
            for (const [k, v] of _langCache) { if (v.at < cutoff) _langCache.delete(k); }
        }
        _langCache.set(key, { at: Date.now(), langs });
    }
    return { langs };
}

async function languagesForRecord(kind, record, req) {
    return (await readLanguages(kind, record, req)).langs;
}

async function handle(kind, req, res) {
    if (drill.enabled) return notFound(res);   // offline in drill mode: no AI fetch, no cached serve (Review 7)
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return notFound(res);
    const record = kind === 'clip' ? await db.getClipById(id) : await db.getVodById(id);
    if (!record || !record.object_id) return notFound(res);
    // The audience gate runs BEFORE any cache serve (Review 5): a track cached while the item
    // was public must not leak after its share is tightened.
    const gate = await effectiveAudience(kind, record, req);
    if (!mayServeTrack(gate, req)) return notFound(res);
    // The current object authorizes before either cache read (Review 6): a moderation move
    // that leaves the legacy row and share untouched still closes the captions.
    if (await objectBlocksAnon(record, gate.ownerAccess, gate.audience, sandboxOwner(gate))) return notFound(res);
    // The uploader's words: a track sent below says noai, noimageai when they (or, for a clip, its source's owner) said
    // no to AI training (server/ai-training.js; the kept answer only, as the bytes). Set on the 200 only.
    const aiTraining = require('../ai-training');
    if (aiTraining.enabled()) res.locals.aiTrain = await aiTraining.mayTrain(await aiTraining.ownersOfRecord(kind, record), { wait: false });

    const langAsk = req.query && req.query.lang != null && String(req.query.lang) !== '';
    let lang = cleanLang(req.query && req.query.lang);
    // Fail closed on an invalid EXPLICIT tag (06:13): never serve the default track
    // under a label the viewer did not get. No ask at all still serves the source.
    if (langAsk && !lang) return notFound(res);
    const mayUseCache = gate.audience === 'public' && anonymousEligible(req);
    const cacheKeyFor = (l) => `${record.object_id}:${l}`;
    if (!lang) {
        // No language asked: the source track AI reports, nothing invented.
        const probe = await readLanguages(kind, record, req);
        if (probe.unavailable) return unavailable(res);
        const def = probe.langs.find((e) => e.isDefault) || probe.langs[0];
        if (!def) return notFound(res);
        lang = def.lang;
    }
    if (mayUseCache) {
        const hit = _cache.get(cacheKeyFor(lang));
        if (hit && Date.now() - hit.at < CACHE_TTL_MS) return send(res, hit.vtt, hit.sourceRevision);   // cache serves only exist on the public-anon path
        if (_inFlight.has(cacheKeyFor(lang))) {
            const got = await _inFlight.get(cacheKeyFor(lang));
            if (got && got.unavailable) return unavailable(res);
            if (!got || !got.vtt) return notFound(res);
            if (!(await gateStillServes(kind, record, req))) return notFound(res);
            return send(res, got.vtt, got.sourceRevision);
        }
    }
    const pending = (async () => {
        const data = await fromAi(record.object_id, lang, req, undefined, fetchOptsFor(gate, req));
        if (data === AI_UNAVAILABLE) return { unavailable: true };
        if (!data || !data.found) return null;
        if (!validCaptionSegments(data.segments)) return { unavailable: true };
        // Descriptions live in the SOURCE language only (Review 8): read them under the
        // track's own source_lang whatever language is being served. A declared
        // source_lang of 'auto' (or none) names no language at all (05:46, 06:36):
        // resolve it from the DESCRIPTIONS inventory -- where the descriptions are
        // actually stored -- never from caption ordering (the first sorted caption
        // being Spanish guessed the wrong source when descriptions live in French).
        const declaredSource = cleanLang(data.source_lang);
        let sourceLang = declaredSource;
        let desc = null;
        if (!sourceLang) {
            const inv = await fromAi(record.object_id, lang, req, 2500, fetchOptsFor(gate, req), 'descriptions').catch(() => null);
            const invLangs = inv && Array.isArray(inv.langs) ? inv.langs : [];
            // An exact-language inventory row beats the first-row guess (06:45): with
            // neither row declaring a source, a French request keeps the French
            // description track it already found instead of discarding it for Spanish.
            const exactRow = invLangs.find((e) => cleanLang(e && e.lang) === cleanLang(lang));
            const verified = invLangs.find((e) => { const sl = cleanLang(e && e.source_lang); return sl && sl === cleanLang(e && e.lang); })
                || invLangs.find((e) => cleanLang(e && e.source_lang))
                || exactRow
                || invLangs[0];
            sourceLang = cleanLang(verified && verified.source_lang) || cleanLang(verified && verified.lang) || lang;
            if (cleanLang(lang) === sourceLang) desc = inv;   // the probe already asked in the source language
        }
        // FULL canonical tag comparison (03:37): zh-Hans is not the zh-Hant source track --
        // a base-subtag or case-folded match would pass source-language scene prose off
        // as translation. cleanLang canonicalizes both sides the Intl way.
        const servingSource = cleanLang(sourceLang) === cleanLang(lang);
        if (!desc) desc = await fromAi(record.object_id, sourceLang, req, 2500, fetchOptsFor(gate, req), 'descriptions').catch(() => null);
        // The captions track's generation stamp (#692 contract): handed to send() so the
        // responder can prove these bytes belong to the current Live source. Only the
        // exact Live format passes through; anything else is unstamped, never echoed.
        const validRev = (v) => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null);
        const captionsRev = validRev(data.source_revision);
        const descRev = desc && desc.found ? validRev(desc.source_revision) : null;
        // The served VTT is assembled from two reads, so one stamp may only head it when
        // both generations match: a stamped response merges descriptions solely on an
        // exact revision match (their cues are then dropped, never silently stamped);
        // an unstamped response merges as before and claims nothing.
        const sounds = desc && desc.found && (captionsRev == null || descRev === captionsRev) ? descriptionSegments(desc.cues, servingSource) : [];
        return { vtt: renderVtt([...(data.segments || []), ...sounds]), sourceRevision: captionsRev };
    })();
    if (mayUseCache) {
        _inFlight.set(cacheKeyFor(lang), pending);
        pending.finally(() => _inFlight.delete(cacheKeyFor(lang))).catch(() => {});
    }
    const got = await pending;
    if (got && got.unavailable) return unavailable(res);
    if (!got || !got.vtt) return notFound(res);
    if (!(await gateStillServes(kind, record, req))) return notFound(res);   // revalidated after the await (03:27): no bytes, no cache fill
    if (mayUseCache) {
        if (_cache.size > 500) {
            const cutoff = Date.now() - CACHE_TTL_MS;
            for (const [k, v] of _cache) { if (v.at < cutoff) _cache.delete(k); }
        }
        _cache.set(cacheKeyFor(lang), { at: Date.now(), vtt: got.vtt, sourceRevision: got.sourceRevision });
    }
    return send(res, got.vtt, got.sourceRevision);
}

function send(res, vtt, sourceRevision) {
    if (res.locals && res.locals.aiTrain === false) require('../ai-training').markText(res, false);
    res.set({
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        // Only a validated Live-format stamp is ever a header (#692 contract).
        ...(sourceRevision ? { 'x-ov-caption-rev': sourceRevision } : {}),
    });
    return res.send(vtt);
}

module.exports = { handle, languagesForRecord, effectiveAudience, objectBlocksAnon, descriptionSegments, renderVtt, cleanLang, CACHE_TTL_MS };
