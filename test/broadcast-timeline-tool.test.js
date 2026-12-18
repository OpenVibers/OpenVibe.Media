'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { createTimelineAtTool } = require('../server/broadcasts/timeline-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');
const auth = require('../server/auth');
const { createAccessRoutes } = require('../server/transcripts/routes');
const { network } = require('../server/config');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const snapshot = () => ({
    object_id: OBJECT_ID, revision: 7, snapshot_at: '2026-12-18T07:44:00.000Z',
    ranges: [{ from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:43:00.000Z', from_ms: 120000, to_ms: 360000, sources: ['720p'] }],
    gaps: [], markers: [{ id: 'restart_e1', at_ms: 190000, kind: 'restart' }, { id: 'later', at_ms: 330000, kind: 'chapter' }],
});
let calls = [];
let ownershipCalls = [];
const allowReads = { get: async (actor, id) => { ownershipCalls.push({ actor, id }); } };
const tool = createTimelineAtTool({
    reads: allowReads,
    timeline: {
        snapshot: async () => { throw new Error('the write path must not be used'); },
        snapshotReadOnly: async (id, principal) => { calls.push({ kind: 'snapshotReadOnly', id, principal }); return snapshot(); },
    },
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
    ownershipCalls = [];
    const out = await tool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER, authorization: 'Bearer owner-token' });
    assert.strictEqual(out.object_id, OBJECT_ID);
    assert.strictEqual(out.revision, 7);
    assert.strictEqual(out.elapsed_ms, 190000, '07:40:10 is 70 s after the range anchor at 07:39:00');
    assert.strictEqual(out.in_gap, false);
    assert.deepStrictEqual(out.minute.from_ms, 180000);
    assert.deepStrictEqual(out.minute.to_ms, 240000);
    assert.strictEqual(out.minute.overlaps.length, 1);
    assert.deepStrictEqual(out.markers.map((m) => m.id), ['restart_e1']);
    assert.strictEqual(out.markers[0].at, '2026-12-18T07:40:10.000Z');
    assert.deepStrictEqual(out.transcript.segments.map((s) => s.text), ['before the minute', 'robot rolls in']);
    assert.deepStrictEqual(ownershipCalls[0], { actor: OWNER, id: OBJECT_ID });
    assert.strictEqual(ownershipCalls.length, 2, 'ownership is rechecked after the final read');
    assert.deepStrictEqual(calls[0], { kind: 'snapshotReadOnly', id: OBJECT_ID, principal: { type: 'user', subject: OWNER, key: OWNER, staff: false } });
    assert.strictEqual(calls[1].options.authorization, 'Bearer owner-token');

    const epoch = await tool.run({ object_id: OBJECT_ID, at: Date.parse('2026-12-18T07:40:10Z') }, { actor: OWNER });
    assert.strictEqual(epoch.elapsed_ms, 190000);

    const gapSnapshot = { ...snapshot(), ranges: [{ ...snapshot().ranges[0], from: '2026-12-18T07:41:00.000Z', to: '2026-12-18T07:43:00.000Z' }] };
    const gapTool = createTimelineAtTool({ reads: allowReads, timeline: { snapshotReadOnly: async () => gapSnapshot },
        transcript: { get: async () => { throw Error('must not be called'); } } });
    const gap = await gapTool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER });
    assert.strictEqual(gap.in_gap, true);
    assert.strictEqual(gap.range, null);
    assert.deepStrictEqual(gap.markers, []);
    assert.strictEqual(gap.transcript, null);

    const noTranscript = createTimelineAtTool({ reads: allowReads, timeline: { snapshotReadOnly: async () => snapshot() },
        transcript: { get: async () => { throw Object.assign(Error('gone'), { status: 404 }); } } });
    const soft = await noTranscript.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER });
    assert.strictEqual(soft.transcript, null);
    assert.strictEqual(soft.transcript_unavailable, true);
    assert.deepStrictEqual(soft.markers.map((m) => m.id), ['restart_e1']);

    // Two verified ranges meet the same wall-clock minute across a real gap: keep both overlaps, never bridge the gap.
    const splitSnapshot = {
        object_id: OBJECT_ID, revision: 8, snapshot_at: '2026-12-18T07:44:00.000Z',
        ranges: [
            { from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:40:20.000Z', from_ms: 120000, to_ms: 200000, sources: ['720p'] },
            { from: '2026-12-18T07:40:50.000Z', to: '2026-12-18T07:41:20.000Z', from_ms: 230000, to_ms: 260000, sources: ['480p'] },
        ],
        gaps: [{ from_ms: 200000, to_ms: 230000, reason: 'unavailable' }],
        markers: [
            { id: 'first', at_ms: 190000, kind: 'chapter' },
            { id: 'gap', at_ms: 215000, kind: 'chapter' },
            { id: 'second', at_ms: 235000, kind: 'chapter' },
        ],
    };
    const splitTranscript = { language: 'en', segments: [
        { start_ms: 182000, end_ms: 195000, text: 'first range' },
        { start_ms: 205000, end_ms: 215000, text: 'gap only' },
        { start_ms: 232000, end_ms: 238000, text: 'second range' },
    ] };
    const splitTool = createTimelineAtTool({ reads: allowReads, timeline: { snapshotReadOnly: async () => splitSnapshot },
        transcript: { get: async () => splitTranscript } });
    const split = await splitTool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER });
    assert.strictEqual(split.elapsed_ms, 190000);
    assert.deepStrictEqual(split.minute.overlaps.map((o) => [o.from_ms, o.to_ms]), [[180000, 200000], [230000, 240000]]);
    assert.strictEqual(split.minute.from_ms, 180000);
    assert.strictEqual(split.minute.to_ms, 200000);
    assert.deepStrictEqual(split.markers.map((m) => [m.id, m.at]), [
        ['first', '2026-12-18T07:40:10.000Z'], ['second', '2026-12-18T07:40:55.000Z'],
    ]);
    assert.deepStrictEqual(split.transcript.segments.map((s) => s.text), ['first range', 'second range']);
    const inSplitGap = await splitTool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:30Z' }, { actor: OWNER });
    assert.strictEqual(inSplitGap.in_gap, true);
    assert.strictEqual(inSplitGap.range, null);
    assert.strictEqual(inSplitGap.elapsed_ms, null);
    assert.deepStrictEqual(inSplitGap.minute.overlaps.map((o) => [o.from_ms, o.to_ms]), [[180000, 200000], [230000, 240000]]);
    assert.deepStrictEqual(inSplitGap.markers.map((m) => m.id), ['first', 'second']);
    assert.deepStrictEqual(inSplitGap.transcript.segments.map((s) => s.text), ['first range', 'second range']);

    // A 1 ms difference between rounded wall-clock and elapsed bounds clamps to the verified elapsed range instead
    // of dropping the whole overlap (and its markers and transcript).
    const roundedTool = createTimelineAtTool({ reads: allowReads, timeline: { snapshotReadOnly: async () => ({
        ...snapshot(), ranges: [{ from: '2026-12-18T07:39:00.000Z', to: '2026-12-18T07:40:30.001Z',
            from_ms: 120000, to_ms: 210000, sources: ['720p'] }],
    }) }, transcript: { get: async () => ({ language: 'en', segments: [
        { start_ms: 190000, end_ms: 200000, text: 'rounded frame' },
    ] }) } });
    const rounded = await roundedTool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER });
    assert.strictEqual(rounded.elapsed_ms, 190000);
    assert.strictEqual(rounded.minute.overlaps.length, 1);
    assert.deepStrictEqual([rounded.minute.from_ms, rounded.minute.to_ms], [180000, 210000]);
    assert.deepStrictEqual(rounded.minute.overlaps.map((o) => [o.from_ms, o.to_ms]), [[180000, 210000]]);
    assert.deepStrictEqual(rounded.markers.map((m) => m.id), ['restart_e1']);
    assert.deepStrictEqual(rounded.transcript.segments.map((s) => s.text), ['rounded frame']);

    // A dedicated broadcast revocation during the transcript read is caught by the post-read owner recheck.
    let revokedDuringTranscript = false;
    let raceOwnerChecks = 0;
    const raceTool = createTimelineAtTool({
        reads: { get: async () => {
            raceOwnerChecks++;
            if (revokedDuringTranscript) throw Object.assign(new Error('revoked'), { status: 404 });
        } },
        timeline: { snapshotReadOnly: async () => snapshot() },
        transcript: { get: async () => { revokedDuringTranscript = true; return { language: 'en', segments: [] }; } },
    });
    await assert.rejects(() => raceTool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
    assert.strictEqual(raceOwnerChecks, 2);

    // Malformed range dates and out-of-range instants are rejected or skipped, never thrown as RangeErrors.
    const badRangeTool = createTimelineAtTool({ reads: allowReads, timeline: { snapshotReadOnly: async () => ({
        ...snapshot(), ranges: [
            { from: 'not-a-date', to: '2026-12-18T07:43:00.000Z', from_ms: 0, to_ms: 1 },
            { from: '2026-02-30T07:39:00.000Z', to: '2026-12-18T07:43:00.000Z', from_ms: 0, to_ms: 1 },
            snapshot().ranges[0],
        ] }) }, transcript: { get: async () => ({ language: 'en', segments: [] }) } });
    const badRange = await badRangeTool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER });
    assert.strictEqual(badRange.elapsed_ms, 190000);
    assert.strictEqual(badRange.minute.overlaps.length, 1);
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, at: Number.MAX_SAFE_INTEGER }, { actor: OWNER }),
        (err) => err.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, at: '2026-02-30T07:40:10Z' }, { actor: OWNER }),
        (err) => err.mcpMessage === 'Invalid tool arguments');

    // Ownership / non-revocation is required before any timeline read.
    let snapshotCalled = false;
    const deniedTool = createTimelineAtTool({
        reads: { get: async () => { throw Object.assign(new Error('revoked or not owned'), { status: 404 }); } },
        timeline: { snapshotReadOnly: async () => { snapshotCalled = true; return snapshot(); } },
        transcript: { get: async () => { throw Error('must not be called'); } },
    });
    await assert.rejects(() => deniedTool.run({ object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
    assert.strictEqual(snapshotCalled, false);

    await assert.rejects(() => tool.run({ object_id: 'bad', at: 0 }, { actor: OWNER }), (err) => err.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(() => tool.run({ object_id: OBJECT_ID, at: '07:40' }, { actor: OWNER }), (err) => err.mcpMessage === 'Invalid tool arguments');

    // The MCP surface advertises and calls the extra tool with both owner and delegated owner tokens.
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
        assert.ok(listed.result.tools.some((t) => t.name === 'media.timeline.at'));
        const called = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'media.timeline.at',
                arguments: { object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' } } }) }).then((r) => r.json());
        assert.strictEqual(called.result.isError, undefined);
        assert.strictEqual(called.result.structuredContent.elapsed_ms, 190000);
        assert.deepStrictEqual(called.result.structuredContent.markers.map((m) => m.id), ['restart_e1']);
        const delegated = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer delegated-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'media.timeline.at',
                arguments: { object_id: OBJECT_ID, at: '2026-12-18T07:40:10Z' } } }) }).then((r) => r.json());
        assert.strictEqual(delegated.result.isError, undefined);
        assert.strictEqual(delegated.result.structuredContent.elapsed_ms, 190000);
        assert.ok(calls.some((c) => c.kind === 'transcript' && c.options.authorization === 'Bearer delegated-token'));
        const unauthorized = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'media.timeline.at',
                arguments: { object_id: OBJECT_ID, at: 0 } } }) });
        assert.strictEqual(unauthorized.status, 401);
        const invalid = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'media.timeline.at',
                arguments: { object_id: OBJECT_ID, at: 'not a time' } } }) }).then((r) => r.json());
        assert.strictEqual(invalid.result.isError, true);
    } finally { await new Promise((r) => server.close(r)); }

    // The transcript source's object-access check accepts a verified, scoped Media delegated token as its person.
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    auth._setNetworkPublicKeyForTests(publicKey.export({ type: 'spki', format: 'pem' }));
    const sign = (claims) => {
        const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
        const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
        const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
        return `${head}.${body}.${sig}`;
    };
    const now = Math.floor(Date.now() / 1000);
    const delegatedClaims = (overrides = {}) => ({
        typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'read',
        act: { sub: 'svc:codes' }, iss: network.url, iat: now, exp: now + 600, ...overrides,
    });
    let seenPrincipal = null;
    const accessApp = express();
    accessApp.use(express.json());
    accessApp.use(createAccessRoutes({ service: {
        checkObjectAccess: async (query, principal) => {
            seenPrincipal = principal;
            return principal.type === 'user' && principal.subject === OWNER
                ? { app_id: 'live', kind: 'vod', legacy_ref: query.legacy_ref || null, object_id: OBJECT_ID } : null;
        },
    } }));
    const accessServer = http.createServer(accessApp);
    await new Promise((r) => accessServer.listen(0, '127.0.0.1', r));
    const accessBase = 'http://127.0.0.1:' + accessServer.address().port;
    try {
        const postAccess = async (token) => fetch(`${accessBase}/api/v1/objects/access`, { method: 'POST',
            headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ objects: [{ object_id: OBJECT_ID }] }) });
        const accepted = await postAccess(sign(delegatedClaims()));
        assert.strictEqual(accepted.status, 200);
        const body = await accepted.json();
        assert.strictEqual(body.results[0].allowed, true);
        assert.deepStrictEqual(seenPrincipal, { type: 'user', subject: OWNER, key: OWNER, staff: false });
        const refused = await postAccess(sign(delegatedClaims({ svc: ['other'] })));
        assert.strictEqual(refused.status, 401);
    } finally { await new Promise((r) => accessServer.close(r)); }

    console.log('broadcast timeline tool: owner check, read-only snapshot, overlaps, dates, transcript delegation and MCP auth pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
