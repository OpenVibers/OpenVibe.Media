'use strict';

// Browser SDK calls to timeline routes use bearer auth with credentials omitted; both mounts answer the
// route-scoped preflight only for real endpoint/method pairs, other timeline paths stay with the tenant preflight,
// and fallthrough answers never carry wildcard CORS.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { createRoutes } = require('../server/timelines/routes');
const { isTimelinePreflight } = require('../server/timelines/preflight');
const { isClipPreflight, setClipCors } = require('../server/clip/preflight');

(async () => {
    const app = express();
    // Mirror of server/index.js: scoped clip headers before parsing; matched clip pairs skip the
    // global parser so the clip router's own parser (and problem answers) govern their bodies.
    app.use((req, res, next) => {
        if (!isClipPreflight(req.path, req.method)) return next();
        res.set('Cache-Control', 'private, no-store');
        setClipCors(req, res);
        next();
    });
    app.use(express.json({ limit: '4kb', type: (req) => !isClipPreflight(req.path, req.method) && Boolean(req.is('application/json')) }));
    // Same route-scoped OPTIONS exclusion the server mounts before the tenant API preflight.
    app.options(['/api/v1/:app/*', '/api/v2/:app/*'], (req, res, next) => {
        if (isTimelinePreflight(req.path, req.get('Access-Control-Request-Method')) || isClipPreflight(req.path, req.get('Access-Control-Request-Method'))) return next();
        res.set('X-Tenant-Options', '1');
        res.sendStatus(204);
    });
    // Tenant GET handlers mounted before the timeline router take precedence for their route names.
    for (const name of ['stats', 'views', 'watch', 'vods', 'recordings']) {
        app.get(`/api/v1/:app/${name}`, (req, res) => res.set('X-Tenant-Get', name).json({ app: req.params.app, tenant: name }));
    }
    // Nested tenant recording reads under the same app alias overlap timeline subpaths when the key is a timeline suffix.
    app.get('/api/v1/:app/recordings/:key', (req, res) => res.set('X-Tenant-Get', `recordings:${req.params.key}`)
        .json({ app: req.params.app, tenant: `recordings:${req.params.key}` }));
    app.get('/api/v1/:app/recordings/object/:id', (req, res) => res.set('X-Tenant-Get', `recording-object:${req.params.id}`)
        .json({ app: req.params.app, tenant: `recording-object:${req.params.id}` }));
    const service = {
        snapshot: async (id) => ({ object_id: id }),
        view: async () => ({ growing: false }), manifest: () => '#EXTM3U\n', storyboard: async () => 'WEBVTT\n',
        markerAuthenticate: async () => ({ type: 'user', subject: 'usr_x', key: 'usr_x' }),
        setMarker: async (id, markerId, marker) => ({ marker: { id: markerId, at_ms: marker.at_ms, kind: marker.kind }, created: true, revision: 2 }),
        removeMarker: async (id, markerId) => ({ marker_id: markerId, removed: true, revision: 3 }),
    };
    const AUTH = ['Bearer', 'x'].join(' ');
    const IDEM = ['clip', 'test', '1234'].join('-');
    const clip = {
        create: async ({ body }) => ({ object_id: body.object_id, from_ms: body.from_ms, to_ms: body.to_ms, clip_object_id: OBJECT, actual: null, clip: { id: 7, status: 'processing' } }),
        read: async ({ clipObjectId }) => ({ object_id: OBJECT, from_ms: 0, to_ms: 1000, clip_object_id: clipObjectId, actual: null, clip: { id: 7, status: 'processing' } }),
    };
    service.clipAuthenticate = async () => ({ type: 'service', subject: 'svc_x' });
    app.use(createRoutes({ service, clip }));
    // Tenant clips behind the canonical router (index.js mounts /api/v1/:app/clips after timelines):
    // non-canonical segments under the clips alias belong to it, never to the canonical read.
    app.get(['/api/v1/:app/files', '/api/v1/:app/assets'], (req, res) => res.set('X-Tenant-Clips', req.path.split('/').at(-1)).json({ tenantClips: req.path.split('/').at(-1) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const EPOCH = 'e' + 'a'.repeat(32);
    const preflight = (pathname, method, headers = 'authorization,content-type,traceparent,x-openvibe-request-id') => fetch(base + pathname, {
        method: 'OPTIONS', headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers },
    });
    try {
        const endpoints = [
            [`/${OBJECT}`, 'GET', ['GET', 'HEAD']],
            [`/${OBJECT}/hls.m3u8`, 'GET', ['GET', 'HEAD']],
            [`/${OBJECT}/storyboard.vtt`, 'GET', ['GET', 'HEAD']],
            [`/${OBJECT}/sprite.jpg`, 'GET', ['GET', 'HEAD']],
            [`/${OBJECT}/asset/${EPOCH}/init.mp4`, 'GET', ['GET', 'HEAD']],
            [`/${OBJECT}/markers/topic_1`, 'PUT', ['PUT', 'DELETE']],
            [`/${OBJECT}/markers/topic_1`, 'DELETE', ['PUT', 'DELETE']],
        ];
        for (const basePath of ['/v1/timelines', '/api/v1/timelines']) {
            for (const [suffix, method, allowed] of endpoints) {
                const r = await preflight(basePath + suffix, method);
                assert.strictEqual(r.status, 204, `${method} ${basePath}${suffix} preflight status`);
                assert.strictEqual(r.headers.get('x-tenant-options'), null, 'tenant OPTIONS middleware must not intercept timeline routes');
                assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
                assert.match(r.headers.get('access-control-allow-methods') || '', new RegExp(method));
                for (const allow of allowed) assert.match(r.headers.get('allow') || '', new RegExp(allow));
                assert.match(r.headers.get('access-control-allow-headers') || '', /Authorization/i);
                assert.match(r.headers.get('access-control-allow-headers') || '', /X-OpenVibe-Request-Id/i);
                assert.match(r.headers.get('cache-control') || '', /private, no-store/);
            }
        }
        // Paths outside the real timeline endpoint/method pairs stay with the ordinary tenant preflight.
        for (const [pathname, method] of [
            [`/api/v1/timelines/${OBJECT}/not-a-route`, 'GET'],
            [`/api/v1/timelines/${OBJECT}/events`, 'GET'],
            [`/api/v1/timelines/${OBJECT}`, 'POST'],
            [`/api/v1/timelines/${OBJECT}/markers/topic_1`, 'GET'],
        ]) {
            const r = await preflight(pathname, method);
            assert.strictEqual(r.status, 204, `${pathname} OPTIONS status`);
            assert.strictEqual(r.headers.get('x-tenant-options'), '1', `${method} ${pathname} goes through tenant preflight`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, 'tenant preflight does not get the timeline wildcard');
        }
        // Route-overlap regression: /api/v1/timelines/<tenant route> GET is owned by the tenant route mounted
        // before timelines, so its preflight must stay tenant-owned and its GET must hit the tenant handler.
        for (const name of ['stats', 'views', 'watch', 'vods', 'recordings']) {
            const r = await preflight(`/api/v1/timelines/${name}`, 'GET');
            assert.strictEqual(r.status, 204, `${name} tenant OPTIONS status`);
            assert.strictEqual(r.headers.get('x-tenant-options'), '1', `/api/v1/timelines/${name} OPTIONS stays with the tenant preflight`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, `${name} tenant preflight keeps tenant CORS handling`);
            assert.strictEqual(r.headers.get('access-control-max-age'), null, `${name} tenant preflight is not answered by timeline preflight`);
            const got = await fetch(`${base}/api/v1/timelines/${name}`);
            assert.strictEqual(got.status, 200, `${name} tenant GET answers`);
            assert.strictEqual(got.headers.get('x-tenant-get'), name, `${name} tenant GET takes precedence over the timeline snapshot route`);
            assert.strictEqual((await got.clone().json()).tenant, name);
        }
        // Nested tenant recording reads under the alias are not timeline subpaths even when the recording key
        // looks like a timeline suffix.
        for (const [pathname, expected] of [
            ['/api/v1/timelines/recordings/sprite.jpg', 'recordings:sprite.jpg'],
            ['/api/v1/timelines/recordings/storyboard.vtt', 'recordings:storyboard.vtt'],
            ['/api/v1/timelines/recordings/hls.m3u8', 'recordings:hls.m3u8'],
            [`/api/v1/timelines/recordings/object/${OBJECT}`, `recording-object:${OBJECT}`],
        ]) {
            const r = await preflight(pathname, 'GET');
            assert.strictEqual(r.status, 204, `${pathname} tenant OPTIONS status`);
            assert.strictEqual(r.headers.get('x-tenant-options'), '1', `${pathname} OPTIONS stays with the tenant preflight`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, `${pathname} keeps tenant CORS handling`);
            assert.strictEqual(r.headers.get('access-control-max-age'), null, `${pathname} is not answered by timeline preflight`);
            const got = await fetch(`${base}${pathname}`);
            assert.strictEqual(got.status, 200, `${pathname} tenant GET answers`);
            assert.strictEqual(got.headers.get('x-tenant-get'), expected, `${pathname} tenant GET takes precedence`);
        }
        // Valid Live aliases still match timeline endpoints on both mounts, including aliases whose colon arrives
        // percent-encoded (the route params are decoded while req.path stays encoded).
        for (const alias of ['live:123', 'stream:456', '789']) {
            const r = await preflight(`/v1/timelines/${alias}/storyboard.vtt`, 'GET');
            assert.strictEqual(r.status, 204, `${alias} timeline preflight`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        }
        const encodedAliasEndpoints = [
            ['', 'GET', ['GET', 'HEAD']],
            ['/hls.m3u8', 'GET', ['GET', 'HEAD']],
            ['/storyboard.vtt', 'GET', ['GET', 'HEAD']],
            ['/sprite.jpg', 'GET', ['GET', 'HEAD']],
            [`/asset/${EPOCH}/init.mp4`, 'GET', ['GET', 'HEAD']],
            ['/markers/topic_1', 'PUT', ['PUT', 'DELETE']],
            ['/markers/topic_1', 'DELETE', ['PUT', 'DELETE']],
        ];
        for (const basePath of ['/v1/timelines', '/api/v1/timelines']) {
            for (const alias of ['live%3A123', 'stream%3A456', 'live%3a123']) {
                for (const [suffix, method, allowed] of encodedAliasEndpoints) {
                    const r = await preflight(`${basePath}/${alias}${suffix}`, method);
                    assert.strictEqual(r.status, 204, `${method} ${basePath}/${alias}${suffix} URL-encoded alias preflight status`);
                    assert.strictEqual(r.headers.get('x-tenant-options'), null, `${basePath}/${alias}${suffix} URL-encoded alias must not be intercepted by tenant OPTIONS`);
                    assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', `${basePath}/${alias}${suffix} URL-encoded alias gets timeline wildcard CORS`);
                    for (const allow of allowed) assert.match(r.headers.get('allow') || '', new RegExp(allow));
                }
            }
        }
        // Malformed or double-encoded alias prefixes still belong to the tenant preflight (no timeline wildcard).
        for (const invalid of ['live%3A', 'stream%3Aabc', 'live%3A0', 'live%253A12']) {
            const r = await preflight(`/api/v1/timelines/${invalid}`, 'GET');
            assert.strictEqual(r.status, 204, `${invalid} tenant OPTIONS status`);
            assert.strictEqual(r.headers.get('x-tenant-options'), '1', `${invalid} stays with the tenant preflight`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, `${invalid} gets no timeline wildcard CORS`);
        }
        for (const invalid of ['not-an-object', 'recordings', 'stats']) {
            const r = await preflight(`/v1/timelines/${invalid}`, 'GET');
            assert.notStrictEqual(r.status, 204, `${invalid} is not a valid timeline object id`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, `${invalid} gets no timeline wildcard CORS`);
        }
        const other = await fetch(base + '/api/v1/other/thing', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
        assert.strictEqual(other.headers.get('x-tenant-options'), '1', 'other tenant routes keep the existing preflight');
        // The non-API mount has no tenant handler: invalid endpoint/method pairs fall through without wildcard CORS.
        for (const [pathname, method] of [
            [`/v1/timelines/${OBJECT}/not-a-route`, 'GET'],
            [`/v1/timelines/${OBJECT}`, 'POST'],
            [`/v1/timelines/${OBJECT}/markers/topic_1`, 'GET'],
        ]) {
            const r = await preflight(pathname, method);
            assert.notStrictEqual(r.status, 204, `${pathname} ${method} invalid pair is not answered by route-scoped preflight`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, `${method} ${pathname} gets no wildcard CORS`);
            assert.strictEqual(r.headers.get('access-control-max-age'), null, `${method} ${pathname} gets no preflight cache`);
        }
        // A non-OPTIONS fallthrough response must not inherit wildcard CORS either.
        for (const pathname of [`/v1/timelines/${OBJECT}/not-a-route`, `/api/v1/timelines/${OBJECT}/not-a-route`]) {
            const r = await fetch(base + pathname, { headers: { Origin: 'https://openvibe.live' } });
            assert.strictEqual(r.status, 404, `${pathname} is a 404`);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), null, 'fallthrough response has no wildcard CORS');
        }
        // Matched reads and writes still reflect CORS for cross-origin browser SDK calls without cookies.
        const read = await fetch(`${base}/v1/timelines/${OBJECT}`, { headers: { Origin: 'https://openvibe.live' } });
        assert.strictEqual(read.status, 200);
        assert.strictEqual(read.headers.get('access-control-allow-origin'), '*', 'matched timeline read is readable cross-origin');
        const put = await fetch(`${base}/v1/timelines/${OBJECT}/markers/topic_1`, {
            method: 'PUT', headers: { Origin: 'https://openvibe.live', Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
            body: JSON.stringify({ at_ms: 1, kind: 'highlight' }),
        });
        assert.strictEqual(put.status, 201);
        assert.strictEqual(put.headers.get('access-control-allow-origin'), '*', 'authenticated cross-origin marker write is readable');
        // Clip create/read pairs answer route-scoped preflight on both mounts (review SDK#390 (1)):
        // browser SDK clip calls are cross-origin; Idempotency-Key must survive the preflight.
        for (const basePath of ['/v1/clips', '/api/v1/clips']) {
            const created = await preflight(basePath, 'POST', 'authorization,content-type,idempotency-key');
            assert.strictEqual(created.status, 204, `POST ${basePath} clip preflight status`);
            assert.strictEqual(created.headers.get('x-tenant-options'), null, 'tenant OPTIONS must not intercept clip create');
            assert.strictEqual(created.headers.get('access-control-allow-origin'), '*');
            assert.match(created.headers.get('access-control-allow-headers') || '', /Idempotency-Key/i);
            assert.match(created.headers.get('access-control-allow-headers') || '', /traceparent/i, 'clip preflight allows traceparent');
            assert.match(created.headers.get('access-control-allow-headers') || '', /x-openvibe-request-id/i, 'clip preflight allows the SDK request id');
            const readClip = await preflight(`${basePath}/${OBJECT}`, 'GET');
            assert.strictEqual(readClip.status, 204, `GET ${basePath}/:id clip preflight status`);
            assert.strictEqual(readClip.headers.get('x-tenant-options'), null, 'tenant OPTIONS must not intercept clip read');
            assert.strictEqual(readClip.headers.get('access-control-allow-origin'), '*');
        }
        const tenantClip = await preflight(`/api/v1/clips/${OBJECT}`, 'POST');
        assert.strictEqual(tenantClip.headers.get('x-tenant-options'), '1', 'POST to a clip object is not a clip endpoint pair');
        assert.strictEqual(tenantClip.headers.get('access-control-allow-origin'), null, 'non-pair clip methods keep tenant CORS handling');
        const createdRes = await fetch(`${base}/v1/clips`, { method: 'POST', headers: { Origin: 'https://openvibe.live', Authorization: AUTH, 'Content-Type': 'application/json', ['Idempotency-Key']: IDEM }, body: JSON.stringify({ object_id: OBJECT, from_ms: 0, to_ms: 1000 }) });
        assert.strictEqual(createdRes.status, 202);
        assert.strictEqual(createdRes.headers.get('access-control-allow-origin'), '*', 'clip create is readable cross-origin');
        assert.strictEqual(createdRes.headers.get('access-control-expose-headers'), 'Location, Retry-After, X-OpenVibe-Request-Id', 'clip create exposes main\'s clip response metadata: the 202 Location, the 429 back-off and the request id');
        assert.strictEqual(createdRes.headers.get('access-control-allow-credentials'), null, 'clip CORS never allows credentials');
        const withCookie = await fetch(`${base}/v1/clips`, { method: 'POST', headers: { Origin: 'https://openvibe.live', Cookie: 'session=x', Authorization: AUTH, 'Content-Type': 'application/json', ['Idempotency-Key']: IDEM }, body: JSON.stringify({ object_id: OBJECT, from_ms: 0, to_ms: 1000 }) });
        assert.strictEqual(withCookie.headers.get('access-control-allow-origin'), null, 'credentialed clip calls get no wildcard CORS');
        assert.strictEqual(withCookie.headers.get('access-control-expose-headers'), null, 'credentialed clip calls get no exposed headers');
        const readRes = await fetch(`${base}/api/v1/clips/${OBJECT}`, { headers: { Origin: 'https://openvibe.live' } });
        assert.strictEqual(readRes.status, 200);
        assert.strictEqual(readRes.headers.get('access-control-allow-origin'), '*', 'clip read is readable cross-origin');
        // Malformed and oversized bodies on matched clip pairs are problem answers carrying the scoped
        // headers, on both mounts (review #762 (1)) — never an opaque parser 400 without CORS.
        for (const basePath of ['/v1/clips', '/api/v1/clips']) {
            const bad = await fetch(base + basePath, { method: 'POST', headers: { Origin: 'https://openvibe.live', Authorization: AUTH, 'Content-Type': 'application/json', ['Idempotency-Key']: IDEM }, body: '{"object_id":' });
            assert.strictEqual(bad.status, 400, `${basePath} malformed JSON status`);
            assert.strictEqual(bad.headers.get('access-control-allow-origin'), '*', `${basePath} malformed JSON carries scoped CORS`);
            assert.strictEqual(bad.headers.get('cache-control'), 'private, no-store', `${basePath} malformed JSON is no-store`);
            const big = await fetch(base + basePath, { method: 'POST', headers: { Origin: 'https://openvibe.live', Authorization: AUTH, 'Content-Type': 'application/json', ['Idempotency-Key']: IDEM }, body: JSON.stringify({ object_id: OBJECT, from_ms: 0, to_ms: 1000, pad: 'x'.repeat(6000) }) });
            assert.strictEqual(big.status, 413, `${basePath} oversized body status`);
            assert.strictEqual(big.headers.get('access-control-allow-origin'), '*', `${basePath} oversized carries scoped CORS`);
            assert.strictEqual(big.headers.get('cache-control'), 'private, no-store', `${basePath} oversized is no-store`);
        }
        // Actual GET agrees with OPTIONS on canonical IDs (review #762 (2)): non-canonical segments
        // fall through to the tenant clips handler behind the canonical router, with no wildcard.
        for (const key of ['files', 'assets']) {
            const fallen = await fetch(`${base}/api/v1/clips/${key}`, { headers: { Origin: 'https://openvibe.live' } });
            assert.strictEqual(fallen.headers.get('x-tenant-clips'), key, `${key} stays tenant-owned`);
            assert.strictEqual(fallen.headers.get('access-control-allow-origin'), null, `${key} gets no canonical wildcard CORS`);
        }
        // Full SDK header contract (review #762 (3)): both trace headers ride real calls on both mounts.
        for (const basePath of ['/v1/clips', '/api/v1/clips']) {
            const traced = await fetch(base + basePath, { method: 'POST', headers: { Origin: 'https://openvibe.live', Authorization: AUTH, 'Content-Type': 'application/json', ['Idempotency-Key']: IDEM, traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', ['X-OpenVibe-Request-Id']: 'req_test_1' }, body: JSON.stringify({ object_id: OBJECT, from_ms: 0, to_ms: 1000 }) });
            assert.strictEqual(traced.status, 202, `${basePath} create with both trace headers`);
            assert.strictEqual(traced.headers.get('access-control-allow-origin'), '*');
            const tracedRead = await fetch(`${base}${basePath}/${OBJECT}`, { headers: { Origin: 'https://openvibe.live', Authorization: AUTH, traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', ['X-OpenVibe-Request-Id']: 'req_test_1' } });
            assert.strictEqual(tracedRead.status, 200, `${basePath} read with both trace headers`);
            assert.strictEqual(tracedRead.headers.get('access-control-allow-origin'), '*');
        }
        const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
        assert.ok(index.includes("isTimelinePreflight(req.path, req.get('Access-Control-Request-Method'))"), 'index excludes only real timeline endpoint/method pairs from the tenant OPTIONS handler');
        assert.ok(index.includes("isClipPreflight(req.path, req.get('Access-Control-Request-Method'))"), 'index excludes clip endpoint pairs too');
        assert.ok(index.includes('clipPair(req.path, req.method)'), 'index sets scoped clip headers before parsing and skips the global parser for clip pairs');
        assert.ok(index.includes("app.use(express.json({ limit: '2mb', type: (req) => !clipPair(req.path, req.method) && Boolean(req.is('application/json')) }));"), 'the global parser stays one directly mounted express.json() whose type test skips clip pairs');
    } finally { await new Promise((r) => server.close(r)); }
    console.log('timeline cors: both mounts answer preflight for real timeline endpoint/method pairs, other paths stay tenant-owned, fallthrough has no wildcard CORS');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
