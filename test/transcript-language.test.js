'use strict';
// Multilingual captions (media brain item 162): GET /v1/transcripts/:objectId chooses a stored
// translation track from ?lang= or Accept-Language (q-ordered, wildcard ignored), falls back to
// the source document when a track is missing or the translation source is down, and never
// lets a malformed ?lang= reach the transcript service. JSON, .vtt and .srt all use the served
// document's language and Content-Language says which language was served.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { createRoutes } = require('../server/transcripts/routes');

(async () => {
    const OID = 'med_01K9WC28KB3AXPVD0C9W3E7Y6F';
    const SOURCE = {
        object_id: OID, app_id: 'live', kind: 'vod', language: 'en', duration_ms: 5000,
        segments: [{ start_ms: 0, end_ms: 1500, text: 'Hello world' }], sound_events: [],
    };
    const ES = {
        object_id: OID, app_id: 'live', kind: 'vod', language: 'es', duration_ms: 5000,
        segments: [{ start_ms: 0, end_ms: 1500, text: 'Hola mundo' }], sound_events: [],
    };
    const calls = { get: [], translation: [] };
    const service = {
        async get(id, actor, opts) { calls.get.push({ id, actor, opts }); return SOURCE; },
        async translation(id, lang, actor, opts) {
            calls.translation.push({ id, lang, actor, opts });
            if (lang.toLowerCase() === 'es') return ES;
            if (lang.toLowerCase() === 'en-us') throw Object.assign(new Error('missing'), { status: 404 });
            throw Object.assign(new Error('no stored track'), { status: 404 });
        },
    };
    const app = express();
    app.use(createRoutes({ service, authenticate: async () => ({ type: 'anonymous' }), enabled: true }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (path, headers = {}) => {
        const r = await fetch(base + path, { headers });
        const text = await r.text();
        let body = null;
        try { body = JSON.parse(text); } catch { /* vtt/srt */ }
        return { status: r.status, headers: r.headers, text, body };
    };
    try {
        // No preference: the source document, labelled with its language, no translation call.
        let r = await get(`/v1/transcripts/${OID}`);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, SOURCE);
        assert.strictEqual(r.headers.get('content-language'), 'en');
        assert.strictEqual(calls.translation.length, 0);

        // Explicit ?lang=es serves the stored Spanish track and says so.
        r = await get(`/v1/transcripts/${OID}?lang=es`);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, ES);
        assert.strictEqual(r.headers.get('content-language'), 'es');
        assert.deepStrictEqual(calls.translation[0].opts, { authorization: null, viewer: null });

        // Explicit ?lang=fr with no stored track falls back to the source; a failing translation
        // source also falls back rather than failing a caption read.
        r = await get(`/v1/transcripts/${OID}?lang=fr`);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, SOURCE);
        assert.strictEqual(r.headers.get('content-language'), 'en');

        // A malformed ?lang= is refused before the transcript service is called.
        const nGet = calls.get.length;
        r = await get(`/v1/transcripts/${OID}?lang=not%20a%20tag`);
        assert.strictEqual(r.status, 400);
        assert.strictEqual(calls.get.length, nGet, 'malformed lang refused before service.get');

        // Accept-Language is ordered by q; the source tag itself stops the search.
        r = await get(`/v1/transcripts/${OID}`, { 'Accept-Language': 'fr;q=0.5, es;q=0.9, en;q=0.8' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, ES);
        assert.strictEqual(r.headers.get('content-language'), 'es');
        const nTr = calls.translation.length;
        r = await get(`/v1/transcripts/${OID}`, { 'Accept-Language': 'en' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, SOURCE);
        assert.strictEqual(calls.translation.length, nTr, 'source language asked: no translation call');

        // A regional tag that is not stored falls through to the next preference (en-US then en -> source).
        calls.translation.length = 0;
        r = await get(`/v1/transcripts/${OID}`, { 'Accept-Language': 'en-US,de;q=0.8' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, SOURCE);
        assert.deepStrictEqual(calls.translation.map((c) => c.lang), ['en-US', 'de'], 'tries the requested tracks in order, then serves the source');

        // Wildcards are ignored, never sent to the translation service.
        const nTr2 = calls.translation.length;
        r = await get(`/v1/transcripts/${OID}`, { 'Accept-Language': '*;q=1' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(calls.translation.length, nTr2);

        // .vtt and .srt use the chosen track.
        r = await get(`/v1/transcripts/${OID}.vtt?lang=es`);
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('content-type'), /text\/vtt/);
        assert.ok(r.text.includes('Hola mundo'), 'VTT carries translated captions');
        assert.strictEqual(r.headers.get('content-language'), 'es');
        r = await get(`/v1/transcripts/${OID}.srt`, { 'Accept-Language': 'es' });
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('content-type'), /application\/x-subrip/);
        assert.ok(r.text.includes('Hola mundo'), 'SRT carries translated captions');

        // Responses stay private and uncached.
        r = await get(`/v1/transcripts/${OID}?lang=es`);
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');

        console.log('transcript-language: explicit + Accept-Language negotiation, source fallback, malformed lang 400 before service, wildcard ignored, VTT/SRT translated, Content-Language');
    } finally {
        await new Promise((r) => server.close(r));
    }
})().catch((e) => { console.error(e); process.exit(1); });
