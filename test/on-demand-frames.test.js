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
            for (const frame of strip.body.frames.recent) {
                const assetRes = await request(frame.url);
                assert.strictEqual(assetRes.status, 200, `strip frame URL ${frame.at_ms} works through the real asset route`);
            }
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
        // The durable per-object index keeps the exact previously built frame addressable by elapsed time after
        // the source disappears, including from a fresh service instance sharing the disk cache.
        const retainedMeta = await request(`/v1/frames/${priv.objId}?at_ms=2000`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(retainedMeta.status, 200, retainedMeta.text.slice(0, 300));
        assert.strictEqual(retainedMeta.body.frame.url, retainedUrl, 'exact cached frame metadata serves after source removal');
        const retainedImage = await request(`/v1/frames/${priv.objId}/image?at_ms=2000`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(retainedImage.status, 200);
        assert.match(retainedImage.headers.get('content-type') || '', /^image\/webp/);
        assert.strictEqual((await request(`/v1/frames/${priv.objId}?at_ms=2000`)).status, 404, 'retained metadata still requires current access');
        const restarted = require('express')();
        restarted.use(createRoutes({ service: createFrameService() }));
        const restartedServer = http.createServer(restarted).listen(0, '127.0.0.1');
        if (!restartedServer.listening) await new Promise((ok) => restartedServer.once('listening', ok));
        try {
            const res = await fetch(`http://127.0.0.1:${restartedServer.address().port}/v1/frames/${priv.objId}?at_ms=2000`, { headers: { Authorization: 'Bearer ' + ownerToken } });
            assert.strictEqual(res.status, 200, 'the retained index survives a service restart');
            assert.strictEqual((await res.json()).frame.url, retainedUrl);
        } finally {
            await new Promise((ok) => restartedServer.close(ok));
        }
        const gone = await request(`/v1/frames/${priv.objId}?at_ms=3000`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(gone.status, 410, `an uncached frame after source disappearance: ${gone.status}`);
        assert.strictEqual(gone.body.code, 'frames.vod_gone');
        fs.renameSync(goneFile, privateFile);

        // A source restored between the initial miss and the final authorization wins over the retained frame:
        // both metadata and image routes rebuild instead of returning the stale retained entry. Each route gets a
        // fresh service so the memory cache does not hide whether the rebuild actually ran.
        {
            let resolveCalls = 0, ffmpegCalls = 0;
            const wrapped = {
                ...realDerive,
                resolveSource: async (obj) => {
                    resolveCalls++;
                    if (resolveCalls === 1) return null;
                    return await realDerive.resolveSource(obj);
                },
                ffmpeg: async (...args) => { ffmpegCalls++; return await realDerive.ffmpeg(...args); },
            };
            const runFresh = async (path) => {
                const service = createFrameService({ deriveJobs: wrapped });
                const appRestore = require('express')();
                appRestore.use(createRoutes({ service }));
                const serverRestore = http.createServer(appRestore).listen(0);
                if (!serverRestore.listening) await new Promise((ok) => serverRestore.once('listening', ok));
                try {
                    resolveCalls = 0; ffmpegCalls = 0;
                    const res = await fetch(`http://127.0.0.1:${serverRestore.address().port}${path}`, { headers: { Authorization: 'Bearer ' + ownerToken } });
                    const buf = Buffer.from(await res.arrayBuffer());
                    return { status: res.status, contentType: res.headers.get('content-type') || '', resolveCalls, ffmpegCalls, buf };
                } finally {
                    await new Promise((ok) => serverRestore.close(ok));
                }
            };
            const metaRes = await runFresh(`/v1/frames/${priv.objId}?at_ms=2000`);
            assert.strictEqual(metaRes.status, 200, 'metadata route rebuilds when the source is restored');
            assert.ok(metaRes.resolveCalls >= 2, 'metadata rechecked source availability after the retained read');
            assert.ok(metaRes.ffmpegCalls >= 1, 'metadata fell through to a rebuild');
            const imgRes = await runFresh(`/v1/frames/${priv.objId}/image?at_ms=2000`);
            assert.strictEqual(imgRes.status, 200, 'image route rebuilds when the source is restored');
            assert.match(imgRes.contentType, /^image\/webp/);
            assert.ok(imgRes.resolveCalls >= 2, 'image rechecked source availability after the retained read');
            assert.ok(imgRes.ffmpegCalls >= 1, 'image fell through to a rebuild');
        }

        // A resolver failure is an operational error, not confirmed source absence: retained frames must not be
        // served stale on the metadata, image or asset routes, and a failed post-read recheck stays retryable.
        {
            const runFailing = async (path, resolveImpl) => {
                let resolveCalls = 0;
                const wrapped = {
                    ...realDerive,
                    resolveSource: async (obj) => { resolveCalls++; return await resolveImpl(resolveCalls, obj); },
                };
                const service = createFrameService({ deriveJobs: wrapped });
                const appFail = require('express')();
                appFail.use(createRoutes({ service }));
                const serverFail = http.createServer(appFail).listen(0);
                if (!serverFail.listening) await new Promise((ok) => serverFail.once('listening', ok));
                try {
                    const res = await fetch(`http://127.0.0.1:${serverFail.address().port}${path}`, { headers: { Authorization: 'Bearer ' + ownerToken } });
                    const text = await res.text();
                    let body = null; try { body = JSON.parse(text); } catch { /* bytes */ }
                    return { status: res.status, body, resolveCalls };
                } finally {
                    await new Promise((ok) => serverFail.close(ok));
                }
            };
            for (const path of [`/v1/frames/${priv.objId}?at_ms=2000`, `/v1/frames/${priv.objId}/image?at_ms=2000`, retainedUrl]) {
                const failed = await runFailing(path, async () => { throw new Error('database unavailable'); });
                assert.strictEqual(failed.status, 503, `${path} fails retryably on a resolver error: ${failed.status}`);
                assert.strictEqual(failed.body && failed.body.code, 'frames.unavailable');
                assert.strictEqual(failed.resolveCalls, 1, `${path} did not fall back to retained bytes on a resolver error`);
                const recheckFailed = await runFailing(path, async (call) => {
                    if (call === 1) return null; // confirmed absent: the retained read begins
                    throw new Error('storage provider unavailable');
                });
                assert.strictEqual(recheckFailed.status, 503, `${path} fails retryably when the post-read source recheck errors`);
                assert.strictEqual(recheckFailed.body && recheckFailed.body.code, 'frames.unavailable');
                assert.strictEqual(recheckFailed.resolveCalls, 2, `${path} rechecked source availability after the retained read`);
                const confirmedGone = await runFailing(path, async () => null);
                assert.strictEqual(confirmedGone.status, 200, `${path} still serves the retained frame when the source is confirmed absent`);
            }
        }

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
                if (calls >= 2) return { ok: false, stderr: 'Invalid data found when processing input' };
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

        // Failed work (a timeout/failed extraction) after a valid first frame is an unavailable strip, never ready.
        {
            const failedVod = await mk('Failed frames', 'public');
            let calls = 0;
            const wrapped = { ...realDerive, ffmpeg: async (...args) => {
                calls++;
                if (calls >= 2) return { ok: false, stderr: '[timed out]' };
                return await realDerive.ffmpeg(...args);
            } };
            const service = createFrameService({ deriveJobs: wrapped });
            const app9 = require('express')();
            app9.use(createRoutes({ service }));
            const server9 = http.createServer(app9).listen(0);
            if (!server9.listening) await new Promise((ok) => server9.once('listening', ok));
            try {
                const res = await fetch(`http://127.0.0.1:${server9.address().port}/v1/frames/${failedVod.objId}/strip?from_ms=0&to_ms=9000&limit=2`);
                assert.strictEqual(res.status, 503, 'a timed-out later frame is failed work, not a ready partial strip');
                const body = await res.json();
                assert.strictEqual(body.code, 'frames.unavailable');
            } finally {
                await new Promise((ok) => server9.close(ok));
            }
        }

        // The strip uses the video stream duration, not a longer audio/container duration.
        {
            const tailVideo = path.join(process.env.VOD_PATH, 'video-audio-tail.mp4');
            const made = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
                '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', tailVideo]);
            assert.strictEqual(made.status, 0, `fixture audio-tail video: ${made.stderr}`);
            const r = await db.createVod({ app_id: 'live', title: 'Audio tail frames', user_id: 7, file_path: tailVideo,
                file_size: fs.statSync(tailVideo).size, duration_seconds: 8, visibility: 'public' });
            const tailObj = await model.getObjectByLegacyRef(`legacy:live:vod:${Number(r.lastInsertRowid)}`);
            const res = await request(`/v1/frames/${tailObj.id}/strip?from_ms=0&to_ms=8000&limit=3`);
            assert.strictEqual(res.status, 200, `strip must not sample into the audio tail: ${res.status} ${res.text.slice(0, 200)}`);
            assert.deepStrictEqual(res.body.frames.recent.map((f) => f.at_ms), [0], 'only the 2 s video picture is sampled');
        }

        // A successful seek past the last picture with no video-duration tag is end-of-picture (no frame), not decode
        // failure: the strip keeps its valid prefix and a direct request answers 404 frames.not_available.
        {
            const noTagVideo = path.join(process.env.VOD_PATH, 'video-audio-tail-notag.mp4');
            const made = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
                '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', noTagVideo]);
            assert.strictEqual(made.status, 0, `fixture no-tag video: ${made.stderr}`);
            const r = await db.createVod({ app_id: 'live', title: 'No tag tail frames', user_id: 7, file_path: noTagVideo,
                file_size: fs.statSync(noTagVideo).size, duration_seconds: 8, visibility: 'public' });
            const noTagObj = await model.getObjectByLegacyRef(`legacy:live:vod:${Number(r.lastInsertRowid)}`);
            const wrapped = {
                ...realDerive,
                probeStreams: async (source, opts) => {
                    const info = await realDerive.probeStreams(source, opts);
                    const { duration, ...video } = info.video || {};
                    return { ...info, video, duration: 8000 };
                },
                ffmpeg: async (args, opts) => {
                    const i = args.indexOf('-ss');
                    const at = i >= 0 ? Number(args[i + 1]) : 0;
                    if (at >= 2) return { ok: true, stderr: '' };
                    return await realDerive.ffmpeg(args, opts);
                },
            };
            const service = createFrameService({ deriveJobs: wrapped });
            const app12 = require('express')();
            app12.use(createRoutes({ service }));
            const server12 = http.createServer(app12).listen(0);
            if (!server12.listening) await new Promise((ok) => server12.once('listening', ok));
            const base12 = `http://127.0.0.1:${server12.address().port}`;
            try {
                const strip = await fetch(`${base12}/v1/frames/${noTagObj.id}/strip?from_ms=0&to_ms=8000&limit=3`);
                assert.strictEqual(strip.status, 200, `a successful seek past the last picture keeps the prefix: ${strip.status}`);
                const body = await strip.json();
                assert.deepStrictEqual(body.frames.recent.map((f) => f.at_ms), [0]);
                const asset = await fetch(base12 + body.frames.recent[0].url);
                assert.strictEqual(asset.status, 200);
                const none = await fetch(`${base12}/v1/frames/${noTagObj.id}?at_ms=5000`);
                assert.strictEqual(none.status, 404, 'end-of-picture is frames.not_available, not a decode failure');
                assert.strictEqual((await none.json()).code, 'frames.not_available');
            } finally {
                await new Promise((ok) => server12.close(ok));
            }
        }

        // A strip pins its emitted frames until the response is built, so later writes cannot prune an earlier URL.
        {
            const pinnedRoot = dir('objects-strip-pin');
            const pinnedVod = await mk('Pinned strip frames', 'public');
            const service = createFrameService({ deriveJobs: realDerive, config: { objects: { path: pinnedRoot } }, maxDiskBytes: 1, maxDiskEntries: 1 });
            const app10 = require('express')();
            app10.use(createRoutes({ service }));
            const server10 = http.createServer(app10).listen(0);
            if (!server10.listening) await new Promise((ok) => server10.once('listening', ok));
            const base10 = `http://127.0.0.1:${server10.address().port}`;
            try {
                const res = await fetch(`${base10}/v1/frames/${pinnedVod.objId}/strip?from_ms=0&to_ms=9000&limit=2`);
                assert.strictEqual(res.status, 200, res.status + ' ' + (await res.clone().text()).slice(0, 200));
                const body = await res.json();
                assert.strictEqual(body.frames.recent.length, 2);
                for (const frame of body.frames.recent) {
                    const asset = await fetch(base10 + frame.url);
                    assert.strictEqual(asset.status, 200, `emitted strip frame ${frame.at_ms} stays retained before the response`);
                }
                // Once the response finishes, the pins are released: a later cache write prunes the old strip files.
                await new Promise((ok) => setTimeout(ok, 80));
                const fresh = await fetch(`${base10}/v1/frames/${pinnedVod.objId}?at_ms=7000&format=jpeg`);
                assert.strictEqual(fresh.status, 200, 'a later rebuild writes a new cache variant under the tiny disk cap');
                const freshUrl = (await fresh.json()).frame.url;
                assert.strictEqual((await fetch(base10 + freshUrl)).status, 200);
                const oldStatuses = await Promise.all(body.frames.recent.map((f) => fetch(base10 + f.url).then((r) => r.status)));
                assert.ok(oldStatuses.includes(404), `released pins let later writes prune the emitted batch (${oldStatuses.join(',')})`);
            } finally {
                await new Promise((ok) => server10.close(ok));
            }
        }

        // Warm in-memory frames are served before queueing: they neither wait behind busy workers nor get a 429.
        {
            const warmVod = await mk('Warm frames', 'public');
            let block = false, releaseGate;
            const gate = new Promise((resolve) => { releaseGate = resolve; });
            const wrapped = { ...realDerive, ffmpeg: async (...args) => {
                if (block) { await gate; return { ok: false, stderr: 'Invalid data found when processing input' }; }
                return await realDerive.ffmpeg(...args);
            } };
            const service = createFrameService({ deriveJobs: wrapped, config: { objects: { path: dir('objects-warm') } } });
            const app11 = require('express')();
            app11.use(createRoutes({ service }));
            const server11 = http.createServer(app11).listen(0);
            if (!server11.listening) await new Promise((ok) => server11.once('listening', ok));
            const base11 = `http://127.0.0.1:${server11.address().port}`;
            try {
                for (const at of [0, 5000]) {
                    const warm = await fetch(`${base11}/v1/frames/${warmVod.objId}?at_ms=${at}`);
                    assert.strictEqual(warm.status, 200, `warm ${at}`);
                }
                block = true;
                const cold = [];
                for (const at of [1500, 2000]) cold.push(fetch(`${base11}/v1/frames/${warmVod.objId}?at_ms=${at}`));
                await new Promise((ok) => setTimeout(ok, 60));
                for (let i = 0; i < 32; i++) cold.push(fetch(`${base11}/v1/frames/${warmVod.objId}?at_ms=${2100 + i * 10}`));
                await new Promise((ok) => setTimeout(ok, 250));
                const hot = await Promise.race([
                    fetch(`${base11}/v1/frames/${warmVod.objId}?at_ms=0`).then(async (r) => ({ ok: r.status === 200, status: r.status })),
                    new Promise((ok) => setTimeout(() => ok({ ok: false, status: 'timeout' }), 1500)),
                ]);
                assert.ok(hot.ok, `a warm frame is served before the queue (${hot.status})`);
                const warmStrip = await Promise.race([
                    fetch(`${base11}/v1/frames/${warmVod.objId}/strip?from_ms=0&to_ms=9000&limit=2`).then(async (r) => ({ status: r.status, body: r.ok ? await r.json() : null })),
                    new Promise((ok) => setTimeout(() => ok({ status: 'timeout' }), 1500)),
                ]);
                assert.strictEqual(warmStrip.status, 200, `an all-warm strip is served before the cold queue (${warmStrip.status})`);
                assert.deepStrictEqual(warmStrip.body.frames.recent.map((f) => f.at_ms), [0, 5000]);
                for (const frame of warmStrip.body.frames.recent) {
                    assert.strictEqual((await fetch(base11 + frame.url)).status, 200, 'advertised warm strip URL works through the real asset route');
                }
                releaseGate();
                await Promise.allSettled(cold);
            } finally {
                releaseGate();
                await new Promise((ok) => server11.close(ok));
            }
        }

        // Shared waits respect the strip deadline: a strip coalescing onto a slow rebuild fails within its budget.
        {
            const waitVod = await mk('Wait frames', 'public');
            let entered, releaseFfmpeg;
            const enteredP = new Promise((resolve) => { entered = resolve; });
            const gateP = new Promise((resolve) => { releaseFfmpeg = resolve; });
            const wrapped = { ...realDerive, ffmpeg: async (ffArgs, opts) => {
                if (ffArgs.includes('-ss') && Number(ffArgs[ffArgs.indexOf('-ss') + 1]) === 1) { entered(); await gateP; }
                return await realDerive.ffmpeg(ffArgs, opts);
            } };
            const service = createFrameService({ deriveJobs: wrapped, stripBudgetMs: 250 });
            const app13 = require('express')();
            app13.use(createRoutes({ service }));
            const server13 = http.createServer(app13).listen(0);
            if (!server13.listening) await new Promise((ok) => server13.once('listening', ok));
            const base13 = `http://127.0.0.1:${server13.address().port}`;
            try {
                const cold = fetch(`${base13}/v1/frames/${waitVod.objId}?at_ms=1000`);
                await enteredP;
                const started = Date.now();
                const strip = await fetch(`${base13}/v1/frames/${waitVod.objId}/strip?from_ms=1000&to_ms=2000&limit=1`);
                const elapsed = Date.now() - started;
                assert.strictEqual(strip.status, 503, 'a shared wait that exceeds the strip deadline fails');
                assert.strictEqual((await strip.json()).code, 'frames.unavailable');
                assert.ok(elapsed < 1500, `the strip obeyed its deadline (${elapsed} ms)`);
                releaseFfmpeg();
                await cold.catch(() => {});
            } finally {
                releaseFfmpeg();
                await new Promise((ok) => server13.close(ok));
            }
        }

        // The owning strip request is bounded by its deadline while its worker slot stays held until work stops.
        // The source is probed here, before the clock starts: the strip's 250 ms budget is for the gated ffmpeg work
        // under test, and a real ffprobe inside it can take longer than that on a busy machine (ov-node-02, ov-hil1:
        // the strip then gave up before it reached ffmpeg, and "the strip started its rebuild" failed every run).
        {
            const ownerVod = await mk('Owner deadline frames', 'public');
            const probed = await realDerive.probeStreams({ input: video });
            assert.ok(probed.video && probed.duration > 0, 'the fixture probes as a video');
            let block = true, entered = 0, probes = 0, releaseGate;
            const gate = new Promise((resolve) => { releaseGate = resolve; });
            const wrapped = { ...realDerive, probeStreams: async () => { probes++; return probed; }, ffmpeg: async (ffArgs, opts) => {
                const i = ffArgs.indexOf('-ss');
                const at = i >= 0 ? Number(ffArgs[i + 1]) : 0;
                if (block) { entered++; await gate; return { ok: false, stderr: 'Invalid data found when processing input' }; }
                return await realDerive.ffmpeg(ffArgs, opts);
            } };
            const service = createFrameService({ deriveJobs: wrapped, stripBudgetMs: 250 });
            const app15 = require('express')();
            app15.use(createRoutes({ service }));
            const server15 = http.createServer(app15).listen(0);
            if (!server15.listening) await new Promise((ok) => server15.once('listening', ok));
            const base15 = `http://127.0.0.1:${server15.address().port}`;
            const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise((ok) => setTimeout(ok, 10)); } return false; };
            try {
                const started = Date.now();
                const stripP = fetch(`${base15}/v1/frames/${ownerVod.objId}/strip?from_ms=0&to_ms=2000&limit=1`);
                assert.ok(await until(() => entered >= 1), 'the strip started its rebuild');
                const strip = await stripP;
                const elapsed = Date.now() - started;
                assert.strictEqual(strip.status, 503, 'the owning strip request returns within its deadline');
                assert.strictEqual((await strip.json()).code, 'frames.unavailable');
                assert.ok(elapsed < 1200, `the owning request obeyed its deadline (${elapsed} ms)`);
                assert.strictEqual(probes, 1, 'the strip read the probe made before the clock started');
                const cold1 = fetch(`${base15}/v1/frames/${ownerVod.objId}?at_ms=1000`);
                assert.ok(await until(() => entered >= 2), 'the second worker starts the next frame');
                const cold2 = fetch(`${base15}/v1/frames/${ownerVod.objId}?at_ms=2000`);
                await new Promise((ok) => setTimeout(ok, 150));
                assert.strictEqual(entered, 2, 'the timed-out strip still holds its worker slot, so the third job waits');
                releaseGate();
                await Promise.allSettled([cold1, cold2]);
                assert.ok(await until(() => entered >= 3, 2000), 'the queued job starts after the old work stops');
            } finally {
                releaseGate();
                await new Promise((ok) => server15.close(ok));
            }
        }

        // An all-warm strip obeys the same deadline, and a slow final check never publishes late or strands its pins.
        {
            const slowRoot = dir('objects-slow-final');
            const slowVod = await mk('Slow final check frames', 'public');
            let activeCalls = 0;
            const slowDb = Object.create(db);
            slowDb.get = async (sql, ...args) => {
                if (/media_recordings/.test(String(sql))) {
                    activeCalls++;
                    if (activeCalls === 4) await new Promise((ok) => setTimeout(ok, 450));
                }
                return await db.get(sql, ...args);
            };
            slowDb.all = (...args) => db.all(...args);
            const service = createFrameService({ database: slowDb, deriveJobs: realDerive, config: { objects: { path: slowRoot } },
                maxDiskBytes: 1, maxDiskEntries: 1, stripBudgetMs: 250 });
            const app17 = require('express')();
            app17.use(createRoutes({ service }));
            const server17 = http.createServer(app17).listen(0);
            if (!server17.listening) await new Promise((ok) => server17.once('listening', ok));
            const base17 = `http://127.0.0.1:${server17.address().port}`;
            try {
                const warm = await fetch(`${base17}/v1/frames/${slowVod.objId}?at_ms=0`);
                assert.strictEqual(warm.status, 200);
                const oldUrl = (await warm.json()).frame.url;
                const started = Date.now();
                const strip = await fetch(`${base17}/v1/frames/${slowVod.objId}/strip?from_ms=0&to_ms=4000&limit=1`);
                const elapsed = Date.now() - started;
                assert.strictEqual(strip.status, 503, 'an all-warm strip never returns ready after a slow final check passes the deadline');
                assert.strictEqual((await strip.json()).code, 'frames.unavailable');
                assert.ok(elapsed < 1200, `the warm strip obeyed its deadline (${elapsed} ms)`);
                await new Promise((ok) => setTimeout(ok, 500));
                const fresh = await fetch(`${base17}/v1/frames/${slowVod.objId}?at_ms=7000&format=jpeg`);
                assert.strictEqual(fresh.status, 200);
                assert.strictEqual((await fetch(base17 + (await fresh.json()).frame.url)).status, 200);
                assert.strictEqual((await fetch(base17 + oldUrl)).status, 404, 'late warm settlement released its pins, so later writes can prune them');
            } finally {
                await new Promise((ok) => server17.close(ok));
            }
        }

        // A definitive denial during the warm recheck is preserved instead of falling through to the cold queue.
        {
            const denyVod = await mk('Warm denial frames', 'public');
            const realAccess = require('../server/timelines/access');
            let objectCalls = 0, denyAt = 0;
            const wrappedAccess = { ...realAccess, objectFor: async (...args) => {
                objectCalls++;
                if (denyAt && objectCalls >= denyAt) throw new Error('access denied');
                return await realAccess.objectFor(...args);
            } };
            const service = createFrameService({ objectAccess: wrappedAccess, deriveJobs: realDerive });
            const app18 = require('express')();
            app18.use(createRoutes({ service }));
            const server18 = http.createServer(app18).listen(0);
            if (!server18.listening) await new Promise((ok) => server18.once('listening', ok));
            const base18 = `http://127.0.0.1:${server18.address().port}`;
            try {
                const warm = await fetch(`${base18}/v1/frames/${denyVod.objId}?at_ms=0`);
                assert.strictEqual(warm.status, 200);
                objectCalls = 0;
                denyAt = 2;   // preflight authorize succeeds; the warm recheck is denied
                const strip = await fetch(`${base18}/v1/frames/${denyVod.objId}/strip?from_ms=0&to_ms=4000&limit=1`);
                assert.strictEqual(strip.status, 404, 'a warm recheck denial is not retried through the cold queue');
                assert.strictEqual((await strip.json()).code, 'resource.not_found');
                assert.strictEqual(objectCalls, 2, 'no cold recheck ran after the warm denial');
            } finally {
                await new Promise((ok) => server18.close(ok));
            }
        }

        // A failed active-state lookup withholds cold output instead of treating the recording as closed.
        {
            const lookupVod = await mk('Lookup fail frames', 'public');
            const failingDb = Object.create(db);
            failingDb.get = async (sql, ...args) => {
                if (/media_recordings/.test(String(sql))) throw new Error('active-state lookup unavailable');
                return await db.get(sql, ...args);
            };
            failingDb.all = (...args) => db.all(...args);
            const service = createFrameService({ database: failingDb });
            const app16 = require('express')();
            app16.use(createRoutes({ service }));
            const server16 = http.createServer(app16).listen(0);
            if (!server16.listening) await new Promise((ok) => server16.once('listening', ok));
            const base16 = `http://127.0.0.1:${server16.address().port}`;
            try {
                for (const [path, method] of [
                    [`/v1/frames/${lookupVod.objId}?at_ms=0`, 'metadata'],
                    [`/v1/frames/${lookupVod.objId}/strip?from_ms=0&to_ms=2000&limit=1`, 'strip'],
                    [`/v1/frames/${lookupVod.objId}/assets/f${'a'.repeat(12)}-${'b'.repeat(32)}.webp`, 'asset'],
                ]) {
                    const res = await fetch(base16 + path);
                    assert.strictEqual(res.status, 503, `${method} is withheld when active-state lookup fails`);
                    assert.strictEqual((await res.json()).code, 'frames.unavailable', method);
                }
            } finally {
                await new Promise((ok) => server16.close(ok));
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

        // A recording that reopens while its strip is building is not advertised as cold-ready.
        {
            const reopenedVod = await mk('Reopened frames', 'public');
            let calls = 0;
            const wrapped = { ...realDerive, ffmpeg: async (...args) => {
                const out = await realDerive.ffmpeg(...args);
                calls++;
                if (calls === 1) await db.run("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'live', 'frames-reopened', 'open')", [reopenedVod.objId]);
                return out;
            } };
            const service = createFrameService({ deriveJobs: wrapped });
            const app14 = require('express')();
            app14.use(createRoutes({ service }));
            app14.use('/v1/frames', (req, res) => res.status(202).set('X-Reopened-Live', '1').json({ deferred: req.path }));
            app14.use('/api/v1/frames', (req, res) => res.status(202).set('X-Reopened-Live', '1').json({ deferred: req.path }));
            const server14 = http.createServer(app14).listen(0);
            if (!server14.listening) await new Promise((ok) => server14.once('listening', ok));
            const base14 = `http://127.0.0.1:${server14.address().port}`;
            try {
                const res = await fetch(`${base14}/v1/frames/${reopenedVod.objId}/strip?from_ms=0&to_ms=2000&limit=1`);
                assert.strictEqual(res.status, 202, 'a strip whose recording reopened before ready defers instead of ready');
                assert.strictEqual(res.headers.get('x-reopened-live'), '1');
                assert.ok(!JSON.stringify(await res.json()).includes('frames'), 'no stale ready frames are advertised');
            } finally {
                await new Promise((ok) => server14.close(ok));
            }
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
                assert.strictEqual(activeStrip.status, 404, 'the cold path never serves a ready strip for an active recording');
                const activeMeta = await fetch(`${base5}/v1/frames/${pub.objId}?at_ms=1000`);
                assert.strictEqual(activeMeta.status, 404, 'the cold metadata path does not emit dead asset URLs for active recordings');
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
