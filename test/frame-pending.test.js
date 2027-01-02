'use strict';
/**
 * Pending on-demand frames (plan-media-brain-1217: "distinguish pending from completed output for on-demand work").
 *
 * pending-202-then-ready: with pendingAfterMs set, a frame rebuild still running after that wait answers 202
 * frames.pending with Retry-After, no-store and no frame URL; a retry joins the same build (one extraction); once the
 * build ends the next read is 200 from the cache without a second extraction. "Once the build ends" is awaited on the
 * build itself (a direct service read without a pending answer joins the running build), never on a timer: the
 * encode and cache write after ffmpeg take as long as a loaded machine makes them.
 * image-route-pending: the image route answers the same 202 JSON instead of bytes.
 * no-pending-for-missing: a missing object stays 404 in pending mode; nothing hints that it exists.
 * off-by-default: without pendingAfterMs the same slow build is awaited and answers 200, never 202.
 * search-waits: with pendingAfterMs set, a frame search whose marker frame takes longer than that wait still waits
 * within its own budget and answers 200 with the match (a pending answer is only for the single-frame routes).
 * mcp-tool-waits: the media.frame.at MCP tool, which shares the frame service, waits for the same slow build and
 * returns the frame instead of failing with "Frame data is unavailable".
 * failed-build-answers-error: a build that fails after its caller got 202 gives its error (503) to the next read,
 * instead of starting another build and answering 202 again for as long as the source keeps failing.
 * pending-rechecks-access: an object made private while its rebuild runs answers 404 when the wait ends, not 202.
 * shaped-image-pending: a cropped image read (main's crop/w on /image) can answer 202 too; a read of the whole frame
 * does not join the cropped build (each shape is its own build), and once built each serves its own picture.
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
    const { createFrameTools } = require('../server/broadcasts/frame-tool');
    const { createStore } = require('../server/timelines/store');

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

    // A derive whose ffmpeg waits on a gate, counting extractions.
    const gatedDerive = () => {
        const g = { calls: 0 };
        let open;
        g.gate = new Promise((r) => { open = r; });
        g.open = open;
        g.derive = Object.create(derive);
        g.derive.ffmpeg = async (...args) => {
            g.calls++;
            await g.gate;
            return derive.ffmpeg(...args);
        };
        return g;
    };

    // A derive whose ffmpeg is slower than the answer wait: it starts its own (longer) timer after the service armed
    // its pending timer, so the pending timer always fires first.
    const slowDerive = (ms) => {
        const d = Object.create(derive);
        d.ffmpeg = async (...args) => { await new Promise((r) => setTimeout(r, ms)); return derive.ffmpeg(...args); };
        return d;
    };
    // A derive whose every ffmpeg call waits on its own gate; calledN(n) resolves once call n has started.
    const steppedDerive = () => {
        const g = { calls: 0, gates: [], waiters: [] };
        const gate = (i) => g.gates[i] || (g.gates[i] = (() => { let open; const p = new Promise((r) => { open = r; }); p.open = open; return p; })());
        g.release = (i, value) => gate(i).open(value);
        g.calledN = (n) => (g.calls >= n ? Promise.resolve() : new Promise((r) => g.waiters.push({ n, r })));
        g.derive = Object.create(derive);
        g.derive.ffmpeg = async (...args) => {
            const i = ++g.calls;
            g.waiters.filter((w) => w.n <= i).forEach((w) => w.r());
            g.waiters = g.waiters.filter((w) => w.n > i);
            const how = await gate(i);
            if (how === 'fail') return { ok: false, stderr: 'decoder failed' };
            return derive.ffmpeg(...args);
        };
        return g;
    };

    // The reader the HTTP routes see without credentials; a direct service read as it waits for a running build.
    const ANON = { type: 'anonymous' };
    const servers = [];
    const serve = async (service) => {
        const app = require('express')();
        app.use(require('express').json({ limit: '64kb' }));
        app.use(createRoutes({ service }));
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        servers.push(server);
        const base = 'http://127.0.0.1:' + server.address().port;
        const send = async (p, init = {}) => {
            const res = await fetch(base + p, { ...init, signal: AbortSignal.timeout(10000) });   // a blocked answer fails, not hangs
            const buf = Buffer.from(await res.arrayBuffer());
            let body = null; try { body = JSON.parse(buf.toString('utf8')); } catch { /* bytes */ }
            return { status: res.status, headers: res.headers, body, bytes: buf, text: buf.toString('utf8') };
        };
        const get = (p) => send(p);
        get.post = (p, body) => send(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return get;
    };
    try {
        // ── pending-202-then-ready ──
        const slow = gatedDerive();
        const slowService = createFrameService({ deriveJobs: slow.derive, pendingAfterMs: 80 });
        const request = await serve(slowService);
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

        slow.open();
        await slowService.frameAt(id, 0, ANON);   // joins the running build and returns when it has ended
        const ready = await request(`/v1/frames/${id}?at_ms=0`);
        assert.strictEqual(ready.status, 200, ready.text.slice(0, 300));
        assert.ok(ready.body.frame && ready.body.frame.url, 'the finished build is served as a frame');
        assert.strictEqual(slow.calls, 1, 'the background build is reused, not rebuilt');

        // ── image-route-pending ──
        const slowImage = gatedDerive();
        const imageService = createFrameService({ deriveJobs: slowImage.derive, pendingAfterMs: 80 });
        const requestImage = await serve(imageService);
        const imageId = await mkImage('slow-image');
        const img = await requestImage(`/v1/frames/${imageId}/image?at_ms=0`);
        assert.strictEqual(img.status, 202, img.text.slice(0, 300));
        assert.strictEqual(img.body.status, 'pending');
        assert.strictEqual(img.headers.get('retry-after'), '1');
        slowImage.open();
        await imageService.frameImage(imageId, 0, ANON);
        const bytes = await requestImage(`/v1/frames/${imageId}/image?at_ms=0`);
        assert.strictEqual(bytes.status, 200, bytes.text.slice(0, 300));
        assert.strictEqual(slowImage.calls, 1, 'the background build is reused, not rebuilt');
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

        // ── search-waits ──
        const searchService = createFrameService({ deriveJobs: slowDerive(150), pendingAfterMs: 20 });
        const searchBase = await serve(searchService);
        const searchId = await mkImage('slow-search');
        await createStore().upsertMarker(searchId, 'robot_intro', { at_ms: 0, kind: 'chapter' }, 'test');
        const found = await searchBase.post(`/v1/frames/${searchId}/search`, { query: 'robot', from_ms: 0, to_ms: 1000 });
        assert.strictEqual(found.status, 200, 'search waits for its frame within its own budget: ' + found.text.slice(0, 300));
        assert.strictEqual(found.body.matches.length, 1);
        assert.ok(found.body.matches[0].frame.url);

        // ── mcp-tool-waits ──
        const toolService = createFrameService({ deriveJobs: slowDerive(150), pendingAfterMs: 20 });
        const [atTool] = createFrameTools({ frames: toolService, reads: { get: async () => ({ lifecycle: { state: 'ended' } }) } });
        const toolId = await mkImage('slow-tool');
        const toolOut = await atTool.run({ object_id: toolId, at_ms: 0 }, { actor: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' });
        assert.ok(toolOut && toolOut.frame && toolOut.frame.url, 'the MCP tool returns the slow frame');

        // ── failed-build-answers-error ──
        const stepped = steppedDerive();
        const requestStepped = await serve(createFrameService({ deriveJobs: stepped.derive, pendingAfterMs: 20 }));
        const failId = await mkImage('failing');
        const p1 = await requestStepped(`/v1/frames/${failId}?at_ms=0`);
        assert.strictEqual(p1.status, 202, p1.text.slice(0, 300));
        await stepped.calledN(1);
        // Fill the second worker slot and queue a third build: the third starts only once the first build has settled.
        assert.strictEqual((await requestStepped(`/v1/frames/${failId}?at_ms=0&format=jpeg`)).status, 202);
        await stepped.calledN(2);
        assert.strictEqual((await requestStepped(`/v1/frames/${failId}?at_ms=0&format=avif`)).status, 202);
        stepped.release(1, 'fail');
        await stepped.calledN(3);
        const failed = await requestStepped(`/v1/frames/${failId}?at_ms=0`);
        assert.strictEqual(failed.status, 503, 'the failed build answers its error to the next read: ' + failed.text.slice(0, 300));
        assert.strictEqual(failed.body.code, 'frames.unavailable');
        assert.strictEqual(stepped.calls, 3, 'reading the failure starts no new build');
        stepped.release(2); stepped.release(3);

        // ── shaped-image-pending ──
        // While the gate is shut every read is 202; once it opens, both builds are awaited on themselves (direct service
        // reads join them) before the HTTP reads, so a slow encode on a loaded machine cannot turn them into 202.
        const shaped = gatedDerive();
        const shapedService = createFrameService({ deriveJobs: shaped.derive, pendingAfterMs: 500 });
        const requestShaped = await serve(shapedService);
        const shapedId = await mkImage('shaped');
        const cropped = await requestShaped(`/v1/frames/${shapedId}/image?at_ms=0&crop=0,0,0.5,0.5`);
        assert.strictEqual(cropped.status, 202, 'a slow cropped frame is pending: ' + cropped.text.slice(0, 300));
        assert.strictEqual(cropped.body.code, 'frames.pending');
        assert.strictEqual(shaped.calls, 1);
        const whole = await requestShaped(`/v1/frames/${shapedId}/image?at_ms=0`);
        assert.strictEqual(whole.status, 202, whole.text.slice(0, 300));
        assert.strictEqual(shaped.calls, 2, 'the whole frame is its own build, not the cropped one');
        shaped.open();
        await shapedService.frameImage(shapedId, 0, ANON, { crop: '0,0,0.5,0.5' });
        await shapedService.frameImage(shapedId, 0, ANON);
        const croppedReady = await requestShaped(`/v1/frames/${shapedId}/image?at_ms=0&crop=0,0,0.5,0.5`);
        assert.strictEqual(croppedReady.status, 200, croppedReady.text.slice(0, 300));
        const wholeReady = await requestShaped(`/v1/frames/${shapedId}/image?at_ms=0`);
        assert.strictEqual(wholeReady.status, 200, wholeReady.text.slice(0, 300));
        const sizeOf = async (r) => { const m = await sharp(r.bytes).metadata(); return `${m.width}x${m.height}`; };
        assert.strictEqual(await sizeOf(croppedReady), '160x120', 'the cropped read gets the top left quarter');
        assert.strictEqual(await sizeOf(wholeReady), '640x480', 'the whole read gets the whole picture in the default 640 px box');
        assert.strictEqual(shaped.calls, 2, 'the finished builds are served, not rebuilt');

        // ── pending-rechecks-access ──
        // The object is made private while its rebuild runs: when the answer wait ends, the anonymous reader gets the
        // same 404 as a missing object (no 202 and no CORS header saying it exists), on both single-frame routes.
        let hideTarget = null, openHide;
        const hideGate = new Promise((r) => { openHide = r; });
        const hideDerive = Object.create(derive);
        hideDerive.ffmpeg = async (...args) => {
            await model.updateObject(hideTarget, { visibility: 'private' });
            await hideGate;
            return derive.ffmpeg(...args);
        };
        const requestHide = await serve(createFrameService({ deriveJobs: hideDerive, pendingAfterMs: 1000 }));
        for (const route of ['', '/image']) {
            hideTarget = await mkImage('hidden' + route.replace('/', '-'));
            const hidden = await requestHide(`/v1/frames/${hideTarget}${route}?at_ms=0`);
            assert.strictEqual(hidden.status, 404, `made private during the wait (${route || 'metadata'}): ` + hidden.text.slice(0, 300));
            assert.strictEqual(hidden.headers.get('access-control-allow-origin'), null);
            assert.ok(!/pending/.test(hidden.text), 'nothing says a build is pending');
        }
        openHide();

        console.log('frame pending: a slow rebuild answers 202 frames.pending with Retry-After and no URL, retries share one build, the finished frame is then served; missing stays 404; off by default; search and the MCP tool still wait; a failed build answers its error to the next read; access is rechecked before a pending answer');
    } finally {
        servers.forEach((s) => s.close());
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
