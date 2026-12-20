'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createSearchService, createRoutes, parseQuery } = require('../server/timelines/search');
const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
(async () => {
    assert.equal(parseQuery({ q: '  Alice  tunnel ' }).ok, true);
    for (const bad of [{}, { q: '' }, { q: 'x'.repeat(121) }, { q: 'a', kinds: 'vision' }, { q: 'a', limit: '51' }, { q: 'a', limit: '0' }, { q: 'a', from: '9', to: '9' }, { q: 'a', from: 'x' }]) assert.equal(parseQuery(bad).ok, false, JSON.stringify(bad));
    const snap = { object_id: OBJECT, revision: 4, live_edge_ms: 60000, ranges: [{ from_ms: 0, to_ms: 60000 }], markers: [{ at_ms: 5000, kind: 'chapter', title: 'Tunnel to Alice' }, { at_ms: 40000, kind: 'highlight' }] };
    const doc = { duration_ms: 60000, segments: [{ start_ms: 1000, end_ms: 9000, text: 'Alice opens the Cloudflare tunnel secret' }, { start_ms: 20000, end_ms: 25000, text: 'unrelated words' }],
        sound_events: [{ start_ms: 15000, end_ms: 17000, label: 'tunnel music' }, { start_ms: 30000, end_ms: 31000, label: 'laughter' }] };
    const timeline = { async snapshot(id, actor) { if (id === 'med_DENIED' || (actor && actor.type === 'denied')) throw Object.assign(new Error('missing'), { status: 404 }); return snap; } };
    const transcript = { async get() { return doc; } };
    const service = createSearchService({ timeline, transcript });
    const all = await service.readRequest(OBJECT, { type: 'anonymous' }, { q: 'alice tunnel' });
    assert.deepEqual(all.matches.map((m) => [m.kind, m.at_ms]), [['transcript', 1000], ['marker', 5000]]);
    assert.ok(all.matches[0].text.length <= 160);
    const one = await service.readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', kinds: 'sound,markers' });
    assert.deepEqual(one.matches.map((m) => m.kind), ['marker', 'sound']);
    const ranged = await service.readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', from: '6000', to: '30000' });
    assert.deepEqual(ranged.matches.map((m) => [m.kind, m.at_ms]), [['transcript', 6000], ['sound', 15000]]);
    const limited = await service.readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', limit: '1' });
    assert.equal(limited.matches.length, 1);
    assert.equal(limited.truncated, true);
    const broken = createSearchService({ timeline, transcript: { async get() { throw Object.assign(new Error('down'), { status: 503 }); } } });
    const unavailable = await broken.readRequest(OBJECT, { type: 'anonymous' }, { q: 'alice' });
    assert.equal(unavailable.matches.some((m) => m.kind === 'transcript' || m.kind === 'sound'), false);
    assert.deepEqual(unavailable.matches.map((m) => m.kind), ['marker']);
    assert.equal(unavailable.tracks.transcript.available, false);
    assert.equal(unavailable.tracks.transcript.reason, 'transcript_unavailable');
    assert.equal(unavailable.tracks.markers.available, true);
    const disabled = createSearchService({ timeline, transcript: null });
    const d = await disabled.readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', kinds: 'markers' });
    assert.equal(d.tracks.transcript.reason, 'transcript_disabled');
    assert.equal(d.matches.length, 1);
    await assert.rejects(() => service.readRequest(OBJECT, { type: 'anonymous' }, { q: 'a', from: '0', to: String(31 * 24 * 3600 * 1000) }), /30 days/);
    let oversizeTranscriptCalls = 0;
    const oversizeGuarded = createSearchService({ timeline, transcript: { async get() { oversizeTranscriptCalls++; return doc; } } });
    await assert.rejects(() => oversizeGuarded.readRequest(OBJECT, { type: 'anonymous' }, { q: 'alice', from: '0', to: String(31 * 24 * 3600 * 1000) }), /30 days/);
    assert.equal(oversizeTranscriptCalls, 0, 'oversized explicit range is refused before the transcript read');

    const manyTermsService = createSearchService({ timeline, transcript: { async get() { return { duration_ms: 5000, segments: [{ start_ms: 0, end_ms: 5000, text: 'a b c d e f g h i j k l' }], sound_events: [] }; } } });
    const manyTerms = await manyTermsService.readRequest(OBJECT, { type: 'anonymous' }, { q: 'a b c d e f g h i j k l m' });
    assert.equal(manyTerms.matches.length, 0, 'the thirteenth distinct term is not silently ignored');

    const crossService = createSearchService({
        timeline: { async snapshot() { return { object_id: OBJECT, revision: 5, live_edge_ms: 20000, ranges: [{ from_ms: 0, to_ms: 20000 }], markers: [] }; } },
        transcript: { async get() { return { duration_ms: 20000, segments: [{ start_ms: 1000, end_ms: 9000, text: 'crossing alice words' }], sound_events: [{ start_ms: 4000, end_ms: 12000, label: 'tunnel crossing music' }] }; } },
    });
    const crossSpeech = await crossService.readRequest(OBJECT, { type: 'anonymous' }, { q: 'alice', from: '5000', to: '15000' });
    assert.deepEqual(crossSpeech.matches.map((m) => [m.kind, m.at_ms, m.end_ms]), [['transcript', 5000, 9000]], 'speech crossing the left bound is clipped into the window');
    const crossSound = await crossService.readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', from: '5000', to: '15000' });
    assert.deepEqual(crossSound.matches.map((m) => [m.kind, m.at_ms, m.end_ms]), [['sound', 5000, 12000]], 'sound crossing the left bound is clipped into the window');

    const markerAt = (overrides) => createSearchService({ timeline: { async snapshot() { return { object_id: OBJECT, revision: 6, live_edge_ms: null, ranges: [], markers: [], ...overrides }; } }, transcript: null });
    const zeroOnly = await markerAt({ markers: [{ at_ms: 0, kind: 'chapter', title: 'tunnel zero' }] }).readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', kinds: 'markers' });
    assert.equal(zeroOnly.matches.length, 1, 'a sole marker at zero is included in the implicit range');
    assert.equal(zeroOnly.to_ms, 1);
    const finalEnd = await markerAt({ ranges: [{ from_ms: 0, to_ms: 60000 }], markers: [{ at_ms: 60000, kind: 'highlight', title: 'tunnel final' }] }).readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', kinds: 'markers' });
    assert.equal(finalEnd.matches.length, 1, 'a final marker at the implicit end is included');
    const far = await markerAt({ ranges: [{ from_ms: 0, to_ms: 60000 }], markers: [{ at_ms: 31 * 24 * 3600 * 1000, kind: 'highlight', title: 'tunnel far' }] }).readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', kinds: 'markers' });
    assert.equal(far.matches.length, 0, 'a distant marker does not stretch the default range past 30 days');
    assert.equal(far.to_ms, 60000);
    const bothEnds = await markerAt({ ranges: [{ from_ms: 0, to_ms: 60000 }], markers: [{ at_ms: 60000, kind: 'highlight', title: 'tunnel final' }, { at_ms: 31 * 24 * 3600 * 1000, kind: 'highlight', title: 'tunnel far' }] }).readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', kinds: 'markers' });
    assert.equal(bothEnds.matches.length, 1, 'an out-of-range marker does not hide the eligible last marker at the implicit end');
    assert.equal(bothEnds.to_ms, 60001);
    const empty = await markerAt({}).readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel' });
    assert.deepEqual(empty.matches, [], 'an empty timeline searches as empty');
    const emptyFrom = await markerAt({}).readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', from: '5000' });
    assert.equal(emptyFrom.from_ms, 5000);
    assert.equal(emptyFrom.to_ms, 5000);
    assert.deepEqual(emptyFrom.matches, [], 'an empty timeline with a valid from and no to returns empty results');
    const markersOnly = await service.readRequest(OBJECT, { type: 'anonymous' }, { q: 'tunnel', kinds: 'markers' });
    assert.equal(markersOnly.tracks.transcript.available, false, 'unqueried transcript is not reported available');
    assert.equal(markersOnly.tracks.sound.available, false, 'unqueried sound is not reported available');
    assert.equal(markersOnly.tracks.transcript.reason, 'not_requested');
    assert.equal(markersOnly.tracks.markers.available, true);
    const app = express();
    app.use(createRoutes({ service, authenticate: async (req) => { if (req.get('Authorization') === 'Bearer bad') throw Object.assign(new Error('token'), { status: 401 }); if (req.get('X-Test-Actor') === 'denied') return { type: 'denied' }; return { type: 'anonymous' }; }, accessPrincipal: null }));
    const server = await new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const ok = await fetch(`${base}/v1/timelines/${OBJECT}/search?q=tunnel&kinds=sound,markers`);
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get('cache-control'), 'private, no-store');
        assert.equal(ok.headers.get('access-control-allow-origin'), '*');
        assert.equal((await ok.json()).matches.length, 2);
        assert.equal((await fetch(`${base}/api/v1/timelines/${OBJECT}/search?q=tunnel`)).status, 200);
        const bad = await fetch(`${base}/v1/timelines/${OBJECT}/search?q=tunnel&limit=0`);
        assert.equal(bad.status, 400);
        assert.equal((await bad.json()).code, 'timeline.invalid_query');
        assert.equal((await fetch(`${base}/v1/timelines/med_DENIED/search?q=tunnel`)).status, 404);
        assert.equal((await fetch(`${base}/v1/timelines/${OBJECT}/search?q=tunnel`, { headers: { authorization: 'Bearer bad' } })).status, 401);
    } finally { await new Promise((r) => server.close(r)); }
    console.log('timeline search: authorized transcript/sound/marker matches, bounded snippets/limits, unavailable transcripts, query/refusals and both mounts pass');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
