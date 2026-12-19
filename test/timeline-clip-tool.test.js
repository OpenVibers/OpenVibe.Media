'use strict';

const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { createTimelineClipTool } = require('../server/broadcasts/timeline-clip-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CLIP_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FBW';

(async () => {
    let calls = [];
    let ownerChecks = 0;
    let revoke = false;
    const accepted = { clip_object_id: CLIP_ID, status: 'queued', object_id: OBJECT_ID };
    const reads = { get: async (actor) => {
        ownerChecks++;
        if (revoke || actor !== OWNER) throw Object.assign(new Error('not owned'), { status: 404 });
    } };
    const clip = { create: async (request) => {
        calls.push(request);
        return accepted;
    } };
    const tool = createTimelineClipTool({ reads, clip });

    calls = []; ownerChecks = 0;
    const elapsed = await tool.run({ object_id: OBJECT_ID, from_ms: 1000, to_ms: 31000 }, { actor: OWNER });
    assert.deepEqual(elapsed, accepted);
    assert.equal(ownerChecks, 2, 'ownership is checked before and after the clip request');
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].body, { object_id: OBJECT_ID, from_ms: 1000, to_ms: 31000 });
    assert.ok(/^mcp-clip-[a-f0-9]{48}$/.test(calls[0].key));
    assert.deepStrictEqual(calls[0].principal, { type: 'user', authority: 'user', requiresBroadcast: true, subject: OWNER, key: OWNER, staff: false });
    const firstDefaultKey = calls[0].key;

    await tool.run({ object_id: OBJECT_ID, from_ms: 1000, to_ms: 31000 }, { actor: OWNER });
    assert.strictEqual(calls[1].key, firstDefaultKey, 'same owner and window reuse the default idempotency key');

    await tool.run({ object_id: OBJECT_ID, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:40:30Z',
        idempotency_key: 'agent-window-0001' }, { actor: OWNER });
    assert.deepStrictEqual(calls[2].body, { object_id: OBJECT_ID,
        from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:40:30Z' });
    assert.strictEqual(calls[2].key, 'agent-window-0001');

    const invalidArgs = [
        { object_id: OBJECT_ID },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, from: '2026-12-18T07:40:00Z', to: '2026-12-18T07:40:01Z' },
        { object_id: OBJECT_ID, from_ms: 1000, to_ms: 1000 },
        { object_id: OBJECT_ID, from: '2026-02-30T07:40:00Z', to: '2026-12-18T07:40:01Z' },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, idempotency_key: 'short' },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, owner_subject: OWNER },
        { object_id: 'bad', from_ms: 0, to_ms: 1000 },
    ];
    const beforeInvalid = calls.length;
    for (const bad of invalidArgs) {
        await assert.rejects(() => tool.run(bad, { actor: OWNER }),
            (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');
    }
    assert.strictEqual(calls.length, beforeInvalid, 'invalid arguments never request a clip');

    revoke = true;
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Broadcast not found');
    assert.strictEqual(calls.length, beforeInvalid, 'a revoked broadcast cannot request a clip');

    revoke = false;
    let revokeDuring = false;
    const racedTool = createTimelineClipTool({
        reads: { get: async () => { if (revokeDuring) throw Object.assign(new Error('revoked'), { status: 404 }); } },
        clip: { create: async () => { revokeDuring = true; return accepted; } },
    });
    await assert.rejects(() => racedTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Broadcast not found');

    const beforeDisabled = calls.length;
    const disabledTool = createTimelineClipTool({ reads, clip, publishReady: false });
    await assert.rejects(() => disabledTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Timeline clip is unavailable');
    assert.strictEqual(calls.length, beforeDisabled, 'a disabled publication never queues a clip');

    const failingTool = createTimelineClipTool({ reads, clip: {
        create: async () => { throw Object.assign(new Error('not covered'), { status: 422, code: 'timeline.window_unavailable' }); },
    } });
    await assert.rejects(() => failingTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 }, { actor: OWNER }),
        (err) => err.status === 422 && err.mcpMessage === 'The requested clip window is not available');

    calls = [];
    const app = express();
    app.use(express.json());
    const service = {
        list: async () => ({ broadcasts: [] }), get: async (actor, id) => {
            if (actor !== OWNER) throw Object.assign(new Error('not found'), { status: 404 });
            return { object_id: id };
        }, parts: async () => ({}), events: async () => ({}),
    };
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token'
            ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] }
            : token === 'other-token' ? { sub: OTHER, subject_id: OTHER, aud: ['openvibe.media'] } : null,
        delegatedVerify: async (token) => token === 'delegated-read'
            ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: 'svc:codes' } }
            : token === 'delegated-write'
                ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'write', act: { sub: 'svc:codes' } } : null,
        origin: 'https://media.example', enabled: true, service, extraTools: [tool],
    }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        const listed = await fetch(base + '/mcp/broadcasts', { method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }).then((r) => r.json());
        const clipTool = listed.result.tools.find((t) => t.name === 'media.timeline.clip');
        assert.ok(clipTool);
        assert.strictEqual(clipTool.annotations.readOnlyHint, false);
        assert.ok(listed.result.tools.some((t) => t.name === 'media.broadcast.list' && t.annotations.readOnlyHint === true));
        const call = (token, args) => fetch(base + '/mcp/broadcasts', { method: 'POST',
            headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
                params: { name: 'media.timeline.clip', arguments: args } }) });
        const ok = await (await call('owner-token', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 })).json();
        assert.strictEqual(ok.result.isError, undefined);
        assert.deepStrictEqual(ok.result.structuredContent, accepted);
        assert.strictEqual(calls.length, 1);
        const beforeRead = calls.length;
        const readDenied = await call('delegated-read', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 });
        assert.strictEqual(readDenied.status, 403);
        assert.strictEqual(calls.length, beforeRead, 'a read-scoped delegated token cannot create a clip');
        const writeOk = await (await call('delegated-write', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 })).json();
        assert.strictEqual(writeOk.result.isError, undefined);
        assert.strictEqual(calls.length, beforeRead + 1, 'write-scoped delegated token reaches the clip tool');
        const other = await (await call('other-token', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 })).json();
        assert.strictEqual(other.result.isError, true);
        const invalid = await (await call('owner-token', { object_id: OBJECT_ID, from_ms: 0 })).json();
        assert.strictEqual(invalid.result.isError, true);
    } finally { await new Promise((r) => server.close(r)); }
    console.log('timeline clip tool: owner/write scope, windows, idempotency, revocation and MCP surface pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
