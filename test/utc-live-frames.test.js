'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createServer } = require('node:http');

async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'media-live-frames-fixture-'));
    const vodRoot = path.join(root, 'vods');
    await fs.mkdir(vodRoot);
    process.env.VOD_PATH = vodRoot;
    process.env.OBJECTS_PATH = path.join(root, 'objects');
    process.env.MEDIA_PUBLIC_URL = 'https://media.fixture.test';
    const db = require('../server/db/database');
    const recordings = require('../server/vod/recordings');
    const contracts = require('openvibe-contracts');
    const sharp = require('sharp');
    const { createStore } = require('../server/timelines/store');
    const { Publisher } = require('../server/timelines/publisher');
    const { FrameCache } = require('../server/timelines/frames');
    const { createTimelineService } = require('../server/timelines/service');
    const { createRoutes } = require('../server/timelines/routes');
    const { createRuntime } = require('../server/timelines/runtime');

    const fixture = path.join(__dirname, 'fixtures/live-timeline/synthetic-cmaf.mp4');
    assert.equal(contracts.validate('media.frames-preview@1', { status: 'pending' }).valid, true);
    const config = { enabled: true, vodRoot, publicUrl: process.env.MEDIA_PUBLIC_URL };
    const store = createStore();
    const recorder = { activeRecordings: new Map() };
    const ffmpeg = spawnSync('ffmpeg', ['-version'], { timeout: 5000 });
    const native = ffmpeg.status === 0;
    let release, first = true, decodes = 0;
    const gate = new Promise((r) => { release = r; });
    const frames = new FrameCache({ sheetSize: 2 });
    const extract = frames.decodeFrame;
    frames.decodeFrame = async (init, part) => {
        decodes++;
        try {
            if (first) { first = false; await gate; }
            // Older test runners have no FFmpeg. Still exercise the mounted index, exact bytes,
            // current visibility and sprites from stored pixels. Here the installed FFmpeg decodes the real fixture.
            if (native) return extract(init, part);
            return sharp({ create: { width: 32, height: 18, channels: 3, background: 'blue' } }).webp().toBuffer();
        } catch { return null; }
    };
    const publisher = new Publisher({ store, config, recorder, frames });
    const service = createTimelineService({ store, config, publisher, frames });
    const disabled = createRuntime({ config: { publicUrl: config.publicUrl, vod: { path: vodRoot } }, recorder, enabled: false, framesEnabled: true });
    const framesOff = createRuntime({ config: { publicUrl: config.publicUrl, vod: { path: vodRoot } }, recorder, enabled: true, framesEnabled: false });
    const createCapture = async (name) => {
        const filePath = path.join(vodRoot, name + '.mp4');
        await fs.copyFile(fixture, filePath);
        const result = await db.createVod({ app_id: 'live', stream_id: 42, user_id: 71, title: name, file_path: filePath,
            visibility: 'public', meta: { timeline_v1_requested: true } });
        await db.withObject('vod', result.lastInsertRowid, () => db.run('UPDATE vods SET is_recording = 1 WHERE id = ?', [result.lastInsertRowid]));
        const vod = await db.getVodById(result.lastInsertRowid, 'live');
        const rec = { appId: 'live', filePath, startTime: 10_000 + Number(vod.id) };
        recorder.activeRecordings.set(Number(vod.id), rec);
        return { vod, rec };
    };
    const app = require('express')();
    app.use('/off', disabled.routes);
    app.use('/frames-off', framesOff.routes);
    app.use(createRoutes({ service }));
    app.locals.timelineService = service;
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    let http;
    try {
        if (process.env.MEDIA_REQUIRE_D15_NATIVE === '1') assert.ok(native, 'native D15 CI requires FFmpeg');
        await db.upsertApp({ app_id: 'live', api_key: 'fixture-only' });
        http = createServer(app);
        await new Promise((r) => http.listen(0, '127.0.0.1', r));
        const base = 'http://127.0.0.1:' + http.address().port;
        const get = (url, options) => fetch(base + url, options);
        const one = await createCapture('first-open-part');
        const onePath = '/v1/timelines/' + one.vod.object_id;
        const detail = '/api/v1/live/vods/' + one.vod.id + '?fresh=1&frames=1';
        const auth = { headers: { Authorization: 'Bearer fixture-only' } };
        assert.equal((await get(detail)).status, 401);
        assert.ok(!Object.hasOwn(await (await get(detail, auth)).json(), 'object_id'), 'unadmitted recording supplies no authoritative ID');
        await publisher.scan(one.vod.id, one.rec);
        const binding = await recordings.byKey('live', 'stream:42');
        assert.ok(binding?.id && binding.id !== one.vod.object_id, 'DVR physical ID differs from the joined recording ID');
        const rootPath = '/v1/timelines/' + binding.id;
        const freshDetail = await get(detail, auth);
        assert.equal(freshDetail.status, 200);
        assert.equal(freshDetail.headers.get('cache-control'), 'private, no-store');
        assert.equal(freshDetail.headers.get('x-ov-fresh-read'), '1');
        assert.deepEqual(await freshDetail.json(), { id: one.vod.id, is_recording: true, visibility: 'public', object_id: one.vod.object_id });
        const pendingRaw = await get(onePath);
        assert.equal(pendingRaw.status, 200, await pendingRaw.clone().text());
        const pending = await pendingRaw.json();
        assert.deepEqual(pending.frames, { status: 'pending' });
        assert.equal(pending.live_edge_ms, 9000);
        assert.equal(pending.started_at, null, 'no wall-clock estimate');
        assert.equal(pending.hls, null, 'no change to physical playback/signing');
        assert.equal(contracts.validate('media.timeline@1', pending).valid, true);
        assert.equal((await get('/off' + onePath)).status, 404);
        assert.ok(!Object.hasOwn(await (await get('/frames-off' + onePath)).json(), 'frames'));

        release();
        await frames.pending;
        assert.equal(decodes, 2, 'the queue emits the actual 0s and 8s IDRs, once each, for this fixture');
        const liveRaw = await get(onePath);
        const live = await liveRaw.json();
        assert.equal(contracts.validate('media.timeline@1', live).valid, true);
        assert.equal(live.revision, pending.revision, 'preview warming cannot churn the shared clip/byte revision');
        assert.equal(live.frames.status, 'ready', JSON.stringify(live.frames));
        assert.equal(pendingRaw.headers.get('cache-control'), 'private, no-store');
        assert.equal(liveRaw.headers.get('access-control-allow-origin'), '*');
        assert.deepEqual(live.frames.recent.map(f => f.at_ms), [0, 8000]);
        assert.equal(live.frames.sheets.length, 1);
        const sheet = live.frames.sheets[0];
        assert.deepEqual(sheet.tiles, [{ index: 0, at_ms: 0 }, { index: 1, at_ms: 8000 }]);
        assert.equal(sheet.from_ms, 0);
        assert.equal(sheet.to_ms, 8001);
        const old = live.frames.recent[1].url;
        const bytes = await get(old);
        assert.equal(bytes.status, 200);
        assert.equal(bytes.headers.get('content-type'), 'image/webp');
        assert.equal(bytes.headers.get('cache-control'), 'private, no-store');
        assert.equal(bytes.headers.get('access-control-allow-origin'), '*');
        const fresh = Buffer.from(await bytes.arrayBuffer());
        assert.equal((await sharp(fresh).metadata()).format, 'webp');
        const templ = live.frames.frame_url_template.replace('{at_ms}', '8000');
        assert.deepEqual(Buffer.from(await (await get(templ)).arrayBuffer()), fresh);
        assert.equal((await get(templ.replace('8000', '8001'))).status, 404, 'nothing for a forged/unsampled time');
        assert.equal((await get(templ.replace('8000', '9000'))).status, 404, 'nothing at the exclusive live edge');
        assert.equal((await get(templ.replace('8000', '1.0'))).status, 400);
        const atlas = await sharp(Buffer.from(await (await get(sheet.url)).arrayBuffer())).metadata();
        assert.deepEqual([atlas.format, atlas.width, atlas.height], ['webp', 320, 90]);
        assert.equal((await get('/api' + old)).status, 200, 'alias uses same policy and bytes');
        assert.equal((await get('/frames-off' + old)).status, 404);
        assert.equal(decodes, 2, 'neither images nor metadata enqueue a decode');

        const two = await createCapture('second-open-part');
        await publisher.scan(two.vod.id, two.rec);
        await frames.pending;
        const secondPath = '/v1/timelines/' + two.vod.object_id;
        const part = await (await get(secondPath)).json();
        assert.equal(part.live_edge_ms, 9000, 'physical elapsed starts at its own fixed epoch boundary');
        assert.deepEqual(part.frames.recent.map((f) => f.at_ms), [0, 8000]);
        const joined = await (await get(rootPath)).json();
        assert.equal(joined.live_edge_ms, 18000);
        assert.deepEqual(joined.frames.recent.map((f) => f.at_ms), [0, 8000, 9000, 17000]);
        assert.equal(joined.frames.sheets.length, 2, 'a sheet never crosses the producing epoch');
        const marker = await store.upsertMarker(binding.id, 'joined-highlight', { at_ms: 12000, kind: 'highlight' });
        const joinedMarked = await (await get(rootPath)).json();
        assert.ok(joinedMarked.markers.some(m => m.id === 'joined-highlight' && m.at_ms === 12000),
            'main still reads stored markers at the joined clock');
        assert.equal(joinedMarked.revision, Number(marker.revision), 'the next canonical GET does not bump a marker-only revision');
        const partMarked = await (await get(secondPath)).json();
        assert.ok(!partMarked.markers.some(m => m.id === 'joined-highlight'), 'physical frame metadata never projects a joined-clock marker');
        assert.equal(partMarked.revision, joinedMarked.revision, 'the physical snapshot reports the observed parent revision without writing it');
        assert.equal(partMarked.hls, null);
        assert.deepEqual(partMarked.frames.recent.map(f => f.at_ms), [0, 8000]);
        assert.equal(Number((await store.load(binding.id, { withMarkers: false })).head.revision), joinedMarked.revision,
            'a physical read never fingerprints a joined range or bumps its revision');
        assert.equal((await get(old.replace(one.vod.object_id, two.vod.object_id))).status, 404,
            'an opaque filename cannot be replayed under another physical part');
        assert.equal((await get('/v1/frames/med_00000000000000000000000000/' + old.split('/').slice(-2).join('/'))).status, 404);

        // The already-displayed asset URLs immediately obey the share authority, not old visibility columns.
        await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media', 'vod', ?, '{}'::jsonb, 'people')", [String(one.vod.id)]);
        assert.equal((await db.getVodById(one.vod.id, 'live')).visibility, 'public');
        assert.equal((await get(old)).status, 404);
        assert.ok(!Object.hasOwn(await (await get(detail, auth)).json(), 'object_id'), 'share-only demotion revokes the ID source too');
        assert.equal((await get(sheet.url)).status, 404);
        assert.equal((await get(templ)).status, 404);
        assert.deepEqual((await (await get(rootPath)).json()).frames, { status: 'unavailable' });
        await db.run("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(one.vod.id)]);
        await db.run("UPDATE media_objects SET review_status = 'pending' WHERE id = ?", [one.vod.object_id]);
        assert.equal((await get(old)).status, 404, 'source moderation revokes a warm URL');
        assert.equal((await get(joined.frames.sheets[0].url)).status, 404);
        await db.run("UPDATE media_objects SET review_status = 'clear' WHERE id = ?", [one.vod.object_id]);
        const witness = (await store.load(binding.id)).rows.find((r) => r.source_id === one.vod.object_id && r.name === 'init.mp4');
        const openFile = await fs.open(one.rec.filePath, 'r+');
        const original = Buffer.alloc(1);
        try {
            await openFile.read(original, 0, 1, Number(witness.file_offset));
            await openFile.write(Buffer.from([original[0] ^ 1]), 0, 1, Number(witness.file_offset));
            assert.equal((await get(old)).status, 404, 'same-inode changed witness revokes a known still');
            assert.equal((await get(sheet.url)).status, 404, 'same-inode changed witness revokes a known sheet');
            await openFile.write(original, 0, 1, Number(witness.file_offset));
        } finally { await openFile.close(); }
        recorder.activeRecordings.delete(Number(one.vod.id));
        assert.equal((await get(old)).status, 404, 'stale is_recording=1 does not preserve physical frame access');
        assert.ok(!Object.hasOwn(await (await get(detail, auth)).json(), 'object_id'));
        recorder.activeRecordings.set(Number(one.vod.id), one.rec);
        await fs.unlink(one.rec.filePath);
        assert.equal((await get(old)).status, 404, 'lost verified bytes make prior metadata unusable');

        console.log('utc-live-frames: ' + (native ? 'real FFmpeg and WebP' : 'synthetic pixels (FFmpeg unavailable)') +
            ', open exact object IDs, physical/canonical elapsed, sheet/recent, private no-store, cold/off/loss/revocation');
    } finally {
        release();
        await frames.pending;
        if (http) await new Promise((r) => { http.close(r); http.closeAllConnections(); });
        await fs.rm(root, { recursive: true, force: true });
        await globalThis.__ovMediaTestDbClose?.();
    }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
