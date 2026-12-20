'use strict';
/**
 * Timeline signals (plan-media-brain item 158): GET /v1/timelines/:objectId/signals returns chart buckets for
 * speech coverage, sound-event counts and timeline markers from the same authorized snapshot/transcript reads.
 * No raw words, sound labels or private refusal details leak; unavailable transcripts never become false zeroes.
 */
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { createSignalsService, createSignalsRoutes, parseQuery } = require('../server/timelines/signals');

const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const DENIED = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAW';

function snapshot(overrides = {}) {
    return {
        object_id: OBJECT, revision: 7, live_edge_ms: 60000,
        ranges: [{ from_ms: 0, to_ms: 60000, sources: ['disk'] }],
        gaps: [], markers: [{ at_ms: 1000, kind: 'chapter', id: 'c1' }, { at_ms: 25000, kind: 'highlight', id: 'h1' }],
        ...overrides,
    };
}

(async () => {
    // Query parsing: defaults, aliases, and invalid combinations.
    assert.deepEqual(parseQuery({}), { ok: true, kinds: ['speech', 'sound', 'markers'], fromMs: null, toMs: null, bucketMs: null });
    assert.equal(parseQuery({ kinds: 'speech,markers', from: '5000', to: '65000', bucket_ms: '10000' }).ok, true);
    assert.equal(parseQuery({ from_ms: '1', to_ms: '2', kinds: 'sound' }).ok, true);
    for (const bad of [
        { kinds: 'speech,faces' }, { kinds: 'speech,speech' }, { from: '-1' }, { from: 'x' }, { from: '1', from_ms: '2' },
        { bucket_ms: '999' }, { bucket_ms: '1.5' },
    ]) assert.equal(parseQuery(bad).ok, false, JSON.stringify(bad));

    const timeline = { async snapshot(id, actor) {
        if (id === DENIED) throw Object.assign(new Error('missing'), { status: 404 });
        if (actor && actor.type === 'denied') throw Object.assign(new Error('missing'), { status: 404 });
        return snapshot();
    } };
    const doc = {
        duration_ms: 60000,
        segments: [{ start_ms: 5000, end_ms: 15000, text: 'secret transcript words' }, { start_ms: 55000, end_ms: 65000, text: 'more secret words' }],
        sound_events: [{ start_ms: 15000, end_ms: 16000, label: 'secret music label' }, { start_ms: 25000, end_ms: 30000, label: 'secret laughter label' }],
    };
    let seenTranscript = null;
    const transcript = { async get(id, principal, options) { seenTranscript = { id, principal, options }; return doc; } };
    const service = createSignalsService({ timeline, transcript });

    const out = await service.readRequest(OBJECT, { type: 'anonymous' }, { from: '0', to: '60000', bucket_ms: '10000' });
    assert.equal(out.object_id, OBJECT);
    assert.equal(out.revision, 7);
    assert.equal(out.bucket_ms, 10000);
    assert.equal(out.tracks.length, 3);
    const byKind = Object.fromEntries(out.tracks.map((x) => [x.kind, x]));
    assert.deepEqual(byKind.speech.values.map((v) => v.value), [0.5, 0.5, 0, 0, 0, 0.5]);
    assert.deepEqual(byKind.sound.values.map((v) => v.value), [0, 1, 1, 0, 0, 0]);
    assert.deepEqual(byKind.markers.values.map((v) => v.value), [1, 0, 1, 0, 0, 0]);
    assert.equal(byKind.speech.available, true);
    assert.equal(byKind.sound.available, true);
    assert.equal(byKind.markers.available, true);
    const wire = JSON.stringify(out);
    for (const secret of ['secret transcript words', 'secret music label', 'secret laughter label']) assert.ok(!wire.includes(secret), 'no raw text or labels');
    assert.equal(out.tracks.every((t) => t.values.every((b) => b.from_ms >= 0 && b.to_ms <= 60000 && b.to_ms > b.from_ms)), true);

    // Overlapping speech intervals are united (never double counted) and a sound starting before the window is ignored.
    const overlapDoc = { duration_ms: 60000,
        segments: [{ start_ms: 5000, end_ms: 20000 }, { start_ms: 15000, end_ms: 25000 }, { start_ms: 50000, end_ms: 60000 }],
        sound_events: [{ start_ms: 4000, end_ms: 12000 }, { start_ms: 20000, end_ms: 21000 }] };
    const overlapService = createSignalsService({ timeline, transcript: { async get() { return overlapDoc; } } });
    const overlap = await overlapService.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech,sound', from: '10000', to: '30000', bucket_ms: '10000' });
    assert.deepEqual(overlap.tracks.find((t) => t.kind === 'speech').values.map((v) => v.value), [1, 0.5]);
    assert.deepEqual(overlap.tracks.find((t) => t.kind === 'sound').values.map((v) => v.value), [0, 1]);

    // Timeline access is rechecked after the transcript read; a withdrawal answers 404, a changed snapshot is used.
    let recheckCalls = 0, denyOnRecheck = true;
    const recheckTimeline = { async snapshot() {
        recheckCalls++;
        if (recheckCalls > 1 && denyOnRecheck) throw Object.assign(new Error('gone'), { status: 404 });
        return snapshot({ revision: 8, markers: [{ at_ms: 30000, kind: 'highlight', id: 'h2' }] });
    } };
    const recheckService = createSignalsService({ timeline: recheckTimeline, transcript: { async get() { return doc; } } });
    await assert.rejects(() => recheckService.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech', from: '0', to: '60000', bucket_ms: '10000' }), (e) => e.status === 404);
    denyOnRecheck = false; recheckCalls = 0;
    const refreshed = await recheckService.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'markers,speech', from: '0', to: '60000', bucket_ms: '10000' });
    assert.equal(recheckCalls, 2);
    assert.equal(refreshed.revision, 8);
    assert.deepEqual(refreshed.tracks.find((t) => t.kind === 'markers').values.map((v) => v.value), [0, 0, 0, 1, 0, 0]);

    // Default buckets are bounded (at most 120) and the span is half-open.
    const defaulted = await service.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'markers' });
    assert.equal(defaulted.from_ms, 0);
    assert.equal(defaulted.to_ms, 60000);
    assert.equal(defaulted.tracks.length, 1);
    assert.ok(defaulted.tracks[0].values.length <= 120);

    // Unavailable/disabled transcripts do not fabricate zeroes; marker reads survive.
    const broken = createSignalsService({ timeline, transcript: { async get() { throw Object.assign(new Error('down'), { status: 503 }); } } });
    const u = await broken.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech,sound,markers', from: '0', to: '10000', bucket_ms: '10000' });
    assert.equal(u.tracks.find((t) => t.kind === 'speech').available, false);
    assert.equal(u.tracks.find((t) => t.kind === 'speech').reason, 'transcript_unavailable');
    assert.deepEqual(u.tracks.find((t) => t.kind === 'speech').values, []);
    assert.equal(u.tracks.find((t) => t.kind === 'markers').available, true);
    const disabled = createSignalsService({ timeline, transcript: null });
    const d = await disabled.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech', from: '0', to: '10000' });
    assert.equal(d.tracks[0].available, false);
    assert.equal(d.tracks[0].reason, 'transcript_disabled');

    await assert.rejects(() => service.readRequest(OBJECT, { type: 'anonymous' }, { from: '5000', to: '5000' }), /to must be greater/);
    await assert.rejects(() => service.readRequest(OBJECT, { type: 'anonymous' }, { from: '0', to: String(31 * 24 * 3600 * 1000), bucket_ms: '3600000' }), /30 days/);
    await assert.rejects(() => service.readRequest(OBJECT, { type: 'anonymous' }, { from: '0', to: '700000', bucket_ms: '1000' }), /more than 600 buckets/);

    // Route surface: both mounts, no-store, anonymous CORS, invalid query 400, denied/missing 404, auth 401.
    const app = express();
    app.use(createSignalsRoutes({
        service,
        authenticate: async (req) => {
            if (req.get('Authorization') === 'Bearer bad') throw Object.assign(new Error('token'), { status: 401 });
            if (req.get('Authorization') === 'Bearer service') return { type: 'service', service: { sub: 'svc:live', cap: {} }, capability: 'media.timeline.read', forwarded: 4242 };
            if (req.get('X-Test-Actor') === 'denied') return { type: 'denied' };
            if (req.get('X-Test-Actor') === 'user') return { type: 'user', subject: 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV' };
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
        const ok = await fetch(`${base}/v1/timelines/${OBJECT}/signals?from=0&to=60000&bucket_ms=10000`);
        assert.equal(ok.status, 200);
        assert.equal(ok.headers.get('cache-control'), 'private, no-store');
        assert.equal(ok.headers.get('access-control-allow-origin'), '*');
        const body = await ok.json();
        assert.equal(body.tracks.length, 3);
        assert.equal((await fetch(`${base}/api/v1/timelines/${OBJECT}/signals?kinds=markers&from=0&to=60000&bucket_ms=10000`)).status, 200);
        const bad = await fetch(`${base}/v1/timelines/${OBJECT}/signals?kinds=faces`);
        assert.equal(bad.status, 400);
        assert.equal((await bad.json()).code, 'timeline.invalid_query');
        const denied = await fetch(`${base}/v1/timelines/${DENIED}/signals`);
        assert.equal(denied.status, 404);
        assert.equal((await denied.json()).code, 'resource.not_found');
        const unauth = await fetch(`${base}/v1/timelines/${OBJECT}/signals`, { headers: { authorization: 'Bearer bad' } });
        assert.equal(unauth.status, 401);
        assert.equal((await unauth.json()).code, 'token.invalid');
        const viewer = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
        const svc = await fetch(`${base}/v1/timelines/${OBJECT}/signals?from=0&to=60000&bucket_ms=10000`, {
            headers: { authorization: 'Bearer service', 'x-ov-viewer-subject': viewer },
        });
        assert.equal(svc.status, 200);
        assert.equal(seenTranscript.principal.forwarded, 4242, 'service owner from the timeline route survives');
        assert.equal(seenTranscript.principal.viewer.subject, viewer);
        assert.equal(seenTranscript.options.viewer, viewer);
    } finally { await new Promise((r) => server.close(r)); }

    console.log('timeline signals: downsampled speech/sound/markers, privacy, bounds, refusals and both mounts pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
