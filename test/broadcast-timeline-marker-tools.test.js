'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { createTimelineMarkerTools } = require('../server/broadcasts/timeline-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';

(async () => {
    const calls = [];
    const timeline = {
        setMarker: async (objectId, markerId, marker, actor) => {
            calls.push({ op: 'set', objectId, markerId, marker, actor });
            return { marker: { id: markerId, ...marker }, created: true, revision: 8 };
        },
        removeMarker: async (objectId, markerId, actor) => {
            calls.push({ op: 'remove', objectId, markerId, actor });
            return { marker_id: markerId, removed: true, revision: 9 };
        },
    };
    const [setTool, removeTool] = createTimelineMarkerTools({ timeline });
    assert.strictEqual(setTool.name, 'media.timeline.marker.set');
    assert.strictEqual(removeTool.name, 'media.timeline.marker.remove');
    assert.strictEqual(setTool.annotations.readOnlyHint, false);
    assert.strictEqual(setTool.annotations.destructiveHint, true, 'marker set can replace an existing marker');
    assert.strictEqual(setTool.annotations.idempotentHint, true, 'identical marker sets are now a store no-op');
    assert.strictEqual(removeTool.annotations.readOnlyHint, false);
    assert.strictEqual(removeTool.annotations.destructiveHint, true);

    const set = await setTool.run({ object_id: OBJECT_ID, marker_id: 'my-highlight', at_ms: 1234, kind: 'highlight' }, { actor: OWNER });
    assert.deepStrictEqual(set, { marker: { id: 'my-highlight', at_ms: 1234, kind: 'highlight' }, created: true, revision: 8 });
    assert.deepStrictEqual(calls[0], { op: 'set', objectId: OBJECT_ID, markerId: 'my-highlight', marker: { at_ms: 1234, kind: 'highlight' },
        actor: { type: 'user', subject: OWNER, key: OWNER } });
    const removed = await removeTool.run({ object_id: OBJECT_ID, marker_id: 'my-highlight' }, { actor: OWNER });
    assert.deepStrictEqual(removed, { marker_id: 'my-highlight', removed: true, revision: 9 });
    assert.deepStrictEqual(calls[1], { op: 'remove', objectId: OBJECT_ID, markerId: 'my-highlight',
        actor: { type: 'user', subject: OWNER, key: OWNER } });

    for (const bad of [
        {}, { object_id: 'bad', marker_id: 'x', at_ms: 0, kind: 'highlight' },
        { object_id: OBJECT_ID, marker_id: '-bad', at_ms: 0, kind: 'highlight' },
        { object_id: OBJECT_ID, marker_id: 'x', at_ms: -1, kind: 'highlight' },
        { object_id: OBJECT_ID, marker_id: 'x', at_ms: 1.5, kind: 'highlight' },
        { object_id: OBJECT_ID, marker_id: 'x', at_ms: 0, kind: 'scene' },
        { object_id: OBJECT_ID, marker_id: 'x', at_ms: 0, kind: 'highlight', extra: 1 },
    ]) await assert.rejects(() => setTool.run(bad, { actor: OWNER }), (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(() => removeTool.run({ object_id: OBJECT_ID }, { actor: OWNER }), (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(() => removeTool.run({ object_id: OBJECT_ID, marker_id: 'x', at_ms: 0 }, { actor: OWNER }), (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');

    for (const [status, expected] of [[400, 400], [401, 401], [403, 404], [404, 404], [503, 503]]) {
        const failing = createTimelineMarkerTools({ timeline: { setMarker: async () => { throw Object.assign(new Error('x'), { status }); }, removeMarker: async () => { throw Object.assign(new Error('x'), { status }); } } });
        const out = createTimelineMarkerTools({ timeline: { setMarker: async () => { throw Object.assign(new Error('x'), { status }); }, removeMarker: async () => { throw Object.assign(new Error('x'), { status }); } } });
        assert.ok(failing.length === 2 && out.length === 2);
        await assert.rejects(() => out[0].run({ object_id: OBJECT_ID, marker_id: 'x', at_ms: 0, kind: 'chapter' }, { actor: OWNER }),
            (err) => err.status === expected && Boolean(err.mcpMessage));
    }
    const unavailable = createTimelineMarkerTools({ timeline: null });
    await assert.rejects(() => unavailable[0].run({ object_id: OBJECT_ID, marker_id: 'x', at_ms: 0, kind: 'chapter' }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Verified timeline data is unavailable');

    const app = express();
    app.use(express.json());
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token'
            ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] } : null,
        delegatedVerify: async (token) => token === 'read-token'
            ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: OWNER } }
            : token === 'write-token'
                ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'write', act: { sub: OWNER } } : null,
        origin: 'https://media.example', enabled: true, service: {
            list: async () => ({ broadcasts: [] }), get: async () => ({}), parts: async () => ({}), events: async () => ({}),
        }, extraTools: [setTool, removeTool],
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (token, tool, args) => fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }) }).then((r) => r.json());
    try {
        const listed = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }).then((r) => r.json());
        assert.ok(listed.result.tools.some((t) => t.name === 'media.timeline.marker.set'
            && t.annotations.readOnlyHint === false && t.annotations.destructiveHint === true));
        assert.ok(listed.result.tools.some((t) => t.name === 'media.timeline.marker.remove' && t.annotations.destructiveHint === true));

        const ownerSet = await call('owner-token', 'media.timeline.marker.set', { object_id: OBJECT_ID, marker_id: 'm1', at_ms: 500, kind: 'chapter' });
        assert.strictEqual(ownerSet.result.structuredContent.created, true);
        const writeRemove = await call('write-token', 'media.timeline.marker.remove', { object_id: OBJECT_ID, marker_id: 'm1' });
        assert.strictEqual(writeRemove.result.structuredContent.removed, true);

        const readDenied = await call('read-token', 'media.timeline.marker.set', { object_id: OBJECT_ID, marker_id: 'm2', at_ms: 500, kind: 'chapter' });
        assert.strictEqual(readDenied.error.code, -32003, 'a read-scoped delegated token cannot write markers');
        const invalidMcp = await call('owner-token', 'media.timeline.marker.set', { object_id: OBJECT_ID, marker_id: 'm2', at_ms: -1, kind: 'chapter' });
        assert.strictEqual(invalidMcp.result.isError, true);
    } finally { await new Promise((resolve) => server.close(resolve)); }

    const index = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
    assert.match(index, /createTimelineMarkerTools\(\{ timeline: timeline\.service \}\)/);
    console.log('broadcast timeline marker tools: owned marker set/remove, validation, write-scope delegation and MCP pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
