'use strict';
// Image-variant reads are origin reads too (plan new 118): GET /o/:id?w=&fmt= answered with a resized copy was left
// out of media_object_origin_hourly, so an image's demand was undercounted in the promotion score. A variant Media's
// disk sends is a 'local' miss with the variant's bytes; a variant drawn from a remote copy is that provider's miss with
// the bytes fetched, once per fetch, even when two reads ask at once; later cached reads are 'local'. A HEAD, a sandbox
// object and a refused (private, unsigned) read count nothing. The tiering gate stays off: nothing is moved here.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-origin-variant-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#3967b5"/></svg>');
    // A stub B2 holding one drawing; every signed GET is counted, and the first one answers late so two reads overlap.
    const hosted = new Map();
    let b2Gets = 0;
    const b2 = http.createServer((req, res) => {
        const key = decodeURIComponent(new URL(req.url, 'http://b2.test').pathname).replace(/^\/b2-bucket\//, '');
        const data = hosted.get(key);
        if (req.method !== 'GET' || !data) { res.writeHead(404); return res.end(); }
        b2Gets += 1;
        setTimeout(() => { res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Content-Length': data.length }); res.end(data); }, 150);
    });
    await new Promise((r) => b2.listen(0, '127.0.0.1', r));
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_B2_ENDPOINT: `http://127.0.0.1:${b2.address().port}`, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    });
    if (!globalThis.__ovMediaTestDb) process.env.MEDIA_PGLITE_DIR = dir('pglite');
    const sharp = require('sharp');
    const db = require('../server/db/database');
    await db.initDb();
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await require('../server/placement/cost-tiers').init();
    const origin = require('../server/objects/origin-reads');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-variant' });
    await db.upsertApp({ app_id: 'inventory', api_key: 'inventory-key-variant' });

    const express = require('express');
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use('/o', require('../server/objects/routes').publicRouter);
    const server = await new Promise((ok) => { const x = app.listen(0, '127.0.0.1', () => ok(x)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (p, method = 'GET') => new Promise((resolve, reject) => {
        http.request(`${base}${p}`, { method, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36' } }, (res) => {
            const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) }));
        }).on('error', reject).end();
    });
    const counts = async (id) => { await origin.flush(); return db.all('SELECT provider, misses, bytes FROM media_object_origin_hourly WHERE object_id = ? ORDER BY provider', [id]); };
    const hashOf = (b) => crypto.createHash('sha256').update(b).digest('hex');

    try {
        // ── 1. A picture with a local copy: each variant read is a local miss with the variant's bytes ──
        const png = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#3366cc' } }).png().toBuffer();
        const addLocal = async (appId, visibility = 'public') => {
            const id = await model.createObject({ app_id: appId, namespace: appId, kind: 'file', visibility, lifecycle_status: 'ready',
                mime_type: 'image/png', size_bytes: png.length, content_hash: hashOf(png), canonical_provider: 'local', metadata: { filename: 'p.png' } });
            const file = path.join(process.env.OBJECTS_PATH, appId, id);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, png);
            await model.updateObject(id, { canonical_key: file });
            await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: png.length, checksum: hashOf(png), verified: true });
            return id;
        };
        const pic = await addLocal('live');
        const first = await get(`/o/${pic}?w=160&fmt=webp`);
        const second = await get(`/o/${pic}?w=160&fmt=webp`);
        assert.deepStrictEqual([first.status, first.headers['content-type'], second.status], [200, 'image/webp', 200], 'a variant, then the cached variant');
        const vsize = first.body.length;
        assert.ok(vsize > 0 && vsize < png.length, `the variant (${vsize} B) is smaller than the original (${png.length} B)`);
        assert.strictEqual((await get(`/o/${pic}?w=160&fmt=webp`, 'HEAD')).status, 200);
        assert.deepStrictEqual(await counts(pic), [{ provider: 'local', misses: 2, bytes: 2 * vsize }], 'two variant GETs counted; a HEAD is not');
        assert.strictEqual((await get(`/o/${pic}`)).status, 200);
        assert.deepStrictEqual(await counts(pic), [{ provider: 'local', misses: 3, bytes: 2 * vsize + png.length }], 'the original read adds its own bytes');
        assert.deepStrictEqual(await origin.stats({ ids: [pic] }).then((m) => m.get(pic)), { misses: 3, bytes: 2 * vsize + png.length, usd: 0 }, 'a local copy costs $0');
        console.log(`✅ ?w= from the local copy: 2 local misses, ${2 * vsize} variant bytes; HEAD not counted; the original adds ${png.length}`);

        // A private picture asked without a signature and a sandbox picture count nothing.
        const hidden = await addLocal('live', 'private');
        assert.strictEqual((await get(`/o/${hidden}?w=160&fmt=webp`)).status, 404);
        assert.deepStrictEqual(await counts(hidden), [], 'a refused read is no miss');
        // A developer project's sandbox picture, read with a valid signature, gets its variant but is never tiered: no miss.
        const sandboxTenant = (await db.ensureProjectTenant('prj_01J8Z3Q4X5Y6Z7A8B9C0D1V4R1', 'sandbox', 0)).app_id;
        const sand = await addLocal(sandboxTenant);
        const signedSand = new URL(require('../server/objects/signing').signedDownloadUrl(sand).url);
        const sandRead = await get(`/o/${sand}${signedSand.search}&w=160&fmt=webp`);
        assert.deepStrictEqual([sandRead.status, sandRead.headers['content-type']], [200, 'image/webp'], 'the signed sandbox variant is served');
        assert.deepStrictEqual(await counts(sand), [], 'a sandbox object is never counted');
        console.log('✅ ?w= on a private (unsigned) picture: 404 and no miss; a signed sandbox picture: served, no miss');

        // ── 2. Inventory's drawing on B2 only: the read that fetched it is one B2 miss with the drawing's bytes ──
        const art = await model.createObject({ app_id: 'inventory', namespace: 'inventory', kind: 'asset', visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'image/svg+xml', size_bytes: svg.length, content_hash: hashOf(svg), canonical_provider: 'b2', canonical_key: 'art/drawing.svg', metadata: { filename: 'drawing.svg' } });
        await model.upsertLocation(art, { provider: 'b2', bucket: 'b2-bucket', key: 'art/drawing.svg', state: 'present', size_bytes: svg.length, checksum: hashOf(svg), verified: true });
        hosted.set('art/drawing.svg', svg);
        const [a, b] = await Promise.all([get(`/o/${art}?w=128&fmt=webp`), get(`/o/${art}?w=128&fmt=webp`)]);
        assert.deepStrictEqual([a.status, a.headers['content-type'], b.status, b2Gets], [200, 'image/webp', 200, 1], 'two reads at once, one B2 fetch');
        const c = await get(`/o/${art}?w=128&fmt=webp`);
        assert.deepStrictEqual([c.status, b2Gets], [200, 1], 'the cached variant does not fetch again');
        const asize = a.body.length;
        assert.deepStrictEqual(await counts(art), [{ provider: 'b2', misses: 1, bytes: svg.length }, { provider: 'local', misses: 2, bytes: 2 * asize }],
            'the fetch is one B2 miss with the bytes B2 sent; the read that waited for it and the cached read are local');
        console.log(`✅ ?w= drawn from B2: 1 B2 miss (${svg.length} B fetched) for two reads at once, then local misses for the cached variant`);
    } finally {
        server.close();
        b2.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('object-origin-variant-reads: image variants count as origin reads, once per fetch');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
