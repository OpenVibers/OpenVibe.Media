'use strict';
// The completed-media storyboard (08:26): a recording's sprite variant becomes the snapshot's
// `thumbnails` (root-relative WebVTT on Media's origin) and serves its sheet bytes under the
// timeline's own access -- public exactly when the timeline is, never for a private timeline,
// and null when the object has no sprite. The interval gate admits sprite layouts (one tile
// per 2 s at the densest; hours apart on a long recording), not just 5-10 s.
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
    const LAYOUT = { count: 12, interval_seconds: 36, columns: 4, rows: 3, tile_width: 160, tile_height: 90 };
    const segRow = (seq, start, end, len = 1000) => ({ seq, name: packaged.segmentName(seq), start_ms: start, end_ms: end, keyframe_ms: seq ? start : null,
        key: `med_FIXTURE/source/${packaged.segmentName(seq)}`, local_path: null, durable_provider: null, packed_object_id: null, byte_offset: null,
        byte_length: len, sha256: 'a'.repeat(64), durability: 'local' });
    async function makeObject(visibility, userId) {
        return model.createObject({ app_id: 'live', kind: 'vod', visibility, lifecycle_status: 'ready',
            mime_type: 'video/mp4', owner_subject: 'user:fixture', owner_user_id: userId, metadata: {} });
    }
    async function giveSprite(sourceId) {
        const bytes = Buffer.from('fake-sprite-jpeg-bytes');
        const file = path.join(tmp, `sprite-${sourceId}.jpg`);
        fs.writeFileSync(file, bytes);
        const variantId = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'private', lifecycle_status: 'ready',
            mime_type: 'image/jpeg', owner_subject: 'user:fixture', owner_user_id: 71,
            metadata: { sprite: LAYOUT, source_duration_seconds: 432 } });
        await model.upsertLocation(variantId, { provider: 'local', key: file, state: 'present', size_bytes: bytes.length });
        await model.setVariant(sourceId, 'sprite', variantId);
        return bytes;
    }
    const pub = await makeObject('public', 71);
    await packaged.replace(pub, 'source', [segRow(0, 0, 0, 500), segRow(1, 0, 3000), segRow(2, 3000, 6000)]);
    const sheet = await giveSprite(pub);
    const bare = await makeObject('public', 71);
    await packaged.replace(bare, 'source', [segRow(0, 0, 0, 500), segRow(1, 0, 3000)]);
    const priv = await makeObject('private', 71);
    await packaged.replace(priv, 'source', [segRow(0, 0, 0, 500), segRow(1, 0, 3000)]);
    await giveSprite(priv);

    const service = createTimelineService({
        store: createStore(),
        publisher: { bytes: async () => null, tiers: async () => [] },
        config: { enabled: true, publicUrl: 'https://media.fixture.test', vodRoot: process.env.VOD_PATH },
        previews: spritePreview,
    });
    const anon = { type: 'anonymous' };
    const owner = { type: 'user', subject: 'user:fixture' };

    // A completed public recording with a sprite: the snapshot names the storyboard (36 s
    // tiles -- outside the old 5-10 s window, admitted for sprite layouts).
    const snap = await service.snapshot(pub, anon);
    assert.deepEqual(snap.thumbnails, { vtt_url: `/v1/timelines/${pub}/storyboard.vtt`, interval_seconds: 36 },
        'the snapshot advertises the sprite storyboard root-relative to Media');

    const vtt = await service.storyboard(pub, anon);
    assert.ok(vtt.startsWith('WEBVTT\n\n00:00:00.000 --> 00:00:36.000\n' + `/v1/timelines/${pub}/sprite.jpg#xywh=0,0,160,90`), `first cue at the sheet origin:\n${vtt.slice(0, 200)}`);
    assert.ok(vtt.includes('00:03:00.000 --> 00:03:36.000\n' + `/v1/timelines/${pub}/sprite.jpg#xywh=160,90,160,90`), 'cue 5 sits at column 1, row 1 of the sheet');
    assert.ok(vtt.includes('#xywh=480,180,160,90'), 'the last tile is at column 3, row 2');

    assert.deepEqual(await service.sprite(pub, anon), sheet, 'the sheet bytes serve under the public timeline');

    // No sprite: thumbnails stay null and the storyboard routes refuse.
    assert.strictEqual((await service.snapshot(bare, anon)).thumbnails, null, 'no sprite, no thumbnails');
    await assert.rejects(() => service.storyboard(bare, anon), (e) => e.status === 404, 'no storyboard without a sprite');

    // Private: anonymous gets nothing at all; even the owner gets no public storyboard.
    await assert.rejects(() => service.snapshot(priv, anon), (e) => e.status === 404, 'a private timeline refuses anonymous reads');
    assert.strictEqual((await service.snapshot(priv, owner)).thumbnails, null, 'a private timeline never advertises thumbnails');
    await assert.rejects(() => service.storyboard(priv, owner), (e) => e.status === 404, 'a private timeline serves no storyboard');

    // Over HTTP: the two new routes, CORS for anonymous readers, 404 for the private timeline.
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
    console.log('timeline-storyboard: sprite variant advertised as thumbnails, VTT cues by tile, sheet bytes under timeline access, private and sprite-less timelines refuse');
})().catch((e) => { console.error(e); process.exit(1); });
