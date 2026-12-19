'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { buildRecap, parseQuery } = require('../server/timelines/recap');
const { createRoutes } = require('../server/timelines/routes');
const { timelineEndpointMethods } = require('../server/timelines/preflight');
const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
(async () => {
    for (const bad of [{ max_ms: '0' }, { max_ms: '300001' }, { max_ms: '1.5' }, { span_ms: '999' }, { span_ms: '60001' }, { span_ms: 'x' }, { limit: '0' }, { limit: '13' }, { limit: '-' }, { limit: '2', max_ms: 'big' }]) {
        assert.equal(parseQuery(bad).ok, false, JSON.stringify(bad));
    }
    assert.deepEqual(parseQuery({}), { ok: true, maxMs: 30000, spanMs: 5000, limit: 6 });
    assert.deepEqual(parseQuery({ max_ms: '10000', span_ms: '2000', limit: '3' }), { ok: true, maxMs: 10000, spanMs: 2000, limit: 3 });

    const snap = {
        object_id: OBJECT, revision: 7, live_edge_ms: 60000, ranges: [{ from_ms: 0, to_ms: 40000 }],
        markers: [
            { id: 'm1', at_ms: 20000, kind: 'chapter' },
            { id: 'm2', at_ms: 1000, kind: 'highlight' },
            { id: 'm3', at_ms: 6000, kind: 'restart' },
            { id: 'm4', at_ms: 99999, kind: 'highlight' },       // past the known duration: skipped
            { id: 'm5', at_ms: 3000, kind: 'unknown' },          // unknown kind: skipped
            { at_ms: 4000, kind: 'highlight' },                   // no id: skipped
            { id: 'm2', at_ms: 5000, kind: 'chapter' },          // duplicate id: skipped
            { id: 'm6', at_ms: 59999, kind: 'highlight' },       // under 1 s left: skipped
        ],
    };
    const full = buildRecap(snap);
    assert.equal(full.object_id, OBJECT);
    assert.equal(full.revision, 7);
    assert.equal(full.duration_ms, 60000);
    assert.equal(full.max_ms, 30000);
    assert.equal(full.markers, 3);
    assert.deepEqual(full.picks.map((p) => [p.marker_id, p.kind, p.from_ms, p.to_ms]), [['m2', 'highlight', 1000, 6000], ['m3', 'restart', 6000, 11000], ['m1', 'chapter', 20000, 25000]]);
    assert.equal(full.total_ms, 15000);
    assert.equal(full.truncated, false);

    const two = buildRecap(snap, { limit: '2' });
    assert.deepEqual(two.picks.map((p) => p.marker_id), ['m2', 'm1'], 'highlights before chapters, then chronological');
    assert.equal(two.truncated, true);
    assert.equal(two.total_ms, 10000);

    const budget = buildRecap(snap, { max_ms: '6000' });
    assert.deepEqual(budget.picks.map((p) => [p.marker_id, p.duration_ms]), [['m2', 5000], ['m1', 1000]]);
    assert.equal(budget.total_ms, 6000, 'never exceeds max_ms');
    assert.equal(budget.truncated, true);

    const short = buildRecap({ ...snap, markers: [{ id: 'end', at_ms: 59999, kind: 'highlight' }] });
    assert.deepEqual(short.picks, []);
    assert.equal(short.reason, 'no_markers');
    assert.equal(short.truncated, false);
    const none = buildRecap({ object_id: OBJECT, revision: 1, ranges: [], markers: [] });
    assert.equal(none.duration_ms, 0);
    assert.deepEqual(none.picks, []);
    assert.equal(none.reason, 'no_markers');
    assert.throws(() => buildRecap(snap, { limit: '0' }), (e) => e.status === 400 && e.code === 'timeline.invalid_query');
    assert.equal(timelineEndpointMethods(`/v1/timelines/${OBJECT}/recap`)[0], 'GET');
    assert.equal(timelineEndpointMethods(`/api/v1/timelines/${OBJECT}/recap`)[0], 'GET');

    const service = { async snapshot(id, actor) { if (id === 'med_DENIED' || (actor && actor.type === 'denied')) throw Object.assign(new Error('missing'), { status: 404 }); return snap; } };
    const app = express();
    app.use(createRoutes({ service, authenticate: async (req) => { if (req.get('Authorization') === 'Bearer bad') throw Object.assign(new Error('token'), { status: 401 }); if (req.get('X-Test-Actor') === 'denied') return { type: 'denied' }; return { type: 'anonymous' }; }, accessPrincipal: null }));
    const server = await new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve({ s, port: s.address().port })); });
    const base = `http://127.0.0.1:${server.port}`;
    try {
        const ok = await fetch(`${base}/v1/timelines/${OBJECT}/recap?limit=2`);
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get('cache-control'), 'private, no-store');
        assert.equal(ok.headers.get('access-control-allow-origin'), '*');
        const body = await ok.json();
        assert.deepEqual(body.picks.map((p) => p.marker_id), ['m2', 'm1']);
        const alias = await fetch(`${base}/api/v1/timelines/${OBJECT}/recap`);
        assert.equal(alias.status, 200);
        assert.equal((await alias.json()).picks.length, 3);
        const bad = await fetch(`${base}/v1/timelines/${OBJECT}/recap?max_ms=0`);
        assert.equal(bad.status, 400);
        assert.equal((await bad.json()).code, 'timeline.invalid_query');
        assert.equal((await fetch(`${base}/v1/timelines/med_DENIED/recap`)).status, 404);
        assert.equal((await fetch(`${base}/v1/timelines/${OBJECT}/recap`, { headers: { authorization: 'Bearer bad' } })).status, 401);
    } finally { await new Promise((r) => server.s.close(r)); }
    console.log('timeline recap: bounded marker reel (priority hints->chapters->restarts, chronological, budget/limit/truncated, skipped invalid), invalid query 400, refusals/401, both mounts and preflight pass');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
