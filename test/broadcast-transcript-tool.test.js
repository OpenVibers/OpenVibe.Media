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
const translated = () => ({
    object_id: OBJECT_ID, app_id: 'live', kind: 'vod', duration_ms: 4000, language: 'es', source_language: 'en',
    segments: [{ start_ms: 0, end_ms: 2000, text: 'Hola', source_text: 'Hello', speaker: null }], text: 'Hola',
});

(async () => {
    const calls = [];
    const transcript = {
        translation: async (objectId, language, principal, options) => {
            calls.push({ objectId, language, principal, options });
            return translated();
        },
    };
    const tool = createTranscriptTranslateTool({ transcript });
    assert.strictEqual(tool.name, 'media.transcript.translate');
    assert.strictEqual(tool.annotations.readOnlyHint, true);
    assert.strictEqual(tool.annotations.destructiveHint, false);
    assert.strictEqual(tool.annotations.idempotentHint, true);
    assert.strictEqual(tool.annotations.openWorldHint, false);
    assert.deepStrictEqual(tool.inputSchema.required, ['object_id', 'language']);
    const out = await tool.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER, authorization: 'Bearer owner-token' });
    assert.deepStrictEqual(out, translated());
    assert.deepStrictEqual(calls[0], {
        objectId: OBJECT_ID, language: 'es',
        principal: { type: 'user', subject: OWNER, key: OWNER, staff: false },
        options: { authorization: 'Bearer owner-token', viewer: null },
    });

    for (const bad of [
        null, [], 'nope', {}, { object_id: 'bad', language: 'es' },
        { object_id: OBJECT_ID }, { object_id: OBJECT_ID, language: '' }, { object_id: OBJECT_ID, language: '   ' },
        { object_id: OBJECT_ID, language: 42 }, { object_id: OBJECT_ID, language: 'x'.repeat(36) },
        { object_id: OBJECT_ID, language: 'es', extra: 1 },
    ]) {
        await assert.rejects(() => tool.run(bad, { actor: OWNER }),
            (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');
    }
    assert.strictEqual(calls.length, 1, 'invalid arguments never reach the transcript service');

    const unavailable = createTranscriptTranslateTool({ transcript: null });
    await assert.rejects(() => unavailable.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Translated captions are unavailable');

    for (const [status, expectedStatus, message] of [
        [400, 400, 'Invalid tool arguments'], [404, 404, 'Media object not found'],
        [503, 503, 'Translated captions are unavailable'], [418, 503, 'Translated captions are unavailable'],
    ]) {
        const failing = createTranscriptTranslateTool({ transcript: { translation: async () => {
            throw Object.assign(new Error('upstream'), { status });
        } } });
        await assert.rejects(() => failing.run({ object_id: OBJECT_ID, language: 'es' }, { actor: OWNER }),
            (err) => err.status === expectedStatus && err.mcpMessage === message);
    }

    const app = express();
    app.use(express.json());
    app.use(createRoutes({
        verify: async (token) => token === 'owner-token'
            ? { sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'] } : null,
        delegatedVerify: async (token) => token === 'read-token'
            ? { typ: 'delegated', sub: OWNER, subject_id: OWNER, aud: ['openvibe.media'], svc: ['media'], scope: 'read', act: { sub: OWNER } } : null,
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
        for (const token of ['owner-token', 'read-token']) {
            const called = await (await rpc({ method: 'tools/call', params: { name: 'media.transcript.translate',
                arguments: { object_id: OBJECT_ID, language: 'es' } } }, token)).json();
            assert.strictEqual(called.result.isError, undefined, token + ' can call the read-only translation tool');
            assert.deepStrictEqual(called.result.structuredContent, translated());
        }
        const missing = await rpc({ method: 'tools/call', params: { name: 'media.transcript.translate',
            arguments: { object_id: OBJECT_ID } } }, 'owner-token');
        assert.strictEqual(missing.status, 400);
        assert.strictEqual((await missing.json()).error.code, -32602);
        const unauthorized = await rpc({ method: 'tools/call', params: { name: 'media.transcript.translate',
            arguments: { object_id: OBJECT_ID, language: 'es' } } });
        assert.strictEqual(unauthorized.status, 401, 'anonymous calls require an owner token');
    } finally { await new Promise((resolve) => server.close(resolve)); }

    const index = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
    assert.match(index, /if \(transcriptEnabled\) \{\s*extraTools\.push\(require\('\.\/broadcasts\/transcript-tool'\)\.createTranscriptTranslateTool\(\{ transcript: transcriptService \}\)\);\s*\}/,
        'the tool is advertised only when the transcript API is enabled and uses its service');
    console.log('broadcast transcript tool: stored translation, validation, errors, MCP read delegation and mount gating pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
