'use strict';
// Privacy-gated moderation signals (media brain item 164, Media slice): GET
// /v1/transcripts/:objectId/moderation is staff-only and answers only category labels and times
// (plus sound labels) over the object's transcript — never transcript words, never another
// caller's view. Non-staff callers (the owner included) are refused; access to the document
// still goes through the same transcript service as GET /v1/transcripts/:objectId.
const assert = require('assert');
const http = require('http');
const express = require('express');
const path = require('path');
const rights = require('openvibe-sdk/data-rights');
const { moderationSignals, classifyText } = require('../server/transcripts/moderation');

(async () => {
    // Pure classification mirrors Live's VIS-6 lines; reasons never echo the input.
    assert.strictEqual(classifyText('having sex on camera').category, 'sex_acts');
    assert.strictEqual(classifyText('a naked child waves').category, 'minor_sexual');
    assert.strictEqual(classifyText('a naked statue in the square').category, 'fine');
    assert.strictEqual(classifyText('kids in swimsuits at the beach').category, 'fine');
    assert.ok(!JSON.stringify(classifyText('secret words here')).includes('secret'), 'the reason never repeats the text');

    const OID = 'med_01K9WC28KB3AXPVD0C9W3E7Y6F';
    const SECRET = ['talking about having sex on camera', 'a naked child waves', 'hello ordinary words', 'another normal line'];
    const doc = {
        object_id: OID, app_id: 'video', kind: 'video', duration_ms: 60000, language: 'en',
        segments: [
            { start_ms: 1000, end_ms: 2500, text: SECRET[0] },
            { start_ms: 3000, end_ms: 4000, text: SECRET[1] },
            { start_ms: 5000, end_ms: 6000, text: SECRET[2] },
            { end_ms: 7000, text: SECRET[0] },            // no start: skipped, no invented time
            { start_ms: 'abc', end_ms: 8000, text: SECRET[1] },
        ],
        sound_events: [
            { start_ms: 100, end_ms: 900, label: 'Laughter' },
            { start_ms: 200, end_ms: 500, label: '  ' },   // empty label skipped
            { start_ms: null, end_ms: 5, label: 'Gunshot' }, // no time skipped
        ],
    };
    const pure = moderationSignals(doc);
    assert.deepStrictEqual(pure.signals.speech, [
        { at_ms: 1000, end_ms: 2500, category: 'sex_acts' },
        { at_ms: 3000, end_ms: 4000, category: 'minor_sexual' },
    ]);
    assert.deepStrictEqual(pure.signals.sounds, [{ at_ms: 100, end_ms: 900, label: 'Laughter' }]);
    assert.strictEqual(pure.counts.segments_flagged, 2);
    assert.deepStrictEqual(pure.counts.by_category, { fine: 1, sex_acts: 2, minor_sexual: 2 }, 'counts every classified segment, including the two skipped for no time');
    assert.strictEqual(pure.counts.segments_skipped_no_time, 2, 'flagged segments without a finite time are not given one');
    assert.strictEqual(pure.counts.sounds_skipped_no_time, 1);
    const pureJson = JSON.stringify(pure);
    for (const s of SECRET) assert.ok(!pureJson.includes(s), `transcript words withheld: ${s}`);

    // Bounded: only 500 segments and 500 sound events are read.
    const huge = { segments: Array.from({ length: 700 }, (_, i) => ({ start_ms: i, end_ms: i + 1, text: 'having sex' })), sound_events: Array.from({ length: 700 }, () => ({ start_ms: 0, end_ms: 1, label: 'Music' })) };
    const bounded = moderationSignals(huge);
    assert.strictEqual(bounded.counts.segments, 500);
    assert.strictEqual(bounded.signals.sounds.length, 500);

    const service = {
        async get() { return doc; },
    };
    const authenticate = async (req) => {
        const tok = String(req.get('Authorization') || '');
        if (tok === 'Bearer staff') return { type: 'user', subject: 'usr_01K9WC28KB3AXPVD0C9W3E7Y6F', staff: true };
        if (tok === 'Bearer plain') return { type: 'user', subject: 'usr_01K9WC28KB3AXPVD0C9W3E7Y6G', staff: false };
        return { type: 'anonymous' };
    };
    const app = express();
    app.use(require('../server/transcripts/routes').createRoutes({ service, authenticate, enabled: true }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p, headers = {}) => {
        const r = await fetch(base + p, { headers });
        return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
    };
    try {
        let r = await get(`/v1/transcripts/${OID}/moderation`);
        assert.strictEqual(r.status, 403, 'anonymous refused');
        r = await get(`/v1/transcripts/${OID}/moderation`, { Authorization: 'Bearer plain' });
        assert.strictEqual(r.status, 403, 'non-staff (even the owner) refused');
        r = await get(`/v1/transcripts/${OID}/moderation`, { Authorization: 'Bearer staff' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.object_id, OID);
        assert.strictEqual(r.body.signals.speech.length, 2);
        assert.match(String(r.headers.get('cache-control')), /no-store/);
        const raw = JSON.stringify(r.body);
        for (const s of SECRET) assert.ok(!raw.includes(s), `HTTP answer withholds words: ${s}`);
        r = await get('/v1/transcripts/not-an-id/moderation', { Authorization: 'Bearer staff' });
        assert.strictEqual(r.status, 404);

        // openvibe-sdk/data-rights: the transcripts code names no outside host without a terms entry.
        assert.deepStrictEqual(rights.scan({ root: path.join(__dirname, '..'), dirs: ['server/transcripts'], ignore: [/openvibe\./] }), []);
        console.log('transcript-moderation: staff-only, labels+times only (words withheld), VIS-6 categories, skipped no-time windows, bounded, data-rights scan clean');
    } finally {
        await new Promise((r) => server.close(r));
    }
})().catch((e) => { console.error(e); process.exit(1); });
