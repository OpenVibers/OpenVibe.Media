'use strict';

const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createTimelineSnapshotTool } = require('../server/broadcasts/timeline-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const snapshot = () => ({
    object_id: OBJECT_ID, started_at: '2026-12-18T07:39:00.000Z', revision: 7, snapshot_at: '2026-12-18T07:44:00.000Z',
    live_edge_ms: 240000, live_edge_at: '2026-12-18T07:43:00.000Z',
    ranges: [{ from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:43:00.000Z', from_ms: 120000, to_ms: 360000, sources: ['ram', 'disk'] }],
    gaps: [], markers: [{ id: 'restart_e1', at_ms: 190000, kind: 'restart' }, { id: 'later', at_ms: 330000, kind: 'chapter' }],
    hls: null, thumbnails: null,
});

(async () => {
    let owners = 0, snapshots = 0;
    const reads = { get: async (actor, id) => { assert.strictEqual(actor, OWNER); assert.strictEqual(id, OBJECT_ID); owners++; } };
    const tool = createTimelineSnapshotTool({
        reads,
        timeline: {
            snapshot: async () => { throw new Error('the write path must not be used'); },
            snapshotReadOnly: async (id, principal, options) => {
                snapshots++;
                assert.strictEqual(id, OBJECT_ID);
                assert.deepStrictEqual(principal, { type: 'user', subject: OWNER, key: OWNER, staff: false });
                assert.deepStrictEqual(options, { withPreview: true }, 'the snapshot tool asks for verified preview links');
                return { ...snapshot(), thumbnails: { vtt_url: `https://media.example/v1/timelines/${OBJECT_ID}/storyboard.vtt`, interval_seconds: 6 } };
            },
        },
    });
    const out = await tool.run({ object_id: OBJECT_ID }, { actor: OWNER });
    assert.deepStrictEqual({ ...out, thumbnails: undefined }, { ...snapshot(), thumbnails: undefined }, 'the verified snapshot is returned with its preview descriptor');
    assert.deepStrictEqual(out.thumbnails, { vtt_url: `https://media.example/v1/timelines/${OBJECT_ID}/storyboard.vtt`, interval_seconds: 6 }, 'verified previews are returned without writes');
    assert.strictEqual(owners, 2, 'ownership is checked before and after the final read');
    assert.strictEqual(snapshots, 1, 'the read-only snapshot path is used exactly once');
    assert.strictEqual(tool.annotations.readOnlyHint, true);

    await assert.rejects(() => tool.run({}, { actor: OWNER }), (err) => err.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, extra: 1 }, { actor: OWNER }), (err) => err.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(() => tool.run({ object_id: 'bad' }, { actor: OWNER }), (err) => err.mcpMessage === 'Invalid tool arguments');

    let called = false;
    const denied = createTimelineSnapshotTool({
        reads: { get: async () => { throw Object.assign(new Error('revoked or not owned'), { status: 404 }); } },
        timeline: { snapshotReadOnly: async () => { called = true; return snapshot(); } },
    });
    await assert.rejects(() => denied.run({ object_id: OBJECT_ID }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
    assert.strictEqual(called, false, 'a revoked broadcast is refused before the timeline read');

    let readsAfter = 0;
    const revoked = createTimelineSnapshotTool({
        reads: { get: async () => { if (++readsAfter === 2) throw Object.assign(new Error('revoked'), { status: 404 }); } },
        timeline: { snapshotReadOnly: async () => snapshot() },
    });
    await assert.rejects(() => revoked.run({ object_id: OBJECT_ID }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
    assert.strictEqual(readsAfter, 2, 'ownership is rechecked after the read');

    let readsAfterFail = 0;
    const failed = createTimelineSnapshotTool({
        reads: { get: async () => { if (++readsAfterFail === 2) throw Object.assign(new Error('revoked'), { status: 404 }); } },
        timeline: { snapshotReadOnly: async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); } },
    });
    await assert.rejects(() => failed.run({ object_id: OBJECT_ID }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Verified broadcast data is unavailable');
    assert.strictEqual(readsAfterFail, 1, 'a failed timeline read is reported without a second ownership pass');

    const app = express();
    app.use(express.json());
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token'
            ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] } : null,
        delegatedVerify: async (token) => token === 'delegated-token'
            ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: OWNER } } : null,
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
        assert.ok(listed.result.tools.some((t) => t.name === 'media.timeline.snapshot' && t.annotations.readOnlyHint === true));
        for (const token of ['owner-token', 'delegated-token']) {
            const calledMcp = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'media.timeline.snapshot',
                    arguments: { object_id: OBJECT_ID } } }) }).then((r) => r.json());
            assert.strictEqual(calledMcp.result.isError, undefined, token + ' can call the read-only snapshot tool');
            assert.strictEqual(calledMcp.result.structuredContent.revision, 7);
            assert.deepStrictEqual(calledMcp.result.structuredContent.markers.map((m) => m.id), ['restart_e1', 'later']);
        }
        const unauthorized = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'media.timeline.snapshot',
                arguments: { object_id: OBJECT_ID } } }) });
        assert.strictEqual(unauthorized.status, 401, 'anonymous calls require an owner token');
    } finally { await new Promise((r) => server.close(r)); }

    // server/index.js mounts the tool with the owner reads and the timeline service.
    const fs = require('node:fs');
    const path = require('node:path');
    const index = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
    assert.match(index, /createTimelineSnapshotTool\(\{\s*timeline: timeline\.service,\s*reads: broadcastService/);
    console.log('broadcast timeline snapshot tool: read-only snapshot, ownership before/after and MCP read delegation pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
