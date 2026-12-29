'use strict';
// object.waveform, object.sprite (WS-G task 13) and object.frames (12-12): preview variants made as jobs through the jobs API.
// Each makes a private `asset` object (PNG / JPEG) derived from the source and recorded as its variant;
// the sprite's layout (frames, interval, grid, tile size) is in its metadata and matches the image; a
// source with no audio has no waveform and one with no video no sprite (permanent failures); the source
// is untouched.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-previews-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.PASTES_PATH = dir('pastes');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.MEDIA_JOBS_POLL_MS = '50';
    process.env.MEDIA_HLS_ENABLED = '1';   // the timeline sprite path (08:58 retry scenario); row-less sources still seek
    process.env.MEDIA_INVARIANT_SCAN_HOURS = '0';
    process.env.MEDIA_UPLOAD_MIN_FREE_MB = '0';
    const stub = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
            res.statusCode = 404; res.end('{}');
        });
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(25); } return false; };
    const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
    const size = (file) => { const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' }); return r.stdout.trim(); };

    (async () => {
        // The layout alone: at most one frame per 2 s (its default floor), a full grid, 16:9 tiles.
        const { spriteLayout } = require('../server/jobs/previews');
        assert.deepStrictEqual(spriteLayout(6, { frames: 100, columns: 10, tile_width: 160 }), { count: 3, interval_seconds: 2, columns: 3, rows: 1, tile_width: 160, tile_height: 90 });
        assert.deepStrictEqual(spriteLayout(43083, { frames: 100, columns: 10, tile_width: 160 }), { count: 100, interval_seconds: 430.83, columns: 10, rows: 10, tile_width: 160, tile_height: 90 });
        assert.strictEqual(spriteLayout(1, { frames: 100, columns: 10, tile_width: 160 }).count, 1);
        if (!hasFfmpeg) { console.log('preview jobs: skipped (ffmpeg not found)'); process.exit(0); }

        await new Promise((r) => stub.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${stub.address().port}`;
        const db = require('../server/db/database');
        const conn = db.getDb();
        await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
        const events = require('../server/events');
        events.init({ eventsUrl: base, clientSecret: 's', networkUrl: base, intervalMs: 60000 });
        const model = require('../server/objects/model');
        const queue = require('../server/jobs/queue');
        const worker = require('../server/jobs/worker');
        const express = require('express');
        const app = express();
        app.use(express.json());
        app.use('/api/v2/:app/jobs', require('../server/jobs/routes'));
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const api = `http://127.0.0.1:${server.address().port}`;
        const call = async (method, p, { body } = {}) => {
            const res = await fetch(api + p, { method, headers: { authorization: 'Bearer live-key', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
            return { status: res.status, body: await res.json().catch(() => null) };
        };
        await worker.start();

        // Sources: a 20 s VOD with sound, a silent clip file, and an audio-only file.
        const mk = (name, args) => { const f = path.join(process.env.VOD_PATH, name); const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, f]); assert.strictEqual(r.status, 0, String(r.stderr)); return f; };
        const av = mk('rec-20.mp4', ['-f', 'lavfi', '-i', 'testsrc=duration=20:size=320x180:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', '-c:v', 'mpeg4', '-g', '10', '-c:a', 'aac', '-shortest']);
        await conn.prepare("INSERT INTO vods (id, app_id, user_id, title, file_path, file_size, is_public, duration_seconds) OVERRIDING SYSTEM VALUE VALUES (20, 'live', 5, 'Twenty seconds', ?, ?, 1, 20) RETURNING id").run(av, fs.statSync(av).size);
        const vodObj = (await model.sync('vod', 20)).id;
        const before = JSON.stringify([await model.getObject(vodObj), await model.listLocations(vodObj)]);
        const native = async (file, mime) => {
            const id = await model.createObject({ app_id: 'live', owner_user_id: 5, lifecycle_status: 'ready', kind: 'file', mime_type: mime, size_bytes: fs.statSync(file).size, metadata: { duration_seconds: 6 } });
            await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: fs.statSync(file).size, verified: true });
            return id;
        };
        const silent = await native(mk('silent.mp4', ['-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x180:rate=10', '-c:v', 'mpeg4']), 'video/mp4');
        const audio = await native(mk('tone.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=220:duration=6', '-c:a', 'aac']), 'audio/mp4');

        const runJob = async (type, objectId, params) => {
            const r = await call('POST', '/api/v2/live/jobs', { body: { type, object_id: objectId, ...(params && { params }) } });
            assert.strictEqual(r.status, 202, JSON.stringify(r.body));
            const fin = await waitFor(async () => ["succeeded", "failed"].includes((await queue.get(r.body.job.id)).status));
            assert.ok(fin, `${type} finishes: ${JSON.stringify(queue.jobPublic(await queue.get(r.body.job.id)))}`);
            return queue.jobPublic(await queue.get(r.body.job.id));
        };

        // ── Waveform ──
        const w = await runJob('object.waveform', 'legacy:live:vod:20');
        assert.strictEqual(w.status, 'succeeded', JSON.stringify(w.error));
        const wo = await model.getObject(w.result.object_id);
        assert.deepStrictEqual([wo.kind, wo.mime_type, wo.visibility, wo.lifecycle_status, wo.owner_user_id], ['asset', 'image/png', 'private', 'ready', 5]);
        const wloc = (await model.listLocations(wo.id))[0];
        assert.strictEqual(size(wloc.key), '1800,140', 'the default waveform size');
        assert.strictEqual((await model.getVariant(vodObj, 'waveform')).derived_object_id, wo.id);
        assert.ok(/-waveform\.png$/.test(model.parseJson(wo.metadata, {}).filename));

        const w2 = await runJob('object.waveform', vodObj, { width: 400, height: 60 });
        assert.strictEqual(size((await model.listLocations(w2.result.object_id))[0].key), '400,60');
        assert.strictEqual((await model.getVariant(vodObj, 'waveform')).derived_object_id, w2.result.object_id, 'a new waveform replaces the variant');

        const ws = await runJob('object.waveform', silent);
        assert.strictEqual(ws.status, 'failed');
        assert.strictEqual(ws.error_code, 'no_audio', ws.error);
        assert.strictEqual(ws.attempts, 1, 'no retry: it is permanent');

        // ── Sprite ──
        // The hover pictures (no params): never closer than 5 s, so a 20 s recording has 4, on one sheet.
        const s = await runJob('object.sprite', vodObj);
        assert.strictEqual(s.status, 'succeeded', JSON.stringify(s.error));
        assert.deepStrictEqual(s.result.sprite, { count: 4, interval_seconds: 5, columns: 4, rows: 1, tile_width: 160, tile_height: 90 });
        assert.deepStrictEqual(s.result.sheets, [s.result.object_id], 'one sheet');
        const so = await model.getObject(s.result.object_id);
        assert.deepStrictEqual([so.kind, so.visibility], ['asset', 'private']);
        assert.ok(['image/jpeg', 'image/webp'].includes(so.mime_type), `the smaller of a JPEG and a WebP: ${so.mime_type}`);
        assert.strictEqual(size((await model.listLocations(so.id))[0].key), '640,90', 'the image is the layout: 4 × 160 by 1 × 90');
        assert.deepStrictEqual(model.parseJson(so.metadata, {}).sprite, s.result.sprite, 'the layout is in the metadata');
        assert.strictEqual((await model.getVariant(vodObj, 'sprite')).derived_object_id, so.id);
        assert.deepStrictEqual(require('../server/jobs/previews').sprite.validate({ obj: { kind: 'vod' }, params: {} }),
            { frames: 240, columns: 10, tile_width: 160, min_gap_s: 5, sheet_rows: 6 }, 'up to 240 pictures, 5 s apart, 60 a sheet');
        const long = spriteLayout(3 * 3600, { frames: 240, columns: 10, tile_width: 160, min_gap_s: 5, sheet_rows: 6 });
        assert.deepStrictEqual([long.count, long.interval_seconds, long.rows, long.sheet_rows], [240, 45, 24, 6], 'three hours: 240 pictures, 45 s apart');
        assert.deepStrictEqual(require('../server/jobs/previews').sheetsOf(long).map((x) => [x.first, x.count, x.rows]), [[0, 60, 6], [60, 60, 6], [120, 60, 6], [180, 60, 6]], 'four sheets of 60');
        assert.strictEqual(spriteLayout(600, { frames: 240, columns: 10, tile_width: 160, min_gap_s: 5 }).count, 120, 'ten minutes: one every 5 s');

        // Several sheets: each its own asset, sheet 1 the variant and adopted last, the rest named in its metadata.
        const ms = await runJob('object.sprite', vodObj, { frames: 10, columns: 4, sheet_rows: 1 });
        assert.strictEqual(ms.status, 'succeeded', JSON.stringify(ms.error));
        assert.deepStrictEqual([ms.result.sprite.count, ms.result.sprite.rows, ms.result.sprite.sheet_rows], [10, 3, 1]);
        assert.strictEqual(ms.result.sheets.length, 3, '10 tiles, 4 a sheet: 3 sheets');
        assert.strictEqual(ms.result.sheets[0], ms.result.object_id);
        assert.strictEqual((await model.getVariant(vodObj, 'sprite')).derived_object_id, ms.result.object_id);
        const msMeta = model.parseJson((await model.getObject(ms.result.object_id)).metadata, {});
        assert.deepStrictEqual(msMeta.sprite_sheets.map((x) => [x.object_id, x.first, x.count]), [[ms.result.sheets[1], 4, 4], [ms.result.sheets[2], 8, 2]]);
        const dims = [];
        for (const id of ms.result.sheets) {
            const loc = (await model.listLocations(id))[0];
            dims.push(size(loc.key));
            assert.ok(fs.statSync(loc.key).size < 400 * 1024, 'each sheet under 400 KB');
            assert.ok(['image/jpeg', 'image/webp'].includes((await model.getObject(id)).mime_type));
            assert.strictEqual((await model.getObject(id)).visibility, 'private');
        }
        assert.deepStrictEqual(dims, ['640,90', '640,90', '640,90'], 'the last sheet holds its 2 tiles in a 4-wide row');

        const s2 = await runJob('object.sprite', silent, { frames: 4, columns: 2, tile_width: 96 });
        assert.strictEqual(s2.status, 'succeeded', JSON.stringify(s2.error));
        assert.deepStrictEqual([s2.result.sprite.count, s2.result.sprite.rows], [3, 2], '6 s: 3 frames on a 2-column grid');
        assert.strictEqual(size((await model.listLocations(s2.result.object_id))[0].key), '192,108');

        // ── Frames at given seconds (Live's Rundown art, 12-12): full size, its own variant, the seek sprite untouched ──
        const fr = await runJob('object.frames', vodObj, { times: [15, 3, 99], width: 320 });
        assert.strictEqual(fr.status, 'succeeded', JSON.stringify(fr.error));
        const fl = fr.result.frames;
        assert.deepStrictEqual([fl.count, fl.columns, fl.rows, fl.tile_width, fl.tile_height], [3, 3, 1, 320, 180]);
        assert.deepStrictEqual(fl.times.slice(0, 2), [3, 15], 'the seconds in order');
        assert.ok(fl.times[2] > 19 && fl.times[2] < 20.5, 'a second past the end is the last frame: ' + fl.times[2]);
        assert.strictEqual(size((await model.listLocations(fr.result.object_id))[0].key), '960,180', 'three 320 × 180 frames in a row');
        assert.deepStrictEqual(model.parseJson((await model.getObject(fr.result.object_id)).metadata, {}).frames, fl, 'the layout is in the metadata');
        assert.strictEqual((await model.getVariant(vodObj, 'frames')).derived_object_id, fr.result.object_id, 'its own variant');
        assert.strictEqual((await model.getVariant(vodObj, 'sprite')).derived_object_id, ms.result.object_id, 'the seek sprite is untouched');
        for (const params of [{ times: [] }, { times: Array.from({ length: 13 }, (_, i) => i) }, { times: [-1] }, { times: ['x'] }, { times: [1], width: 5000 }]) {
            const r = await call('POST', '/api/v2/live/jobs', { body: { type: 'object.frames', object_id: vodObj, params } });
            assert.strictEqual(r.status, 400, 'refused when asked: ' + JSON.stringify(params));
        }
        const fa = await runJob('object.frames', audio, { times: [1] });
        assert.strictEqual(fa.status, 'failed');
        assert.strictEqual(fa.error_code, 'no_video', fa.error);

        const sa = await runJob('object.sprite', audio);
        assert.strictEqual(sa.status, 'failed');
        assert.strictEqual(sa.error_code, 'no_video', sa.error);

        const bad = await call('POST', '/api/v2/live/jobs', { body: { type: 'object.sprite', object_id: vodObj, params: { frames: 1 } } });
        assert.strictEqual(bad.status, 400, 'params are checked when the job is asked for');

        assert.strictEqual(JSON.stringify([await model.getObject(vodObj), await model.listLocations(vodObj)]), before, 'the source is untouched');
        assert.strictEqual(fs.readdirSync(path.join(process.env.OBJECTS_PATH, '.jobs')).length, 0, 'work directories are removed');

        // A retry must not count its own black placeholders as decoded frames (08:58):
        // segment bytes that will not decode fail every attempt -- never an all-placeholder
        // sprite. Attempt 2 runs the same job (same work dir) with its retry made due.
        {
            const packaged = require('../server/objects/timeline');
            const garbFile = path.join(process.env.OBJECTS_PATH, 'garbage-seg.mp4');
            fs.writeFileSync(garbFile, Buffer.alloc(8192, 7));
            const sha = require('node:crypto').createHash('sha256').update(fs.readFileSync(garbFile)).digest('hex');
            const garbObj = await native(av, 'video/mp4');
            const grow = (seq, start, end) => ({ seq, name: packaged.segmentName(seq), start_ms: start, end_ms: end, keyframe_ms: seq ? start : null,
                key: `med_FIXTURE/garb/${packaged.segmentName(seq)}`, local_path: garbFile, durable_provider: null, packed_object_id: null, byte_offset: null,
                byte_length: 8192, sha256: sha, durability: 'local' });
            await packaged.replace(garbObj, 'source', [grow(0, 0, 0), grow(1, 0, 20000)]);
            const gj = await call('POST', '/api/v2/live/jobs', { body: { type: 'object.sprite', object_id: garbObj, params: { frames: 4, columns: 2 } } });
            assert.strictEqual(gj.status, 202, JSON.stringify(gj.body));
            const g1 = await waitFor(async () => { const j = await queue.get(gj.body.job.id); return j && j.error_code === 'segment_unreadable' ? j : null; });
            assert.ok(g1, 'attempt 1 fails segment_unreadable on undecodable segments');
            await conn.prepare('UPDATE media_jobs SET run_after = NULL WHERE id = ?').run(gj.body.job.id);
            const g2 = await waitFor(async () => { const j = await queue.get(gj.body.job.id); return j && j.attempts >= 2 && j.status === 'queued' && j.error_code === 'segment_unreadable' ? j : null; });
            assert.ok(g2, 'attempt 2 fails the same way instead of publishing its placeholders as decoded');
            assert.ok(!(await model.getVariant(garbObj, 'sprite')), 'no all-placeholder sprite was adopted');

            // The placeholders were not mistaken for recovered frames (09:32): a decode
            // that writes no new frame (ffmpeg can exit 0 into a garbage tail) must not
            // clear a black mark. Every slot stays black-marked, none decoded, no temps.
            const gdir = require('../server/jobs/derive').workDir(gj.body.job.id);
            const gcount = spriteLayout(6, { frames: 4, columns: 2, tile_width: 160 }).count;
            assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(gdir, 'black-tiles.json'), 'utf8')), [...Array(gcount).keys()], 'black marks survive the retry');
            assert.ok(!fs.existsSync(path.join(gdir, 'decoded-tiles.json')) || JSON.parse(fs.readFileSync(path.join(gdir, 'decoded-tiles.json'), 'utf8')).length === 0, 'no slot marked decoded by a phantom recovery');
            assert.ok(!fs.readdirSync(gdir).some((n) => n.includes('.try.')), 'no decode temp files left behind');
        }
        // The seek path gates the same way (08:58): a source ffmpeg cannot read at all fails
        // instead of publishing an all-black sheet.
        {
            const junkFile = path.join(process.env.VOD_PATH, 'junk.mp4');
            fs.writeFileSync(junkFile, 'this is not media at all, just text. '.repeat(120));
            const junkObj = await model.createObject({ app_id: 'live', owner_user_id: 5, lifecycle_status: 'ready', kind: 'file', mime_type: 'video/mp4', size_bytes: 4096, metadata: { duration_seconds: 20 } });
            await model.upsertLocation(junkObj, { provider: 'local', key: junkFile, state: 'present', size_bytes: 4096, verified: true });
            const sj = await call('POST', '/api/v2/live/jobs', { body: { type: 'object.sprite', object_id: junkObj, params: { frames: 4, columns: 2 } } });
            assert.strictEqual(sj.status, 202, JSON.stringify(sj.body));
            const sfin = await waitFor(async () => { const j = await queue.get(sj.body.job.id); return j && j.error_code === 'segment_unreadable' ? j : null; });
            assert.ok(sfin, 'the seek path refuses an all-placeholder sheet instead of publishing it');
            assert.ok(!(await model.getVariant(junkObj, 'sprite')), 'no sprite adopted from an unreadable source');

            // The media comes back: the SAME job retries and re-samples its black
            // placeholders (09:21) instead of reusing them forever.
            fs.copyFileSync(av, junkFile);
            await conn.prepare('UPDATE media_jobs SET run_after = NULL WHERE id = ?').run(sj.body.job.id);
            const recovered = await waitFor(async () => { const j = await queue.get(sj.body.job.id); return j && j.status === 'succeeded' ? j : null; }, 60000);
            assert.ok(recovered, 'the retry of the same job succeeds after the media returns: ' + JSON.stringify(queue.jobPublic(await queue.get(sj.body.job.id))));
            const adopted = await model.getVariant(junkObj, 'sprite');
            assert.ok(adopted, 'the recovered retry adopts a sprite');
            const layout = model.parseJson((await model.getObject(adopted.derived_object_id)).metadata, {}).sprite;
            assert.ok(!layout.black_tiles || layout.black_tiles.length === 0, 'no placeholder tiles survive the recovery: ' + JSON.stringify(layout));
        }

        worker.stop();
        events._reset();
        server.close();
        stub.close();
        console.log('jobs-previews: all checks passed');
        process.exit(0);
    })().catch((err) => { console.error(err); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
