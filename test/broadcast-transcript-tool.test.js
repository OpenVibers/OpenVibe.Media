'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { createTranscriptTranslateTool } = require('../server/broadcasts/transcript-tool');
const { createRoutes } = require('../server/broadcasts/read-routes');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const translated = () => ({
    object_id: OBJECT_ID, app_id: 'live', kind: 'vod', duration_ms: 4000, language: 'es', source_language: 'en',
    segments: [{ start_ms: 0, end_ms: 2000, text: 'Hola', source_text: 'Hello', speaker: null }], text: 'Hola',
});

(async () => {
    const calls = [];
    let objectReads = 0;
    let noTrack = false;
    const transcript = {
        translation: async (objectId, language, principal, options) => {
            calls.push({ objectId, language, principal, options });
            if (noTrack) throw Object.assign(new Error('Transcript not found'), { status: 404, code: 'resource.not_found', trackMissing: true });
            return translated();
        },
    };
    const objects = {
        getObject: async (id) => {
            objectReads++;
            assert.strictEqual(id, OBJECT_ID);
            return { id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready' };
        },
    };
    const tool = createTranscriptTranslateTool({ transcript, objects });
    assert.strictEqual(tool.name, 'media.transcript.translate');
    assert.strictEqual(tool.annotations.readOnlyHint, true);
    assert.strictEqual(tool.annotations.destructiveHint, false);
    assert.strictEqual(tool.annotations.idempotentHint, true);
    assert.strictEqual(tool.annotations.openWorldHint, false);
    assert.deepStrictEqual(tool.inputSchema.required, ['object_id', 'language']);
    assert.strictEqual(tool.inputSchema.properties.language.maxLength, 20);
    const out = await tool.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER, authorization: 'Bearer owner-token' });
    assert.deepStrictEqual(out, translated());
    assert.strictEqual(objectReads, 2, 'object ownership is checked before and after the read');
    assert.deepStrictEqual(calls[0], {
        objectId: OBJECT_ID, language: 'es',
        principal: { type: 'user', subject: OWNER, key: OWNER, staff: false },
        options: { authorization: 'Bearer owner-token', viewer: null, ownerOnly: true },
    });

    for (const bad of [
        null, [], 'nope', {}, { object_id: 'bad', language: 'es' },
        { object_id: [OBJECT_ID], language: 'es' }, { object_id: { toString: () => OBJECT_ID }, language: 'es' },
        { object_id: OBJECT_ID }, { object_id: OBJECT_ID, language: '' }, { object_id: OBJECT_ID, language: '   ' },
        { object_id: OBJECT_ID, language: 42 }, { object_id: OBJECT_ID, language: ['es'] },
        { object_id: OBJECT_ID, language: 'x'.repeat(36) },
        // Longer BCP47 tags Media used to accept are rejected by AI's cleanLang (max 20) and must fail here as 400.
        { object_id: OBJECT_ID, language: 'de-CH-1901-biske-1994' },
        { object_id: OBJECT_ID, language: 'es', extra: 1 },
    ]) {
        await assert.rejects(() => tool.run(bad, { actor: OWNER }),
            (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');
    }
    assert.strictEqual(calls.length, 1, 'invalid arguments never reach the transcript service');

    // Ordinary reader access (a public object the caller may read) is not ownership: the tool refuses it before any read.
    let nonOwnerCalls = 0;
    const nonOwner = createTranscriptTranslateTool({
        transcript: { translation: async () => { nonOwnerCalls++; return translated(); } },
        objects: { getObject: async () => ({ id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready', visibility: 'public' }) },
    });
    await assert.rejects(() => nonOwner.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OTHER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
    assert.strictEqual(nonOwnerCalls, 0, 'a non-owner reader never reaches the transcript service');

    // An operational owner lookup failure is retryable (503), never disguised as missing content (404).
    const lookupDown = createTranscriptTranslateTool({
        transcript: { translation: async () => translated() },
        objects: { getObject: async () => { throw new Error('database unavailable'); } },
    });
    await assert.rejects(() => lookupDown.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Translated captions are unavailable');

    // Ownership changed while the read answered: the post-read owner check refuses the stale answer.
    let revoked = false;
    const revokedTool = createTranscriptTranslateTool({
        transcript: { translation: async () => { revoked = true; return translated(); } },
        objects: { getObject: async () => ({
            id: OBJECT_ID, owner_subject: revoked ? OTHER : OWNER, lifecycle_status: 'ready',
        }) },
    });
    await assert.rejects(() => revokedTool.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');

    const unavailable = createTranscriptTranslateTool({ transcript: null, objects });
    await assert.rejects(() => unavailable.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Translated captions are unavailable');

    const NO_TRACK = 'No translated captions are stored for this media in that language yet';
    for (const [thrown, expectedStatus, message] of [
        [{ status: 400 }, 400, 'Invalid tool arguments'],
        // Only the service's own authorized track miss is a missing track. A plain 404 is the service refusing the
        // object (sandbox, private, hidden, a denied source) even though the raw row names this caller as its owner:
        // that must read exactly like an absent id.
        [{ status: 404, trackMissing: true }, 404, NO_TRACK],
        [{ status: 404 }, 404, 'Media object not found'], [{ status: 404, trackMissing: 'yes' }, 404, 'Media object not found'],
        [{ status: 503 }, 503, 'Translated captions are unavailable'], [{ status: 418 }, 503, 'Translated captions are unavailable'],
    ]) {
        const failing = createTranscriptTranslateTool({ transcript: { translation: async () => {
            throw Object.assign(new Error('upstream'), thrown);
        } }, objects });
        await assert.rejects(() => failing.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER }),
            (err) => err.status === expectedStatus && err.mcpMessage === message);
    }

    // The object stopped being the caller's while the read answered 404: that is still a missing object.
    let movedAway = false;
    const movedTool = createTranscriptTranslateTool({
        transcript: { translation: async () => { movedAway = true; throw Object.assign(new Error('gone'), { status: 404, trackMissing: true }); } },
        objects: { getObject: async () => ({ id: OBJECT_ID, owner_subject: movedAway ? OTHER : OWNER, lifecycle_status: 'ready' }) },
    });
    await assert.rejects(() => movedTool.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
    // Built without an object model, a plain 404 read is never called the caller's missing track.
    const unchecked = createTranscriptTranslateTool({
        transcript: { translation: async () => { throw Object.assign(new Error('none'), { status: 404 }); } },
    });
    await assert.rejects(() => unchecked.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OTHER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
    // The owner recheck after a track miss failing operationally stays retryable.
    let lookups = 0;
    const recheckDown = createTranscriptTranslateTool({
        transcript: { translation: async () => { throw Object.assign(new Error('none'), { status: 404, trackMissing: true }); } },
        objects: { getObject: async () => {
            if (++lookups > 1) throw new Error('database unavailable');
            return { id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready' };
        } },
    });
    await assert.rejects(() => recheckDown.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Translated captions are unavailable');

    const app = express();
    app.use(express.json());
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token'
            ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] } : null,
        delegatedVerify: async (token) => token === 'read-token'
            ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: OWNER } }
            : token === 'reader-token'
                ? { typ: 'delegated', sub: OTHER, subject_id: OTHER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: OTHER } }
                : null,
        origin: 'https://media.example', enabled: true, service: {
            list: async () => ({ broadcasts: [] }), get: async () => ({}), parts: async () => ({}),
            health: async () => ({}), events: async () => ({}),
        }, extraTools: [tool],
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const rpc = (body, token) => fetch(base + '/mcp/broadcasts', {
        method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
    });
    try {
        const listed = await (await rpc({ method: 'tools/list', params: {} })).json();
        assert.ok(listed.result.tools.some((t) => t.name === 'media.transcript.translate'
            && t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false));
        const readsBefore = objectReads;
        for (const token of ['owner-token', 'read-token']) {
            const called = await (await rpc({ method: 'tools/call', params: { name: 'media.transcript.translate',
                arguments: { object_id: OBJECT_ID, language: 'es' } } }, token)).json();
            assert.strictEqual(called.result.isError, undefined, token + ' can call the read-only translation tool');
            assert.deepStrictEqual(called.result.structuredContent, translated());
        }
        assert.strictEqual(objectReads - readsBefore, 4, 'direct and delegated reads both check ownership before and after');
        const reader = await (await rpc({ method: 'tools/call', params: { name: 'media.transcript.translate',
            arguments: { object_id: OBJECT_ID, language: 'es' } } }, 'reader-token')).json();
        assert.strictEqual(reader.result.isError, true, 'a delegated reader who does not own the public object is refused');
        assert.strictEqual(reader.result.content[0].text, 'Media object not found');
        // First-time state over MCP: the owner's media has no stored Spanish track yet.
        noTrack = true;
        const none = await (await rpc({ method: 'tools/call', params: { name: 'media.transcript.translate',
            arguments: { object_id: OBJECT_ID, language: 'es' } } }, 'owner-token')).json();
        noTrack = false;
        assert.strictEqual(none.result.isError, true);
        assert.strictEqual(none.result.content[0].text, 'No translated captions are stored for this media in that language yet',
            'an owner asking for a language with no stored track is told the track is missing, not the media');
        const missing = await rpc({ method: 'tools/call', params: { name: 'media.transcript.translate',
            arguments: { object_id: OBJECT_ID } } }, 'owner-token');
        assert.strictEqual(missing.status, 400);
        assert.strictEqual((await missing.json()).error.code, -32602);
        const unauthorized = await rpc({ method: 'tools/call', params: { name: 'media.transcript.translate',
            arguments: { object_id: OBJECT_ID, language: 'es' } } });
        assert.strictEqual(unauthorized.status, 401, 'anonymous calls require an owner token');
    } finally { await new Promise((resolve) => server.close(resolve)); }

    const index = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
    assert.match(index, /if \(transcriptEnabled\) \{\s*extraTools\.push\(require\('\.\/broadcasts\/transcript-tool'\)\.createTranscriptTranslateTool\(\{ transcript: transcriptService, objects: require\('\.\/objects\/model'\) \}\)\);\s*\}/,
        'the tool is advertised only when the transcript API is enabled and uses its service and object ownership model');
    console.log('broadcast transcript tool: stored translation, validation, owner checks, errors, MCP read delegation and mount gating pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
