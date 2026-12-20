'use strict';
/**
 * Automatic highlight scoring (plan-media-brain item 159): GET /v1/moments/:objectId scores bounded windows
 * from authorized timeline markers and transcript speech/sound activity, returns stable opaque ids/scores/reasons,
 * and never leaks transcript words/sound labels or makes unavailable transcripts into silence.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createHighlightsService, createRoutes, parseQuery, momentId } = require('../server/timelines/highlights');

const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const DENIED = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAW';

(async () => {
    assert.deepEqual(parseQuery({}), { ok: true, limit: 3, windowMs: 30000, minScore: 1, fromMs: null, toMs: null });
    for (const bad of [{ limit: '0' }, { limit: '21' }, { window_ms: '4999' }, { window_ms: '300001' }, { min_score: '101' }, { from: '10', to: '10' }, { limit: 'x' }]) {
        assert.equal(parseQuery(bad).ok, false, JSON.stringify(bad));
    }
    const snap = {
        object_id: OBJECT, revision: 12, live_edge_ms: 60000,
        ranges: [{ from_ms: 0, to_ms: 60000, sources: ['disk'] }], gaps: [],
        markers: [{ at_ms: 5000, kind: 'chapter', id: 'ch1' }, { at_ms: 35000, kind: 'highlight', id: 'h1' }],
    };
    const doc = {
        duration_ms: 60000,
        segments: [{ start_ms: 0, end_ms: 10000, text: 'private opening words' }, { start_ms: 30000, end_ms: 40000, text: 'private later words' }],
        sound_events: [{ start_ms: 22000, end_ms: 22500, label: 'private laughter label' }, { start_ms: 23000, end_ms: 23500, label: 'x' },
            { start_ms: 24000, end_ms: 24500, label: 'x' }, { start_ms: 25000, end_ms: 25500, label: 'x' }],
    };
    const timeline = { async snapshot(id, actor) {
        if (id === DENIED || (actor && actor.type === 'denied')) throw Object.assign(new Error('missing'), { status: 404 });
        return snap;
    } };
    let seenTranscript = null;
    const transcript = { async get(id, principal, options) { seenTranscript = { id, principal, options }; return doc; } };
    const service = createHighlightsService({ timeline, transcript });

    const out = await service.readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '3' });
    assert.equal(out.object_id, OBJECT);
    assert.equal(out.revision, 12);
    assert.equal(out.bucket_ms, 1000);
    assert.equal(out.window_ms, 10000);
    assert.deepEqual(out.moments.map((m) => [m.from_ms, m.to_ms, m.score]), [[0, 10000, 65], [16000, 26000, 25], [30000, 40000, 65]]);
    assert.deepEqual(out.moments[0].reasons, ['speech 100%', '1 timeline marker']);
    assert.deepEqual(out.moments[1].reasons, ['4 sound events']);
    assert.deepEqual(out.moments[2].reasons, ['speech 100%', '1 timeline marker']);
    for (const m of out.moments) {
        assert.equal(m.object_id, OBJECT);
        assert.equal(m.id, momentId(OBJECT, m.from_ms, m.to_ms));
        assert.match(m.id, /^hl_[a-f0-9]{20}$/);
    }
    // Non-overlapping top windows; stable ids; bounded limit and min score.
    assert.equal(out.moments.some((a, i) => out.moments.slice(0, i).some((b) => a.from_ms < b.to_ms && a.to_ms > b.from_ms)), false);
    const again = await service.readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '3' });
    assert.deepEqual(again.moments, out.moments);
    const one = await service.readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1', min_score: '50' });
    assert.equal(one.moments.length, 1);
    assert.ok(one.moments[0].score >= 50);
    const wire = JSON.stringify(out);
    for (const secret of ['private opening words', 'private later words', 'private laughter label']) assert.ok(!wire.includes(secret), 'no raw transcript/sound text');
    assert.equal(out.tracks.speech.available, true);
    assert.equal(out.tracks.sound.available, true);
    assert.equal(out.tracks.markers.available, true);

    // Playable range bounds: 22s clips and 2s subranges score; a 5s request can never yield a 432s moment.
    const clipTimeline = { async snapshot() { return { object_id: OBJECT, revision: 2, ranges: [{ from_ms: 0, to_ms: 22000 }], gaps: [], markers: [], live_edge_ms: 22000 }; } };
    const clipDoc = { duration_ms: 22000, segments: [{ start_ms: 0, end_ms: 22000 }], sound_events: [] };
    const clipService = createHighlightsService({ timeline: clipTimeline, transcript: { async get() { return clipDoc; } } });
    const clipOut = await clipService.readRequest(OBJECT, { type: 'anonymous' }, {});
    assert.equal(clipOut.moments.length, 1);
    assert.deepEqual([clipOut.moments[0].from_ms, clipOut.moments[0].to_ms], [0, 22000]);
    const sub2 = await clipService.readRequest(OBJECT, { type: 'anonymous' }, { from: '0', to: '2000', window_ms: '5000', limit: '1' });
    assert.equal(sub2.moments.length, 1);
    assert.deepEqual([sub2.moments[0].from_ms, sub2.moments[0].to_ms], [0, 2000]);
    const hugeTimeline = { async snapshot() { return { object_id: OBJECT, revision: 2, ranges: [{ from_ms: 0, to_ms: 259200000 }], gaps: [], markers: [], live_edge_ms: 259200000 }; } };
    const hugeDoc = { duration_ms: 259200000, segments: [{ start_ms: 0, end_ms: 5000 }], sound_events: [] };
    const hugeOut = await createHighlightsService({ timeline: hugeTimeline, transcript: { async get() { return hugeDoc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '5000', limit: '1' });
    assert.equal(hugeOut.window_ms, 5000);
    assert.equal(hugeOut.moments.length, 1);
    assert.ok(hugeOut.moments.every((m) => m.to_ms - m.from_ms <= 5000));
    const gapTimeline = { async snapshot() { return { object_id: OBJECT, revision: 3, ranges: [{ from_ms: 0, to_ms: 20000 }], gaps: [{ from_ms: 8000, to_ms: 12000, reason: 'restart' }], markers: [], live_edge_ms: 20000 }; } };
    const gapDoc = { duration_ms: 20000, segments: [{ start_ms: 0, end_ms: 20000 }], sound_events: [] };
    const gapOut = await createHighlightsService({ timeline: gapTimeline, transcript: { async get() { return gapDoc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '3' });
    assert.equal(gapOut.moments.length, 2);
    assert.ok(gapOut.moments.every((m) => !(m.from_ms < 12000 && m.to_ms > 8000)), 'moment never crosses a gap');
    assert.deepEqual(gapOut.moments.map((m) => [m.from_ms, m.to_ms, m.score]), [[0, 8000, 55], [12000, 20000, 55]]);
    const markerOnly = createHighlightsService({ timeline: { async snapshot() { return { object_id: OBJECT, revision: 1, ranges: [], gaps: [], markers: [{ at_ms: 5000, kind: 'chapter', id: 'x' }], live_edge_ms: null }; } }, transcript: null });
    await assert.rejects(() => markerOnly.readRequest(OBJECT, { type: 'anonymous' }, {}), /No timeline range/);

    // Union speech over the exact window; carry-in/clipped/out-of-window sounds never count; last partial bucket exact.
    const unionTimeline = { async snapshot() { return { object_id: OBJECT, revision: 4, ranges: [{ from_ms: 0, to_ms: 22500 }], gaps: [], markers: [], live_edge_ms: 22500 }; } };
    const unionDoc = { duration_ms: 22500,
        segments: [{ start_ms: 0, end_ms: 10000 }, { start_ms: 0, end_ms: 10000 }, { start_ms: 15000, end_ms: 22500 }],
        sound_events: [{ start_ms: 0, end_ms: 1000, clipped: true }, { start_ms: 4000, end_ms: 6000 }, { start_ms: 6000, end_ms: 7000 }] };
    const unionOut = await createHighlightsService({ timeline: unionTimeline, transcript: { async get() { return unionDoc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { from: '5000', to: '15000', window_ms: '10000', limit: '1' });
    assert.equal(unionOut.tracks.sound.available, true);
    assert.equal((await createHighlightsService({ timeline: unionTimeline, transcript: { async get() { return unionDoc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { from: '5000', to: '15000', window_ms: '10000', limit: '1' })).moments.length <= 1, true);
    const exact = await createHighlightsService({ timeline: unionTimeline, transcript: { async get() { return { duration_ms: 22500, segments: [{ start_ms: 15000, end_ms: 22500 }], sound_events: [] }; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1' });
    assert.equal(exact.moments[0].from_ms, 12500);
    assert.equal(exact.moments[0].to_ms, 22500);
    assert.equal(exact.moments[0].score, 41);
    const clipSound = await createHighlightsService({ timeline: { async snapshot() { return { object_id: OBJECT, revision: 1, ranges: [{ from_ms: 0, to_ms: 20000 }], gaps: [], markers: [], live_edge_ms: 20000 }; } },
        transcript: { async get() { return { duration_ms: 20000, segments: [], sound_events: [{ start_ms: 0, end_ms: 1000, clipped: true }, { start_ms: 6000, end_ms: 7000 }] }; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { from: '5000', to: '15000', window_ms: '10000', limit: '1' });
    assert.equal(clipSound.moments[0].score, 6);
    assert.deepEqual(clipSound.moments[0].reasons, ['1 sound event']);

    // Known explicit spans over 30 days are rejected before any timeline, alias or transcript read.
    let hiSnaps = 0, hiTranscripts = 0, hiAliases = 0;
    const guardedHighlights = createHighlightsService({ timeline: { async snapshot() { hiSnaps++; return snap; } }, transcript: { async get() { hiTranscripts++; return doc; } }, resolveId: async () => { hiAliases++; return OBJECT; } });
    await assert.rejects(() => guardedHighlights.readRequest(OBJECT, { type: 'anonymous' }, { from: '0', to: String(31 * 24 * 3600 * 1000) }), /30 days/);
    assert.equal(hiSnaps, 0); assert.equal(hiTranscripts, 0); assert.equal(hiAliases, 0);

    // Revalidation after transcript read: alias remap/withdrawal reject; compatible appends and marker edits refresh.
    let mapCount = 0;
    const remapHighlights = createHighlightsService({ timeline: { async snapshot(id) { return { ...snap, object_id: id }; } }, transcript: { async get() { return doc; } },
        resolveId: async () => (mapCount++ === 0 ? OBJECT : DENIED) });
    await assert.rejects(() => remapHighlights.readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000' }), (e) => e.status === 404);
    let finalAliasCount = 0;
    const finalRemap = createHighlightsService({ timeline, transcript: { async get() { return doc; } },
        resolveId: async () => (++finalAliasCount === 3 ? DENIED : OBJECT) });
    await assert.rejects(() => finalRemap.readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000' }), (e) => e.status === 404, 'alias remap after the final snapshot is refused');
    let noTranscriptSnaps = 0;
    const noTranscriptWithdrawn = createHighlightsService({ timeline: { async snapshot() { noTranscriptSnaps++; if (noTranscriptSnaps > 1) throw Object.assign(new Error('gone'), { status: 404 }); return snap; } }, transcript: null });
    await assert.rejects(() => noTranscriptWithdrawn.readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000' }), (e) => e.status === 404, 'transcripts-off reads still recheck access');
    let recutStage = 0;
    const recutTimeline = { async snapshot() { recutStage++; return recutStage === 1 ? snap : { ...snap, revision: 13, markers: [{ at_ms: 35000, kind: 'highlight', id: 'h1' }] }; } };
    const recutOut = await createHighlightsService({ timeline: recutTimeline, transcript: { async get() { return doc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1' });
    assert.equal(recutOut.revision, 13);
    assert.equal(recutOut.moments[0].from_ms, 30000);
    let shortRecutStage = 0;
    const shortRecut = { async snapshot() { return shortRecutStage++ === 0 ? snap : { ...snap, revision: 14, ranges: [{ from_ms: 0, to_ms: 10000, sources: ['disk'] }], live_edge_ms: 10000, markers: [] }; } };
    await assert.rejects(() => createHighlightsService({ timeline: shortRecut, transcript: { async get() { return doc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1' }), (e) => e.status === 404, 'shorter recut after the transcript read is refused');
    let sameDurStage = 0;
    const sameDurTimeline = { async snapshot() { return sameDurStage++ === 0 ? snap : { ...snap, revision: 15, ranges: [{ from_ms: 1000, to_ms: 61000, sources: ['disk'] }], live_edge_ms: 61000, markers: [] }; } };
    await assert.rejects(() => createHighlightsService({ timeline: sameDurTimeline, transcript: { async get() { return doc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1' }), (e) => e.status === 404, 'same-duration recut after the transcript read is refused');
    let appendStage = 0;
    const appendTimeline = { async snapshot() { return appendStage++ === 0 ? snap : { ...snap, revision: 16, ranges: [{ from_ms: 0, to_ms: 90000, sources: ['disk'] }], live_edge_ms: 90000 }; } };
    const appendedOut = await createHighlightsService({ timeline: appendTimeline, transcript: { async get() { return doc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1' });
    assert.equal(appendedOut.revision, 16);
    assert.equal(appendedOut.to_ms, 90000);
    const longTimeline = { async snapshot() { return { object_id: OBJECT, revision: 3, ranges: [{ from_ms: 0, to_ms: 30 * 24 * 3600 * 1000 }], gaps: [], markers: [{ at_ms: 36 * 60 * 1000, kind: 'chapter', id: 'mid' }], live_edge_ms: 30 * 24 * 3600 * 1000 }; } };
    const longOut = await createHighlightsService({ timeline: longTimeline, transcript: null })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '5000', limit: '1' });
    assert.deepEqual([longOut.moments[0].from_ms, longOut.moments[0].to_ms], [36 * 60 * 1000, 36 * 60 * 1000 + 5000], 'a real 5s moment between coarse sample starts is found');
    const fragmentedRanges = Array.from({ length: 700 }, (_, i) => ({ from_ms: i * 3000, to_ms: i * 3000 + 1000, sources: ['disk'] }));
    const fragmentedTimeline = { async snapshot() { return { object_id: OBJECT, revision: 4, ranges: fragmentedRanges, gaps: [], markers: [{ at_ms: 699 * 3000 + 500, kind: 'chapter', id: 'tail' }], live_edge_ms: 700 * 3000 }; } };
    const fragmentedOut = await createHighlightsService({ timeline: fragmentedTimeline, transcript: null })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '5000', limit: '1' });
    assert.equal(fragmentedOut.moments.length, 1);
    assert.equal(fragmentedOut.moments[0].score, 10);
    const shortenedTimeline = { async snapshot() { return { ...snap, revision: 17, ranges: [{ from_ms: 0, to_ms: 10000, sources: ['disk'] }], live_edge_ms: 10000, markers: [] }; } };
    const shortOut = await createHighlightsService({ timeline: shortenedTimeline, transcript: { async get() { return { duration_ms: 60000, segments: [{ start_ms: 0, end_ms: 60000 }], sound_events: [] }; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1' });
    assert.equal(shortOut.to_ms, 10000);
    assert.ok(shortOut.moments.every((m) => m.to_ms <= 10000));

    // Transcript failure/disabled: markers still score; no invented silence/music.
    const broken = createHighlightsService({ timeline, transcript: { async get() { throw Object.assign(new Error('down'), { status: 503 }); } } });
    const b = await broken.readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1', min_score: '0' });
    assert.equal(b.tracks.speech.available, false);
    assert.equal(b.tracks.speech.reason, 'transcript_unavailable');
    assert.equal(b.tracks.sound.available, false);
    assert.equal(b.moments.length, 1);
    assert.equal(b.moments[0].score, 10);
    assert.deepEqual(b.moments[0].reasons, ['1 timeline marker']);
    const disabled = createHighlightsService({ timeline, transcript: null });
    const d = await disabled.readRequest(OBJECT, { type: 'anonymous' }, { window_ms: '10000', limit: '1' });
    assert.equal(d.tracks.speech.reason, 'transcript_disabled');
    assert.equal(d.moments[0].score, 10);

    await assert.rejects(() => service.readRequest(OBJECT, { type: 'anonymous' }, { limit: '99' }), /limit must be between/);
    await assert.rejects(() => service.readRequest(OBJECT, { type: 'anonymous' }, { from: '0', to: String(31 * 24 * 3600 * 1000) }), /30 days/);
    const empty = createHighlightsService({ timeline: { async snapshot() { return { object_id: OBJECT, revision: 1, ranges: [], markers: [], live_edge_ms: null }; } }, transcript: null });
    await assert.rejects(() => empty.readRequest(OBJECT, { type: 'anonymous' }, {}), /No timeline range/);

    // Route: both mounts, no-store, anonymous CORS, invalid query 400, missing/private 404, bad token 401.
    const app = express();
    app.use(createRoutes({
        service,
        authenticate: async (req) => {
            if (req.get('Authorization') === 'Bearer bad') throw Object.assign(new Error('token'), { status: 401 });
            if (req.get('Authorization') === 'Bearer service') return { type: 'service', service: { sub: 'svc:live', cap: {} }, capability: 'media.timeline.read', forwarded: 4242 };
            if (req.get('X-Test-Actor') === 'denied') return { type: 'denied' };
            return { type: 'anonymous' };
        },
        accessPrincipal: async (req) => {
            if (req.get('Authorization') !== 'Bearer service') return { type: 'anonymous' };
            const raw = String(req.get('X-OV-Viewer-Subject') || '').trim();
            return { type: 'service', service: { sub: 'svc:live', cap: {} }, capability: 'media.timeline.read', forwarded: null,
                ...(raw ? { viewer: { type: 'user', subject: raw, key: raw, staff: false } } : {}) };
        },
    }));
    const server = await new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const ok = await fetch(`${base}/v1/moments/${OBJECT}?window_ms=10000&limit=3`);
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get('cache-control'), 'private, no-store');
        assert.equal(ok.headers.get('access-control-allow-origin'), '*');
        assert.equal((await ok.json()).moments.length, 3);
        assert.equal((await fetch(`${base}/api/v1/moments/${OBJECT}?window_ms=10000`)).status, 200);
        const bad = await fetch(`${base}/v1/moments/${OBJECT}?limit=0`);
        assert.equal(bad.status, 400);
        assert.equal(bad.headers.get('access-control-allow-origin'), '*');
        assert.equal((await bad.json()).code, 'timeline.invalid_query');
        const denied = await fetch(`${base}/v1/moments/${DENIED}`);
        assert.equal(denied.status, 404);
        assert.equal(denied.headers.get('access-control-allow-origin'), '*');
        assert.equal((await denied.json()).code, 'resource.not_found');
        const badApi = await fetch(`${base}/api/v1/moments/${OBJECT}?limit=0`);
        assert.equal(badApi.status, 400);
        assert.equal(badApi.headers.get('access-control-allow-origin'), '*');
        const deniedApi = await fetch(`${base}/api/v1/moments/${DENIED}`);
        assert.equal(deniedApi.status, 404);
        assert.equal(deniedApi.headers.get('access-control-allow-origin'), '*');
        const viewer = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
        seenTranscript = null;
        const svc = await fetch(`${base}/v1/moments/${OBJECT}?window_ms=10000&limit=1`, {
            headers: { authorization: 'Bearer service', 'x-ov-viewer-subject': viewer },
        });
        assert.equal(svc.status, 200);
        assert.equal(seenTranscript.principal.forwarded, 4242);
        assert.equal(seenTranscript.principal.viewer.subject, viewer);
        assert.equal(seenTranscript.options.viewer, viewer);
        seenTranscript = null;
        const badViewer = await fetch(`${base}/v1/moments/${OBJECT}?window_ms=10000`, {
            headers: { authorization: 'Bearer service', 'x-ov-viewer-subject': 'not-a-person' },
        });
        assert.equal(badViewer.status, 400);
        assert.equal((await badViewer.json()).code, 'input.invalid');
        assert.equal(seenTranscript, null);
        const unauth = await fetch(`${base}/v1/moments/${OBJECT}`, { headers: { authorization: 'Bearer bad' } });
        assert.equal(unauth.status, 401);
        assert.equal((await unauth.json()).code, 'token.invalid');
    } finally { await new Promise((r) => server.close(r)); }

    console.log('timeline highlights: deterministic scored moments, reasons/privacy, unavailable transcripts, bounds and refusals pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
