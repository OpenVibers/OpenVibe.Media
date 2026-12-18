/**
 * OpenVibe.Media — transcripts for every media object (plan-media-brain §3):
 *
 *   GET /v1/transcripts/:objectId        normalised speech segments and sound events (JSON)
 *   GET /v1/transcripts/:objectId.vtt    WebVTT captions (speech cues and sound descriptions)
 *   GET /v1/transcripts/:objectId.srt    SubRip captions
 *
 * The owning app owns the transcript (for Live: its verified timeline, or the stored transcript blob). For a clip the
 * source VOD's transcript is cut to the clip window in clip time; for a joined recording the parts' transcripts are
 * concatenated in recording time. Access follows the canonical object policy in timelines/access.js (public/unlisted
 * anonymously, private only to its owner/owning service), so a private object answers exactly like a missing one.
 */
'use strict';

const db = require('../db/database');
const access = require('../timelines/access');
const frames = require('../thumbnails/live-frame-service');
const recordings = require('../vod/recordings');
const { missing: notFound } = require('../clip/utc-service');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const LEGACY = /^legacy:([^:]+):(vod|clip):(\d+)$/;
const unavailable = (detail = 'The transcript source is unavailable') => Object.assign(new Error(detail), { status: 503, code: 'transcript.unavailable' });

function defaultFetchTranscripts(appId, vodIds) {
    const ids = [...new Set((vodIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
    if (!ids.length) return Promise.resolve({});
    const base = frames.APP_INTERNAL_URLS[appId];
    if (!base) throw unavailable('The owning app has no transcript source');
    return fetch(`${String(base).replace(/\/+$/, '')}/api/chat-ai/vod-transcripts?ids=${ids.join(',')}`, { signal: AbortSignal.timeout(5000) })
        .then(async (res) => {
            if (!res.ok) throw unavailable();
            let body;
            try { body = await res.json(); } catch { throw unavailable(); }
            const tx = body && body.transcripts;
            if (!tx || typeof tx !== 'object') throw unavailable();
            return tx;
        }, () => { throw unavailable(); });
}

const isPrivate = (row) => (row.visibility || (row.is_public ? 'public' : 'private')) === 'private';
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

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

function createTranscriptService({ fetchTranscripts = defaultFetchTranscripts, database = db, objectAccess = access, recordingService = recordings } = {}) {
    async function vodSource(appId, vodId) {
        const v = await database.get('SELECT id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE id = ? AND app_id = ?', [vodId, appId]);
        if (!v || v.clips_only || isPrivate(v)) throw notFound();
        return { appId, vodId: Number(v.id), durationMs: Math.max(0, Math.round((num(v.duration_seconds) || 0) * 1000)) };
    }

    async function resolve(obj) {
        const ref = LEGACY.exec(String(obj.legacy_ref || ''));
        if (ref) {
            const appId = obj.app_id;
            const kind = ref[2], id = Number(ref[3]);
            if (kind === 'vod') return { kind: 'vod', ...(await vodSource(appId, id)) };
            if (kind === 'clip') {
                const c = await database.get('SELECT id, vod_id, start_time, end_time, duration_seconds, visibility, is_public FROM clips WHERE id = ? AND app_id = ?', [id, appId]);
                if (!c || isPrivate(c)) throw notFound();
                const source = await vodSource(appId, Number(c.vod_id));
                const from = Math.max(0, num(c.start_time) || 0);
                const to = Math.max(from, num(c.end_time) ?? (from + (num(c.duration_seconds) || 0)));
                return { kind: 'clip', appId, vodId: source.vodId, window: { fromMs: Math.round(from * 1000), toMs: Math.round(to * 1000) },
                    durationMs: Math.round((to - from) * 1000) };
            }
        }
        const v = await database.get('SELECT id, visibility, is_public, clips_only, duration_seconds FROM vods WHERE object_id = ? AND app_id = ?', [obj.id, obj.app_id]);
        if (v) return { kind: 'vod', ...(await vodSource(obj.app_id, Number(v.id))) };
        const c = await database.get('SELECT id, vod_id, start_time, end_time, duration_seconds, visibility, is_public FROM clips WHERE object_id = ? AND app_id = ?', [obj.id, obj.app_id]);
        if (c) {
            if (isPrivate(c)) throw notFound();
            const source = await vodSource(obj.app_id, Number(c.vod_id));
            const from = Math.max(0, num(c.start_time) || 0);
            const to = Math.max(from, num(c.end_time) ?? (from + (num(c.duration_seconds) || 0)));
            return { kind: 'clip', appId: obj.app_id, vodId: source.vodId, window: { fromMs: Math.round(from * 1000), toMs: Math.round(to * 1000) }, durationMs: Math.round((to - from) * 1000) };
        }
        const rec = await database.get('SELECT app_id FROM media_recordings WHERE object_id = ?', [obj.id]);
        if (rec) {
            const r = await recordingService.get(rec.app_id, obj.id);
            if (!r || !Array.isArray(r.parts) || !r.parts.length) throw notFound();
            return { kind: 'recording', appId: rec.app_id, parts: r.parts, durationMs: Math.max(0, Math.round(num(r.duration_ms) || 0)) };
        }
        throw notFound();
    }

    async function get(objectId, principal) {
        if (!OBJECT.test(String(objectId))) throw notFound();
        const obj = await objectAccess.objectFor(objectId, principal);
        const src = await resolve(obj);
        let segments = [], events = [];
        if (src.kind === 'recording') {
            const ids = src.parts.map((p) => p.vod_id);
            const tx = await fetchTranscripts(src.appId, ids);
            const maxMs = src.durationMs || Infinity;
            for (const part of src.parts) {
                const t = tx[Number(part.vod_id)];
                if (!t) throw unavailable();
                const n = normalise(t);
                const offset = Math.max(0, Math.round(num(part.start_ms) || 0));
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
        } else {
            const tx = await fetchTranscripts(src.appId, [src.vodId]);
            const t = tx[src.vodId];
            if (!t) throw unavailable();
            const n = normalise(t);
            if (src.kind === 'clip') {
                const cut = sliceWindow(n.segments, n.events, src.window.fromMs, src.window.toMs);
                segments = cut.segments; events = cut.events;
            } else { segments = n.segments; events = n.events; }
        }
        segments = segments.sort(byStart);
        events = events.sort(byStart);
        for (const s of segments) if (s.end_ms < s.start_ms) s.end_ms = s.start_ms;
        for (const e of events) if (e.end_ms < e.start_ms) e.end_ms = e.start_ms;
        const durationMs = Number.isFinite(src.durationMs) && src.durationMs > 0 ? src.durationMs
            : Math.max(0, ...segments.map((s) => s.end_ms), ...events.map((e) => e.end_ms));
        return {
            object_id: obj.id,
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
