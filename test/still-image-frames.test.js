'use strict';
/**
 * Still-image frame evidence (plan-frames "one pipeline for every kind of media"; media/frame.v1.json):
 * an eligible raster image object has exactly one frame at elapsed 0, encoded and cached as WebP/JPEG/AVIF under the
 * same access, generation, strip and retention rules as finished video objects.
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
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
        console.log('still-image frames: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-still-frames-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const auth = require('../server/auth');
    const contracts = require('openvibe-contracts');
    const sharp = require('sharp');
    const { createRoutes } = require('../server/frames/routes');
    const { createFrameService } = require('../server/frames/service');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const now = Math.floor(Date.now() / 1000);
    const ownerToken = jwt.sign({ iss: 'https://openvibe.network', sub: 7, subject_id: OWNER, aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600 }, keys.privateKey, { algorithm: 'RS256' });

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const PNG = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#2f6fed' } }).png().toBuffer();
    const mkImage = async (name, { visibility = 'public', mime = 'image/png', bytes = PNG, owner = null } = {}) => {
        const file = path.join(tmp, `${name}.img`);
        fs.writeFileSync(file, bytes);
        const id = await model.createObject({ app_id: 'live', kind: 'screenshot', visibility, lifecycle_status: 'ready',
            mime_type: mime, owner_subject: owner, owner_user_id: owner ? 7 : null, metadata: {} });
        await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length });
        return { id, file };
    };
    const pub = await mkImage('public');
    const priv = await mkImage('private', { visibility: 'private', owner: OWNER });
    const gone = await mkImage('gone');
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20"/></svg>');
    const svg = await mkImage('svg', { mime: 'image/svg+xml', bytes: svgBytes });
    const audio = await mkImage('audio', { mime: 'audio/mpeg', bytes: Buffer.from('ID3fake-audio') });

    const app = require('express')();
    app.use(createRoutes());
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const request = async (p, headers = {}) => {
        const res = await fetch(base + p, { headers });
        const buf = Buffer.from(await res.arrayBuffer());
        let body = null; try { body = JSON.parse(buf.toString('utf8')); } catch { /* image bytes */ }
        return { status: res.status, headers: res.headers, body, buf, text: buf.toString('utf8') };
    };
    try {
        // One sample at elapsed 0: metadata validates, image bytes are the encoded variant, and both routes agree.
        const meta = await request(`/v1/frames/${pub.id}?at_ms=0`);
        assert.strictEqual(meta.status, 200, meta.text.slice(0, 300));
        assert.strictEqual(meta.headers.get('cache-control'), 'private, no-store');
        assert.strictEqual(meta.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(contracts.validate('media.frames-at-result@1', meta.body).valid, true, JSON.stringify(meta.body));
        assert.deepStrictEqual([meta.body.object_id, meta.body.at_ms], [pub.id, 0]);
        assert.strictEqual(meta.body.frame.mime, 'image/webp');
        assert.strictEqual(meta.body.frame.source, 'sampled');
        assert.deepStrictEqual(meta.body.frame.reasons, ['base']);
        assert.ok(meta.body.frame.width > 0 && meta.body.frame.width <= 640 && meta.body.frame.height > 0 && meta.body.frame.height <= 640);
        const img = await request(meta.body.frame.url);
        assert.strictEqual(img.status, 200);
        assert.match(img.headers.get('content-type') || '', /^image\/webp/);
        const decoded = await sharp(img.buf).metadata();
        assert.strictEqual(decoded.format, 'webp');
        assert.strictEqual(decoded.width, meta.body.frame.width);
        assert.strictEqual(decoded.height, meta.body.frame.height);
        const direct = await request(`/v1/frames/${pub.id}/image?at_ms=0`);
        assert.strictEqual(direct.status, 200);
        assert.ok(direct.buf.equals(img.buf), 'the image route serves the same cached still');
        const alias = await request(`/api/v1/frames/${pub.id}/image?at_ms=0&format=jpeg`);
        assert.strictEqual(alias.status, 200);
        assert.match(alias.headers.get('content-type') || '', /^image\/jpeg/);
        assert.strictEqual((await sharp(alias.buf).metadata()).format, 'jpeg');
        const avif = await request(`/v1/frames/${pub.id}?at_ms=0&format=avif`);
        assert.strictEqual(avif.status, 200);
        assert.strictEqual(avif.body.frame.mime, 'image/avif');
        assert.notStrictEqual(avif.body.frame.url, meta.body.frame.url);

        // A still has no fabricated duration: any other elapsed offset is not available, and bad inputs stay 400.
        const later = await request(`/v1/frames/${pub.id}?at_ms=1`);
        assert.strictEqual(later.status, 404);
        assert.strictEqual(later.body.code, 'frames.not_available');
        assert.strictEqual((await request(`/v1/frames/${pub.id}/image?at_ms=5000`)).status, 404);
        assert.strictEqual((await request(`/v1/frames/${pub.id}`)).status, 400);
        assert.strictEqual((await request(`/v1/frames/${pub.id}?at_ms=0&format=bmp`)).status, 400);

        // Strip: the half-open window [0, to) includes the one sample; windows after zero have no frame.
        const strip = await request(`/v1/frames/${pub.id}/strip?from_ms=0&to_ms=5000&limit=2`);
        assert.strictEqual(strip.status, 200, strip.text.slice(0, 300));
        assert.strictEqual(contracts.validate('media.frames-strip-result@1', strip.body).valid, true, JSON.stringify(strip.body));
        assert.deepStrictEqual(strip.body.frames.recent.map((f) => f.at_ms), [0]);
        assert.strictEqual((await request(strip.body.frames.recent[0].url)).status, 200);
        const emptyStrip = await request(`/v1/frames/${pub.id}/strip?from_ms=1000&to_ms=5000`);
        assert.strictEqual(emptyStrip.status, 404);
        assert.strictEqual(emptyStrip.body.code, 'frames.not_available');

        // Private images keep canonical access on metadata, bytes and retained assets; missing/inaccessible look alike.
        const hidden = await request(`/v1/frames/${priv.id}?at_ms=0`);
        const missing = await request('/v1/frames/med_00000000000000000000000000?at_ms=0');
        assert.strictEqual(hidden.status, 404);
        assert.strictEqual(hidden.body.code, missing.body.code);
        const owned = await request(`/v1/frames/${priv.id}?at_ms=0`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(owned.status, 200, owned.text.slice(0, 200));
        assert.strictEqual((await request(owned.body.frame.url)).status, 404, 'a private cached still needs current access');
        assert.strictEqual((await request(owned.body.frame.url, { Authorization: 'Bearer ' + ownerToken })).status, 200);
        await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [priv.id]);
        assert.strictEqual((await request(owned.body.frame.url)).status, 200);
        await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [priv.id]);
        assert.strictEqual((await request(owned.body.frame.url)).status, 404, 'revoking access invalidates the cached still URL');

        // Eligible raster only: SVG and audio objects offer no frames; missing object ids stay hidden.
        assert.strictEqual((await request(`/v1/frames/${svg.id}?at_ms=0`)).status, 404);
        assert.strictEqual((await request(`/v1/frames/${audio.id}?at_ms=0`)).status, 404);

        // Retained cached frames survive their source: the exact cached still stays addressable by at_ms and bytes
        // through the durable index, while a still whose source disappears before any frame was built is 410.
        const goneFresh = await mkImage('gone-fresh');
        const beforeGone = await request(`/v1/frames/${gone.id}?at_ms=0`);
        assert.strictEqual(beforeGone.status, 200);
        fs.renameSync(gone.file, gone.file + '.moved');
        fs.renameSync(goneFresh.file, goneFresh.file + '.moved');
        const retained = await request(beforeGone.body.frame.url);
        assert.strictEqual(retained.status, 200, 'the retained cached still remains served after its source disappears');
        const retainedMeta = await request(`/v1/frames/${gone.id}?at_ms=0`);
        assert.strictEqual(retainedMeta.status, 200, retainedMeta.text.slice(0, 300));
        assert.strictEqual(retainedMeta.body.frame.url, beforeGone.body.frame.url, 'the cached still metadata stays addressable after source removal');
        const retainedImage = await request(`/v1/frames/${gone.id}/image?at_ms=0`);
        assert.strictEqual(retainedImage.status, 200);
        assert.match(retainedImage.headers.get('content-type') || '', /^image\/webp/);
        const rebuild = await request(`/v1/frames/${goneFresh.id}?at_ms=0`);
        assert.strictEqual(rebuild.status, 410);
        assert.strictEqual(rebuild.body.code, 'frames.vod_gone');
        fs.renameSync(gone.file + '.moved', gone.file);
        fs.renameSync(goneFresh.file + '.moved', goneFresh.file);

        // Empty still requests reject before resolving/queueing even when the worker queue is full, while a
        // cached frame-0 strip is served from the warm path without entering it.
        {
            const warmRoot = dir('objects-still-warm');
            const realDerive = require('../server/jobs/derive');
            let block = false, entered = 0, releaseGate;
            const gate = new Promise((resolve) => { releaseGate = resolve; });
            const wrapped = { ...realDerive, ffmpeg: async (...args) => {
                if (block) { entered++; await gate; return { ok: false, stderr: 'Invalid data found when processing input' }; }
                return await realDerive.ffmpeg(...args);
            } };
            const service = createFrameService({ deriveJobs: wrapped, config: { objects: { path: warmRoot } } });
            const appW = require('express')();
            appW.use(createRoutes({ service }));
            const srvW = http.createServer(appW).listen(0);
            if (!srvW.listening) await new Promise((ok) => srvW.once('listening', ok));
            const baseW = `http://127.0.0.1:${srvW.address().port}`;
            const getW = async (p) => {
                const res = await fetch(baseW + p);
                const text = await res.text();
                let body = null; try { body = JSON.parse(text); } catch { /* bytes */ }
                return { status: res.status, body };
            };
            const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise((ok) => setTimeout(ok, 10)); } return false; };
            const bounded = (url, ms = 8000) => {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), ms);
                return fetch(url, { signal: ctrl.signal }).then((r) => r.arrayBuffer()).catch(() => {}).finally(() => clearTimeout(timer));
            };
            const cold = [];
            try {
                const warm = await getW(`/v1/frames/${pub.id}?at_ms=0`);
                assert.strictEqual(warm.status, 200, 'still frame 0 primes the warm cache');
                const fillers = [];
                for (let i = 0; i < 35; i++) fillers.push(await mkImage('filler' + i));
                block = true;
                for (let i = 0; i < 2; i++) cold.push(bounded(`${baseW}/v1/frames/${fillers[i].id}?at_ms=0`));
                assert.ok(await until(() => entered >= 2), 'two unrelated decodes occupy both workers');
                for (let i = 2; i < 34; i++) cold.push(bounded(`${baseW}/v1/frames/${fillers[i].id}?at_ms=0`));
                // Wait for confirmed queue admission with a bounded probe (a full queue answers 429 at once;
                // a probe that slips in is aborted and bounded so cleanup never waits on the blocked workers).
                let saturated = false;
                const saturateBy = Date.now() + 3000;
                while (!saturated && Date.now() < saturateBy) {
                    const ctrl = new AbortController();
                    const timer = setTimeout(() => ctrl.abort(), 150);
                    try {
                        const res = await fetch(`${baseW}/v1/frames/${fillers[34].id}?at_ms=0`, { signal: ctrl.signal });
                        if (res.status === 429) saturated = true;
                        await res.arrayBuffer().catch(() => {});
                    } catch { /* probe entered the queue and was aborted; the 32 real probes fill it */ }
                    finally { clearTimeout(timer); }
                }
                assert.ok(saturated, 'the cold queue is confirmed full for an uncached still');
                for (const pathW of [
                    `/v1/frames/${pub.id}?at_ms=1`,
                    `/v1/frames/${pub.id}/image?at_ms=5000`,
                    `/v1/frames/${pub.id}/strip?from_ms=1000&to_ms=5000`,
                ]) {
                    const r = await getW(pathW);
                    assert.strictEqual(r.status, 404, `empty still request stays 404 under load: ${pathW}`);
                    assert.strictEqual(r.body && r.body.code, 'frames.not_available', pathW);
                }
                const cachedStrip = await getW(`/v1/frames/${pub.id}/strip?from_ms=0&to_ms=5000&limit=2`);
                assert.strictEqual(cachedStrip.status, 200, `a cached still strip stays immediately ready under load: ${JSON.stringify(cachedStrip.body)}`);
                assert.deepStrictEqual(cachedStrip.body.frames.recent.map((f) => f.at_ms), [0]);
            } finally {
                releaseGate();
                await Promise.allSettled(cold);
                await new Promise((ok) => srvW.close(ok));
            }
        }

        // A changed image source invalidates old generation-bound asset links.
        const changed = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#e5484d' } }).png().toBuffer();
        fs.writeFileSync(pub.file, changed);
        const oldAsset = await request(meta.body.frame.url);
        assert.strictEqual(oldAsset.status, 404, 'old still generation link is refused after the source changed');

        console.log('still-image frames: one sample at 0, WebP/JPEG/AVIF variants, strip at 0, access and retained assets ok');
    } finally {
        await new Promise((r) => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
        await globalThis.__ovMediaTestDbClose?.();
    }
})().catch((err) => { console.error(err); process.exit(1); });
