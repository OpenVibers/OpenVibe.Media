'use strict';

// Browser SDK clip calls (plan-dvr-1217 wall-clock clip flow) use bearer auth with credentials omitted: both clip
// mounts answer the route-scoped preflight and expose response headers; other clip paths stay with the tenant preflight.
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createUtcClipRouter } = require('../server/clip/utc-routes');
const { isTimelinePreflight, timelineEndpointMethods } = require('../server/timelines/preflight');

(async () => {
    const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const CLIP = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAW';
    assert.deepStrictEqual(timelineEndpointMethods('/v1/clips'), ['POST']);
    assert.deepStrictEqual(timelineEndpointMethods('/api/v1/clips/'), ['POST']);
    assert.deepStrictEqual(timelineEndpointMethods(`/v1/clips/${CLIP}`), ['GET']);
    assert.deepStrictEqual(timelineEndpointMethods(`/api/v1/clips/${CLIP}/`), ['GET']);
    assert.strictEqual(timelineEndpointMethods(`/v1/clips/${CLIP}/extra`), null);
    assert.strictEqual(isTimelinePreflight('/api/v1/clips', 'POST'), true);
    assert.strictEqual(isTimelinePreflight('/api/v1/clips', 'GET'), false);
    assert.strictEqual(isTimelinePreflight(`/api/v1/clips/${CLIP}`, 'GET'), true);
    assert.strictEqual(isTimelinePreflight(`/api/v1/clips/${CLIP}`, 'POST'), false);

    const app = express();
    app.use(express.json({ limit: '4kb' }));
    app.options(['/api/v1/:app/*', '/api/v2/:app/*'], (req, res, next) => {
        if (isTimelinePreflight(req.path, req.get('Access-Control-Request-Method'))) return next();
        res.set('X-Tenant-Options', '1');
        res.sendStatus(204);
    });
    const service = {
        create: async () => ({ object_id: OBJECT, from_ms: 0, to_ms: 5000, clip_object_id: CLIP, actual: null, clip: { id: 1, status: 'processing' } }),
        read: async ({ clipObjectId }) => ({ object_id: OBJECT, from_ms: 0, to_ms: 5000, clip_object_id: clipObjectId, actual: null, clip: { id: 1, status: 'ready' } }),
    };
    const router = createUtcClipRouter({ service, authenticate: async () => ({ type: 'user', subject: 'usr_x' }) });
    app.use('/v1/clips', router);
    app.use('/api/v1/clips', router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const preflight = (path, method) => fetch(base + path, {
        method: 'OPTIONS', headers: { Origin: 'https://openvibe.video', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key,traceparent' },
    });
    try {
        for (const root of ['/v1/clips', '/api/v1/clips']) {
            const create = await preflight(root, 'POST');
            assert.strictEqual(create.status, 204, `${root} POST preflight`);
            assert.strictEqual(create.headers.get('x-tenant-options'), null, `${root} must not be intercepted by tenant OPTIONS`);
            assert.strictEqual(create.headers.get('access-control-allow-origin'), '*');
            assert.match(create.headers.get('access-control-allow-methods') || '', /POST/);
            assert.match(create.headers.get('access-control-allow-headers') || '', /Idempotency-Key/i);
            assert.match(create.headers.get('access-control-allow-headers') || '', /traceparent/i);
            assert.strictEqual(create.headers.get('cache-control'), 'private, no-store');
            assert.match(create.headers.get('vary') || '', /Access-Control-Request-Method/i);
            assert.match(create.headers.get('vary') || '', /Access-Control-Request-Headers/i);
            const status = await preflight(`${root}/${CLIP}`, 'GET');
            assert.strictEqual(status.status, 204, `${root}/${CLIP} GET preflight`);
            assert.strictEqual(status.headers.get('x-tenant-options'), null);
            assert.strictEqual(status.headers.get('access-control-allow-origin'), '*');
            assert.match(status.headers.get('allow') || '', /GET/);
            assert.match(status.headers.get('access-control-allow-headers') || '', /Authorization/i);
            const got = await fetch(`${base}${root}/${CLIP}`);
            assert.strictEqual(got.status, 200);
            assert.strictEqual(got.headers.get('access-control-allow-origin'), '*');
            assert.match(got.headers.get('access-control-expose-headers') || '', /Location/i);
            assert.match(got.headers.get('access-control-expose-headers') || '', /Retry-After/i);
            assert.deepStrictEqual(await got.json(), { object_id: OBJECT, from_ms: 0, to_ms: 5000, clip_object_id: CLIP, actual: null, clip: { id: 1, status: 'ready' } });
        }
        const wrongMethod = await preflight('/api/v1/clips', 'GET');
        assert.strictEqual(wrongMethod.status, 204);
        assert.doesNotMatch(wrongMethod.headers.get('access-control-allow-methods') || '', /GET/);
        for (const [path, method] of [['/api/v1/clips/not-an-id', 'GET'], ['/api/v1/clips/a/b', 'GET']]) {
            const r = await preflight(path, method);
            assert.strictEqual(r.status, 204);
            assert.strictEqual(r.headers.get('x-tenant-options'), '1', `${method} ${path} stays tenant-owned`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null);
        }
    } finally {
        await new Promise((r) => server.close(r));
    }
    console.log('clips-cors: 14 checks passed');
})();
