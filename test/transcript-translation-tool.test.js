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
    for (const bad of [null, 'es', [], {}, { object_id: 'nope', lang: 'es' }, { object_id: OBJECT_ID }, { object_id: OBJECT_ID, lang: '' },
        // Advertised types/lengths are enforced before any read: arrays/numbers must not coerce into valid
        // values (String([OBJECT_ID]) would pass the id pattern), and lang is bounded to the schema's 2..35.
        { object_id: [OBJECT_ID], lang: 'es' }, { object_id: OBJECT_ID, lang: ['es'] }, { object_id: 42, lang: 'es' },
        { object_id: OBJECT_ID, lang: 123 }, { object_id: OBJECT_ID, lang: 'e' }, { object_id: OBJECT_ID, lang: 'x'.repeat(36) },
        { object_id: OBJECT_ID, lang: { toString: () => 'es' } }]) {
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
    // The twin of media.transcript.translate: a 404 on media the caller currently owns is a missing track, never
    // "Media object not found"; a stranger, an object that left the caller, and a hidden one stay "not found", and a
    // failed ownership check stays a retryable 503.
    {
        const OTHER = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAW';
        let row = { id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready' };
        const owned = (objects) => createTranscriptTranslationTool({
            transcript: { translation: async () => { throw withStatus(404); } }, objects,
        });
        const live = { getObject: async (id) => (id === OBJECT_ID ? row : null) };
        const NO_TRACK = 'No translated captions are stored for this media in that language yet';
        await assert.rejects(owned(live).run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
            (err) => err.status === 404 && err.mcpMessage === NO_TRACK,
            'the owner of a media object with no stored track is told the track is missing, not the media');
        await assert.rejects(owned(live).run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OTHER }),
            (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
        for (const changed of [{ owner_subject: OTHER }, { lifecycle_status: 'deleted' }, { review_status: 'hidden' }]) {
            row = { id: OBJECT_ID, owner_subject: OWNER, lifecycle_status: 'ready', ...changed };
            await assert.rejects(owned(live).run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
                (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
        }
        row = null;
        await assert.rejects(owned(live).run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
            (err) => err.status === 404 && err.mcpMessage === 'Media object not found');
        await assert.rejects(owned({ getObject: async () => { throw new Error('database unavailable'); } })
            .run({ object_id: OBJECT_ID, lang: 'es' }, { actor: OWNER }),
        (err) => err.status === 503 && err.mcpMessage === 'Verified broadcast data is unavailable');
    }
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

    // A joined-recording caption read resolves its source plan through a PLAIN recording lookup
    // ({ derive: false }): the deriving present()/discovery path queues HLS derivation jobs per uncut part,
    // and a read must never do that. Stubbed service + recording service; every recording get must carry it.
    {
        const { createTranscriptService } = require('../server/transcripts/service');
        const REC_ID = 'med_01ARZ3NDEKTSV4RRFFQ69G5FBV';
        const P1 = 'med_01ARZ3NDEKTSV4RRFFQ69G5FCV';
        const P2 = 'med_01ARZ3NDEKTSV4RRFFQ69G5FDV';
        const recObj = { id: REC_ID, app_id: 'live', namespace: 'live', kind: 'asset', visibility: 'public', owner_subject: OWNER, legacy_ref: null, metadata: JSON.stringify({ recording: true, virtual: true }) };
        const partObjs = {
            [P1]: { id: P1, app_id: 'live', namespace: 'live', kind: 'asset', visibility: 'public', owner_subject: OWNER, legacy_ref: null, metadata: '{}' },
            [P2]: { id: P2, app_id: 'live', namespace: 'live', kind: 'asset', visibility: 'public', owner_subject: OWNER, legacy_ref: null, metadata: '{}' },
        };
        const vodRows = {
            11: { id: 11, app_id: 'live', object_id: P1, visibility: 'public', is_public: true, clips_only: false, duration_seconds: 6 },
            12: { id: 12, app_id: 'live', object_id: P2, visibility: 'public', is_public: true, clips_only: false, duration_seconds: 6 },
        };
        const recCalls = [];
        const svc = createTranscriptService({
            database: { get: async (sql, params = []) => {
                if (sql.includes('FROM vods WHERE id')) return vodRows[params[0]] || null;
                if (sql.includes('FROM media_objects WHERE id')) return partObjs[params[0]] || null;
                return null;   // clips/shares lookups: no legacy row, public visibility column decides
            } },
            objectAccess: { objectFor: async (id) => (id === REC_ID ? recObj : partObjs[id] || null), allow: async () => true, safe: () => true, owns: (o, p) => o.owner_subject === p.subject },
            recordingService: { get: async (appId, id, opts) => {
                recCalls.push({ appId, id, opts });
                return { parts: [{ vod_id: 11, start_ms: 0, duration_ms: 6000 }, { vod_id: 12, start_ms: 6000, duration_ms: 6000 }], duration_ms: 12000 };
            } },
            fetchTranscripts: async () => ({ 11: { segments: [{ start: 0.5, end: 1.5, text: 'Hello world' }], events: [] }, 12: { segments: [{ start: 0.5, end: 1.5, text: 'Part two' }], events: [] } }),
            fetchTranslation: async (objectId, lang) => ({ object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: [
                { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
                { from: 6.5, to: 7.5, text: 'Part two', translation: 'Segunda parte' } ] }),
        });
        const joined = await svc.translation(REC_ID, 'es', { type: 'user', subject: OWNER, key: OWNER, staff: false });
        assert.strictEqual(joined.segments.length, 2);
        assert.strictEqual(joined.text, 'Hola mundo Segunda parte');
        assert.ok(recCalls.length >= 2, 'the plan resolves and rechecks');
        for (const c of recCalls) assert.deepStrictEqual(c.opts, { derive: false }, 'caption reads use a plain recording lookup, never the deriving one');
    }

    console.log('transcript translation tool: stored-track read, principal, error mapping, strict args and plain source lookup pass');
})().catch((err) => { console.error(err); process.exit(1); });
