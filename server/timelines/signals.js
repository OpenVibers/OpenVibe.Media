'use strict';

/**
 * Downsampled timeline signal tracks (plan-media-brain item 158): GET /v1/timelines/:objectId/signals.
 * Reads the same authorized timeline snapshot and transcript document as the existing read routes; it never
 * re-decides access. Tracks are chart buckets over [from_ms, to_ms), with no raw words, sound labels, URLs or
 * identity. A transcript that is disabled, missing or unavailable reports that track unavailable instead of
 * inventing zeroes; timeline markers always come from the authorized snapshot.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const access = require('./access');
const { resolveObjectId } = require('./alias');

const KINDS = ['speech', 'sound', 'markers'];
const TRANSCRIPT_KINDS = new Set(['speech', 'sound']);
const DEFAULT_BUCKETS = 120;
const MAX_BUCKETS = 600;
const MAX_SPAN_MS = 30 * 24 * 60 * 60 * 1000;
const SUBJECT = /^(usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/;

function invalid(detail) {
    return Object.assign(new Error(detail), { status: 400, code: 'timeline.invalid_query' });
}

function checkKnownWindow(parsed) {
    if (parsed.toMs == null) return;
    const from = parsed.fromMs ?? 0;
    if (parsed.toMs - from < 0) throw invalid('to must be greater than from');
    const span = parsed.toMs - from;
    if (span > MAX_SPAN_MS) throw invalid('Signal window is longer than 30 days');
    if (parsed.bucketMs != null && Math.ceil(span / parsed.bucketMs) > MAX_BUCKETS) {
        throw invalid(`bucket_ms leaves more than ${MAX_BUCKETS} buckets; widen the buckets or the range`);
    }
}

function rangeShape(snapshot) {
    const ranges = Array.isArray(snapshot && snapshot.ranges) ? snapshot.ranges : [];
    return ranges.map((r) => [Number(r.from_ms), Number(r.to_ms), Array.isArray(r.sources) ? r.sources.join(',') : ''])
        .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
        .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

function gapShape(snapshot) {
    const gaps = Array.isArray(snapshot && snapshot.gaps) ? snapshot.gaps : [];
    return gaps.map((g) => [Number(g.from_ms), Number(g.to_ms)])
        .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
        .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

function compatibleSource(before, after) {
    if (!before || !after) return false;
    if (before.object_id && after.object_id && before.object_id !== after.object_id) return false;
    const ar = rangeShape(before), br = rangeShape(after);
    if (ar.length) {
        if (br.length < ar.length) return false;
        for (let i = 0; i < ar.length; i++) {
            const [af, at, as] = ar[i], [bf, bt, bs] = br[i];
            if (af !== bf || (as && bs && as !== bs)) return false;
            if (i < ar.length - 1 ? bt !== at : bt < at) return false;
        }
    }
    const ag = gapShape(before), bg = gapShape(after);
    for (const [ga, gb] of ag) {
        if (!bg.some(([a, b]) => a === ga && b === gb)) return false;
    }
    return true;
}

function resolveBounds(snapshot, parsed, doc, { provisional = false } = {}) {
    const ranges = Array.isArray(snapshot.ranges) ? snapshot.ranges : [];
    const markers = Array.isArray(snapshot.markers) ? snapshot.markers : [];
    const rangeEnd = Math.max(0, ...ranges.map((r) => Number(r.to_ms) || 0));
    const liveEdge = Number(snapshot.live_edge_ms);
    const timelineEnd = rangeEnd > 0 ? rangeEnd : (Number.isFinite(liveEdge) && liveEdge > 0 ? liveEdge : 0);
    let markerMax = null;
    for (const m of markers) {
        const at = Number(m && m.at_ms);
        if (Number.isSafeInteger(at) && at >= 0 && (markerMax == null || at > markerMax)) markerMax = at;
    }
    const fallbackEnd = markerMax == null ? 0 : Math.min(Number.MAX_SAFE_INTEGER, markerMax + 1);
    const docDuration = Math.max(0, Number(doc && doc.duration_ms) || 0);
    const duration = timelineEnd > 0 ? timelineEnd : Math.max(docDuration, fallbackEnd);
    const fromMs = parsed.fromMs ?? 0;
    const toMs = parsed.toMs != null ? parsed.toMs : duration;
    if (toMs < fromMs || (!provisional && toMs === fromMs && duration === 0)) throw invalid('No timeline range for this object');
    const span = toMs - fromMs;
    if (span > MAX_SPAN_MS) throw invalid('Signal window is longer than 30 days');
    const bucketMs = parsed.bucketMs ?? Math.max(1000, Math.ceil((span / DEFAULT_BUCKETS) / 1000) * 1000);
    const buckets = span > 0 ? Math.ceil(span / bucketMs) : 0;
    if (buckets > MAX_BUCKETS) throw invalid(`bucket_ms leaves more than ${MAX_BUCKETS} buckets; widen the buckets or the range`);
    return { fromMs, toMs, span, bucketMs, buckets, ranges, markers, rangeEnd, liveEdge, timelineEnd };
}

function parseInteger(value, name) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || !/^[0-9]{1,16}$/.test(value)) return { error: `${name} must be a nonnegative integer in milliseconds` };
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n > 9007199254740991) return { error: `${name} is outside the safe integer range` };
    return n;
}

function parseQuery(query = {}) {
    const rawKinds = query.kinds == null || query.kinds === ''
        ? KINDS.slice()
        : String(query.kinds).split(',').map((s) => s.trim()).filter(Boolean);
    if (!rawKinds.length || new Set(rawKinds).size !== rawKinds.length || rawKinds.some((k) => !KINDS.includes(k))) {
        return { ok: false, detail: `kinds must be a comma-separated subset of ${KINDS.join(', ')}` };
    }
    const fromA = parseInteger(query.from, 'from'), fromB = parseInteger(query.from_ms, 'from_ms');
    const toA = parseInteger(query.to, 'to'), toB = parseInteger(query.to_ms, 'to_ms');
    for (const v of [fromA, fromB, toA, toB]) if (v && typeof v === 'object') return { ok: false, detail: v.error };
    if (fromA != null && fromB != null && fromA !== fromB) return { ok: false, detail: 'from and from_ms disagree' };
    if (toA != null && toB != null && toA !== toB) return { ok: false, detail: 'to and to_ms disagree' };
    const fromMs = fromA ?? fromB ?? null;
    const toMs = toA ?? toB ?? null;
    if (fromMs != null && toMs != null && (toMs < fromMs || toMs === fromMs)) return { ok: false, detail: 'to must be greater than from' };
    const bucket = parseInteger(query.bucket_ms, 'bucket_ms');
    if (bucket && typeof bucket === 'object') return { ok: false, detail: bucket.error };
    if (bucket != null && bucket < 1000) return { ok: false, detail: 'bucket_ms must be at least 1000' };
    return { ok: true, kinds: rawKinds, fromMs, toMs, bucketMs: bucket };
}

function createSignalsService({ timeline, transcript = null, resolveId = resolveObjectId } = {}) {
    async function read(objectId, actor, query = {}, options = {}) {
        const parsed = parseQuery(query);
        if (!parsed.ok) throw invalid(parsed.detail);
        checkKnownWindow(parsed);
        if (!timeline || typeof timeline.snapshot !== 'function') throw Object.assign(new Error('Timeline unavailable'), { status: 503 });
        const initialSnapshot = await timeline.snapshot(objectId, actor);
        const initialObjectId = initialSnapshot && initialSnapshot.object_id;
        const requestedId = options.requestedId != null ? options.requestedId : objectId;
        const wantsTranscript = parsed.kinds.some((k) => TRANSCRIPT_KINDS.has(k));
        // Reject snapshot-known overlimits before any transcript I/O.
        resolveBounds(initialSnapshot || {}, parsed, null, { provisional: true });

        let doc = null, transcriptState = transcript ? 'unavailable' : 'disabled';
        if (wantsTranscript && transcript) {
            try {
                doc = await transcript.get(initialSnapshot.object_id, options.transcriptPrincipal || actor, {
                    authorization: options.authorization || null,
                    viewer: options.viewer || null,
                });
                transcriptState = 'ok';
            } catch (err) {
                transcriptState = err && err.status === 404 ? 'missing' : 'unavailable';
            }
        } else if (!wantsTranscript && transcript) {
            transcriptState = 'not-requested';
        }

        // Recheck alias, access and the source cut after the last read on every path (mixed, markers-only and
        // transcripts-off). Compatible appends and marker-only edits stay valid; a recut is refused.
        const resolvedNow = await resolveId(requestedId);
        if (!initialObjectId || resolvedNow !== initialObjectId) {
            throw Object.assign(new Error('Timeline media changed during the read'), { status: 404 });
        }
        const snapshot = await timeline.snapshot(resolvedNow, actor);
        if (!snapshot || snapshot.object_id !== initialObjectId) {
            throw Object.assign(new Error('Timeline media changed during the read'), { status: 404 });
        }
        if ((await resolveId(requestedId)) !== initialObjectId) {
            throw Object.assign(new Error('Timeline media changed during the read'), { status: 404 });
        }
        if (!compatibleSource(initialSnapshot, snapshot)) {
            throw Object.assign(new Error('Timeline media changed during the read'), { status: 404 });
        }
        if (doc && typeof doc.object_id === 'string' && doc.object_id !== initialObjectId) {
            throw Object.assign(new Error('Transcript belongs to another object'), { status: 404 });
        }

        const okDoc = transcriptState === 'ok' && doc;
        const bounded = resolveBounds(snapshot, parsed, okDoc ? doc : null);
        const { fromMs, toMs, bucketMs, buckets, markers, rangeEnd, liveEdge, timelineEnd } = bounded;

        const bounds = [];
        for (let i = 0; i < buckets; i++) {
            const a = fromMs + i * bucketMs;
            bounds.push({ from_ms: a, to_ms: Math.min(toMs, a + bucketMs), value: 0 });
        }
        const idx = (ms) => Math.floor((Math.max(fromMs, Math.min(toMs, ms)) - fromMs) / bucketMs);
        const clipToMs = timelineEnd > 0 && timelineEnd < toMs ? timelineEnd : toMs;

        let speech = null, sound = null;
        if (parsed.kinds.includes('speech')) {
            if (okDoc) {
                const vals = new Array(buckets).fill(0);
                const spans = [];
                for (const s of (doc.segments || [])) {
                    const a = Number(s.start_ms), b = Number(s.end_ms);
                    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b <= fromMs || a >= clipToMs) continue;
                    spans.push([Math.max(fromMs, a), Math.min(clipToMs, b)]);
                }
                // Speech coverage is the union of the intervals, so overlapping words/segments are not counted twice.
                spans.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
                const merged = [];
                for (const span of spans) {
                    const last = merged[merged.length - 1];
                    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
                    else merged.push([span[0], span[1]]);
                }
                for (const [start, end] of merged) {
                    const first = idx(start), last = idx(end - 1);
                    for (let i = first; i <= last && i < buckets; i++) {
                        const lo = Math.max(start, bounds[i].from_ms), hi = Math.min(end, bounds[i].to_ms);
                        if (hi > lo) vals[i] += (hi - lo) / Math.max(1, bounds[i].to_ms - bounds[i].from_ms);
                    }
                }
                speech = bounds.map((b, i) => ({ ...b, value: Math.min(1, Math.round(vals[i] * 1000) / 1000) }));
            } else speech = [];
        }
        if (parsed.kinds.includes('sound')) {
            if (okDoc) {
                const vals = new Array(buckets).fill(0);
                for (const e of (doc.sound_events || doc.events || [])) {
                    const a = Number(e.start_ms ?? e.start), b = Number(e.end_ms ?? e.end);
                    if (e.clipped === true || e.started_before_window === true) continue;
                    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || a < fromMs || a >= clipToMs) continue;
                    // A sound counts only when it starts inside the requested window, never when it started earlier.
                    const i = idx(a);
                    if (i >= 0 && i < buckets) vals[i] += 1;
                }
                sound = bounds.map((b, i) => ({ ...b, value: vals[i] }));
            } else sound = [];
        }
        let markerTrack = null;
        if (parsed.kinds.includes('markers')) {
            const vals = new Array(buckets).fill(0);
            for (const m of markers) {
                const at = Number(m && m.at_ms);
                if (!Number.isFinite(at) || at < fromMs || at >= toMs) continue;
                const i = idx(at);
                if (i >= 0 && i < buckets) vals[i] += 1;
            }
            markerTrack = bounds.map((b, i) => ({ ...b, value: vals[i] }));
        }

        const unavailable = transcriptState === 'disabled' ? 'transcript_disabled'
            : transcriptState === 'missing' ? 'transcript_missing' : transcriptState === 'unavailable' ? 'transcript_unavailable' : null;
        const tracks = [];
        if (speech) tracks.push({ kind: 'speech', available: transcriptState === 'ok', ...(unavailable ? { reason: unavailable } : {}), values: speech });
        if (sound) tracks.push({ kind: 'sound', available: transcriptState === 'ok', ...(unavailable ? { reason: unavailable } : {}), values: sound });
        if (markerTrack) tracks.push({ kind: 'markers', available: true, values: markerTrack });
        return {
            object_id: snapshot.object_id,
            revision: snapshot.revision,
            from_ms: fromMs,
            to_ms: toMs,
            bucket_ms: bucketMs,
            tracks,
        };
    }
    async function readRequest(objectId, actor, query = {}, options = {}) {
        const parsed = parseQuery(query);
        if (!parsed.ok) throw invalid(parsed.detail);
        checkKnownWindow(parsed);
        const resolved = await resolveId(objectId);
        return read(resolved, actor, query, { ...options, requestedId: objectId });
    }
    return { read, readRequest };
}

function createSignalsRoutes({ service, authenticate = access.authenticate, accessPrincipal = null, enabled = true } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    const router = express.Router();
    router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    router.get('/:objectId/signals', (req, res, next) => {
        Promise.resolve().then(async () => {
            const actor = await authenticate(req);
            let transcriptPrincipal = actor;
            let viewer = null;
            // An explicit viewer header is either a valid person subject or the request fails closed; never treat an
            // invalid value as anonymous. Valid viewers reach the transcript read only as service delegation.
            const rawViewerHeader = req.get('X-OV-Viewer-Subject');
            let explicitViewer = null;
            if (rawViewerHeader != null) {
                const id = String(rawViewerHeader).trim().replace(/^user:/, '');
                if (!SUBJECT.test(id)) {
                    throw Object.assign(new Error('X-OV-Viewer-Subject must be a person subject'), { status: 400, code: 'input.invalid' });
                }
                explicitViewer = id;
            }
            if (accessPrincipal && req.get('Authorization')) {
                const principal = await accessPrincipal(req);
                // Keep the service owner (X-OV-User-Id) that the timeline route already verified, while keeping
                // the transcript route's namespace/capability and viewer-delegation scopes.
                transcriptPrincipal = actor && actor.type === 'service' && principal && principal.type === 'service'
                    && principal.forwarded == null && actor.forwarded != null
                    ? { ...principal, forwarded: actor.forwarded } : principal;
                if (principal && principal.viewer && principal.viewer.type === 'user') {
                    const id = String(principal.viewer.subject || '').replace(/^user:/, '');
                    if (!SUBJECT.test(id)) {
                        throw Object.assign(new Error('X-OV-Viewer-Subject must be a person subject'), { status: 400, code: 'input.invalid' });
                    }
                    viewer = id;
                }
            }
            if (explicitViewer && (actor && actor.type === 'service' || transcriptPrincipal && transcriptPrincipal.type === 'service') && !viewer) {
                viewer = explicitViewer;
            }
            const body = await service.readRequest(req.params.objectId, actor, req.query || {}, {
                authorization: req.get('Authorization') || null,
                transcriptPrincipal,
                viewer,
            });
            if (actor && actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            return res.json(body);
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err && err.status === 400) return http.sendProblem(res, 400, err.code || 'input.invalid', { detail: err.message || 'Invalid signal query' });
            if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            if (err && (err.status === 403 || err.status === 404)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
            return http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Verified timeline media is temporarily unavailable' });
        });
    });
    root.use('/v1/timelines', router);
    root.use('/api/v1/timelines', router);
    return root;
}

module.exports = { createSignalsService, createSignalsRoutes, parseQuery, KINDS, DEFAULT_BUCKETS, MAX_BUCKETS, MAX_SPAN_MS };
