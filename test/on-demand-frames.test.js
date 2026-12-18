'use strict';
/**
 * On-demand WebP frame evidence for completed Media video objects (plan-frames §3, docs/frames.md):
 *   GET /v1/frames/:objectId?at_ms=N, /image, /assets/:leaf
 * Rebuilds one frame at the requested elapsed object time, validates media.frames-at-result@1, serves WebP bytes,
 * caches by object/source generation, rechecks current access and source policy, and preserves retained frames.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const jwt = require('jsonwebtoken');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
        console.log('on-demand frames: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-frames-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const video = path.join(process.env.VOD_PATH, 'clip.mp4');
    fs.copyFileSync(path.join(__dirname, 'fixtures/live-timeline/synthetic-cmaf.mp4'), video);

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const auth = require('../server/auth');
    const contracts = require('openvibe-contracts');
    const sharp = require('sharp');
    const { createRoutes } = require('../server/frames/routes');
    const { createFrameService } = require('../server/frames/service');
    const realDerive = require('../server/jobs/derive');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const now = Math.floor(Date.now() / 1000);
    const ownerToken = jwt.sign({ iss: 'https://openvibe.network', sub: 7, subject_id: OWNER, aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600 }, keys.privateKey, { algorithm: 'RS256' });

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (title, visibility) => {
        const r = await db.createVod({ app_id: 'live', title, user_id: 7, file_path: video, file_size: fs.statSync(video).size, duration_seconds: 9, visibility });
        const id = Number(r.lastInsertRowid);
        const obj = await model.getObjectByLegacyRef(`legacy:live:vod:${id}`);
        assert.ok(obj && obj.lifecycle_status === 'ready', 'the fixture VOD projects a ready object');
        return { rowId: id, objId: obj.id };
    };
    const pub = await mk('Public frames', 'public');
    const priv = await mk('Private frames', 'private');
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, priv.objId]);

    const app = require('express')();
    app.use(createRoutes());
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = async (p, headers = {}) => {
        const res = await fetch(base + p, { headers });
        const buf = Buffer.from(await res.arrayBuffer());
        let body = null; try { body = JSON.parse(buf.toString('utf8')); } catch { /* bytes */ }
        return { status: res.status, headers: res.headers, body, buf, text: buf.toString('utf8') };
    };
    try {
        let r = await request(`/v1/frames/${pub.objId}?at_ms=2000`);
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(contracts.validate('media.frames-at-result@1', r.body).valid, true, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.object_id, r.body.at_ms], [pub.objId, 2000]);
        assert.strictEqual(r.body.frame.mime, 'image/webp');
        assert.strictEqual(r.body.frame.source, 'vod_rebuilt');
        assert.deepStrictEqual(r.body.frame.reasons, ['rebuilt']);
        assert.ok(r.body.frame.width > 0 && r.body.frame.width <= 640 && r.body.frame.height > 0 && r.body.frame.height <= 640);
        assert.match(r.body.frame.url, new RegExp(`^/v1/frames/${pub.objId}/assets/f[a-f0-9]{12}-[a-f0-9]{32}\\.webp$`));
        const jsonUrl = r.body.frame.url;

        const img = await request(jsonUrl);
        assert.strictEqual(img.status, 200, img.text.slice(0, 200));
        assert.match(img.headers.get('content-type') || '', /^image\/webp/);
        assert.deepStrictEqual(img.buf.subarray(0, 4).toString('latin1'), 'RIFF');
        assert.strictEqual(img.buf.subarray(8, 12).toString('latin1'), 'WEBP');
        const meta = await sharp(img.buf).metadata();
        assert.strictEqual(meta.format, 'webp');
        assert.strictEqual(meta.width, r.body.frame.width);
        assert.strictEqual(meta.height, r.body.frame.height);

        const imageEnd = await request(`/v1/frames/${pub.objId}/image?at_ms=2000`);
        assert.strictEqual(imageEnd.status, 200);
        assert.match(imageEnd.headers.get('content-type') || '', /^image\/webp/);
        assert.ok(imageEnd.buf.equals(img.buf), 'the image route serves the same rebuilt frame');
        const second = await request(`/api/v1/frames/${pub.objId}?at_ms=2000`);
        assert.strictEqual(second.status, 200);
        assert.strictEqual(second.body.frame.url, jsonUrl, 'the same object/time/source generation reuses the cached asset');
        assert.strictEqual(second.body.frame.id, r.body.frame.id);

        // Format negotiation: JPEG and AVIF are separate cached variants of the same authorized frame.
        {
            const jpeg = await request(`/v1/frames/${pub.objId}?at_ms=2500&format=jpeg`);
            assert.strictEqual(jpeg.status, 200, jpeg.text.slice(0, 300));
            assert.strictEqual(contracts.validate('media.frames-at-result@1', jpeg.body).valid, true, JSON.stringify(jpeg.body));
            assert.strictEqual(jpeg.body.frame.mime, 'image/jpeg');
            assert.match(jpeg.body.frame.url, new RegExp(`^/v1/frames/${pub.objId}/assets/f[a-f0-9]{12}-[a-f0-9]{32}\\.jpg$`));
            const jpegBytes = await request(jpeg.body.frame.url);
            assert.strictEqual(jpegBytes.status, 200);
            assert.match(jpegBytes.headers.get('content-type') || '', /^image\/jpeg/);
            assert.strictEqual((await sharp(jpegBytes.buf).metadata()).format, 'jpeg');
            const jpegImage = await request(`/v1/frames/${pub.objId}/image?at_ms=2500&format=jpeg`);
            assert.strictEqual(jpegImage.status, 200);
            assert.match(jpegImage.headers.get('content-type') || '', /^image\/jpeg/);
            assert.ok(jpegImage.buf.equals(jpegBytes.buf), 'the image route serves the same cached JPEG variant');
            assert.strictEqual((await request(`/v1/frames/${pub.objId}?at_ms=2500&format=jpeg`)).body.frame.url, jpeg.body.frame.url, 'JPEG variants are cached by object/time/generation/format');
            assert.notStrictEqual(jpeg.body.frame.url, jsonUrl, 'JPEG is a separate cache variant from WebP');

            const avif = await request(`/v1/frames/${pub.objId}?at_ms=2500&format=avif`);
            assert.strictEqual(avif.status, 200, avif.text.slice(0, 300));
            assert.strictEqual(contracts.validate('media.frames-at-result@1', avif.body).valid, true, JSON.stringify(avif.body));
            assert.strictEqual(avif.body.frame.mime, 'image/avif');
            assert.match(avif.body.frame.url, new RegExp(`^/v1/frames/${pub.objId}/assets/f[a-f0-9]{12}-[a-f0-9]{32}\\.avif$`));
            const avifBytes = await request(avif.body.frame.url);
            assert.strictEqual(avifBytes.status, 200);
            assert.match(avifBytes.headers.get('content-type') || '', /^image\/avif/);
            assert.strictEqual((await sharp(avifBytes.buf).metadata()).format, 'heif');

            const jpgAlias = await request(`/v1/frames/${pub.objId}/image?at_ms=2500&format=jpg`);
            assert.strictEqual(jpgAlias.status, 200);
            assert.ok(jpgAlias.buf.equals(jpegBytes.buf), 'jpg aliases jpeg');
            const badFormat = await request(`/v1/frames/${pub.objId}?at_ms=2500&format=bmp`);
            assert.strictEqual(badFormat.status, 400);
            assert.strictEqual(badFormat.body.code, 'frames.invalid_request');
            assert.strictEqual((await request(`/v1/frames/${pub.objId}/image?at_ms=2500&format=bmp`)).status, 400);
        }

        // Strip: deterministic thinned frames in a half-open elapsed window as media.frames-strip-result@1.
        {
            const strip = await request(`/v1/frames/${pub.objId}/strip?from_ms=0&to_ms=9000&limit=3`);
            assert.strictEqual(strip.status, 200, strip.text.slice(0, 300));
            assert.strictEqual(strip.headers.get('cache-control'), 'private, no-store');
            assert.strictEqual(strip.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(contracts.validate('media.frames-strip-result@1', strip.body).valid, true, JSON.stringify(strip.body));
            assert.deepStrictEqual([strip.body.object_id, strip.body.from_ms, strip.body.to_ms], [pub.objId, 0, 9000]);
            assert.strictEqual(strip.body.frames.status, 'ready');
            assert.strictEqual(strip.body.frames.max_distance_ms, 5000);
            assert.deepStrictEqual(strip.body.frames.recent.map((f) => f.at_ms), [0, 5000]);
            assert.strictEqual(strip.body.frames.frame_url_template, `/v1/frames/${pub.objId}/image?at_ms={at_ms}`);
            assert.ok(strip.body.frames.recent.every((f) => new RegExp(`^/v1/frames/${pub.objId}/assets/f[a-f0-9]{12}-[a-f0-9]{32}\\.webp$`).test(f.url)));
            const firstStripFrame = await request(strip.body.frames.recent[0].url);
            assert.strictEqual(firstStripFrame.status, 200);
            assert.match(firstStripFrame.headers.get('content-type') || '', /^image\/webp/);
            assert.deepStrictEqual(firstStripFrame.buf.subarray(0, 4).toString('latin1'), 'RIFF');
            const one = await request(`/api/v1/frames/${pub.objId}/strip?from_ms=2000&to_ms=6000&limit=1`);
            assert.strictEqual(one.status, 200, one.text.slice(0, 200));
            assert.strictEqual(contracts.validate('media.frames-strip-result@1', one.body).valid, true, JSON.stringify(one.body));
            assert.deepStrictEqual(one.body.frames.recent.map((f) => f.at_ms), [2000]);
            for (const q of ['', '?from_ms=0', '?to_ms=1', '?from_ms=-1&to_ms=100', '?from_ms=5&to_ms=5', '?from_ms=0&to_ms=14400001',
                '?from_ms=0&to_ms=100&limit=0', '?from_ms=0&to_ms=100&limit=61', '?from_ms=0&to_ms=100&limit=x', '?from_ms=1.5&to_ms=100']) {
                const bad = await request(`/v1/frames/${pub.objId}/strip${q}`);
                assert.strictEqual(bad.status, 400, `strip ${q}: ${bad.status} ${bad.text}`);
                assert.strictEqual(bad.body.code, 'frames.invalid_request');
            }
            const outside = await request(`/v1/frames/${pub.objId}/strip?from_ms=90000&to_ms=95000`);
            assert.strictEqual(outside.status, 404);
            assert.strictEqual(outside.body.code, 'frames.not_available');
            const privStrip = await request(`/v1/frames/${priv.objId}/strip?from_ms=0&to_ms=2000`);
            assert.strictEqual(privStrip.status, 404);
            assert.strictEqual(privStrip.body.code, 'resource.not_found');
            const ownedStrip = await request(`/v1/frames/${priv.objId}/strip?from_ms=0&to_ms=2000`, { Authorization: 'Bearer ' + ownerToken });
            assert.strictEqual(ownedStrip.status, 200, ownedStrip.text.slice(0, 200));
            assert.strictEqual(contracts.validate('media.frames-strip-result@1', ownedStrip.body).valid, true, JSON.stringify(ownedStrip.body));
            assert.strictEqual((await request(ownedStrip.body.frames.recent[0].url)).status, 404, 'a private strip asset still needs access on every byte read');
        }

        // Validation and bounds.
        for (const q of ['', '?at_ms=-1', '?at_ms=1.5', '?at_ms=abc', '?at_ms=9007199254740992']) {
            const bad = await request(`/v1/frames/${pub.objId}${q}`);
            assert.strictEqual(bad.status, 400, `${q}: ${bad.status}`);
            assert.strictEqual(bad.body.code, 'frames.invalid_request');
        }
        assert.strictEqual((await request(`/v1/frames/${pub.objId}/image?at_ms=0.5`)).status, 400);
        r = await request(`/v1/frames/${pub.objId}?at_ms=90000`);
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body.code, 'frames.not_available');
        r = await request('/v1/frames/med_00000000000000000000000000?at_ms=1000');
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body.code, 'resource.not_found');

        // Private object: anonymous looks missing; its verified owner reads it.
        const hidden = await request(`/v1/frames/${priv.objId}?at_ms=1000`);
        const missing = await request('/v1/frames/med_00000000000000000000000000?at_ms=1000');
        assert.strictEqual(hidden.status, 404);
        assert.strictEqual(hidden.body.code, missing.body.code);
        const owned = await request(`/v1/frames/${priv.objId}?at_ms=1000`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(owned.status, 200, owned.text.slice(0, 200));
        const ownedAsset = await request(owned.body.frame.url);
        assert.strictEqual(ownedAsset.status, 404, 'a private asset needs current access on every byte read');
        const ownedAssetAuth = await request(owned.body.frame.url, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(ownedAssetAuth.status, 200);
        assert.ok(ownedAssetAuth.buf.equals(await request(`/v1/frames/${priv.objId}/image?at_ms=1000`, { Authorization: 'Bearer ' + ownerToken }).then((x) => x.buf)));

        // A public clip whose source VOD is private is denied by source policy.
        const clipId = Number((await db.createClip({ app_id: 'live', vod_id: pub.rowId, title: 'Clip frames', file_path: video, start_time: 0, end_time: 3,
            duration_seconds: 3, visibility: 'public', status: 'ready' })).lastInsertRowid);
        const clipObj = await model.getObjectByLegacyRef(`legacy:live:clip:${clipId}`);
        assert.strictEqual((await request(`/v1/frames/${clipObj.id}?at_ms=1000`)).status, 200);
        await db.run("UPDATE vods SET visibility = 'private', is_public = 0 WHERE id = ?", [pub.rowId]);
        await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [pub.objId]);
        const hiddenClip = await request(`/v1/frames/${clipObj.id}?at_ms=1000`);
        assert.ok([404, 410].includes(hiddenClip.status) || hiddenClip.status === 404, `private source hides the clip frame: ${hiddenClip.status}`);
        assert.strictEqual(hiddenClip.status, 404);
        await db.run("UPDATE vods SET visibility = 'public', is_public = 1 WHERE id = ?", [pub.rowId]);
        await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [pub.objId]);
        assert.strictEqual((await request(`/v1/frames/${clipObj.id}?at_ms=1000`)).status, 200);

        // Tampered asset names are refused and a source generation change invalidates old links.
        const leaf = jsonUrl.split('/').pop();
        const changed = 'f' + (leaf[1] === '0' ? '1' : '0') + leaf.slice(2);
        assert.notStrictEqual(changed, leaf);
        assert.strictEqual((await request(`/v1/frames/${pub.objId}/assets/${changed}`)).status, 404);
        assert.strictEqual((await request(`/v1/frames/${pub.objId}/assets/..%2F..%2Fetc%2Fpasswd`)).status, 404);

        // Retained assets keep serving after the source goes away; a new rebuild is an explicit 410 frames.vod_gone.
        const privateFile = path.join(process.env.VOD_PATH, 'private-frames.mp4');
        fs.copyFileSync(video, privateFile);
        await db.run('UPDATE vods SET file_path = ? WHERE id = ?', [privateFile, priv.rowId]);
        const beforeGone = await request(`/v1/frames/${priv.objId}?at_ms=2000`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(beforeGone.status, 200);
        const retainedUrl = beforeGone.body.frame.url;
        const goneFile = privateFile + '.gone';
        fs.renameSync(privateFile, goneFile);
        const retained = await request(retainedUrl, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(retained.status, 200, 'a retained cached frame remains served to its authorized viewer');
        const gone = await request(`/v1/frames/${priv.objId}?at_ms=3000`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(gone.status, 410, `new rebuild after source disappearance: ${gone.status}`);
        assert.strictEqual(gone.body.code, 'frames.vod_gone');
        fs.renameSync(goneFile, privateFile);

        // A revoked viewer loses the cached asset on the next fetch.
        await db.run('UPDATE media_objects SET visibility = ?, owner_subject = NULL WHERE id = ?', ['public', priv.objId]);
        assert.strictEqual((await request(retainedUrl)).status, 200);
        await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [priv.objId]);
        assert.strictEqual((await request(retainedUrl)).status, 404, 'revoking access invalidates the cached asset URL');

        // Concurrent misses for the same frame coalesce before probing, and the probe result is reused for other times.
        {
            let probeCalls = 0;
            const wrapped = { ...realDerive, probeStreams: async (...args) => { probeCalls++; return await realDerive.probeStreams(...args); } };
            const service = createFrameService({ deriveJobs: wrapped });
            const app2 = require('express')();
            app2.use(createRoutes({ service }));
            const server2 = http.createServer(app2).listen(0);
            if (!server2.listening) await new Promise((ok) => server2.once('listening', ok));
            const base2 = `http://127.0.0.1:${server2.address().port}`;
            try {
                const url = `${base2}/v1/frames/${pub.objId}?at_ms=3000`;
                const [a, b] = await Promise.all([fetch(url), fetch(url)]);
                assert.strictEqual(a.status, 200);
                assert.strictEqual(b.status, 200);
                const [ja, jb] = [await a.json(), await b.json()];
                assert.strictEqual(ja.frame.id, jb.frame.id, 'concurrent misses share one rebuilt frame');
                assert.strictEqual(probeCalls, 1, 'concurrent misses probe the source once, not once per request');
                const c = await fetch(`${base2}/v1/frames/${pub.objId}?at_ms=3300`);
                assert.strictEqual(c.status, 200);
                assert.strictEqual(probeCalls, 1, 'the bounded probe cache reuses the probe for another time of the same generation');
            } finally {
                await new Promise((ok) => server2.close(ok));
            }
        }

        // A slow rebuild rechecks current access before returning the frame; revoked access is not served from the work.
        {
            const race = await mk('Race frames', 'public');
            let entered, releaseFfmpeg;
            const enteredP = new Promise((resolve) => { entered = resolve; });
            const gateP = new Promise((resolve) => { releaseFfmpeg = resolve; });
            const wrapped = { ...realDerive, ffmpeg: async (...args) => { entered(); await gateP; return await realDerive.ffmpeg(...args); } };
            const service = createFrameService({ deriveJobs: wrapped });
            const app3 = require('express')();
            app3.use(createRoutes({ service }));
            const server3 = http.createServer(app3).listen(0);
            if (!server3.listening) await new Promise((ok) => server3.once('listening', ok));
            const base3 = `http://127.0.0.1:${server3.address().port}`;
            try {
                const pending = fetch(`${base3}/v1/frames/${race.objId}?at_ms=1500`);
                await enteredP;
                await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [race.objId]);
                releaseFfmpeg();
                const res = await pending;
                assert.strictEqual(res.status, 404, 'access revoked during a slow rebuild is not returned');
                const body = await res.json();
                assert.strictEqual(body.code, 'resource.not_found');
            } finally {
                await new Promise((ok) => server3.close(ok));
            }
        }

        // Active live recordings and live DVR asset leaves are handed to the live timeline handler before the cold route
        // validates readiness or cold leaf names (so hover previews keep working beside the cold rebuild route).
        {
            await db.run("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'live', 'frames-active-test', 'open')", [pub.objId]);
            const app4 = require('express')();
            app4.use(createRoutes());
            const liveHandler = (req, res) => res.status(200).set('X-Live-Handler', '1').json({ live: req.path });
            app4.use('/v1/frames', liveHandler);
            app4.use('/api/v1/frames', liveHandler);
            const server4 = http.createServer(app4).listen(0);
            if (!server4.listening) await new Promise((ok) => server4.once('listening', ok));
            const base4 = `http://127.0.0.1:${server4.address().port}`;
            try {
                const liveImage = await fetch(`${base4}/v1/frames/${pub.objId}/image?at_ms=2000`);
                assert.strictEqual(liveImage.status, 200, 'active recording image request reaches the live handler first');
                assert.strictEqual(liveImage.headers.get('x-live-handler'), '1');
                const liveAsset = await fetch(`${base4}/v1/frames/${pub.objId}/assets/f-${'a'.repeat(40)}.webp`);
                assert.strictEqual(liveAsset.status, 200, 'active recording live asset reaches the live handler first');
                assert.strictEqual(liveAsset.headers.get('x-live-handler'), '1');
                const liveAssetOther = await fetch(`${base4}/api/v1/frames/${clipObj.id}/assets/s-${'b'.repeat(40)}.webp`);
                assert.strictEqual(liveAssetOther.status, 200, 'a live DVR asset leaf is handed to the live handler without cold rejection');
                assert.strictEqual(liveAssetOther.headers.get('x-live-handler'), '1');
            } finally {
                await new Promise((ok) => server4.close(ok));
            }
        }

        // Strip uses one bounded worker job and keeps the valid prefix when a later timestamp has no decodable picture.
        {
            const prefixVod = await mk('Prefix frames', 'public');
            let calls = 0;
            const wrapped = { ...realDerive, ffmpeg: async (...args) => {
                calls++;
                if (calls >= 2) return { ok: false, stderr: 'later picture unavailable' };
                return await realDerive.ffmpeg(...args);
            } };
            const service = createFrameService({ deriveJobs: wrapped });
            const app8 = require('express')();
            app8.use(createRoutes({ service }));
            const server8 = http.createServer(app8).listen(0);
            if (!server8.listening) await new Promise((ok) => server8.once('listening', ok));
            try {
                const res = await fetch(`http://127.0.0.1:${server8.address().port}/v1/frames/${prefixVod.objId}/strip?from_ms=0&to_ms=9000&limit=2`);
                assert.strictEqual(res.status, 200, 'a later missing picture keeps the valid prefix instead of failing the strip');
                const body = await res.json();
                assert.strictEqual(contracts.validate('media.frames-strip-result@1', body).valid, true, JSON.stringify(body));
                assert.deepStrictEqual(body.frames.recent.map((f) => f.at_ms), [0]);
            } finally {
                await new Promise((ok) => server8.close(ok));
            }
        }

        // An in-memory frame hit whose disk asset was pruned is rebuilt, never advertised as a dead URL.
        {
            const cacheVod = await mk('Cache frames', 'public');
            const hit = await request(`/v1/frames/${cacheVod.objId}?at_ms=6500`);
            assert.strictEqual(hit.status, 200, hit.text.slice(0, 200));
            const leaf = hit.body.frame.url.split('/').pop();
            const cached = path.join(process.env.OBJECTS_PATH, '.frames', 'live', cacheVod.objId, leaf);
            assert.ok(fs.existsSync(cached), 'the rebuilt frame was written to the disk cache');
            fs.unlinkSync(cached);
            const rebuilt = await request(`/v1/frames/${cacheVod.objId}?at_ms=6500`);
            assert.strictEqual(rebuilt.status, 200, 'a memory hit with its disk asset evicted rebuilds the frame');
            assert.ok(fs.existsSync(cached), 'the rebuilt frame is back on disk');
            assert.strictEqual((await request(rebuilt.body.frame.url)).status, 200);
        }

        // Active state is decided only after authorization; strip is not deferred to the live handler (which serves
        // image/assets only), and an inaccessible active recording still answers like a missing object.
        {
            const app5 = require('express')();
            app5.use(createRoutes());
            const liveOnly = (req, res) => {
                if (/\/image$/.test(req.path) || /\/assets\/[^/]+$/.test(req.path)) {
                    return res.status(200).set('X-Live-Handler', '1').json({ live: req.path });
                }
                return res.status(404).json({ error: 'live handler does not serve this route' });
            };
            app5.use('/v1/frames', liveOnly);
            app5.use('/api/v1/frames', liveOnly);
            const server5 = http.createServer(app5).listen(0);
            if (!server5.listening) await new Promise((ok) => server5.once('listening', ok));
            const base5 = `http://127.0.0.1:${server5.address().port}`;
            try {
                const activeStrip = await fetch(`${base5}/v1/frames/${pub.objId}/strip?from_ms=0&to_ms=2000&limit=1`);
                assert.strictEqual(activeStrip.status, 200, 'strip serves an authorized active recording instead of deferring to a handler that lacks the route');
                assert.strictEqual(activeStrip.headers.get('x-live-handler'), null);
                const activeImage = await fetch(`${base5}/v1/frames/${pub.objId}/image?at_ms=1000`);
                assert.strictEqual(activeImage.status, 200);
                assert.strictEqual(activeImage.headers.get('x-live-handler'), '1', 'image still defers to the live handler that serves it');
                const activePriv = await mk('Active private frames', 'private');
                await db.run("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'live', 'frames-active-private', 'open')", [activePriv.objId]);
                const deniedStrip = await request(`/v1/frames/${activePriv.objId}/strip?from_ms=0&to_ms=2000`);
                assert.strictEqual(deniedStrip.status, 404);
                assert.strictEqual(deniedStrip.body.code, 'resource.not_found', 'an inaccessible active object answers like a missing object');
                const deniedImage = await fetch(`${base5}/v1/frames/${activePriv.objId}/image?at_ms=1000`);
                assert.strictEqual(deniedImage.status, 404);
                assert.strictEqual((await deniedImage.json()).code, 'resource.not_found', 'image authorization precedes active deferral');
            } finally {
                await new Promise((ok) => server5.close(ok));
            }
        }

        console.log('on-demand frames: metadata, WebP image, generation cache, source policy, retained assets and access rechecks ok');
    } finally {
        await new Promise((r) => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
        await globalThis.__ovMediaTestDbClose?.();
    }
})().catch((err) => { console.error(err); process.exit(1); });
