'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createFrameTools } = require('../server/broadcasts/frame-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OWNER = 'usr_01J0000000000000000000000A';
const OBJECT_ID = 'med_01J0000000000000000000000A';

(async () => {
    const atCalls = [];
    const searchCalls = [];
    let released = 0;
    let searchReleased = 0;
    let resolveSlow = null;
    let searchOwnerChecks = 0, searchRevoked = false;
    const frames = {
        frameAt: async (...args) => {
            atCalls.push(args);
            return { object_id: OBJECT_ID, at_ms: args[1], frame: { url: `/v1/frames/${OBJECT_ID}/assets/f1-2.webp`, width: 640, height: 360, mime: 'image/webp' } };
        },
        frameStrip: async (...args) => {
            atCalls.push(args);
            const out = { object_id: OBJECT_ID, from_ms: args[1], to_ms: args[2], frames: { status: 'ready', max_distance_ms: 5000, sheets: [], recent: [], frame_url_template: `/v1/frames/${OBJECT_ID}/image?at_ms={at_ms}` } };
            Object.defineProperty(out, 'release', { value: () => { released++; }, enumerable: false });
            if (args[2] === 9) return new Promise((resolve) => { resolveSlow = () => resolve(out); });
            return out;
        },
        frameSearch: async (...args) => {
            searchCalls.push(args);
            const out = { object_id: OBJECT_ID, from_ms: args[1].from_ms, to_ms: args[1].to_ms, index_model: 'timeline-markers@1', index_revision: 'tl_1', coverage: 'partial', matches: [], next_cursor: args[1].cursor ? null : 'fs2.1.1.0123456789abcdef' };
            Object.defineProperty(out, 'release', { value: () => { searchReleased++; }, enumerable: false });
            return out;
        },
    };
    const reads = { get: async () => ({ lifecycle: { state: 'ended' } }) };
    const [atTool, stripTool, searchTool] = createFrameTools({ frames, reads });
    assert.equal(atTool.name, 'media.frame.at');
    assert.equal(stripTool.name, 'media.frame.strip');
    assert.equal(searchTool.name, 'media.frame.search');
    assert.equal(atTool.annotations.readOnlyHint, true);
    assert.equal(stripTool.annotations.readOnlyHint, true);
    assert.equal(searchTool.annotations.readOnlyHint, true);

    const at = await atTool.run({ object_id: OBJECT_ID, at_ms: 1234 }, { actor: OWNER });
    assert.equal(at.at_ms, 1234);
    assert.equal(atCalls[0][0], OBJECT_ID);
    assert.equal(atCalls[0][1], 1234);
    assert.deepStrictEqual(atCalls[0][2], { type: 'user', subject: OWNER, key: OWNER, staff: false });
    assert.deepStrictEqual(atCalls[0][3], { format: 'webp' });
    await atTool.run({ object_id: OBJECT_ID, at_ms: 1234, format: 'jpeg' }, { actor: OWNER });
    assert.deepStrictEqual(atCalls[1][3], { format: 'jpeg' });

    await assert.rejects(() => atTool.run({ object_id: 'bad', at_ms: 0 }, { actor: OWNER }), (e) => e.status === 400 && e.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(() => atTool.run({ object_id: OBJECT_ID, at_ms: -1 }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => atTool.run({ object_id: OBJECT_ID, at_ms: 1.5 }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => atTool.run({ object_id: OBJECT_ID, at_ms: 1, format: 'bmp' }, { actor: OWNER }), (e) => e.status === 400);

    const allowReads = { get: async () => ({ lifecycle: { state: 'ended' } }) };
    const activeAt = createFrameTools({ frames: { frameAt: async () => ({ active: true }) }, reads: allowReads })[0];
    await assert.rejects(() => activeAt.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: OWNER }), (e) => e.status === 503 && /Active recordings/.test(e.mcpMessage));
    for (const [status, expected] of [[403, 404], [404, 404], [410, 410], [429, 429], [503, 503], [400, 400]]) {
        const errorTool = createFrameTools({ frames: { frameAt: async () => { throw Object.assign(new Error('x'), { status }); } }, reads: allowReads })[0];
        await assert.rejects(() => errorTool.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: OWNER }), (e) => e.status === expected && Boolean(e.mcpMessage));
    }

    const strip = await stripTool.run({ object_id: OBJECT_ID, from_ms: 1000, to_ms: 9000 }, { actor: OWNER });
    assert.equal(strip.frames.status, 'ready');
    assert.equal(released, 0, 'strip pins stay held until the response completes');
    assert.equal(typeof strip.release, 'function');
    assert.equal(Object.keys(strip).includes('release'), false);
    strip.release();
    assert.equal(released, 1);
    assert.equal(atCalls[2][4].limit, 30);
    await stripTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 12000, limit: 3 }, { actor: OWNER });
    assert.equal(atCalls[3][4].limit, 3);
    await assert.rejects(() => stripTool.run({ object_id: OBJECT_ID, from_ms: 10, to_ms: 10 }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => stripTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 4 * 3600 * 1000 + 1 }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => stripTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, limit: 61 }, { actor: OWNER }), (e) => e.status === 400);
    const activeStrip = createFrameTools({ frames: { frameStrip: async () => ({ active: true }) }, reads: allowReads })[1];
    await assert.rejects(() => activeStrip.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 }, { actor: OWNER }), (e) => e.status === 503 && /Active recordings/.test(e.mcpMessage));

    await assert.rejects(() => atTool.run({ object_id: 123, at_ms: 0 }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => atTool.run({ object_id: null, at_ms: 0 }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => atTool.run({ object_id: OBJECT_ID, at_ms: 0, format: null }, { actor: OWNER }), (e) => e.status === 400);
    await assert.rejects(() => stripTool.run({ object_id: 123, from_ms: 0, to_ms: 1 }, { actor: OWNER }), (e) => e.status === 400);

    let liveFrameCalls = 0;
    const liveTool = createFrameTools({ frames: { frameAt: async () => { liveFrameCalls++; return {}; } },
        reads: { get: async () => ({ lifecycle: { state: 'interrupted' } }) } })[0];
    await assert.rejects(() => liveTool.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: OWNER }),
        (e) => e.status === 503 && e.mcpMessage === 'Broadcast has not ended yet');
    assert.equal(liveFrameCalls, 0);

    let denied = 0;
    const deniedTool = createFrameTools({ frames: { frameAt: async () => { throw new Error('must not read'); } },
        reads: { get: async () => { denied++; throw Object.assign(new Error('gone'), { status: 404 }); } } })[0];
    await assert.rejects(() => deniedTool.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: 'usr_other' }), (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
    assert.equal(denied, 1);

    // media.frame.search: contract validation, owner checks before/after, active recordings and pin release.
    const search = await searchTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 9000, query: 'robot' }, { actor: OWNER });
    assert.equal(search.index_model, 'timeline-markers@1');
    assert.deepStrictEqual(searchCalls[0][1], { from_ms: 0, to_ms: 9000, query: 'robot', limit: 10 });
    assert.deepStrictEqual(searchCalls[0][2], { type: 'user', subject: OWNER, key: OWNER, staff: false });
    await searchTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 9000, query: '\u{1F916}'.repeat(10), limit: 3, cursor: 'fs2.1.1.0123456789abcdef' }, { actor: OWNER });
    assert.deepStrictEqual(searchCalls[1][1], { from_ms: 0, to_ms: 9000, query: '\u{1F916}'.repeat(10), limit: 3, cursor: 'fs2.1.1.0123456789abcdef' });
    for (const bad of [
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 0, query: 'robot' },
        { object_id: OBJECT_ID, from_ms: -1, to_ms: 10, query: 'robot' },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 24 * 3600 * 1000 + 1, query: 'robot' },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 10, query: '' },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 10, query: 'x'.repeat(401) },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 10, query: 42 },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 10, query: 'robot', limit: 0 },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 10, query: 'robot', limit: 31 },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 10, query: 'robot', limit: 1.5 },
        { object_id: OBJECT_ID, from_ms: 0, to_ms: 10, query: 'robot', cursor: 'short' },
        { object_id: 'bad', from_ms: 0, to_ms: 10, query: 'robot' },
    ]) await assert.rejects(() => searchTool.run(bad, { actor: OWNER }), (e) => e.status === 400 && e.mcpMessage === 'Invalid tool arguments');
    const activeSearch = createFrameTools({ frames: { frameSearch: async () => ({ active: true }) }, reads: allowReads })[2];
    await assert.rejects(() => activeSearch.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, query: 'robot' }, { actor: OWNER }), (e) => e.status === 503 && /Active recordings/.test(e.mcpMessage));
    const revokedSearch = createFrameTools({
        reads: { get: async () => { searchOwnerChecks++; if (searchRevoked) throw Object.assign(new Error('revoked'), { status: 404 }); return { lifecycle: { state: 'ended' } }; } },
        frames: { frameSearch: async () => { searchRevoked = true; const out = { object_id: OBJECT_ID, matches: [] }; Object.defineProperty(out, 'release', { value: () => { searchReleased++; }, enumerable: false }); return out; } },
    })[2];
    await assert.rejects(() => revokedSearch.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1, query: 'robot' }, { actor: OWNER }), (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
    assert.equal(searchOwnerChecks, 2);
    assert.equal(searchReleased, 1, 'a search whose post-read owner recheck fails releases its picture pins');

    for (const message of ['cursor is stale; start the search again after the marker index changed',
        'The marker window has too many markers to search; narrow from_ms/to_ms']) {
        const status = /cursor is stale/.test(message) ? 400 : 503;
        const guidanceTool = createFrameTools({ frames: { frameSearch: async () => { throw Object.assign(new Error(message), { status }); } }, reads: allowReads })[2];
        await assert.rejects(() => guidanceTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, query: 'robot' }, { actor: OWNER }),
            (e) => e.status === status && e.mcpMessage === message);
    }

    let ownerChecks = 0, revoked = false, revokedReleased = 0;
    const revokedTool = createFrameTools({
        reads: { get: async () => { ownerChecks++; if (revoked) throw Object.assign(new Error('revoked'), { status: 404 }); return { lifecycle: { state: 'ended' } }; } },
        frames: { frameStrip: async () => {
            revoked = true;
            const out = { object_id: OBJECT_ID, from_ms: 0, to_ms: 1, frames: { status: 'ready' } };
            Object.defineProperty(out, 'release', { value: () => { revokedReleased++; }, enumerable: false });
            return out;
        } },
    })[1];
    await assert.rejects(() => revokedTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1 }, { actor: OWNER }),
        (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
    assert.equal(ownerChecks, 2);
    assert.equal(revokedReleased, 1);

    // Owned upload/VOD/clip objects without a broadcast row are accepted through the canonical object owner check.
    let objectChecks = 0;
    const objects = { getObject: async (id) => {
        objectChecks++;
        assert.equal(id, OBJECT_ID);
        return { id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready', kind: 'vod', mime_type: 'video/mp4' };
    } };
    const uploadTools = createFrameTools({
        frames: { frameAt: async (...args) => { atCalls.push(args); return { object_id: OBJECT_ID, at_ms: args[1], frame: { url: `/v1/frames/${OBJECT_ID}/assets/f1-2.webp` } }; } },
        reads: { get: async () => { objectChecks++; throw Object.assign(new Error('not a broadcast'), { status: 404 }); }, isBroadcast: async () => false },
        objects,
    });
    const uploadAt = await uploadTools[0].run({ object_id: OBJECT_ID, at_ms: 55 }, { actor: OWNER });
    assert.equal(uploadAt.at_ms, 55, 'owned upload frame succeeds without a broadcast row');
    assert.equal(objectChecks, 4, 'broadcast lookup and owner object checks run before and after the frame read');
    const otherObject = createFrameTools({
        frames: { frameAt: async () => { throw new Error('must not read'); } },
        reads: { get: async () => { throw Object.assign(new Error('not a broadcast'), { status: 404 }); }, isBroadcast: async () => false },
        objects: { getObject: async () => ({ id: OBJECT_ID, owner_subject: 'usr_someone_else', lifecycle_status: 'ready' }) },
    })[0];
    await assert.rejects(() => otherObject.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: OWNER }),
        (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
    const unreadyObject = createFrameTools({
        frames: { frameAt: async () => { throw new Error('must not read'); } },
        reads: { get: async () => { throw Object.assign(new Error('not a broadcast'), { status: 404 }); }, isBroadcast: async () => false },
        objects: { getObject: async () => ({ id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'uploading' }) },
    })[0];
    await assert.rejects(() => unreadyObject.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: OWNER }),
        (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
    let uploadRevoked = false;
    const uploadRevokedTool = createFrameTools({
        frames: { frameStrip: async () => {
            uploadRevoked = true;
            const out = { object_id: OBJECT_ID, from_ms: 0, to_ms: 1, frames: { status: 'ready' } };
            Object.defineProperty(out, 'release', { value: () => { revokedReleased++; }, enumerable: false });
            return out;
        } },
        reads: { get: async () => { throw Object.assign(new Error('not a broadcast'), { status: 404 }); }, isBroadcast: async () => false },
        objects: { getObject: async () => {
            if (uploadRevoked) return { id: OBJECT_ID, owner_subject: 'usr_someone_else', lifecycle_status: 'ready' };
            return { id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready' };
        } },
    })[1];
    const releasedBefore = revokedReleased;
    await assert.rejects(() => uploadRevokedTool.run({ object_id: OBJECT_ID, from_ms: 0, to_ms: 1 }, { actor: OWNER }),
        (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
    assert.equal(revokedReleased, releasedBefore + 1, 'a revoked owned upload strip releases its picture pins');

    // A broadcast object whose verified read returns 404 (revoked / not owned) is never accepted by the generic owner fallback.
    let fallbackReads = 0;
    const revokedBroadcast = createFrameTools({
        frames: { frameAt: async () => { fallbackReads++; throw new Error('must not read'); } },
        reads: {
            get: async () => { throw Object.assign(new Error('revoked broadcast'), { status: 404 }); },
            isBroadcast: async () => true,
        },
        objects: { getObject: async () => ({ id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready', kind: 'vod' }) },
    })[0];
    await assert.rejects(() => revokedBroadcast.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: OWNER }),
        (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
    assert.equal(fallbackReads, 0, 'a broadcast 404 never falls back to the generic object owner');
    const unknownReads = createFrameTools({
        frames: { frameAt: async () => { fallbackReads++; throw new Error('must not read'); } },
        reads: { get: async () => { throw Object.assign(new Error('not a broadcast'), { status: 404 }); } },
        objects: { getObject: async () => ({ id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready' }) },
    })[0];
    await assert.rejects(() => unknownReads.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: OWNER }),
        (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found', 'without broadcast confirmation the fallback fails closed');
    const lookupFailed = createFrameTools({
        frames: { frameAt: async () => { fallbackReads++; throw new Error('must not read'); } },
        reads: { get: async () => { throw Object.assign(new Error('not a broadcast'), { status: 404 }); }, isBroadcast: async () => { throw new Error('db down'); } },
        objects: { getObject: async () => ({ id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready' }) },
    })[0];
    await assert.rejects(() => lookupFailed.run({ object_id: OBJECT_ID, at_ms: 0 }, { actor: OWNER }),
        (e) => e.status === 503 && /Verified broadcast data/.test(e.mcpMessage));
    assert.equal(fallbackReads, 0);

    // Every frame tool's pre-read and post-read ownership checks refuse a broadcast 404 instead of falling back.
    for (const [label, toolArgs, frameKey, frameResult] of [
        ['at', { object_id: OBJECT_ID, at_ms: 5 }, 'frameAt', { object_id: OBJECT_ID, at_ms: 5, frame: { url: '/v1/frames/x/assets/f1-2.webp' } }],
        ['strip', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 }, 'frameStrip', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, frames: { status: 'ready', recent: [] } }],
        ['search', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, query: 'robot' }, 'frameSearch', { object_id: OBJECT_ID, matches: [] }],
    ]) {
        let objectsRead = 0;
        const readDeniesAfter = (() => {
            let n = 0;
            return async () => { if (n++ > 0) throw Object.assign(new Error('revoked'), { status: 404 }); return { lifecycle: { state: 'ended' } }; };
        })();
        const postTool = createFrameTools({
            frames: { [frameKey]: async () => frameResult },
            reads: { get: readDeniesAfter, isBroadcast: async () => true },
            objects: { getObject: async () => { objectsRead++; return { id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready' }; } },
        }).find((t) => t.name === `media.frame.${label}`);
        await assert.rejects(() => postTool.run(toolArgs, { actor: OWNER }), (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
        assert.strictEqual(objectsRead, 0, `${label}: post-read broadcast revocation never uses the object fallback`);
        let preObjectsRead = 0;
        const preTool = createFrameTools({
            frames: { [frameKey]: async () => { throw new Error('must not run'); } },
            reads: { get: async () => { throw Object.assign(new Error('revoked'), { status: 404 }); }, isBroadcast: async () => true },
            objects: { getObject: async () => { preObjectsRead++; return { id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready' }; } },
        }).find((t) => t.name === `media.frame.${label}`);
        await assert.rejects(() => preTool.run(toolArgs, { actor: OWNER }), (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found');
        assert.strictEqual(preObjectsRead, 0, `${label}: pre-read broadcast 404 never uses the object fallback`);
    }

    // A pending answer from the frame service (202 frames.pending: the build goes on, a retry joins it) tells the
    // caller to try again shortly instead of "Frame data is unavailable", after the owner is checked again.
    const PENDING = 'The frame is still being built; try again shortly';
    const pendingErr = () => Object.assign(new Error('The frame is still being built; retry shortly'), { status: 202, code: 'frames.pending', retryAfterS: 1 });
    for (const [label, toolArgs, frameKey] of [
        ['at', { object_id: OBJECT_ID, at_ms: 5 }, 'frameAt'],
        ['strip', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 }, 'frameStrip'],
        ['search', { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000, query: 'robot' }, 'frameSearch'],
    ]) {
        for (const make of [pendingErr, () => Object.assign(new Error('pending'), { status: 503, code: 'frames.pending' })]) {
            let checks = 0;
            const tool = createFrameTools({
                frames: { [frameKey]: async () => { throw make(); } },
                reads: { get: async () => { checks++; return { lifecycle: { state: 'ended' } }; } },
            }).find((t) => t.name === `media.frame.${label}`);
            await assert.rejects(() => tool.run(toolArgs, { actor: OWNER }), (e) => e.status === 503 && e.mcpMessage === PENDING);
            assert.equal(checks, 2, `${label}: the owner is checked again before a pending answer`);
        }
        let revokedPending = false;
        const revokedWhileBuilding = createFrameTools({
            frames: { [frameKey]: async () => { revokedPending = true; throw pendingErr(); } },
            reads: { get: async () => { if (revokedPending) throw Object.assign(new Error('revoked'), { status: 404 }); return { lifecycle: { state: 'ended' } }; } },
        }).find((t) => t.name === `media.frame.${label}`);
        await assert.rejects(() => revokedWhileBuilding.run(toolArgs, { actor: OWNER }),
            (e) => e.status === 404 && e.mcpMessage === 'Broadcast not found', `${label}: access withdrawn during the build is not told "pending"`);
        const failedTool = createFrameTools({
            frames: { [frameKey]: async () => { throw Object.assign(new Error('Frame extraction failed'), { status: 503, code: 'frames.unavailable' }); } },
            reads: allowReads,
        }).find((t) => t.name === `media.frame.${label}`);
        await assert.rejects(() => failedTool.run(toolArgs, { actor: OWNER }),
            (e) => e.status === 503 && e.mcpMessage === 'Frame data is unavailable', `${label}: failed work is still unavailable`);
    }
    const pendingAt = createFrameTools({ frames: { frameAt: async () => { throw pendingErr(); } }, reads: allowReads })[0];

    // Mounted MCP discovery and call through the real broadcast router with extra tools.
    const app = express();
    app.use(express.json());
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token' ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] } : null,
        delegatedVerify: null,
        origin: 'https://media.example', enabled: true,
        service: { list: async () => ({ broadcasts: [] }), get: async () => ({}), parts: async () => ({}), events: async () => ({}) },
        extraTools: [atTool, stripTool, searchTool],
    }));
    const pendingApp = express();
    pendingApp.use(express.json());
    pendingApp.use(createRoutes({
        verify: async (token) => token === 'owner-token' ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] } : null,
        delegatedVerify: null,
        origin: 'https://media.example', enabled: true,
        service: { list: async () => ({ broadcasts: [] }), get: async () => ({}), parts: async () => ({}), events: async () => ({}) },
        extraTools: [pendingAt],
    }));
    const pendingServer = http.createServer(pendingApp);
    await new Promise((resolve) => pendingServer.listen(0, '127.0.0.1', resolve));
    try {
        const pendingCall = await fetch('http://127.0.0.1:' + pendingServer.address().port + '/mcp/broadcasts', { method: 'POST',
            headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'media.frame.at', arguments: { object_id: OBJECT_ID, at_ms: 7 } } }) }).then((r) => r.json());
        assert.equal(pendingCall.result.isError, true);
        assert.equal(pendingCall.result.content[0].text, PENDING, 'an MCP caller reads "still being built", not "unavailable"');
    } finally {
        await new Promise((resolve) => pendingServer.close(resolve));
    }
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        const listed = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }).then((r) => r.json());
        assert.ok(listed.result.tools.some((t) => t.name === 'media.frame.at'));
        assert.ok(listed.result.tools.some((t) => t.name === 'media.frame.strip'));
        assert.ok(listed.result.tools.some((t) => t.name === 'media.frame.search'));
        const beforeSearchRelease = searchReleased;
        const searched = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'media.frame.search', arguments: { object_id: OBJECT_ID, from_ms: 0, to_ms: 9000, query: 'robot' } } }) }).then((r) => r.json());
        assert.equal(searched.result.structuredContent.index_model, 'timeline-markers@1');
        assert.equal(Object.keys(searched.result.structuredContent).includes('release'), false);
        for (let i = 0; i < 20 && searchReleased === beforeSearchRelease; i++) await new Promise((r) => setTimeout(r, 10));
        assert.equal(searchReleased, beforeSearchRelease + 1, 'router releases search picture pins after the response completes');
        const called = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'media.frame.at', arguments: { object_id: OBJECT_ID, at_ms: 7 } } }) }).then((r) => r.json());
        assert.equal(called.result.structuredContent.at_ms, 7);
        const beforeRelease = released;
        const realStringify = JSON.stringify;
        let releaseAtSerialization = null;
        JSON.stringify = function (value, ...rest) {
            const candidate = value && value.structuredContent ? value.structuredContent : value;
            if (releaseAtSerialization === null && candidate && candidate.object_id === OBJECT_ID && candidate.frames) {
                releaseAtSerialization = released;
            }
            return realStringify(value, ...rest);
        };
        let stripped;
        try {
            stripped = await fetch(base + '/mcp/broadcasts', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'media.frame.strip', arguments: { object_id: OBJECT_ID, from_ms: 0, to_ms: 1000 } } }) }).then((r) => r.json());
        } finally { JSON.stringify = realStringify; }
        assert.equal(stripped.result.structuredContent.frames.status, 'ready');
        assert.equal(releaseAtSerialization, beforeRelease, 'pins are still held while the successful response is serialized');
        for (let i = 0; i < 20 && released === beforeRelease; i++) await new Promise((r) => setTimeout(r, 10));
        assert.equal(released, beforeRelease + 1, 'router releases strip pins after the response completes');
        const beforeAbort = released;
        const ctrl = new AbortController();
        const aborted = fetch(base + '/mcp/broadcasts', { method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json', Authorization: 'Bearer owner-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'media.frame.strip', arguments: { object_id: OBJECT_ID, from_ms: 0, to_ms: 9 } } }) }).catch(() => null);
        for (let i = 0; i < 50 && !resolveSlow; i++) await new Promise((r) => setTimeout(r, 10));
        assert.equal(typeof resolveSlow, 'function');
        ctrl.abort();
        await new Promise((r) => setTimeout(r, 20));
        resolveSlow();
        for (let i = 0; i < 50 && released === beforeAbort; i++) await new Promise((r) => setTimeout(r, 10));
        await aborted;
        assert.equal(released, beforeAbort + 1, 'aborted response still releases strip pins once');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    console.log('broadcast frame tool: MCP tools, validation, active state, strip release and errors pass');
})().catch((err) => { console.error(err); process.exitCode = 1; });
