'use strict';
// Timeline markers and verified range changes queue internal media.timeline.marker@1 / media.timeline.range@1
// events inside the same transaction, with exact contract payloads and the canonical object subject.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-timeline-events-'));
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
            res.statusCode = 503; res.end('{}'); // Keep every envelope in the outbox for inspection.
        });
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${stub.address().port}`;

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const { createStore } = require('../server/timelines/store');
    const events = require('../server/events');
    const contracts = require('openvibe-contracts');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-timeline-events' });
    const objectId = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'public', lifecycle_status: 'ready',
        mime_type: 'video/mp4', size_bytes: 4096, content_hash: crypto.createHash('sha256').update('timeline-event-fixture').digest('hex'),
        canonical_provider: 'local', canonical_key: '/tmp/timeline-event-fixture.mp4' });
    const raw = db.getDb();
    const timelineEvents = async () => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((row) => typeof row.envelope === 'string' ? JSON.parse(row.envelope) : row.envelope)
        .filter((event) => String(event.event_type || '').startsWith('media.timeline.'));

    assert.ok(events.init({ eventsUrl: base, clientSecret: 's', networkUrl: base, intervalMs: 3600000 }));
    assert.strictEqual(events.TIMELINE_TYPES.size, 2);
    await assert.rejects(events.recordTimeline('not.a.timeline', objectId, {}), /unknown timeline event/);
    const store = createStore();

    // First snapshot establishes the signature without a range event; a changed signature is a committed range change.
    const h1 = await store.fingerprint({ id: objectId, app_id: 'live' }, 'sig-one');
    assert.strictEqual(await timelineEvents().then((rows) => rows.length), 0, 'first signature records no range invalidation');
    const h2 = await store.fingerprint({ id: objectId, app_id: 'live' }, 'sig-two');
    let rows = await timelineEvents();
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].event_type, 'media.timeline.range');
    assert.deepStrictEqual(rows[0].actor, { type: 'service', id: 'media' });
    assert.deepStrictEqual(rows[0].subject, { type: 'object', id: objectId });
    assert.strictEqual(rows[0].visibility, 'internal');
    assert.deepStrictEqual(rows[0].payload, {
        object_id: objectId, revision: Number(h2.revision), snapshot_at: new Date(Date.parse(h2.snapshot_at)).toISOString(),
        live_edge_at: null, live_edge_ms: null,
    });
    assert.ok(contracts.validate('media.timeline.range@1', rows[0].payload).valid, JSON.stringify(rows[0].payload));
    const next = await store.fingerprint({ id: objectId, app_id: 'live' }, 'sig-two');
    assert.strictEqual(Number(next.revision), Number(h2.revision));
    assert.strictEqual((await timelineEvents()).length, 1, 'the same signature emits no duplicate range event');

    // Marker upsert/update/remove events carry operation, revision and exact marker identity.
    const up1 = await store.upsertMarker(objectId, 'topic_1', { at_ms: 4200, kind: 'chapter' }, 'user:test');
    rows = await timelineEvents();
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[1].event_type, 'media.timeline.marker');
    assert.deepStrictEqual(rows[1].subject, { type: 'object', id: objectId });
    assert.deepStrictEqual(rows[1].payload, {
        object_id: objectId, revision: Number(up1.revision), operation: 'upsert',
        marker: { id: 'topic_1', at_ms: 4200, kind: 'chapter' },
    });
    assert.ok(contracts.validate('media.timeline.marker@1', rows[1].payload).valid, JSON.stringify(rows[1].payload));
    const up2 = await store.upsertMarker(objectId, 'topic_1', { at_ms: 5000, kind: 'highlight' });
    rows = await timelineEvents();
    assert.strictEqual(rows.length, 3);
    assert.deepStrictEqual([rows[2].payload.operation, rows[2].payload.revision, rows[2].payload.marker],
        ['upsert', Number(up2.revision), { id: 'topic_1', at_ms: 5000, kind: 'highlight' }]);
    const repeat = await store.upsertMarker(objectId, 'topic_1', { at_ms: 5000, kind: 'highlight' }, 'user:other');
    assert.strictEqual(repeat.created, false);
    assert.strictEqual(Number(repeat.revision), Number(up2.revision), 'an identical marker retry does not advance the revision');
    assert.strictEqual((await timelineEvents()).length, 3, 'an identical marker retry emits no duplicate event');
    const unchangedHead = await raw.prepare('SELECT revision FROM media_utc_timelines WHERE object_id = ?').get(objectId);
    assert.strictEqual(Number(unchangedHead.revision), Number(up2.revision));
    const rm = await store.removeMarker(objectId, 'topic_1');
    rows = await timelineEvents();
    assert.strictEqual(rows.length, 4);
    assert.deepStrictEqual(rows[3].payload, {
        object_id: objectId, revision: Number(rm.revision), operation: 'remove',
        marker: { id: 'topic_1', at_ms: 5000, kind: 'highlight' },
    });
    assert.ok(contracts.validate('media.timeline.marker@1', rows[3].payload).valid, JSON.stringify(rows[3].payload));
    const missing = await store.removeMarker(objectId, 'absent');
    assert.strictEqual(missing.removed, false);
    assert.strictEqual((await timelineEvents()).length, 4, 'removing a missing marker writes no event');

    // A snapshot-verified edge is carried verbatim; when only the store mutates, the unverified edge is reported unknown.
    const h3 = await store.fingerprint({ id: objectId, app_id: 'live' }, 'sig-three', { range: { live_edge_ms: 2000, live_edge_at: '2026-12-18T07:40:02Z' } });
    rows = await timelineEvents();
    assert.strictEqual(rows.length, 5);
    assert.deepStrictEqual([rows[4].payload.revision, rows[4].payload.live_edge_ms, rows[4].payload.live_edge_at], [Number(h3.revision), 2000, '2026-12-18T07:40:02Z']);
    assert.ok(contracts.validate('media.timeline.range@1', rows[4].payload).valid, JSON.stringify(rows[4].payload));

    // A view that observed an older revision cannot overwrite the newer signature or publish its stale edge.
    const stale = await store.fingerprint({ id: objectId, app_id: 'live' }, 'sig-stale', {
        observedRevision: Number(h3.revision) - 1, range: { live_edge_ms: 999, live_edge_at: null },
    });
    assert.strictEqual(stale.stale, true);
    assert.strictEqual(Number(stale.revision), Number(h3.revision));
    assert.strictEqual((await timelineEvents()).length, 5, 'a stale observed revision writes no range event');
    const head = await raw.prepare('SELECT revision, signature FROM media_utc_timelines WHERE object_id = ?').get(objectId);
    assert.deepStrictEqual([Number(head.revision), head.signature], [Number(h3.revision), 'sig-three']);
    const standalone = await store.load(objectId);
    assert.ok(standalone && standalone.head, 'a standalone VOD (no media_recordings row) still sees its persisted timeline head');
    assert.strictEqual(Number(standalone.head.revision), Number(h3.revision));
    const bound = await store.fingerprint({ id: objectId, app_id: 'live' }, 'sig-three', {
        observedRevision: Number(h3.revision), range: { live_edge_ms: 2000, live_edge_at: '2026-12-18T07:40:02Z' },
    });
    assert.ok(!bound.stale && Number(bound.revision) === Number(h3.revision), 'the observed revision passes under the lock');
    assert.strictEqual((await timelineEvents()).length, 5, 'and the same signature still emits no duplicate event');

    // Calibration changes the range map: the store only knows the index, so its edge is explicitly unknown (never dead bytes).
    const epochId = 'e' + '1'.repeat(32);
    const utcAt = Date.UTC(2026, 11, 18, 7, 40, 0);
    await db.run(`INSERT INTO media_utc_epochs (id, object_id, source_id, vod_id, file_key, capture_generation, first_tick, timescale, elapsed_ms)
        VALUES (?, ?, ?, 1, 'fixture-file', 'gen-1', 0, 1000, 0)`, [epochId, objectId, objectId]);
    await db.run(`INSERT INTO media_utc_assets (epoch_id, name, file_offset, file_length, from_ms, to_ms, start_tick, end_tick, independent, sha256)
        VALUES (?, 'part-0.m4s', 0, 1024, 0, 2000, 0, 1000, true, ?)`, [epochId, crypto.createHash('sha256').update('asset').digest('hex')]);
    const calibrated = await store.calibrate({ objectId, epochId, sourceObjectId: objectId, fileKey: 'fixture-file', sample: 0, timescale: 1000, utcAtMs: utcAt, uncertaintyMs: 0 });
    assert.strictEqual(calibrated, true);
    rows = await timelineEvents();
    assert.strictEqual(rows.length, 6);
    assert.strictEqual(rows[5].event_type, 'media.timeline.range');
    assert.deepStrictEqual([rows[5].payload.object_id, rows[5].payload.live_edge_ms, rows[5].payload.live_edge_at], [objectId, null, null]);
    assert.ok(contracts.validate('media.timeline.range@1', rows[5].payload).valid, JSON.stringify(rows[5].payload));

    // No outbox: writes still commit and no timeline events are queued.
    events._reset();
    events.init({ eventsUrl: '', clientSecret: '' });
    const before = (await raw.prepare('SELECT COUNT(*)::int AS n FROM event_outbox').get()).n;
    await store.upsertMarker(objectId, 'topic_2', { at_ms: 100, kind: 'highlight' });
    assert.strictEqual((await raw.prepare('SELECT COUNT(*)::int AS n FROM event_outbox').get()).n, before, 'outbox off writes no event');

    events._reset();
    stub.close();
    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('timeline-events: marker and range invalidations carry exact contract payloads and internal object subjects');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
