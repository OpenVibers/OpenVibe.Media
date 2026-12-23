'use strict';
/**
 * Pending on-demand frames (plan-media-brain-1217: "distinguish pending from completed output for on-demand work").
 *
 * pending-202-then-ready: with pendingAfterMs set, a frame rebuild still running after that wait answers 202
 * frames.pending with Retry-After, no-store and no frame URL; a retry joins the same build (one extraction); once the
 * build ends the next read is 200 from the cache without a second extraction.
 * image-route-pending: the image route answers the same 202 JSON instead of bytes.
 * no-pending-for-missing: a missing object stays 404 in pending mode; nothing hints that it exists.
 * off-by-default: without pendingAfterMs the same slow build is awaited and answers 200, never 202.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
        console.log('frame pending: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-frame-pending-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const derive = require('../server/jobs/derive');
    const config = require('../server/config');
    const sharp = require('sharp');
    const { createRoutes } = require('../server/frames/routes');
    const { createFrameService } = require('../server/frames/service');

    assert.strictEqual(config.frames.pendingAfterMs, 0, 'pending answers are off by default');

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const PNG = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#2f6fed' } }).png().toBuffer();
    const mkImage = async (name) => {
        const file = path.join(tmp, `${name}.img`);
        fs.writeFileSync(file, PNG);
        const id = await model.createObject({ app_id: 'live', kind: 'screenshot', visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'image/png', metadata: {} });
        await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: PNG.length });
        return id;
    };

    // A derive whose ffmpeg waits on a gate, counting extractions and signalling when each one has finished.
    const gatedDerive = () => {
        const g = { calls: 0, finished: [] };
        let open;
        g.gate = new Promise((r) => { open = r; });
        g.open = open;
        g.derive = Object.create(derive);
        g.derive.ffmpeg = async (...args) => {
            g.calls++;
            await g.gate;
            const out = await derive.ffmpeg(...args);
            g.finished.forEach((f) => f());
            return out;
        };
        g.whenFinished = () => new Promise((r) => g.finished.push(r));
        return g;
    };

    const servers = [];
    const serve = async (service) => {
        const app = require('express')();
        app.use(createRoutes({ service }));
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        servers.push(server);
        const base = 'http://127.0.0.1:' + server.address().port;
        return async (p) => {
            const res = await fetch(base + p, { signal: AbortSignal.timeout(10000) });   // a blocked answer fails, not hangs
            const buf = Buffer.from(await res.arrayBuffer());
            let body = null; try { body = JSON.parse(buf.toString('utf8')); } catch { /* bytes */ }
            return { status: res.status, headers: res.headers, body, text: buf.toString('utf8') };
        };
    };
    try {
        // ── pending-202-then-ready ──
        const slow = gatedDerive();
        const request = await serve(createFrameService({ deriveJobs: slow.derive, pendingAfterMs: 80 }));
        const id = await mkImage('slow');
        const first = await request(`/v1/frames/${id}?at_ms=0`);
        assert.strictEqual(first.status, 202, first.text.slice(0, 300));
        assert.strictEqual(first.body.status, 'pending');
        assert.strictEqual(first.body.code, 'frames.pending');
        assert.strictEqual(first.body.object_id, id);
        assert.strictEqual(first.body.at_ms, 0);
        assert.strictEqual(first.headers.get('retry-after'), '1');
        assert.strictEqual(first.body.retry_after_s, 1);
        assert.match(first.headers.get('cache-control'), /no-store/);
        assert.ok(!('frame' in first.body) && !/\/assets\//.test(first.text), 'a pending answer carries no frame URL');

        const again = await request(`/v1/frames/${id}?at_ms=0`);
        assert.strictEqual(again.status, 202, 'still building: pending again');
        assert.strictEqual(slow.calls, 1, 'the retry joined the running build instead of starting another');

        const finished = slow.whenFinished();
        slow.open();
        await finished;
        await new Promise((r) => setTimeout(r, 50));   // the encode and cache write after ffmpeg
        const ready = await request(`/v1/frames/${id}?at_ms=0`);
        assert.strictEqual(ready.status, 200, ready.text.slice(0, 300));
        assert.ok(ready.body.frame && ready.body.frame.url, 'the finished build is served as a frame');
        assert.strictEqual(slow.calls, 1, 'the background build is reused, not rebuilt');

        // ── image-route-pending ──
        const slowImage = gatedDerive();
        const requestImage = await serve(createFrameService({ deriveJobs: slowImage.derive, pendingAfterMs: 80 }));
        const imageId = await mkImage('slow-image');
        const img = await requestImage(`/v1/frames/${imageId}/image?at_ms=0`);
        assert.strictEqual(img.status, 202, img.text.slice(0, 300));
        assert.strictEqual(img.body.status, 'pending');
        assert.strictEqual(img.headers.get('retry-after'), '1');
        const imageDone = slowImage.whenFinished();
        slowImage.open();
        await imageDone;
        await new Promise((r) => setTimeout(r, 50));
        const bytes = await requestImage(`/v1/frames/${imageId}/image?at_ms=0`);
        assert.strictEqual(bytes.status, 200);
        assert.match(bytes.headers.get('content-type'), /^image\/webp/);

        // ── no-pending-for-missing ──
        const missing = await request('/v1/frames/med_01JAB2C3D4E5F6G7H8J9K0MNPQ?at_ms=0');
        assert.strictEqual(missing.status, 404, missing.text.slice(0, 300));

        // ── off-by-default ──
        const plain = gatedDerive();
        const requestPlain = await serve(createFrameService({ deriveJobs: plain.derive }));
        const plainId = await mkImage('plain');
        const waiting = requestPlain(`/v1/frames/${plainId}?at_ms=0`);
        setTimeout(() => plain.open(), 200);
        const answered = await waiting;
        assert.strictEqual(answered.status, 200, 'without pendingAfterMs the caller waits for the build: ' + answered.text.slice(0, 300));
        assert.ok(answered.body.frame && answered.body.frame.url);

        console.log('frame pending: a slow rebuild answers 202 frames.pending with Retry-After and no URL, retries share one build, the finished frame is then served; missing stays 404; off by default');
    } finally {
        servers.forEach((s) => s.close());
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
