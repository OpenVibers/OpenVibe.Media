'use strict';
// Timeline search answers with current permissions and says what it covered: access is checked again after the
// transcript read, markers come from that current snapshot, and scene/vision are reported as not indexed.
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createSearchService, createRoutes } = require('../server/timelines/search');

const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const missing = () => Object.assign(new Error('missing'), { status: 404 });
const snap = (revision, markers) => ({ object_id: OBJECT, revision, snapshot_at: `2026-12-23T10:00:0${revision}.000Z`,
    live_edge_ms: 60000, ranges: [{ from_ms: 0, to_ms: 60000 }], markers });
const doc = { duration_ms: 60000, segments: [{ start_ms: 1000, end_ms: 4000, text: 'the tunnel opens' }], sound_events: [] };

// One object whose state a test moves on while the transcript is being read.
function world() {
    const w = { private: false, revision: 3, markers: [{ at_ms: 5000, kind: 'chapter', title: 'Tunnel' }], snapshots: 0, readOnly: 0, readOnlyFails: false };
    w.timeline = {
        async snapshot() { w.snapshots++; if (w.private) throw missing(); return snap(w.revision, w.markers); },
        async snapshotReadOnly() {
            w.readOnly++;
            if (w.readOnlyFails) throw Object.assign(new Error('db down'), { status: 503 });
            if (w.private) throw missing();
            return snap(w.revision, w.markers);
        },
    };
    w.transcript = { async get() { if (w.onRead) w.onRead(); if (w.private) throw missing(); return doc; } };
    return w;
}
const anon = { type: 'anonymous' };

(async () => {
    // Made private while the transcript was read: the transcript 404 is no longer read as "transcript missing".
    const hidden = world();
    hidden.onRead = () => { hidden.private = true; };
    await assert.rejects(() => createSearchService(hidden).readRequest(OBJECT, anon, { q: 'tunnel' }), (err) => err.status === 404);
    assert.equal(hidden.readOnly, 1, 'access is checked again after the transcript read');

    // Made private after a successful transcript read: nothing already read is answered.
    const late = world();
    late.transcript = { async get() { const out = doc; late.private = true; return out; } };
    await assert.rejects(() => createSearchService(late).readRequest(OBJECT, anon, { q: 'tunnel' }), (err) => err.status === 404);

    // Markers-only search: no transcript read, the answer still waits for a current access check.
    const markersOnly = world();
    markersOnly.timeline.snapshot = async () => { const out = snap(3, markersOnly.markers); markersOnly.private = true; return out; };
    await assert.rejects(() => createSearchService(markersOnly).readRequest(OBJECT, anon, { q: 'tunnel', kinds: 'markers' }), (err) => err.status === 404);

    // A recheck that fails is not read as "still allowed".
    const down = world();
    down.readOnlyFails = true;
    await assert.rejects(() => createSearchService(down).readRequest(OBJECT, anon, { q: 'tunnel' }), (err) => err.status === 503);

    // A recheck that names another object is a miss, not a match.
    const swapped = world();
    swapped.timeline.snapshotReadOnly = async () => ({ ...snap(3, []), object_id: 'med_01BX5ZZKBKACTAV9WEVGEMMVRZ' });
    await assert.rejects(() => createSearchService(swapped).readRequest(OBJECT, anon, { q: 'tunnel' }), (err) => err.status === 404);

    // A marker written during the read is found, and a removed one is gone; the answer carries the current revision.
    const moved = world();
    moved.onRead = () => { moved.revision = 4; moved.markers = [{ at_ms: 7000, kind: 'highlight', title: 'Tunnel exit' }]; };
    const at = Date.parse('2026-12-23T10:05:00.000Z');
    const fresh = await createSearchService({ ...moved, now: () => at }).readRequest(OBJECT, anon, { q: 'tunnel' });
    assert.deepEqual(fresh.matches.map((m) => [m.kind, m.at_ms]), [['transcript', 1000], ['marker', 7000]]);
    assert.equal(fresh.revision, 4);
    assert.equal(fresh.snapshot_at, '2026-12-23T10:00:04.000Z');
    assert.equal(fresh.searched_at, '2026-12-23T10:05:00.000Z');
    assert.equal(moved.snapshots, 1, 'the recheck is read-only: it derives and bumps nothing');

    // A marker written during the read past the old end is in the default range of the revision that is answered.
    const grown = world();
    grown.timeline.snapshot = async () => { const out = snap(3, grown.markers); grown.revision = 4; grown.markers = [...grown.markers, { at_ms: 90000, kind: 'chapter', title: 'Tunnel end' }]; return out; };
    const longer = await createSearchService(grown).readRequest(OBJECT, anon, { q: 'tunnel', kinds: 'markers' });
    assert.equal(longer.revision, 4);
    assert.equal(longer.to_ms, 90001, 'the default end covers the current markers');
    assert.deepEqual(longer.matches.map((m) => m.at_ms), [5000, 90000]);
    const grownSpeech = world();
    grownSpeech.onRead = () => { grownSpeech.revision = 4; grownSpeech.markers = [...grownSpeech.markers, { at_ms: 90000, kind: 'chapter', title: 'Tunnel end' }]; };
    assert.deepEqual((await createSearchService(grownSpeech).readRequest(OBJECT, anon, { q: 'tunnel' })).matches.map((m) => [m.kind, m.at_ms]),
        [['transcript', 1000], ['marker', 5000], ['marker', 90000]]);

    // Coverage: scene and vision have no index behind this search; they are named, never silently empty.
    assert.deepEqual(fresh.tracks.scene, { available: false, reason: 'not_indexed' });
    assert.deepEqual(fresh.tracks.vision, { available: false, reason: 'not_indexed' });
    assert.deepEqual(fresh.tracks.markers, { available: true });
    const speechOnly = await createSearchService(world()).readRequest(OBJECT, anon, { q: 'tunnel', kinds: 'transcript' });
    assert.deepEqual(speechOnly.tracks.markers, { available: false, reason: 'not_requested' });
    assert.deepEqual(speechOnly.matches.map((m) => m.kind), ['transcript']);

    // A timeline service without the read-only snapshot still rechecks through the full one.
    const plain = world();
    delete plain.timeline.snapshotReadOnly;
    plain.onRead = () => { plain.private = true; };
    await assert.rejects(() => createSearchService(plain).readRequest(OBJECT, anon, { q: 'tunnel' }), (err) => err.status === 404);

    // Through the route: the same 404 as a missing id, with no CORS header and no markers; a failed recheck is 503.
    const route = world();
    let flip = null;
    route.onRead = () => { if (flip) flip(); };
    const app = express();
    app.use(createRoutes({ service: createSearchService(route), authenticate: async () => anon, accessPrincipal: null }));
    const server = await new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const ok = await fetch(`${base}/v1/timelines/${OBJECT}/search?q=tunnel`);
        assert.equal(ok.status, 200);
        assert.equal((await ok.json()).tracks.vision.reason, 'not_indexed');
        flip = () => { route.private = true; };
        const gone = await fetch(`${base}/v1/timelines/${OBJECT}/search?q=tunnel`);
        assert.equal(gone.status, 404);
        assert.equal(gone.headers.get('access-control-allow-origin'), null);
        const body = await gone.json();
        assert.equal(body.code, 'resource.not_found');
        assert.equal(body.matches, undefined);
        route.private = false;
        flip = () => { route.readOnlyFails = true; };
        assert.equal((await fetch(`${base}/api/v1/timelines/${OBJECT}/search?q=tunnel`)).status, 503);
    } finally { await new Promise((r) => server.close(r)); }
    console.log('timeline search recheck: hidden mid-read 404, failed recheck 503, current markers and revision, scene/vision named not indexed');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
