'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { createTimelineClipStatusTool } = require('../server/broadcasts/timeline-clip-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CLIP_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FBW';
const RESULT = {
    object_id: OBJECT_ID, clip_object_id: CLIP_ID, from_ms: 1000, to_ms: 31000,
    actual: { from_ms: 1000, to_ms: 31000 },
    clip: { id: 9, app_id: 'live', visibility: 'private', status: 'ready', is_public: false },
};

(async () => {
    // The tool reads the timeline clip service as the verified owner principal, keeping original-principal rules.
    const calls = [];
    let ownerChecks = 0;
    let revoke = false;
    const reads = {
        get: async (actor, objectId) => {
            ownerChecks++;
            if (revoke || actor !== OWNER || objectId !== OBJECT_ID) throw Object.assign(new Error('not owned'), { status: 404 });
        },
    };
    const clip = {
        read: async ({ clipObjectId, principal }) => {
            calls.push({ clipObjectId, principal });
            if (principal.key !== OWNER) throw Object.assign(new Error('Clip not found'), { status: 404 });
            return RESULT;
        },
    };
    const tool = createTimelineClipStatusTool({ reads, clip });
    assert.strictEqual(tool.name, 'media.timeline.clip.status');
    assert.strictEqual(tool.annotations.readOnlyHint, true);
    assert.strictEqual(tool.annotations.destructiveHint, false);
    assert.deepStrictEqual(tool.inputSchema.required, ['clip_object_id']);
    assert.strictEqual(tool.inputSchema.additionalProperties, false);

    assert.deepStrictEqual(await tool.run({ clip_object_id: CLIP_ID }, { actor: OWNER }), RESULT);
    assert.deepStrictEqual(calls[0], { clipObjectId: CLIP_ID, principal: {
        type: 'user', authority: 'user', requiresBroadcast: true, subject: OWNER, key: OWNER, staff: false,
    } });
    assert.strictEqual(ownerChecks, 1, 'current owner-broadcast access is checked before returning the receipt');
    await assert.rejects(() => tool.run({ clip_object_id: CLIP_ID }, { actor: OTHER }),
        (err) => err.status === 404 && err.mcpMessage === 'Clip not found');
    for (const bad of [null, [], {}, { clip_object_id: 'bad' }, { clip_object_id: CLIP_ID, owner: OWNER }, { clip_object_id: 3222 },
        { clip_object_id: new String(CLIP_ID) }, { clip_object_id: { toString: () => CLIP_ID } }]) {
        await assert.rejects(() => tool.run(bad, { actor: OWNER }),
            (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');
    }
    assert.strictEqual(calls.length, 2, 'invalid arguments never read a clip');
    assert.strictEqual(ownerChecks, 1, 'non-string clip IDs are refused before any lookup');

    revoke = true;
    await assert.rejects(() => tool.run({ clip_object_id: CLIP_ID }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Clip not found');
    assert.strictEqual(calls.length, 3, 'a revoked broadcast cannot return the stored receipt');
    assert.strictEqual(ownerChecks, 2, 'the current broadcast ownership check runs after the clip read');
    revoke = false;

    const disabled = createTimelineClipStatusTool({ reads, clip: null });
    await assert.rejects(() => disabled.run({ clip_object_id: CLIP_ID }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Timeline clip is unavailable');
    const unavailable = createTimelineClipStatusTool({ reads, clip: {
        read: async () => { throw Object.assign(new Error('store down'), { status: 503 }); },
    } });
    await assert.rejects(() => unavailable.run({ clip_object_id: CLIP_ID }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Timeline clip is unavailable', 'internal failure detail is not exposed');
    const unauth = createTimelineClipStatusTool({ reads, clip: {
        read: async () => { throw Object.assign(new Error('owner required'), { status: 401 }); },
    } });
    await assert.rejects(() => unauth.run({ clip_object_id: CLIP_ID }, { actor: OWNER }),
        (err) => err.status === 401 && err.mcpMessage === 'A verified owner token is required');
    const missingReads = createTimelineClipStatusTool({ clip });
    await assert.rejects(() => missingReads.run({ clip_object_id: CLIP_ID }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Timeline clip is unavailable', 'without the current authority check no receipt is returned');

    // MCP surface: listed read-only, owner/read-scoped delegated callers can read, other principals get not-found.
    const app = express();
    app.use(express.json());
    const service = {
        list: async () => ({ broadcasts: [] }),
        get: async (actor) => {
            ownerChecks++;
            if (revoke || actor !== OWNER) throw Object.assign(new Error('not found'), { status: 404 });
            return { object_id: OBJECT_ID };
        },
        parts: async () => ({}), events: async () => ({}),
    };
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token'
            ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] }
            : token === 'other-token' ? { sub: OTHER, subject_id: OTHER, aud: ['openvibe.media'] } : null,
        delegatedVerify: async (token) => token === 'delegated-read'
            ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: 'svc:codes' } }
            : token === 'delegated-other'
                ? { typ: 'delegated', sub: OTHER, subject_id: OTHER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: 'svc:codes' } } : null,
        origin: 'https://media.example', enabled: true, service, extraTools: [tool],
    }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const rpc = (token, method, params) => fetch(base + '/mcp/broadcasts', { method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    try {
        const tools = await rpc(null, 'tools/list', {});
        const statusTool = tools.body.result.tools.find((t) => t.name === 'media.timeline.clip.status');
        assert.ok(statusTool, 'the status tool is listed');
        assert.strictEqual(statusTool.annotations.readOnlyHint, true);
        const call = (token, args) => rpc(token, 'tools/call', { name: 'media.timeline.clip.status', arguments: args });
        const ok = await call('owner-token', { clip_object_id: CLIP_ID });
        assert.strictEqual(ok.body.result.isError, undefined);
        assert.deepStrictEqual(ok.body.result.structuredContent, RESULT);
        const delegated = await call('delegated-read', { clip_object_id: CLIP_ID });
        assert.strictEqual(delegated.body.result.isError, undefined, 'a read-scoped delegated token can read the clip status');
        const other = await call('other-token', { clip_object_id: CLIP_ID });
        assert.strictEqual(other.body.result.isError, true);
        const otherDelegated = await call('delegated-other', { clip_object_id: CLIP_ID });
        assert.strictEqual(otherDelegated.body.result.isError, true);
        revoke = true;
        const revoked = await call('owner-token', { clip_object_id: CLIP_ID });
        assert.strictEqual(revoked.body.result.isError, true, 'a revoked broadcast cannot return the clip receipt');
        revoke = false;
        const invalid = await call('owner-token', { clip_object_id: 'bad' });
        assert.strictEqual(invalid.body.result.isError, true);
        const anon = await call(null, { clip_object_id: CLIP_ID });
        assert.strictEqual(anon.status, 401, 'tools/call needs a verified owner token');
    } finally { await new Promise((r) => server.close(r)); }

    // The server wires the read tool alongside the clip request tool only when timeline clips are enabled.
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(/createTimelineClipStatusTool\(\{ reads: broadcastService, clip: timeline\.clip \}\)/.test(index), 'index mounts the status tool with the clip service and current owner reads');
    assert.ok(/if \(config\.hls\.enabled && timeline\.clip\) \{[\s\S]*?createTimelineClipStatusTool/.test(index), 'the status tool is gated with clip publication');
    console.log('timeline clip status tool: owner/read scope, original-principal reads, validation and MCP surface pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
