'use strict';
// Browser SDK frame reads: every GET frame route answers a route-scoped CORS preflight without authenticating
// or touching a frame, while the search preflight keeps its POST-only contract and public reads keep CORS.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { createRoutes } = require('../server/frames/routes');
const { isFrameReadPreflight, isFrameBatchPreflight } = require('../server/frames/preflight');

(async () => {
    const OBJECT = 'med_' + 'A'.repeat(26);
    let authCalls = 0, frameCalls = 0;
    const service = {
        frameAt: async (id, at) => {
            frameCalls++;
            return { object_id: id, at_ms: at, frame: { id: 'f1', at_ms: at } };
        },
        frameImage: async () => { frameCalls++; return { mime: 'image/webp', bytes: Buffer.from('webp') }; },
        frameStrip: async () => { frameCalls++; return { status: 'unavailable' }; },
        frameAsset: async () => { frameCalls++; return { mime: 'image/webp', bytes: Buffer.from('webp') }; },
        frameSearch: async () => { frameCalls++; return { matches: [] }; },
    };
    const app = express();
    app.use(createRoutes({
        service,
        authenticate: async () => { authCalls++; return { type: 'anonymous' }; },
        enabled: true,
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        const readPaths = [
            `/v1/frames/${OBJECT}`,
            `/v1/frames/${OBJECT}/image`,
            `/v1/frames/${OBJECT}/strip`,
            `/v1/frames/${OBJECT}/assets/fabc123.webp`,
            `/api/v1/frames/${OBJECT}`,
            `/api/v1/frames/${OBJECT}/image`,
            `/api/v1/frames/${OBJECT}/strip`,
            `/api/v1/frames/${OBJECT}/assets/fabc123.webp`,
        ];
        for (const path of readPaths) {
            const r = await fetch(base + path, {
                method: 'OPTIONS',
                headers: {
                    Origin: 'https://openvibe.live',
                    'Access-Control-Request-Method': 'GET',
                    'Access-Control-Request-Headers': 'authorization, traceparent, x-openvibe-request-id, accept',
                },
            });
            assert.strictEqual(r.status, 204, `${path} preflight status`);
            assert.strictEqual(r.headers.get('allow'), 'OPTIONS, GET', `${path} Allow`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', `${path} allows the browser origin`);
            assert.strictEqual(r.headers.get('access-control-allow-methods'), 'GET, OPTIONS', `${path} methods`);
            for (const name of ['accept', 'authorization', 'content-type', 'traceparent', 'x-openvibe-request-id']) {
                assert.ok(r.headers.get('access-control-allow-headers').toLowerCase().split(/\s*,\s*/).includes(name), `${path} allows ${name}`);
            }
            assert.strictEqual(r.headers.get('access-control-max-age'), '600');
            assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        }
        assert.strictEqual(authCalls, 0, 'preflight never authenticates');
        assert.strictEqual(frameCalls, 0, 'preflight never touches a frame');

        // The search route keeps its POST-only preflight and the existing search contract.
        const search = await fetch(base + `/v1/frames/${OBJECT}/search`, {
            method: 'OPTIONS', headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': 'POST' },
        });
        assert.strictEqual(search.status, 204);
        assert.strictEqual(search.headers.get('allow'), 'OPTIONS, POST');
        assert.strictEqual(search.headers.get('access-control-allow-methods'), 'POST, OPTIONS');

        // An unrelated path does not gain a preflight.
        const unknown = await fetch(base + `/v1/frames/${OBJECT}/unknown`, { method: 'OPTIONS' });
        assert.strictEqual(unknown.status, 404);

        // A public anonymous GET still answers the frame with CORS, and the same service path is used as before.
        const at = await fetch(base + `/v1/frames/${OBJECT}?at_ms=2000`, { headers: { Origin: 'https://openvibe.live' } });
        assert.strictEqual(at.status, 200);
        assert.strictEqual(at.headers.get('access-control-allow-origin'), '*');
        assert.deepStrictEqual((await at.json()).frame, { id: 'f1', at_ms: 2000 });
        assert.strictEqual(authCalls, 1);
        assert.strictEqual(frameCalls, 1);

        // The /api/v1 tenant preflight lets through only GET preflights on the four frame reads of a canonical Media ID.
        for (const p of readPaths.filter((x) => x.startsWith('/api/v1/'))) {
            assert.strictEqual(isFrameReadPreflight(p, 'GET'), true, `${p} GET bypasses the tenant preflight`);
            assert.strictEqual(isFrameReadPreflight(p + '/', 'get'), true, `${p}/ GET bypasses the tenant preflight`);
            for (const m of ['POST', 'PUT', 'DELETE', '', undefined]) assert.strictEqual(isFrameReadPreflight(p, m), false, `${p} ${m} stays tenant-owned`);
            assert.strictEqual(isFrameReadPreflight(p.replace('/api/v1/', '/v1/'), 'GET'), false, 'only the /api/v1 alias needs the bypass');
        }
        for (const p of ['/api/v1/frames/stats', `/api/v1/frames/${OBJECT}/unknown`, `/api/v1/frames/${OBJECT}/search`,
            `/api/v1/frames/${OBJECT}/assets`, `/api/v1/frames/${OBJECT}/assets/a/b`, '/api/v1/frames/med_short/image', `/api/v2/frames/${OBJECT}`]) {
            assert.strictEqual(isFrameReadPreflight(p, 'GET'), false, `${p} keeps the tenant preflight`);
        }
        // The frame batch (an anonymous POST read) leaves the tenant preflight only as a POST preflight on a canonical ID.
        const batchPath = `/api/v1/frames/${OBJECT}/batch`;
        assert.strictEqual(isFrameBatchPreflight(batchPath, 'POST'), true, 'batch POST bypasses the tenant preflight');
        assert.strictEqual(isFrameBatchPreflight(batchPath + '/', 'post'), true, 'batch/ POST bypasses the tenant preflight');
        for (const m of ['GET', 'PUT', 'DELETE', '', undefined]) assert.strictEqual(isFrameBatchPreflight(batchPath, m), false, `batch ${m} stays tenant-owned`);
        for (const p of [`/v1/frames/${OBJECT}/batch`, '/api/v1/frames/med_short/batch', '/api/v1/frames/stats/batch',
            `/api/v1/frames/${OBJECT}/batch/x`, `/api/v1/frames/${OBJECT}/search`, `/api/v2/frames/${OBJECT}/batch`]) {
            assert.strictEqual(isFrameBatchPreflight(p, 'POST'), false, `${p} keeps the tenant preflight`);
        }
        assert.strictEqual(isFrameReadPreflight(batchPath, 'GET'), false, 'the batch is not a frame read');
        console.log('frames cors: browser preflight for read routes and the batch, search unchanged, public read CORS');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
})().catch((err) => { console.error(err); process.exit(1); });
