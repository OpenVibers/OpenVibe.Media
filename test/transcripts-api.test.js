'use strict';
/**
 * Media transcripts API (plan-media-brain §3):
 *   GET /v1/transcripts/:objectId        normalised speech + sound events for a public media object
 *   GET /v1/transcripts/:objectId.vtt    WebVTT with speech cues and sound descriptions
 *   GET /v1/transcripts/:objectId.srt    SubRip
 * A clip cuts its source VOD's transcript to the clip window in clip time; a joined recording concatenates its parts'
 * transcripts in recording time; a private object looks exactly like a missing one; an unavailable transcript source
 * answers 503 transcript.unavailable.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/transcripts-api.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

(async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-tx-'));
    process.env.VOD_PATH = path.join(tmp, 'vods'); process.env.CLIPS_PATH = path.join(tmp, 'clips');
    process.env.FILES_PATH = path.join(tmp, 'files'); process.env.OBJECTS_PATH = path.join(tmp, 'objects');
    process.env.THUMBNAILS_PATH = path.join(tmp, 'thumbs'); process.env.PASTES_PATH = path.join(tmp, 'pastes');
    for (const d of ['vods', 'clips', 'files', 'objects', 'thumbs', 'pastes']) fs.mkdirSync(process.env[{vods:'VOD_PATH',clips:'CLIPS_PATH',files:'FILES_PATH',objects:'OBJECTS_PATH',thumbs:'THUMBNAILS_PATH',pastes:'PASTES_PATH'}[d]], { recursive: true });
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const recordings = require('../server/vod/recordings');
    const { createTranscriptService, unavailable } = require('../server/transcripts/service');
    const { createRoutes } = require('../server/transcripts/routes');

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (o) => Number((await db.createVod({ app_id: 'live', title: o.title, duration_seconds: o.duration, visibility: o.visibility, user_id: 7 })).lastInsertRowid);
    const v1 = await mk({ title: 'Public VOD', duration: 20, visibility: 'public' });
    const v2 = await mk({ title: 'Second part', duration: 10, visibility: 'public' });
    const priv = await mk({ title: 'Private VOD', duration: 20, visibility: 'private' });
    const clipFile = (name) => { const p = path.join(process.env.CLIPS_PATH, name); fs.writeFileSync(p, Buffer.alloc(32, 1)); return p; };
    const clipId = Number((await db.createClip({ app_id: 'live', vod_id: v1, title: 'Cut', file_path: clipFile('clip-1.mp4'), start_time: 2, end_time: 13,
        duration_seconds: 11, visibility: 'public', status: 'ready' })).lastInsertRowid);
    const privClipId = Number((await db.createClip({ app_id: 'live', vod_id: v1, title: 'Private cut', file_path: clipFile('clip-2.mp4'), start_time: 0, end_time: 5,
        duration_seconds: 5, visibility: 'private', status: 'ready' })).lastInsertRowid);
    const obj = async (ref) => (await model.getObjectByLegacyRef(ref)).id;
    const vodObj = await obj(`legacy:live:vod:${v1}`);
    const clipObj = await obj(`legacy:live:clip:${clipId}`);
    const privObj = await obj(`legacy:live:vod:${priv}`);
    const privClipObj = await obj(`legacy:live:clip:${privClipId}`);

    // Join v1 + v2 into a recording (v1 is part 1, v2 part 2).
    const rec = await recordings.setParts('live', 'stream:9', [v1, v2], { title: 'Joined' });
    assert.ok(rec && rec.id);
    const recObj = rec.id;

    const source = (id) => (Number(id) === v1
        ? { transcript: 'Hello world. More words. Outro.', segments: [
            { start: 1, end: 3, text: 'Hello world.' }, { start: 12, end: 14, text: 'More words.' }, { start: 18, end: 20, text: 'Outro.' }],
            events: [{ start: 4, end: 5, label: 'laughter', confidence: 0.9 }, { start: 13, end: 14, label: 'music' }] }
        : Number(id) === v2 ? { transcript: 'Part two.', segments: [{ start: 1, end: 2, text: 'Part two.' }], events: [] } : null);
    const calls = [];
    let down = false;
    const service = createTranscriptService({
        fetchTranscripts: async (appId, ids) => {
            calls.push({ appId, ids });
            if (down) throw unavailable();
            const out = {};
            for (const id of ids) { const s = source(id); if (s) out[id] = s; }
            return out;
        },
    });
    const app = express();
    app.use(createRoutes({ service, authenticate: async () => ({ type: 'anonymous' }) }));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (path) => {
        const r = await fetch(base + path);
        return { status: r.status, type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control'), acao: r.headers.get('access-control-allow-origin'), text: await r.text() };
    };

    // JSON: normalised segments and sound events.
    let r = await get(`/v1/transcripts/${vodObj}`);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.cache, 'private, no-store');
    assert.strictEqual(r.acao, '*');
    const doc = JSON.parse(r.text);
    assert.deepStrictEqual([doc.object_id, doc.app_id, doc.kind, doc.duration_ms], [vodObj, 'live', 'vod', 20000]);
    assert.deepStrictEqual(doc.segments, [
        { start_ms: 1000, end_ms: 3000, text: 'Hello world.', speaker: null },
        { start_ms: 12000, end_ms: 14000, text: 'More words.', speaker: null },
        { start_ms: 18000, end_ms: 20000, text: 'Outro.', speaker: null },
    ]);
    assert.strictEqual(doc.text, 'Hello world. More words. Outro.');
    assert.deepStrictEqual(doc.sound_events.map((e) => [e.start_ms, e.end_ms, e.label, e.confidence]), [[4000, 5000, 'laughter', 0.9], [13000, 14000, 'music', undefined]]);
    assert.deepStrictEqual(calls[calls.length - 1], { appId: 'live', ids: [v1] });

    // WebVTT and SRT carry speech and [sound] cues.
    r = await get(`/v1/transcripts/${vodObj}.vtt`);
    assert.strictEqual(r.status, 200);
    assert.match(r.type, /^text\/vtt/);
    assert.ok(r.text.startsWith('WEBVTT\n\n'));
    assert.ok(r.text.includes('00:00:01.000 --> 00:00:03.000\nHello world.'));
    assert.ok(r.text.includes('00:00:04.000 --> 00:00:05.000\n[laughter]'));
    assert.ok(r.text.includes('00:00:12.000 --> 00:00:14.000\nMore words.'));
    assert.ok(!r.text.includes('-->') || r.text.includes(' --> '), 'cue text has no arrow hazard');
    r = await get(`/v1/transcripts/${vodObj}.srt`);
    assert.strictEqual(r.status, 200);
    assert.match(r.type, /^application\/x-subrip/);
    assert.ok(r.text.includes('1\n00:00:01,000 --> 00:00:03,000\nHello world.'));
    assert.ok(r.text.includes('00:00:04,000 --> 00:00:05,000\n[laughter]'));

    // Clip: source transcript cut to the clip window in clip time (2..13 s).
    r = await get(`/v1/transcripts/${clipObj}`);
    assert.strictEqual(r.status, 200, r.text);
    const clip = JSON.parse(r.text);
    assert.deepStrictEqual([clip.kind, clip.duration_ms, clip.text], ['clip', 11000, 'Hello world. More words.']);
    assert.deepStrictEqual(clip.segments.map((s) => [s.start_ms, s.end_ms, s.text]), [[0, 1000, 'Hello world.'], [10000, 11000, 'More words.']]);
    assert.deepStrictEqual(clip.sound_events.map((e) => [e.start_ms, e.end_ms, e.label]), [[2000, 3000, 'laughter']]);

    // Recording: parts' transcripts concatenated in recording time (part 1 is 20 s, so part 2 starts at 20 s).
    r = await get(`/v1/transcripts/${recObj}`);
    assert.strictEqual(r.status, 200, r.text);
    const joined = JSON.parse(r.text);
    assert.strictEqual(joined.kind, 'recording');
    assert.deepStrictEqual(joined.segments.map((s) => [s.start_ms, s.end_ms, s.text]), [[1000, 3000, 'Hello world.'], [12000, 14000, 'More words.'], [18000, 20000, 'Outro.'], [21000, 22000, 'Part two.']]);
    assert.ok(joined.text.includes('Part two.'));

    // Private objects (and private clips) look missing and never ask the app.
    const before = calls.length;
    for (const id of [privObj, privClipObj]) {
        const hidden = await get(`/v1/transcripts/${id}`);
        const missing = await get('/v1/transcripts/med_01K9WC28KB3AXPVD0C9W3E7Y6F');
        assert.strictEqual(hidden.status, 404);
        assert.deepStrictEqual([hidden.status, hidden.text], [missing.status, missing.text], 'a private item answers exactly like a missing one');
    }
    assert.strictEqual(calls.length, before, 'no transcript source was queried for private/missing objects');

    // An unavailable transcript source is 503 transcript.unavailable.
    down = true;
    r = await get(`/v1/transcripts/${vodObj}`);
    assert.strictEqual(r.status, 503);
    assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable');
    down = false;

    // Bad object id syntax is a plain 404.
    r = await get('/v1/transcripts/not-an-object.vtt');
    assert.strictEqual(r.status, 404);

    await new Promise((res) => server.close(res));
    console.log('media transcripts: VOD/clip/recording transcripts, WebVTT/SubRip, privacy and unavailable source ok');
})().catch((err) => { console.error(err); process.exit(1); });
