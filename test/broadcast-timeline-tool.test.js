'use strict';

const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createTimelineAtTool } = require('../server/broadcasts/timeline-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const snapshot = () => ({
    object_id: OBJECT_ID, revision: 7, snapshot_at: '2026-12-18T07:44:00.000Z',
    ranges: [{ from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:43:00.000Z', from_ms: 120000, to_ms: 360000, sources: ['720p'] }],
    gaps: [], markers: [{ id: 'restart_e1', at_ms: 190000, kind: 'restart' }, { id: 'later', at_ms: 330000, kind: 'chapter' }],
});
let calls = [];
const tool = createTimelineAtTool({
    timeline: { snapshot: async (id, principal) => { calls.push({ kind: 'snapshot', id, principal }); return snapshot(); } },
    transcript: { get: async (id, principal, options) => { calls.push({ kind: 'transcript', id, principal, options }); return {
        language: 'en', segments: [
            { start_ms: 170000, end_ms: 185000, text: 'before the minute' },
            { start_ms: 182000, end_ms: 195000, text: 'robot rolls in' },
            { start_ms: 245000, end_ms: 250000, text: 'after the minute' },
        ], sound_events: [],
    }; } },
});

(async () => {
    calls = [];
    const out = await tool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER, authorization: 'Bearer owner-token' });
    assert.strictEqual(out.object_id, OBJECT_ID);
    assert.strictEqual(out.revision, 7);
    assert.strictEqual(out.elapsed_ms, 190000, '07:40:10 is 70 s after the range anchor at 07:39:00');
    assert.strictEqual(out.in_gap, false);
    assert.deepStrictEqual(out.minute.from_ms, 180000);
    assert.deepStrictEqual(out.minute.to_ms, 240000);
    assert.deepStrictEqual(out.markers.map((m) => m.id), ['restart_e1']);
    assert.strictEqual(out.markers[0].at, '2026-12-18T07:40:10.000Z');
    assert.deepStrictEqual(out.transcript.segments.map((s) => s.text), ['before the minute', 'robot rolls in']);
    assert.deepStrictEqual(calls[0], { kind: 'snapshot', id: OBJECT_ID, principal: { type: 'user', subject: OWNER, key: OWNER, staff: false } });
    assert.strictEqual(calls[1].options.authorization, 'Bearer owner-token');

    const epoch = await tool.run({ object_id: OBJECT_ID, at: Date.parse('2026-12-18T07:40:10Z') }, { actor: OWNER });
    assert.strictEqual(epoch.elapsed_ms, 190000);

    const gapTool = createTimelineAtTool({ timeline: { snapshot: async () => ({
        ...snapshot(), ranges: [{ ...snapshot().ranges[0], from: '2026-12-18T07:41:00.000Z', to: '2026-12-18T07:43:00.000Z' }],
    }) }, transcript: { get: async () => { throw Error('must not be called'); } } });
    const gap = await gapTool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER });
    assert.strictEqual(gap.in_gap, true);
    assert.strictEqual(gap.range, null);
    assert.deepStrictEqual(gap.markers, []);
    assert.strictEqual(gap.transcript, null);

    const noTranscript = createTimelineAtTool({ timeline: { snapshot: async () => snapshot() },
        transcript: { get: async () => { throw Object.assign(Error('gone'), { status: 404 }); } } });
    const soft = await noTranscript.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER });
    assert.strictEqual(soft.transcript, null);
    assert.strictEqual(soft.transcript_unavailable, true);
    assert.deepStrictEqual(soft.markers.map((m) => m.id), ['restart_e1']);

    await assert.rejects(() => tool.run({ object_id: 'bad', at: 0 }, { actor: OWNER }), (err) => err.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, at: '07:40' }, { actor: OWNER }), (err) => err.mcpMessage === 'Invalid tool arguments');

    // The MCP surface advertises and calls the extra tool with the same owner-token boundary.
    const app = express();
    app.use(express.json());
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token'
            ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] } : null,
        origin: 'https://media.example', enabled: true, service: {
            list: async () => ({ broadcasts: [] }), get: async () => ({}), parts: async () => ({}), events: async () => ({}),
        }, extraTools: [tool],
    }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        const listed = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }).then((r) => r.json());
        assert.ok(listed.result.tools.some((t) => t.name === 'media.timeline.at'));
        const called = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'media.timeline.at',
                arguments: { object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' } } }) }).then((r) => r.json());
        assert.strictEqual(called.result.isError, undefined);
        assert.strictEqual(called.result.structuredContent.elapsed_ms, 190000);
        assert.deepStrictEqual(called.result.structuredContent.markers.map((m) => m.id), ['restart_e1']);
        const unauthorized = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'media.timeline.at',
                arguments: { object_id: OBJECT_ID, at: 0 } } }) });
        assert.strictEqual(unauthorized.status, 401);
        const invalid = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'media.timeline.at',
                arguments: { object_id: OBJECT_ID, at: 'not a time' } } }) }).then((r) => r.json());
        assert.strictEqual(invalid.result.isError, true);
    } finally { await new Promise((r) => server.close(r)); }
    console.log('broadcast timeline tool: minute mapping, gaps, transcript fallback and MCP auth pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
