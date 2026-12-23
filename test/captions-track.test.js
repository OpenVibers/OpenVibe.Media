'use strict';
/**
 * Captions on the watch page (M31): Media serves AI's stored caption tracks (source +
 * translations) as same-origin WebVTT at /v/:id/captions.vtt?lang=xx, and the watch page
 * emits <track kind="subtitles"> only for languages AI reports. AI is stubbed in-process
 * (the real read is tested in OpenVibe.AI test/audio-lines.test.js): every answer is
 * private/no-store, a private item's track needs the owner's verified session forwarded
 * to AI, and no
 * stored track answers the same 404 as a missing media id.
 *
 *   node test/captions-track.test.js   (suite: pg-preload)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-cap-'));
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.VOD_PATH = path.join(tmp, 'vods');
    process.env.CLIPS_PATH = path.join(tmp, 'clips');
    process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';

    // Real auth (follow-up to 07:29): request sessions are REAL RS256 JWTs verified by the
    // REAL attachViewer against a stub Network JWKS -- no fake middleware seam. The keys
    // client loads from OV_NETWORK_URL, so the stub must listen before server modules load.
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const OWNER_SUB = 'usr_' + 'C'.repeat(26);
    const FRIEND_SUB = 'usr_' + 'B'.repeat(26);
    const jwksDoc = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'captions-test-1', alg: 'RS256', use: 'sig' }] };
    const jwksServer = http.createServer((req, res) => {
        if (String(req.url).includes('/api/.well-known/jwks')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(jwksDoc)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => jwksServer.listen(0, '127.0.0.1', r));
    const NETWORK_ORIGIN = `http://127.0.0.1:${jwksServer.address().port}`;
    process.env.OV_NETWORK_URL = NETWORK_ORIGIN;
    const b64u = (x) => Buffer.from(x).toString('base64url');
    const mint = (sub, subjectId) => {
        const now = Math.floor(Date.now() / 1000);
        const claims = { sub, iss: NETWORK_ORIGIN, iat: now, exp: now + 3600 };
        if (subjectId) claims.subject_id = subjectId;   // Network's canonical owner id (08:09)
        const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'captions-test-1' }))}.${b64u(JSON.stringify(claims))}`;
        return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
    };
    const OWNER_JWT = mint('usr_' + 'D'.repeat(26), OWNER_SUB);
    const FRIEND_JWT = mint('usr_' + 'E'.repeat(26), FRIEND_SUB);

    // ── AI stub: token endpoint + the captions read over a track store ──
    const tracks = new Map();      // "med_x|es" → { segments, source_lang }
    const descSources = new Map(); // object_id → language the descriptions are stored in (06:36)
    const descRevs = new Map();    // object_id → source_revision the descriptions stub answers with (#692 step 3 FIX)
    const descBoth = new Set();    // object_ids with per-language descriptions, neither declaring a source (06:45)
    const privateObjects = new Set();
    let vodObjectId = null;        // set once the vod row exists (descriptions stub key)
    let lastAiAuth = '';
    const slowObjects = new Set();   // objects whose AI answer is delayed (revocation-during-await tests)
    const aiDown = new Set();        // objects whose AI reads answer a retryable 503
    const malformedAnswer = new Set(); // objects whose AI success carries malformed segments
    const rawSourceLangs = new Map();  // object_id -> explicit upstream langs array (mixed-version raw tags)
    const ai = http.createServer((req, res) => {
        const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (req.url === '/oauth/token') return json(200, { access_token: 'svc-token', token_type: 'Bearer', expires_in: 3600 });
        if (req.url === '/v1/audio/captions' && req.method === 'POST') {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                let b = {};
                try { b = JSON.parse(body || '{}'); } catch { /* */ }
                const auth = String(req.headers.authorization || '');
                lastAiAuth = auth;
                const authSub = (() => { try { const c = JSON.parse(Buffer.from(auth.slice(7).split('.')[1], 'base64url').toString('utf8')); return c.subject_id || c.sub || null; } catch { return null; } })();
                if (auth !== 'Bearer svc-token' && authSub !== OWNER_SUB && authSub !== FRIEND_SUB) return json(401, { code: 'token.invalid' });
                const objectId = String(b.object_id || '');
                if (privateObjects.has(objectId) && authSub !== OWNER_SUB && auth !== 'Bearer owner-token' && auth !== 'Bearer claims-owner-token' && auth !== 'Bearer bearer-owner-token') return json(403, { code: 'media.not_readable' });
                if (aiDown.has(objectId)) return json(503, { code: 'track.read_failed', error: { code: 'track.read_failed' } });
                if (b.kind === 'descriptions') {
                    if (descBoth.has(objectId)) {
                        const cues = b.lang === 'fr'
                            ? [{ start: 0.5, end: 1.4, kind: 'sound', sound: 'laughter' }, { start: 3, end: 4, kind: 'scene', text: 'The robot rolls in.' }]
                            : [{ start: 0.5, end: 1.4, kind: 'sound', sound: 'laughter' }];
                        return json(200, { object_id: objectId, lang: b.lang || 'en', kind: 'descriptions', found: cues.length > 0, cues, source_revision: descRevs.get(objectId) || null, langs: [{ lang: 'es', source_lang: 'auto' }, { lang: 'fr', source_lang: 'auto' }] });
                    }
                    // Descriptions-inventory source override (06:36): when set, the stored
                    // descriptions live under that language whatever the captions declare.
                    if (descSources.has(objectId)) {
                        const stored = descSources.get(objectId);
                        const cues = b.lang === stored ? [
                            { start: 0.5, end: 1.4, kind: 'sound', sound: 'laughter' },
                            { start: 3, end: 4, kind: 'scene', text: 'The robot rolls in.' },
                        ] : [];
                        return json(200, { object_id: objectId, lang: b.lang || 'en', kind: 'descriptions', found: cues.length > 0, cues, source_revision: descRevs.get(objectId) || null, langs: [{ lang: stored, source_lang: stored }] });
                    }
                    // Stored descriptions live in the object's source language (M34):
                    // served only when asked under that exact tag; everything else: none.
                    const srcKey = [...tracks.keys()].find((k) => k.startsWith(`${objectId}|`));
                    // Descriptions are stored under the ACTUAL source track's language:
                    // the entry that is its own source, else the first stored track.
                    const storedLangs = [...tracks.entries()].filter(([k]) => k.startsWith(`${objectId}|`)).map(([k, v]) => ({ lang: k.split('|')[1], source_lang: v.source_lang }));
                    const srcEntry = storedLangs.find((e) => e.lang === e.source_lang) || storedLangs[0];
                    const srcLang = srcEntry ? srcEntry.lang : null;
                    const cues = srcLang && b.lang === srcLang ? [
                        { start: 0.5, end: 1.4, kind: 'sound', sound: 'laughter' },
                        { start: 3, end: 4, kind: 'scene', text: 'The robot rolls in.' },
                    ] : [];
                    return json(200, { object_id: objectId, lang: b.lang || 'en', kind: 'descriptions', found: cues.length > 0, cues, source_revision: descRevs.get(objectId) || null, langs: storedLangs.map((e) => ({ lang: e.lang, source_lang: srcLang })) });
                }
                const answer = () => {
                const lang = String(b.lang || 'en');
                const langs = rawSourceLangs.get(objectId) || [...tracks.keys()]
                    .filter((k) => k.startsWith(`${objectId}|`))
                    .map((k) => ({ lang: k.split('|')[1], source_lang: tracks.get(k).source_lang }))
                    .sort((x, y) => x.lang.localeCompare(y.lang));
                const hit = tracks.get(`${objectId}|${lang}`);
                if (!hit) return json(200, { object_id: objectId, lang, kind: 'captions', found: false, segments: [], langs });
                if (malformedAnswer.has(objectId)) return json(200, { object_id: objectId, lang, kind: 'captions', found: true, segments: [{ from: 0 }], langs });
                return json(200, { object_id: objectId, lang, kind: 'captions', found: true, segments: hit.segments, source_lang: hit.source_lang, source_revision: hit.source_revision || null, langs });
                };
                if (slowObjects.has(objectId)) return setTimeout(answer, 400);
                return answer();
            });
            return;
        }
        return json(404, { error: 'stub' });
    });
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;

    const captions = require('../server/public/captions');

    // ── renderVtt: seconds to timestamps, translation wins, junk dropped, text escaped ──
    const vtt = captions.renderVtt([
        { from: 0, to: 2, text: 'Hello <world> & all' },
        { from: 2, to: 3.5, text: 'Source words', translation: 'Palabras traducidas' },
        { from: 9, to: 1, text: 'backwards' },
        { from: 4, to: 5, text: '   ' },
        'junk',
    ]);
    assert.strictEqual(vtt, 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello &lt;world&gt; &amp; all\n\n00:00:02.000 --> 00:00:03.500\nPalabras traducidas\n', `vtt render (${JSON.stringify(vtt)})`);
    assert.strictEqual(captions.renderVtt([]), null, 'no cues, no track');
    assert.strictEqual(captions.cleanLang('pt-BR'), 'pt-BR');
    assert.strictEqual(captions.cleanLang('../../etc'), null, 'a path is not a language');
    assert.strictEqual(captions.cleanLang('zh-Hant-TW'), 'zh-Hant-TW', 'a script+region tag is a real language (06:13)');
    assert.strictEqual(captions.cleanLang('EN-gb'), 'en-GB', 'tags canonicalize the Intl way on both services');
    assert.strictEqual(captions.cleanLang('zh-cmn'), 'zh', 'a grandfathered legacy tag maps to the valid tag it means');
    assert.strictEqual(captions.cleanLang('deu'), 'de', 'a legacy 3-letter alias maps to its canonical language');

    const db = require('../server/db/database');
    const pages = require('../server/public/pages');
    await db.initDb();
    const vod = await db.createVod({ app_id: 'media', user_id: 3, title: 'Captioned upload', visibility: 'public', duration_seconds: 60 });
    const vodId = Number(vod.lastInsertRowid);
    const record = await db.getVodById(vodId);
    assert.ok(record.object_id, 'the vod row carries its media object id');
    vodObjectId = record.object_id;
    tracks.set(`${record.object_id}|en`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'Hello everyone' }] });
    tracks.set(`${record.object_id}|es`, { source_lang: 'en', source_revision: 'b'.repeat(64), segments: [{ from: 0, to: 2, text: 'Hello everyone', translation: 'Hola a todos' }] });
    descRevs.set(record.object_id, 'b'.repeat(64));   // descriptions generated against the same source snapshot as the es track
    tracks.set(`${record.object_id}|zh-Hant-TW`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'Hello everyone', translation: '大家好' }] });

    const priv = await db.createVod({ app_id: 'media', user_id: 3, title: 'Private captioned', visibility: 'private', duration_seconds: 60 });
    const privId = Number(priv.lastInsertRowid);
    const privRecord = await db.getVodById(privId);
    privateObjects.add(privRecord.object_id);
    tracks.set(`${privRecord.object_id}|en`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'Secret words' }] });

    const express = require('express');
    const app = express();
    app.locals.sharing = {
        shareOf: async (kind, id) => db.get('SELECT * FROM shares WHERE service = ? AND kind = ? AND resource_id = ?', ['media', kind, String(id)]),
        canView: async (kind, id, claims) => !!(claims && (claims.subject_id || claims.sub) === FRIEND_SUB),
    };
    app.use((req, _res, next) => {
        req.cookies = {};
        for (const part of String(req.headers.cookie || '').split(';')) {
            const i = part.indexOf('=');
            if (i < 0) continue;
            req.cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
        }
        next();
    });
    // Real attachViewer (server/sharing.js, mounted by the real routes below) verifies the
    // minted JWTs against the stub JWKS and stashes req.verifiedToken -- the 07:29 contract.
    app.use('/', require('../server/public/routes'));
    await require('../server/auth').networkKeys().start();
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const get = (p, headers = {}) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });

    // ── The track: translation by lang, source by default, cacheable when public ──
    const es = await get(`/v/${vodId}/captions.vtt?lang=es`);
    assert.strictEqual(es.status, 200, `the es translation serves (${es.status})`);
    assert.ok(es.body.includes('Hola a todos'), 'the translation text is served');
    assert.ok(es.body.includes('[laughter]'), 'source-language sound cues ride in the translation too (Review 8)');
    assert.ok(!es.body.includes('The robot rolls in.'), 'scene prose does NOT pass itself off as translated');
    assert.match(es.headers['cache-control'], /private, no-store/, 'even a public track answers private/no-store: no CDN copy outlives a revocation');
    assert.strictEqual(es.headers['x-ov-caption-rev'], 'b'.repeat(64), 'the stamped track passes its generation revision through as x-ov-caption-rev (#692 contract)');
    const def = await get(`/v/${vodId}/captions.vtt`);
    assert.strictEqual(def.status, 200);
    assert.ok(def.body.includes('Hello everyone'), 'no lang asked serves the source track');
    assert.strictEqual(def.headers['x-ov-caption-rev'], undefined, 'an unstamped track carries no revision header, never an invented one');
    assert.ok(def.body.includes('[laughter]'), 'sound cues ride inside the captions track (M34)');
    assert.ok(def.body.includes('The robot rolls in.'), 'scene cues ride along as written');
    assert.ok(def.body.indexOf('Hello everyone') < def.body.indexOf('[laughter]') && def.body.indexOf('[laughter]') < def.body.indexOf('The robot rolls in.'), 'cues interleave by time with the spoken lines');
    assert.deepStrictEqual(captions.descriptionSegments([
        { start: 1, end: 2, kind: 'sound', sound: ' applause ' },
        { start: 3, end: 4, kind: 'scene', text: 'A door opens.' },
        { start: 5, end: 6, kind: 'sound' },
        'junk', null,
    ], true), [{ from: 1, to: 2, text: '[applause]' }, { from: 3, to: 4, text: 'A door opens.' }], 'descriptionSegments shapes sounds and drops junk');
    assert.deepStrictEqual(captions.descriptionSegments([
        { start: 1, end: 2, kind: 'sound', sound: 'laughter' },
        { start: 3, end: 4, kind: 'scene', text: 'A door opens.' },
    ], false), [{ from: 1, to: 2, text: '[laughter]' }], 'without prose, only language-neutral sounds ride');
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=fr`)).status, 404, 'a language with no stored track answers 404');
    // Script+region tags end to end (06:13): the stored zh-Hant-TW track serves its own
    // bytes, and an invalid explicit tag fails closed instead of serving the default.
    const zhTrack = await get(`/v/${vodId}/captions.vtt?lang=zh-Hant-TW`);
    assert.strictEqual(zhTrack.status, 200, 'the zh-Hant-TW track serves');
    assert.ok(zhTrack.body.includes('大家好'), 'the zh-Hant-TW bytes serve under their own label');
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=../../etc`)).status, 404, 'an invalid explicit tag fails closed, never the default track');
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=zh-Hans-CN`)).status, 404, 'an unstored multi-subtag language 404s');
    assert.strictEqual((await get(`/v/999999/captions.vtt`)).status, 404, 'a missing item answers 404');

    // ── Private: nothing without the owner's session, forwarded to AI ──
    assert.strictEqual((await get(`/v/${privId}/captions.vtt`)).status, 404, 'a visitor never gets a private track');
    assert.strictEqual((await get(`/v/${privId}/captions.vtt`, { cookie: 'ov_token=other-token' })).status, 404, 'an unverified cookie never passes the gate (presence is not authorization)');
    assert.strictEqual((await get(`/v/${privId}/captions.vtt`, { cookie: `ov_token=${FRIEND_JWT}` })).status, 404, 'a verified non-owner is refused (gate/AI), forwarded as that person');
    const friendPublic = await get(`/v/${vodId}/captions.vtt?lang=es`, { cookie: `ov_token=${FRIEND_JWT}` });
    assert.strictEqual(friendPublic.status, 200, 'a verified non-owner still reads a public track');
    assert.match(friendPublic.headers['cache-control'], /private, no-store/, 'a person-authorized public answer is never shared-cacheable');
    const stalePublic = await get(`/v/${vodId}/captions.vtt?lang=es`, { cookie: 'ov_token=other-token' });
    assert.strictEqual(stalePublic.status, 200, 'a stale cookie no longer breaks a public track (service read instead)');
    assert.match(stalePublic.headers['cache-control'], /private, no-store/, 'and answers uncacheable too');
    await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES (?, ?, ?, ?::jsonb, ?)",
        ['media', 'vod', String(privId), JSON.stringify({ type: 'user', id: 'usr_' + 'C'.repeat(26) }), 'private']);
    const owner = await get(`/v/${privId}/captions.vtt`, { cookie: `ov_token=${OWNER_JWT}` });
    assert.strictEqual(owner.status, 200, 'the owner asks (forwarded) and gets it');
    assert.ok(owner.body.includes('Secret words'));
    assert.match(owner.headers['cache-control'], /private/, 'a private track is never cached');
    // Claims-only owner (Reviews 6-7, 06:58): no app-local session at all -- the verified Network
    // claims subject alone, matched against the share's owner_subject, is the owner.
    const claimsOwner = await get(`/v/${privId}/captions.vtt`, { cookie: `ov_token=${OWNER_JWT}` });
    assert.strictEqual(claimsOwner.status, 200, 'the claims-only owner reads the private track');
    assert.ok(claimsOwner.body.includes('Secret words'));
    assert.match(claimsOwner.headers['cache-control'], /private, no-store/, 'a claims-authorized private answer is never cached');
    // Bearer-only verified owner (07:06): no cookie at all -- the exact vetted bearer is
    // forwarded, not replaced by the service identity AI would refuse for a private track.
    const bearerOwner = await get(`/v/${privId}/captions.vtt`, { authorization: `Bearer ${OWNER_JWT}` });
    assert.strictEqual(bearerOwner.status, 200, 'a bearer-only verified owner reads the private track');
    assert.ok(bearerOwner.body.includes('Secret words'));
    assert.match(bearerOwner.headers['cache-control'], /private, no-store/, 'a bearer-authorized private answer is never cached');
    // Both headers together (07:20): Media verified the bearer (Authorization reads first),
    // so the bearer -- not the stale cookie beside it -- is what AI must receive.
    const bothOwner = await get(`/v/${privId}/captions.vtt`, { authorization: `Bearer ${OWNER_JWT}`, cookie: 'ov_token=stale-token' });
    assert.strictEqual(bothOwner.status, 200, 'a valid bearer beside a stale cookie still reads the private track');
    assert.ok(bothOwner.body.includes('Secret words'));

    // ── Languages probe + page emit: exactly AI's languages, source default ──
    const langs = await captions.languagesForRecord('vod', record, { cookies: {}, app });
    assert.deepStrictEqual(langs.map((e) => [e.lang, e.isDefault]), [['en', true], ['es', false], ['zh-Hant-TW', false]], `probe lists stored languages with the source default (${JSON.stringify(langs)})`);
    const pageRecord = { id: vodId, app_id: 'media', title: 'Captioned upload', file_path: '/x/v.mp4', is_public: 1, visibility: 'public', duration_seconds: 60 };
    const withTracks = pages.renderWatchPage('vod', pageRecord, null, langs);
    assert.ok(withTracks.includes(`<track kind="subtitles" srclang="en" label="English" src="https://media.test/v/${vodId}/captions.vtt?lang=en" default>`), 'the source track element, default');
    assert.ok(withTracks.includes(`<track kind="subtitles" srclang="es" label="Spanish" src="https://media.test/v/${vodId}/captions.vtt?lang=es">`), 'the translation track element');
    assert.ok(!pages.renderWatchPage('vod', pageRecord).includes('kind="subtitles"'), 'without a probe (crawl render) no track is advertised');

    // ── Same numeric id, different object (Review 5): caches key by object_id, never row id ──
    const clip = await db.createClip({ app_id: 'media', user_id: 3, title: 'Same numeric id clip', visibility: 'public', duration_seconds: 30 });
    const clipId0 = Number(clip.lastInsertRowid);
    if (clipId0 !== vodId) await db.run('UPDATE clips SET id = ? WHERE id = ?', [vodId, clipId0]);
    const clipRecord = await db.getClipById(vodId);
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', ['usr_' + 'C'.repeat(26), record.object_id]);
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', ['usr_' + 'C'.repeat(26), clipRecord.object_id]);
    assert.ok(clipRecord && clipRecord.object_id && clipRecord.object_id !== record.object_id, 'clip shares the numeric id, not the object id');
    tracks.set(`${clipRecord.object_id}|de`, { source_lang: 'de', source_revision: 'b'.repeat(64), segments: [{ from: 0, to: 1, text: 'Hallo' }] });
    assert.deepStrictEqual((await captions.languagesForRecord('clip', clipRecord, { cookies: {}, app })).map((e) => e.lang), ['de'], 'the clip probe sees only its own languages');
    assert.deepStrictEqual((await captions.languagesForRecord('vod', record, { cookies: {}, app })).map((e) => e.lang), ['en', 'es', 'zh-Hant-TW'], 'the vod probe is uncontaminated');

    // Mixed-response stamp (13:11): sounds merge into a stamped response only on an exact
    // generation match; fresh and cached answers carry the same decision with the bytes.
    tracks.set(`${clipRecord.object_id}|fr`, { source_lang: 'de', source_revision: 'b'.repeat(64), segments: [{ from: 0, to: 1, text: 'Bonjour' }] });
    tracks.set(`${clipRecord.object_id}|it`, { source_lang: 'de', source_revision: 'b'.repeat(64), segments: [{ from: 0, to: 1, text: 'Ciao' }] });
    let mixed = await get(`/c/${vodId}/captions.vtt?lang=de`);
    assert.strictEqual(mixed.headers['x-ov-caption-rev'], 'b'.repeat(64), 'stamped captions head the response');
    assert.ok(!mixed.body.includes('[laughter]'), 'unstamped descriptions are NOT merged under a stamped header');
    descRevs.set(clipRecord.object_id, 'c'.repeat(64));
    mixed = await get(`/c/${vodId}/captions.vtt?lang=fr`);
    assert.strictEqual(mixed.headers['x-ov-caption-rev'], 'b'.repeat(64), 'mismatched descriptions still leave the captions stamp');
    assert.ok(!mixed.body.includes('[laughter]'), 'mismatched-generation descriptions are dropped, not silently stamped');
    descRevs.set(clipRecord.object_id, 'b'.repeat(64));
    mixed = await get(`/c/${vodId}/captions.vtt?lang=it`);
    assert.strictEqual(mixed.headers['x-ov-caption-rev'], 'b'.repeat(64));
    assert.ok(mixed.body.includes('[laughter]'), 'matching-generation descriptions merge under the shared stamp');
    descRevs.set(clipRecord.object_id, 'c'.repeat(64));
    const cachedMixed = await get(`/c/${vodId}/captions.vtt?lang=it`);
    assert.strictEqual(cachedMixed.headers['x-ov-caption-rev'], 'b'.repeat(64), 'the cached response keeps its stamp');
    assert.ok(cachedMixed.body.includes('[laughter]'), 'the cached response keeps its merged sounds (decision cached with the bytes)');
    descRevs.delete(clipRecord.object_id);

    // ── Object into moderation review (Review 6): only media_objects changes ──
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 200, 'the vod translation serves (and warms the cache)');
    // Production rows carry a share naming the owner; the real claims path reads ownership there (07:29 follow-up).
    await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES (?, ?, ?, ?::jsonb, ?) ON CONFLICT (service, kind, resource_id) DO UPDATE SET owner_subject = EXCLUDED.owner_subject",
        ['media', 'vod', String(vodId), JSON.stringify({ type: 'user', id: 'usr_' + 'C'.repeat(26) }), 'public']);
    await db.run("UPDATE media_objects SET review_status = 'pending' WHERE id = ?", [record.object_id]);
    assert.strictEqual((await db.getVodById(vodId)).visibility, 'public', 'the legacy row still says public and no share row exists');
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 404, 'object in review: the warm VTT cache does not serve');
    const ownerInReview = await get(`/v/${vodId}/captions.vtt?lang=es`, { cookie: `ov_token=${OWNER_JWT}` });
    assert.strictEqual(ownerInReview.status, 200, 'the owner still reads their own captions during review');
    assert.match(ownerInReview.headers['cache-control'], /private, no-store/, 'the moderated-object owner answer is private/no-store');
    assert.deepStrictEqual(await captions.languagesForRecord('vod', record, { cookies: {}, app }), [], 'the probe refuses while the object is in review (lang cache bypassed)');
    await db.run("UPDATE media_objects SET review_status = 'clear' WHERE id = ?", [record.object_id]);
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 200, 'a cleared review serves again');

    // ── Authoritative eligibility (Review 7): missing object / private object bar despite public legacy+share ──
    await db.run('UPDATE clips SET object_id = ? WHERE id = ?', ['med_missing00000000000000001', vodId]);
    assert.strictEqual((await get(`/c/${vodId}/captions.vtt?lang=de`)).status, 404, 'a missing object row bars the warm cache');
    await db.run('UPDATE clips SET object_id = ? WHERE id = ?', [clipRecord.object_id, vodId]);
    assert.strictEqual((await get(`/c/${vodId}/captions.vtt?lang=de`)).status, 200, 'the restored object serves again');
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [record.object_id]);
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 404, 'a private object bars even with public legacy row and share');
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`, { cookie: `ov_token=${OWNER_JWT}` })).status, 200, 'the owner still reads');
    await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [record.object_id]);
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 200, 'a public object serves again');

    await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES (?, ?, ?, ?::jsonb, ?) ON CONFLICT (service, kind, resource_id) DO UPDATE SET owner_subject = EXCLUDED.owner_subject",
        ['media', 'clip', String(vodId), JSON.stringify({ type: 'user', id: 'usr_' + 'C'.repeat(26) }), 'public']);
    // ── Moved into moderation after caching (dot, 06:54): the warm cache must not serve ──
    const clipTrack = await get(`/c/${vodId}/captions.vtt?lang=de`);
    assert.strictEqual(clipTrack.status, 200, 'the clip track serves (and warms the cache)');
    await db.run('UPDATE clips SET visibility = ? WHERE id = ?', ['private', vodId]);
    await db.run("UPDATE shares SET audience = 'private' WHERE service = 'media' AND kind = 'clip' AND resource_id = ?", [String(vodId)]);   // the share audience is authoritative in prod
    privateObjects.add(clipRecord.object_id);
    assert.strictEqual((await get(`/c/${vodId}/captions.vtt?lang=de`)).status, 404, 'after the visibility flip the warm cache does not serve');
    assert.strictEqual((await get(`/c/${vodId}/captions.vtt?lang=de`, { cookie: `ov_token=${OWNER_JWT}` })).status, 200, 'the owner still gets it, forwarded');

    // ── Share tightened after caching (Review 5): the cached track must not leak ──
    await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES (?, ?, ?, ?::jsonb, ?) ON CONFLICT (service, kind, resource_id) DO UPDATE SET owner_subject = EXCLUDED.owner_subject, audience = 'private'", ['media', 'vod', String(vodId), JSON.stringify({ type: 'user', id: 'usr_' + 'C'.repeat(26) }), 'private']);   // tightened audience, same owner
    privateObjects.add(record.object_id);
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 404, 'a tightened share is not served from the public cache');
    const tightenedOwner = await get(`/v/${vodId}/captions.vtt?lang=es`, { cookie: `ov_token=${OWNER_JWT}` });
    assert.strictEqual(tightenedOwner.status, 200, 'the owner still gets the tightened track');
    assert.match(tightenedOwner.headers['cache-control'], /private, no-store/, 'a person-authorized answer is never shared-cacheable');
    assert.deepStrictEqual(await captions.languagesForRecord('vod', record, { cookies: {}, app }), [], 'the probe also sees the tightened audience');

    // ── Share lookup FAILURE fails closed (Review 8): warm cache must not serve ──
    await db.run("UPDATE shares SET audience = 'public' WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(vodId)]);
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 200, 'public again: the warm cache serves');
    const realShareOf = app.locals.sharing.shareOf;
    app.locals.sharing.shareOf = async () => { throw new Error('shares lookup down'); };
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 404, 'a share lookup failure closes the warm cache');
    assert.deepStrictEqual(await captions.languagesForRecord('vod', record, { cookies: {}, app }), [], 'and the language probe');
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`, { cookie: `ov_token=${OWNER_JWT}` })).status, 200, 'the owner still reads (owner access needs no share)');
    app.locals.sharing.shareOf = realShareOf;
    // Confirmed denial is not an outage (08:09/08:21): with the REAL share lookup restored,
    // the row answers naming someone else, so the object fallback must NOT rescue the claims
    // owner the share just denied -- spy on the fallback's owner_subject read to prove it.
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', ['usr_' + 'C'.repeat(26), privRecord.object_id]);
    await db.run("UPDATE shares SET owner_subject = ?::jsonb WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [JSON.stringify({ type: 'user', id: 'usr_' + 'B'.repeat(26) }), String(privId)]);
    const realGet = db.get;
    let fallbackReads = 0;
    db.get = async (...a) => { if (String(a[0]).includes('owner_subject FROM media_objects')) fallbackReads++; return realGet(...a); };
    try {
        assert.strictEqual((await get(`/v/${privId}/captions.vtt`, { cookie: `ov_token=${OWNER_JWT}` })).status, 404, 'a share denial is final: no object-owner fallback');
    } finally { db.get = realGet; }
    assert.strictEqual(fallbackReads, 0, 'the object-owner fallback was not consulted after a share denial');
    await db.run("UPDATE shares SET owner_subject = ?::jsonb WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [JSON.stringify({ type: 'user', id: 'usr_' + 'C'.repeat(26) }), String(privId)]);
    // Membership failure keeps the answered share row (08:21): canView throws, the owner
    // named by the row still reads, and the audience is not discarded into the fallback.
    const realCanView = app.locals.sharing.canView;
    app.locals.sharing.canView = async () => { throw new Error('membership down'); };
    try {
        assert.strictEqual((await get(`/v/${privId}/captions.vtt`, { cookie: `ov_token=${OWNER_JWT}` })).status, 200, 'a membership outage does not discard the share row owner');
    } finally { app.locals.sharing.canView = realCanView; }
    assert.strictEqual((await get(`/v/${vodId}/captions.vtt?lang=es`)).status, 200, 'the restored lookup serves again');

    // Revocation DURING the awaited caption work (03:27): access is revalidated before
    // bytes or metadata leave, so a share tightened while AI answers still closes the
    // track -- while a named reader (the owner) keeps theirs through the same wait.
    const slow = await db.createVod({ app_id: 'media', user_id: 3, title: 'Slow captioned', visibility: 'public', duration_seconds: 60 });
    const slowId = Number(slow.lastInsertRowid);
    const slowRecord = await db.getVodById(slowId);
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', ['usr_' + 'C'.repeat(26), slowRecord.object_id]);
    tracks.set(`${slowRecord.object_id}|en`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'Slow words' }] });
    slowObjects.add(slowRecord.object_id);
    const tightenSlow = () => db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES (?, ?, ?, ?::jsonb, ?) ON CONFLICT (service, kind, resource_id) DO UPDATE SET owner_subject = EXCLUDED.owner_subject, audience = 'private'", ['media', 'vod', String(slowId), JSON.stringify({ type: 'user', id: 'usr_' + 'C'.repeat(26) }), 'private']);
    const slowReq = get(`/v/${slowId}/captions.vtt?lang=en`);
    await new Promise((r) => setTimeout(r, 120));
    await tightenSlow();
    assert.strictEqual((await slowReq).status, 404, 'revoked during the AI wait: no bytes leave');
    const slowOwnerReq = get(`/v/${slowId}/captions.vtt?lang=en`, { cookie: `ov_token=${OWNER_JWT}` });
    await new Promise((r) => setTimeout(r, 120));
    const slowOwner = await slowOwnerReq;
    assert.strictEqual(slowOwner.status, 200, 'the owner still reads after the same wait (named reader preserved)');
    assert.ok(slowOwner.body.includes('Slow words'));
    await db.run("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(slowId)]);
    const probeP = captions.languagesForRecord('vod', slowRecord, { cookies: {}, app });
    await new Promise((r) => setTimeout(r, 120));
    await tightenSlow();
    assert.deepStrictEqual(await probeP, [], 'the languages probe revalidates after its await too');
    await db.run("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(slowId)]);
    slowObjects.delete(slowRecord.object_id);

    // Full language tags (03:37): zh-Hans is not the zh-Hant source -- sound cues ride
    // along (language-neutral), but source scene prose must not pass itself off as the
    // zh-Hans translation; it appears only on the zh-Hant (source) track itself.
    const zh = await db.createVod({ app_id: 'media', user_id: 3, title: 'Chinese captioned', visibility: 'public', duration_seconds: 60 });
    const zhId = Number(zh.lastInsertRowid);
    const zhRecord = await db.getVodById(zhId);
    tracks.set(`${zhRecord.object_id}|zh-Hant`, { source_lang: 'zh-Hant', segments: [{ from: 0, to: 2, text: 'Source words' }] });
    tracks.set(`${zhRecord.object_id}|zh-Hans`, { source_lang: 'zh-Hant', segments: [{ from: 0, to: 2, text: 'Source words', translation: 'Simplified words' }] });
    // Unknown source chooses from the DESCRIPTIONS inventory (06:36): both tracks
    // declare auto and sort es-first, but the descriptions live in French -- both
    // requests must find [laughter] there, prose only on the French track itself.
    const autoFr = await db.createVod({ app_id: 'media', user_id: 3, title: 'Auto French captioned', visibility: 'public', duration_seconds: 60 });
    const autoFrId = Number(autoFr.lastInsertRowid);
    const autoFrRecord = await db.getVodById(autoFrId);
    tracks.set(`${autoFrRecord.object_id}|es`, { source_lang: 'auto', segments: [{ from: 0, to: 2, text: 'Source words', translation: 'Hola a todos' }] });
    tracks.set(`${autoFrRecord.object_id}|fr`, { source_lang: 'auto', segments: [{ from: 0, to: 2, text: 'Source words' }] });
    descSources.set(autoFrRecord.object_id, 'fr');
    const autoFrEs = await get(`/v/${autoFrId}/captions.vtt?lang=es`);
    assert.strictEqual(autoFrEs.status, 200);
    assert.ok(autoFrEs.body.includes('[laughter]'), 'the Spanish request finds the French-stored descriptions via the inventory');
    assert.ok(!autoFrEs.body.includes('The robot rolls in.'), 'French scene prose does not pass itself off as Spanish');
    const autoFrFr = await get(`/v/${autoFrId}/captions.vtt?lang=fr`);
    assert.strictEqual(autoFrFr.status, 200);
    assert.ok(autoFrFr.body.includes('[laughter]'), 'the French request carries the sound cues');
    assert.ok(autoFrFr.body.includes('The robot rolls in.'), 'scene prose rides on the inventory source track itself');
    // Exact-language descriptions (06:45): Spanish and French descriptions, NEITHER
    // row declaring a source, Spanish sorts first -- a French request keeps the
    // French track it found (scene included), never the first-row guess.
    const both = await db.createVod({ app_id: 'media', user_id: 3, title: 'Both auto captioned', visibility: 'public', duration_seconds: 60 });
    const bothId = Number(both.lastInsertRowid);
    const bothRecord = await db.getVodById(bothId);
    tracks.set(`${bothRecord.object_id}|es`, { source_lang: 'auto', segments: [{ from: 0, to: 2, text: 'Source words', translation: 'Hola a todos' }] });
    tracks.set(`${bothRecord.object_id}|fr`, { source_lang: 'auto', segments: [{ from: 0, to: 2, text: 'Source words' }] });
    descBoth.add(bothRecord.object_id);
    const bothFr = await get(`/v/${bothId}/captions.vtt?lang=fr`);
    assert.strictEqual(bothFr.status, 200);
    assert.ok(bothFr.body.includes('[laughter]'), 'the French request keeps its sound cues');
    assert.ok(bothFr.body.includes('The robot rolls in.'), 'the French request keeps its French scene descriptions (exact-language match)');
    const bothEs = await get(`/v/${bothId}/captions.vtt?lang=es`);
    assert.strictEqual(bothEs.status, 200);
    assert.ok(bothEs.body.includes('[laughter]'), 'the Spanish request keeps its sound cues');
    const hans = await get(`/v/${zhId}/captions.vtt?lang=zh-Hans`);
    assert.strictEqual(hans.status, 200);
    assert.ok(hans.body.includes('Simplified words'), 'the zh-Hans track serves its own words');
    assert.ok(hans.body.includes('[laughter]'), 'source sound cues still ride in zh-Hans');
    assert.ok(!hans.body.includes('The robot rolls in.'), 'zh-Hant scene prose does NOT pass itself off as zh-Hans');
    const hant = await get(`/v/${zhId}/captions.vtt?lang=zh-Hant`);
    assert.strictEqual(hant.status, 200);
    assert.ok(hant.body.includes('The robot rolls in.'), 'scene prose rides on the source track itself');
    // source_lang 'auto' (05:46): the declared source names no language, so descriptions
    // resolve to the actual source track (en): sounds ride everywhere, scene prose only
    // on the en track itself -- never fetched or labelled as 'auto'.
    const auto = await db.createVod({ app_id: 'media', user_id: 3, title: 'Auto captioned', visibility: 'public', duration_seconds: 60 });
    const autoId = Number(auto.lastInsertRowid);
    const autoRecord = await db.getVodById(autoId);
    tracks.set(`${autoRecord.object_id}|en`, { source_lang: 'auto', segments: [{ from: 0, to: 2, text: 'Hello everyone' }] });
    tracks.set(`${autoRecord.object_id}|es`, { source_lang: 'auto', segments: [{ from: 0, to: 2, text: 'Hello everyone', translation: 'Hola a todos' }] });
    const autoEn = await get(`/v/${autoId}/captions.vtt?lang=en`);
    assert.strictEqual(autoEn.status, 200);
    assert.ok(autoEn.body.includes('[laughter]'), 'auto-sourced: sound cues resolve to the actual source descriptions');
    assert.ok(autoEn.body.includes('The robot rolls in.'), 'auto-sourced: scene prose rides on the actual source track');
    const autoEs = await get(`/v/${autoId}/captions.vtt?lang=es`);
    assert.strictEqual(autoEs.status, 200);
    assert.ok(autoEs.body.includes('[laughter]'), 'auto-sourced: sound cues still ride in the translation');
    assert.ok(!autoEs.body.includes('The robot rolls in.'), 'auto-sourced: scene prose does not pass itself off as Spanish');
    // Bound to the originally fetched object (03:48): if the row is swapped to a
    // different object while AI answers, the awaited bytes must not leave.
    const swap = await db.createVod({ app_id: 'media', user_id: 3, title: 'Swapped captioned', visibility: 'public', duration_seconds: 60 });
    const swapId = Number(swap.lastInsertRowid);
    const swapRecord = await db.getVodById(swapId);
    tracks.set(`${swapRecord.object_id}|en`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'Swap words' }] });
    slowObjects.add(swapRecord.object_id);
    const swapReq = get(`/v/${swapId}/captions.vtt?lang=en`);
    await new Promise((r) => setTimeout(r, 120));
    await db.run('UPDATE vods SET object_id = ? WHERE id = ?', ['med_swapped000000000000000001', swapId]);
    assert.strictEqual((await swapReq).status, 404, 'object swapped during the AI wait: the recheck is bound to the fetched object');
    slowObjects.delete(swapRecord.object_id);
    await db.run('UPDATE vods SET object_id = ? WHERE id = ?', [swapRecord.object_id, swapId]);

    // Invited people-share viewers (03:48): the object is mirrored private, but named
    // readers the share gate admits are served -- moderation still bars everyone else.
    const peopled = await db.createVod({ app_id: 'media', user_id: 3, title: 'People captioned', visibility: 'private', duration_seconds: 60 });
    const peopledId = Number(peopled.lastInsertRowid);
    const peopledRecord = await db.getVodById(peopledId);
    tracks.set(`${peopledRecord.object_id}|en`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'People words' }] });
    await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES (?, ?, ?, ?::jsonb, ?)", ['media', 'vod', String(peopledId), '{}', 'people']);
    const invited = await get(`/v/${peopledId}/captions.vtt?lang=en`, { cookie: `ov_token=${FRIEND_JWT}` });
    assert.strictEqual(invited.status, 200, 'an invited people-share viewer is served through both gates');
    assert.ok(invited.body.includes('People words'));
    assert.strictEqual(lastAiAuth, `Bearer ${FRIEND_JWT}`, 'the verified invitee authority is preserved across the AI hop, not replaced with the service identity (06:26)');
    assert.strictEqual((await get(`/v/${peopledId}/captions.vtt?lang=en`)).status, 404, 'an anonymous reader is not');
    await db.run('UPDATE media_objects SET review_status = ? WHERE id = ?', ['quarantined', peopledRecord.object_id]);
    assert.strictEqual((await get(`/v/${peopledId}/captions.vtt?lang=en`, { cookie: `ov_token=${FRIEND_JWT}` })).status, 404, 'moderation still bars the invited viewer');
    assert.strictEqual((await get(`/v/${peopledId}/captions.vtt?lang=en`, { cookie: `ov_token=${OWNER_JWT}` })).status, 404, 'moderation bars the owner too: hard object bars precede the owner exemption (06:26)');

    // Legacy/raw source tags and AI outages: raw source_lang still selects the true source
    // default, and an AI 503 is a retryable 503 that neither caches empty languages nor leaves
    // the default track missing after recovery. A malformed success is also retryable, not found.
    {
        const legacy = await db.createVod({ app_id: 'media', user_id: 3, title: 'Legacy-sourced captions', visibility: 'public', duration_seconds: 60 });
        const legacyId = Number(legacy.lastInsertRowid);
        const legacyRec = await db.getVodById(legacyId);
        tracks.set(`${legacyRec.object_id}|he`, { source_lang: 'iw', segments: [{ from: 0, to: 2, text: 'Legacy words' }] });
        tracks.set(`${legacyRec.object_id}|es`, { source_lang: 'iw', segments: [{ from: 0, to: 2, text: 'Legacy words', translation: 'Palabras' }] });
        const legacyLangs = await captions.languagesForRecord('vod', legacyRec, { cookies: {}, app });
        assert.strictEqual(legacyLangs.find((e) => e.lang === 'he').isDefault, true, `the raw iw source tag marks canonical he default (${JSON.stringify(legacyLangs)})`);
        assert.strictEqual(legacyLangs.find((e) => e.lang === 'es').isDefault, false, 'the translation sorted first is not falsely default');
        const legacyDefault = await get(`/v/${legacyId}/captions.vtt`);
        assert.strictEqual(legacyDefault.status, 200, `the legacy-sourced default serves (${legacyDefault.status})`);
        assert.ok(legacyDefault.body.includes('Legacy words'), 'the source track serves as default through the raw source tag');
        assert.ok(!legacyDefault.body.includes('Palabras'), 'the translation does not replace the raw-tagged source default');

        const recover = await db.createVod({ app_id: 'media', user_id: 3, title: 'Recovering captions', visibility: 'public', duration_seconds: 60 });
        const recoverId = Number(recover.lastInsertRowid);
        const recoverRec = await db.getVodById(recoverId);
        tracks.set(`${recoverRec.object_id}|en`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'Recovered words' }] });
        tracks.set(`${recoverRec.object_id}|es`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'Recovered words', translation: 'Palabras recuperadas' }] });
        aiDown.add(recoverRec.object_id);
        const down = await get(`/v/${recoverId}/captions.vtt`);
        assert.strictEqual(down.status, 503, `an AI 503 is retryable, not an empty inventory (${down.status})`);
        assert.match(down.headers['cache-control'] || '', /private, no-store/, 'a failed caption answer is not cacheable');
        assert.deepStrictEqual(await captions.languagesForRecord('vod', recoverRec, { cookies: {}, app }), [], 'the outage probe answers no languages');
        const explicitDown = await get(`/v/${recoverId}/captions.vtt?lang=es`);
        assert.strictEqual(explicitDown.status, 503, 'an explicit-language AI 503 is retryable too');
        aiDown.delete(recoverRec.object_id);
        const up = await get(`/v/${recoverId}/captions.vtt`);
        assert.strictEqual(up.status, 200, `after AI recovery the default captions serve, not a cached empty inventory (${up.status})`);
        assert.ok(up.body.includes('Recovered words'), 'the recovered source track serves by default');
        assert.deepStrictEqual((await captions.languagesForRecord('vod', recoverRec, { cookies: {}, app })).map((e) => e.lang), ['en', 'es'], 'recovered languages list again after an outage');
        const explicitUp = await get(`/v/${recoverId}/captions.vtt?lang=es`);
        assert.strictEqual(explicitUp.status, 200, 'the explicit track recovers too');
        assert.ok(explicitUp.body.includes('Palabras recuperadas'));
        const mal = await db.createVod({ app_id: 'media', user_id: 3, title: 'Malformed AI captions', visibility: 'public', duration_seconds: 60 });
        const malId = Number(mal.lastInsertRowid);
        const malRec = await db.getVodById(malId);
        tracks.set(`${malRec.object_id}|fr`, { source_lang: 'en', segments: [{ from: 0, to: 2, text: 'Bonjour' }] });
        malformedAnswer.add(malRec.object_id);
        const bad = await get(`/v/${malId}/captions.vtt?lang=fr`);
        assert.strictEqual(bad.status, 503, `a malformed AI success is retryable 503, not not-found (${bad.status})`);
        assert.match(bad.headers['cache-control'] || '', /private, no-store/, 'a malformed upstream answer is not cacheable');
        malformedAnswer.delete(malRec.object_id);
        const fixed = await get(`/v/${malId}/captions.vtt?lang=fr`);
        assert.strictEqual(fixed.status, 200, 'the repaired upstream answer serves after malformed recovery');
        assert.ok(fixed.body.includes('Bonjour'));
    }

    console.log('captions-track: vtt render, translation + source serving, missing 404, private forwarded-owner rule, languages probe + page emit, same-id isolation, object-review refusal, authoritative eligibility, tightened-share + lookup-failure refusal');
    server.close(); ai.close();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
