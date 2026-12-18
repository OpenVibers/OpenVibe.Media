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
const access = require('../timelines/access');
const frames = require('../thumbnails/live-frame-service');
const recordings = require('../vod/recordings');
const { missing: notFound } = require('../clip/utc-service');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const LEGACY = /^legacy:([^:]+):(vod|clip):(\d+)$/;
const SUBJECT = /^(usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/;
const unavailable = (detail = 'The transcript source is unavailable') => Object.assign(new Error(detail), { status: 503, code: 'transcript.unavailable' });

function defaultFetchTranscripts(appId, vodIds, options = {}) {
    const ids = [...new Set((vodIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
    if (!ids.length) return Promise.resolve({});
    const base = frames.APP_INTERNAL_URLS[appId];
    if (!base) throw unavailable('The owning app has no transcript source');
    const root = String(base).replace(/\/+$/, '');
    return fetch(`${root}/api/chat-ai/vod-transcripts?ids=${ids.join(',')}`, { signal: AbortSignal.timeout(5000) })
        .then(async (res) => {
            if (!res.ok) throw unavailable();
            let body;
            try { body = await res.json(); } catch { throw unavailable(); }
            const tx = body && body.transcripts;
            if (!tx || typeof tx !== 'object') throw unavailable();
            return tx;
        }, () => { throw unavailable(); })
        .then(async (tx) => {
            // The public batch omits private VODs. For a verified caller who forwarded their Authorization header to
            // Live, read each omitted Live VOD through Live's authorized VOD route (it applies the caller's own
            // access); an unauthorised or missing one is omitted exactly as before.
            const auth = typeof options.authorization === 'string' ? options.authorization.trim() : '';
            if (appId !== 'live' || !/^Bearer [^ ,]+$/i.test(auth)) return tx;
            const missing = ids.filter((id) => !tx[id]);
            if (!missing.length) return tx;
            await Promise.all(missing.map(async (id) => {
                try {
                    const res = await fetch(`${root}/api/vods/${id}`, {
                        headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(5000),
                    });
                    if (!res.ok) return;
                    const body = await res.json();
                    const vod = body && body.vod;
                    if (!vod) return;
                    let list = vod.ai_transcript_json;
                    if (typeof list === 'string' && list) { try { list = JSON.parse(list); } catch { list = null; } }
                    if (list && !Array.isArray(list) && Array.isArray(list.segments)) list = list.segments;
                    const segments = (Array.isArray(list) ? list : []).map((s) => ({
                        start: num(s && s.start) ?? 0, end: num(s && s.end) ?? 0, text: String((s && s.text) || '').trim(),
                    })).filter((s) => s.text && s.end >= s.start);
                    const text = segments.length ? segments.map((s) => s.text).join(' ')
                        : (typeof vod.ai_transcript === 'string' ? vod.ai_transcript.trim() : '');
                    if (!segments.length && !text) return;
                    tx[id] = { transcript: text || null, segments, events: [] };
                } catch { /* unauthorised or unreadable: omitted like the public batch */ }
            }));
            return tx;
        });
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
            || ap[i].startMs !== bp[i].startMs || (ap[i].durationMs || 0) !== (bp[i].durationMs || 0)) return false;
    }
    return true;
}

function createTranscriptService({ fetchTranscripts = defaultFetchTranscripts, database = db, objectAccess = access, recordingService = recordings } = {}) {
    const all = async (sql, params) => {
        if (typeof database.all === 'function') return await database.all(sql, params);
        const one = await database.get(sql, params);
        return one ? [one] : [];
    };

    /** The legacy VOD/clip row behind an object, or null (recordings and other native objects have none). */
    async function legacyRow(obj) {
        const ref = LEGACY.exec(String(obj.legacy_ref || ''));
        if (ref) {
            const appId = obj.app_id, kind = ref[2], id = Number(ref[3]);
            if (!Number.isSafeInteger(id) || id <= 0) return null;
            if (kind === 'vod') {
                const row = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [id, appId]);
                return row ? { kind, row } : null;
            }
            const row = await database.get('SELECT id, app_id, object_id, vod_id, recording_object_id, start_time, end_time, duration_seconds, visibility, is_public FROM clips WHERE id = ? AND app_id = ?', [id, appId]);
            return row ? { kind, row } : null;
        }
        const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE object_id = ? AND app_id = ?', [obj.id, obj.app_id]);
        if (v) return { kind: 'vod', row: v };
        const c = await database.get('SELECT id, app_id, object_id, vod_id, recording_object_id, start_time, end_time, duration_seconds, visibility, is_public FROM clips WHERE object_id = ? AND app_id = ?', [obj.id, obj.app_id]);
        if (c) return { kind: 'clip', row: c };
        return null;
    }

    /** The current sharing decision for a legacy VOD/clip: its shares row's audience, else the legacy column. */
    async function currentAudience(kind, rowId, row) {
        let share;
        try {
            share = await database.get("SELECT audience, owner_subject FROM shares WHERE service = 'media' AND kind = ? AND resource_id = ?", [kind, String(rowId)]);
        } catch { throw notFound(); }   // a broken sharing lookup fails closed, never falls back to the old visibility column
        if (share && ['public', 'link', 'people', 'private'].includes(share.audience)) return { audience: share.audience, share };
        const vis = rowVisibility(row);
        return { audience: vis === 'public' ? 'public' : vis === 'unlisted' ? 'link' : 'private', share: null };
    }

    /** The sharing store's canView rule: owner, listed person, or pending transfer recipient; services use their own grant. */
    async function shareAllows(kind, id, share, object, principal, audience) {
        if (principal && principal.type === 'service') return !!objectAccess.owns(object, principal);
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
        if (!object || !objectAccess.safe(object) || !object.namespace) throw notFound();
        const base = await objectAccess.allow({ object: { ...object, visibility: 'public' }, principal, role, forObject });
        if (!base) throw notFound();
        const { audience, share } = await currentAudience(kind, Number(row.id), row);
        if (openAudience(audience)) return;
        if (await shareAllows(kind, Number(row.id), share, object, principal, audience)) return;
        throw notFound();
    }

    async function authorizeRequested(objectId, principal) {
        if (!OBJECT.test(String(objectId))) throw notFound();
        let obj = null;
        try { obj = await objectAccess.objectFor(objectId, principal); } catch { obj = null; }
        if (obj) {
            const legacy = await legacyRow(obj);
            if (legacy) {
                if (legacy.kind === 'vod' && legacy.row.clips_only) throw notFound();
                await authorizeMediaRow({ kind: legacy.kind, row: legacy.row, object: obj, principal });
            }
            return obj;
        }
        // A person on a `people` share reads an item whose fail-closed column/object is private.
        let raw = null;
        try { raw = await database.get('SELECT * FROM media_objects WHERE id = ?', [objectId]); } catch { raw = null; }
        if (!raw) throw notFound();
        const legacy = await legacyRow(raw);
        if (!legacy) throw notFound();
        if (legacy.kind === 'vod' && legacy.row.clips_only) throw notFound();
        await authorizeMediaRow({ kind: legacy.kind, row: legacy.row, object: raw, principal });
        return raw;
    }

    async function authorizeVodRow(appId, v, principal, { forObject, role } = {}) {
        if (!v || v.app_id !== appId || v.clips_only) throw notFound();
        const vObj = v.object_id ? await database.get('SELECT * FROM media_objects WHERE id = ?', [v.object_id]) : null;
        if (!vObj || vObj.app_id !== appId) throw notFound();
        await authorizeMediaRow({ kind: 'vod', row: v, object: vObj, principal, role, forObject });
        return { appId, vodId: Number(v.id), objectId: vObj.id, durationMs: Math.max(0, Math.round((num(v.duration_seconds) || 0) * 1000)) };
    }

    /** A native recording object used as a clip's source keeps the canonical visibility/ownership rule. */
    async function authorizeSourceObject(sourceObj, principal, forObject) {
        if (!sourceObj || sourceObj.app_id !== forObject.app_id) throw notFound();
        if (!objectAccess.safe(sourceObj) || !sourceObj.namespace) throw notFound();
        const base = await objectAccess.allow({ object: { ...sourceObj, visibility: 'public' }, principal, role: 'source', forObject });
        if (!base) throw notFound();
        if (sourceObj.visibility === 'private' && !objectAccess.owns(sourceObj, principal)) throw notFound();
    }

    async function resolveRecording(recObj, principal, forObject) {
        const r = await recordingService.get(recObj.app_id, recObj.id);
        if (!r || !Array.isArray(r.parts) || !r.parts.length || r.parts.length > 200) throw notFound();
        const parts = [];
        for (const p of r.parts) {
            const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [Number(p.vod_id), recObj.app_id]);
            const s = await authorizeVodRow(recObj.app_id, v, principal, { forObject, role: 'source' });
            const partDuration = num(p.duration_ms);
            parts.push({
                vodId: s.vodId, objectId: s.objectId, startMs: Math.max(0, Math.round(num(p.start_ms) || 0)),
                durationMs: partDuration != null ? Math.max(0, Math.round(partDuration)) : s.durationMs,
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
            return { kind: 'clip', appId: obj.app_id, parts: [{ vodId: s.vodId, objectId: s.objectId, startMs: 0, durationMs: s.durationMs }], window, durationMs };
        }
        // A legacy clip with no clip_of edge: its clip row names the source VOD.
        const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [Number(clipRow.vod_id), obj.app_id]);
        const s = await authorizeVodRow(obj.app_id, v, principal, { forObject: obj, role: 'source' });
        return { kind: 'clip', appId: obj.app_id, parts: [{ vodId: s.vodId, objectId: s.objectId, startMs: 0, durationMs: s.durationMs }], window, durationMs };
    }

    async function resolve(obj, principal) {
        const legacy = await legacyRow(obj);
        if (legacy && legacy.kind === 'vod') {
            const s = await authorizeVodRow(obj.app_id, legacy.row, principal, { forObject: obj });
            return { kind: 'vod', appId: s.appId, parts: [{ vodId: s.vodId, objectId: s.objectId, startMs: 0, durationMs: s.durationMs }], window: null, durationMs: s.durationMs };
        }
        if (legacy && legacy.kind === 'clip') return await resolveClip(obj, legacy.row, principal);
        if (isRecordingObject(obj)) {
            const rec = await resolveRecording(obj, principal, obj);
            return { kind: 'recording', ...rec, window: null };
        }
        throw notFound();
    }

    async function get(objectId, principal, options = {}) {
        if (!OBJECT.test(String(objectId))) throw notFound();
        const obj = await authorizeRequested(objectId, principal);
        const src = await resolve(obj, principal);
        const ids = src.parts.map((p) => p.vodId);
        const tx = await fetchTranscripts(src.appId, ids, { principal, authorization: options && options.authorization || null });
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
        // Recheck the requested object, its current sources and every source read from before returning bytes; the
        // exact source/window/ordered-part plan must still be the one that was fetched (an edit during the read cannot
        // return the previous cut's captions).
        const objNow = await authorizeRequested(objectId, principal);
        const srcNow = await resolve(objNow, principal);
        if (!samePlan(src, srcNow)) throw notFound();
        for (const part of src.parts) {
            const v = await database.get('SELECT id, app_id, object_id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [part.vodId, src.appId]);
            await authorizeVodRow(src.appId, v, principal, { forObject: objNow, role: 'source' });
        }
        if (src.sourceObject) await authorizeSourceObject(src.sourceObject, principal, objNow);
        return {
            object_id: objNow.id,
            app_id: src.appId,
            kind: src.kind,
            duration_ms: durationMs,
            language: null,
            segments,
            text: segments.map((s) => s.text).join(' ').trim(),
            sound_events: events,
        };
    }

    return { get };
}

function sanitizeMs(n) {
    const v = Number(n);
    return Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 8.64e15) : 0;
}

module.exports = { createTranscriptService, defaultFetchTranscripts, normalise, sliceWindow, unavailable };
