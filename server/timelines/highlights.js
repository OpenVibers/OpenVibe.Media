'use strict';

/**
 * Automatic highlight scoring for any Media object (plan-media-brain item 159): GET /v1/moments/:objectId.
 * Scores bounded, non-overlapping windows from the authorized timeline snapshot and transcript document — speech
 * coverage, sound-event counts and timeline markers — and returns stable opaque moment ids with numeric scores and
 * coarse reasons only. No raw transcript words, sound labels, identity or hidden-source details leave this route.
 */
const crypto = require('node:crypto');
const express = require('express');
const { http } = require('openvibe-contracts');
const access = require('./access');
const { resolveObjectId } = require('./alias');

const MAX_BUCKETS = 600;
const MAX_SPAN_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULTS = { limit: 3, windowMs: 30000, minScore: 1 };

function intQuery(query, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    if (query[name] == null || query[name] === '') return null;
    const raw = String(query[name]);
    if (!/^[0-9]{1,16}$/.test(raw)) return { error: `${name} must be an integer` };
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) return { error: `${name} must be between ${min} and ${max}` };
    return n;
}

function parseQuery(query = {}) {
    const limit = intQuery(query, 'limit', { min: 1, max: 20 });
    const windowMs = intQuery(query, 'window_ms', { min: 5000, max: 300000 });
    const minScore = intQuery(query, 'min_score', { min: 0, max: 100 });
    const from = intQuery(query, 'from', { max: 9007199254740991 });
    const to = intQuery(query, 'to', { max: 9007199254740991 });
    for (const v of [limit, windowMs, minScore, from, to]) if (v && typeof v === 'object') return { ok: false, detail: v.error };
    if (from != null && to != null && to <= from) return { ok: false, detail: 'to must be greater than from' };
    return { ok: true, ...DEFAULTS, ...(limit != null ? { limit } : {}), ...(windowMs != null ? { windowMs } : {}), ...(minScore != null ? { minScore } : {}), fromMs: from, toMs: to };
}

function momentId(objectId, fromMs, toMs) {
    return 'hl_' + crypto.createHash('sha256').update(`${objectId}:${fromMs}:${toMs}`).digest('hex').slice(0, 20);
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

const SUBJECT = /^(usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/;

function invalid(detail) {
    return Object.assign(new Error(detail), { status: 400, code: 'timeline.invalid_query' });
}

function mergeIntervals(list) {
    const out = [];
    for (const r of list) {
        const a = Number(r && r[0]), b = Number(r && r[1]);
        if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue;
        out.push([a, b]);
    }
    out.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const merged = [];
    for (const [a, b] of out) {
        const last = merged[merged.length - 1];
        if (last && a <= last[1]) last[1] = Math.max(last[1], b);
        else merged.push([a, b]);
    }
    return merged;
}

function clipIntervals(list, from, to) {
    return list.map(([a, b]) => [Math.max(from, a), Math.min(to, b)]).filter(([a, b]) => b > a);
}

function subtractIntervals(list, cuts) {
    let out = list;
    for (const [ca, cb] of cuts) {
        const next = [];
        for (const [a, b] of out) {
            if (cb <= a || ca >= b) { next.push([a, b]); continue; }
            if (ca > a) next.push([a, ca]);
            if (cb < b) next.push([cb, b]);
        }
        out = next;
    }
    return out.filter(([a, b]) => b > a);
}

function lowerBound(arr, value) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] < value) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

function overlapMs(intervals, from, to) {
    let total = 0;
    for (const [a, b] of intervals) {
        if (b <= from) continue;
        if (a >= to) break;
        total += Math.min(b, to) - Math.max(a, from);
    }
    return total;
}

function createHighlightsService({ timeline, transcript = null, resolveId = resolveObjectId } = {}) {
    async function read(objectId, actor, query = {}, options = {}) {
        const parsed = parseQuery(query);
        if (!parsed.ok) throw invalid(parsed.detail);
        // Known explicit spans are refused before any timeline or transcript read.
        if (parsed.toMs != null) {
            const knownSpan = parsed.toMs - (parsed.fromMs ?? 0);
            if (knownSpan > MAX_SPAN_MS) throw invalid('Highlight window is longer than 30 days');
        }
        if (!timeline || typeof timeline.snapshot !== 'function') throw Object.assign(new Error('Timeline unavailable'), { status: 503 });
        let snapshot = await timeline.snapshot(objectId, actor);
        const initialSnapshot = snapshot;
        const initialObjectId = snapshot && snapshot.object_id;
        const requestedId = options.requestedId != null ? options.requestedId : objectId;
        let doc = null, transcriptState = transcript ? 'unavailable' : 'disabled';
        if (transcript) {
            try {
                doc = await transcript.get(snapshot.object_id, options.transcriptPrincipal || actor, { authorization: options.authorization || null, viewer: options.viewer || null });
                transcriptState = 'ok';
            } catch (err) { transcriptState = err && err.status === 404 ? 'missing' : 'unavailable'; }
        }
        // Recheck alias, access and the source cut after the last read, including transcripts-off paths. Compatible
        // appends and marker-only edits stay valid; a recut or alias remap is refused.
        const resolvedNow = await resolveId(requestedId);
        if (!initialObjectId || resolvedNow !== initialObjectId) {
            throw Object.assign(new Error('Timeline media changed during the read'), { status: 404 });
        }
        snapshot = await timeline.snapshot(resolvedNow, actor);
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
        const ranges = Array.isArray(snapshot.ranges) ? snapshot.ranges : [];
        const gaps = Array.isArray(snapshot.gaps) ? snapshot.gaps : [];
        const markers = Array.isArray(snapshot.markers) ? snapshot.markers : [];
        const rangeEnd = Math.max(0, ...ranges.map((r) => Number(r.to_ms) || 0));
        const liveEdge = Number(snapshot.live_edge_ms);
        const duration = rangeEnd > 0 ? rangeEnd : (Number.isFinite(liveEdge) && liveEdge > 0 ? liveEdge : 0);
        const fromMs = parsed.fromMs ?? 0;
        const toMs = parsed.toMs ?? duration;
        if (duration === 0 || toMs <= fromMs) throw invalid('No timeline range for this object');
        const span = toMs - fromMs;
        if (span > MAX_SPAN_MS) throw invalid('Highlight window is longer than 30 days');
        const bucketMs = Math.max(1000, Math.ceil((span / MAX_BUCKETS) / 1000) * 1000);
        const effectiveWindowMs = Math.min(parsed.windowMs, span);
        const windowMs = effectiveWindowMs;
        // Only playable ranges inside the requested window can produce playable moments; gaps are subtracted.
        let playable = mergeIntervals(ranges.map((r) => [Number(r.from_ms), Number(r.to_ms)]));
        playable = clipIntervals(playable, fromMs, toMs);
        if (gaps.length) {
            playable = subtractIntervals(playable, mergeIntervals(gaps.map((g) => [Number(g.from_ms), Number(g.to_ms)])));
        }
        const speechOk = transcriptState === 'ok';
        const okDoc = speechOk && doc;
        let speechIntervals = [];
        let soundOnsets = [];
        if (okDoc) {
            const spans = [];
            for (const s of (doc.segments || [])) {
                const a = Number(s.start_ms), b = Number(s.end_ms);
                if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b <= fromMs || a >= toMs) continue;
                spans.push([Math.max(fromMs, a), Math.min(toMs, b)]);
            }
            speechIntervals = mergeIntervals(spans);
            const starts = [];
            for (const e of (doc.sound_events || doc.events || [])) {
                if (e && (e.clipped === true || e.started_before_window === true)) continue;
                const a = Number(e && (e.start_ms ?? e.start)), b = Number(e && (e.end_ms ?? e.end));
                if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue;
                if (a >= fromMs && a < toMs) starts.push(a);
            }
            soundOnsets = starts.sort((a, b) => a - b);
        }
        const markerAt = [];
        for (const m of markers) {
            const at = Number(m && m.at_ms);
            if (Number.isFinite(at) && at >= fromMs && at < toMs) markerAt.push(at);
        }
        markerAt.sort((a, b) => a - b);
        const candidates = [];
        for (const [rStart, rEnd] of playable) {
            const rangeLen = rEnd - rStart;
            const winLen = Math.min(effectiveWindowMs, rangeLen);
            if (winLen <= 0) continue;
            const lastStart = rEnd - winLen;
            const starts = new Set();
            const add = (value) => {
                const v = Number(value);
                if (Number.isFinite(v)) starts.add(Math.max(rStart, Math.min(lastStart, v)));
            };
            for (let st = rStart; st <= lastStart; st += bucketMs) add(st);
            add(lastStart);
            for (let i = lowerBound(markerAt, rStart); i < markerAt.length && markerAt[i] < rEnd; i++) add(markerAt[i]);
            if (okDoc) {
                for (let i = lowerBound(soundOnsets, rStart); i < soundOnsets.length && soundOnsets[i] < rEnd; i++) add(soundOnsets[i]);
                for (const [a, b] of speechIntervals) {
                    if (b <= rStart || a >= rEnd) continue;
                    add(a);
                    add(b - winLen);
                }
            }
            for (const s of starts) {
                const e = s + winLen;
                const speechMs = okDoc ? overlapMs(speechIntervals, s, e) : 0;
                const spAvg = speechOk ? speechMs / Math.max(1, e - s) : 0;
                let so = 0, mk = 0;
                if (okDoc) {
                    const hit = lowerBound(soundOnsets, s), after = lowerBound(soundOnsets, e);
                    so = Math.max(0, after - hit);
                }
                mk = Math.max(0, lowerBound(markerAt, e) - lowerBound(markerAt, s));
                const score = Math.max(0, Math.min(100, Math.round(spAvg * 55 + Math.min(1, so / 4) * 25 + Math.min(1, mk / 2) * 20)));
                if (score < parsed.minScore || score === 0) continue;
                const reasons = [];
                if (speechOk && spAvg > 0) reasons.push(`speech ${Math.round(spAvg * 100)}%`);
                if (speechOk && so > 0) reasons.push(`${so} sound event${so === 1 ? '' : 's'}`);
                if (mk > 0) reasons.push(`${mk} timeline marker${mk === 1 ? '' : 's'}`);
                candidates.push({ from_ms: s, to_ms: e, score, reasons });
            }
        }
        candidates.sort((a, b) => b.score - a.score || a.from_ms - b.from_ms || a.to_ms - b.to_ms);
        if (candidates.length > MAX_BUCKETS) candidates.length = MAX_BUCKETS;
        const picked = [];
        for (const c of candidates) {
            if (picked.length >= parsed.limit) break;
            if (picked.some((p) => c.from_ms < p.to_ms && c.to_ms > p.from_ms)) continue;
            picked.push({ id: momentId(snapshot.object_id, c.from_ms, c.to_ms), object_id: snapshot.object_id, from_ms: c.from_ms, to_ms: c.to_ms, score: c.score, reasons: c.reasons });
        }
        picked.sort((a, b) => a.from_ms - b.from_ms);
        const unavailable = transcriptState === 'disabled' ? 'transcript_disabled' : transcriptState === 'missing' ? 'transcript_missing' : 'transcript_unavailable';
        return {
            object_id: snapshot.object_id, revision: snapshot.revision,
            from_ms: fromMs, to_ms: toMs, bucket_ms: bucketMs, window_ms: windowMs,
            tracks: {
                speech: { available: speechOk, reason: speechOk ? undefined : unavailable },
                sound: { available: speechOk, reason: speechOk ? undefined : unavailable },
                markers: { available: true },
            },
            moments: picked,
        };
    }
    async function readRequest(objectId, actor, query = {}, options = {}) {
        const parsed = parseQuery(query);
        if (!parsed.ok) throw invalid(parsed.detail);
        if (parsed.toMs != null && parsed.toMs - (parsed.fromMs ?? 0) > MAX_SPAN_MS) throw invalid('Highlight window is longer than 30 days');
        const resolved = await resolveId(objectId);
        return read(resolved, actor, query, { ...options, requestedId: objectId });
    }
    return { read, readRequest };
}

function createRoutes({ service, authenticate = access.authenticate, accessPrincipal = null, enabled = true } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    const router = express.Router();
    router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    router.get('/:objectId', (req, res, next) => {
        let actor = null;
        Promise.resolve().then(async () => {
            actor = await authenticate(req);
            let transcriptPrincipal = actor;
            let viewer = null;
            const rawViewerHeader = req.get('X-OV-Viewer-Subject');
            let explicitViewer = null;
            if (rawViewerHeader != null && String(rawViewerHeader).trim() !== '') {
                const id = String(rawViewerHeader).trim().replace(/^user:/, '');
                if (!SUBJECT.test(id)) {
                    throw Object.assign(new Error('X-OV-Viewer-Subject must be a person subject'), { status: 400, code: 'input.invalid' });
                }
                explicitViewer = id;
            }
            if (accessPrincipal && req.get('Authorization')) {
                const principal = await accessPrincipal(req);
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
            if (explicitViewer && ((actor && actor.type === 'service') || (transcriptPrincipal && transcriptPrincipal.type === 'service')) && !viewer) {
                viewer = explicitViewer;
            }
            const body = await service.readRequest(req.params.objectId, actor, req.query || {}, { authorization: req.get('Authorization') || null, transcriptPrincipal, viewer });
            if (actor && actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            return res.json(body);
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (actor && actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            if (err && err.status === 400) return http.sendProblem(res, 400, err.code || 'input.invalid', { detail: err.message || 'Invalid highlight query' });
            if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            if (err && (err.status === 403 || err.status === 404)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
            return http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Verified timeline media is temporarily unavailable' });
        });
    });
    root.use('/v1/moments', router);
    root.use('/api/v1/moments', router);
    return root;
}

module.exports = { createHighlightsService, createRoutes, parseQuery, momentId, DEFAULTS, MAX_BUCKETS, MAX_SPAN_MS };
