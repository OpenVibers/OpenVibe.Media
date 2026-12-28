'use strict';
// media.timeline.at reads timeline access again after its transcript read, like media.timeline.range and the timeline
// search: broadcast ownership is not access to the source recording. Runs the real timeline service and access policy
// over an in-memory object table; only object rows, the timeline index store, the tier publisher and the transcript
// are stubbed.
const assert = require('node:assert/strict');

const ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SRC = 'med_01ARZ3NDEKTSV4RRFFQ69G5FBV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const EPOCH = 'e' + 'a'.repeat(32);
const T0 = Date.parse('2026-12-17T09:09:00.000Z');
const AT = new Date(T0 + 10000).toISOString();

function rowsAt(anchorUtcMs) {
    const base = { epoch_id: EPOCH, source_id: SRC, vod_visibility: 'public', anchor_tick: 0, anchor_utc_ms: anchorUtcMs, timescale: 1000 };
    return [
        { ...base, name: 'init.mp4', from_ms: 0, to_ms: 0, start_tick: 0, end_tick: 0, independent: false, sha256: 'b'.repeat(64) },
        { ...base, name: 'part-1.m4s', from_ms: 0, to_ms: 90000, start_tick: 0, end_tick: 90000, independent: true, sha256: 'a'.repeat(64) },
    ];
}

(async () => {
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const objects = new Map();
    const row = (id) => ({ id, app_id: 'live', namespace: 'live', kind: 'vod', owner_subject: OWNER, visibility: 'public',
        lifecycle_status: 'ready', review_status: null, review_category: null, owner_user_id: null });
    model.getObject = async (id) => (objects.has(id) ? { ...objects.get(id) } : null);
    db.isSandboxTenant = async () => false;
    const { createTimelineService } = require('../server/timelines/service');
    const { createTimelineAtTool } = require('../server/broadcasts/timeline-tool');
    const state = { rows: rowsAt(T0), loadFails: false, loads: 0 };
    const head = { revision: 1, snapshot_at: new Date(T0).toISOString(), state: 'closed' };
    const store = {
        load: async () => {
            state.loads++;
            if (state.loadFails) throw Object.assign(new Error('db down'), { status: 503 });
            return { head, rows: state.rows, markers: [{ marker_id: 'm1', at_ms: 5000, kind: 'chapter' }] };
        },
        fingerprint: async () => { throw new Error('the write path must not be used'); },
    };
    const timeline = createTimelineService({ store, publisher: { tiers: async () => ['disk'] },
        config: { enabled: true, publicUrl: 'https://media.fixture.test' } });
    const reads = { get: async () => ({}) };   // the broadcast stays owned throughout: only the source changes
    const hideSource = () => { objects.get(SRC).review_status = 'hidden'; };
    const reset = () => {
        for (const id of [ID, SRC]) objects.set(id, row(id));
        Object.assign(state, { rows: rowsAt(T0), loadFails: false, loads: 0 });
    };
    reset();
    const doc = { language: 'en', segments: [{ start_ms: 9000, end_ms: 12000, text: 'the tunnel opens' }] };
    const run = (transcript) => createTimelineAtTool({ timeline, transcript, reads }).run({ object_id: ID, at: AT }, { actor: OWNER });
    const notFound = (err) => err.status === 404 && err.mcpMessage === 'Media object not found';

    // Baseline: markers and captions of the minute, from two read-only snapshots.
    const ok = await run({ get: async () => doc });
    assert.deepEqual(ok.markers.map((m) => m.id), ['m1']);
    assert.deepEqual(ok.transcript.segments.map((s) => s.text), ['the tunnel opens']);
    assert.equal(state.loads, 2, 'timeline access is read again after the transcript read');

    // The source recording is hidden while its transcript is read: the transcript 404 is not turned into
    // "transcript unavailable" beside the markers read before it.
    reset();
    await assert.rejects(() => run({ get: async () => { hideSource(); throw Object.assign(new Error('gone'), { status: 404 }); } }), notFound);

    // Made private after a transcript read that succeeded: nothing already read is answered.
    reset();
    await assert.rejects(() => run({ get: async () => {
        Object.assign(objects.get(SRC), { visibility: 'private', owner_subject: 'usr_01BX5ZZKBKACTAV9WEVGEMMVRZ' });
        return doc;
    } }), notFound);

    // A recheck that fails is not read as "still allowed".
    reset();
    await assert.rejects(() => run({ get: async () => { state.loadFails = true; return doc; } }),
        (err) => err.status === 503 && err.mcpMessage === 'Verified broadcast data is unavailable');

    // The minute's mapping moved during the read: markers stay, the captions of the old mapping are withheld.
    reset();
    const moved = await run({ get: async () => { state.rows = rowsAt(T0 - 5000); return doc; } });
    assert.equal(moved.transcript, null);
    assert.equal(moved.transcript_unavailable, true);

    console.log('timeline at recheck: source hidden or made private mid-read 404, failed recheck 503, moved mapping withholds captions');
    process.exit(0);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
