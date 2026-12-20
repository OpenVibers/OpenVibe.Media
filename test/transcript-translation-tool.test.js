'use strict';

// media.transcript.translation (plan-media-brain-1217 section 3): the MCP read of a stored
// translated caption track. Stored tracks only — the tool never triggers a translation, it
// delegates access and binding to the transcript service under the HTTP route's principal
// shape, and maps service errors onto the MCP error vocabulary instead of leaking them.
const assert = require('node:assert');
const { createTranscriptTranslationTool } = require('../server/transcripts/mcp-tool');

const OBJECT_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OWNER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AUTH = 'Bearer ' + 'mcp-tool-token';
const doc = {
    object_id: OBJECT_ID, app_id: 'live', kind: 'recording', duration_ms: 60000,
    language: 'es', source_language: 'en',
    segments: [{ start_ms: 0, end_ms: 2000, text: 'Hola', speaker: null, source_text: 'Hello' }],
    text: 'Hola',
};

(async () => {
    const calls = [];
    const tool = createTranscriptTranslationTool({
        transcript: { translation: async (objectId, lang, principal, options) => {
            calls.push({ objectId, lang, principal, options });
            return doc;
        } },
    });
    assert.strictEqual(tool.name, 'media.transcript.translation');
    assert.deepStrictEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.deepStrictEqual(tool.inputSchema.required, ['object_id', 'lang']);
    assert.strictEqual(tool.inputSchema.additionalProperties, false);

    const out = await tool.run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER, authorization: AUTH });
    assert.deepStrictEqual(out, doc);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].objectId, OBJECT_ID);
    assert.strictEqual(calls[0].lang, 'es');
    assert.deepStrictEqual(calls[0].principal, { type: 'user', subject: OWNER, key: OWNER, staff: false },
        'the MCP caller rides the same principal shape as the HTTP translation route');
    assert.strictEqual(calls[0].options.authorization, AUTH);

    // Bad arguments are refused before the service is touched.
    for (const bad of [null, 'es', [], {}, { object_id: 'nope', lang: 'es' }, { object_id: OBJECT_ID }, { object_id: OBJECT_ID, lang: '' }]) {
        await assert.rejects(tool.run(bad, { actor: OWNER }),
            (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');
    }
    assert.strictEqual(calls.length, 1, 'invalid arguments must not reach the transcript service');

    // Service errors map onto the MCP vocabulary: not-found (no stored/bound track or no
    // access — indistinguishable by design), invalid language, and everything else 503.
    const failing = (thrown) => createTranscriptTranslationTool({
        transcript: { translation: async () => { throw thrown; } },
    });
    const withStatus = (status) => Object.assign(new Error('service detail must not leak'), { status });
    await assert.rejects(
        failing(withStatus(404)).run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
        (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
    await assert.rejects(
        failing(withStatus(400)).run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
        (err) => err.status === 400 && err.mcpMessage === 'Invalid tool arguments');
    await assert.rejects(
        failing(new Error('database exploded')).run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Verified broadcast data is unavailable');
    await assert.rejects(
        failing(withStatus(503)).run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Verified broadcast data is unavailable');

    // Transcripts disabled (or unwired): an honest 503, never a crash or a fabricated track.
    for (const t of [createTranscriptTranslationTool({ transcript: null }), createTranscriptTranslationTool({})]) {
        await assert.rejects(t.run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
            (err) => err.status === 503 && err.mcpMessage === 'Verified broadcast data is unavailable');
    }

    console.log('transcript translation tool: stored-track read, principal, and error mapping pass');
})().catch((err) => { console.error(err); process.exit(1); });
