'use strict';

const express = require('express');
const { http } = require('openvibe-contracts');
const access = require('../timelines/access');
const { createFrameService, normalizeFormat } = require('./service');

const AT_MS = /^(0|[1-9][0-9]{0,15})$/;
// The live DVR timeline handler's own opaque asset leaves (server/timelines/frames.js) are not cold frame leaves.
const LIVE_ASSET = /^[fs]-[a-f0-9]{40}\.webp$/;

function createRoutes({ service = createFrameService(), authenticate = access.authenticate, enabled = !require('../drill').enabled } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    const router = express.Router();
    router.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    const fail = (res, next, err) => {
        if (res.headersSent) return next(err);
        if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
        if (err && err.status === 400) return http.sendProblem(res, 400, err.code || 'frames.invalid_request', { detail: err.message || 'Invalid frame request' });
        if (err && err.status === 403) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Frame not found' });
        if (err && err.status === 404) return http.sendProblem(res, 404, err.code || 'resource.not_found', { detail: err.message || 'Frame not found' });
        if (err && err.status === 413) return http.sendProblem(res, 413, err.code || 'media.quota.exceeded', { detail: err.message || 'The storage quota would be exceeded' });
        if (err && err.status === 410) return http.sendProblem(res, 410, err.code || 'frames.vod_gone', { detail: err.message || 'The source video is gone' });
        if (err && err.status === 429) { res.set('Retry-After', '5'); return http.sendProblem(res, 429, err.code || 'frames.busy', { detail: err.message || 'Frame rebuild queue is busy' }); }
        if (err && err.status === 503) return http.sendProblem(res, 503, err.code || 'frames.unavailable', { detail: err.message || 'Frame is unavailable' });
        return http.sendProblem(res, 503, 'frames.unavailable', { detail: 'Frame is unavailable' });
    };
    // A rebuild still running after the answer wait (service pendingAfterMs) is pending, not failed: 202 with a
    // retry hint and no frame URL; an anonymous browser reader of a public object can read it like the 200.
    const pendingOf = async (req, res, actor, at, run) => {
        try { return await run(); } catch (err) {
            if (!err || err.status !== 202 || res.headersSent) throw err;
            const retryAfterS = Number.isSafeInteger(err.retryAfterS) && err.retryAfterS > 0 ? err.retryAfterS : 1;
            if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            res.set('Retry-After', String(retryAfterS));
            res.status(202).json({ object_id: req.params.objectId, at_ms: at, status: 'pending', code: 'frames.pending',
                detail: 'The frame is still being built; retry shortly', retry_after_s: retryAfterS });
            return null;
        }
    };
    const atOf = (req) => {
        const raw = req.query.at_ms;
        if (typeof raw !== 'string' || !AT_MS.test(raw)) return null;
        const n = Number(raw);
        return Number.isSafeInteger(n) ? n : null;
    };
    const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch((err) => fail(res, next, err));
    // Frame metadata/images/assets are also returned as URLs by the owner-only MCP frame tools; a verified delegated
    // Network person token for Media (read or write scope) is accepted on these read routes as that same owner.
    const actorOf = (req) => authenticate(req, { allowDelegated: true });
    const badAt = (req, res, next) => {
        const at = atOf(req);
        if (at == null) { fail(res, next, Object.assign(new Error('at_ms must be a nonnegative integer'), { status: 400, code: 'frames.invalid_request' })); return null; }
        return at;
    };
    const formatOf = (req, res, next) => {
        const raw = req.query.format;
        if (raw === undefined) return 'webp';
        const fmt = typeof raw === 'string' ? normalizeFormat(raw) : null;
        if (!fmt) { fail(res, next, Object.assign(new Error('format must be webp, jpeg or avif'), { status: 400, code: 'frames.invalid_request' })); return null; }
        return fmt;
    };
    const STRIP_INT = /^(0|[1-9][0-9]{0,15})$/;
    const stripIntOf = (req, key) => {
        const raw = req.query[key];
        if (typeof raw !== 'string' || !STRIP_INT.test(raw)) return null;
        const n = Number(raw);
        return Number.isSafeInteger(n) ? n : null;
    };
    const preflight = (allow, methods) => (req, res) => {
        res.set('Allow', allow);
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Access-Control-Allow-Methods', methods);
        res.set('Access-Control-Allow-Headers', 'Accept, Authorization, Content-Type, Idempotency-Key, X-OpenVibe-Request-Id, traceparent');
        res.set('Access-Control-Max-Age', '600');
        return res.status(204).end();
    };
    const searchPreflight = preflight('OPTIONS, POST', 'POST, OPTIONS');
    // Browser SDK frame reads (at, image, strip, asset) send tracing headers, so they need the same preflight the
    // search route has; OPTIONS never authenticates or touches a frame.
    const readPreflight = preflight('OPTIONS, GET', 'GET, OPTIONS');
    router.options('/:objectId', readPreflight);
    router.options('/:objectId/image', readPreflight);
    router.options('/:objectId/strip', readPreflight);
    router.options('/:objectId/assets/:leaf', readPreflight);
    router.options('/:objectId/search', searchPreflight);
    router.options('/:objectId/batch', searchPreflight);
    // Up to 60 frames at chosen times with one crop/width, from the same cache (a read: anonymous callers see public items).
    router.post('/:objectId/batch', express.json({ limit: '16kb' }), async (req, res, next) => {
        let actor = null;
        try {
            actor = await actorOf(req);
            const out = await service.frameBatch(req.params.objectId, req.body, actor);
            if (out && out.active) return next();
            if (out && typeof out.release === 'function') {
                const done = () => { try { out.release(); } catch { /* */ } };
                if (res.destroyed || res.writableEnded || res.closed) done();
                else { res.once('finish', done); res.once('close', done); res.once('error', done); }
            }
            if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            return res.json(out);
        } catch (err) {
            if (actor && actor.type === 'anonymous' && err && [400, 429, 503].includes(err.status)) res.set('Access-Control-Allow-Origin', '*');
            return fail(res, next, err);
        }
    });
    // Keep one frame as a private derived image of its owner (a write: a verified owner, never anonymous or delegated).
    router.post('/:objectId/keep', express.json({ limit: '4kb' }), wrap(async (req, res) => {
        const actor = await authenticate(req, { allowAnonymous: false, capability: 'media.derivative.create' });
        const out = await service.frameKeep(req.params.objectId, req.body, actor);
        return res.status(out.created ? 201 : 200).json(out);
    }));
    router.post('/:objectId/search', async (req, res, next) => {
        let actor = null;
        try {
            actor = await actorOf(req);
            const out = await service.frameSearch(req.params.objectId, req.body, actor);
            if (out && out.active) return next();
            if (out && typeof out.release === 'function') {
                const done = () => { try { out.release(); } catch { /* */ } };
                if (res.destroyed || res.writableEnded || res.closed) done();
                else { res.once('finish', done); res.once('close', done); res.once('error', done); }
            }
            if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            return res.json(out);
        } catch (err) {
            // Anonymous browser callers can read stale-cursor 400s and retryable 503/429 responses; private denials
            // stay without CORS headers and are indistinguishable from missing objects.
            if (actor && actor.type === 'anonymous' && err && [400, 429, 503].includes(err.status)) res.set('Access-Control-Allow-Origin', '*');
            return fail(res, next, err);
        }
    });
    router.get('/:objectId', wrap(async (req, res, next) => {
        const at = badAt(req, res, next);
        if (at == null) return;
        const format = formatOf(req, res, next);
        if (format == null) return;
        const actor = await actorOf(req);
        const out = await pendingOf(req, res, actor, at, () => service.frameAt(req.params.objectId, at, actor, { format, pending: true }));
        if (out === null) return;
        if (out && out.active) return next();
        if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
        return res.json(out);
    }));
    router.get('/:objectId/image', wrap(async (req, res, next) => {
        const at = badAt(req, res, next);
        if (at == null) return;
        const format = formatOf(req, res, next);
        if (format == null) return;
        const actor = await actorOf(req);
        const out = await pendingOf(req, res, actor, at, () => service.frameImage(req.params.objectId, at, actor, { format, crop: req.query.crop, width: req.query.w, pending: true }));
        if (out === null) return;
        if (out && out.active) return next();
        if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
        res.type(out.mime || 'image/webp');
        return res.send(out.bytes);
    }));
    router.get('/:objectId/strip', wrap(async (req, res, next) => {
        const from = stripIntOf(req, 'from_ms'), to = stripIntOf(req, 'to_ms');
        let limit = 30;
        if (req.query.limit !== undefined) {
            const parsed = stripIntOf(req, 'limit');
            if (parsed == null || parsed < 1 || parsed > 60) {
                return fail(res, next, Object.assign(new Error('limit must be an integer from 1 to 60'), { status: 400, code: 'frames.invalid_request' }));
            }
            limit = parsed;
        }
        if (from == null || to == null) {
            return fail(res, next, Object.assign(new Error('from_ms and to_ms must be nonnegative integers'), { status: 400, code: 'frames.invalid_request' }));
        }
        if (to <= from) {
            return fail(res, next, Object.assign(new Error('to_ms must be greater than from_ms'), { status: 400, code: 'frames.invalid_request' }));
        }
        if (to - from > 4 * 3600 * 1000) {
            return fail(res, next, Object.assign(new Error('strip window must be at most four hours'), { status: 400, code: 'frames.invalid_request' }));
        }
        const actor = await actorOf(req);
        const out = await service.frameStrip(req.params.objectId, from, to, actor, { limit, pending: true });
        if (out && out.active) return next();
        if (out && typeof out.release === 'function') {
            const done = () => { try { out.release(); } catch { /* */ } };
            if (res.destroyed || res.writableEnded || res.closed) done();
            else { res.once('finish', done); res.once('close', done); res.once('error', done); }
        }
        if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
        // A strip that ran out of its work budget (MEDIA_FRAMES_STRIP_PENDING): 202 with the finished frames, or a
        // status-only pending strip, and a retry hint; never 200, so a client does not take it for the whole window.
        if (out && out.pending) {
            res.set('Retry-After', String(out.pending.retry_after_s));
            return res.status(202).json(out);
        }
        return res.json(out);
    }));
    router.get('/:objectId/assets/:leaf', wrap(async (req, res, next) => {
        // Live DVR asset leaves belong to the live timeline frame handler mounted after these cold routes.
        if (LIVE_ASSET.test(req.params.leaf)) return next();
        const actor = await actorOf(req);
        const out = await service.frameAsset(req.params.objectId, req.params.leaf, actor);
        if (out && out.active) return next();
        if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
        res.type(out.mime || 'image/webp');
        return res.send(out.bytes);
    }));
    root.use('/v1/frames', router);
    root.use('/api/v1/frames', router);
    return root;
}

module.exports = { createRoutes };
