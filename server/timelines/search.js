'use strict';
/**
 * Consent-aware Media object search (plan-media-brain item 163, Media slice): GET /v1/timelines/:objectId/search.
 * Searches authorized transcript text, sound events and timeline markers using the same snapshot and transcript
 * sharing/consent reads as the transcript and timeline routes. Results are bounded snippets/events only; no raw
 * private or withheld transcript data is returned and unavailable transcripts never fabricate matches.
 * Access is checked again after every signal read, right before the answer: an object made private, deleted or
 * taken back while the transcript was read answers 404 (never markers under a "transcript missing" reason), a
 * failed recheck answers 503, and markers are matched against that current snapshot. Scene and vision signals have
 * no index behind this search yet, so they are reported as not indexed rather than read as "no match".
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const access = require('./access');
const { resolveObjectId } = require('./alias');

const KINDS = ['transcript', 'sound', 'markers'];
// Signals a cross-signal caller may expect but that this search has no index for (frame search covers markers only).
const NOT_INDEXED = ['scene', 'vision'];
const MAX_SPAN_MS = 30 * 24 * 60 * 60 * 1000;

function intParam(q, name, { min = 0 } = {}) {
    if (q[name] == null || q[name] === '') return null;
    const raw = String(q[name]);
    if (!/^[0-9]{1,16}$/.test(raw)) return { error: `${name} must be an integer` };
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min) return { error: `${name} must be >= ${min}` };
    return n;
}
function parseQuery(query = {}) {
    const q = String(query.q == null ? '' : query.q).trim();
    if (!q || q.length > 120) return { ok: false, detail: 'q must be 1..120 characters' };
    const rawKinds = query.kinds == null || query.kinds === '' ? KINDS : String(query.kinds).split(',').map((s) => s.trim()).filter(Boolean);
    if (!rawKinds.length || rawKinds.some((k) => !KINDS.includes(k)) || new Set(rawKinds).size !== rawKinds.length) return { ok: false, detail: 'kinds must be transcript, sound or markers' };
    const limit = intParam(query, 'limit', { min: 1 });
    const from = intParam(query, 'from');
    const to = intParam(query, 'to');
    for (const v of [limit, from, to]) if (v && typeof v === 'object') return { ok: false, detail: v.error };
    const lim = limit == null ? 20 : limit;
    if (lim > 50) return { ok: false, detail: 'limit must be between 1 and 50' };
    if (from != null && to != null && to <= from) return { ok: false, detail: 'to must be greater than from' };
    const terms = [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))];
    if (!terms.length) return { ok: false, detail: 'q must be 1..120 characters' };
    return { ok: true, q, terms, kinds: rawKinds, limit: lim, fromMs: from, toMs: to };
}
function clean(text, max = 160) {
    const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}
function matchesAll(hay, terms) { const h = String(hay || '').toLowerCase(); return terms.every((t) => h.includes(t)); }

function createSearchService({ timeline, transcript = null, now = () => Date.now() } = {}) {
    /** The current authorized snapshot, read again after the signal reads; anything but a fresh answer fails closed. */
    async function recheck(objectId, actor, first) {
        let current;
        try {
            current = typeof timeline.snapshotReadOnly === 'function'
                ? await timeline.snapshotReadOnly(objectId, actor) : await timeline.snapshot(objectId, actor);
        } catch (err) {
            if (err && (err.status === 403 || err.status === 404)) throw err;
            throw Object.assign(new Error('Timeline access could not be confirmed'), { status: 503 });
        }
        if (!current || current.object_id !== first.object_id) throw Object.assign(new Error('missing'), { status: 404 });
        return current;
    }
    async function read(objectId, actor, query = {}, options = {}) {
        const p = parseQuery(query);
        if (!p.ok) throw Object.assign(new Error(p.detail), { status: 400, code: 'timeline.invalid_query' });
        if (p.toMs != null && p.toMs - (p.fromMs ?? 0) > MAX_SPAN_MS) throw Object.assign(new Error('Search range must be 0..30 days'), { status: 400, code: 'timeline.invalid_query' });
        if (!timeline || typeof timeline.snapshot !== 'function') throw Object.assign(new Error('Timeline unavailable'), { status: 503 });
        const snapshot = await timeline.snapshot(objectId, actor);
        const fromMs = p.fromMs ?? 0;
        let doc = null, transcriptState = transcript ? 'unavailable' : 'disabled';
        if (transcript && p.kinds.some((k) => k === 'transcript' || k === 'sound')) {
            try {
                doc = await transcript.get(snapshot.object_id, options.transcriptPrincipal || actor, { authorization: options.authorization || null, viewer: options.viewer || null });
                transcriptState = 'ok';
            } catch (err) { transcriptState = err && err.status === 404 ? 'missing' : 'unavailable'; }
        } else if (transcript && !p.kinds.some((k) => k === 'transcript' || k === 'sound')) transcriptState = 'ok';
        // The default range comes from the same current snapshot as the markers, revision and snapshot_at it answers
        // with, so a marker written during the transcript read is never left out under that newer revision.
        const current = await recheck(objectId, actor, snapshot);
        const searchedAt = new Date(now()).toISOString();
        const ranges = Array.isArray(current.ranges) ? current.ranges : [];
        const markers = Array.isArray(current.markers) ? current.markers : [];
        const rangeEnd = Math.max(0, ...ranges.map((r) => Number(r.to_ms) || 0), Number(current.live_edge_ms) || 0);
        let markerMax = null;
        for (const m of markers) {
            const at = Number(m && m.at_ms);
            if (Number.isFinite(at) && at >= fromMs && at - fromMs < MAX_SPAN_MS && (markerMax == null || at > markerMax)) markerMax = at;
        }
        const docDuration = Math.max(0, Number(doc && doc.duration_ms) || 0);
        const timelineEnd = rangeEnd || docDuration;
        let defaultEnd = timelineEnd;
        if (markerMax != null) {
            const withMarker = Math.min(Number.MAX_SAFE_INTEGER, markerMax + 1);
            defaultEnd = Math.max(defaultEnd, withMarker);
        }
        let toMs = p.toMs != null ? p.toMs : defaultEnd;
        if (p.toMs == null && !timelineEnd && markerMax == null) toMs = fromMs;
        if (fromMs < 0 || toMs < fromMs || toMs - fromMs > MAX_SPAN_MS) throw Object.assign(new Error('Search range must be 0..30 days'), { status: 400, code: 'timeline.invalid_query' });
        const overlaps = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b > fromMs && a < toMs;
        const matches = [];
        const okDoc = transcriptState === 'ok' && doc;
        if (okDoc && p.kinds.includes('transcript')) {
            for (const s of (doc.segments || [])) {
                const a = Number(s.start_ms), b = Number(s.end_ms);
                if (!overlaps(a, b) || !matchesAll(s.text, p.terms)) continue;
                matches.push({ kind: 'transcript', at_ms: Math.max(a, fromMs), end_ms: Math.min(b, toMs), text: clean(s.text) });
            }
        }
        if (okDoc && p.kinds.includes('sound')) {
            for (const e of (doc.sound_events || doc.events || [])) {
                const a = Number(e.start_ms ?? e.start), b = Number(e.end_ms ?? e.end);
                if (!overlaps(a, b) || !matchesAll(e.label, p.terms)) continue;
                matches.push({ kind: 'sound', at_ms: Math.max(a, fromMs), end_ms: Math.min(b, toMs), label: clean(e.label) });
            }
        }
        if (p.kinds.includes('markers')) {
            for (const m of markers) {
                if (!m || typeof m !== 'object') continue;
                const at = Number(m.at_ms);
                if (!Number.isFinite(at) || at < fromMs || at >= toMs || !matchesAll(`${m.kind || ''} ${m.label || ''} ${m.title || ''}`, p.terms)) continue;
                matches.push({ kind: 'marker', at_ms: at, marker_kind: m.kind || null, ...(m.label ? { label: clean(m.label) } : {}), ...(m.title ? { title: clean(m.title) } : {}) });
            }
        }
        matches.sort((a, b) => a.at_ms - b.at_ms || a.kind.localeCompare(b.kind) || String(a.text || a.label || a.title || '').localeCompare(String(b.text || b.label || b.title || '')));
        const limited = matches.slice(0, p.limit);
        const reason = transcriptState === 'disabled' ? 'transcript_disabled' : transcriptState === 'missing' ? 'transcript_missing' : 'transcript_unavailable';
        const queried = (kind) => p.kinds.includes(kind);
        const track = (kind) => {
            const available = transcriptState === 'ok' && queried(kind);
            if (available) return { available: true };
            if (transcriptState !== 'ok') return { available: false, reason };
            return { available: false, reason: 'not_requested' };
        };
        return {
            object_id: current.object_id, revision: current.revision, snapshot_at: current.snapshot_at || null,
            searched_at: searchedAt, query: p.q, from_ms: fromMs, to_ms: toMs,
            tracks: {
                transcript: track('transcript'),
                sound: track('sound'),
                markers: queried('markers') ? { available: true } : { available: false, reason: 'not_requested' },
                ...Object.fromEntries(NOT_INDEXED.map((k) => [k, { available: false, reason: 'not_indexed' }])),
            },
            matches: limited, truncated: matches.length > limited.length,
        };
    }
    async function readRequest(objectId, actor, query = {}, options = {}) { return read(await resolveObjectId(objectId), actor, query, options); }
    return { read, readRequest };
}

function createRoutes({ service, authenticate = access.authenticate, accessPrincipal = null, enabled = true } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    const router = express.Router();
    router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    router.get('/:objectId/search', (req, res, next) => {
        Promise.resolve().then(async () => {
            const actor = await authenticate(req);
            let transcriptPrincipal = actor, viewer = null;
            if (accessPrincipal && req.get('Authorization')) { try { transcriptPrincipal = await accessPrincipal(req); } catch { transcriptPrincipal = actor; } }
            if (actor && actor.type === 'service') {
                const id = String(req.get('X-OV-Viewer-Subject') || '').trim().replace(/^user:/, '');
                if (/^(usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) viewer = id;
            }
            const out = await service.readRequest(req.params.objectId, actor, req.query || {}, { authorization: req.get('Authorization') || null, transcriptPrincipal, viewer });
            if (actor && actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            res.json(out);
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err && err.status === 400) return http.sendProblem(res, 400, err.code || 'timeline.invalid_query', { detail: err.message || 'Invalid search query' });
            if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            if (err && (err.status === 403 || err.status === 404)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
            return http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Verified timeline media is temporarily unavailable' });
        });
    });
    root.use('/v1/timelines', router);
    root.use('/api/v1/timelines', router);
    return root;
}

module.exports = { createSearchService, createRoutes, parseQuery, MAX_SPAN_MS };
