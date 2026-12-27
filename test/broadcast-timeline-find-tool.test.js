'use strict';
// media.timeline.find (plan item 126): one owner MCP path finding a named moment across speech,
// sound labels and marker kinds, with per-signal availability named instead of silent.
const assert = require('node:assert');
const { createTimelineFindTool } = require('../server/broadcasts/timeline-tool');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const snapshot = () => ({
    object_id: OBJECT_ID, revision: 7,
    ranges: [{ from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:43:00.000Z', from_ms: 120000, to_ms: 360000 }],
    gaps: [],
    markers: [{ id: 'restart_e1', at_ms: 190000, kind: 'restart' }, { id: 'later', at_ms: 330000, kind: 'chapter' }],
});
let ownershipCalls = [];
const allowReads = { get: async (actor, id) => { ownershipCalls.push({ actor, id }); } };
const timeline = { snapshotReadOnly: async () => snapshot() };
const transcriptOk = { get: async () => ({
    language: 'en',
    segments: [
        { start_ms: 170000, end_ms: 185000, text: 'before the robot rolls in' },
        { start_ms: 200000, end_ms: 205000, text: 'the robot waves' },
        { start_ms: 260000, end_ms: 265000, text: 'unrelated cooking' },
    ],
    sound_events: [
        { start_ms: 182000, end_ms: 183000, label: 'robot servo whirr' },
        { start_ms: 240000, end_ms: 241000, label: 'applause' },
    ],
}) };

(async () => {
    const tool = createTimelineFindTool({ reads: allowReads, timeline, transcript: transcriptOk });
    assert.strictEqual(tool.name, 'media.timeline.find');

    ownershipCalls = [];
    const out = await tool.run({ object_id: OBJECT_ID, q: 'robot' }, { actor: OWNER, authorization: 'Bearer x' });
    assert.strictEqual(out.object_id, OBJECT_ID);
    assert.deepStrictEqual(out.signals, { speech: 'ok', sound: 'ok', markers: 'ok' });
    assert.strictEqual(out.truncated, false, 'complete small result is not truncated');
    // Speech hits at 170000/200000, sound hit at 182000 — one sorted list across signal types.
    assert.deepStrictEqual(out.hits.map((h) => [h.signal, h.start_ms ?? h.at_ms]),
        [['speech', 170000], ['sound', 182000], ['speech', 200000]]);
    assert.ok(out.hits[0].text.includes('robot rolls in'));
    assert.ok(out.hits[1].label.includes('servo'));
    assert.strictEqual(ownershipCalls.length, 2, 'ownership checked before and after the reads');

    // Multi-term: every term must appear.
    const both = await tool.run({ object_id: OBJECT_ID, q: 'robot waves' }, { actor: OWNER });
    assert.deepStrictEqual(both.hits.map((h) => h.start_ms), [200000]);

    // Marker kind search.
    const marker = await tool.run({ object_id: OBJECT_ID, q: 'restart' }, { actor: OWNER });
    assert.deepStrictEqual(marker.hits, [{ signal: 'markers', at_ms: 190000, kind: 'restart' }]);

    // Kinds filter + bounds.
    const filtered = await tool.run({ object_id: OBJECT_ID, q: 'robot', kinds: ['sound'], from_ms: 190000 }, { actor: OWNER });
    assert.deepStrictEqual(filtered.hits, [], 'sound hit at 182000 is before from_ms');
    assert.strictEqual(filtered.signals.speech, 'disabled', 'unrequested signals report disabled, not ok');
    assert.deepStrictEqual(filtered.signals, { speech: 'disabled', sound: 'ok', markers: 'disabled' },
        'an unrequested marker search reports disabled, not ok');
    // A marker-only word with markers left out finds nothing and says markers were not searched.
    const noMarkers = await tool.run({ object_id: OBJECT_ID, q: 'restart', kinds: ['speech', 'sound'] }, { actor: OWNER });
    assert.deepStrictEqual(noMarkers.hits, []);
    assert.deepStrictEqual(noMarkers.signals, { speech: 'ok', sound: 'ok', markers: 'disabled' });
    const noMarkersNoTx = await createTimelineFindTool({ reads: allowReads, timeline, transcript: null })
        .run({ object_id: OBJECT_ID, q: 'restart', kinds: ['speech'] }, { actor: OWNER });
    assert.deepStrictEqual(noMarkersNoTx.signals, { speech: 'disabled', sound: 'disabled', markers: 'disabled' });

    // No transcript anywhere: signals name it, markers still answer.
    const noTx = createTimelineFindTool({ reads: allowReads, timeline, transcript: null });
    const out2 = await noTx.run({ object_id: OBJECT_ID, q: 'restart' }, { actor: OWNER });
    assert.deepStrictEqual(out2.signals, { speech: 'disabled', sound: 'disabled', markers: 'ok' });
    assert.strictEqual(out2.hits.length, 1);

    // Missing transcript (404) is named missing, distinct from unavailable.
    const missingTx = createTimelineFindTool({ reads: allowReads, timeline, transcript: { get: async () => { const e = new Error('nope'); e.status = 404; throw e; } } });
    const out3 = await missingTx.run({ object_id: OBJECT_ID, q: 'robot' }, { actor: OWNER });
    assert.deepStrictEqual(out3.signals, { speech: 'missing', sound: 'missing', markers: 'ok' });
    assert.deepStrictEqual(out3.hits, []);
    assert.strictEqual(out3.truncated, false);

    // Unavailable transcript (non-404) is named unavailable, distinct from 404 missing.
    const unavailableTx = createTimelineFindTool({ reads: allowReads, timeline, transcript: { get: async () => { const e = new Error('down'); e.status = 503; throw e; } } });
    const un = await unavailableTx.run({ object_id: OBJECT_ID, q: 'robot' }, { actor: OWNER });
    assert.deepStrictEqual(un.signals, { speech: 'unavailable', sound: 'unavailable', markers: 'ok' });
    assert.deepStrictEqual(un.hits, []);
    assert.strictEqual(un.truncated, false);

    // Limit caps the retained earliest hits and reports truncation when more matches exist.
    const limited = await tool.run({ object_id: OBJECT_ID, q: 'robot', limit: 2 }, { actor: OWNER });
    assert.deepStrictEqual(limited.hits.map((h) => [h.signal, h.start_ms ?? h.at_ms]), [['speech', 170000], ['sound', 182000]]);
    assert.strictEqual(limited.truncated, true, 'dropping later matches is reported');
    const noCut = await tool.run({ object_id: OBJECT_ID, q: 'robot', kinds: ['sound'], limit: 2 }, { actor: OWNER });
    assert.strictEqual(noCut.truncated, false, 'limit larger than match count is not truncated');

    // Oversized transcript/marker sets are scanned with a hard cap and bounded result memory.
    const hugeSegments = Array.from({ length: 2500 }, (_, i) => ({ start_ms: 120000 + i * 100, end_ms: 120050 + i * 100, text: `robot ${i}` }));
    const hugeTx = createTimelineFindTool({
        reads: allowReads,
        timeline: { snapshotReadOnly: async () => ({ ...snapshot(), markers: [] }) },
        transcript: { get: async () => ({ language: 'en', segments: hugeSegments, sound_events: [] }) },
    });
    const bounded = await hugeTx.run({ object_id: OBJECT_ID, q: 'robot', kinds: ['speech'], limit: 5 }, { actor: OWNER });
    assert.deepStrictEqual(bounded.hits.map((h) => h.start_ms), [120000, 120100, 120200, 120300, 120400], 'earliest 5 of the scanned prefix');
    assert.strictEqual(bounded.hits.length, 5, 'response memory stays bounded by limit');
    assert.strictEqual(bounded.truncated, true, 'oversized scan and dropped matches both report truncation');
    const hugeMarkers = Array.from({ length: 2500 }, (_, i) => ({ id: `m${i}`, at_ms: 120000 + i, kind: i === 0 ? 'robot-first' : i === 2499 ? 'robot-last' : 'chapter' }));
    const hugeMarkerTool = createTimelineFindTool({
        reads: allowReads,
        timeline: { snapshotReadOnly: async () => ({ ...snapshot(), markers: hugeMarkers }) },
        transcript: null,
    });
    const boundedMarkers = await hugeMarkerTool.run({ object_id: OBJECT_ID, q: 'robot', kinds: ['markers'], limit: 5 }, { actor: OWNER });
    assert.deepStrictEqual(boundedMarkers.hits, [{ signal: 'markers', at_ms: 120000, kind: 'robot-first' }]);
    assert.strictEqual(boundedMarkers.truncated, true, 'marker scan cap reports it did not scan the tail');


    // Sound search reads the transcript service's real field, `sound_events` (a bare `events` list is not it).
    const soundOnly = await tool.run({ object_id: OBJECT_ID, q: 'servo', kinds: ['sound'] }, { actor: OWNER });
    assert.deepStrictEqual(soundOnly.hits.map((h) => [h.signal, h.start_ms]), [['sound', 182000]]);
    const legacyShape = createTimelineFindTool({ reads: allowReads, timeline, transcript: { get: async () => ({
        segments: [], events: [{ start_ms: 182000, end_ms: 183000, label: 'robot servo whirr' }] }) } });
    assert.deepStrictEqual((await legacyShape.run({ object_id: OBJECT_ID, q: 'servo', kinds: ['sound'] }, { actor: OWNER })).hits, []);

    // Query terms are never silently dropped: 13 distinct words are rejected, 12 all must match.
    const words = Array.from({ length: 13 }, (_, i) => `w${i}`);
    const wordsTx = createTimelineFindTool({ reads: allowReads, timeline, transcript: { get: async () => ({
        segments: [{ start_ms: 200000, end_ms: 201000, text: words.slice(0, 12).join(' ') }], sound_events: [] }) } });
    await assert.rejects(() => wordsTx.run({ object_id: OBJECT_ID, q: words.join(' ') }, { actor: OWNER }), (e) => e.status === 400);
    const twelve = await wordsTx.run({ object_id: OBJECT_ID, q: words.slice(0, 12).join(' '), kinds: ['speech'] }, { actor: OWNER });
    assert.strictEqual(twelve.hits.length, 1);
    const repeated = await wordsTx.run({ object_id: OBJECT_ID, q: words.slice(0, 12).join(' ') + ' w0 w1', kinds: ['speech'] }, { actor: OWNER });
    assert.strictEqual(repeated.hits.length, 1, 'repeated words are one term');

    // A recording part made private during the transcript read: the fresh timeline check is denied, so nothing
    // read earlier (marker kinds and times included) is returned, whether the transcript said 404 or answered.
    for (const txGet of [async () => { const e = new Error('gone'); e.status = 404; throw e; }, transcriptOk.get]) {
        let snaps = 0;
        const revoking = createTimelineFindTool({ reads: allowReads, transcript: { get: txGet },
            timeline: { snapshotReadOnly: async () => { if (++snaps > 1) { const e = new Error('private'); e.status = 404; throw e; } return snapshot(); } } });
        await assert.rejects(() => revoking.run({ object_id: OBJECT_ID, q: 'restart' }, { actor: OWNER }), (e) => e.status === 404);
        assert.strictEqual(snaps, 2, 'timeline access rechecked after the transcript attempt');
    }
    let failSnaps = 0;
    const flaky = createTimelineFindTool({ reads: allowReads, transcript: transcriptOk,
        timeline: { snapshotReadOnly: async () => { if (++failSnaps > 1) throw new Error('db down'); return snapshot(); } } });
    await assert.rejects(() => flaky.run({ object_id: OBJECT_ID, q: 'robot' }, { actor: OWNER }), (e) => e.status === 503);
    // Markers come from the fresh snapshot, not the first one.
    let freshSnaps = 0;
    const moved = createTimelineFindTool({ reads: allowReads, transcript: transcriptOk,
        timeline: { snapshotReadOnly: async () => (++freshSnaps === 1 ? snapshot() : { ...snapshot(), markers: [] }) } });
    assert.deepStrictEqual((await moved.run({ object_id: OBJECT_ID, q: 'restart', kinds: ['markers', 'speech'] }, { actor: OWNER })).hits, []);

    // Validation.
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, q: '' }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, q: 'x', kinds: ['bogus'] }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, q: 'x', limit: 99 }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => tool.run({ object_id: 'med_nope', q: 'x' }, { actor: OWNER }), (e) => e.status === 400);

    // A non-owner reads nothing: reads.get refusing surfaces as not-found, before any search.
    const denied = createTimelineFindTool({ reads: { get: async () => { const e = new Error('no'); e.status = 404; throw e; } }, timeline, transcript: transcriptOk });
    await assert.rejects(() => denied.run({ object_id: OBJECT_ID, q: 'robot' }, { actor: 'usr_other' }), (e) => e.status === 404);

    console.log('broadcast-timeline-find-tool: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
