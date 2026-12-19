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

function createHighlightsService({ timeline, transcript = null } = {}) {
    async function read(objectId, actor, query = {}, options = {}) {
        const parsed = parseQuery(query);
        if (!parsed.ok) throw Object.assign(new Error(parsed.detail), { status: 400, code: 'timeline.invalid_query' });
        if (!timeline || typeof timeline.snapshot !== 'function') throw Object.assign(new Error('Timeline unavailable'), { status: 503 });
        const snapshot = await timeline.snapshot(objectId, actor);
        const ranges = Array.isArray(snapshot.ranges) ? snapshot.ranges : [];
        const markers = Array.isArray(snapshot.markers) ? snapshot.markers : [];
        let doc = null, transcriptState = transcript ? 'unavailable' : 'disabled';
        if (transcript) {
            try {
                doc = await transcript.get(snapshot.object_id, options.transcriptPrincipal || actor, { authorization: options.authorization || null, viewer: options.viewer || null });
                transcriptState = 'ok';
            } catch (err) { transcriptState = err && err.status === 404 ? 'missing' : 'unavailable'; }
        }
        const rangeEnd = Math.max(0, ...ranges.map((r) => Number(r.to_ms) || 0));
        const markerEnd = Math.max(0, ...markers.map((m) => Number(m.at_ms) || 0));
        const duration = Math.max(rangeEnd, markerEnd, Number(snapshot.live_edge_ms) || 0, Number(doc && doc.duration_ms) || 0);
        const fromMs = parsed.fromMs ?? 0;
        const toMs = parsed.toMs ?? duration;
        if (toMs <= fromMs) throw Object.assign(new Error('No timeline range for this object'), { status: 400, code: 'timeline.invalid_query' });
        if (toMs - fromMs > MAX_SPAN_MS) throw Object.assign(new Error('Highlight window is longer than 30 days'), { status: 400, code: 'timeline.invalid_query' });
        const bucketMs = Math.max(1000, Math.ceil(((toMs - fromMs) / MAX_BUCKETS) / 1000) * 1000);
        const count = Math.ceil((toMs - fromMs) / bucketMs);
        const bounds = Array.from({ length: count }, (_, i) => ({ from_ms: fromMs + i * bucketMs, to_ms: Math.min(toMs, fromMs + (i + 1) * bucketMs) }));
        const speech = new Array(count).fill(0), sound = new Array(count).fill(0), mark = new Array(count).fill(0);
        const idx = (ms) => Math.max(0, Math.min(count - 1, Math.floor((ms - fromMs) / bucketMs)));
        const okDoc = transcriptState === 'ok' && doc;
        if (okDoc) {
            for (const s of (doc.segments || [])) {
                const a = Number(s.start_ms), b = Number(s.end_ms);
                if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b <= fromMs || a >= toMs) continue;
                const start = Math.max(fromMs, a), end = Math.min(toMs, b);
                for (let i = idx(start); i <= idx(end - 1); i++) {
                    const lo = Math.max(start, bounds[i].from_ms), hi = Math.min(end, bounds[i].to_ms);
                    if (hi > lo) speech[i] += (hi - lo) / Math.max(1, bounds[i].to_ms - bounds[i].from_ms);
                }
            }
            for (const e of (doc.sound_events || doc.events || [])) {
                const a = Number(e.start_ms ?? e.start), b = Number(e.end_ms ?? e.end);
                if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b <= fromMs || a >= toMs) continue;
                sound[idx(Math.max(fromMs, a))] += 1;
            }
        }
        for (const m of markers) {
            const at = Number(m.at_ms);
            if (Number.isFinite(at) && at >= fromMs && at < toMs) mark[idx(at)] += 1;
        }
        const speechOk = transcriptState === 'ok';
        const wb = Math.max(1, Math.ceil(parsed.windowMs / bucketMs));
        const candidates = [];
        for (let i = 0; i + wb <= count; i++) {
            const slice = bounds.slice(i, i + wb);
            let sp = 0, so = 0, mk = 0;
            for (let j = i; j < i + wb; j++) { if (speechOk) sp += Math.min(1, speech[j]); so += speechOk ? sound[j] : 0; mk += mark[j]; }
            const spAvg = speechOk ? sp / wb : 0;
            const score = Math.max(0, Math.min(100, Math.round(spAvg * 55 + Math.min(1, so / 4) * 25 + Math.min(1, mk / 2) * 20)));
            if (score < parsed.minScore || score === 0) continue;
            const reasons = [];
            if (speechOk && spAvg > 0) reasons.push(`speech ${Math.round(spAvg * 100)}%`);
            if (speechOk && so > 0) reasons.push(`${so} sound event${so === 1 ? '' : 's'}`);
            if (mk > 0) reasons.push(`${mk} timeline marker${mk === 1 ? '' : 's'}`);
            candidates.push({ from_ms: slice[0].from_ms, to_ms: slice.at(-1).to_ms, score, reasons });
        }
        candidates.sort((a, b) => b.score - a.score || a.from_ms - b.from_ms);
        const picked = [];
        for (const c of candidates) {
            if (picked.length >= parsed.limit) break;
            if (picked.some((p) => c.from_ms < p.to_ms && c.to_ms > p.from_ms)) continue;
            picked.push({ id: momentId(snapshot.object_id, c.from_ms, c.to_ms), object_id: snapshot.object_id, from_ms: c.from_ms, to_ms: c.to_ms, score: c.score, reasons: c.reasons });
        }
        picked.sort((a, b) => a.from_ms - b.from_ms);
        return {
            object_id: snapshot.object_id, revision: snapshot.revision,
            from_ms: fromMs, to_ms: toMs, bucket_ms: bucketMs, window_ms: wb * bucketMs,
            tracks: {
                speech: { available: speechOk, reason: speechOk ? undefined : transcriptState === 'disabled' ? 'transcript_disabled' : transcriptState === 'missing' ? 'transcript_missing' : 'transcript_unavailable' },
                sound: { available: speechOk, reason: speechOk ? undefined : transcriptState === 'disabled' ? 'transcript_disabled' : transcriptState === 'missing' ? 'transcript_missing' : 'transcript_unavailable' },
                markers: { available: true },
            },
            moments: picked,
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
    router.get('/:objectId', (req, res, next) => {
        Promise.resolve().then(async () => {
            const actor = await authenticate(req);
            let transcriptPrincipal = actor, viewer = null;
            if (accessPrincipal && req.get('Authorization')) {
                try { transcriptPrincipal = await accessPrincipal(req); } catch { transcriptPrincipal = actor; }
            }
            if (actor && actor.type === 'service') {
                const id = String(req.get('X-OV-Viewer-Subject') || '').trim().replace(/^user:/, '');
                if (/^(usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) viewer = id;
            }
            const body = await service.readRequest(req.params.objectId, actor, req.query || {}, { authorization: req.get('Authorization') || null, transcriptPrincipal, viewer });
            if (actor && actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            return res.json(body);
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err && err.status === 400) return http.sendProblem(res, 400, err.code || 'timeline.invalid_query', { detail: err.message || 'Invalid highlight query' });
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
