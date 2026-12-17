'use strict';

// The actual /o/:id HTTP route, a real placement decision, and a presigned read from a
// localhost-only object-store fixture. No real item assets or credentials are touched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const sharp = require('sharp');

const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#3967b5"/></svg>');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-svg-'));
    const dir = name => { const d = path.join(tmp, name); fs.mkdirSync(d); return d; };
    const hosted = new Map();
    const gets = new Map();
    const redirected = new Set();
    let followedRedirects = 0;
    const remote = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://fixture.test');
        if (u.pathname === '/unexpected-redirect') {
            followedRedirects++;
            return res.writeHead(200).end(svg);
        }
        const objectKey = decodeURIComponent(u.pathname).replace(/^\/items-fixture\//, '');
        const data = hosted.get(objectKey);
        if (req.method !== 'GET' || !data || !u.searchParams.has('X-Amz-Signature')) return res.writeHead(404).end();
        gets.set(objectKey, (gets.get(objectKey) || 0) + 1);
        if (redirected.has(objectKey)) return res.writeHead(302, { Location: '/unexpected-redirect' }).end();
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Transfer-Encoding': 'chunked' });
        return res.end(data, 'binary');
    });
    const origin = await listen(remote);
    Object.assign(process.env, {
        OBJECTS_PATH: dir('objects'), VOD_PATH: dir('vods'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbs'), MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_SIGNING_SECRET: 'inventory-fixture-signing',
        MEDIA_R2_ENDPOINT: origin, MEDIA_R2_REGION: 'us-east-1', MEDIA_R2_BUCKET: 'items-fixture',
        MEDIA_R2_ACCESS_KEY_ID: 'synthetic-access', MEDIA_R2_SECRET_ACCESS_KEY: 'synthetic-secret',
    });
    const express = require('express');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const routes = require('../server/objects/routes');
    await db.upsertApp({ app_id: 'inventory', api_key: 'inventory-key' });
    await db.upsertApp({ app_id: 'example', api_key: 'example-key' });

    const app = express();
    app.put('/api/v2/:app/objects/:id/content', ...routes.contentHandlers);
    app.use(express.json());
    app.use('/api/v2/:app/objects', routes);
    app.use('/o', routes.publicRouter);
    const server = http.createServer(app);
    const base = await listen(server);

    async function create(appId, visibility, { bytes = svg, placement = 'remote' } = {}) {
        const objects = `${base}/api/v2/${appId}/objects`;
        const auth = { Authorization: `Bearer ${appId}-key` };
        const init = await fetch(objects, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: 'asset', visibility, filename: 'drawing.svg', mime_type: 'image/svg+xml', size_bytes: bytes.length }) });
        assert.equal(init.status, 201, await init.clone().text());
        const { id } = await init.json();
        const put = await fetch(`${objects}/${id}/content`, { method: 'PUT', headers: { ...auth, 'Content-Type': 'image/svg+xml' }, body: bytes });
        assert.equal(put.status, 200, await put.clone().text());
        const ready = await fetch(`${objects}/${id}/complete`, { method: 'POST', headers: auth });
        assert.equal(ready.status, 200, await ready.clone().text());
        assert.equal((await ready.json()).lifecycle_status, 'ready');
        const copy = (await model.listLocations(id)).find(r => r.provider === 'local');
        assert.ok(copy && fs.existsSync(copy.key));
        const key = `art/${id}.svg`;
        if (placement === 'remote') {
            await model.upsertLocation(id, { provider: 'r2', key, state: 'present', size_bytes: bytes.length, verified: true });
            await model.setLocationState(copy.id, { state: 'missing', verified: false });
            fs.unlinkSync(copy.key); // the test's own temp upload, now on the fixture store only
            hosted.set(key, bytes);
        }
        return { id, key, objects, auth };
    }

    const fetchItem = (item, query = '?w=128&fmt=webp') => fetch(`${base}/o/${item.id}${query}`, { redirect: 'manual' });

    try {
        const drawing = await create('inventory', 'public');
        const [resized, parallel] = await Promise.all([fetchItem(drawing), fetchItem(drawing)]);
        if (resized.status === 302) {
            const original = await fetch(resized.headers.get('Location'), { redirect: 'manual' });
            const bytes = Buffer.from(await original.arrayBuffer());
            const decodes = await sharp(bytes).metadata().then(() => true, () => false);
            assert.fail(`remote redirect returned ${original.status} ${original.headers.get('Content-Type')}; decoder accepts original: ${decodes}`);
        }
        const pixels = Buffer.from(await resized.arrayBuffer());
        assert.equal(resized.status, 200);
        assert.equal(resized.headers.get('content-type'), 'image/webp');
        assert.equal(resized.headers.get('cache-control'), 'public, max-age=3600');
        assert.equal(resized.headers.get('access-control-allow-origin'), '*');
        assert.equal(resized.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.equal(resized.headers.get('x-content-type-options'), 'nosniff');
        assert.match(resized.headers.get('content-security-policy'), /\bsandbox\b/);
        assert.equal(resized.headers.get('location'), null, 'do not expose a remote signature when serving a variant');
        const meta = await sharp(pixels).metadata();
        assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 160, 160]);
        assert.deepEqual(Buffer.from(await parallel.arrayBuffer()), pixels, 'concurrent reads share the same derivative');
        const again = await fetchItem(drawing);
        assert.deepEqual(Buffer.from(await again.arrayBuffer()), pixels);
        assert.equal(gets.get(drawing.key), 1, 'a cached variant does not reread the store');

        // This is not a new path for raw or other tenants' assets.
        const originalPath = await fetchItem(drawing, '');
        assert.equal(originalPath.status, 302);
        const outside = await create('example', 'public');
        assert.equal((await fetchItem(outside)).status, 302);
        assert.equal(gets.get(outside.key), undefined);

        const mystery = await create('inventory', 'private');
        assert.equal((await fetchItem(mystery)).status, 404);
        const token = await fetch(`${mystery.objects}/${mystery.id}/download`, { headers: mystery.auth, redirect: 'manual' });
        const body = await token.json();
        const signed = new URL(body.url);
        assert.equal(signed.pathname, `/o/${mystery.id}`);
        const authorized = await fetchItem(mystery, `${signed.search}&w=128&fmt=webp`);
        assert.equal(authorized.status, 302);
        assert.equal(authorized.headers.get('cache-control'), 'private, max-age=0');
        assert.equal(authorized.headers.get('access-control-allow-origin'), null);
        assert.equal((await fetchItem(mystery, '?exp=1&sig=invalid&w=128&fmt=webp')).status, 404);
        assert.equal(gets.get(mystery.key), undefined, 'no private byte prefetch or cache warming');

        // A signed storage URL does not confer trust on any subsequent destination.
        const bouncing = await create('inventory', 'public');
        redirected.add(bouncing.key);
        assert.equal((await fetchItem(bouncing)).status, 302, 'preserve the original download fallback');
        assert.equal(gets.get(bouncing.key), 1, 'tried the signed placement once');
        assert.equal(followedRedirects, 0, 'server never follows a provider redirect');

        // The remote store cannot substitute a different object under a verified key.
        const wrongBytes = await create('inventory', 'public');
        hosted.set(wrongBytes.key, Buffer.concat([svg, Buffer.from(' ')]));
        assert.equal((await fetchItem(wrongBytes)).status, 302, 'an oversized chunked body is not rendered');
        hosted.set(wrongBytes.key, Buffer.from(svg.toString().replace('#3967b5', '#b53967')));
        const refused = await fetchItem(wrongBytes);
        assert.equal(refused.status, 302, 'a wrong digest is not served or cached as a derivative');
        hosted.set(wrongBytes.key, svg);
        const repaired = await fetchItem(wrongBytes);
        assert.equal(repaired.status, 200);
        assert.equal(repaired.headers.get('content-type'), 'image/webp');
        assert.equal(gets.get(wrongBytes.key), 3, 'the bad copy did not poison the derived cache');
        await repaired.arrayBuffer();

        console.log(`inventory-remote-svg: actual /o → ${meta.width}×${meta.height} ${meta.format.toUpperCase()} (${pixels.length} bytes), reused cache, private and verified-size/digest checks passed`);
    } finally {
        await close(server);
        await close(remote);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exit(1); });
