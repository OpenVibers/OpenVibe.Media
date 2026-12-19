'use strict';

// Browser SDK calls to timeline routes use bearer auth with credentials omitted; both mounts must answer the
// route-scoped preflight (never the tenant /api/v1/:app handler) and reflect CORS on cross-origin responses.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { createRoutes } = require('../server/timelines/routes');

(async () => {
    const app = express();
    app.use(express.json({ limit: '4kb' }));
    // Same route-scoped OPTIONS exclusion the server mounts before the tenant API preflight.
    const ROUTE_SCOPED_OPTIONS = /^\/api\/v1\/(?:frames\/[^/]+\/search|timelines(?:\/.*)?)\/?$/;
    app.options(['/api/v1/:app/*', '/api/v2/:app/*'], (req, res, next) => {
        if (ROUTE_SCOPED_OPTIONS.test(req.path)) return next();
        res.set('X-Tenant-Options', '1');
        res.sendStatus(204);
    });
    const service = {
        snapshot: async (id) => ({ object_id: id }),
        view: async () => ({ growing: false }), manifest: () => '#EXTM3U\n', storyboard: async () => 'WEBVTT\n',
        markerAuthenticate: async () => ({ type: 'user', subject: 'usr_x', key: 'usr_x' }),
        setMarker: async (id, markerId, marker) => ({ marker: { id: markerId, at_ms: marker.at_ms, kind: marker.kind }, created: true, revision: 2 }),
        removeMarker: async (id, markerId) => ({ marker_id: markerId, removed: true, revision: 3 }),
    };
    app.use(createRoutes({ service }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const preflight = (pathname, method, headers = 'authorization,content-type,traceparent,x-openvibe-request-id') => fetch(base + pathname, {
        method: 'OPTIONS', headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers },
    });
    try {
        for (const basePath of ['/v1/timelines', '/api/v1/timelines']) {
            for (const [suffix, method] of [[`/${OBJECT}`, 'GET'], [`/${OBJECT}/markers/topic_1`, 'PUT'], [`/${OBJECT}/markers/topic_1`, 'DELETE']]) {
                const r = await preflight(basePath + suffix, method);
                assert.strictEqual(r.status, 204, `${method} ${basePath}${suffix} preflight status`);
                assert.strictEqual(r.headers.get('x-tenant-options'), null, 'tenant OPTIONS middleware must not intercept timeline routes');
                assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
                assert.match(r.headers.get('access-control-allow-methods') || '', /PUT/);
                assert.match(r.headers.get('access-control-allow-methods') || '', /DELETE/);
                assert.match(r.headers.get('access-control-allow-headers') || '', /Authorization/i);
                assert.match(r.headers.get('access-control-allow-headers') || '', /X-OpenVibe-Request-Id/i);
                assert.match(r.headers.get('cache-control') || '', /private, no-store/);
            }
        }
        const other = await fetch(base + '/api/v1/other/thing', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
        assert.strictEqual(other.headers.get('x-tenant-options'), '1', 'other tenant routes keep the existing preflight');
        // An authenticated cross-origin request without cookies receives CORS so a browser SDK can read the result.
        const put = await fetch(`${base}/v1/timelines/${OBJECT}/markers/topic_1`, {
            method: 'PUT', headers: { Origin: 'https://openvibe.live', Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
            body: JSON.stringify({ at_ms: 1, kind: 'highlight' }),
        });
        assert.strictEqual(put.status, 201);
        assert.strictEqual(put.headers.get('access-control-allow-origin'), '*', 'authenticated cross-origin marker write is readable');
        const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
        assert.ok(/ROUTE_SCOPED_OPTIONS = \/\^\\\/api\\\/v1\\\/\(\?:frames\\\/\[\^\/\]\+\\\/search\|timelines/.test(index), 'index excludes both timeline mounts from the tenant OPTIONS handler');
    } finally { await new Promise((r) => server.close(r)); }
    console.log('timeline cors: both mounts answer preflight for reads and marker writes, CORS works without cookies, tenant preflight preserved');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
