'use strict';

const express = require('express');
const { http } = require('openvibe-contracts');
const { ClipProblem, createUtcClipService } = require('./utc-service');
const { clipEndpointMethods, isClipPreflight, setClipCors } = require('./preflight');

const CREATE = 'media.timeline.clip.create';
const READ = 'media.timeline.read';
// The paths the tenant /api/v1/:app/* OPTIONS handler (server/index.js) also matches, with app "clips".
const TENANT_OVERLAP = /^\/api\/v1\/clips\//;

function createUtcClipRouter({ service, authenticate }) {
    if (!service || typeof authenticate !== 'function') throw new TypeError('UTC clips require an authenticated service');
    const router = express.Router();
    router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    // Route-scoped preflight only for the real clip endpoint/method pairs (mirrors timelines): the
    // tenant /api/v1/:app preflight keeps every other clips path (server/index.js excludes these pairs).
    router.options('*', (req, res, next) => {
        const path = `${req.baseUrl || ''}${req.path || ''}`;
        const methods = clipEndpointMethods(path);
        if (!methods) return next();
        // A method this pair does not serve stays with the tenant /api/v1/:app/* preflight where that one
        // matches (/api/v1/clips/<x>); the bare roots and /v1/clips/:id have no other preflight, so they
        // answer naming only the methods they serve (main #753, test/clips-cors.test.js).
        if (!isClipPreflight(path, req.get('Access-Control-Request-Method')) && TENANT_OVERLAP.test(String(req.originalUrl || '').split('?')[0])) return next();
        res.set('Cache-Control', 'private, no-store');
        res.set({
            Allow: [...methods, 'OPTIONS'].join(', '),
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': [...methods, 'OPTIONS'].join(', '),
            'Access-Control-Allow-Headers': 'Accept, Authorization, Content-Type, Idempotency-Key, X-OpenVibe-Request-Id, traceparent',
            'Access-Control-Max-Age': '600',
            // main's #753 contract: the cached preflight answer depends on the requested method and headers.
            Vary: 'Access-Control-Request-Method, Access-Control-Request-Headers',
        });
        return res.status(204).end();
    });

    const CLIP_OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
    function run(capability, fn) {
        return (req, res, next) => {
            // Actual GET and OPTIONS agree on canonical IDs (review #762 (2)): a non-canonical segment
            // is not this route at all — fall through to the tenant routing behind us, with no wildcard.
            // (Tenant paths like /api/v1/clips/files keep their existing handlers.)
            if (capability === READ && !CLIP_OBJECT_ID.test(String(req.params.clipObjectId || ''))) return next();
            // Browser SDK calls use bearer auth with credentials omitted; matched routes answer CORS
            // to cookie-less calls (fallthrough answers get no wildcard) and expose Location,
            // Retry-After and the request id so a 202's link and a 429's back-off are readable.
            setClipCors(req, res);
            Promise.resolve().then(async () => {
                // The authenticated principal and canonical object grant bind the tenant, never an input app hint.
                const principal = await authenticate(req, { capability });
                await fn(req, res, principal);
            }).catch((error) => {
                if (res.headersSent) return next(error);
                if (error instanceof ClipProblem) {
                    return http.sendProblem(res, error.status, error.code, { detail: error.message });
                }
                if (error?.status === 401 || error?.status === 403) {
                    return http.sendProblem(res, error.status, error.status === 401 ? 'token.invalid' : 'capability.denied',
                        { detail: 'This caller is not authorized for that operation' });
                }
                if (error?.status === 404 || error?.status === 422) {
                    return http.sendProblem(res, error.status, error.status === 404 ? 'resource.not_found' : 'timeline.window_unavailable',
                        { detail: 'The requested stream window is not available' });
                }
                if (error?.status === 429) {
                    if (Number.isSafeInteger(error.retryAfterS) && error.retryAfterS > 0) res.set('Retry-After', String(error.retryAfterS));
                    return http.sendProblem(res, 429, 'media.job.too_many', { detail: 'Too many clip jobs are pending' });
                }
                return http.sendProblem(res, 503, 'timeline.unavailable', { detail: 'Verified timeline media is temporarily unavailable' });
            });
        };
    }

    router.post('/', express.json({ limit: '4kb', strict: true }), run(CREATE, async (req, res, principal) => {
        const keys = req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'idempotency-key');
        const key = keys.length === 1 ? req.get('Idempotency-Key') : null;
        const accepted = await service.create({ body: req.body, key, principal });
        res.location(`/v1/clips/${accepted.clip_object_id}`).status(202).json(accepted);
    }));

    router.get('/:clipObjectId', run(READ, async (req, res, principal) => {
        res.json(await service.read({ clipObjectId: req.params.clipObjectId, principal }));
    }));

    router.use((error, req, res, next) => {
        // Parse failures never reached run()'s CORS: answer them with the same scoped headers (#762 (1)).
        if (error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large') {
            setClipCors(req, res);
            res.set('Cache-Control', 'private, no-store');
        }
        if (error?.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'timeline.invalid_window', { detail: 'A JSON clip window is required' });
        if (error?.type === 'entity.too.large') return http.sendProblem(res, 413, 'request.too_large', { detail: 'The clip request is too large' });
        next(error);
    });
    return router;
}

function createDefaultUtcClipService({ authorize, resolveWindow, projectWindow }) {
    const store = require('./utc-store').createStore({ projectWindow });
    return createUtcClipService({ store, authorize, resolveWindow, jobError: store.jobError });
}

module.exports = { createUtcClipRouter, createDefaultUtcClipService };
