'use strict';
/**
 * Translated captions API (plan-media-brain §3): GET /v1/transcripts/:objectId/translations/:lang (JSON, .vtt, .srt).
 * Access, current sharing, exact source plan and revision binding are those of the transcript document; the track
 * is OpenVibe.AI's stored caption translation for that canonical Media object and target language; an unavailable
 * AI is 503. Media calls AI with its own openvibe.ai audience service token, the exact authorised object and the
 * verified viewer (owner/invitee/delegated) under AI's narrow internal read contract.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/transcript-translations.test.js
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');

(async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-tx-tr-'));
    process.env.VOD_PATH = path.join(tmp, 'vods'); process.env.CLIPS_PATH = path.join(tmp, 'clips');
    process.env.FILES_PATH = path.join(tmp, 'files'); process.env.OBJECTS_PATH = path.join(tmp, 'objects');
    process.env.THUMBNAILS_PATH = path.join(tmp, 'thumbs'); process.env.PASTES_PATH = path.join(tmp, 'pastes');
    for (const d of ['vods', 'clips', 'files', 'objects', 'thumbs', 'pastes']) fs.mkdirSync(process.env[{ vods: 'VOD_PATH', clips: 'CLIPS_PATH', files: 'FILES_PATH', objects: 'OBJECTS_PATH', thumbs: 'THUMBNAILS_PATH', pastes: 'PASTES_PATH' }[d]], { recursive: true });
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';

    // Real Network keys (JWKS) for verified service and person credentials through Media's real auth.
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwksDoc = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'tx-tr-1', alg: 'RS256', use: 'sig' }] };
    const jwks = http.createServer((req, res) => {
        if (String(req.url).includes('/api/.well-known/jwks')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(jwksDoc)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => jwks.listen(0, '127.0.0.1', r));
    const NETWORK = `http://127.0.0.1:${jwks.address().port}`;
    process.env.OV_NETWORK_URL = NETWORK;

    const { serviceAuth, ids } = require('openvibe-contracts');
    const nowS = Math.floor(Date.now() / 1000);
    const mintUser = (subject, n = 17) => {
        const b64u = (x) => Buffer.from(x).toString('base64url');
        const claims = { iss: NETWORK, sub: n, subject_id: subject, aud: ['openvibe.media', 'openvibe.network'], iat: nowS, exp: nowS + 3600 };
        const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'tx-tr-1' }))}.${b64u(JSON.stringify(claims))}`;
        return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
    };
    const mintService = (sub, cap, ns) => serviceAuth.signServiceToken({
        iss: NETWORK, sub, actor_type: 'service', aud: ['openvibe.media'], cap, ns, iat: nowS, exp: nowS + 3600, jti: `tok_${crypto.randomBytes(6).toString('hex')}`,
    }, privateKey, { kid: 'tx-tr-1' });
    const OWNER = ids.newId('user'), FRIEND = ids.newId('user'), STRANGER = ids.newId('user');
    const OWNER_JWT = mintUser(OWNER), FRIEND_JWT = mintUser(FRIEND, 18), STRANGER_JWT = mintUser(STRANGER, 19);
    const LIVE_SERVICE = mintService('svc:live', ['media.timeline.read'], ['live']);

    // AI stub: token endpoint mints the real signed Media caption-read grant for the exact requested scope (as
    // Network's client_credentials grant does), and the stored-track read verifies that signature before the narrow
    // internal read contract.
    const aiCalls = [];
    let aiMode = 'ok';
    const translations = new Map();   // objectId|lang -> override response or segments
    const ai = http.createServer((req, res) => {
        const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.url === '/oauth/token' && req.method === 'POST') {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                let form = {};
                if (String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) form = Object.fromEntries(new URLSearchParams(raw));
                else { try { form = JSON.parse(raw || '{}'); } catch { /* */ } }
                if (form.client_id !== 'media' || form.client_secret !== 'test-secret') return json(401, { error: 'invalid_client' });
                if (form.audience !== 'openvibe.ai' || form.scope !== 'ai.run.read') return json(400, { error: 'invalid_scope' });
                const t = Math.floor(Date.now() / 1000);
                const token = serviceAuth.signServiceToken({
                    iss: NETWORK, sub: 'svc:media', actor_type: 'service', aud: ['openvibe.ai'], cap: ['ai.run.read'], ns: ['media.captions'],
                    iat: t, exp: t + 300, jti: 'tok_' + crypto.randomBytes(6).toString('hex'),
                }, privateKey, { kid: 'tx-tr-1' });
                return json(200, { access_token: token, token_type: 'Bearer', expires_in: 300 });
            });
            return;
        }
        if (req.url === '/v1/audio/captions' && req.method === 'POST') {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                let body = {};
                try { body = JSON.parse(raw || '{}'); } catch { /* */ }
                const auth = String(req.headers.authorization || '');
                const token = auth.replace(/^Bearer /, '');
                const verified = serviceAuth.verifyServiceToken(token, { publicKey, issuer: NETWORK, audience: 'openvibe.ai' });
                const claims = verified.ok ? verified.claims : null;
                const call = { auth, claims, body, authorizedObject: req.headers['x-ov-media-authorized-object'] || null, viewer: req.headers['x-ov-viewer-subject'] || null };
                aiCalls.push(call);
                if (!claims || claims.actor_type !== 'service' || claims.sub !== 'svc:media'
                    || !Array.isArray(claims.cap) || claims.cap.length !== 1 || claims.cap[0] !== 'ai.run.read'
                    || !Array.isArray(claims.ns) || !claims.ns.includes('media.captions')) return json(401, { error: 'dedicated right-audience Media caption-read token required' });
                if (aiMode === 'forbidden') return json(403, { error: 'media.not_readable' });
                if (aiMode === 'not-found') return json(404, { error: 'not found' });
                if (aiMode === 'unauthorized') return json(401, { error: 'token.invalid' });
                if (call.authorizedObject !== body.object_id) return json(403, { error: 'object must match the Media-authorised object' });
                if (aiMode === 'down') return json(503, { error: 'down' });
                if (aiMode === 'missing') return json(200, { object_id: body.object_id, lang: body.lang, kind: 'captions', found: false, segments: [], langs: [] });
                if (aiMode === 'malformed') return json(200, { object_id: body.object_id, lang: body.lang, kind: 'captions', found: true });
                if (aiMode === 'malformed-no-found') return json(200, { object_id: body.object_id, lang: body.lang, kind: 'captions', segments: [] });
                if (aiMode === 'wrong-object') return json(200, { object_id: 'med_01K9WC28KB3AXPVD0C9W3E7Y6F', lang: body.lang, kind: 'captions', found: true, source_lang: 'en', segments: [] });
                if (aiMode === 'wrong-kind') return json(200, { object_id: body.object_id, lang: body.lang, kind: 'descriptions', found: true, source_lang: 'en', segments: [] });
                if (aiMode === 'no-lang') return json(200, { object_id: body.object_id, kind: 'captions', found: true, source_lang: 'en', segments: [] });
                if (aiMode === 'wrong-lang' || body.lang === 'xx') return json(200, { object_id: body.object_id, lang: 'fr', kind: 'captions', found: true, source_lang: 'en', segments: [] });
                if (aiMode === 'no-source-text') return json(200, { object_id: body.object_id, lang: body.lang, kind: 'captions', found: true, source_lang: 'en', segments: [{ from: 0.5, to: 1.5, translation: 'Hola mundo' }] });
                if (aiMode === 'oversized-bytes') {
                    // A valid, normal translation padded past the byte cap: without the cap this would return 200.
                    const prefix = JSON.stringify({
                        object_id: body.object_id, lang: body.lang, kind: 'captions', found: true, source_lang: 'en', segments: [
                            { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
                            { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
                        ],
                    }).slice(0, -1) + ',"padding":"';
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.on('error', () => { /* the client cancels after the cap */ });
                    const chunk = 'x'.repeat(256 * 1024);
                    let remaining = MAX_TRANSLATION_BYTES + 1024 * 1024;
                    const pump = () => {
                        if (res.destroyed) return;
                        while (remaining > 0 && !res.destroyed) {
                            const piece = remaining < chunk.length ? chunk.slice(0, remaining) : chunk;
                            remaining -= piece.length;
                            if (!res.write(piece)) { res.once('drain', pump); return; }
                            if (remaining > 0) { setImmediate(pump); return; }
                        }
                        if (!res.destroyed) res.write('"}');
                        if (!res.destroyed) res.end();
                    };
                    res.write(prefix);
                    pump();
                    return;
                }
                if (aiMode === 'oversized-segments') {
                    const segments = Array.from({ length: MAX_TRANSLATION_SEGMENTS + 1 }, (_, i) => ({
                        from: i / 2, to: i / 2 + 0.4, text: 'x', translation: 'y',
                    }));
                    return json(200, { object_id: body.object_id, lang: body.lang, kind: 'captions', found: true, source_lang: 'en', segments });
                }
                const override = translations.get(`${body.object_id}|${body.lang}`);
                if (override) return json(200, override);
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

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const recordings = require('../server/vod/recordings');
    const { createTranscriptService, defaultFetchTranslation, cleanLanguage, unavailable, MAX_TRANSLATION_BYTES, MAX_TRANSLATION_SEGMENTS } = require('../server/transcripts/service');
    const { createRoutes } = require('../server/transcripts/routes');
    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (o) => Number((await db.createVod({ app_id: 'live', title: o.title, duration_seconds: o.duration, visibility: o.visibility, user_id: 7 })).lastInsertRowid);
    const v1 = await mk({ title: 'Public VOD', duration: 20, visibility: 'public' });
    const v2 = await mk({ title: 'Second part', duration: 10, visibility: 'public' });
    const priv = await mk({ title: 'Private VOD', duration: 20, visibility: 'private' });
    const shared = await mk({ title: 'Shared VOD', duration: 20, visibility: 'public' });
    const vodObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${v1}`)).id;
    const v2Obj = (await model.getObjectByLegacyRef(`legacy:live:vod:${v2}`)).id;
    const privObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${priv}`)).id;
    const sharedObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${shared}`)).id;
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, privObj]);
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, sharedObj]);
    const ownerJson = JSON.stringify({ type: 'user', id: OWNER }), friendJson = JSON.stringify({ type: 'user', id: FRIEND });
    await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'people')`, [String(shared), ownerJson]);
    await db.run(`INSERT INTO share_members (service, kind, resource_id, subject, role, added_by, added_at) VALUES ('media','vod',?,?::jsonb,'viewer',?::jsonb,NOW())`, [String(shared), friendJson, ownerJson]);
    const clipFile = (name) => { const p = path.join(process.env.CLIPS_PATH, name); fs.writeFileSync(p, Buffer.alloc(32, 1)); return p; };
    const clipId = Number((await db.createClip({ app_id: 'live', vod_id: v1, title: 'Translated cut', file_path: clipFile('clip-tr.mp4'), start_time: 0, end_time: 3,
        duration_seconds: 3, visibility: 'public', status: 'ready' })).lastInsertRowid);
    const clipObj = (await model.getObjectByLegacyRef(`legacy:live:clip:${clipId}`)).id;

    // Owning app transcripts: exact source captions for each physical VOD (Media slices clip windows and joins parts).
    const transcripts = new Map();
    const defaultSegments = { segments: [
        { start: 0.5, end: 1.5, text: 'Hello world' }, { start: 2, end: 3, text: 'Second line' },
    ], events: [] };
    for (const id of [v1, v2, priv, shared]) transcripts.set(id, defaultSegments);
    transcripts.set(v2, { segments: [{ start: 0.5, end: 1.5, text: 'Part two' }], events: [] });
    const transcriptCalls = [];
    const fetchTranscriptsStub = async (appId, partIds) => {
        transcriptCalls.push({ appId, partIds });
        const out = {};
        for (const id of partIds) { const t = transcripts.get(Number(id)); if (t) out[id] = t; }
        return out;
    };

    const rec = await recordings.setParts('live', 'stream:9', [v1, v2], { title: 'Joined' });
    assert.ok(rec && rec.id);
    const recObj = rec.id;
    const recSegments = [
        { start: 0.5, end: 1.5, text: 'Hello world' }, { start: 2, end: 3, text: 'Second line' },
        { start: 20.5, end: 21.5, text: 'Part two' },
    ];
    translations.set(`${recObj}|es`, { object_id: recObj, lang: 'es', kind: 'captions', found: true, source_lang: 'en', segments: [
        { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
        { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
        { from: 20.5, to: 21.5, text: 'Part two', translation: 'Segunda parte' },
    ] });
    translations.set(`${clipObj}|es`, { object_id: clipObj, lang: 'es', kind: 'captions', found: true, source_lang: 'en', segments: [
        { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
        { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
    ] });

    const service = createTranscriptService({ fetchTranscripts: fetchTranscriptsStub });
    const app = express();
    app.use(express.json());
    app.use(createRoutes({ service }));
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
        { start_ms: 2000, end_ms: 3000, text: 'Segunda línea', speaker: null, source_text: 'Second line' },
    ]);
    assert.strictEqual(doc.text, 'Hola mundo Segunda línea');
    let call = aiCalls.at(-1);
    assert.deepStrictEqual(call.body, { object_id: vodObj, lang: 'es', kind: 'captions' });
    assert.strictEqual(call.claims.aud.includes('openvibe.ai'), true, 'the AI hop uses an openvibe.ai audience service token');
    assert.strictEqual(call.claims.sub, 'svc:media');
    assert.deepStrictEqual(call.claims.cap, ['ai.run.read'], 'the dedicated Media caption-read grant is used');
    assert.deepStrictEqual(call.claims.ns, ['media.captions'], 'the dedicated namespace is required');
    assert.strictEqual(call.authorizedObject, vodObj, 'the exact Media-authorised object rides to AI');
    assert.strictEqual(call.viewer, null, 'anonymous reads forward no viewer');

    // WebVTT / SRT representations, both path extensions and ?format.
    r = await get(`/v1/transcripts/${vodObj}/translations/es.vtt`);
    assert.strictEqual(r.status, 200, r.text);
    assert.match(r.type, /^text\/vtt/);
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

    // Missing stored track 404; wrong language/object/kind, missing language, missing source revision and AI outage 503.
    aiMode = 'missing';
    r = await get(`/v1/transcripts/${vodObj}/translations/fr`);
    assert.strictEqual(r.status, 404, r.text);
    // A malformed upstream success is an unavailable translation source (503), never a missing track (404).
    for (const mode of ['malformed', 'malformed-no-found']) {
        aiMode = mode;
        r = await get(`/v1/transcripts/${vodObj}/translations/es`);
        assert.strictEqual(r.status, 503, `${mode}: ${r.status} ${r.text}`);
        assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable');
    }
    aiMode = 'wrong-lang';
    r = await get(`/v1/transcripts/${vodObj}/translations/xx`);
    assert.strictEqual(r.status, 503, r.text);
    assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable');
    // Oversized AI answers (bytes over the read cap, or too many segments) are bounded 503s, never full reads/iteration.
    for (const mode of ['oversized-bytes', 'oversized-segments']) {
        aiMode = mode;
        r = await get(`/v1/transcripts/${vodObj}/translations/es`);
        assert.strictEqual(r.status, 503, `${mode}: ${r.status} ${r.text}`);
        assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable', `${mode} is an unavailable translation source`);
    }
    for (const mode of ['wrong-object', 'wrong-kind', 'no-lang']) {
        aiMode = mode;
        r = await get(`/v1/transcripts/${vodObj}/translations/es`);
        assert.strictEqual(r.status, 503, `${mode}: ${r.status} ${r.text}`);
    }
    aiMode = 'no-source-text';
    r = await get(`/v1/transcripts/${vodObj}/translations/es`);
    assert.strictEqual(r.status, 404, `missing source revision: ${r.status} ${r.text}`);
    for (const mode of ['down', 'forbidden', 'not-found', 'unauthorized']) {
        aiMode = mode;
        r = await get(`/v1/transcripts/${vodObj}/translations/es`);
        assert.strictEqual(r.status, 503, `${mode}: ${r.status} ${r.text}`);
        assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable', `${mode} is an unavailable translation source, not a missing track`);
    }
    aiMode = 'ok';

    // Real owner, listed invitee and stranger credentials through Media's real auth: each verified viewer rides to
    // AI with the service token (never as the caller's raw Media person token).
    r = await get(`/v1/transcripts/${privObj}/translations/es`, { Authorization: `Bearer ${OWNER_JWT}` });
    assert.strictEqual(r.status, 200, r.text);
    call = aiCalls.at(-1);
    assert.strictEqual(call.viewer, OWNER, 'the verified owner rides to AI');
    assert.notStrictEqual(call.auth, `Bearer ${OWNER_JWT}`, 'the Media-audience person token is never forwarded to AI');
    assert.strictEqual(call.claims.aud.includes('openvibe.ai'), true);
    r = await get(`/v1/transcripts/${sharedObj}/translations/es`, { Authorization: `Bearer ${FRIEND_JWT}` });
    assert.strictEqual(r.status, 200, r.text);
    call = aiCalls.at(-1);
    assert.strictEqual(call.viewer, FRIEND, 'the verified listed invitee rides to AI');
    const beforeStranger = aiCalls.length;
    r = await get(`/v1/transcripts/${sharedObj}/translations/es`, { Authorization: `Bearer ${STRANGER_JWT}` });
    assert.strictEqual(r.status, 404, 'a stranger is refused before AI');
    assert.strictEqual(aiCalls.length, beforeStranger, 'a refused viewer never queries AI');
    // Service caller with explicit viewer delegation keeps both scopes and forwards the same verified viewer.
    r = await get(`/v1/transcripts/${privObj}/translations/es`, { Authorization: `Bearer ${LIVE_SERVICE}`, 'X-OV-Viewer-Subject': OWNER });
    assert.strictEqual(r.status, 200, r.text);
    call = aiCalls.at(-1);
    assert.strictEqual(call.viewer, OWNER, 'a service-delegated owner survives the AI hop');
    r = await get(`/v1/transcripts/${sharedObj}/translations/es`, { Authorization: `Bearer ${LIVE_SERVICE}`, 'X-OV-Viewer-Subject': FRIEND });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(aiCalls.at(-1).viewer, FRIEND, 'a service-delegated invitee survives the AI hop');
    r = await get(`/v1/transcripts/${privObj}/translations/es`, { Authorization: `Bearer ${LIVE_SERVICE}` });
    assert.strictEqual(r.status, 404, 'a service token without viewer delegation cannot read private');

    // Revision binding: a clip trim keeps its object id; a stored pre-trim translation is suppressed until its
    // captured source segments match the current authorised source plan again.
    r = await get(`/v1/transcripts/${clipObj}/translations/es`);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(JSON.parse(r.text).segments[1].text, 'Segunda línea');
    await model.withObject('clip', clipId, async () => await db.run('UPDATE clips SET start_time = ?, end_time = ?, duration_seconds = ? WHERE id = ?', [1, 3, 2, clipId]));
    translations.set(`${clipObj}|es`, { object_id: clipObj, lang: 'es', kind: 'captions', found: true, source_lang: 'en', segments: [
        { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
        { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
    ] });
    r = await get(`/v1/transcripts/${clipObj}/translations/es`);
    assert.strictEqual(r.status, 404, 'a pre-trim translation cannot return words from the old window');

    // Joined recording: a part change suppresses a translation captured from the old parts plan. Reading a joined
    // caption/transcript must be side-effect-free: no HLS discovery/CMAF queue work is attempted by the plan read.
    {
        const hlsModule = require('../server/objects/hls');
        const originalDiscoveryForObject = hlsModule.discoveryForObject;
        let discoveryCalls = 0;
        hlsModule.discoveryForObject = async (...args) => { discoveryCalls++; return originalDiscoveryForObject(...args); };
        try {
            r = await get(`/v1/transcripts/${recObj}`);
            assert.strictEqual(r.status, 200, r.text);
            r = await get(`/v1/transcripts/${recObj}/translations/es`);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(discoveryCalls, 0, 'joined-caption reads do not run HLS discovery or queue CMAF work');
        } finally { hlsModule.discoveryForObject = originalDiscoveryForObject; }
    }
    const beforeJoin = aiCalls.length;
    const v3 = await mk({ title: 'Replacement part', duration: 6, visibility: 'public' });
    transcripts.set(v3, { segments: [{ start: 0.5, end: 1.5, text: 'Replacement words' }], events: [] });
    await recordings.setParts('live', 'stream:9', [v1, v3], { title: 'Joined' });
    r = await get(`/v1/transcripts/${recObj}/translations/es`);
    assert.strictEqual(r.status, 404, 'a joined-part change suppresses the old translation');
    assert.strictEqual(aiCalls.length, beforeJoin + 1);

    // Real joined recording part with an exact 9.98 s timeline span while the legacy VOD row stores 10 s:
    // the re-read plan compares each against its own clock, so neither transcripts nor translations 404.
    {
        const rounded = await mk({ title: 'Rounded part', duration: 10, visibility: 'public' });
        const roundedObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${rounded}`)).id;
        transcripts.set(rounded, defaultSegments);
        await db.run(`INSERT INTO media_timeline (object_id, rendition, seq, name, start_ms, end_ms, key, byte_length, sha256)
            VALUES (?, 'source', 1, 'part-1.m4s', 0, 9980, 'fixture-key', 1, ?)`, [roundedObj, 'a'.repeat(64)]);
        const roundedRec = await recordings.setParts('live', 'stream:round', [rounded, v2], { title: 'Rounded join' });
        translations.set(`${roundedRec.id}|es`, { object_id: roundedRec.id, lang: 'es', kind: 'captions', found: true, source_lang: 'en', segments: [
            { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
            { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
            { from: 10.48, to: 11.48, text: 'Part two', translation: 'Segunda parte' },
        ] });
        r = await get(`/v1/transcripts/${roundedRec.id}`);
        assert.strictEqual(r.status, 200, `rounded joined transcript: ${r.status} ${r.text}`);
        const joinedDoc = JSON.parse(r.text);
        assert.deepStrictEqual([joinedDoc.duration_ms, joinedDoc.segments[0].start_ms], [19980, 500]);
        assert.deepStrictEqual(joinedDoc.segments.at(-1), { start_ms: 10480, end_ms: 11480, text: 'Part two', speaker: null });
        r = await get(`/v1/transcripts/${roundedRec.id}/translations/es`);
        assert.strictEqual(r.status, 200, `rounded joined translation: ${r.status} ${r.text}`);
        const tr = JSON.parse(r.text);
        assert.deepStrictEqual([tr.duration_ms, tr.segments.length, tr.segments.at(-1).text], [19980, 3, 'Segunda parte']);
    }

    // A part row changed while AI answered: re-read part metadata must still match the authorised plan.    // A part row changed while AI answered: re-read part metadata must still match the authorised plan.
    {
        const raceService = createTranscriptService({
            fetchTranscripts: fetchTranscriptsStub,
            fetchTranslation: async (objectId, lang) => {
                await db.run('UPDATE vods SET duration_seconds = ? WHERE id = ?', [99, v1]);
                return { object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: [
                    { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
                ] };
            },
        });
        await assert.rejects(() => raceService.translation(vodObj, 'es', { type: 'anonymous' }), (e) => e.status === 404,
            'a part row changed during the AI read is refused');
    }

    // A withdrawal while AI is answering denies the stale answer like a missing object.
    {
        const raceVod = await mk({ title: 'Race VOD', duration: 20, visibility: 'public' });
        transcripts.set(raceVod, defaultSegments);
        const raceObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${raceVod}`)).id;
        const race = createTranscriptService({
            fetchTranscripts: fetchTranscriptsStub,
            fetchTranslation: async (objectId, lang) => {
                await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(raceVod), ownerJson]);
                return { object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: [
                    { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
                    { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
                ] };
            },
        });
        await assert.rejects(() => race.translation(raceObj, 'es', { type: 'anonymous' }), (e) => e.status === 404);
    }

    // A verified invitee whose list membership is removed while AI answers gets no track either.
    {
        const revoke = createTranscriptService({
            fetchTranscripts: fetchTranscriptsStub,
            fetchTranslation: async (objectId, lang) => {
                await db.run("DELETE FROM share_members WHERE service = 'media' AND kind = 'vod' AND resource_id = ? AND subject = ?::jsonb", [String(shared), friendJson]);
                return { object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: [
                    { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
                    { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
                ] };
            },
        });
        await assert.rejects(() => revoke.translation(sharedObj, 'es', { type: 'user', subject: FRIEND, key: FRIEND }), (e) => e.status === 404,
            'a revoked invitee receives no returned track');
    }

    // Owner-only reads (the MCP tool's advertised scope): ordinary reader access to a public object is not ownership,
    // ownership is rechecked after the read, and the source ACLs still apply even to the owner.
    {
        const ownVod = await mk({ title: 'Owned public VOD', duration: 20, visibility: 'public' });
        transcripts.set(ownVod, defaultSegments);
        const ownObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${ownVod}`)).id;
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, ownObj]);
        const ownerTranslate = async (objectId, lang) => ({ object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: [
            { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
            { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
        ] });
        const ownerService = createTranscriptService({ fetchTranscripts: fetchTranscriptsStub, fetchTranslation: ownerTranslate });
        const ownerPrincipal = { type: 'user', subject: OWNER, key: OWNER };
        const friendPrincipal = { type: 'user', subject: FRIEND, key: FRIEND };
        const ownedDoc = await ownerService.translation(ownObj, 'es', ownerPrincipal, { ownerOnly: true });
        assert.strictEqual(ownedDoc.text, 'Hola mundo Segunda línea', 'the owner reads their own public object with ownerOnly');
        assert.strictEqual((await ownerService.translation(ownObj, 'es', friendPrincipal)).text, 'Hola mundo Segunda línea', 'without ownerOnly the REST sender keeps ordinary public reader access');
        await assert.rejects(() => ownerService.translation(ownObj, 'es', friendPrincipal, { ownerOnly: true }), (e) => e.status === 404, 'an ordinary reader of a public object is not its owner');
        await assert.rejects(() => ownerService.translation(ownObj, 'es', { type: 'anonymous' }, { ownerOnly: true }), (e) => e.status === 404, 'anonymous public reads are not ownership');
        // Ownership transferred while the AI read answered: post-read recheck denies the stale track.
        const ownerRace = createTranscriptService({
            fetchTranscripts: fetchTranscriptsStub,
            fetchTranslation: async (objectId, lang) => {
                await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [FRIEND, ownObj]);
                return ownerTranslate(objectId, lang);
            },
        });
        await assert.rejects(() => ownerRace.translation(ownObj, 'es', ownerPrincipal, { ownerOnly: true }), (e) => e.status === 404, 'ownership changed during the read is refused');
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, ownObj]);
        // Source ACLs still apply to the owner: a clip whose exact source is privately shared elsewhere stays denied.
        const sourceVod = await mk({ title: 'Owned clip source', duration: 20, visibility: 'public' });
        transcripts.set(sourceVod, defaultSegments);
        const sourceObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${sourceVod}`)).id;
        const ownedClipId = Number((await db.createClip({ app_id: 'live', vod_id: sourceVod, title: 'Owned clip', file_path: clipFile('clip-owned.mp4'), start_time: 0, end_time: 3, duration_seconds: 3, visibility: 'public', status: 'ready' })).lastInsertRowid);
        const ownedClipObj = (await model.getObjectByLegacyRef(`legacy:live:clip:${ownedClipId}`)).id;
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, ownedClipObj]);
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [STRANGER, sourceObj]);
        await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(sourceVod), JSON.stringify({ type: 'user', id: STRANGER })]);
        await assert.rejects(() => ownerService.translation(ownedClipObj, 'es', ownerPrincipal, { ownerOnly: true }), (e) => e.status === 404, 'source ACL still applies to the clip owner');
        // Arrays are refused at the service boundary too (no String coercion).
        await assert.rejects(() => ownerService.translation(ownObj, ['es'], ownerPrincipal, { ownerOnly: true }), (e) => e.status === 400, 'array language is refused');
        await assert.rejects(() => ownerService.translation([ownObj], 'es', ownerPrincipal, { ownerOnly: true }), (e) => e.status === 404, 'array object id is refused');
        assert.strictEqual(cleanLanguage('pt-BR'), 'pt-BR');
        assert.strictEqual(cleanLanguage(['es']), null, 'cleanLanguage refuses arrays');
        assert.strictEqual(cleanLanguage('de-CH-1901-biske-1994'), null, 'longer BCP47 tags AI cleanLang refuses are refused by Media too');
    }

    // Both MCP translation tools on the real transcript service and object model: a refusal by the service is never
    // reinterpreted through a raw owner lookup. A ready sandbox object bearing the caller's subject and a clip whose
    // source is denied answer exactly like an absent id; only the service's authorized track miss (no stored track,
    // or one bound to an older source revision) is "missing track", and the owner-only tool still refuses it when
    // ownership moved during the read.
    {
        const { createTranscriptTranslateTool } = require('../server/broadcasts/transcript-tool');
        const { createTranscriptTranslationTool } = require('../server/transcripts/mcp-tool');
        const NO_TRACK = 'No translated captions are stored for this media in that language yet';
        const NOT_FOUND = '404 Media object not found';
        let toolMode = 'missing';
        let duringRead = null;
        const toolService = createTranscriptService({
            fetchTranscripts: fetchTranscriptsStub,
            fetchTranslation: async (objectId, lang) => {
                if (duringRead) await duringRead();
                if (toolMode === 'down') throw unavailable('The translation source is unavailable');
                if (toolMode === 'missing') return { object_id: objectId, lang, kind: 'captions', found: false, segments: [] };
                return { object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: [
                    { from: 0.5, to: 1.5, text: 'Older wording', translation: 'Palabras viejas' },
                ] };
            },
        });
        const translate = createTranscriptTranslateTool({ transcript: toolService, objects: model });
        const translation = createTranscriptTranslationTool({ transcript: toolService, objects: model });
        const both = async (objectId, actor) => {
            const out = [];
            for (const [tool, args] of [[translate, { object_id: objectId, language: 'es' }], [translation, { object_id: objectId, lang: 'es' }]]) {
                try { await tool.run(args, { actor }); out.push('served'); } catch (err) { out.push(`${err.status} ${err.mcpMessage}`); }
            }
            return out;
        };

        const mine = await mk({ title: 'Owned, no Spanish track', duration: 20, visibility: 'public' });
        transcripts.set(mine, defaultSegments);
        const mineObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${mine}`)).id;
        await db.run("UPDATE media_objects SET owner_subject = ?, lifecycle_status = 'ready' WHERE id = ?", [OWNER, mineObj]);

        const sandboxApp = (await db.ensureProjectTenant('prj_01TESTTRANSLATETOOLSBX0001', 'sandbox', 1e8)).app_id;
        const sbx = Number((await db.createVod({ app_id: sandboxApp, title: 'Sandbox VOD', duration_seconds: 20, visibility: 'public', user_id: 7 })).lastInsertRowid);
        transcripts.set(sbx, defaultSegments);
        const sbxRow = await model.getObjectByLegacyRef(`legacy:${sandboxApp}:vod:${sbx}`);
        await db.run("UPDATE media_objects SET owner_subject = ?, lifecycle_status = 'ready' WHERE id = ?", [OWNER, sbxRow.id]);
        const sbxNow = await model.getObject(sbxRow.id);
        assert.deepStrictEqual([sbxNow.owner_subject, sbxNow.lifecycle_status], [OWNER, 'ready'], 'a ready sandbox object bearing the caller subject');

        const deniedSource = await mk({ title: 'Denied clip source', duration: 20, visibility: 'public' });
        transcripts.set(deniedSource, defaultSegments);
        const deniedSourceObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${deniedSource}`)).id;
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [STRANGER, deniedSourceObj]);
        await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(deniedSource), JSON.stringify({ type: 'user', id: STRANGER })]);
        const deniedClip = Number((await db.createClip({ app_id: 'live', vod_id: deniedSource, title: 'Clip of a denied source', file_path: clipFile('clip-denied-tool.mp4'), start_time: 0, end_time: 3, duration_seconds: 3, visibility: 'public', status: 'ready' })).lastInsertRowid);
        const deniedClipObj = (await model.getObjectByLegacyRef(`legacy:live:clip:${deniedClip}`)).id;
        await db.run("UPDATE media_objects SET owner_subject = ?, lifecycle_status = 'ready' WHERE id = ?", [OWNER, deniedClipObj]);

        const absent = 'med_01K9WC28KB3AXPVD0C9W3E7Y6G';
        for (const mode of ['missing', 'stale']) {
            toolMode = mode;
            assert.deepStrictEqual(await both(absent, OWNER), [NOT_FOUND, NOT_FOUND], `${mode}: an absent id`);
            assert.deepStrictEqual(await both(sbxRow.id, OWNER), [NOT_FOUND, NOT_FOUND],
                `${mode}: the caller's own sandbox object answers exactly like an absent id`);
            assert.deepStrictEqual(await both(deniedClipObj, OWNER), [NOT_FOUND, NOT_FOUND],
                `${mode}: the caller's clip of a denied source answers exactly like an absent id`);
            assert.deepStrictEqual(await both(mineObj, OWNER), [`404 ${NO_TRACK}`, `404 ${NO_TRACK}`],
                `${mode}: the owner's readable media with no current track is told the track is missing`);
        }
        // An ordinary reader of the public object: the owner-only tool refuses them; the reader tool, whose service
        // read authorized them, may say the track is missing (they can already read that object's transcript).
        toolMode = 'missing';
        assert.deepStrictEqual(await both(mineObj, STRANGER), [NOT_FOUND, `404 ${NO_TRACK}`]);
        // Made private while AI answered: the reader is refused after the read, never told "missing track".
        const setVisibility = async (v) => {
            await db.run('UPDATE vods SET visibility = ?, is_public = ? WHERE id = ?', [v, v === 'public' ? 1 : 0, mine]);
            await db.run('UPDATE media_objects SET visibility = ? WHERE id = ?', [v, mineObj]);
        };
        duringRead = () => setVisibility('private');
        assert.deepStrictEqual(await both(mineObj, STRANGER), [NOT_FOUND, NOT_FOUND]);
        duringRead = null;
        await setVisibility('public');
        // Ownership moved while AI answered "no track": the owner-only tool says not found, not "missing track".
        duringRead = async () => { await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [FRIEND, mineObj]); };
        assert.deepStrictEqual((await both(mineObj, OWNER))[0], NOT_FOUND);
        duringRead = null;
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, mineObj]);
        // A failed translation read is unavailable, never a missing track.
        toolMode = 'down';
        assert.deepStrictEqual(await both(mineObj, OWNER), ['503 Translated captions are unavailable', '503 Verified broadcast data is unavailable']);
        toolMode = 'missing';
    }

    // A source read that fails during withdrawal rechecks visibility before answering: withdrawn source → 404,
    // transient failure with access and plan intact → 503.
    {
        const goodTranslation = async (objectId, lang) => ({ object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: [
            { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
            { from: 2, to: 3, text: 'Second line', translation: 'Segunda línea' },
        ] });
        const failVod = await mk({ title: 'Failure recheck withdrawn source', duration: 20, visibility: 'public' });
        transcripts.set(failVod, defaultSegments);
        const failObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${failVod}`)).id;
        const withdrawnSource = createTranscriptService({
            fetchTranslation: goodTranslation,
            fetchTranscripts: async () => {
                await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(failVod), ownerJson]);
                throw unavailable();
            },
        });
        await assert.rejects(() => withdrawnSource.translation(failObj, 'es', { type: 'anonymous' }), (e) => e.status === 404, 'a source withdrawn during a failed source read is 404, not 503');
        const transientVod = await mk({ title: 'Failure recheck transient source', duration: 20, visibility: 'public' });
        transcripts.set(transientVod, defaultSegments);
        const transientObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${transientVod}`)).id;
        const transientSource = createTranscriptService({
            fetchTranslation: goodTranslation,
            fetchTranscripts: async () => { throw unavailable(); },
        });
        await assert.rejects(() => transientSource.translation(transientObj, 'es', { type: 'anonymous' }), (e) => e.status === 503 && e.code === 'transcript.unavailable', 'a transient source failure with access intact stays 503');
        const aiVod = await mk({ title: 'Failure recheck withdrawn AI', duration: 20, visibility: 'public' });
        transcripts.set(aiVod, defaultSegments);
        const aiObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${aiVod}`)).id;
        const withdrawnAi = createTranscriptService({
            fetchTranscripts: fetchTranscriptsStub,
            fetchTranslation: async () => {
                await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(aiVod), ownerJson]);
                throw unavailable();
            },
        });
        await assert.rejects(() => withdrawnAi.translation(aiObj, 'es', { type: 'anonymous' }), (e) => e.status === 404, 'an object withdrawn during a failed AI read is 404, not 503');
        const getVod = await mk({ title: 'Failure recheck withdrawn GET', duration: 20, visibility: 'public' });
        transcripts.set(getVod, defaultSegments);
        const getObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${getVod}`)).id;
        const withdrawnGet = createTranscriptService({
            fetchTranscripts: async () => {
                await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(getVod), ownerJson]);
                throw unavailable();
            },
        });
        await assert.rejects(() => withdrawnGet.get(getObj, { type: 'anonymous' }), (e) => e.status === 404, 'GET transcript rechecks a withdrawn source on read failure');
    }

    // The service also caps translation segment lists before iterating/building response text (defence for injected providers).
    {
        let segmentReads = 0;
        const huge = new Array(MAX_TRANSLATION_SEGMENTS + 1);
        Object.defineProperty(huge, 0, { get() { segmentReads++; return { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' }; } });
        const cappedService = createTranscriptService({
            fetchTranscripts: fetchTranscriptsStub,
            fetchTranslation: async (objectId, lang) => ({ object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: huge }),
        });
        await assert.rejects(() => cappedService.translation(vodObj, 'es', { type: 'anonymous' }),
            (e) => e.status === 503 && e.code === 'transcript.unavailable', 'an oversized translation segment list is unavailable');
        assert.strictEqual(segmentReads, 0, 'an oversized translation segment list is refused before iterating its entries');
    }

    // Injected unavailable source maps to 503 on the route.
    {
        const downService = createTranscriptService({
            fetchTranscripts: fetchTranscriptsStub,
            fetchTranslation: async () => { throw unavailable(); },
        });
        const app2 = express();
        app2.use(express.json());
        app2.use(createRoutes({ service: downService }));
        const s2 = http.createServer(app2).listen(0);
        if (!s2.listening) await new Promise((ok) => s2.once('listening', ok));
        try {
            const r2 = await fetch(`http://127.0.0.1:${s2.address().port}/v1/transcripts/${vodObj}/translations/es`);
            assert.strictEqual(r2.status, 503);
            assert.strictEqual((await r2.json()).code, 'transcript.unavailable');
        } finally { await new Promise((ok) => s2.close(ok)); }
    }

    // defaultFetchTranslation bounds bytes before parsing across streamed Response bodies and plain test fakes.
    {
        const realFetch = globalThis.fetch;
        const okBody = { object_id: vodObj, lang: 'es', kind: 'captions', found: true, source_lang: 'en', segments: [] };
        const text = JSON.stringify(okBody);
        const fakeReader = () => {
            let sent = false;
            return { async read() {
                if (sent) return { done: true, value: undefined };
                sent = true;
                return { done: false, value: Buffer.from(text) };
            }, cancel() {} };
        };
        try {
            const fakes = [
                { ok: true, json: async () => okBody },
                { ok: true, text: async () => text },
                { ok: true, headers: new Headers(), body: { getReader: fakeReader } },
            ];
            for (const fake of fakes) {
                globalThis.fetch = async () => fake;
                const body = await defaultFetchTranslation(vodObj, 'es', { viewer: null });
                assert.deepStrictEqual(body, okBody);
            }
            let reads = 0, cancelled = false;
            const chunk = Buffer.alloc(256 * 1024, 120);
            const totalChunks = Math.ceil((MAX_TRANSLATION_BYTES + 2 * chunk.length) / chunk.length);
            globalThis.fetch = async () => ({ ok: true, headers: new Headers(), body: { getReader: () => ({
                async read() { if (reads >= totalChunks) return { done: true, value: undefined }; reads++; return { done: false, value: chunk }; },
                cancel() { cancelled = true; },
            }) } });
            await assert.rejects(() => defaultFetchTranslation(vodObj, 'es', { viewer: null }),
                (e) => e.status === 503 && e.code === 'transcript.unavailable', 'an oversized streamed answer is unavailable');
            assert.strictEqual(cancelled, true, 'an oversized stream cancels its reader');
            assert.ok(reads < totalChunks, 'an oversized stream stops reading at the cap');
            globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify({ ...okBody, padding: 'x'.repeat(MAX_TRANSLATION_BYTES + 1) }) });
            await assert.rejects(() => defaultFetchTranslation(vodObj, 'es', { viewer: null }),
                (e) => e.status === 503 && e.code === 'transcript.unavailable', 'an oversized text() response is unavailable');
            globalThis.fetch = async () => ({ ok: true, json: async () => ({ ...okBody, segments: new Array(MAX_TRANSLATION_SEGMENTS + 1).fill({ from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' }) }) });
            await assert.rejects(() => defaultFetchTranslation(vodObj, 'es', { viewer: null }),
                (e) => e.status === 503 && e.code === 'transcript.unavailable', 'a json()-only fake with too many segments is unavailable');
        } finally { globalThis.fetch = realFetch; }
    }

    // The MCP translation tool's original-source read shares one byte and row budget across its up to four Live
    // caption batches, refuses oversized source answers before spreading/iterating them, and stays a retryable 503.
    {
        const liveFrames = require('../server/thumbnails/live-frame-service');
        const { defaultFetchTranscripts } = require('../server/transcripts/service');
        const { createTranscriptTranslateTool } = require('../server/broadcasts/transcript-tool');
        const origLiveUrl = liveFrames.APP_INTERNAL_URLS.live;
        let srcMode = 'rows';
        let srcCalls = 0;
        const srcServer = http.createServer((req, res) => {
            srcCalls++;
            const u = new URL(req.url, 'http://upstream.test');
            const ids = String(u.searchParams.get('ids') || '').split(',').filter(Boolean);
            if (srcMode === 'rows') {
                const segments = Array.from({ length: MAX_TRANSLATION_SEGMENTS + 1 }, (_, i) => ({ start: i / 1000, end: i / 1000 + 0.4, text: 'x' }));
                res.writeHead(200, { 'content-type': 'application/json' });
                return res.end(JSON.stringify({ transcripts: { [ids[0]]: { object_id: 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV', segments, events: [] } } }));
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.on('error', () => { /* the client cancels past the cap */ });
            res.write('{"transcripts":{"1":{"object_id":"med_01ARZ3NDEKTSV4RRFFQ69G5FAV","segments":[],"events":[],"padding":"');
            const chunk = 'x'.repeat(256 * 1024);
            let remaining = MAX_TRANSLATION_BYTES + 2 * chunk.length;
            const pump = () => {
                if (res.destroyed) return;
                while (remaining > 0 && !res.destroyed) {
                    const piece = remaining < chunk.length ? chunk.slice(0, remaining) : chunk;
                    remaining -= piece.length;
                    if (!res.write(piece)) { res.once('drain', pump); return; }
                }
                if (!res.destroyed) res.end('"}}');
            };
            pump();
        });
        await new Promise((ok) => srcServer.listen(0, '127.0.0.1', ok));
        liveFrames.APP_INTERNAL_URLS.live = `http://127.0.0.1:${srcServer.address().port}`;
        try {
            const srcVod = await mk({ title: 'MCP oversized original source', duration: 20, visibility: 'public' });
            const srcObj = (await model.getObjectByLegacyRef(`legacy:live:vod:${srcVod}`)).id;
            await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, srcObj]);
            const sourceService = createTranscriptService({
                fetchTranscripts: defaultFetchTranscripts,
                fetchTranslation: async (objectId, lang) => ({ object_id: objectId, lang, kind: 'captions', found: true, source_lang: 'en', segments: [
                    { from: 0.5, to: 1.5, text: 'Hello world', translation: 'Hola mundo' },
                ] }),
            });
            const tool = createTranscriptTranslateTool({ transcript: sourceService, objects: { getObject: async (id) => ({ id, owner_subject: OWNER, lifecycle_status: 'ready' }) } });
            for (const mode of ['rows', 'bytes']) {
                srcMode = mode;
                srcCalls = 0;
                await assert.rejects(() => tool.run({ object_id: srcObj, language: 'es' }, { actor: OWNER, authorization: 'Bearer owner-token' }),
                    (e) => e.status === 503 && e.mcpMessage === 'Translated captions are unavailable', `${mode}: oversized original source is unavailable through the MCP call`);
                assert.strictEqual(srcCalls, 1, `${mode}: the MCP call reached the source batch read`);
            }
        } finally {
            liveFrames.APP_INTERNAL_URLS.live = origLiveUrl;
            await new Promise((ok) => srcServer.close(ok));
        }

        const realFetch = globalThis.fetch;
        const origLiveUrl2 = liveFrames.APP_INTERNAL_URLS.live;
        liveFrames.APP_INTERNAL_URLS.live = 'http://live.test';
        try {
            // A streamed original-source answer aborts at the byte cap and cancels its reader.
            let cancelled = false, reads = 0;
            const chunk = Buffer.alloc(256 * 1024, 120);
            const totalChunks = Math.ceil((MAX_TRANSLATION_BYTES + 2 * chunk.length) / chunk.length);
            globalThis.fetch = async () => ({ ok: true, headers: new Headers(), body: { getReader: () => ({
                async read() { if (reads >= totalChunks) return { done: true, value: undefined }; reads++; return { done: false, value: chunk }; },
                cancel() { cancelled = true; },
            }) } });
            await assert.rejects(() => defaultFetchTranscripts('live', [11]),
                (e) => e.status === 503 && e.code === 'transcript.unavailable', 'oversized streamed source bytes are unavailable');
            assert.strictEqual(cancelled, true, 'an oversized source stream cancels its reader');
            assert.ok(reads < totalChunks, 'an oversized source stream stops reading at the cap');

            // Two batches each under the cap still share one total budget, and oversized row arrays are refused
            // from their length alone (never iterated/spread).
            let calls = 0;
            const padded = '{"transcripts":{},"padding":"' + 'x'.repeat(Math.floor(MAX_TRANSLATION_BYTES * 0.75)) + '"}';
            globalThis.fetch = async () => {
                calls++;
                return { ok: true, text: async () => padded };
            };
            await assert.rejects(() => defaultFetchTranscripts('live', Array.from({ length: 51 }, (_, i) => i + 1)),
                (e) => e.status === 503 && e.code === 'transcript.unavailable', 'batches share one total byte budget');
            assert.strictEqual(calls, 2, 'the second batch is refused when the first used 75% of the byte budget');
            calls = 0;
            let segmentReads = 0;
            const hugeRows = new Array(MAX_TRANSLATION_SEGMENTS + 1);
            Object.defineProperty(hugeRows, 0, { get() { segmentReads++; return { start: 0, end: 1, text: 'x' }; } });
            globalThis.fetch = async () => {
                calls++;
                const segments = calls === 1 ? hugeRows : new Array(1).fill({ start: 0, end: 1, text: 'x' });
                return { ok: true, json: async () => ({ transcripts: { 1: { object_id: 'med_x', segments, events: [] } } }) };
            };
            await assert.rejects(() => defaultFetchTranscripts('live', [1, 2]),
                (e) => e.status === 503 && e.code === 'transcript.unavailable', 'rows are refused from array lengths before spreading');
            assert.strictEqual(segmentReads, 0, 'oversized original-source rows are never iterated');
            assert.strictEqual(calls, 1, 'the oversized first batch fails before later batches are fetched');

            // Live's four-batch 200-part read stays within the shared row budget for normal sized parts.
            calls = 0;
            const ids200 = Array.from({ length: 200 }, (_, i) => 3000 + i);
            globalThis.fetch = async (url) => {
                calls++;
                const ids = String(new URL(String(url)).searchParams.get('ids') || '').split(',').filter(Boolean);
                const transcripts = {};
                for (const id of ids) transcripts[id] = { object_id: 'med_x', segments: [{ start: 0, end: 0.5, text: 'ok' }], events: [] };
                return { ok: true, json: async () => ({ transcripts }) };
            };
            const merged = await defaultFetchTranscripts('live', ids200);
            assert.strictEqual(Object.keys(merged).length, 200, 'four batches of normal 50-part transcripts still merge');
            assert.strictEqual(calls, 4, '200 parts still take four batches');
        } finally {
            globalThis.fetch = realFetch;
            liveFrames.APP_INTERNAL_URLS.live = origLiveUrl2;
        }
    }

    assert.strictEqual(typeof defaultFetchTranslation, 'function');

    assert.ok(transcriptCalls.length > 0);
    await new Promise((ok) => server.close(ok));
    await new Promise((ok) => ai.close(ok));
    await new Promise((ok) => jwks.close(ok));
    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('transcript-translations: JSON/VTT/SRT, access with real owner/invitee/delegated credentials, revision binding, AI internal contract, missing/unavailable outcomes');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
