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
    const transcript = { async get() { return doc; } };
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
            if (req.get('X-Test-Actor') === 'denied') return { type: 'denied' };
            return { type: 'anonymous' };
        },
        accessPrincipal: null,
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
        assert.equal((await bad.json()).code, 'timeline.invalid_query');
        const denied = await fetch(`${base}/v1/moments/${DENIED}`);
        assert.equal(denied.status, 404);
        assert.equal((await denied.json()).code, 'resource.not_found');
        const unauth = await fetch(`${base}/v1/moments/${OBJECT}`, { headers: { authorization: 'Bearer bad' } });
        assert.equal(unauth.status, 401);
        assert.equal((await unauth.json()).code, 'token.invalid');
    } finally { await new Promise((r) => server.close(r)); }

    console.log('timeline highlights: deterministic scored moments, reasons/privacy, unavailable transcripts, bounds and refusals pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
