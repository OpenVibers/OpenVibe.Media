'use strict';

const express = require('express');
const { http } = require('openvibe-contracts');
const { authenticate } = require('./access');
const { createUtcClipRouter } = require('../clip/utc-routes');
const { ASSET: FRAME_ASSET } = require('./frames');

const EPOCH = /^e[a-f0-9]{32}$/;
const ASSET = /^(?:init(?:-[0-9]{1,6})?\.mp4|(?:part|seg)-[0-9]{1,16}\.m4s)$/;

function sendBytes(req, res, bytes, type) {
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
    res.set('Content-Length', String(b - a + 1));
    return req.method === 'HEAD' ? res.end() : res.end(bytes.subarray(a, b + 1));
}

function createRoutes({ service, clip = null }) {
    const root = express.Router();
    const router = express.Router();
    router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    const read = (fn) => (req, res, next) => {
        Promise.resolve().then(async () => {
            const actor = await authenticate(req);
            await fn(req, res, actor);
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err?.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            if (err?.status === 404 || err?.status === 403) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
            return http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Verified timeline media is temporarily unavailable' });
        });
    };
    const cors = (res, actor) => {
        if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
    };
    router.get('/:objectId', read(async (req, res, actor) => {
        const payload = await service.snapshot(req.params.objectId, actor);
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
        const bytes = await service.asset(objectId, epoch, leaf, actor);
        cors(res, actor);
        return sendBytes(req, res, bytes, leaf.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment');
    }));
    router.get('/:objectId/storyboard.vtt', read(async (req, res, actor) => {
        const vtt = await service.storyboard(req.params.objectId, actor);
        cors(res, actor);
        return res.type('text/vtt').send(vtt);
    }));
    router.get('/:objectId/sprite.jpg', read(async (req, res, actor) => {
        const bytes = await service.sprite(req.params.objectId, actor);
        cors(res, actor);
        return sendBytes(req, res, bytes, 'image/jpeg');
    }));
    const markerFailure = (res, next, err) => {
        if (res.headersSent) return next(err);
        if (err?.status === 400) return http.sendProblem(res, 400, err.code || 'timeline.invalid_marker', { detail: err.message || 'Invalid marker' });
        if (err?.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
        if (err?.status === 404 || err?.status === 403) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Timeline not found' });
        return http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Verified timeline media is temporarily unavailable' });
    };
    const MARKER_KINDS = new Set(['highlight', 'chapter', 'restart']);
    router.put('/:objectId/markers/:markerId', (req, res, next) => {
        Promise.resolve().then(async () => {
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
    });
    router.delete('/:objectId/markers/:markerId', (req, res, next) => {
        Promise.resolve().then(async () => {
            const actor = await service.markerAuthenticate(req);
            const out = await service.removeMarker(req.params.objectId, req.params.markerId, actor);
            return res.json(out);
        }).catch((err) => markerFailure(res, next, err));
    });
    root.use('/v1/timelines', router);
    root.use('/api/v1/timelines', router);
    const frame = express.Router();
    frame.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    frame.get('/:objectId/assets/:leaf', read(async (req, res, actor) => {
        const { objectId, leaf } = req.params;
        if (!FRAME_ASSET.test(leaf)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Frame not found' });
        const bytes = await service.frameBytes(objectId, actor, { leaf });
        cors(res, actor);
        if (actor.type === 'anonymous') res.set('Cross-Origin-Resource-Policy', 'cross-origin');
        return sendBytes(req, res, bytes, 'image/webp');
    }));
    frame.get('/:objectId/image', read(async (req, res, actor) => {
        const raw = req.query.at_ms, at = Number(raw);
        if (typeof raw !== 'string' || !/^(?:0|[1-9][0-9]{0,15})$/.test(raw) || !Number.isSafeInteger(at)) {
            return http.sendProblem(res, 400, 'frames.invalid_request', { detail: 'at_ms must be a nonnegative integer' });
        }
        const bytes = await service.frameBytes(req.params.objectId, actor, { at });
        cors(res, actor);
        if (actor.type === 'anonymous') res.set('Cross-Origin-Resource-Policy', 'cross-origin');
        return sendBytes(req, res, bytes, 'image/webp');
    }));
    root.use('/v1/frames', frame);
    root.use('/api/v1/frames', frame);
    if (clip) {
        const clips = createUtcClipRouter({ service: clip, authenticate: service.clipAuthenticate });
        root.use('/v1/clips', clips);
        root.use('/api/v1/clips', clips);
    }
    return root;
}

module.exports = { createRoutes, sendBytes };
