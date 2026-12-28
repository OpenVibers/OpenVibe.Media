'use strict';

// The SDK's media facade sends bearer auth plus traceparent, X-OpenVibe-Request-Id and (on frame search POST) an
// Idempotency-Key. Every browser-reachable frame/transcript/audio-event read answers that CORS preflight on both
// /v1 and /api/v1 mounts before any auth or service work runs. On /api/v1 the tenant preflight lets through only a
// GET preflight on a canonical Media ID (frame search: POST), the same checks server/index.js makes.
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createRoutes: framesRoutes } = require('../server/frames/routes');
const { createRoutes: transcriptRoutes } = require('../server/transcripts/routes');
const { isFrameReadPreflight } = require('../server/frames/preflight');
const { isTranscriptReadPreflight } = require('../server/transcripts/preflight');

(async () => {
    let authCalls = 0;
    const authenticate = async () => { authCalls++; return { type: 'anonymous' }; };
    const app = express();
    app.options(['/api/v1/:app/*', '/api/v2/:app/*'], (req, res, next) => {
        const method = req.get('Access-Control-Request-Method');
        if (/^\/api\/v1\/frames\/[^/]+\/search\/?$/.test(req.path) || isFrameReadPreflight(req.path, method)
            || isTranscriptReadPreflight(req.path, method)) return next();
        res.set('X-Tenant-Options', '1');
        res.sendStatus(204);
    });
    app.use(framesRoutes({ service: {}, authenticate, enabled: true }));
    app.use(transcriptRoutes({ service: {}, authenticate, enabled: true }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const preflight = (pathname, method, headers) => fetch(base + pathname, {
        method: 'OPTIONS',
        headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': method, ...(headers ? { 'Access-Control-Request-Headers': headers } : {}) },
    });
    try {
        const endpoints = [
            [`/frames/${OBJECT}?at_ms=1000`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/frames/${OBJECT}/strip?from_ms=0&to_ms=1000`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/frames/${OBJECT}/image?at_ms=1000`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/frames/${OBJECT}/assets/leaf.webp`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/frames/${OBJECT}/search`, 'POST', 'OPTIONS, POST', 'POST, OPTIONS'],
            [`/transcripts/${OBJECT}`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/transcripts/${OBJECT}.vtt`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/transcripts/${OBJECT}.srt`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/transcripts/${OBJECT}/translations/es`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/transcripts/${OBJECT}/translations/pt-BR.vtt`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
            [`/audio-events/${OBJECT}`, 'GET', 'OPTIONS, GET', 'GET, OPTIONS'],
        ];
        for (const mount of ['/v1', '/api/v1']) {
            for (const [suffix, method, allow, methods] of endpoints) {
                const p = mount + suffix;
                const r = await preflight(p, method, 'accept,authorization,content-type,idempotency-key,traceparent,x-openvibe-request-id');
                assert.strictEqual(r.status, 204, `${method} ${p} preflight status`);
                assert.strictEqual(r.headers.get('x-tenant-options'), null, `${p} route-scoped preflight bypasses tenant OPTIONS`);
                assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', p);
                assert.strictEqual(r.headers.get('access-control-allow-methods'), methods, p);
                assert.strictEqual(r.headers.get('allow'), allow, p);
                const allowed = (r.headers.get('access-control-allow-headers') || '').toLowerCase().split(/\s*,\s*/);
                for (const header of ['accept', 'authorization', 'content-type', 'idempotency-key', 'x-openvibe-request-id', 'traceparent']) {
                    assert.ok(allowed.includes(header), `${p} allows ${header}`);
                }
                assert.strictEqual(r.headers.get('access-control-max-age'), '600', p);
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', p);
            }
        }
        assert.strictEqual(authCalls, 0, 'preflight never authenticates');

        // Tenant overlap paths and other methods keep the tenant preflight on /api/v1 (no wildcard origin).
        for (const [p, method] of [
            ['/api/v1/transcripts/stats', 'GET'], [`/api/v1/transcripts/${OBJECT}`, 'DELETE'], [`/api/v1/transcripts/${OBJECT}`, 'HEAD'],
            [`/api/v1/transcripts/${OBJECT}/unknown`, 'GET'], [`/api/v1/transcripts/${OBJECT}.mp4`, 'GET'], ['/api/v1/transcripts/access', 'POST'],
            [`/api/v1/transcripts/${OBJECT}/translations/es/x`, 'GET'], ['/api/v1/audio-events/stats', 'GET'], [`/api/v1/audio-events/${OBJECT}`, 'POST'],
            ['/api/v1/frames/stats', 'GET'], [`/api/v1/frames/${OBJECT}`, 'DELETE'],
        ]) {
            const r = await preflight(p, method);
            assert.strictEqual(r.headers.get('x-tenant-options'), '1', `${method} ${p} keeps the tenant preflight`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, `${method} ${p} has no wildcard origin`);
        }
        // On /v1 a non-canonical id does not gain the transcript read preflight.
        for (const p of ['/v1/transcripts/access', '/v1/transcripts/med_short', '/v1/audio-events/stats', '/v1/transcripts/med_short/translations/es']) {
            const r = await preflight(p, 'GET');
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, `${p} has no read preflight`);
        }

        // The helper matrix: only the /api/v1 alias, canonical ids, GET.
        for (const p of [`/api/v1/transcripts/${OBJECT}`, `/api/v1/transcripts/${OBJECT}.vtt`, `/api/v1/transcripts/${OBJECT}/`,
            `/api/v1/transcripts/${OBJECT}/translations/es`, `/api/v1/audio-events/${OBJECT}`, `/api/v1/audio-events/${OBJECT}/`]) {
            assert.strictEqual(isTranscriptReadPreflight(p, 'GET'), true, `${p} GET bypasses the tenant preflight`);
            assert.strictEqual(isTranscriptReadPreflight(p, 'get'), true, `${p} get bypasses the tenant preflight`);
            for (const m of ['POST', 'PUT', 'DELETE', 'HEAD', '', undefined]) assert.strictEqual(isTranscriptReadPreflight(p, m), false, `${p} ${m} stays tenant-owned`);
            assert.strictEqual(isTranscriptReadPreflight(p.replace('/api/v1/', '/v1/'), 'GET'), false, 'only the /api/v1 alias needs the bypass');
            assert.strictEqual(isTranscriptReadPreflight(p.replace('/api/v1/', '/api/v2/'), 'GET'), false, '/api/v2 stays tenant-owned');
        }
        console.log('media frame/transcript CORS preflight checks passed');
    } finally {
        await new Promise((r) => server.close(r));
    }
})().catch((err) => { console.error(err); process.exit(1); });
