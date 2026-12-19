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
    events: [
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
