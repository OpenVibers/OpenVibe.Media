'use strict';

// The SDK's media facade sends bearer auth plus traceparent, X-OpenVibe-Request-Id and (on frame search POST) an
// Idempotency-Key. Every browser-reachable frame/transcript/audio-event route answers that CORS preflight on both
// /v1 and /api/v1 mounts before any auth or service work runs.
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createRoutes: framesRoutes } = require('../server/frames/routes');
const { createRoutes: transcriptRoutes } = require('../server/transcripts/routes');

(async () => {
    const app = express();
    app.options(['/api/v1/:app/*', '/api/v2/:app/*'], (req, res, next) => {
        if (/^\/api\/v1\/(?:frames|transcripts|audio-events)(?:\/|$)/.test(req.path)) return next();
        res.set('X-Tenant-Options', '1');
        res.sendStatus(204);
    });
    app.use(framesRoutes({ service: {}, authenticate: async () => ({ type: 'anonymous' }), enabled: true }));
    app.use(transcriptRoutes({ service: {}, authenticate: async () => ({ type: 'anonymous' }), enabled: true }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const preflight = (pathname, method, headers) => fetch(base + pathname, {
        method: 'OPTIONS',
        headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers },
    });
    try {
        const endpoints = [
            [`/v1/frames/${OBJECT}?at_ms=1000`, 'GET', 'GET, HEAD'],
            [`/v1/frames/${OBJECT}/strip?from_ms=0&to_ms=1000`, 'GET', 'GET, HEAD'],
            [`/v1/frames/${OBJECT}/image?at_ms=1000`, 'GET', 'GET, HEAD'],
            [`/v1/frames/${OBJECT}/assets/leaf.webp`, 'GET', 'GET, HEAD'],
            [`/v1/frames/${OBJECT}/search`, 'POST', 'POST'],
            [`/v1/transcripts/${OBJECT}`, 'GET', 'GET, HEAD'],
            [`/v1/transcripts/${OBJECT}.vtt`, 'GET', 'GET, HEAD'],
            [`/v1/transcripts/${OBJECT}/translations/es`, 'GET', 'GET, HEAD'],
            [`/v1/audio-events/${OBJECT}`, 'GET', 'GET, HEAD'],
        ];
        for (const basePath of ['/v1', '/api/v1']) {
            for (const [suffix, method, allowed] of endpoints) {
                const r = await preflight(basePath + suffix.slice(3), method, 'accept,authorization,content-type,idempotency-key,traceparent,x-openvibe-request-id');
                assert.strictEqual(r.status, 204, `${method} ${basePath}${suffix.slice(3)} preflight status`);
                assert.strictEqual(r.headers.get('x-tenant-options'), null, 'route-scoped preflight bypasses tenant OPTIONS');
                assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
                assert.match(r.headers.get('access-control-allow-methods') || '', new RegExp(method));
                assert.match(r.headers.get('allow') || '', new RegExp(allowed));
                for (const header of ['Accept', 'Authorization', 'Content-Type', 'Idempotency-Key', 'X-OpenVibe-Request-Id', 'traceparent']) {
                    assert.match(r.headers.get('access-control-allow-headers') || '', new RegExp(header, 'i'), `${header} is allowed`);
                }
                assert.match(r.headers.get('cache-control') || '', /private, no-store/);
            }
        }
    } finally {
        await new Promise((r) => server.close(r));
    }
    console.log('media frame/transcript CORS preflight checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
