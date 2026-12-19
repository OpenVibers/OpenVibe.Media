'use strict';

const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createTimelineRangeTool } = require('../server/broadcasts/timeline-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const splitSnapshot = () => ({
    object_id: OBJECT_ID, revision: 9, snapshot_at: '2026-12-18T07:44:00.000Z',
    ranges: [
        { from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:40:20.000Z', from_ms: 120000, to_ms: 200000 },
        { from: '2026-12-18T07:40:50.000Z', to: '2026-12-18T07:41:20.000Z', from_ms: 230000, to_ms: 260000 },
    ],
    gaps: [{ from_ms: 200000, to_ms: 230000, reason: 'unavailable' }],
    markers: [
        { id: 'first', at_ms: 190000, kind: 'chapter' },
        { id: 'gap', at_ms: 215000, kind: 'chapter' },
        { id: 'second', at_ms: 235000, kind: 'chapter' },
    ],
});
const splitTranscript = { language: 'en', segments: [
    { start_ms: 182000, end_ms: 195000, text: 'first range' },
    { start_ms: 205000, end_ms: 215000, text: 'gap only' },
    { start_ms: 232000, end_ms: 238000, text: 'second range' },
] };

(async () => {
    let owners = 0, snapshots = 0, transcriptOptions = null;
    const reads = { get: async (actor, id) => { assert.strictEqual(actor, OWNER); assert.strictEqual(id, OBJECT_ID); owners++; } };
    const tool = createTimelineRangeTool({
        reads,
        timeline: {
            snapshot: async () => { throw new Error('the write path must not be used'); },
            snapshotReadOnly: async (id, principal) => {
                snapshots++;
                assert.strictEqual(id, OBJECT_ID);
                assert.deepStrictEqual(principal, { type: 'user', subject: OWNER, key: OWNER, staff: false });
                return splitSnapshot();
            },
        },
        transcript: { get: async (id, principal, options) => { transcriptOptions = { id, principal, options }; return splitTranscript; } },
    });

    const out = await tool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER, authorization: 'Bearer owner-token' });
    assert.strictEqual(out.from, '2026-12-18T07:40:00.000Z');
    assert.strictEqual(out.to, '2026-12-18T07:41:00.000Z');
    assert.strictEqual(out.revision, 9);
    assert.deepStrictEqual(out.overlaps.map((o) => [o.from_ms, o.to_ms]), [[180000, 200000], [230000, 240000]]);
    assert.deepStrictEqual(out.markers.map((m) => [m.id, m.at]), [
        ['first', '2026-12-18T07:40:10.000Z'], ['second', '2026-12-18T07:40:55.000Z'],
    ]);
    assert.deepStrictEqual(out.transcript.segments.map((s) => s.text), ['first range', 'second range']);
    assert.strictEqual(owners, 2, 'ownership is checked before and after the final read');
    assert.strictEqual(snapshots, 2, 'mapping is re-read after the transcript fetch before text is released');
    assert.strictEqual(transcriptOptions.options.authorization, 'Bearer owner-token');

    const epoch = await tool.run({ object_id: OBJECT_ID, from: Date.parse('2026-12-18T07:40:00Z'), to: Date.parse('2026-12-18T07:41:00Z') }, { actor: OWNER });
    assert.strictEqual(epoch.from, '2026-12-18T07:40:00.000Z');

    const belowNoTranscript = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => splitSnapshot() },
        transcript: { get: async () => { throw Object.assign(new Error('gone'), { status: 404 }); } } });
    const soft = await belowNoTranscript.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER });
    assert.strictEqual(soft.transcript, null);
    assert.strictEqual(soft.transcript_unavailable, true);

    const noOverlap = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => splitSnapshot() },
        transcript: { get: async () => { throw Error('must not be called without verified overlap'); } } });
    const empty = await noOverlap.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:30Z', to: '2026-12-18T07:40:40Z' }, { actor: OWNER });
    assert.deepStrictEqual(empty.overlaps, []);
    assert.deepStrictEqual(empty.markers, []);
    assert.strictEqual(empty.transcript, null);

    // Range endpoints clamp a one-ms wall/elapsed rounding difference instead of dropping the whole verified range.
    const roundedTool = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => ({
        ...splitSnapshot(), ranges: [{ from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:40:30.001Z', from_ms: 120000, to_ms: 210000 }],
        markers: [{ id: 'edge', at_ms: 190000, kind: 'restart' }],
    }) }, transcript: { get: async () => ({ language: 'en', segments: [] }) } });
    const rounded = await roundedTool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER });
    assert.deepStrictEqual(rounded.overlaps.map((o) => [o.from_ms, o.to_ms]), [[180000, 210000]]);
    assert.deepStrictEqual(rounded.markers.map((m) => m.id), ['edge']);

    // Half-open range overlap: a caption ending exactly at the start is excluded, a zero-length caption at the
    // start is handled as a point, and a caption starting at the end is excluded.
    const boundaryTool = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => splitSnapshot() },
        transcript: { get: async () => ({ language: 'en', segments: [
            { start_ms: 170000, end_ms: 180000, text: 'ends at start' },
            { start_ms: 180000, end_ms: 180000, text: 'point at start' },
            { start_ms: 180000, end_ms: 190000, text: 'interval inside first' },
            { start_ms: 230000, end_ms: 230000, text: 'point in second' },
            { start_ms: 240000, end_ms: 250000, text: 'starts at end' },
        ] }) } });
    const boundary = await boundaryTool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER });
    assert.deepStrictEqual(boundary.transcript.segments.map((s) => s.text), ['point at start', 'interval inside first', 'point in second']);

    // A live append outside the requested window changes the global revision/range end, but the selected overlap
    // spans and their sources are unchanged: historical captions must still be returned under the old snapshot.
    const appendedRanges = splitSnapshot().ranges.map((r, i) => (i === 1
        ? { ...r, to: '2026-12-18T07:42:30.000Z', to_ms: 300000 } : r));
    const appendedSnapshot = { ...splitSnapshot(), revision: 10, ranges: appendedRanges };
    let appendReads = 0;
    const appendTool = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => (++appendReads === 1 ? splitSnapshot() : appendedSnapshot) },
        transcript: { get: async () => splitTranscript } });
    const appended = await appendTool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER });
    assert.strictEqual(appended.revision, 9);
    assert.ok(appended.transcript && appended.transcript.segments.length >= 2, 'outside-window append keeps captions');
    assert.equal(appended.transcript_unavailable, undefined);
    assert.equal(appendReads, 2);

    // A source-tier change on a selected span is a source revision change: withhold the captions.
    const sourced = { ...splitSnapshot(), ranges: splitSnapshot().ranges.map((r, i) => ({ ...r, sources: i === 0 ? ['ram', 'disk'] : ['disk'] })) };
    const resourced = { ...sourced, revision: 10, ranges: sourced.ranges.map((r, i) => (i === 0 ? { ...r, sources: ['archive'] } : r)) };
    let sourceReads = 0;
    const sourceTool = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => (++sourceReads === 1 ? sourced : resourced) },
        transcript: { get: async () => splitTranscript } });
    const sourceChanged = await sourceTool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER });
    assert.strictEqual(sourceChanged.transcript, null);
    assert.strictEqual(sourceChanged.transcript_unavailable, true);

    // A fresh read that returns 404 withholds the earlier markers/ranges instead of returning source data.
    let goneReads = 0;
    const goneTool = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => {
        if (++goneReads === 1) return splitSnapshot();
        throw Object.assign(new Error('gone'), { status: 404 });
    } }, transcript: { get: async () => splitTranscript } });
    await assert.rejects(
        () => goneTool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found',
    );
    assert.equal(goneReads, 2);

    // A transcript denial that coincides with a failed fresh timeline read still withholds the earlier markers/ranges.
    let deniedGoneReads = 0;
    const deniedGoneTool = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => {
        if (++deniedGoneReads === 1) return splitSnapshot();
        throw Object.assign(new Error('gone'), { status: 404 });
    } }, transcript: { get: async () => { throw Object.assign(new Error('denied'), { status: 404 }); } } });
    await assert.rejects(
        () => deniedGoneTool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found',
    );
    assert.equal(deniedGoneReads, 2);

    // If the transcript fails but the fresh timeline read still authorizes the source, only captions are withheld.
    let transcriptFailedReads = 0;
    const transcriptFailedTool = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => {
        transcriptFailedReads++;
        return splitSnapshot();
    } }, transcript: { get: async () => { throw Object.assign(new Error('denied'), { status: 404 }); } } });
    const transcriptFailed = await transcriptFailedTool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER });
    assert.equal(transcriptFailedReads, 2);
    assert.strictEqual(transcriptFailed.transcript, null);
    assert.strictEqual(transcriptFailed.transcript_unavailable, true);
    assert.deepStrictEqual(transcriptFailed.markers.map((m) => m.id), ['first', 'second']);

    // If the recording mapping changes while the transcript is fetched, withhold the transcript rather than label
    // new text with the old overlap/revision.
    let remapReads = 0;
    const remapSnapshot = { ...splitSnapshot(), revision: 10, ranges: [
        { from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:40:30.000Z', from_ms: 120000, to_ms: 210000 },
    ] };
    const remapTool = createTimelineRangeTool({ reads, timeline: { snapshotReadOnly: async () => (++remapReads === 1 ? splitSnapshot() : remapSnapshot) },
        transcript: { get: async () => splitTranscript } });
    const remapped = await remapTool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER });
    assert.strictEqual(remapped.revision, 9);
    assert.strictEqual(remapped.transcript, null);
    assert.strictEqual(remapped.transcript_unavailable, true);
    assert.strictEqual(remapReads, 2);

    for (const args of [
        { object_id: OBJECT_ID, from: '2026-12-18T07:41:00Z', to: '2026-12-18T07:41:00Z' },
        { object_id: OBJECT_ID, from: '2026-12-18T07:41:00Z', to: '2026-12-18T07:40:00Z' },
        { object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-19T07:40:01Z' },
        { object_id: OBJECT_ID, from: '2026-02-30T07:40:00Z', to: '2026-12-18T07:41:00Z' },
        { object_id: 'bad', from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' },
    ]) await assert.rejects(() => tool.run(args, { actor: OWNER }), (err) => err.mcpMessage === 'Invalid tool arguments');

    let revoked = false;
    const race = createTimelineRangeTool({
        reads: { get: async () => { if (revoked) throw Object.assign(new Error('revoked'), { status: 404 }); } },
        timeline: { snapshotReadOnly: async () => splitSnapshot() },
        transcript: { get: async () => { revoked = true; return { language: 'en', segments: [] }; } },
    });
    await assert.rejects(() => race.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');

    // MCP advertises and calls the range tool through the broadcast read route.
    const app = express();
    app.use(express.json());
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token' ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] } : null,
        origin: 'https://media.example', enabled: true,
        service: { list: async () => ({ broadcasts: [] }), get: async () => ({}), parts: async () => ({}), events: async () => ({}) },
        extraTools: [tool],
    }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        const listed = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }).then((r) => r.json());
        assert.ok(listed.result.tools.some((t) => t.name === 'media.timeline.range'));
        const called = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'media.timeline.range',
                arguments: { object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:41:00Z' } } }) }).then((r) => r.json());
        assert.strictEqual(called.result.isError, undefined);
        assert.deepStrictEqual(called.result.structuredContent.markers.map((m) => m.id), ['first', 'second']);
    } finally { await new Promise((r) => server.close(r)); }

    console.log('broadcast timeline range tool: overlaps, markers, transcript, clamping, ownership recheck and MCP pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
