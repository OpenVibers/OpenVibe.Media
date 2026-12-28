'use strict';

const express = require('express');
const { http } = require('openvibe-contracts');
const { authenticate } = require('./access');
const { createUtcClipRouter } = require('../clip/utc-routes');
const { resolveObjectId } = require('./alias');
const { timelineEndpointMethods, isTimelinePreflight } = require('./preflight');
const { buildRecap, parseQuery } = require('./recap');

const EPOCH = /^e[a-f0-9]{32}$/;
const ASSET = /^(?:init(?:-[0-9]{1,6})?\.mp4|(?:part|seg)-[0-9]{1,16}\.m4s)$/;

function sendBytes(req, res, bytes, type, { cacheable = false } = {}) {
    const size = bytes.length;
    res.set('Accept-Ranges', 'bytes').type(type);
    const range = req.get('Range');
    let a = 0, b = size - 1;
    if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m || !(m[1] || m[2])) return res.set('Content-Range', 'bytes */' + size).status(416).end();
        if (!m[1]) a = Math.max(0, size - Number(m[2]));
        else { a = Number(m[1]); if (m[2]) b = Math.min(b, Number(m[2])); }
        if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a > b || a >= size) {
            return res.set('Content-Range', 'bytes */' + size).status(416).end();
        }
        res.set('Content-Range', 'bytes ' + a + '-' + b + '/' + size).status(206);
    }
    if (cacheable) res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('Content-Length', String(b - a + 1));
    return req.method === 'HEAD' ? res.end() : res.end(bytes.subarray(a, b + 1));
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
// Epoch milliseconds (digits) or a strict RFC 3339 instant; calendar overflow (2026-02-30) is
// refused here instead of rolling over the way Date.parse would.
function parseAtParam(value) {
    const raw = String(value ?? '');
    if (/^\d+$/.test(raw)) {
        const n = Number(raw);
        return Number.isSafeInteger(n) && n <= 9007199254740991 ? n : null;
    }
    const m = RFC3339.exec(raw);
    if (!m) return null;
    const [, y, mo, d, h, mi, sec] = m.map((v, i) => (i > 0 && i < 7 ? Number(v) : v));
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const off = /([+-])(\d{2}):(\d{2})/.exec(m[8]);
    if (mo < 1 || mo > 12 || d < 1 || d > MONTH_DAYS[mo - 1] + (mo === 2 && leap ? 1 : 0)
        || h > 23 || mi > 59 || sec > 59 || (off && (Number(off[2]) > 23 || Number(off[3]) > 59))) return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
}

function createRoutes({ service, clip = null, enabled = true, sprites = null }) {
    const root = express.Router();
    const router = express.Router();
    // Preflight only for real timeline endpoint/method pairs (shared with server/index.js so the tenant
    // /api/v1/:app preflight keeps handling every other path or method).
    router.options('*', (req, res, next) => {
        const path = `${req.baseUrl || ''}${req.path || ''}`;
        if (!isTimelinePreflight(path, req.get('Access-Control-Request-Method'))) return next();
        const methods = timelineEndpointMethods(path);
        res.set('Cache-Control', 'private, no-store');
        res.set({
            Allow: [...methods, 'OPTIONS'].join(', '),
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': [...methods, 'OPTIONS'].join(', '),
            'Access-Control-Allow-Headers': 'Accept, Authorization, Content-Type, X-OpenVibe-Request-Id, traceparent',
            'Access-Control-Max-Age': '600',
        });
        return res.status(204).end();
    });
    // Browser SDK calls use bearer auth with credentials omitted; matched routes reflect CORS without cookies.
    // Keeping this on the route handlers (not a router-level middleware) means a fallthrough answer gets no wildcard CORS.
    const withCors = (handler) => (req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        if (req.get('Origin') && !req.get('Cookie')) res.set('Access-Control-Allow-Origin', '*');
        return handler(req, res, next);
    };
    const read = (fn) => withCors((req, res, next) => {
        Promise.resolve().then(async () => {
            const actor = await authenticate(req);
            req.params.objectId = await resolveObjectId(req.params.objectId);
            await fn(req, res, actor);
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err?.status === 400) return http.sendProblem(res, 400, err.code || 'timeline.invalid_query', { detail: err.message || 'Invalid query' });
            if (err?.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            if (err?.status === 404 || err?.status === 403) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
            return http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Verified timeline media is temporarily unavailable' });
        });
    });
    const cors = (res, actor) => {
        if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
    };
    // With the timeline service off, a finished recording's or clip's seek-bar pictures come from its sprite
    // (sprite-frames.js) under the watch page's access; with it on, the service answers and the sprite fills in where
    // it has no frames. Every other path keeps the service's answer (404 while it is off).
    const spriteOnly = (handler) => withCors((req, res, next) => (sprites && !enabled ? handler(req, res) : next()));
    router.get('/:objectId', spriteOnly((req, res) => sprites.index(req, res)), read(async (req, res, actor) => {
        let payload;
        try {
            payload = await service.snapshot(req.params.objectId, actor);
        } catch (err) {
            if (sprites && err?.status === 404) return sprites.index(req, res);
            throw err;
        }
        if (sprites && payload && !payload.frames) {
            const frames = await sprites.framesFor(req, req.params.objectId).catch(() => null);
            if (frames && frames.status === 'ready') payload = { ...payload, frames };
        }
        cors(res, actor);
        return res.json(payload);
    }));
    router.get('/:objectId/sheets/:name', withCors((req, res, next) => (sprites ? sprites.sheet(req, res) : next())));
    router.get('/:objectId/recap', read(async (req, res, actor) => {
        const parsed = parseQuery(req.query || {});
        if (!parsed.ok) return http.sendProblem(res, 400, 'timeline.invalid_query', { detail: parsed.detail });
        const snapshot = await service.snapshot(req.params.objectId, actor);
        const recap = buildRecap(snapshot, req.query || {});
        cors(res, actor);
        return res.json(recap);
    }));
    router.get('/:objectId/at', read(async (req, res, actor) => {
        const wallMs = parseAtParam(req.query.at);
        if (wallMs == null) return http.sendProblem(res, 400, 'timeline.invalid_at', { detail: 'Query at must be epoch milliseconds or an RFC 3339 instant' });
        const payload = await service.at(req.params.objectId, wallMs, actor);
        cors(res, actor);
        return res.json(payload);
    }));
    router.get('/:objectId/hls.m3u8', read(async (req, res, actor) => {
        const v = await service.view(req.params.objectId, actor, { withMarkers: false });
        const playlist = service.manifest(v);
        cors(res, actor);
        return res.type('application/vnd.apple.mpegurl').send(playlist);
    }));
    router.get('/:objectId/asset/:epoch/:leaf', read(async (req, res, actor) => {
        const { objectId, epoch, leaf } = req.params;
        if (!EPOCH.test(epoch) || !ASSET.test(leaf)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
        const resolved = typeof service.assetWithMeta === 'function'
            ? await service.assetWithMeta(objectId, epoch, leaf, actor)
            : { bytes: await service.asset(objectId, epoch, leaf, actor), cacheable: false };
        cors(res, actor);
        return sendBytes(req, res, resolved.bytes, leaf.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment',
            { cacheable: actor.type === 'anonymous' && resolved.cacheable === true });
    }));
    router.get('/:objectId/storyboard.vtt', read(async (req, res, actor) => {
        const vtt = await service.storyboard(req.params.objectId, actor);
        cors(res, actor);
        return res.type('text/vtt').send(vtt);
    }));
    router.get('/:objectId/sprite.jpg', read(async (req, res, actor) => {
        const bytes = await service.sprite(req.params.objectId, actor);
        cors(res, actor);
        // A sheet is the smaller of a JPEG and a WebP (object.sprite since 12-28): name the type its bytes are.
        return sendBytes(req, res, bytes, bytes.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : 'image/jpeg');
    }));
    const markerFailure = (res, next, err) => {
        if (res.headersSent) return next(err);
        if (err?.status === 400) return http.sendProblem(res, 400, err.code || 'timeline.invalid_marker', { detail: err.message || 'Invalid marker' });
        if (err?.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
        if (err?.status === 404 || err?.status === 403) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
        return http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Verified timeline media is temporarily unavailable' });
    };
    const MARKER_KINDS = new Set(['highlight', 'chapter', 'restart']);
    router.put('/:objectId/markers/:markerId', withCors((req, res, next) => {
        Promise.resolve().then(async () => {
            req.params.objectId = await resolveObjectId(req.params.objectId);
            const actor = await service.markerAuthenticate(req);
            const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
            if (Object.keys(body).some((k) => k !== 'at_ms' && k !== 'kind')
                || !Number.isInteger(body.at_ms) || body.at_ms < 0 || body.at_ms > 9007199254740991
                || !MARKER_KINDS.has(body.kind)) {
                return http.sendProblem(res, 400, 'timeline.invalid_marker', { detail: 'body must be { at_ms, kind } with at_ms a nonnegative safe integer and kind highlight, chapter or restart' });
            }
            const out = await service.setMarker(req.params.objectId, req.params.markerId, { at_ms: body.at_ms, kind: body.kind }, actor);
            return res.status(out.created ? 201 : 200).json(out);
        }).catch((err) => markerFailure(res, next, err));
    }));
    router.delete('/:objectId/markers/:markerId', withCors((req, res, next) => {
        Promise.resolve().then(async () => {
            req.params.objectId = await resolveObjectId(req.params.objectId);
            const actor = await service.markerAuthenticate(req);
            const out = await service.removeMarker(req.params.objectId, req.params.markerId, actor);
            return res.json(out);
        }).catch((err) => markerFailure(res, next, err));
    }));
    root.use('/v1/timelines', router);
    root.use('/api/v1/timelines', router);
    if (clip) {
        const clips = createUtcClipRouter({ service: clip, authenticate: service.clipAuthenticate });
        root.use('/v1/clips', clips);
        root.use('/api/v1/clips', clips);
    }
    return root;
}

module.exports = { createRoutes, sendBytes };
