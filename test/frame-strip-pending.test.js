'use strict';
/**
 * A frame strip that runs out of its work budget (MEDIA_FRAMES_STRIP_PENDING, off by default) answers 202 with the
 * frames it finished as a ready subwindow, or a status-only pending strip when none finished, with Retry-After;
 * a retry finishes from the cache. Failed work, denial, removal and the MCP tool path keep their answers, and with
 * the switch off the same slow strip is still 503.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
        console.log('frame strip pending: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-strip-pending-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';
    delete process.env.MEDIA_FRAMES_STRIP_PENDING;
    const video = path.join(process.env.VOD_PATH, 'clip.mp4');
    fs.copyFileSync(path.join(__dirname, 'fixtures/live-timeline/synthetic-cmaf.mp4'), video);

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const contracts = require('openvibe-contracts');
    const config = require('../server/config');
    const realAccess = require('../server/timelines/access');
    const { createRoutes } = require('../server/frames/routes');
    const { createFrameService } = require('../server/frames/service');
    const realDerive = require('../server/jobs/derive');
    assert.strictEqual(config.frames.stripPending, false, 'the switch is off by default');

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (title) => {
        const r = await db.createVod({ app_id: 'live', title, user_id: 7, file_path: video, file_size: fs.statSync(video).size, duration_seconds: 9, visibility: 'public' });
        const obj = await model.getObjectByLegacyRef(`legacy:live:vod:${Number(r.lastInsertRowid)}`);
        assert.ok(obj && obj.lifecycle_status === 'ready');
        return obj.id;
    };

    // An ffmpeg whose extraction at chosen seconds hangs until its own deadline (then fails like a killed run),
    // or fails at once; every extraction is counted by its seek second.
    const hang = new Set(), fail = new Set(), calls = new Map();
    let onHang = () => {};
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    // A probe that hangs until its own deadline (then fails like a killed ffprobe).
    let probeHang = false;
    const probeTimeouts = [];
    const deriveJobs = { ...realDerive, probeStreams: async (source, opts = {}) => {
        if (probeHang) probeTimeouts.push(opts.timeoutMs);
        if (probeHang) { await sleep(opts.timeoutMs || 60000); throw new Error('ffprobe killed'); }
        return await realDerive.probeStreams(source, opts);
    }, ffmpeg: async (args, opts = {}) => {
        const i = args.indexOf('-ss');
        if (i < 0) return await realDerive.ffmpeg(args, opts);
        const at = Number(args[i + 1]);
        calls.set(at, (calls.get(at) || 0) + 1);
        if (fail.has(at)) return { ok: false, code: 1, stderr: 'Conversion failed' };
        if (hang.has(at)) { onHang(at); await sleep(opts.timeoutMs || 30000); return { ok: false, code: -1, stderr: '\n[timed out]' }; }
        return await realDerive.ffmpeg(args, opts);
    } };
    let deny = false;
    // Per object: withdraw access, or stall every lookup, from the moment its first authorization has answered.
    const denyIds = new Set(), stallIds = new Set(), afterAuthorize = new Map();
    const objectAccess = { ...realAccess, objectFor: async (...args) => {
        const id = String(args[0]);
        if (stallIds.has(id)) return await new Promise(() => {});
        if (deny || denyIds.has(id)) throw Object.assign(new Error('gone'), { status: 404 });
        const obj = await realAccess.objectFor(...args);
        const then = afterAuthorize.get(id);
        if (then) { afterAuthorize.delete(id); then(); }
        return obj;
    } };

    const serve = async (service) => {
        const app = require('express')();
        app.use(createRoutes({ service }));
        const server = http.createServer(app);
        await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
        const base = `http://127.0.0.1:${server.address().port}`;
        const get = async (p) => {
            const res = await fetch(base + p);
            const text = await res.text();
            let body = null; try { body = JSON.parse(text); } catch { /* bytes */ }
            return { status: res.status, headers: res.headers, body, text };
        };
        return { get, close: () => new Promise((ok) => server.close(ok)) };
    };
    const BUDGET = 1600;
    const on = createFrameService({ deriveJobs, objectAccess, stripBudgetMs: BUDGET, stripPending: true });
    const off = createFrameService({ deriveJobs, objectAccess, stripBudgetMs: BUDGET });
    const live = await serve(on);
    const plain = await serve(off);
    const reset = () => {
        hang.clear(); fail.clear(); calls.clear(); deny = false; onHang = () => {};
        denyIds.clear(); stallIds.clear(); afterAuthorize.clear(); probeHang = false;
    };
    try {
        // 1. The second frame outruns the budget: 202 with the first frame as a ready subwindow [0, 5000).
        {
            const id = await mk('Partial strip');
            reset(); hang.add(5);
            const started = Date.now();
            // Two identical requests at once share the work and both answer pending.
            const [r, twin] = await Promise.all([1, 2].map(() => live.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=9000&limit=2`)));
            const elapsed = Date.now() - started;
            assert.strictEqual(r.status, 202, r.text.slice(0, 300));
            assert.strictEqual(twin.status, 202, twin.text.slice(0, 300));
            assert.deepStrictEqual(twin.body, r.body);
            assert.strictEqual(calls.get(0), 1, 'one extraction served both requests');
            assert.ok(elapsed < BUDGET + 400, `answered within the budget (${elapsed} ms)`);
            assert.strictEqual(r.headers.get('retry-after'), '2');
            assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
            assert.strictEqual(contracts.validate('media.frames-strip-result@1', r.body).valid, true, JSON.stringify(r.body));
            assert.deepStrictEqual([r.body.object_id, r.body.from_ms, r.body.to_ms], [id, 0, 5000], 'the answer covers only the finished subwindow');
            assert.strictEqual(r.body.frames.status, 'ready');
            assert.deepStrictEqual(r.body.frames.recent.map((f) => f.at_ms), [0]);
            const asset = await live.get(r.body.frames.recent[0].url);
            assert.strictEqual(asset.status, 200, 'the finished frame is served by the real asset route');

            // The same request again once the slow frame can be built: 200 for the whole window, frame 0 from cache.
            hang.clear();
            const again = await live.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=9000&limit=2`);
            assert.strictEqual(again.status, 200, again.text.slice(0, 300));
            assert.strictEqual(again.headers.get('retry-after'), null);
            assert.strictEqual(again.body.to_ms, 9000);
            assert.deepStrictEqual(again.body.frames.recent.map((f) => f.at_ms), [0, 5000]);
            assert.strictEqual(calls.get(0), 1, 'the finished frame was not rebuilt on the retry');
        }

        // 2. Nothing finished: 202 with a status-only pending strip, no URL anywhere.
        {
            const id = await mk('Nothing finished');
            reset(); hang.add(0);
            const r = await live.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=4000&limit=1`);
            assert.strictEqual(r.status, 202, r.text.slice(0, 300));
            assert.strictEqual(r.headers.get('retry-after'), '2');
            assert.deepStrictEqual(r.body, { object_id: id, from_ms: 0, to_ms: 4000, frames: { status: 'pending' } });
            assert.strictEqual(contracts.validate('media.frames-strip-result@1', r.body).valid, true);
            assert.ok(!/\/assets\/|image\?/.test(r.text), 'a pending strip publishes no URL');
        }

        // 3. Switch off: the same slow strip stays 503 frames.unavailable.
        {
            const id = await mk('Switch off');
            reset(); hang.add(5);
            const r = await plain.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=9000&limit=2`);
            assert.strictEqual(r.status, 503, r.text.slice(0, 300));
            assert.strictEqual(r.body.code, 'frames.unavailable');
        }

        // 4. Failed work is not pending: a quick ffmpeg failure on the second frame stays 503.
        {
            const id = await mk('Failed frame');
            reset(); fail.add(5);
            const r = await live.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=9000&limit=2`);
            assert.strictEqual(r.status, 503, r.text.slice(0, 300));
            assert.strictEqual(r.body.code, 'frames.unavailable');
        }

        // 5. Access gone while the slow frame was built: the partial answer is rechecked and is 404, not 202.
        {
            const id = await mk('Denied while waiting');
            reset(); hang.add(5); onHang = () => { deny = true; };
            const r = await live.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=9000&limit=2`);
            assert.strictEqual(r.status, 404, r.text.slice(0, 300));
            assert.strictEqual(r.body.code, 'resource.not_found');
            assert.ok(!/\/assets\//.test(r.text));
        }

        // 6. A strip still queued behind busy workers when its build time ends is pending, not failed.
        {
            const busy = await mk('Busy workers');
            const id = await mk('Queued strip');
            reset(); hang.add(7); hang.add(8);
            const slow = [live.get(`/v1/frames/${busy}?at_ms=7000`), live.get(`/v1/frames/${busy}?at_ms=8000`)];
            const end = Date.now() + 3000;
            while ((calls.get(7) || 0) + (calls.get(8) || 0) < 2 && Date.now() < end) await sleep(10);
            const r = await live.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=4000&limit=1`);
            assert.strictEqual(r.status, 202, r.text.slice(0, 300));
            assert.strictEqual(r.body.frames.status, 'pending');
            assert.strictEqual(calls.get(0), undefined, 'the queued strip never started a rebuild');

            // 6b. Access withdrawn while the strip sat in the queue: the status-only pending answer is rechecked
            // and is 404 like a missing id, not 202 with the object id.
            const withdrawn = await mk('Withdrawn while queued');
            afterAuthorize.set(withdrawn, () => denyIds.add(withdrawn));
            const gone = await live.get(`/v1/frames/${withdrawn}/strip?from_ms=0&to_ms=4000&limit=1`);
            assert.strictEqual(gone.status, 404, gone.text.slice(0, 300));
            assert.strictEqual(gone.body.code, 'resource.not_found');
            assert.ok(!gone.text.includes(withdrawn), 'a denied caller does not get the object id back');

            // 6c. The access recheck does not answer within the budget: unknown access is not pending; it stays 503.
            const stalled = await mk('Recheck stalls');
            afterAuthorize.set(stalled, () => stallIds.add(stalled));
            const started = Date.now();
            const unknown = await live.get(`/v1/frames/${stalled}/strip?from_ms=0&to_ms=4000&limit=1`);
            assert.strictEqual(unknown.status, 503, unknown.text.slice(0, 300));
            assert.strictEqual(unknown.body.code, 'frames.unavailable');
            assert.ok(Date.now() - started < BUDGET + 400, 'the stalled recheck is still answered within the budget');
            assert.strictEqual(calls.get(0), undefined);
            await Promise.allSettled(slow);
        }

        // 6d. A probe that outruns the build time: nothing finished, so a status-only pending strip (after the recheck)...
        {
            const id = await mk('Slow probe');
            reset(); probeHang = true;
            const r = await live.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=4000&limit=1`);
            assert.strictEqual(r.status, 202, r.text.slice(0, 300));
            assert.deepStrictEqual(r.body, { object_id: id, from_ms: 0, to_ms: 4000, frames: { status: 'pending' } });
            // The probe is cut at the build deadline (a quarter of this budget before its end), not at the end itself,
            // so the recheck of that pending answer does not race the caller's deadline.
            assert.ok(probeTimeouts.length === 1 && probeTimeouts[0] <= BUDGET - BUDGET / 4, `probe deadline ${probeTimeouts}`);
        }
        // ...and 404 when access was withdrawn while the probe ran.
        {
            const id = await mk('Slow probe, withdrawn');
            reset(); probeHang = true;
            afterAuthorize.set(id, () => denyIds.add(id));
            const r = await live.get(`/v1/frames/${id}/strip?from_ms=0&to_ms=4000&limit=1`);
            assert.strictEqual(r.status, 404, r.text.slice(0, 300));
            assert.strictEqual(r.body.code, 'resource.not_found');
        }

        // 7. The twin path: a caller that does not ask for pending (the MCP strip tool) still gets 503.
        {
            const id = await mk('Tool caller');
            reset(); hang.add(5);
            await assert.rejects(on.frameStrip(id, 0, 9000, { type: 'anonymous' }, { limit: 2 }),
                (err) => err.status === 503 && err.code === 'frames.unavailable');
        }
        console.log('frame strip pending: ok');
    } finally {
        reset();
        await live.close();
        await plain.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
