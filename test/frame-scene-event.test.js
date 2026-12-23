'use strict';
// Scene changes detected by preview.make commit one internal media.frame.scene@1 event inside the same
// transaction as the preview URLs (plan-frames-1217): canonical object + elapsed frame time + real scene score only.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-frame-scene-'));
    const dir = (name) => { const p = path.join(tmp, name); fs.mkdirSync(p, { recursive: true }); return p; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
    });
    const stub = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
            res.statusCode = 503; res.end('{}');
        });
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${stub.address().port}`;

    const preview = require('../server/jobs/preview');
    assert.deepStrictEqual(preview.parseSceneOutput('frame:0    pts:32768   pts_time:2\nlavfi.scene_score=0.420000\n'), { at: 2, score: 0.42 });
    assert.strictEqual(preview.parseSceneOutput('frame:0 pts:1 pts_time:0.5\n'), null);
    assert.strictEqual(preview.parseSceneOutput('pts_time:1\nlavfi.scene_score=1.5\n'), null);
    assert.deepStrictEqual(preview.parseSceneOutput('frame:0 pts:1 pts_time:0.5\nframe:1 pts:2 pts_time:2\nlavfi.scene_score=0.5\n'), { at: 2, score: 0.5 }, 'a frame without a score does not borrow the next frame\'s');

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const events = require('../server/events');
    const contracts = require('openvibe-contracts');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-frame-scene' });
    const objectId = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'public', lifecycle_status: 'ready',
        mime_type: 'video/mp4', size_bytes: 4096, content_hash: crypto.createHash('sha256').update('frame-scene-fixture').digest('hex'),
        canonical_provider: 'local', canonical_key: '/tmp/frame-scene-fixture.mp4' });
    const raw = db.getDb();
    const frameEvents = async () => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((row) => typeof row.envelope === 'string' ? JSON.parse(row.envelope) : row.envelope)
        .filter((event) => event.event_type === 'media.frame.scene');
    assert.ok(events.init({ eventsUrl: base, clientSecret: 's', networkUrl: base, intervalMs: 3600000 }));
    assert.strictEqual(events.FRAME_TYPES.size, 1);

    const payload = { object_id: objectId, id: 'preview_vod_12', at_ms: 2500, score: 0.42 };
    let outboxEnv = null;
    await raw.tx(async () => { outboxEnv = await events.recordFrameScene(objectId, payload); });
    assert.ok(outboxEnv, 'event queued inside the transaction');
    const rows = await frameEvents();
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].event_type, 'media.frame.scene');
    assert.deepStrictEqual(rows[0].actor, { type: 'service', id: 'media' });
    assert.deepStrictEqual(rows[0].subject, { type: 'object', id: objectId });
    assert.strictEqual(rows[0].visibility, 'internal');
    assert.deepStrictEqual(rows[0].payload, payload);
    assert.ok(contracts.validate('media.frame.scene@1', rows[0].payload).valid, JSON.stringify(rows[0].payload));

    // The same moment is written once even when the preview runs again; an unknown object produces no event.
    await raw.tx(async () => { assert.strictEqual(await events.recordFrameScene(objectId, payload), null); });
    assert.strictEqual(await frameEvents().then((r) => r.length), 1, 'a re-run does not duplicate the scene moment');
    // An unknown object produces no event; a stale/missing caller object cannot announce.
    await raw.tx(async () => { assert.strictEqual(await events.recordFrameScene('med_01ARZ3NDEKTSV4RRFFQ69G5FAV', payload), null); });
    assert.strictEqual((await frameEvents()).length, 1);
    // A withdrawn object (private or deleted tombstone) cannot announce a new scene even if the caller still asks.
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [objectId]);
    await raw.tx(async () => { assert.strictEqual(await events.recordFrameScene(objectId, { ...payload, id: 'preview_vod_13' }), null); });
    await db.run("UPDATE media_objects SET visibility = 'public', lifecycle_status = 'deleted', deleted_at = ov_now() WHERE id = ?", [objectId]);
    await raw.tx(async () => { assert.strictEqual(await events.recordFrameScene(objectId, { ...payload, id: 'preview_vod_14' }), null); });
    assert.strictEqual((await frameEvents()).length, 1, 'private/deleted objects queue no new scene');
    console.log('frame-scene-event: 10 checks passed');
    events._reset();
    stub.close();
    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
