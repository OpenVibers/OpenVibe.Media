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

    // Window shortening after the transcript read is a source cut and is refused; a timeline that was already
    // short before the transcript read still works, and clipped carry-in sounds are distinct from zero onsets.
    let shortened = false;
    const shortenTimeline = { async snapshot() {
        return shortened
            ? snapshot({ ranges: [{ from_ms: 0, to_ms: 10000 }], live_edge_ms: 10000, markers: [] })
            : snapshot();
    } };
    const shortenDoc = { duration_ms: 60000,
        segments: [{ start_ms: 5000, end_ms: 15000 }, { start_ms: 15000, end_ms: 20000 }],
        sound_events: [{ start_ms: 0, end_ms: 1000, clipped: true }, { start_ms: 0, end_ms: 1000 }, { start_ms: 15000, end_ms: 16000 }] };
    const shortenService = createSignalsService({ timeline: shortenTimeline, transcript: { async get() { shortened = true; return shortenDoc; } } });
    await assert.rejects(() => shortenService.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech,sound', bucket_ms: '5000' }), (e) => e.status === 404);
    let recutNoTranscript = 0;
    const recutMarkers = createSignalsService({ timeline: { async snapshot() { return recutNoTranscript++ === 0 ? snapshot() : snapshot({ ranges: [{ from_ms: 1000, to_ms: 11000 }], live_edge_ms: 11000, markers: [] }); } }, transcript: null });
    await assert.rejects(() => recutMarkers.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'markers', bucket_ms: '5000' }), (e) => e.status === 404, 'same-duration recut is refused on the markers-only path');
    const alreadyShort = { async snapshot() { return snapshot({ ranges: [{ from_ms: 0, to_ms: 10000 }], live_edge_ms: 10000, markers: [] }); } };
    const short = await createSignalsService({ timeline: alreadyShort, transcript: { async get() { return shortenDoc; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech,sound', bucket_ms: '5000' });
    assert.equal(short.to_ms, 10000);
    assert.deepEqual(short.tracks.find((t) => t.kind === 'speech').values.map((v) => v.value), [0, 1]);
    assert.deepEqual(short.tracks.find((t) => t.kind === 'sound').values.map((v) => v.value), [1, 0]);

    // Markers-only and transcripts-off paths also recheck alias/access after the last read.
    let markerSnaps = 0;
    const markerRecheck = createSignalsService({ timeline: { async snapshot() { markerSnaps++; if (markerSnaps > 1) throw Object.assign(new Error('gone'), { status: 404 }); return snapshot(); } }, transcript: null });
    await assert.rejects(() => markerRecheck.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'markers' }), (e) => e.status === 404);
    let offSnaps = 0, offResolves = 0;
    const offRecheck = createSignalsService({ timeline: { async snapshot() { offSnaps++; return snapshot(); } }, transcript: null,
        resolveId: async () => (++offResolves === 2 ? DENIED : OBJECT) });
    await assert.rejects(() => offRecheck.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech' }), (e) => e.status === 404, 'alias remap after the last read is refused with transcripts off');

    // Empty playable ranges fall back to the verified transcript duration; snapshot-known overlimits refuse before I/O.
    const noRanges = { async snapshot() { return snapshot({ ranges: [], live_edge_ms: null, markers: [] }); } };
    const durationFallback = await createSignalsService({ timeline: noRanges, transcript: { async get() { return { duration_ms: 60000, segments: [{ start_ms: 5000, end_ms: 15000 }], sound_events: [] }; } } })
        .readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech' });
    assert.equal(durationFallback.to_ms, 60000);
    assert.deepEqual(durationFallback.tracks[0].values.length, 60);
    let overTranscriptCalls = 0, overAliasCalls = 0;
    const snapshotOver = createSignalsService({ timeline: { async snapshot() { return snapshot({ ranges: [{ from_ms: 0, to_ms: 31 * 24 * 3600 * 1000 }], live_edge_ms: null, markers: [] }); } },
        transcript: { async get() { overTranscriptCalls++; return doc; } }, resolveId: async () => { overAliasCalls++; return OBJECT; } });
    await assert.rejects(() => snapshotOver.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech' }), /30 days/);
    assert.equal(overTranscriptCalls, 0, 'snapshot-known overlimit is refused before transcript I/O');
    await assert.rejects(() => snapshotOver.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech', from: '5000', to: '5000' }), /to must be greater/);
    assert.equal(overAliasCalls, 1, 'empty explicit window is refused before alias lookup');
    const preflight = require('../server/timelines/preflight');
    assert.equal(preflight.isTimelinePreflight(`/v1/timelines/${OBJECT}/signals`, 'GET'), true);
    assert.equal(preflight.isTimelinePreflight(`/api/v1/timelines/${OBJECT}/signals`, 'HEAD'), true);
    assert.equal(preflight.isTimelinePreflight(`/api/v1/timelines/${OBJECT}/signals`, 'PUT'), false);

    // Valid appends and marker-only updates on the same object are accepted with the refreshed window/revision.
    let snapStage = 0;
    const appendedTimeline = { async snapshot() {
        snapStage++;
        return snapStage === 1 ? snapshot() : snapshot({ revision: 9, ranges: [{ from_ms: 0, to_ms: 90000 }], live_edge_ms: 90000,
            markers: [{ at_ms: 30000, kind: 'highlight', id: 'h2' }] });
    } };
    const appendedService = createSignalsService({ timeline: appendedTimeline,
        transcript: { async get() { return { duration_ms: 60000, segments: [{ start_ms: 5000, end_ms: 15000 }], sound_events: [] }; } } });
    const appended = await appendedService.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech,markers', bucket_ms: '30000' });
    assert.equal(appended.revision, 9);
    assert.equal(appended.to_ms, 90000);
    assert.deepEqual(appended.tracks.find((t) => t.kind === 'markers').values.map((v) => v.value), [0, 1, 0]);
    assert.deepEqual(appended.tracks.find((t) => t.kind === 'speech').values.map((v) => v.value), [0.333, 0, 0]);

    // A remapped request alias during the transcript read is rejected rather than returning the old object.
    let resolves = 0;
    const remapService = createSignalsService({
        timeline: { async snapshot(id) { return snapshot({ object_id: id }); } },
        transcript: { async get() { return doc; } },
        resolveId: async () => (resolves++ === 0 ? OBJECT : DENIED),
    });
    await assert.rejects(() => remapService.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'speech', from: '0', to: '60000', bucket_ms: '10000' }), (e) => e.status === 404);

    // Default bounds: a marker at zero, a sole later marker, and a distant marker outside a real timeline;
    // explicit bounds remain exactly as requested.
    const zeroMarker = createSignalsService({ timeline: { async snapshot() {
        return snapshot({ ranges: [], live_edge_ms: null, markers: [{ at_ms: 0, kind: 'chapter', id: 'z' }] });
    } }, transcript: null });
    const zero = await zeroMarker.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'markers' });
    assert.equal(zero.from_ms, 0);
    assert.equal(zero.to_ms, 1);
    assert.equal(zero.tracks[0].values.reduce((n, b) => n + b.value, 0), 1);
    const laterMarker = createSignalsService({ timeline: { async snapshot() {
        return snapshot({ ranges: [], live_edge_ms: null, markers: [{ at_ms: 5000, kind: 'chapter', id: 'l' }] });
    } }, transcript: null });
    const later = await laterMarker.readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'markers' });
    assert.equal(later.to_ms, 5001);
    assert.equal(later.tracks[0].values.reduce((n, b) => n + b.value, 0), 1);
    const distantTimeline = { async snapshot() {
        return snapshot({ ranges: [{ from_ms: 0, to_ms: 10000 }], live_edge_ms: 10000,
            markers: [{ at_ms: 0, kind: 'chapter', id: 'z' }, { at_ms: 60000, kind: 'highlight', id: 'far' }] });
    } };
    const distant = await createSignalsService({ timeline: distantTimeline, transcript: null }).readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'markers' });
    assert.equal(distant.to_ms, 10000);
    assert.equal(distant.tracks[0].values.reduce((n, b) => n + b.value, 0), 1);
    const explicit = await createSignalsService({ timeline: distantTimeline, transcript: null }).readRequest(OBJECT, { type: 'anonymous' }, { kinds: 'markers', from: '0', to: '70000', bucket_ms: '10000' });
    assert.equal(explicit.from_ms, 0);
    assert.equal(explicit.to_ms, 70000);
    assert.equal(explicit.tracks[0].values.reduce((n, b) => n + b.value, 0), 2);

    // Known overlong/overbucket windows are rejected before any timeline or transcript read.
    let guardSnapshots = 0, guardTranscripts = 0;
    const guarded = createSignalsService({
        timeline: { async snapshot() { guardSnapshots++; return snapshot(); } },
        transcript: { async get() { guardTranscripts++; return doc; } },
    });
    await assert.rejects(() => guarded.readRequest(OBJECT, { type: 'anonymous' }, { from: '0', to: String(31 * 24 * 3600 * 1000), bucket_ms: '3600000' }), /30 days/);
    assert.equal(guardSnapshots, 0);
    await assert.rejects(() => guarded.readRequest(OBJECT, { type: 'anonymous' }, { from: '0', to: '700000', bucket_ms: '1000' }), /more than 600 buckets/);
    assert.equal(guardSnapshots, 0);
    assert.equal(guardTranscripts, 0);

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
        seenTranscript = null;
        const badViewer = await fetch(`${base}/v1/timelines/${OBJECT}/signals?from=0&to=60000&bucket_ms=10000`, {
            headers: { authorization: 'Bearer service', 'x-ov-viewer-subject': 'not-a-person' },
        });
        assert.equal(badViewer.status, 400);
        assert.equal((await badViewer.json()).code, 'input.invalid');
        assert.equal(seenTranscript, null, 'invalid explicit viewer fails closed before the transcript read');
    } finally { await new Promise((r) => server.close(r)); }

    console.log('timeline signals: downsampled speech/sound/markers, privacy, bounds, refusals and both mounts pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
