'use strict';
// Thumbnail variants (Media Fabric F4, server/thumbnails/variants.js): GET /t/:id?w=&fmt= answers the thumbnail resized
// to a ladder width and re-encoded (WebP by default, AVIF, JPEG), made once and served from the cache after; a bad w or
// fmt is a 400; no query is the original, unchanged. The cache follows the source's modification time, drops the least
// recently used over its budget, and a busy cache gives the original (cached briefly) instead of waiting.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-variants-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.THUMBNAIL_VARIANTS_PATH = path.join(tmp, 'variants');
    const sharp = require('sharp');
    const { parse, createVariants } = require('../server/thumbnails/variants');
    const thumbs = require('../server/thumbnails/thumbnail-service');
    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failed++; console.log(`  ✗ ${name}\n    ${err.stack}`); }
    };
    // A 640×360 JPEG with some detail, like the thumbnails Media cuts.
    const jpeg = (file, color) => sharp({ create: { width: 640, height: 360, channels: 3, background: color } })
        .composite([{ input: Buffer.from('<svg width="640" height="360"><circle cx="320" cy="180" r="120" fill="#fff"/></svg>') }])
        .jpeg({ quality: 85 }).toFile(file);
    await jpeg(path.join(process.env.THUMBNAILS_PATH, 'vod-1-1.jpg'), '#3366cc');
    // A recording's thumbnail is served while its row exists (a deleted item's is not: deleted-item-thumbnails.test.js).
    // Under the test runner there is a database; run alone there is none, and the thumbnail is served as before.
    try {
        await require('../server/db/database').getDb().prepare(`INSERT INTO vods (id, app_id, file_path, file_size, duration_seconds, visibility, is_public, storage_provider)
            OVERRIDING SYSTEM VALUE VALUES (1, 'live', '/v/1.webm', 100, 60, 'public', 1, 'local') RETURNING id`).run();
    } catch { /* no database */ }
    await jpeg(path.join(process.env.THUMBNAILS_PATH, 'stream-live-1.jpg'), '#cc3333');

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        req.params = { id: decodeURIComponent(u.pathname.replace(/^\/t\//, '')) };
        req.query = Object.fromEntries(u.searchParams);
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (b) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(b)); };
        thumbs.serveThumbnail(req, res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = async (p) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`);
        return { status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), body: Buffer.from(await r.arrayBuffer()) };
    };

    await check('parse: no query is the original; w snaps up the ladder; webp by default; bad values are errors', () => {
        assert.strictEqual(parse({}), null);
        assert.deepStrictEqual(parse({ w: '480' }), { w: 480, fmt: 'webp' });
        assert.deepStrictEqual(parse({ w: '200' }), { w: 320, fmt: 'webp' });
        assert.deepStrictEqual(parse({ w: '2000', fmt: 'AVIF' }), { w: 640, fmt: 'avif' });
        assert.deepStrictEqual(parse({ fmt: 'jpeg' }), { w: 640, fmt: 'jpeg' });
        assert.ok(parse({ w: 'abc' }).error && parse({ w: '0' }).error && parse({ w: '1.5' }).error);
        assert.ok(parse({ fmt: 'gif' }).error);
    });

    await check('parse: png only at avatar sizes (w up to 96), never by default', () => {
        assert.deepStrictEqual(parse({ w: '96', fmt: 'png' }), { w: 96, fmt: 'png' });
        assert.deepStrictEqual(parse({ w: '40', fmt: 'PNG' }), { w: 64, fmt: 'png' });
        assert.ok(/96 or less/.test(parse({ w: '97', fmt: 'png' }).error), 'snaps to 160: refused');
        assert.ok(parse({ fmt: 'png' }).error, 'no w means 640: refused');
        assert.deepStrictEqual(parse({ w: '96' }), { w: 96, fmt: 'webp' }, 'webp stays the default');
    });

    await check('GET /t/:id?w=480 answers a 480 px WebP, smaller than the original, with the original\'s caching', async () => {
        const orig = await get('/t/vod-1-1.jpg');
        assert.deepStrictEqual([orig.status, orig.type, orig.cache], [200, 'image/jpeg', 'public, max-age=604800, immutable']);
        const v = await get('/t/vod-1-1.jpg?w=480');
        assert.deepStrictEqual([v.status, v.type, v.cache], [200, 'image/webp', 'public, max-age=604800, immutable']);
        const meta = await sharp(v.body).metadata();
        assert.deepStrictEqual([meta.format, meta.width, meta.height], ['webp', 480, 270]);
        assert.ok(v.body.length < orig.body.length, `${v.body.length} < ${orig.body.length}`);
        const again = await get('/t/vod-1-1.jpg?w=480');
        assert.ok(again.body.equals(v.body), 'served from the cache the second time');
        assert.strictEqual(fs.readdirSync(process.env.THUMBNAIL_VARIANTS_PATH).filter((f) => f.startsWith('vod-1-1.jpg.')).length, 1);
    });

    await check('AVIF and JPEG variants; a bad w or fmt is a 400; a live thumbnail keeps its short cache', async () => {
        const avif = await get('/t/vod-1-1.jpg?w=320&fmt=avif');
        assert.strictEqual(avif.type, 'image/avif');
        assert.strictEqual((await sharp(avif.body).metadata()).width, 320);
        const jpg = await get('/t/vod-1-1.jpg?w=160&fmt=jpeg');
        assert.deepStrictEqual([jpg.type, (await sharp(jpg.body).metadata()).width], ['image/jpeg', 160]);
        assert.strictEqual((await get('/t/vod-1-1.jpg?w=abc')).status, 400);
        assert.strictEqual((await get('/t/vod-1-1.jpg?fmt=gif')).status, 400);
        const live = await get('/t/stream-live-1.jpg?w=320');
        assert.deepStrictEqual([live.status, live.type, live.cache], [200, 'image/webp', 'public, max-age=30']);
    });

    await check('GET /t/:id?w=96&fmt=png answers lossless pixels: exactly the resized source, decodable without sharp', async () => {
        const v = await get('/t/vod-1-1.jpg?w=96&fmt=png');
        assert.deepStrictEqual([v.status, v.type, v.cache], [200, 'image/png', 'public, max-age=604800, immutable']);
        const meta = await sharp(v.body).metadata();
        assert.deepStrictEqual([meta.format, meta.width, meta.height, meta.isPalette || false], ['png', 96, 54, false]);
        const src = path.join(process.env.THUMBNAILS_PATH, 'vod-1-1.jpg');
        const want = await sharp(src).resize({ width: 96 }).removeAlpha().raw().toBuffer();
        const got = await sharp(v.body).removeAlpha().raw().toBuffer();
        assert.ok(got.equals(want), 'every pixel as decoded and resized, nothing lost to compression');
        assert.ok(v.body.length < 40 * 1024, `${v.body.length} bytes`);
        assert.strictEqual((await get('/t/vod-1-1.jpg?w=160&fmt=png')).status, 400, 'past 96 px: a 400');
    });

    await check('a png is kept to four 96 px squares whatever the height: a tall strip gets none, the original answers', async () => {
        const v = createVariants({ dir: path.join(tmp, 'png-cap'), sharp, log: { warn() {} } });
        const strip = path.join(tmp, 'strip.png');
        await sharp({ create: { width: 100, height: 2000, channels: 3, background: '#808080' } }).png().toFile(strip);
        await assert.rejects(v.get(strip, { w: 96, fmt: 'png' }), /png is past/, 'a 96 x 1920 png is not made');
        assert.strictEqual((await v.get(strip, { w: 96, fmt: 'webp' })).type, 'image/webp', 'the lossy formats are unchanged');
        // The size counts after the EXIF turn: 400 x 100 shown upright is 100 x 400, so 96 x 384 (exactly the cap) is made;
        // 401 x 100 upright is 96 x 385, refused; the same file unturned is a 96 x 24 png.
        const turned = async (w, orientation) => {
            const f = path.join(tmp, `turned-${w}-${orientation}.jpg`);
            await sharp({ create: { width: w, height: 100, channels: 3, background: '#406080' } }).jpeg().withMetadata({ orientation }).toFile(f);
            return f;
        };
        const at = await v.get(await turned(400, 6), { w: 96, fmt: 'png' });
        assert.deepStrictEqual(await sharp(at.file).metadata().then((m) => [m.width, m.height]), [96, 384]);
        await assert.rejects(v.get(await turned(401, 6), { w: 96, fmt: 'png' }), /png is past/);
        const flat = await v.get(await turned(401, 1), { w: 96, fmt: 'png' });
        assert.deepStrictEqual(await sharp(flat.file).metadata().then((m) => [m.width, m.height]), [96, 24]);
        // Through /t: the tall thumbnail's png request answers the original, briefly cached, like any unmakeable variant.
        await sharp({ create: { width: 100, height: 2000, channels: 3, background: '#808080' } }).jpeg().toFile(path.join(process.env.THUMBNAILS_PATH, 'tall-1.jpg'));
        const r = await get('/t/tall-1.jpg?w=96&fmt=png');
        assert.deepStrictEqual([r.status, r.type, r.cache], [200, 'image/jpeg', 'public, max-age=60']);
    });

    await check('a rewritten source gets a fresh variant (the key holds its modification time)', async () => {
        const src = path.join(process.env.THUMBNAILS_PATH, 'stream-live-1.jpg');
        const first = await get('/t/stream-live-1.jpg?w=320');
        await jpeg(src, '#22aa44');
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(src, later, later);
        const second = await get('/t/stream-live-1.jpg?w=320');
        assert.ok(!second.body.equals(first.body), 'the new picture, not the cached old one');
    });

    await check('the cache drops the least recently used variants over its budget', async () => {
        const vdir = path.join(tmp, 'small-cache');
        const v = createVariants({ dir: vdir, maxBytes: 9000, sharp });
        const src = path.join(process.env.THUMBNAILS_PATH, 'vod-1-1.jpg');
        await v.get(src, { w: 640, fmt: 'jpeg' });
        await v.get(src, { w: 480, fmt: 'jpeg' });
        await v.get(src, { w: 320, fmt: 'jpeg' });
        const left = fs.readdirSync(vdir);
        assert.ok(v.stats().bytes <= 9000, `cache at ${v.stats().bytes} bytes`);
        assert.ok(left.some((f) => f.endsWith('.320.jpeg')), 'the newest stays');
        assert.ok(!left.some((f) => f.endsWith('.640.jpeg')), 'the oldest went');
    });

    await check('a busy cache answers null (the route then serves the original), never an error', async () => {
        let release;
        const gate = new Promise((r) => { release = r; });
        const slow = { calls: 0 };
        const fake = () => ({ rotate() { return this; }, resize() { return this; }, webp() { return this; }, async toFile(f) { slow.calls++; await gate; fs.writeFileSync(f, 'x'); } });
        const v = createVariants({ dir: path.join(tmp, 'busy'), concurrency: 1, queueMax: 0, sharp: fake });
        const src = path.join(process.env.THUMBNAILS_PATH, 'vod-1-1.jpg');
        const first = v.get(src, { w: 320, fmt: 'webp' });
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(await v.get(src, { w: 480, fmt: 'webp' }), null, 'over the queue: null');
        release();
        assert.strictEqual((await first).type, 'image/webp');
        assert.strictEqual(slow.calls, 1);
    });

    await check('a missing thumbnail with a variant query is still the transparent pixel', async () => {
        const r = await get('/t/nope.jpg?w=320');
        assert.deepStrictEqual([r.status, r.type, r.cache], [200, 'image/jpeg', 'no-cache']);
    });

    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(failed ? `thumb-variants: ${failed} failed` : 'thumb-variants: all passed');
    process.exit(failed ? 1 : 0);
})();
