'use strict';
// ?download on /v/:id and /c/:id (server/public/routes.js): the bytes as an attachment, so a browser saves them instead
// of playing them (OpenVibe.Video's Download menu, through Live's download-url).
// - A file on disk: Content-Disposition attachment, named after ?name with the file's extension (path, quote and
//   control characters dropped; the UTF-8 name too); without ?download nothing changes; a Range still works.
// - A copy in B2/R2: the store's own presigned URL, asked with that disposition; behind the origin shield a public
//   copy goes through its cache as playback does, and nginx is handed the disposition.
// - A crawler past its daily share of the store that charges for downloads gets a 429 with the hour to come back.
// - A virtual clip (no file of its own): its playlist remuxed into one MP4 as it is sent, with real ffmpeg over loopback;
//   a playlist that cannot be read is a 502 with nothing sent; one with a segment that cannot be read (ffmpeg skips it
//   and exits 0) is never a whole-looking file: the answer is cut, so the browser marks the download failed; the same
//   for a segment whose answer breaks off before its Content-Length (ffmpeg says only "Stream ends prematurely"),
//   and for one whose connection Media resets half way (ffmpeg says nothing): Media sees its own answer to the remux
//   was not whole and stops it; the remux's own reads carry an X-OV-Remux value that is good only while that remux runs; more than two at once
//   wait (503).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawnSync } = require('child_process');

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) { console.log('media downloads: skipped (ffmpeg not found)'); process.exit(0); }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-downloads-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.MEDIA_HLS_ENABLED = '1';
    const port = await freePort();
    process.env.PORT = String(port);   // the remux reads the clip's playlist from this service over loopback

    const ffmpeg = (...args) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' }); assert.strictEqual(r.status, 0, r.stderr); };
    const vodFile = path.join(process.env.VOD_PATH, 'vod-live-7-1.mp4');
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=duration=4', '-c:v', 'mpeg4', '-c:a', 'aac', vodFile);
    // A clip's HLS (fMP4 segments, as Media's timeline serves them) for the virtual clip's playlist.
    const hls = dir('hls');
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=duration=6:size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=duration=6', '-c:v', 'mpeg4', '-g', '10', '-c:a', 'aac',
        '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
        '-hls_segment_filename', path.join(hls, '%06d.m4s'), path.join(hls, 'index.m3u8'));
    // A longer clip (twelve 2-s segments) whose ninth segment is gone, so the first bytes are out before the hole.
    const gapHls = dir('gap-hls');
    ffmpeg('-f', 'lavfi', '-i', 'testsrc=duration=24:size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=duration=24', '-c:v', 'mpeg4', '-g', '10', '-c:a', 'aac',
        '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
        '-hls_segment_filename', path.join(gapHls, '%06d.m4s'), path.join(gapHls, 'index.m3u8'));
    const cutHls = dir('cut-hls');
    fs.renameSync(path.join(gapHls, '000008.m4s'), path.join(cutHls, '000008.m4s'));

    const config = require('../server/config');
    assert.strictEqual(config.port, port);
    config.hls.enabled = true;
    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await db.run(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, is_recording) OVERRIDING SYSTEM VALUE
                  VALUES (7, 'live', 5, 'Seven', ?, 1, 'public', 0)`, [vodFile]);
    await db.run(`INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, visibility, is_recording, storage_provider, storage_key) OVERRIDING SYSTEM VALUE
                  VALUES (8, 'live', 5, 'In the cloud', 'vod-live-8-1.mp4', 1, 'public', 0, 'b2', 'vods/vod-live-8-1.mp4')`);
    for (const [id, obj] of [[60, 'med_virtual_ok'], [61, 'med_virtual_bad'], [62, 'med_virtual_gap'], [63, 'med_virtual_cut'], [64, 'med_virtual_reset']]) {
        await db.run(`INSERT INTO clips (id, app_id, user_id, vod_id, title, status, visibility, is_public, storage_provider, object_id) OVERRIDING SYSTEM VALUE
                      VALUES (?, 'live', 5, 7, 'Virtual', 'ready', 'public', 1, 'timeline', ?)`, [id, obj]);
    }

    const vodStorage = require('../server/vod/vod-storage');
    const presigned = [];
    vodStorage.resolvePlayback = async () => ({ kind: 'redirect', url: 'https://b2.test/plain', provider: 'b2', fallbacks: [] });
    vodStorage.presignGet = async (provider, key, ttl, overrides = {}) => { presigned.push({ provider, key, ttl, ...overrides }); return 'https://b2.test/signed'; };

    const express = require('express');
    const app = express();
    // The clip's playlist and segments, as Media's /o/:id/source/ routes would answer them (only the good object).
    let held = null;
    const publicRoutes = require('../server/public/routes');
    const remuxReads = [];   // [the X-OV-Remux value, whether it was a running remux's] for each read of the good clip
    // Every read is watched as Media's HLS routes do (objects/routes.js hlsRoute).
    app.use('/o', (req, res, next) => { publicRoutes.watchRemuxRead(req, res); next(); });
    app.get('/o/med_virtual_ok/source/:name', (req, res, next) => (held ? held.push(next) : next()), (req, res) => {
        remuxReads.push([req.headers['x-ov-remux'], publicRoutes.isRemuxRead(req)]);
        const f = path.join(hls, path.basename(req.params.name));
        if (!fs.existsSync(f)) return res.status(404).end();
        res.sendFile(f);
    });
    // The longer clip with one segment gone from the store (404).
    app.get('/o/med_virtual_gap/source/:name', (req, res) => {
        const f = path.join(gapHls, path.basename(req.params.name));
        if (!fs.existsSync(f)) return res.status(404).end();
        res.sendFile(f);
    });
    // The longer clip again, whole on disk, but the ninth segment's answer breaks off halfway through its Content-Length
    // (a cloud copy whose transfer was cut, or a local file that failed while it was read).
    app.get('/o/med_virtual_cut/source/:name', (req, res) => {
        const name = path.basename(req.params.name);
        const bytes = fs.readFileSync(path.join(name === '000008.m4s' ? cutHls : gapHls, name));
        res.writeHead(200, { 'Content-Type': 'video/iso.segment', 'Content-Length': bytes.length });
        if (name !== '000008.m4s') return res.end(bytes);
        res.write(bytes.subarray(0, bytes.length >> 1), () => res.destroy());
    });
    // The longer clip once more, its ninth segment's connection reset half way: ffmpeg logs nothing and exits 0.
    app.get('/o/med_virtual_reset/source/:name', (req, res) => {
        const name = path.basename(req.params.name);
        const bytes = fs.readFileSync(path.join(name === '000008.m4s' ? cutHls : gapHls, name));
        res.writeHead(200, { 'Content-Type': 'video/iso.segment', 'Content-Length': bytes.length });
        if (name !== '000008.m4s') return res.end(bytes);
        res.write(bytes.subarray(0, bytes.length >> 1), () => res.socket.resetAndDestroy());
    });
    app.use('/', publicRoutes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    const base = `http://127.0.0.1:${port}`;
    const get = async (p, headers = {}) => { const r = await fetch(base + p, { headers, redirect: 'manual' }); return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) }; };
    const raw = { accept: 'video/*' };   // a player's request: the bytes, not the watch page

    // A file on disk.
    const plain = await get('/v/7', raw);
    assert.strictEqual(plain.status, 200);
    assert.strictEqual(plain.headers.get('content-disposition'), null, 'playback is unchanged');
    const dl = await get(`/v/7?download=1&name=${encodeURIComponent('Seven — "best"/bits')}`, raw);
    assert.strictEqual(dl.status, 200);
    assert.strictEqual(dl.headers.get('content-disposition'), 'attachment; filename="Seven _ best bits.mp4"; filename*=UTF-8\'\'Seven%20%E2%80%94%20best%20bits.mp4');
    assert.ok(dl.body.equals(fs.readFileSync(vodFile)), 'the whole file');
    const ranged = await get('/v/7?download=1', { ...raw, range: 'bytes=0-99' });
    assert.strictEqual(ranged.status, 206);
    assert.strictEqual(ranged.body.length, 100);
    assert.strictEqual(ranged.headers.get('content-disposition'), 'attachment; filename="vod-7.mp4"; filename*=UTF-8\'\'vod-7.mp4', 'no ?name: vod-<id>');
    const navigated = await get('/v/7?download=1', { accept: 'text/html', 'sec-fetch-dest': 'document' });
    assert.strictEqual(navigated.headers.get('content-disposition') !== null, true, 'a browser navigation with ?download gets the file, not the watch page');

    // A copy in the cloud: presigned with the disposition, not the plain playback URL.
    const cloud = await get('/v/8?download=1&name=Cloud', raw);
    assert.strictEqual(cloud.status, 302);
    assert.strictEqual(cloud.headers.get('location'), 'https://b2.test/signed');
    assert.deepStrictEqual(presigned.pop(), { provider: 'b2', key: 'vods/vod-live-8-1.mp4', ttl: 900, contentDisposition: 'attachment; filename="Cloud.mp4"; filename*=UTF-8\'\'Cloud.mp4' });
    const play = await get('/v/8', raw);
    assert.strictEqual(play.headers.get('location'), 'https://b2.test/plain', 'playback keeps its own URL');

    // The same copy behind the origin shield: to the edge host, and there nginx gets the bytes from its cache.
    process.env.MEDIA_SHIELD = 'b2'; process.env.MEDIA_SHIELD_HOST = 'edge.media.test';
    const real = vodStorage.presignGet;
    vodStorage.presignGet = async () => 'https://s3.us-west-004.backblazeb2.com/ov/vods/vod-live-8-1.mp4?X-Amz-Signature=1';
    const onEdge = { ...raw, 'x-media-shield-host': 'edge.media.test' };
    const toEdge = await get('/v/8?download=1&name=Cloud', raw);
    assert.deepStrictEqual([toEdge.status, toEdge.headers.get('location')], [302, 'https://edge.media.test/v/8?download=1&name=Cloud'], 'a download uses the cache too');
    const cached = await get('/v/8?download=1&name=Cloud', onEdge);
    assert.strictEqual(cached.headers.get('x-accel-redirect'), '/_media_shield/b2/ov/vods/vod-live-8-1.mp4?X-Amz-Signature=1');
    assert.strictEqual(cached.headers.get('content-disposition'), 'attachment; filename="Cloud.mp4"; filename*=UTF-8\'\'Cloud.mp4');
    assert.strictEqual((await get('/v/8', onEdge)).headers.get('content-disposition'), null, 'playback carries no disposition');

    // Crawlers: a daily share each of B2, counted where the bytes are sent, never on the hop to the edge.
    // 1.4 GB a read against the default 3 GB share of one crawler (server/vod/vod-storage.js b2CrawlerDailyGb).
    await db.run('UPDATE vods SET file_size = 1400000000 WHERE id = 8');
    const bot = { ...onEdge, 'user-agent': 'Mozilla/5.0 (compatible; ExampleBot/1.0; +https://example.test/bot)' };
    const hop = { ...raw, 'user-agent': bot['user-agent'] };
    assert.deepStrictEqual([(await get('/v/8', hop)).status, (await get('/v/8', hop)).status, (await get('/v/8', hop)).status], [302, 302, 302], 'the hop to the edge costs nothing');
    assert.deepStrictEqual([(await get('/v/8', bot)).status, (await get('/v/8', bot)).status], [200, 200]);
    const spent = await get('/v/8', bot);
    assert.strictEqual(spent.status, 429);
    assert.ok(Number(spent.headers.get('retry-after')) >= 1, 'says when to come back');
    assert.strictEqual((await get('/v/8', onEdge)).status, 200, 'people have no share');
    assert.strictEqual((await get('/v/7', hop)).status, 200, 'a file on our own disk is free for crawlers');
    vodStorage.presignGet = real; delete process.env.MEDIA_SHIELD; delete process.env.MEDIA_SHIELD_HOST;

    // A virtual clip: one MP4 remuxed from its playlist.
    const clip = await get('/c/60?download=1&name=Virtual', raw);
    assert.strictEqual(clip.status, 200, clip.body.toString().slice(0, 200));
    assert.strictEqual(clip.headers.get('content-type'), 'video/mp4');
    assert.strictEqual(clip.headers.get('content-disposition'), 'attachment; filename="Virtual.mp4"; filename*=UTF-8\'\'Virtual.mp4');
    const out = path.join(tmp, 'virtual.mp4');
    fs.writeFileSync(out, clip.body);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'compact', out], { encoding: 'utf8' }).stdout;
    assert.ok(/codec_type=video/.test(probe) && /codec_type=audio/.test(probe), probe);
    const dur = Number((/duration=([\d.]+)/.exec(probe) || [])[1]);
    assert.ok(Math.abs(dur - 6) < 0.5, `the whole clip (${dur} s)`);
    // Every read the remux made named it, and only while it ran: the same value afterwards, or a made-up one, is nobody's.
    assert.ok(remuxReads.length >= 4 && remuxReads.every(([value, ok]) => /^[0-9a-f]{32}$/.test(String(value)) && ok), JSON.stringify(remuxReads));
    assert.strictEqual(new Set(remuxReads.map(([value]) => value)).size, 1, 'one value per remux');
    assert.strictEqual(publicRoutes.isRemuxRead({ headers: { 'x-ov-remux': remuxReads[0][0] } }), false, 'not once the remux ended');
    assert.strictEqual(publicRoutes.isRemuxRead({ headers: { 'x-ov-remux': 'f'.repeat(32) } }), false);
    assert.strictEqual(publicRoutes.isRemuxRead({ headers: {} }), false);
    const bad = await get('/c/61?download=1', raw);
    assert.strictEqual(bad.status, 502, 'a playlist that cannot be read');
    assert.deepStrictEqual(JSON.parse(bad.body.toString()), { error: 'The clip could not be prepared for download' });

    // A segment that cannot be read once the first bytes are out: the connection is cut, so the browser shows the
    // download as failed; ending the answer cleanly would save a clip with a hole in it as a whole file.
    const gap = await fetch(`${base}/c/62?download=1&name=Gap`, { headers: raw, redirect: 'manual' });
    assert.strictEqual(gap.status, 200, 'the first bytes went out before the missing segment');
    assert.strictEqual(gap.headers.get('content-disposition'), 'attachment; filename="Gap.mp4"; filename*=UTF-8\'\'Gap.mp4');
    const cut = await gap.arrayBuffer().then((b) => `ended cleanly after ${b.byteLength} bytes`, (err) => err);
    assert.ok(cut instanceof Error, `a clip with a missing segment must not be saved as whole: ${cut}`);

    // A segment whose answer breaks off before its Content-Length: ffmpeg reads it as far as it came, says only "Stream
    // ends prematurely" and exits 0. The download is cut too, never saved as whole with the rest of that segment gone.
    const short = await fetch(`${base}/c/63?download=1&name=Cut`, { headers: raw, redirect: 'manual' });
    assert.strictEqual(short.status, 200, 'the first bytes went out before the broken segment');
    const shortCut = await short.arrayBuffer().then((b) => `ended cleanly after ${b.byteLength} bytes`, (err) => err);
    assert.ok(shortCut instanceof Error, `a clip with a segment cut short must not be saved as whole: ${shortCut}`);

    // A segment whose connection is reset half way: ffmpeg says nothing at all and exits 0, so only Media's own watch
    // on its answer to the remux can tell. The download is cut, never saved as whole.
    const reset = await fetch(`${base}/c/64?download=1&name=Reset`, { headers: raw, redirect: 'manual' });
    assert.strictEqual(reset.status, 200, 'the first bytes went out before the reset segment');
    const resetCut = await reset.arrayBuffer().then((b) => `ended cleanly after ${b.byteLength} bytes`, (err) => err);
    assert.ok(resetCut instanceof Error, `a clip with a segment reset half way must not be saved as whole: ${resetCut}`);

    // Two at once at most: a third waits (and the failed remuxes above gave their places back).
    held = [];
    const first = [get('/c/60?download=1', raw), get('/c/60?download=1', raw)];
    while (held.length < 2) await new Promise((r) => setTimeout(r, 20));
    const third = await get('/c/60?download=1', raw);
    assert.strictEqual(third.status, 503);
    assert.strictEqual(third.headers.get('retry-after'), '5');
    const waiting = held; held = null; waiting.forEach((next) => next());
    for (const r of await Promise.all(first)) assert.strictEqual(r.status, 200);

    server.close();
    console.log('media downloads: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
