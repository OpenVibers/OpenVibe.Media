'use strict';
/**
 * Translated captions API (plan-media-brain §3): GET /v1/transcripts/:objectId/translations/:lang (JSON, .vtt, .srt).
 * Access, current sharing and exact source plan are those of the transcript document; the track is OpenVibe.AI's
 * stored caption translation for that canonical Media object and target language, and an unavailable AI is 503.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/transcript-translations.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

(async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-tx-tr-'));
    process.env.VOD_PATH = path.join(tmp, 'vods'); process.env.CLIPS_PATH = path.join(tmp, 'clips');
    process.env.FILES_PATH = path.join(tmp, 'files'); process.env.OBJECTS_PATH = path.join(tmp, 'objects');
    process.env.THUMBNAILS_PATH = path.join(tmp, 'thumbs'); process.env.PASTES_PATH = path.join(tmp, 'pastes');
    for (const d of ['vods', 'clips', 'files', 'objects', 'thumbs', 'pastes']) fs.mkdirSync(process.env[{ vods: 'VOD_PATH', clips: 'CLIPS_PATH', files: 'FILES_PATH', objects: 'OBJECTS_PATH', thumbs: 'THUMBNAILS_PATH', pastes: 'PASTES_PATH' }[d]], { recursive: true });
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';

    // AI stub: one service-token client-credentials flow and the stored caption-track read.
    const aiCalls = [];
    let aiMode = 'ok';
    const ai = http.createServer((req, res) => {
        const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.url === '/oauth/token') return json(200, { access_token: 'svc-translate', token_type: 'Bearer', expires_in: 3600 });
        if (req.url === '/v1/audio/captions' && req.method === 'POST') {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                let body = {};
                try { body = JSON.parse(raw || '{}'); } catch { /* */ }
                aiCalls.push({ auth: req.headers.authorization || '', body });
                if (aiMode === 'down') return json(503, { error: 'down' });
                if (aiMode === 'missing') return json(200, { object_id: body.object_id, lang: body.lang, kind: 'captions', found: false, segments: [], langs: [] });
                if (body.lang === 'xx') return json(200, { object_id: body.object_id, lang: 'fr', kind: 'captions', found: true, source_lang: 'en', segments: [] });
                return json(200, { object_id: body.object_id, lang: body.lang, kind: 'captions', found: true, source_lang: 'en', segments: [
                    { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
                    { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea', speaker: 'Host' },
                    { from: 4, to: 3, text: 'backwards', translation: 'mal' },
                    { from: 5, to: 6 },
                ] });
            });
            return;
        }
        return json(404, { error: 'stub' });
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const { createTranscriptService, defaultFetchTranslation, unavailable } = require('../server/transcripts/service');
    const { createRoutes } = require('../server/transcripts/routes');
    const { ids } = require('openvibe-contracts');
    const OWNER = ids.newId('user'), FRIEND = ids.newId('user');
    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (o) => Number((await db.createVod({ app_id: 'live', title: o.title, duration_seconds: o.duration, visibility: o.visibility, user_id: 7 })).lastInsertRowid);
    const v1 = await mk({ title: 'Public VOD', duration: 20, visibility: 'public' });
    const priv = await mk({ title: 'Private VOD', duration: 20, visibility: 'private' });
    const vodObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${v1}`)).id;
    const privObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${priv}`)).id;
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, privObj]);

    const app = express();
    app.use(express.json());
    app.use(createRoutes({ service: createTranscriptService(), authenticate: async () => ({ type: 'anonymous' }) }));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p, headers = {}) => {
        const r = await fetch(base + p, { headers });
        return { status: r.status, type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control'), acao: r.headers.get('access-control-allow-origin'), text: await r.text() };
    };

    // JSON translation: normalised milliseconds, translated text plus original source_text, no invalid cues.
    let r = await get(`/v1/transcripts/${vodObj}/translations/es`);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.cache, 'private, no-store');
    assert.strictEqual(r.acao, '*');
    const doc = JSON.parse(r.text);
    assert.deepStrictEqual([doc.object_id, doc.app_id, doc.kind, doc.duration_ms, doc.language, doc.source_language],
        [vodObj, 'live', 'vod', 20000, 'es', 'en']);
    assert.deepStrictEqual(doc.segments, [
        { start_ms: 500, end_ms: 1500, text: 'Hola mundo', speaker: null, source_text: 'Hello world' },
        { start_ms: 2000, end_ms: 3000, text: 'Segunda línea', speaker: 'Host', source_text: 'Second line' },
    ]);
    assert.strictEqual(doc.text, 'Hola mundo Segunda línea');
    assert.deepStrictEqual(aiCalls.at(-1).body, { object_id: vodObj, lang: 'es', kind: 'captions' });
    assert.strictEqual(aiCalls.at(-1).auth, 'Bearer svc-translate', 'the service token from the fixed AI token endpoint is used');

    // WebVTT / SRT representations, both path extensions and ?format.
    r = await get(`/v1/transcripts/${vodObj}/translations/es.vtt`);
    assert.strictEqual(r.status, 200, r.text);
    assert.match(r.type, /^text\/vtt/);
    assert.strictEqual(r.cache, 'private, no-store');
    assert.ok(r.text.startsWith('WEBVTT\n\n00:00:00.500 --> 00:00:01.500\nHola mundo\n'));
    assert.ok(r.text.includes('00:00:02.000 --> 00:00:03.000\nSegunda línea'));
    r = await get(`/api/v1/transcripts/${vodObj}/translations/es?format=srt`);
    assert.strictEqual(r.status, 200, r.text);
    assert.match(r.type, /^application\/x-subrip/);
    assert.ok(r.text.includes('1\n00:00:00,500 --> 00:00:01,500\nHola mundo'));

    // Language tags canonicalise; invalid tags are 400 before any AI call; missing object is the same 404 as its own.
    const callsBeforeBad = aiCalls.length;
    r = await get(`/v1/transcripts/${vodObj}/translations/bad_lang`);
    assert.strictEqual(r.status, 400, r.text);
    assert.strictEqual(JSON.parse(r.text).code, 'input.invalid');
    assert.strictEqual(aiCalls.length, callsBeforeBad, 'invalid language never calls AI');
    r = await get(`/v1/transcripts/med_01K9WC28KB3AXPVD0C9W3E7Y6F/translations/es`);
    assert.strictEqual(r.status, 404);
    // A private object denies anonymously before any AI call.
    const callsBeforePrivate = aiCalls.length;
    r = await get(`/v1/transcripts/${privObj}/translations/es`);
    assert.strictEqual(r.status, 404);
    assert.strictEqual(aiCalls.length, callsBeforePrivate, 'a private object never queries AI');

    // Missing stored track 404; wrong language from AI 503; AI outage 503.
    aiMode = 'missing';
    r = await get(`/v1/transcripts/${vodObj}/translations/fr`);
    assert.strictEqual(r.status, 404, r.text);
    aiMode = 'wrong';
    r = await get(`/v1/transcripts/${vodObj}/translations/xx`);
    assert.strictEqual(r.status, 503, r.text);
    assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable');
    aiMode = 'down';
    r = await get(`/v1/transcripts/${vodObj}/translations/es`);
    assert.strictEqual(r.status, 503, r.text);
    assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable');
    aiMode = 'ok';

    // The owner can read a private object's translation through the service; a person token is forwarded to AI.
    const owned = await createTranscriptService().translation(privObj, 'es', { type: 'user', subject: OWNER, key: OWNER });
    assert.strictEqual(owned.language, 'es');
    await assert.rejects(() => createTranscriptService().translation(privObj, 'es', { type: 'user', subject: FRIEND, key: FRIEND }), (e) => e.status === 404);
    const direct = await defaultFetchTranslation(vodObj, 'es', { actor: { type: 'user' }, authorization: 'Bearer person-token' });
    assert.strictEqual(direct.found, true);
    assert.strictEqual(aiCalls.at(-1).auth, 'Bearer person-token', 'a verified person session is forwarded to AI');

    // A withdrawal while AI is answering denies the stale answer like a missing object.
    {
        const shared = await mk({ title: 'Race VOD', duration: 10, visibility: 'public' });
        const sharedObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${shared}`)).id;
        const ownerJson = JSON.stringify({ type: 'user', id: OWNER });
        let func = null;
        const race = createTranscriptService({
            fetchTranslation: async () => {
                await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(shared), ownerJson]);
                return { found: true, lang: 'es', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'Secret', translation: 'Secreto' }] };
            },
        });
        await assert.rejects(() => race.translation(sharedObj, 'es', { type: 'anonymous' }), (e) => e.status === 404);
    }
    // Injected unavailable source maps to 503 on the route.
    {
        const downService = createTranscriptService({ fetchTranslation: async () => { throw unavailable(); } });
        const app2 = express();
        app2.use(express.json());
        app2.use(createRoutes({ service: downService, authenticate: async () => ({ type: 'anonymous' }) }));
        const s2 = http.createServer(app2).listen(0);
        if (!s2.listening) await new Promise((ok) => s2.once('listening', ok));
        try {
            const r2 = await fetch(`http://127.0.0.1:${s2.address().port}/v1/transcripts/${vodObj}/translations/es`);
            assert.strictEqual(r2.status, 503);
            assert.strictEqual((await r2.json()).code, 'transcript.unavailable');
        } finally { await new Promise((ok) => s2.close(ok)); }
    }

    await new Promise((ok) => server.close(ok));
    await new Promise((ok) => ai.close(ok));
    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('transcript-translations: JSON/VTT/SRT, access and revalidation, AI auth forwarding, missing/unavailable outcomes');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
