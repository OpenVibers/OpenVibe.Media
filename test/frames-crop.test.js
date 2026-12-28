'use strict';
/**
 * Frames with a crop and a width, in batches, and a kept frame (docs/frames.md):
 *   GET /v1/frames/:id/image?at_ms&crop=x,y,w,h&w   POST /v1/frames/:id/batch   POST /v1/frames/:id/keep
 * A lavfi video of four coloured quadrants (red, lime / blue, yellow) at 1280x720 shows which part was cut.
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
        console.log('frames crop: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-frames-crop-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const video = path.join(process.env.VOD_PATH, 'quadrants.mp4');
    const q = (c) => `color=c=${c}:s=640x360:d=10:r=5`;
    const made = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', q('red'), '-f', 'lavfi', '-i', q('lime'),
        '-f', 'lavfi', '-i', q('blue'), '-f', 'lavfi', '-i', q('yellow'),
        '-filter_complex', '[0][1]hstack[t];[2][3]hstack[b];[t][b]vstack,format=yuv420p', '-c:v', 'mpeg4', '-q:v', '2', '-g', '5', video]);
    assert.strictEqual(made.status, 0, String(made.stderr));

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const auth = require('../server/auth');
    const sharp = require('sharp');
    const { createRoutes } = require('../server/frames/routes');
    const { frameShape, createFrameService } = require('../server/frames/service');
    const { createFrameTools } = require('../server/broadcasts/frame-tool');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const now = Math.floor(Date.now() / 1000);
    const tokenOf = (subject, sub) => jwt.sign({ iss: 'https://openvibe.network', sub, subject_id: subject, aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600 }, keys.privateKey, { algorithm: 'RS256' });
    const owner = { Authorization: `Bearer ${tokenOf(OWNER, 7)}` };
    const other = { Authorization: `Bearer ${tokenOf(OTHER, 8)}` };

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (title, visibility) => {
        const r = await db.createVod({ app_id: 'live', title, user_id: 7, file_path: video, file_size: fs.statSync(video).size, duration_seconds: 10, visibility });
        const obj = await model.getObjectByLegacyRef(`legacy:live:vod:${Number(r.lastInsertRowid)}`);
        assert.ok(obj && obj.lifecycle_status === 'ready');
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, obj.id]);
        return obj.id;
    };
    const pub = await mk('Public quadrants', 'public');
    const priv = await mk('Private quadrants', 'private');

    // checkRoom is the early room check before a kept frame is written; a gate holds callers there so a test can put
    // two keeps past it together (the window a quota check outside the admitting transaction leaves open).
    const derive = require('../server/jobs/derive');
    let gate = null;
    const extractions = [];
    const deriveJobs = { ...derive, checkRoom: async (...args) => { if (gate) await gate(); return derive.checkRoom(...args); },
        ffmpeg: (args, opts) => { extractions.push(args); return derive.ffmpeg(args, opts); } };
    const app = require('express')();
    app.use(createRoutes({ service: createFrameService({ deriveJobs }) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
        const res = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
        const buf = Buffer.from(await res.arrayBuffer());
        let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch { /* bytes */ }
        return { status: res.status, headers: res.headers, body: json, buf, text: buf.toString('utf8') };
    };
    const colour = async (buf) => {
        const s = await sharp(buf).stats();
        return s.channels.slice(0, 3).map((c) => Math.round(c.mean));
    };
    const near = (got, want, label) => assert.ok(got.every((v, i) => Math.abs(v - want[i]) < 40), `${label}: ${got} is not ${want}`);
    try {
        // A top-left crop is red, a bottom-right crop yellow; the 640 px default stays without crop or width.
        let r = await call(`/v1/frames/${pub}/image?at_ms=1000&crop=0,0,0.5,0.5&format=jpeg`);
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.match(r.headers.get('content-type'), /^image\/jpeg/);
        near(await colour(r.buf), [255, 0, 0], 'top-left');
        assert.deepStrictEqual([(await sharp(r.buf).metadata()).width, (await sharp(r.buf).metadata()).height], [640, 360]);
        r = await call(`/v1/frames/${pub}/image?at_ms=1000&crop=0.5,0.5,0.5,0.5&format=jpeg`);
        near(await colour(r.buf), [255, 255, 0], 'bottom-right');
        const plain = await sharp((await call(`/v1/frames/${pub}/image?at_ms=1000`)).buf).metadata();
        assert.deepStrictEqual([plain.width, plain.height], [640, 360], 'the default frame is still at most 640 px');

        // Width: above 640 when the picture has the pixels, never upscaled past the crop's real pixels.
        const wide = await sharp((await call(`/v1/frames/${pub}/image?at_ms=1000&w=1280`)).buf).metadata();
        assert.deepStrictEqual([wide.width, wide.height], [1280, 720]);
        const clamped = await sharp((await call(`/v1/frames/${pub}/image?at_ms=1000&crop=0,0,0.25,0.25&w=1920`)).buf).metadata();
        assert.deepStrictEqual([clamped.width, clamped.height], [320, 180], 'a width above the crop is clamped to its pixels');
        const small = await sharp((await call(`/v1/frames/${pub}/image?at_ms=1000&w=160`)).buf).metadata();
        assert.deepStrictEqual([small.width, small.height], [160, 90]);
        for (const bad of ['crop=0,0,0.5', 'crop=0.6,0,0.5,1', 'crop=0,0,0,1', 'crop=0,0,0.12345,1', 'crop=a,b,c,d', 'w=100', 'w=2000', 'w=1.5', 'crop=0,0,1,1&crop=0,0,1,1']) {
            const res = await call(`/v1/frames/${pub}/image?at_ms=1000&${bad}`);
            assert.strictEqual(res.status, 400, bad);
            assert.strictEqual(res.body.code, 'frames.invalid_request', bad);
        }
        assert.strictEqual(frameShape({ crop: '0,0,1,1', width: 640 }).key, '', 'the whole picture at 640 is the default shape');

        // Batch: 60 times inside the budget, from the cache the second time; 61 is refused.
        const times = Array.from({ length: 60 }, (_, i) => i * 150);
        const crop = { x: 0.5, y: 0, w: 0.5, h: 0.5 };
        r = await call(`/v1/frames/${pub}/batch`, { method: 'POST', body: { times_ms: times, crop, width: 1920, format: 'jpeg' } });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(r.body.schema, 'media.frames-batch-result@1');
        assert.strictEqual(r.body.frames.length, 60);
        assert.ok(r.body.budget_ms_used < 15000, `batch took ${r.body.budget_ms_used} ms`);
        assert.ok(r.body.frames.every((f) => f.width === 640 && f.height === 360 && f.mime === 'image/jpeg' && f.cached === false));
        near(await colour((await call(r.body.frames[3].url)).buf), [0, 255, 0], 'top-right batch frame');
        const again = await call(`/v1/frames/${pub}/batch`, { method: 'POST', body: { times_ms: times, crop, width: 1920, format: 'jpeg' } });
        assert.strictEqual(again.status, 200);
        assert.ok(again.body.frames.every((f) => f.cached === true), 'a second read is a cache hit');
        assert.deepStrictEqual(again.body.frames.map((f) => f.url), r.body.frames.map((f) => f.url));
        // Every frame is decoded and scaled on one thread: ffmpeg's own default (a thread per CPU it can see) fought over
        // the CPU quota of our test machines and the 60 frames above did not fit the 15 s budget there.
        const threadsOf = (args, flag) => args.filter((a, i) => args[i - 1] === flag);
        assert.ok(extractions.length >= 60, `${extractions.length} frame extractions`);
        assert.ok(extractions.every((args) => threadsOf(args, '-threads').join() === '1' && threadsOf(args, '-filter_threads').join() === '1'
            && args.indexOf('-threads') < args.indexOf('-i')), 'one decoder and one filter thread per frame');
        const over = await call(`/v1/frames/${pub}/batch`, { method: 'POST', body: { times_ms: [...times, 9000] } });
        assert.strictEqual(over.status, 400);
        assert.strictEqual(over.body.code, 'frames.invalid_request');
        assert.strictEqual((await call(`/v1/frames/${pub}/batch`, { method: 'POST', body: { times_ms: [1], extra: 1 } })).status, 400);
        const late = await call(`/v1/frames/${pub}/batch`, { method: 'POST', body: { times_ms: [2000, 60000] } });
        assert.strictEqual(late.status, 200, late.text.slice(0, 300));
        assert.deepStrictEqual([late.body.frames.map((f) => f.at_ms), late.body.missing_ms], [[2000], [60000]]);

        // The leaves differ per crop and width, and from the default frame at the same time.
        const leafOf = async (body) => (await call(`/v1/frames/${pub}/batch`, { method: 'POST', body: { times_ms: [2000], ...body } })).body.frames[0].url;
        const leaves = [await leafOf({}), await leafOf({ crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }), await leafOf({ crop: { x: 0, y: 0.5, w: 0.5, h: 0.5 } }),
            await leafOf({ crop: { x: 0, y: 0.5, w: 0.5, h: 0.5 }, width: 320 })];
        assert.strictEqual(new Set(leaves).size, 4, leaves.join('\n'));

        // Private is missing for anyone else, on every new route; the owner reads it.
        for (const headers of [{}, other]) {
            assert.strictEqual((await call(`/v1/frames/${priv}/image?at_ms=1000&crop=0,0,0.5,0.5`, { headers })).status, 404);
            assert.strictEqual((await call(`/v1/frames/${priv}/batch`, { method: 'POST', body: { times_ms: [1000] }, headers })).status, 404);
        }
        assert.strictEqual((await call(`/v1/frames/${priv}/batch`, { method: 'POST', body: { times_ms: [1000] }, headers: owner })).status, 200);

        // Keep: the owner only; a private derived JPEG asset with derived_from, the same one again, deleted with its source.
        assert.strictEqual((await call(`/v1/frames/${pub}/keep`, { method: 'POST', body: { at_ms: 1000 } })).status, 401);
        assert.strictEqual((await call(`/v1/frames/${pub}/keep`, { method: 'POST', body: { at_ms: 1000 }, headers: other })).status, 404, 'a public video is not yours to keep');
        assert.strictEqual((await call(`/v1/frames/${priv}/keep`, { method: 'POST', body: { at_ms: 1000 }, headers: other })).status, 404);
        const keep = await call(`/v1/frames/${pub}/keep`, { method: 'POST', body: { at_ms: 1000, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }, headers: owner });
        assert.strictEqual(keep.status, 201, keep.text.slice(0, 300));
        assert.deepStrictEqual([keep.body.source_id, keep.body.at_ms, keep.body.width, keep.body.height, keep.body.mime, keep.body.created], [pub, 1000, 640, 360, 'image/jpeg', true]);
        const kept = await model.getObject(keep.body.object_id);
        assert.deepStrictEqual([kept.kind, kept.visibility, kept.lifecycle_status, kept.mime_type, kept.owner_subject], ['asset', 'private', 'ready', 'image/jpeg', OWNER]);
        const rel = await db.get("SELECT to_object_id FROM media_relationships WHERE from_object_id = ? AND relation = 'derived_from'", [kept.id]);
        assert.strictEqual(rel.to_object_id, pub);
        near(await colour(fs.readFileSync(path.join(process.env.OBJECTS_PATH, 'live', kept.id))), [255, 0, 0], 'kept crop');
        const same = await call(`/v1/frames/${pub}/keep`, { method: 'POST', body: { at_ms: 1000, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }, headers: owner });
        assert.deepStrictEqual([same.status, same.body.object_id, same.body.created], [200, kept.id, false]);
        const whole = await call(`/v1/frames/${pub}/keep`, { method: 'POST', body: { at_ms: 1000 }, headers: owner });
        assert.strictEqual(whole.status, 201);
        assert.notStrictEqual(whole.body.object_id, kept.id);

        // Two keeps of the same frame at once (a double click, a retry after a timeout) keep one object, not two.
        const keptCount = async () => (await db.get("SELECT COUNT(*) AS n FROM media_objects WHERE kind = 'asset' AND lifecycle_status = 'ready' AND json_extract(metadata, '$.derived_from') = ?", [pub])).n;
        const before = await keptCount();
        const twice = await Promise.all([0, 1].map(() => call(`/v1/frames/${pub}/keep`, { method: 'POST', body: { at_ms: 3000 }, headers: owner })));
        assert.deepStrictEqual(twice.map((t) => t.status).sort(), [200, 201], twice.map((t) => t.text.slice(0, 200)).join('\n'));
        assert.strictEqual(twice[0].body.object_id, twice[1].body.object_id, 'both answers name the one kept object');
        assert.strictEqual(Number(await keptCount()), Number(before) + 1, 'one object is kept for one frame and shape');

        // Two keeps at once with room for one: the quota admits one and refuses the other (checked with the row it admits).
        const size = Number((await model.getObject(kept.id)).size_bytes);
        const used = Number((await db.get("SELECT COALESCE(SUM(size_bytes), 0) AS b FROM media_objects WHERE app_id = 'live' AND legacy_ref IS NULL AND lifecycle_status = 'ready'")).b);
        await db.run("UPDATE apps SET quota_bytes = ? WHERE app_id = 'live'", [used + Math.floor(size * 1.5)]);
        const waiting = [];
        gate = () => new Promise((resolve) => { waiting.push(resolve); if (waiting.length === 2) waiting.forEach((go) => go()); });
        const pair = await Promise.all([4000, 5000].map((at) => call(`/v1/frames/${pub}/keep`, { method: 'POST', body: { at_ms: at, crop: { x: 0, y: 0, w: 0.5, h: 0.5 } }, headers: owner })));
        assert.deepStrictEqual(pair.map((t) => t.status).sort(), [201, 413], pair.map((t) => t.text.slice(0, 200)).join('\n'));
        assert.strictEqual(pair.find((t) => t.status === 413).body.code, 'media.quota.exceeded');
        gate = null;
        await db.run("UPDATE apps SET quota_bytes = 0 WHERE app_id = 'live'");

        await db.run("UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = ov_now() WHERE id = ?", [pub]);
        assert.strictEqual((await model.getObject(kept.id)).lifecycle_status, 'deleted', 'a kept frame is deleted with its source');
        assert.strictEqual((await model.getObject(whole.body.object_id)).lifecycle_status, 'deleted');

        // MCP: media.frame.at takes a crop up to 640 px; media.frame.batch passes its shape through.
        const seen = [];
        const tools = createFrameTools({
            frames: { frameAt: async (id, at, p, o) => { seen.push(o); return {}; }, frameBatch: async (id, req) => { seen.push(req); return { frames: [] }; } },
            reads: { get: async () => ({ lifecycle: { state: 'ended' } }) },
        });
        const [atTool, , , batchTool] = tools;
        assert.strictEqual(batchTool.name, 'media.frame.batch');
        await atTool.run({ object_id: priv, at_ms: 5, crop }, { actor: OWNER });
        await assert.rejects(atTool.run({ object_id: priv, at_ms: 5, width: 1280 }, { actor: OWNER }), (e) => e.status === 400);
        await batchTool.run({ object_id: priv, times_ms: [1, 2], crop, width: 1920 }, { actor: OWNER });
        await assert.rejects(batchTool.run({ object_id: priv, times_ms: Array.from({ length: 61 }, (_, i) => i) }, { actor: OWNER }), (e) => e.status === 400);
        await assert.rejects(batchTool.run({ object_id: priv, times_ms: [1], crop: { x: 0.9, y: 0, w: 0.5, h: 1 } }, { actor: OWNER }), (e) => e.status === 400);
        assert.deepStrictEqual(seen, [{ format: 'webp', crop }, { times_ms: [1, 2], format: 'webp', crop, width: 1920 }]);
        console.log('frames crop: ok');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
