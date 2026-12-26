'use strict';
// The fixture publishes complete JPEGs with the same atomic rename as the live signer.
// All requests use the mounted thumbnail routes; no signer or provider is contacted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-thumb-revision-'));
    const dir = path.join(tmp, 'thumb');
    const cache = path.join(tmp, 'variants');
    Object.assign(process.env, {
        THUMBNAILS_PATH: dir, THUMBNAIL_VARIANTS_PATH: cache, VOD_PATH: tmp, CLIPS_PATH: tmp,
        FILES_PATH: tmp, OBJECTS_PATH: tmp, PASTES_PATH: tmp, MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const sharp = require('sharp');
    const [small, large] = await Promise.all([[30, 20, '#ae2938'], [640, 360, '#28c343']].map(([width, height, background]) =>
        sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer()));
    assert.ok(large.length > small.length * 2);
    let beforeDecode;
    const sharpKey = require.resolve('sharp');
    require.cache[sharpKey].exports = Object.assign((...args) => {
        const action = beforeDecode;
        beforeDecode = null;
        if (action) action();
        return sharp(...args);
    }, sharp);
    // Prevent the background signer from using any real identity; the test explicitly runs its file replacement.
    require('../server/c2pa/sign').signJpegFile = async () => ({ signed: false });
    const db = require('../server/db/database');
    const express = require('express');
    let atHeaders;
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const writeHead = res.writeHead;
        res.writeHead = function (code, ...args) {
            if (code === 200 && req.path.startsWith('/t/') && atHeaders) {
                const action = atHeaders;
                atHeaders = null;
                action();
            }
            return writeHead.call(this, code, ...args);
        };
        next();
    });
    app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
    app.use(require('../server/public/routes'));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    await db.upsertApp({ app_id: 'live', api_key: 'fixture-revision-read' });
    const get = async (url, method = 'GET') => {
        const r = await fetch(origin + url, { method, signal: AbortSignal.timeout(5000) });
        return { status: r.status, length: Number(r.headers.get('content-length')), type: r.headers.get('content-type'),
            cache: r.headers.get('cache-control'), robots: r.headers.get('x-robots-tag'), bytes: Buffer.from(await r.arrayBuffer()) };
    };
    const time = new Date('2026-02-03T04:05:06Z');
    const post = async (id, bytes) => {
        const r = await fetch(origin + '/api/v1/live/thumbnails/live/' + id, { method: 'POST',
            headers: { Authorization: 'Bearer fixture-revision-read', 'Content-Type': 'application/json' },
            body: JSON.stringify({ image: bytes.toString('base64') }) });
        assert.equal(r.status, 200);
        const { url } = await r.json();
        fs.utimesSync(path.join(dir, path.basename(url)), time, time);
        return url;
    };
    const replace = (url, bytes) => {
        const stage = path.join(dir, '.completed-fixture-jpeg');
        fs.writeFileSync(stage, bytes);
        fs.utimesSync(stage, time, time);
        fs.renameSync(stage, path.join(dir, path.basename(url)));
    };
    const checkOriginal = (r, expect, method, cacheControl) => {
        assert.deepEqual([r.status, r.type, r.length, r.cache, r.robots], [200, 'image/jpeg', expect.length, cacheControl, 'noindex']);
        assert.deepEqual(r.bytes, method === 'GET' ? expect : Buffer.alloc(0));
    };
    const variant = '?w=96';
    const color = async (bytes) => {
        const meta = await sharp(bytes).metadata();
        assert.equal(meta.format, 'webp');
        const [r, g] = await sharp(bytes).raw().toBuffer();
        return r > g ? 'red' : 'green';
    };
    const errors = [];
    const check = async (label, fn) => {
        try { await fn(); console.log('PASS', label); }
        catch (err) { errors.push(label); console.error('FAIL', label, err); }
        finally { beforeDecode = null; atHeaders = null; }
    };
    try {
        for (const [i, first, second, firstColor, secondColor] of [[0, small, large, 'red', 'green'], [1, large, small, 'green', 'red']]) {
            for (const method of ['GET', 'HEAD']) {
                await check(`pinned original ${i} ${method}`, async () => {
                    const url = await post(`original${i}${method}`, first);
                    atHeaders = () => replace(url, second);
                    checkOriginal(await get(url, method), first, method, 'public, max-age=30');
                    assert.equal(atHeaders, null);
                    checkOriginal(await get(url), second, 'GET', 'public, max-age=30');
                });
                await check(`variant failure falls back to the pinned original ${i} ${method}`, async () => {
                    const url = await post(`fallback${i}${method}`, first);
                    beforeDecode = () => { replace(url, second); throw new Error('fixture conversion unavailable'); };
                    checkOriginal(await get(url + variant, method), first, method, 'public, max-age=60');
                    assert.equal(beforeDecode, null);
                    checkOriginal(await get(url), second, 'GET', 'public, max-age=30');
                });
                await check(`variant input and cache key agree across same-time replacement ${i} ${method}`, async () => {
                    const url = await post(`variant${i}${method}`, first);
                    beforeDecode = () => replace(url, second);
                    const prior = await get(url + variant, method);
                    assert.equal(beforeDecode, null);
                    assert.deepEqual([prior.status, prior.type, prior.cache, prior.robots], [200, 'image/webp', 'public, max-age=30', 'noindex']);
                    if (method === 'GET') {
                        assert.equal(prior.bytes.length, prior.length);
                        assert.equal(await color(prior.bytes), firstColor);
                    } else {
                        const firstExpected = await sharp(first).resize({ width: 96, withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
                        assert.equal(prior.length, firstExpected.length);
                        assert.equal(prior.bytes.length, 0);
                    }
                    const current = await get(url + variant);
                    assert.equal(current.length, current.bytes.length);
                    assert.equal(await color(current.bytes), secondColor);
                    assert.deepEqual((await get(url + variant)).bytes, current.bytes, 'warm variant stays current');
                });
            }
        }
        await check('eviction after variant headers does not interrupt the response', async () => {
            const url = await post('eviction', small);
            const warm = await get(url + variant);
            atHeaders = () => {
                const files = fs.readdirSync(cache).filter(f => f.startsWith(path.basename(url) + '.'));
                assert.equal(files.length, 1);
                fs.unlinkSync(path.join(cache, files[0]));
            };
            assert.deepEqual(await get(url + variant), warm);
            assert.deepEqual(await get(url + variant), warm, 'variant rebuilds after eviction');
        });
        assert.deepEqual(errors, []);
    } finally {
        beforeDecode = null;
        atHeaders = null;
        require.cache[sharpKey].exports = sharp;
        server.closeAllConnections();
        await new Promise(r => server.close(r));
        await db.close();
        await globalThis.__ovMediaTestDbClose?.();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
