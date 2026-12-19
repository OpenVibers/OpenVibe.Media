'use strict';
// The completed-media storyboard (08:26, contract-fixed 08:48): a recording's sprite variant
// becomes the snapshot's `thumbnails` inside the pinned contract (Contracts
// media/timeline.v1.json: an https vtt_url, a 5-10 s nominal interval, cues at actual frame
// times) and serves its sheet bytes under the timeline's own access. Dense layouts stride
// into the window; sparser ones and unreadable sheets are not advertised at all; tiles the
// sprite job filled black for gaps get no cue.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-timeline-storyboard-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.PASTES_PATH = dir('pastes');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.MEDIA_HLS_ENABLED = '1';
    process.env.MEDIA_TIMELINE_ENABLED = '1';
    process.env.MEDIA_PUBLIC_URL = 'https://media.fixture.test';

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const packaged = require('../server/objects/timeline');
    const { createStore } = require('../server/timelines/store');
    const { createTimelineService } = require('../server/timelines/service');
    const { spritePreview } = require('../server/timelines/storyboard');
    const { createRoutes } = require('../server/timelines/routes');

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-only' });
    const segRow = (seq, start, end, len = 1000) => ({ seq, name: packaged.segmentName(seq), start_ms: start, end_ms: end, keyframe_ms: seq ? start : null,
        key: `med_FIXTURE/source/${packaged.segmentName(seq)}`, local_path: null, durable_provider: null, packed_object_id: null, byte_offset: null,
        byte_length: len, sha256: 'a'.repeat(64), durability: 'local' });
    async function makeObject(visibility, userId) {
        const id = await model.createObject({ app_id: 'live', kind: 'vod', visibility, lifecycle_status: 'ready',
            mime_type: 'video/mp4', owner_subject: 'user:fixture', owner_user_id: userId, metadata: {} });
        await packaged.replace(id, 'source', [segRow(0, 0, 0, 500), segRow(1, 0, 3000), segRow(2, 3000, 6000)]);
        return id;
    }
    async function giveSprite(sourceId, layout, { withLocation = true } = {}) {
        const bytes = Buffer.from('fake-sprite-jpeg-bytes');
        const file = path.join(tmp, `sprite-${sourceId}.jpg`);
        fs.writeFileSync(file, bytes);
        const variantId = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'private', lifecycle_status: 'ready',
            mime_type: 'image/jpeg', owner_subject: 'user:fixture', owner_user_id: 71,
            metadata: { sprite: layout, source_duration_seconds: 432 } });
        if (withLocation) await model.upsertLocation(variantId, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length });
        await model.setVariant(sourceId, 'sprite', variantId);
        return bytes;
    }
    const LAYOUT6 = { count: 12, interval_seconds: 6, columns: 4, rows: 3, tile_width: 160, tile_height: 90 };
    const pub = await makeObject('public', 71);
    const sheet = await giveSprite(pub, LAYOUT6);
    const bare = await makeObject('public', 71);
    const priv = await makeObject('private', 71);
    await giveSprite(priv, LAYOUT6);
    const dense = await makeObject('public', 71);
    await giveSprite(dense, { count: 30, interval_seconds: 2.4, columns: 10, rows: 3, tile_width: 160, tile_height: 90 });
    const sparse = await makeObject('public', 71);
    await giveSprite(sparse, { ...LAYOUT6, interval_seconds: 36 });
    const unreadable = await makeObject('public', 71);
    await giveSprite(unreadable, LAYOUT6, { withLocation: false });
    const gappy = await makeObject('public', 71);
    await giveSprite(gappy, { ...LAYOUT6, black_tiles: [1, 2] });
    const holed = await makeObject('public', 71);
    await giveSprite(holed, { count: 30, interval_seconds: 2.4, columns: 10, rows: 3, tile_width: 160, tile_height: 90, black_tiles: [4] });
    const phaseGappy = await makeObject('public', 71);
    await giveSprite(phaseGappy, { count: 30, interval_seconds: 2.4, columns: 10, rows: 3, tile_width: 160, tile_height: 90,
        black_tiles: [0, 3, 6, 9, 12, 15, 18, 21, 24, 27] });
    const allBlack = await makeObject('public', 71);
    await giveSprite(allBlack, { ...LAYOUT6, black_tiles: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] });
    const dirSheet = await makeObject('public', 71);
    await giveSprite(dirSheet, LAYOUT6);
    { const dv = (await model.getVariant(dirSheet, 'sprite')).derived_object_id;
      await model.upsertLocation(dv, { provider: 'local', key: tmp, state: 'present', size_bytes: 4096 }); }
    const locked = await makeObject('public', 71);
    await giveSprite(locked, LAYOUT6);
    fs.chmodSync(path.join(tmp, `sprite-${locked}.jpg`), 0o000);

    const service = createTimelineService({
        store: createStore(),
        publisher: { bytes: async () => null, tiers: async () => [] },
        config: { enabled: true, publicUrl: 'https://media.fixture.test', vodRoot: process.env.VOD_PATH },
        previews: (o) => spritePreview(o, 'https://media.fixture.test'),
    });
    const anon = { type: 'anonymous' };
    const owner = { type: 'user', subject: 'user:fixture' };

    // A completed public recording with a sprite: the snapshot advertises inside the pinned
    // contract -- absolute https URL on Media's origin, 5-10 s nominal interval.
    const snap = await service.snapshot(pub, anon);
    assert.deepEqual(snap.thumbnails, { vtt_url: `https://media.fixture.test/v1/timelines/${pub}/storyboard.vtt`, interval_seconds: 6 },
        'the snapshot advertises the sprite storyboard absolute-https, in-contract');
    const roSnap = await service.snapshotReadOnly(pub, anon, { withPreview: true });
    assert.deepEqual(roSnap.thumbnails, snap.thumbnails, 'the read-only snapshot can return the same verified preview without writes');
    assert.strictEqual((await service.snapshotReadOnly(pub, anon)).thumbnails, null, 'read-only callers keep previews opt-in');
    assert.match(snap.thumbnails.vtt_url, /^https:\/\//, 'vtt_url matches the pinned ^https:// pattern');
    assert.ok(snap.thumbnails.interval_seconds >= 5 && snap.thumbnails.interval_seconds <= 10, 'interval inside the pinned 5-10 s');

    const vtt = await service.storyboard(pub, anon);
    assert.ok(vtt.startsWith('WEBVTT\n\n00:00:00.000 --> 00:00:06.000\n' + `/v1/timelines/${pub}/sprite.jpg#xywh=0,0,160,90`), `first cue at the sheet origin:\n${vtt.slice(0, 200)}`);
    assert.ok(vtt.includes('00:00:30.000 --> 00:00:36.000\n' + `/v1/timelines/${pub}/sprite.jpg#xywh=160,90,160,90`), 'cue 5 sits at column 1, row 1 of the sheet');
    assert.ok(vtt.includes('#xywh=480,180,160,90'), 'the last tile is at column 3, row 2');

    assert.deepEqual(await service.sprite(pub, anon), sheet, 'the sheet bytes serve under the public timeline');

    // A dense layout strides into the window: 2.4 s tiles ride every third tile at a nominal
    // 7.2 s, cues at the actual frame times of the tiles they show.
    const dsnap = await service.snapshot(dense, anon);
    assert.strictEqual(dsnap.thumbnails && dsnap.thumbnails.interval_seconds, 7.2, 'dense tiles stride to a 7.2 s nominal interval');
    const dvtt = await service.storyboard(dense, anon);
    assert.ok(dvtt.includes('00:00:07.200 -->') && dvtt.includes('#xywh=480,0,160,90'), 'the second cue is tile 3 at its true time and place');
    assert.ok(!dvtt.includes('00:00:02.400 -->'), 'no cues between strides');

    // Sparser than the window, or a sheet the route cannot read: not advertised at all.
    assert.strictEqual((await service.snapshot(sparse, anon)).thumbnails, null, '36 s tiles cannot enter the 5-10 s contract');
    await assert.rejects(() => service.storyboard(sparse, anon), (e) => e.status === 404, 'no storyboard outside the contract');
    assert.strictEqual((await service.snapshot(unreadable, anon)).thumbnails, null, 'an unreadable sheet is not advertised');
    await assert.rejects(() => service.storyboard(unreadable, anon), (e) => e.status === 404, 'no storyboard the route cannot serve');

    // Black tiles (recording gaps) keep their cue intervals empty (08:48).
    const gvtt = await service.storyboard(gappy, anon);
    assert.ok(!gvtt.includes('00:00:06.000 -->') && !gvtt.includes('00:00:12.000 -->'), 'no cues for the filled-black tiles');
    assert.ok(gvtt.includes('00:00:18.000 -->') && gvtt.includes('#xywh=480,0,160,90'), 'the next real tile still cues at its true place');

    // A sampled cue is clipped at a known hole inside its stride (08:58): tile 3's cue
    // ends where black tile 4 begins, instead of spanning across it.
    const hvtt = await service.storyboard(holed, anon);
    assert.ok(hvtt.includes('00:00:07.200 --> 00:00:09.600'), 'the cue before the hole clips at the hole');
    assert.ok(!hvtt.includes('00:00:07.200 --> 00:00:14.400'), 'no cue spans the missing tile');

    // A sheet that stats but cannot be opened is not advertised (08:58).
    assert.strictEqual((await service.snapshot(locked, anon)).thumbnails, null, 'an unopenable sheet is not advertised');
    await assert.rejects(() => service.storyboard(locked, anon), (e) => e.status === 404, 'no storyboard for an unopenable sheet');
    fs.chmodSync(path.join(tmp, `sprite-${locked}.jpg`), 0o644);

    // A directory where the sheet file should be: opens fine on POSIX, but it is not a
    // sheet -- never advertised, never served (09:21).
    assert.strictEqual((await service.snapshot(dirSheet, anon)).thumbnails, null, 'a directory sheet is not advertised');
    await assert.rejects(() => service.storyboard(dirSheet, anon), (e) => e.status === 404, 'no storyboard for a directory sheet');
    await assert.rejects(() => service.sprite(dirSheet, anon), (e) => e.status === 404, 'a directory is never served as sheet bytes');

    // A populated stride phase (09:21): every phase-0 tile (0, 3, 6, ...) is a filled
    // gap, so the old fixed phase sampled only gaps. Phase 1 holds the real frames.
    const psnap = await service.snapshot(phaseGappy, anon);
    assert.strictEqual(psnap.thumbnails && psnap.thumbnails.interval_seconds, 7.2, 'a populated phase still advertises inside the contract');
    const pvtt = await service.storyboard(phaseGappy, anon);
    assert.ok(pvtt.includes('00:00:02.400 --> 00:00:07.200') && pvtt.includes('#xywh=160,0,160,90'), 'cues start at tile 1, the populated phase (clipped at black tile 3)');
    assert.ok(!pvtt.includes('00:00:00.000 -->'), 'no cue from the all-gap phase 0');

    // Every tile black: no populated phase exists, so the descriptor is omitted.
    assert.strictEqual((await service.snapshot(allBlack, anon)).thumbnails, null, 'an all-black sheet advertises nothing');
    await assert.rejects(() => service.storyboard(allBlack, anon), (e) => e.status === 404, 'no storyboard for an all-black sheet');

    // An http public origin never advertises (the contract is https only).
    const httpService = createTimelineService({
        store: createStore(),
        publisher: { bytes: async () => null, tiers: async () => [] },
        config: { enabled: true, publicUrl: 'http://media.fixture.test', vodRoot: process.env.VOD_PATH },
        previews: (o) => spritePreview(o, 'http://media.fixture.test'),
    });
    assert.strictEqual((await httpService.snapshot(pub, anon)).thumbnails, null, 'no thumbnails on an http origin');

    // No sprite: thumbnails stay null and the storyboard routes refuse.
    assert.strictEqual((await service.snapshot(bare, anon)).thumbnails, null, 'no sprite, no thumbnails');
    await assert.rejects(() => service.storyboard(bare, anon), (e) => e.status === 404, 'no storyboard without a sprite');

    // Private: anonymous gets nothing at all; even the owner gets no public storyboard.
    await assert.rejects(() => service.snapshot(priv, anon), (e) => e.status === 404, 'a private timeline refuses anonymous reads');
    assert.strictEqual((await service.snapshot(priv, owner)).thumbnails, null, 'a private timeline never advertises thumbnails');
    await assert.rejects(() => service.storyboard(priv, owner), (e) => e.status === 404, 'a private timeline serves no storyboard');

    // Over HTTP: the two routes, CORS for anonymous readers, 404 for the private timeline.
    const express = require('express');
    const app = express();
    app.use(createRoutes({ service }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((ok) => server.once('listening', ok));
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const vttRes = await fetch(`${base}/v1/timelines/${pub}/storyboard.vtt`);
        assert.equal(vttRes.status, 200);
        assert.match(vttRes.headers.get('content-type'), /text\/vtt/);
        assert.equal(vttRes.headers.get('access-control-allow-origin'), '*');
        assert.ok((await vttRes.text()).startsWith('WEBVTT'));
        const jpgRes = await fetch(`${base}/v1/timelines/${pub}/sprite.jpg`);
        assert.equal(jpgRes.status, 200);
        assert.match(jpgRes.headers.get('content-type'), /image\/jpeg/);
        assert.deepEqual(Buffer.from(await jpgRes.arrayBuffer()), sheet);
        assert.equal((await fetch(`${base}/v1/timelines/${priv}/storyboard.vtt`)).status, 404, 'private storyboard refuses over HTTP');
        assert.equal((await fetch(`${base}/v1/timelines/${bare}/sprite.jpg`)).status, 404, 'no sheet without a sprite');
    } finally { server.close(); }
    console.log('timeline-storyboard: https in-contract thumbnails, stride into 5-10s, unreadable/sparse/http unadvertised, black tiles cue-less, private and sprite-less timelines refuse');
})().catch((e) => { console.error(e); process.exit(1); });
