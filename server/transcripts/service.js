/**
 * OpenVibe.Media — transcripts for every media object (plan-media-brain §3):
 *
 *   GET /v1/transcripts/:objectId        normalised speech segments and sound events (JSON)
 *   GET /v1/transcripts/:objectId.vtt    WebVTT captions (speech cues and sound descriptions)
 *   GET /v1/transcripts/:objectId.srt    SubRip captions
 *
 * The owning app owns the transcript (for Live: its verified timeline, or the stored transcript blob). For a clip the
 * exact source named by its clip_of edge (a VOD, or a recording's joined parts) is cut to the clip window in clip
 * time; for a joined recording every part's transcript is concatenated in recording time. Access follows the current
 * sharing decision of the requested object and of every source/part (public/link anonymously, people/private to its
 * owner or listed people), rechecked before any bytes are returned, so a private or withdrawn item answers exactly
 * like a missing one.
 */
'use strict';

const db = require('../db/database');
const config = require('../config');
const access = require('../timelines/access');
const frames = require('../thumbnails/live-frame-service');
const recordings = require('../vod/recordings');
const { missing: notFound } = require('../clip/utc-service');
// A 404 decided only after the caller was authorized to this exact object and its current source plan (rechecked
// after the reads, ownership included for owner-only reads): the object is readable to them and simply has no
// current stored track in that language. Every other 404 (missing, sandbox, private, hidden, a denied source) stays
// a plain not found, so a caller can never tell a track miss from an object they may not see.
const trackMissing = () => Object.assign(notFound(), { trackMissing: true });

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const LEGACY = /^legacy:([^:]+):(vod|clip):(\d+)$/;
const SUBJECT = /^(usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/;
const unavailable = (detail = 'The transcript source is unavailable') => Object.assign(new Error(detail), { status: 503, code: 'transcript.unavailable' });
// AI's cleanLang (server/api/audio-lines.js) lowercases and validates with this pattern, and rejects tags over 20
// characters; Media must accept and reject the same language tags so a valid-looking long tag never reaches AI only
// to fail there as an unavailable translation source.
const LANGUAGE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/;
const MAX_LANGUAGE_LENGTH = 20;
const MAX_TRANSLATION_BYTES = 4 * 1024 * 1024;
const MAX_TRANSLATION_SEGMENTS = 10000;
let _translationTokens = null;

/** Canonical language tag accepted by AI's cleanLang (same Intl rule as public/captions.js), or null for an invalid tag. */
function cleanLanguage(value) {
    if (typeof value !== 'string' || !value || value.length > MAX_LANGUAGE_LENGTH) return null;
    try {
        const [canonical] = Intl.getCanonicalLocales(value);
        if (!canonical || canonical.length > MAX_LANGUAGE_LENGTH) return null;
        return LANGUAGE_RE.test(canonical.toLowerCase()) ? canonical : null;
    } catch { return null; }
}

/**
 * Read a JSON answer with a hard byte cap before parsing. A streamed web Response is cut off and cancelled as soon
 * as it exceeds the cap; plain text() and minimal json()-only test fakes remain supported. Returns the parsed value
 * and the bytes actually read/estimated so callers can share one budget across several responses.
 */
async function readBoundedJsonBytes(res, maxBytes, label = 'Translation response') {
    const tooLarge = () => new Error(`${label} is too large`);
    const declared = res && res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN;
    if (Number.isFinite(declared) && declared > maxBytes) {
        try {
            const cancelled = res.body && typeof res.body.cancel === 'function' ? res.body.cancel() : null;
            if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => { /* gone */ });
        } catch { /* gone */ }
        throw tooLarge();
    }
    const parse = (text) => {
        if (typeof text !== 'string') throw tooLarge();
        const bytes = Buffer.byteLength(text, 'utf8');
        if (bytes > maxBytes) throw tooLarge();
        return { value: JSON.parse(text), bytes };
    };
    const stream = res && res.body;
    if (stream && typeof stream.getReader === 'function') {
        const reader = stream.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value == null) continue;
            const chunk = Buffer.isBuffer(value) ? value
                : typeof value === 'string' ? Buffer.from(value, 'utf8')
                    : ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
                        : value instanceof ArrayBuffer ? Buffer.from(value) : Buffer.from(String(value), 'utf8');
            total += chunk.length;
            if (total > maxBytes) {
                try {
                    const cancelled = typeof reader.cancel === 'function' ? reader.cancel() : null;
                    if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => { /* gone */ });
                } catch { /* gone */ }
                throw tooLarge();
            }
            chunks.push(chunk);
        }
        const text = Buffer.concat(chunks, total).toString('utf8');
        return { value: JSON.parse(text), bytes: total };
    }
    if (res && typeof res.text === 'function') return parse(await res.text());
    if (res && typeof res.json === 'function') {
        const value = await res.json();
        const bytes = estimateJsonBytes(value);
        if (bytes > maxBytes) throw tooLarge();
        return { value, bytes };
    }
    throw new Error('Translation response is unreadable');
}

/**
 * Byte estimate for a json()-only test fake that has no raw body to read. Object keys and strings are counted;
 * arrays are counted from their length without reading elements, so an injected huge array still refuses on its
 * row count before anything iterates it.
 */
function estimateJsonBytes(value, depth = 0, seen = new Set()) {
    if (depth > 20) return 32;
    if (value == null) return 4;
    if (typeof value === 'string') return Buffer.byteLength(value, 'utf8') + 2;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value).length;
    if (typeof value !== 'object') return 2;
    if (seen.has(value)) return 2;
    seen.add(value);
    let bytes = 2;
    if (Array.isArray(value)) {
        bytes += value.length * 2;
    } else {
        for (const key of Object.keys(value)) {
            bytes += Buffer.byteLength(key, 'utf8') + 4 + estimateJsonBytes(value[key], depth + 1, seen);
        }
    }
    seen.delete(value);
    return bytes;
}

async function readBoundedJson(res, maxBytes, label = 'Translation response') {
    return (await readBoundedJsonBytes(res, maxBytes, label)).value;
}

/** Read one stored translated caption track from OpenVibe.AI (/v1/audio/captions; fixed operator URL). */
async function defaultFetchTranslation(objectId, lang, options = {}) {
    const ai = config.ai || {};
    const base = String(ai.internalUrl || '').replace(/\/+$/, '');
    if (!base) throw unavailable('The translation source is unavailable');
    // AI reads the stored track as a Media-authorised object read: Media's own service token for AI (audience
    // openvibe.ai, never the caller's Media-audience person token) plus the verified viewer (when one exists)
    // and the exact object Media authorised. AI's narrow internal read contract accepts that only from svc:media.
    let headers = null;
    if (ai.clientSecret) {
        try {
            if (!_translationTokens) {
                const { createServiceTokenClient } = require('openvibe-sdk/auth');
                _translationTokens = createServiceTokenClient({
                    tokenUrl: `${config.network.internalUrl}/oauth/token`,
                    clientId: ai.clientId || 'media', clientSecret: ai.clientSecret,
                    audience: ai.audience || 'openvibe.ai', scope: 'ai.run.read',
                });
            }
            const token = await _translationTokens.getToken();
            if (token) headers = { Authorization: `Bearer ${token}` };
        } catch { headers = null; }
    }
    if (!headers) throw unavailable('The translation source is unavailable');
    const viewer = typeof options.viewer === 'string' && SUBJECT.test(options.viewer) ? options.viewer : null;
    headers = {
        ...headers,
        'X-OV-Media-Authorized-Object': String(objectId),
        ...(viewer ? { 'X-OV-Viewer-Subject': viewer } : {}),
    };
    let res;
    try {
        res = await fetch(`${base}/v1/audio/captions`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ object_id: objectId, lang, kind: 'captions' }),
            signal: AbortSignal.timeout(Math.max(1000, Math.min(Number(ai.timeoutMs) || 10000, 15000))),
        });
    } catch { throw unavailable('The translation source is unavailable'); }
    // The stored-track route answers 200 found:false for a missing track; a non-2xx (including 401/403/404
    // authorization failures from AI) is an unavailable translation source, never a missing record.
    if (!res.ok) throw unavailable('The translation source is unavailable');
    let body;
    try { body = await readBoundedJson(res, MAX_TRANSLATION_BYTES); } catch { throw unavailable('The translation source is unavailable'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw unavailable('The translation source is unavailable');
    if (Array.isArray(body.segments) && body.segments.length > MAX_TRANSLATION_SEGMENTS) {
        throw unavailable('The translation source returned too many segments');
    }
    return body;
}

const FETCH_BATCH = 50;   // Live's batch source takes 50 ids per request; recordings may have up to 200 parts.
// One recording can read up to four batches: the byte and row budgets are shared across all of them, checked before
// parsing/merging/spreading, so a popular or malicious part cannot make the MCP translation call unbounded.
const MAX_SOURCE_TRANSCRIPT_BYTES = MAX_TRANSLATION_BYTES;
const MAX_SOURCE_TRANSCRIPT_ROWS = MAX_TRANSLATION_SEGMENTS;

function defaultFetchTranscripts(appId, vodIds, options = {}) {
    const ids = [...new Set((vodIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
    if (!ids.length) return Promise.resolve({});
    const base = frames.APP_INTERNAL_URLS[appId];
    if (!base) throw unavailable('The owning app has no transcript source');
    const root = String(base).replace(/\/+$/, '');
    const auth = typeof options.authorization === 'string' ? options.authorization.trim() : '';
    const viewer = typeof options.viewer === 'string' && /^(usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/.test(options.viewer) ? options.viewer : null;
    const headers = { Accept: 'application/json', ...(auth ? { Authorization: auth } : {}), ...(viewer ? { 'X-OV-Viewer-Subject': viewer } : {}) };
    const batches = [];
    for (let i = 0; i < ids.length; i += FETCH_BATCH) batches.push(ids.slice(i, i + FETCH_BATCH));
    // The owning app's side-effect-free batch source returns one physical VOD part's transcript per id (never a joined
    // recording or page view): Live asks Media for the current decision on each physical part, authorizes a private
    // part for the forwarded viewer, and returns its immutable object id, which is checked against the part plan below.
    return (async () => {
        const tx = {};
        const expected = new Map((Array.isArray(options.parts) ? options.parts : []).map((p) => [Number(p.vodId), p]));
        let totalBytes = 0;
        let totalRows = 0;
        for (const batch of batches) {
            const remaining = MAX_SOURCE_TRANSCRIPT_BYTES - totalBytes;
            if (remaining <= 0) throw unavailable('The transcript source returned too much data');
            let res;
            try {
                res = await fetch(`${root}/api/chat-ai/vod-transcripts?ids=${batch.join(',')}`, { headers, signal: AbortSignal.timeout(5000) });
            } catch { throw unavailable(); }
            if (!res.ok) throw unavailable();
            let parsed;
            try {
                parsed = await readBoundedJsonBytes(res, remaining, 'Transcript response');
            } catch {
                throw unavailable('The transcript source returned too much data');
            }
            totalBytes += parsed.bytes;
            if (totalBytes > MAX_SOURCE_TRANSCRIPT_BYTES) throw unavailable('The transcript source returned too much data');
            const body = parsed.value;
            const partMap = body && body.transcripts;
            if (!partMap || typeof partMap !== 'object' || Array.isArray(partMap)) throw unavailable();
            for (const key of Object.keys(partMap)) {
                const t = partMap[key];
                if (!t || typeof t !== 'object' || Array.isArray(t)) continue;
                totalRows += (Array.isArray(t.segments) ? t.segments.length : 0)
                    + (Array.isArray(t.events) ? t.events.length : 0);
                if (totalRows > MAX_SOURCE_TRANSCRIPT_ROWS) throw unavailable('The transcript source returned too many rows');
            }
            Object.assign(tx, partMap);
        }
        for (const id of ids) {
            const t = tx[id], part = expected.get(Number(id));
            if (!t || !part) continue;
            if (typeof t !== 'object' || Array.isArray(t)) throw unavailable('The transcript source returned malformed transcripts');
            if (!part.objectId || t.object_id !== part.objectId) throw unavailable('The transcript source returned another object');
            if (!Array.isArray(t.segments) || (t.events != null && !Array.isArray(t.events))) {
                throw unavailable('The transcript source returned malformed transcripts');
            }
            const durationMs = Number(part.durationMs);
            if (Number.isFinite(durationMs) && durationMs > 0) {
                const maxSec = durationMs / 1000 + 1;
                const lists = [t.segments, ...(Array.isArray(t.events) ? [t.events] : [])];
                for (const list of lists) {
                    for (const s of list) {
                        const start = num(s && s.start), end = num(s && s.end);
                        if (start == null || end == null || start < 0 || end < start || end > maxSec) {
                            throw unavailable('The transcript source returned segments outside the part bounds');
                        }
                    }
                }
            }
        }
        return tx;
    })();
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const parseJson = (v, fallback) => {
    if (v == null || v === '') return fallback;
    if (typeof v === 'object') return v;
    try { return JSON.parse(v) || fallback; } catch { return fallback; }
};
const parseSubject = (v) => {
    if (!v) return null;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
    return v && typeof v === 'object' && typeof v.type === 'string' && typeof v.id === 'string' ? v : null;
};
const principalSubject = (principal) => {
    if (!principal || principal.type !== 'user' || typeof principal.subject !== 'string' || !SUBJECT.test(principal.subject)) return null;
    return { type: principal.subject.slice(0, 3) === 'gst' ? 'guest' : 'user', id: principal.subject };
};
const sameSubject = (a, b) => !!a && !!b && a.type === b.type && a.id === b.id;
const openAudience = (audience) => audience === 'public' || audience === 'link';
// Who may read a transcript, narrowest first wins: an item made of a public VOD and a link-only part is link-only.
const AUDIENCE_RANK = { public: 0, link: 1, people: 2, private: 3 };
const objectAudience = (obj) => (obj && obj.visibility === 'public' ? 'public' : obj && obj.visibility === 'unlisted' ? 'link' : 'private');
const narrower = (a, b) => ((AUDIENCE_RANK[a] ?? 3) >= (AUDIENCE_RANK[b] ?? 3) ? a : b);
const rowVisibility = (row) => row.visibility || (row.is_public ? 'public' : 'private');
const isRecordingObject = (obj) => !!obj && obj.kind === 'asset' && parseJson(obj.metadata, {}).recording === true;
const notExpired = (exp) => {
    if (exp == null || exp === '') return true;
    const raw = String(exp);
    const ms = exp instanceof Date ? exp.getTime() : Date.parse(/^\d{4}-\d{2}-\d{2} /.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
    return !Number.isFinite(ms) || ms > Date.now();
};

function normalise(tx) {
    const segments = [], events = [];
    if (tx && Array.isArray(tx.segments)) {
        for (const s of tx.segments) {
            const start = num(s && s.start), end = num(s && s.end), text = String((s && s.text) || '').trim();
            if (start == null || end == null || end < start || !text) continue;
            segments.push({ start_ms: Math.round(start * 1000), end_ms: Math.round(end * 1000), text, speaker: null });
        }
    }
    if (tx && Array.isArray(tx.events)) {
        for (const e of tx.events) {
            const start = num(e && e.start), end = num(e && e.end), label = String((e && e.label) || '').trim();
            if (start == null || end == null || end <= start || !label) continue;
            const conf = num(e && e.confidence);
            events.push({ start_ms: Math.round(start * 1000), end_ms: Math.round(end * 1000), label, ...(conf != null ? { confidence: conf } : {}) });
        }
    }
    return { segments, events };
}

function sliceWindow(segments, events, fromMs, toMs) {
    const cut = (list, textKey) => list.map((x) => {
        if (x.end_ms <= fromMs || x.start_ms >= toMs) return null;
        const start_ms = Math.max(0, x.start_ms - fromMs), end_ms = Math.min(toMs, x.end_ms) - fromMs;
        if (end_ms <= start_ms) return null;
        return { ...x, start_ms, end_ms, ...(textKey ? { text: String(x[textKey]).trim() } : {}) };
    }).filter(Boolean);
    return { segments: cut(segments, 'text'), events: cut(events, 'label') };
}

function byStart(a, b) { return a.start_ms - b.start_ms || a.end_ms - b.end_ms; }

/** Canonical source-caption revision captured in a stored translation track (timing and original wording). */
function canonicalSource(list) {
    return (Array.isArray(list) ? list : []).map((s) => ({
        start_ms: Math.round(Number(s.start_ms)), end_ms: Math.round(Number(s.end_ms)), text: String(s.text == null ? '' : s.text).trim(),
    })).filter((s) => Number.isFinite(s.start_ms) && Number.isFinite(s.end_ms) && s.end_ms > s.start_ms && s.text)
        .sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms || a.text.localeCompare(b.text));
}

/** Does a stored translation's captured source segments still match the current authorised source plan? */
function sameSourceRevision(captured, current) {
    const a = canonicalSource(captured), b = canonicalSource(current);
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i].start_ms !== b[i].start_ms || a[i].end_ms !== b[i].end_ms || a[i].text !== b[i].text) return false;
    }
    return true;
}

/** Whether two resolved plans read the same exact source, window and ordered parts (so fetched captions still apply). */
function samePlan(a, b) {
    if (!a || !b) return false;
    if (a.kind !== b.kind || a.appId !== b.appId || (a.durationMs || 0) !== (b.durationMs || 0)) return false;
    const aw = a.window || null, bw = b.window || null;
    if ((aw == null) !== (bw == null)) return false;
    if (aw && (aw.fromMs !== bw.fromMs || aw.toMs !== bw.toMs)) return false;
    if ((a.sourceObject && a.sourceObject.id) !== (b.sourceObject && b.sourceObject.id)) return false;
    const ap = a.parts || [], bp = b.parts || [];
    if (ap.length !== bp.length) return false;
    for (let i = 0; i < ap.length; i++) {
        if (ap[i].vodId !== bp[i].vodId || ap[i].objectId !== bp[i].objectId
            || ap[i].startMs !== bp[i].startMs || (ap[i].durationMs || 0) !== (bp[i].durationMs || 0)
            || (ap[i].legacyDurationMs ?? null) !== (bp[i].legacyDurationMs ?? null)) return false;
    }
    return true;
}

function createTranscriptService({ fetchTranscripts = defaultFetchTranscripts, fetchTranslation = defaultFetchTranslation, database = db, objectAccess = access, recordingService = recordings } = {}) {
    const all = async (sql, params) => {
        if (typeof database.all === 'function') return await database.all(sql, params);
        const one = await database.get(sql, params);
        return one ? [one] : [];
    };

    /**
     * The legacy VOD/clip row behind an object, or null (recordings and other native objects have none). A legacy
     * mapping is one-to-one and must still point back to this exact canonical object: a cleared mapping, a missing
     * row or a remap to another object is not an authorization for the old object.
     */
    async function legacyRow(obj) {
        const ref = LEGACY.exec(String(obj.legacy_ref || ''));
        if (ref) {
            const appId = obj.app_id, kind = ref[2], id = Number(ref[3]);
            if (!Number.isSafeInteger(id) || id <= 0) return null;
            if (kind === 'vod') {
                const row = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [id, appId]);
                return row && String(row.object_id || '') === String(obj.id) ? { kind, row } : null;
            }
            const row = await database.get('SELECT id, app_id, object_id, vod_id, recording_object_id, start_time, end_time, duration_seconds, visibility, is_public FROM clips WHERE id = ? AND app_id = ?', [id, appId]);
            return row && String(row.object_id || '') === String(obj.id) ? { kind, row } : null;
        }
        const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE object_id = ? AND app_id = ?', [obj.id, obj.app_id]);
        if (v && String(v.object_id || '') === String(obj.id)) return { kind: 'vod', row: v };
        const c = await database.get('SELECT id, app_id, object_id, vod_id, recording_object_id, start_time, end_time, duration_seconds, visibility, is_public FROM clips WHERE object_id = ? AND app_id = ?', [obj.id, obj.app_id]);
        if (c && String(c.object_id || '') === String(obj.id)) return { kind: 'clip', row: c };
        return null;
    }
    const declaredLegacy = (obj) => obj && obj.legacy_ref != null && String(obj.legacy_ref) !== '';
    const delegatedService = (principal) => principal && principal.type === 'service' && principal.viewer ? principal : null;
    const viewerOf = (principal) => delegatedService(principal) ? principal.viewer : principal;
    async function serviceScopeAllows(object, principal, { role, forObject, capability } = {}) {
        if (!delegatedService(principal)) return true;
        const cap = capability || principal.capability || 'media.object.read';
        const servicePrincipal = { type: 'service', service: principal.service, capability: cap, forwarded: null };
        return await objectAccess.allow({ object: { ...object, visibility: 'public' }, principal: servicePrincipal, role, forObject, capability: cap });
    }

    /** The current sharing decision for a legacy VOD/clip: its shares row's audience, else the legacy column. */
    async function currentAudience(kind, rowId, row) {
        let share;
        try {
            share = await database.get("SELECT audience, owner_subject FROM shares WHERE service = 'media' AND kind = ? AND resource_id = ?", [kind, String(rowId)]);
        } catch { throw unavailable('The sharing store is unavailable'); }   // operational failure is retryable, never missing content or legacy fallback
        if (share && ['public', 'link', 'people', 'private'].includes(share.audience)) return { audience: share.audience, share };
        const vis = rowVisibility(row);
        return { audience: vis === 'public' ? 'public' : vis === 'unlisted' ? 'link' : 'private', share: null };
    }

    /** The sharing store's canView rule: owner, listed person, or pending transfer recipient; services use their own grant. */
    async function shareAllows(kind, id, share, object, principal, audience) {
        if (principal && principal.type === 'service') return !!objectAccess.owns(object, principal);
        if (principal && principal.staff === true) return true;
        const who = principalSubject(principal);
        if (!who) return false;
        if (objectAccess.owns(object, principal)) return true;
        if (!share) return false;
        if (sameSubject(parseSubject(share.owner_subject), who)) return true;
        const transfers = await all("SELECT to_subject, expires_at FROM share_transfers WHERE service = 'media' AND kind = ? AND resource_id = ? AND state = 'pending'", [kind, String(id)]);
        for (const t of transfers) {
            if (sameSubject(parseSubject(t.to_subject), who) && notExpired(t.expires_at)) return true;
        }
        if (audience !== 'people') return false;
        const members = await all("SELECT subject, expires_at FROM share_members WHERE service = 'media' AND kind = ? AND resource_id = ?", [kind, String(id)]);
        for (const m of members) {
            if (sameSubject(parseSubject(m.subject), who) && notExpired(m.expires_at)) return true;
        }
        return false;
    }

    /**
     * Authorize one legacy row under the current sharing decision, keeping every non-visibility rule of timelines/
     * access.js (safe namespace, sandbox refusal, source app/namespace/owner match, service capability).
     */
    async function authorizeMediaRow({ kind, row, object, principal, role, forObject }) {
        // Bind the decision to the row's CURRENTLY mapped physical object: a remapped, cleared or missing row
        // mapping never authorizes the old object.
        if (!object || !row || String(row.object_id || '') !== String(object.id)
            || !objectAccess.safe(object) || !object.namespace) throw notFound();
        if (!await serviceScopeAllows(object, principal, { role, forObject })) throw notFound();
        const viewer = viewerOf(principal);
        const base = await objectAccess.allow({ object: { ...object, visibility: 'public' }, principal: viewer, role, forObject });
        if (!base) throw notFound();
        const { audience, share } = await currentAudience(kind, Number(row.id), row);
        if (openAudience(audience)) return;
        if (await shareAllows(kind, Number(row.id), share, object, viewer, audience)) return;
        throw notFound();
    }

    async function authorizeRequested(objectId, principal) {
        if (typeof objectId !== 'string' || !OBJECT.test(objectId)) throw notFound();
        const who = viewerOf(principal);
        let obj = null;
        try { obj = await objectAccess.objectFor(objectId, who); } catch (err) {
            // The access helper's 404 is a confirmed missing/denied object; a database or service failure is retryable.
            if (err && err.status === 404) obj = null;
            else throw unavailable('The object store is unavailable');
        }
        if (obj) {
            if (!await serviceScopeAllows(obj, principal)) throw notFound();
            const legacy = await legacyRow(obj);
            if (!legacy) {
                if (declaredLegacy(obj)) throw notFound();
                return obj;
            }
            if (legacy.kind === 'vod' && legacy.row.clips_only) throw notFound();
            await authorizeMediaRow({ kind: legacy.kind, row: legacy.row, object: obj, principal });
            return obj;
        }
        // A person on a `people` share reads an item whose fail-closed column/object is private.
        let raw;
        try { raw = await database.get('SELECT * FROM media_objects WHERE id = ?', [objectId]); } catch {
            throw unavailable('The object store is unavailable');
        }
        if (!raw) throw notFound();
        const legacy = await legacyRow(raw);
        if (!legacy) throw notFound();
        if (legacy.kind === 'vod' && legacy.row.clips_only) throw notFound();
        await authorizeMediaRow({ kind: legacy.kind, row: legacy.row, object: raw, principal });
        return raw;
    }

    async function authorizeVodRow(appId, v, principal, { forObject, role } = {}) {
        if (!v || v.app_id !== appId || v.clips_only || !v.object_id) throw notFound();
        const vObj = await database.get('SELECT * FROM media_objects WHERE id = ?', [v.object_id]);
        if (!vObj || vObj.app_id !== appId || String(v.object_id) !== String(vObj.id)) throw notFound();
        await authorizeMediaRow({ kind: 'vod', row: v, object: vObj, principal, role, forObject });
        return { appId, vodId: Number(v.id), objectId: vObj.id, durationMs: Math.max(0, Math.round((num(v.duration_seconds) || 0) * 1000)) };
    }

    /** A native recording object used as a clip's source keeps the canonical visibility/ownership rule. */
    async function authorizeSourceObject(sourceObj, principal, forObject) {
        if (!sourceObj || sourceObj.app_id !== forObject.app_id) throw notFound();
        if (!objectAccess.safe(sourceObj) || !sourceObj.namespace) throw notFound();
        if (!await serviceScopeAllows(sourceObj, principal, { role: 'source', forObject })) throw notFound();
        const viewer = viewerOf(principal);
        const base = await objectAccess.allow({ object: { ...sourceObj, visibility: 'public' }, principal: viewer, role: 'source', forObject });
        if (!base) throw notFound();
        if (sourceObj.visibility === 'private' && !objectAccess.owns(sourceObj, viewer)) throw notFound();
    }

    async function resolveRecording(recObj, principal, forObject) {
        let r;
        try {
            // A transcript read is side-effect-free: a plain recording-plan lookup, without HLS discovery/queues.
            r = await recordingService.get(recObj.app_id, recObj.id, { derive: false });
        } catch { throw unavailable('The recording store is unavailable'); }
        if (!r || !Array.isArray(r.parts) || !r.parts.length || r.parts.length > 200) throw notFound();
        const parts = [];
        for (const p of r.parts) {
            const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [Number(p.vod_id), recObj.app_id]);
            const s = await authorizeVodRow(recObj.app_id, v, principal, { forObject, role: 'source' });
            const partDuration = num(p.duration_ms);
            parts.push({
                vodId: s.vodId, objectId: s.objectId, startMs: Math.max(0, Math.round(num(p.start_ms) || 0)),
                durationMs: partDuration != null ? Math.max(0, Math.round(partDuration)) : s.durationMs,
                legacyDurationMs: s.durationMs,
            });
        }
        return { appId: recObj.app_id, parts, durationMs: Math.max(0, Math.round(num(r.duration_ms) || 0)), sourceObject: recObj };
    }

    async function resolveClip(obj, clipRow, principal) {
        const rels = await all("SELECT to_object_id, metadata FROM media_relationships WHERE from_object_id = ? AND relation = 'clip_of' LIMIT 2", [obj.id]);
        const ownMd = parseJson(obj.metadata, {});
        if (rels.length > 1 || (ownMd && ownMd.utc_clip === true && !rels.length)) throw notFound();
        const relMeta = rels.length ? parseJson(rels[0].metadata, {}) : {};
        const fromSec = Math.max(0, num(relMeta.start_time) ?? num(clipRow.start_time) ?? 0);
        const endRaw = num(relMeta.end_time) ?? num(clipRow.end_time);
        const durRow = num(clipRow.duration_seconds) || 0;
        const toSec = Math.max(fromSec, endRaw != null && endRaw > 0 ? endRaw : fromSec + durRow);
        const window = { fromMs: Math.round(fromSec * 1000), toMs: Math.round(toSec * 1000) };
        const durationMs = Math.round((toSec - fromSec) * 1000);
        if (rels.length) {
            const sourceObj = await database.get('SELECT * FROM media_objects WHERE id = ?', [rels[0].to_object_id]);
            if (!sourceObj || sourceObj.app_id !== obj.app_id || sourceObj.kind === 'clip') throw notFound();
            if (isRecordingObject(sourceObj)) {
                await authorizeSourceObject(sourceObj, principal, obj);
                const rec = await resolveRecording(sourceObj, principal, obj);
                return { kind: 'clip', appId: obj.app_id, parts: rec.parts, window, durationMs, sourceObject: sourceObj };
            }
            const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE object_id = ? AND app_id = ?', [sourceObj.id, obj.app_id]);
            const s = await authorizeVodRow(obj.app_id, v, principal, { forObject: obj, role: 'source' });
            return { kind: 'clip', appId: obj.app_id, parts: [{ vodId: s.vodId, objectId: s.objectId, startMs: 0, durationMs: s.durationMs, legacyDurationMs: s.durationMs }], window, durationMs };
        }
        // A legacy clip with no clip_of edge: its clip row names the source VOD.
        const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [Number(clipRow.vod_id), obj.app_id]);
        const s = await authorizeVodRow(obj.app_id, v, principal, { forObject: obj, role: 'source' });
        return { kind: 'clip', appId: obj.app_id, parts: [{ vodId: s.vodId, objectId: s.objectId, startMs: 0, durationMs: s.durationMs, legacyDurationMs: s.durationMs }], window, durationMs };
    }

    /** The transcript plan for an object when it has one; null for native uploads with no legacy VOD/clip plan. */
    async function resolvePlan(obj, principal) {
        const legacy = await legacyRow(obj);
        if (legacy && legacy.kind === 'vod') {
            const s = await authorizeVodRow(obj.app_id, legacy.row, principal, { forObject: obj });
            return { kind: 'vod', appId: s.appId, parts: [{ vodId: s.vodId, objectId: s.objectId, startMs: 0, durationMs: s.durationMs, legacyDurationMs: s.durationMs }], window: null, durationMs: s.durationMs };
        }
        if (legacy && legacy.kind === 'clip') return await resolveClip(obj, legacy.row, principal);
        if (isRecordingObject(obj)) {
            const rec = await resolveRecording(obj, principal, obj);
            return { kind: 'recording', ...rec, window: null };
        }
        return null;
    }

    async function resolve(obj, principal) {
        const plan = await resolvePlan(obj, principal);
        if (!plan) throw notFound();
        return plan;
    }

    /** Read and normalise the owning app's transcripts for one authorised plan (clip window / joined parts applied). */
    async function loadTranscriptDocument(src, principal, options = {}) {
        const ids = src.parts.map((p) => p.vodId);
        const viewer = delegatedService(principal) ? principal.viewer.subject : null;
        const tx = await fetchTranscripts(src.appId, ids, { principal, authorization: options && options.authorization || null, parts: src.parts, viewer });
        let segments = [], events = [];
        const maxMs = src.kind === 'recording' ? (src.durationMs || Infinity) : Infinity;
        for (const part of src.parts) {
            const t = tx[Number(part.vodId)];
            if (!t) throw unavailable();
            const n = normalise(t);
            const offset = Math.max(0, Math.round(num(part.startMs) || 0));
            for (const s of n.segments) {
                const start_ms = sanitizeMs(s.start_ms + offset), end_ms = sanitizeMs(s.end_ms + offset);
                if (start_ms >= maxMs) continue;
                segments.push({ ...s, start_ms, end_ms: Math.min(end_ms, maxMs) });
            }
            for (const e of n.events) {
                const start_ms = sanitizeMs(e.start_ms + offset), end_ms = sanitizeMs(e.end_ms + offset);
                if (start_ms >= maxMs) continue;
                events.push({ ...e, start_ms, end_ms: Math.min(end_ms, maxMs) });
            }
        }
        if (src.kind === 'clip' && src.window) {
            const cut = sliceWindow(segments, events, src.window.fromMs, src.window.toMs);
            segments = cut.segments; events = cut.events;
        }
        segments = segments.sort(byStart);
        events = events.sort(byStart);
        for (const s of segments) if (s.end_ms < s.start_ms) s.end_ms = s.start_ms;
        for (const e of events) if (e.end_ms < e.start_ms) e.end_ms = e.start_ms;
        const durationMs = Number.isFinite(src.durationMs) && src.durationMs > 0 ? src.durationMs
            : Math.max(0, ...segments.map((s) => s.end_ms), ...events.map((e) => e.end_ms));
        return { segments, events, durationMs };
    }

    /** The caller's own person subject (a delegated service uses its verified viewer), for owner-only tool reads. */
    function ownerSubject(principal) {
        const who = viewerOf(principal);
        return who && who.type === 'user' && typeof who.subject === 'string' ? who.subject : null;
    }
    const ownsRequested = (obj, principal) => !!obj && obj.owner_subject === ownerSubject(principal);
    const ownerAllowed = (obj, principal, options) => !(options && options.ownerOnly) || ownsRequested(obj, principal);

    /** Recheck the requested object, its current sources, ordered parts and every source row before returning bytes. */
    async function recheckSourcePlan(objectId, obj, src, principal, options = {}) {
        const objNow = await authorizeRequested(objectId, principal);
        if (!objNow || objNow.id !== obj.id) throw notFound();
        if (!ownerAllowed(objNow, principal, options)) throw notFound();
        const srcNow = await resolve(objNow, principal);
        if (!samePlan(src, srcNow)) throw notFound();
        for (let i = 0; i < src.parts.length; i++) {
            const part = src.parts[i];
            const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [part.vodId, src.appId]);
            const s = await authorizeVodRow(src.appId, v, principal, { forObject: objNow, role: 'source' });
            // Legacy VOD durations are rounded to whole seconds while a joined recording part keeps its exact
            // timeline span (a 9.98 s part stored as 10 s): compare each against the same source clock it came from.
            const expectedLegacy = part.legacyDurationMs != null ? part.legacyDurationMs : (part.durationMs || 0);
            if (s.appId !== src.appId || s.vodId !== part.vodId || s.objectId !== part.objectId
                || s.durationMs !== expectedLegacy) throw notFound();
        }
        if (src.sourceObject) await authorizeSourceObject(srcNow.sourceObject, principal, objNow);
        return objNow;
    }

    /**
     * A source read failed. Recheck current visibility and the source plan before choosing the answer: a source or
     * object withdrawn while the read ran is 404 (never leaked as an unavailable source), while the same failure with
     * the access and plan still valid is the original transient 503.
     */
    async function throwAfterReadFailure(err, objectId, obj, src, principal, options = {}) {
        try {
            await recheckSourcePlan(objectId, obj, src, principal, options);
        } catch (recheckErr) {
            if (recheckErr && recheckErr.status === 404) throw recheckErr;
            if (recheckErr && (recheckErr.status === 503 || recheckErr.status === undefined)) {
                throw unavailable('The access check is unavailable');
            }
            throw recheckErr;
        }
        throw err;
    }

    /**
     * The narrowest current audience of an authorised transcript (public | link | people | private | none): the
     * requested object's own visibility, its legacy row's sharing decision, and every source part's row and object,
     * and a clip's recording source. Only 'public' may go to Search (index-document.js); a link-only (unlisted)
     * transcript is read anonymously by whoever has the link but is never listed. 'private' is only the conservative
     * classification of a readable item (a link share over a private column). A source confirmed gone since the plan
     * was authorised (its legacy row, a part's row or object, the recording source missing, remapped, deleted or no
     * longer servable) is 'none': a refusal, never a readable 'private'. A failed lookup throws (unknown, never none).
     */
    async function audienceOf(obj, src) {
        const gone = (o) => !o || !objectAccess.safe(o);
        let out = objectAudience(obj);
        const legacy = await legacyRow(obj);
        if (!legacy && (src.kind === 'vod' || src.kind === 'clip')) return 'none';
        if (legacy) out = narrower(out, (await currentAudience(legacy.kind, Number(legacy.row.id), legacy.row)).audience);
        for (const part of src.parts) {
            const v = await database.get('SELECT id, app_id, object_id, visibility, is_public FROM vods WHERE id = ? AND app_id = ?', [part.vodId, src.appId]);
            if (!v || String(v.object_id || '') !== String(part.objectId)) return 'none';
            out = narrower(out, (await currentAudience('vod', Number(v.id), v)).audience);
            const partObj = await database.get('SELECT id, visibility, lifecycle_status, review_status, review_category FROM media_objects WHERE id = ?', [part.objectId]);
            if (gone(partObj)) return 'none';
            out = narrower(out, objectAudience(partObj));
        }
        if (src.sourceObject) {
            const s = await database.get('SELECT id, visibility, lifecycle_status, review_status, review_category FROM media_objects WHERE id = ?', [src.sourceObject.id]);
            if (gone(s)) return 'none';
            out = narrower(out, objectAudience(s));
        }
        return out;
    }

    /**
     * Search's view of one transcript now (index-document.js): 'none' when an anonymous reader is refused (missing,
     * deleted, private, people, hidden, sandbox, a withdrawn source), else the narrowest audience of what anonymous
     * reads. Reads no transcript words. An operational failure throws (503): it is never taken as public or as gone.
     */
    async function indexAudience(objectId) {
        const anonymous = { type: 'anonymous' };
        try {
            const obj = await authorizeRequested(objectId, anonymous);
            const src = await resolve(obj, anonymous);
            return await audienceOf(obj, src);
        } catch (err) {
            if (err && err.status === 404) return 'none';
            throw err;
        }
    }

    async function get(objectId, principal, options = {}) {
        if (typeof objectId !== 'string' || !OBJECT.test(objectId)) throw notFound();
        const obj = await authorizeRequested(objectId, principal);
        if (!ownerAllowed(obj, principal, options)) throw notFound();
        const src = await resolve(obj, principal);
        let doc;
        try {
            doc = await loadTranscriptDocument(src, principal, options);
        } catch (err) {
            await throwAfterReadFailure(err, objectId, obj, src, principal, options);
        }
        // Recheck the requested object, its current sources and every source read from before returning bytes; the
        // exact source/window/ordered-part plan must still be the one that was fetched (an edit during the read cannot
        // return the previous cut's captions).
        const objNow = await recheckSourcePlan(objectId, obj, src, principal, options);
        const out = {
            object_id: objNow.id,
            app_id: src.appId,
            kind: src.kind,
            duration_ms: doc.durationMs,
            language: null,
            segments: doc.segments,
            text: doc.segments.map((s) => s.text).join(' ').trim(),
            sound_events: doc.events,
        };
        // The audience the read was decided under, for the Search indexer only: not enumerable, so the JSON answer is
        // unchanged. A failed lookup leaves it null (never public): the read still answers, nothing is indexed.
        let audience = null;
        try { audience = await audienceOf(objNow, src); } catch { audience = null; }
        Object.defineProperty(out, 'audience', { value: audience, enumerable: false });
        return out;
    }

    /**
     * One object's stored translated caption track (plan-media-brain §3: GET /v1/transcripts/:objectId/translations/:lang).
     * Access, current sharing, the exact clip/recording source plan and post-await revalidation are the same as get().
     * A stored track is served only when it names this exact object, caption kind and canonical language, and its
     * captured source segments (timing and original wording) exactly match the current authorised source plan; a
     * missing or mismatched revision (a trimmed clip keeping its object id, a joined-part change) is suppressed.
     */
    async function translation(objectId, lang, principal, options = {}) {
        const clean = cleanLanguage(lang);
        if (!clean) throw Object.assign(new Error('lang must be a language tag like "es" or "pt-BR"'), { status: 400, code: 'input.invalid' });
        if (typeof objectId !== 'string' || !OBJECT.test(objectId)) throw notFound();
        const obj = await authorizeRequested(objectId, principal);
        if (!ownerAllowed(obj, principal, options)) throw notFound();
        const src = await resolve(obj, principal);
        const viewer = (principal && principal.type === 'user' && SUBJECT.test(principal.subject)) ? principal.subject
            : (delegatedService(principal) && principal.viewer && SUBJECT.test(principal.viewer.subject)) ? principal.viewer.subject
                : (typeof options.viewer === 'string' && SUBJECT.test(options.viewer) ? options.viewer : null);
        let data, transcript;
        try {
            [data, transcript] = await Promise.all([
                fetchTranslation(obj.id, clean, { authorization: options.authorization || null, actor: principal, viewer }),
                loadTranscriptDocument(src, principal, options),
            ]);
        } catch (err) {
            // A failed source read must not return before visibility is rechecked: withdrawal during the read is 404,
            // a transient source failure with the access and plan intact keeps its original 503.
            await throwAfterReadFailure(err, objectId, obj, src, principal, options);
        }
        // Recheck the requested object and its source plan after the AI read: a withdrawal during the await answers 404,
        // and the re-read part rows must be the exact rows of the authorised plan.
        const objNow = await recheckSourcePlan(objectId, obj, src, principal, options);
        // Only AI's explicit found:false is a confirmed missing track; an absent or malformed upstream success is
        // an unavailable translation source (503), never a 404.
        if (data && data.found === false) throw trackMissing();
        if (!data || typeof data !== 'object' || Array.isArray(data) || data.found !== true || !Array.isArray(data.segments)) {
            throw unavailable('The translation source returned an invalid answer');
        }
        if (data.segments.length > MAX_TRANSLATION_SEGMENTS) {
            throw unavailable('The translation source returned too many segments');
        }
        if (data.object_id !== obj.id) throw unavailable('The translation source returned another object');
        if (data.kind !== 'captions') throw unavailable('The translation source returned another caption kind');
        if (typeof data.lang !== 'string' || cleanLanguage(data.lang) !== clean) {
            throw unavailable('The translation source returned another language');
        }
        const sourceLanguage = cleanLanguage(data.source_lang || data.source_language) || null;
        const maxMs = Number.isFinite(src.durationMs) && src.durationMs > 0 ? src.durationMs : Infinity;
        const segments = [], captured = [];
        for (const s of data.segments) {
            if (!s || typeof s !== 'object') continue;
            const from = num(s.from), to = num(s.to);
            if (from == null || to == null || from < 0 || to <= from) continue;
            const translated = typeof s.translation === 'string' && s.translation.trim()
                ? s.translation.trim() : (typeof s.text === 'string' ? s.text.trim() : '');
            if (!translated) continue;
            const start_ms = sanitizeMs(from * 1000);
            let end_ms = sanitizeMs(to * 1000);
            if (start_ms >= maxMs) continue;
            end_ms = Math.min(end_ms, maxMs);
            if (end_ms <= start_ms) continue;
            const original = typeof s.text === 'string' ? s.text.trim() : '';
            if (!original) throw trackMissing();   // a track with no captured source revision cannot be bound to the plan
            // Speaker attribution is not verified against the owning app's current source revision; omit it rather
            // than carry a stale speaker from a previous part/window generation.
            const seg = { start_ms, end_ms, text: translated, speaker: null };
            if (original !== translated) seg.source_text = original;
            segments.push(seg);
            captured.push({ start_ms: Math.round(from * 1000), end_ms: Math.round(to * 1000), text: original });
        }
        if (!sameSourceRevision(captured, transcript.segments)) throw trackMissing();
        segments.sort(byStart);
        const durationMs = Number.isFinite(src.durationMs) && src.durationMs > 0 ? src.durationMs
            : Math.max(0, ...segments.map((s) => s.end_ms));
        return {
            object_id: objNow.id,
            app_id: src.appId,
            kind: src.kind,
            duration_ms: durationMs,
            language: clean,
            source_language: sourceLanguage,
            segments,
            text: segments.map((s) => s.text).join(' ').trim(),
        };
    }

    /**
     * A side-effect-free current Media object-access decision (not a transcript read and not a transcript plan
     * requirement): exact object_id or legacy_ref in, { allowed, object_id, app_id, namespace, kind, legacy_ref } or
     * null. Native uploads with no legacy plan are decided by the object's own current policy; clips and recordings
     * also validate their live sources when they have one. A delegated service principal must satisfy both its own
     * namespace/capability scope and the viewer's current Media access. Denied, missing and invalid-tracking objects
     * all answer the same (null) so existence never leaks.
     */
    async function checkObjectAccess(query, principal) {
        try {
            if (!query || typeof query !== 'object') return null;
            let raw = null;
            if (typeof query.object_id === 'string') {
                if (!OBJECT.test(query.object_id)) return null;
                raw = await database.get('SELECT * FROM media_objects WHERE id = ?', [query.object_id]);
                if (!raw) return null;
                if (query.legacy_ref != null && raw.legacy_ref !== String(query.legacy_ref)) return null;
            } else if (typeof query.legacy_ref === 'string') {
                const ref = /^(legacy:([a-z0-9-]{1,32}):(vod|clip):([1-9][0-9]{0,15}))$/.exec(query.legacy_ref);
                if (!ref) return null;
                raw = await database.get('SELECT * FROM media_objects WHERE legacy_ref = ?', [ref[1]]);
                if (!raw || raw.app_id !== ref[2]) return null;
            } else return null;
            const obj = await authorizeRequested(raw.id, principal);
            if (!obj || obj.id !== raw.id) return null;
            // Source policy still binds clips/recordings; native uploads without a legacy plan are not rejected.
            if (obj.kind === 'clip' || isRecordingObject(obj)) await resolvePlan(obj, principal);
            return { allowed: true, object_id: obj.id, app_id: obj.app_id, namespace: obj.namespace || null, kind: obj.kind, legacy_ref: obj.legacy_ref || null };
        } catch { return null; }
    }

    return { get, translation, indexAudience, checkAccess: checkObjectAccess, checkObjectAccess };
}

function sanitizeMs(n) {
    const v = Number(n);
    return Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 8.64e15) : 0;
}

module.exports = {
    createTranscriptService, defaultFetchTranscripts, defaultFetchTranslation, cleanLanguage, normalise, sliceWindow, unavailable,
    MAX_TRANSLATION_BYTES, MAX_TRANSLATION_SEGMENTS,
};
