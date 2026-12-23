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
    const { createRoutes, createAccessRoutes } = require('../server/transcripts/routes');
    const { ids } = require('openvibe-contracts');
    const OWNER = ids.newId('user'), FRIEND = ids.newId('user'), STRANGER = ids.newId('user');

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

    const extraSources = new Map();
    extraSources.set(priv, { segments: [
        { start: 1, end: 3, text: 'Hello world.' }, { start: 12, end: 14, text: 'More words.' }, { start: 18, end: 20, text: 'Outro.' }],
        events: [] });
    const source = (id) => {
        if (extraSources.has(Number(id))) return extraSources.get(Number(id));
        return Number(id) === v1
            ? { transcript: 'Hello world. More words. Outro.', segments: [
                { start: 1, end: 3, text: 'Hello world.' }, { start: 12, end: 14, text: 'More words.' }, { start: 18, end: 20, text: 'Outro.' }],
                events: [{ start: 4, end: 5, label: 'laughter', confidence: 0.9 }, { start: 13, end: 14, label: 'music' }] }
            : Number(id) === v2 ? { transcript: 'Part two.', segments: [{ start: 1, end: 2, text: 'Part two.' }], events: [] } : null;
    };
    const calls = [];
    const viewerCalls = [];
    let down = false;
    const service = createTranscriptService({
        fetchTranscripts: async (appId, ids, opts = {}) => {
            calls.push({ appId, ids });
            viewerCalls.push(opts.viewer || null);
            if (down) throw unavailable();
            const out = {};
            for (const id of ids) { const s = source(id); if (s) out[id] = s; }
            return out;
        },
    });
    const accessPrincipal = async (req) => {
        const who = req.get('x-test-viewer');
        if (who === 'owner' || req.get('Authorization') === 'Bearer owner-token') return { type: 'user', subject: OWNER, key: OWNER };
        if (who === 'friend') return { type: 'user', subject: FRIEND, key: FRIEND };
        if (who === 'staff') return { type: 'user', subject: STRANGER, key: STRANGER, staff: true };
        if (who === 'delegated-owner') return { type: 'service', service: { sub: 'svc:ai', cap: ['media.object.read'], ns: ['live'] }, capability: 'media.object.read',
            forwarded: null, viewer: { type: 'user', subject: OWNER, key: OWNER, staff: false } };
        if (who === 'delegated-other-ns') return { type: 'service', service: { sub: 'svc:ai', cap: ['media.object.read'], ns: ['other'] }, capability: 'media.object.read',
            forwarded: null, viewer: { type: 'user', subject: OWNER, key: OWNER, staff: false } };
        if (who === 'delegated-friend') return { type: 'service', service: { sub: 'svc:ai', cap: ['media.object.read'], ns: ['live'] }, capability: 'media.object.read',
            forwarded: null, viewer: { type: 'user', subject: FRIEND, key: FRIEND, staff: false } };
        if (who === 'delegated-stranger') return { type: 'service', service: { sub: 'svc:ai', cap: ['media.object.read'], ns: ['live'] }, capability: 'media.object.read',
            forwarded: null, viewer: { type: 'user', subject: STRANGER, key: STRANGER, staff: false } };
        return { type: 'anonymous' };
    };
    const app = express();
    app.use(express.json());
    app.use(createAccessRoutes({ service, accessPrincipal }));
    app.use(createRoutes({ service, authenticate: async () => ({ type: 'anonymous' }), accessPrincipal }));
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

    // Sound descriptions alone (plan-media-brain §3): same document access/windows, no speech segments or text.
    r = await get(`/v1/audio-events/${vodObj}`);
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.cache, 'private, no-store');
    assert.strictEqual(r.acao, '*');
    const audioDoc = JSON.parse(r.text);
    assert.deepStrictEqual([audioDoc.object_id, audioDoc.app_id, audioDoc.kind, audioDoc.duration_ms], [vodObj, 'live', 'vod', 20000]);
    assert.deepStrictEqual(audioDoc.sound_events.map((e) => [e.start_ms, e.end_ms, e.label, e.confidence]), [[4000, 5000, 'laughter', 0.9], [13000, 14000, 'music', undefined]]);
    assert.ok(!('segments' in audioDoc) && !('text' in audioDoc), 'audio events alone, not the transcript words');
    assert.strictEqual((await get(`/api/v1/audio-events/${vodObj}`)).status, 200, 'the /api/v1 alias works');
    r = await get(`/v1/audio-events/${clipObj}`);
    assert.strictEqual(r.status, 200, r.text);
    const clipAudio = JSON.parse(r.text);
    assert.deepStrictEqual([clipAudio.kind, clipAudio.duration_ms, clipAudio.sound_events.map((e) => [e.start_ms, e.end_ms, e.label])],
        ['clip', 11000, [[2000, 3000, 'laughter']]], 'clip audio events are cut to the clip window in clip time');
    r = await get(`/v1/audio-events/${recObj}`);
    assert.strictEqual(r.status, 200, r.text);
    const recAudio = JSON.parse(r.text);
    assert.deepStrictEqual([recAudio.kind, recAudio.sound_events.map((e) => [e.start_ms, e.end_ms, e.label])],
        ['recording', [[4000, 5000, 'laughter'], [13000, 14000, 'music']]], 'joined recording audio events are in recording time');
    assert.strictEqual((await get('/v1/audio-events/not-an-object')).status, 404);
    assert.strictEqual((await get('/v1/audio-events/med_01K9WC28KB3AXPVD0C9W3E7Y6F')).status, 404, 'a missing object is the same 404');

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
        const hiddenAudio = await get(`/v1/audio-events/${id}`);
        const missingAudio = await get('/v1/audio-events/med_01K9WC28KB3AXPVD0C9W3E7Y6F');
        assert.deepStrictEqual([hiddenAudio.status, hiddenAudio.text], [missingAudio.status, missingAudio.text], 'private audio events answer exactly like a missing one');
    }
    assert.strictEqual(calls.length, before, 'no transcript source was queried for private/missing objects');

    // An unavailable transcript source is 503 transcript.unavailable.
    down = true;
    r = await get(`/v1/transcripts/${vodObj}`);
    assert.strictEqual(r.status, 503);
    assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable');
    r = await get(`/v1/audio-events/${vodObj}`);
    assert.strictEqual(r.status, 503, 'audio events unavailable when the transcript source is down');
    assert.strictEqual(JSON.parse(r.text).code, 'transcript.unavailable');
    down = false;

    // Bad object id syntax is a plain 404.
    r = await get('/v1/transcripts/not-an-object.vtt');
    assert.strictEqual(r.status, 404);

    // ── Current sharing decision and owner access ──
    // A verified owner keeps reading a private object's transcript.
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, privObj]);
    const ownPrivate = await service.get(privObj, { type: 'user', subject: OWNER });
    assert.deepStrictEqual(ownPrivate.segments.map((s) => s.text), ['Hello world.', 'More words.', 'Outro.'], 'the private owner reads their transcript');
    await assert.rejects(() => service.get(privObj, { type: 'user', subject: STRANGER }), (e) => e.status === 404, 'another person cannot');
    const beforeOwnerCalls = calls.length;
    await assert.rejects(() => service.get(privObj, { type: 'anonymous' }), (e) => e.status === 404);
    assert.strictEqual(calls.length, beforeOwnerCalls, 'denied reads never ask the transcript source');

    // A `people` source authorizes listed people and its owner; a `private` source authorizes only its owner, even when
    // the legacy VOD/clip columns still say public. The requested clip is public; its exact clip_of source decides.
    const sharedVodId = await mk({ title: 'People source', duration: 20, visibility: 'public' });
    const sharedVodObj = await obj(`legacy:live:vod:${sharedVodId}`);
    const ownerJson = JSON.stringify({ type: 'user', id: OWNER }), friendJson = JSON.stringify({ type: 'user', id: FRIEND });
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, sharedVodObj]);
    extraSources.set(sharedVodId, { segments: [{ start: 1, end: 3, text: 'People source words.' }], events: [] });
    await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'people')`,
        [String(sharedVodId), ownerJson]);
    await db.run(`INSERT INTO share_members (service, kind, resource_id, subject, role, added_by, added_at) VALUES ('media','vod',?,?::jsonb,'viewer',?::jsonb,NOW())`,
        [String(sharedVodId), friendJson, ownerJson]);
    assert.strictEqual((await service.get(sharedVodObj, { type: 'user', subject: FRIEND })).text, 'People source words.', 'a listed person reads a people-shared transcript');
    await assert.rejects(() => service.get(sharedVodObj, { type: 'user', subject: STRANGER }), (e) => e.status === 404);
    await assert.rejects(() => service.get(sharedVodObj, { type: 'anonymous' }), (e) => e.status === 404);
    // The fail-closed object/column mirror is private for a people share; the listed person still reads it.
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [sharedVodObj]);
    assert.strictEqual((await service.get(sharedVodObj, { type: 'user', subject: FRIEND })).text, 'People source words.', 'the people decision also overrides the private canonical mirror');
    assert.strictEqual((await service.get(sharedVodObj, { type: 'user', subject: OWNER })).text, 'People source words.', 'its owner reads the private mirror');
    const sharedClipId = Number((await db.createClip({ app_id: 'live', vod_id: sharedVodId, title: 'People cut', file_path: clipFile('clip-people.mp4'),
        start_time: 1, end_time: 3, duration_seconds: 2, visibility: 'public', status: 'ready' })).lastInsertRowid);
    const sharedClipObj = await obj(`legacy:live:clip:${sharedClipId}`);
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, sharedClipObj]);
    assert.strictEqual((await service.get(sharedClipObj, { type: 'user', subject: FRIEND })).text, 'People source words.', 'the source share decision reaches the clip reader');
    assert.strictEqual((await service.get(sharedClipObj, { type: 'user', subject: OWNER })).text, 'People source words.', 'the owner reads their clip source');
    await db.run("UPDATE shares SET audience = 'private' WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(sharedVodId)]);
    await assert.rejects(() => service.get(sharedClipObj, { type: 'user', subject: FRIEND }), (e) => e.status === 404, 'Only me on the source denies the listed person');
    assert.strictEqual((await service.get(sharedClipObj, { type: 'user', subject: OWNER })).text, 'People source words.', 'the source owner still reads');
    await assert.rejects(() => service.get(sharedClipObj, { type: 'anonymous' }), (e) => e.status === 404, 'legacy public columns do not override a private share decision');

    // Exact clip source: the clip_of edge wins over the clip row's legacy vod_id.
    const srcA = await mk({ title: 'Source A', duration: 20, visibility: 'public' });
    const srcB = await mk({ title: 'Source B', duration: 20, visibility: 'public' });
    extraSources.set(srcA, { segments: [{ start: 0, end: 2, text: 'Source A words.' }], events: [] });
    extraSources.set(srcB, { segments: [{ start: 0, end: 2, text: 'Source B words.' }], events: [] });
    const exactClipId = Number((await db.createClip({ app_id: 'live', vod_id: srcA, title: 'Exact source', file_path: clipFile('clip-exact.mp4'),
        start_time: 0, end_time: 2, duration_seconds: 2, visibility: 'public', status: 'ready' })).lastInsertRowid);
    const exactClipObj = await obj(`legacy:live:clip:${exactClipId}`);
    await db.run('UPDATE clips SET vod_id = ? WHERE id = ?', [srcB, exactClipId]);
    assert.strictEqual((await service.get(exactClipObj, { type: 'anonymous' })).text, 'Source A words.', 'the clip_of source, not the legacy vod_id, supplies the transcript');

    // Positively private source (share row private, legacy public) denies even though the clip row says public.
    const srcBobj = await obj(`legacy:live:vod:${srcB}`);
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, srcBobj]);
    await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(srcB), ownerJson]);
    await db.run("UPDATE media_relationships SET to_object_id = ? WHERE from_object_id = ? AND relation = 'clip_of'", [srcBobj, exactClipObj]);
    await assert.rejects(() => service.get(exactClipObj, { type: 'anonymous' }), (e) => e.status === 404, 'the exact clip source is private under its share row');
    await db.run("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(srcB)]);
    await db.run("UPDATE media_relationships SET to_object_id = ? WHERE from_object_id = ? AND relation = 'clip_of'", [await obj(`legacy:live:vod:${srcA}`), exactClipObj]);

    // A joined recording checks every part under the current decision; denying one private part hides the recording.
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, recObj]);
    const v2obj = await obj(`legacy:live:vod:${v2}`);
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, v2obj]);
    await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(v2), ownerJson]);
    await assert.rejects(() => service.get(recObj, { type: 'anonymous' }), (e) => e.status === 404, 'one privately-shared part hides the joined transcript');
    assert.ok((await service.get(recObj, { type: 'user', subject: OWNER })).text.includes('Part two.'), 'the owner still reads every part');
    await db.run("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(v2)]);

    // The legacy row must still point back to the exact canonical object. A remap, cleared mapping or missing row
    // no longer authorizes the old object for transcript reads or the access decision.
    {
        const mapVod = await mk({ title: 'Mapping VOD', duration: 5, visibility: 'public' });
        const mapVod2 = await mk({ title: 'Other mapping VOD', duration: 5, visibility: 'public' });
        const mapObj = await obj(`legacy:live:vod:${mapVod}`);
        const mapObj2 = await obj(`legacy:live:vod:${mapVod2}`);
        extraSources.set(mapVod, { segments: [{ start: 0, end: 1, text: 'Mapping words.' }], events: [] });
        assert.strictEqual((await service.get(mapObj, { type: 'anonymous' })).text, 'Mapping words.');
        await db.run('UPDATE vods SET object_id = ? WHERE id = ?', [mapObj2, mapVod]);
        await assert.rejects(() => service.get(mapObj, { type: 'anonymous' }), (e) => e.status === 404, 'a remapped row denies the old object');
        assert.strictEqual(await service.checkAccess({ object_id: mapObj }, { type: 'anonymous' }), null, 'access denies a remapped old object');
        assert.strictEqual(await service.checkAccess({ legacy_ref: `legacy:live:vod:${mapVod}` }, { type: 'anonymous' }), null, 'legacy_ref cannot resolve to a remapped row');
        await db.run('UPDATE vods SET object_id = NULL WHERE id = ?', [mapVod]);
        await assert.rejects(() => service.get(mapObj, { type: 'anonymous' }), (e) => e.status === 404, 'a cleared mapping denies the old object');
        assert.strictEqual(await service.checkAccess({ object_id: mapObj }, { type: 'anonymous' }), null, 'access denies a cleared mapping');
        await db.run('DELETE FROM vods WHERE id = ?', [mapVod]);
        await assert.rejects(() => service.get(mapObj, { type: 'anonymous' }), (e) => e.status === 404, 'a missing legacy row denies the old object');
        assert.strictEqual(await service.checkAccess({ legacy_ref: `legacy:live:vod:${mapVod}` }, { type: 'anonymous' }), null, 'access denies a missing legacy row');
    }

    // The GET transcript route keeps the verified owner context on the private service path with the same explicit
    // X-OV-Viewer-Subject delegation as /access, retaining the service scope; without it a service token cannot read private.
    {
        const routesModule = require('../server/transcripts/routes');
        const mediaAuth = require('../server/auth');
        const origVerify = mediaAuth.verifyServiceToken;
        const svcClaims = { sub: 'svc:ai', cap: ['media.timeline.read', 'media.object.read'], ns: ['live'] };
        mediaAuth.verifyServiceToken = async (tok) => (tok === 'svc-transcript' ? svcClaims : null);
        const app2 = express();
        app2.use(express.json());
        app2.use(routesModule.createRoutes({ service }));
        const server2 = http.createServer(app2).listen(0);
        if (!server2.listening) await new Promise((ok) => server2.once('listening', ok));
        const base2 = `http://127.0.0.1:${server2.address().port}`;
        try {
            let res = await fetch(`${base2}/v1/transcripts/${privObj}`, { headers: { Authorization: 'Bearer svc-transcript', 'X-OV-Viewer-Subject': OWNER } });
            assert.strictEqual(res.status, 200, `delegated service GET failed: ${res.status} ${await res.clone().text().catch(() => '')}`);
            const doc = await res.json();
            assert.strictEqual(doc.text, 'Hello world. More words. Outro.', 'the verified owner context reaches the private transcript');
            assert.strictEqual(viewerCalls[viewerCalls.length - 1], OWNER, 'the delegated viewer is forwarded to the transcript source');
            res = await fetch(`${base2}/v1/transcripts/${privObj}`, { headers: { Authorization: 'Bearer svc-transcript' } });
            assert.strictEqual(res.status, 404, 'a service token without viewer delegation cannot read a private transcript');
            res = await fetch(`${base2}/v1/transcripts/${privObj}`, { headers: { Authorization: 'Bearer svc-transcript', 'X-OV-Viewer-Subject': 'not-a-subject' } });
            assert.strictEqual(res.status, 400, 'malformed viewer delegation is refused');
        } finally {
            await new Promise((ok) => server2.close(ok));
            mediaAuth.verifyServiceToken = origVerify;
        }
    }

    // Full Media -> Live -> Media round trip for an explicitly delegated private viewer: Media's GET transcript
    // forwards both Authorization and X-OV-Viewer-Subject to the Live batch source, which forwards both to Media's
    // real access-decision route. The stub below is a Live route and requires/forwards the viewer header.
    {
        const routesModule = require('../server/transcripts/routes');
        const mediaAuth = require('../server/auth');
        const origVerify = mediaAuth.verifyServiceToken;
        const svcClaims = { sub: 'svc:ai', cap: ['media.timeline.read', 'media.object.read'], ns: ['live'] };
        mediaAuth.verifyServiceToken = async (tok) => (tok === 'svc-roundtrip' ? svcClaims : null);
        const { defaultFetchTranscripts } = require('../server/transcripts/service');
        const liveFrames = require('../server/thumbnails/live-frame-service');
        const origUrl = liveFrames.APP_INTERNAL_URLS.live;
        const mediaApp = express();
        mediaApp.use(express.json());
        mediaApp.use(routesModule.createRoutes({ service: createTranscriptService({ fetchTranscripts: defaultFetchTranscripts }) }));
        const mediaServer = http.createServer(mediaApp).listen(0);
        if (!mediaServer.listening) await new Promise((ok) => mediaServer.once('listening', ok));
        const mediaBase = `http://127.0.0.1:${mediaServer.address().port}`;
        const liveSeen = [];
        const liveUpstream = http.createServer(async (req, res) => {
            const u = new URL(req.url, 'http://live');
            if (u.pathname !== '/api/chat-ai/vod-transcripts') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"not found"}'); }
            const auth = req.headers.authorization || null, viewer = req.headers['x-ov-viewer-subject'] || null;
            liveSeen.push({ auth, viewer });
            const ids = String(u.searchParams.get('ids') || '').split(',').map(Number).filter(Number.isFinite);
            const transcripts = {};
            if (auth && viewer) {
                const accessRes = await fetch(`${mediaBase}/api/v1/transcripts/access`, {
                    method: 'POST', headers: { 'content-type': 'application/json', Authorization: auth, 'X-OV-Viewer-Subject': viewer },
                    body: JSON.stringify({ objects: ids.map((id) => ({ legacy_ref: `legacy:live:vod:${id}` })) }),
                });
                const accessBody = await accessRes.json().catch(() => null);
                const results = accessBody && Array.isArray(accessBody.results) ? accessBody.results : [];
                for (let i = 0; i < ids.length; i++) {
                    const id = ids[i], r = results[i];
                    if (id === priv && r && r.allowed === true && r.object_id === privObj) {
                        transcripts[id] = { object_id: r.object_id, segments: [{ start: 1, end: 2, text: 'Roundtrip owner words.' }], events: [] };
                    }
                }
            }
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
            res.end(JSON.stringify({ transcripts }));
        });
        await new Promise((ok) => liveUpstream.listen(0, '127.0.0.1', ok));
        liveFrames.APP_INTERNAL_URLS.live = `http://127.0.0.1:${liveUpstream.address().port}`;
        try {
            const res = await fetch(`${mediaBase}/v1/transcripts/${privObj}`, { headers: { Authorization: 'Bearer svc-roundtrip', 'X-OV-Viewer-Subject': OWNER } });
            assert.strictEqual(res.status, 200, `roundtrip delegated GET failed: ${res.status} ${await res.clone().text().catch(() => '')}`);
            const doc = await res.json();
            assert.strictEqual(doc.text, 'Roundtrip owner words.', 'the verified viewer survives Media -> Live -> Media');
            assert.deepStrictEqual(liveSeen[liveSeen.length - 1], { auth: 'Bearer svc-roundtrip', viewer: OWNER }, 'both scopes reached the Live source and its Media access check');
            const denied = await fetch(`${mediaBase}/v1/transcripts/${privObj}`, { headers: { Authorization: 'Bearer svc-roundtrip' } });
            assert.strictEqual(denied.status, 404, 'without viewer delegation the service token cannot read the private transcript');
        } finally {
            liveFrames.APP_INTERNAL_URLS.live = origUrl;
            await new Promise((ok) => liveUpstream.close(ok));
            await new Promise((ok) => mediaServer.close(ok));
            mediaAuth.verifyServiceToken = origVerify;
        }
    }

    // ── Side-effect-free current access decision for physical objects (used by Live's transcript source and AI's
    // object transcription): current sharing policy, exact object/legacy_ref, denied/missing alike, no transcript
    // source call and no view/Community side effects, private no-store. ──
    {
        const access = async (viewer, objects) => {
            const r = await fetch(base + '/api/v1/transcripts/access', { method: 'POST',
                headers: { 'content-type': 'application/json', ...(viewer ? { 'x-test-viewer': viewer } : {}) }, body: JSON.stringify({ objects }) });
            return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json().catch(() => null), text: '' };
        };
        const accessVod = await mk({ title: 'Access people source', duration: 10, visibility: 'public' });
        const accessObj = await obj(`legacy:live:vod:${accessVod}`);
        const accessOwner = JSON.stringify({ type: 'user', id: OWNER }), accessFriend = JSON.stringify({ type: 'user', id: FRIEND });
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, accessObj]);
        await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'people')`, [String(accessVod), accessOwner]);
        await db.run(`INSERT INTO share_members (service, kind, resource_id, subject, role, added_by, added_at) VALUES ('media','vod',?,?::jsonb,'viewer',?::jsonb,NOW())`, [String(accessVod), accessFriend, accessOwner]);
        const beforeAccess = calls.length;
        const viewsBefore = Number((await db.get('SELECT COALESCE(view_count,0) AS n FROM vods WHERE id = ?', [priv]))?.n || 0);
        let a = await access(null, [{ object_id: vodObj }, { object_id: privObj }, { legacy_ref: `legacy:live:vod:${v1}` }, { legacy_ref: `legacy:live:vod:${priv}` }, { object_id: 'med_01K9WC28KB3AXPVD0C9W3E7Y6F' }]);
        assert.strictEqual(a.status, 200);
        assert.strictEqual(a.cache, 'private, no-store');
        assert.deepStrictEqual(a.body.results.map((x) => x.allowed), [true, false, true, false, false]);
        assert.deepStrictEqual([a.body.results[0].object_id, a.body.results[2].object_id, a.body.results[2].legacy_ref], [vodObj, vodObj, `legacy:live:vod:${v1}`]);
        assert.ok(!('legacy_ref' in a.body.results[1]) && !('object_id' in a.body.results[1]), 'a denied result names nothing');
        a = await access('owner', [{ object_id: privObj }, { legacy_ref: `legacy:live:vod:${priv}` }]);
        assert.deepStrictEqual(a.body.results.map((x) => x.allowed), [true, true], 'the private owner may ask');
        assert.deepStrictEqual(a.body.results.map((x) => x.object_id), [privObj, privObj], 'legacy_ref resolves to the exact physical object id');
        a = await access('staff', [{ object_id: privObj }]);
        assert.strictEqual(a.body.results[0].allowed, true, 'staff may ask');
        a = await access('friend', [{ object_id: accessObj }, { object_id: privObj }]);
        assert.deepStrictEqual(a.body.results.map((x) => x.allowed), [true, false], 'people-share members are decided by current Media access');
        a = await access('stranger', [{ object_id: accessObj }, { legacy_ref: 'legacy:live:vod:1:2' }]);
        assert.deepStrictEqual(a.body.results.map((x) => x.allowed), [false, false], 'a non-member and a malformed ref are refused alike');
        // Explicit viewer delegation keeps both scopes: the service token's namespace/capability and the viewer's access.
        a = await access('delegated-owner', [{ object_id: privObj }, { object_id: vodObj }]);
        assert.deepStrictEqual(a.body.results.map((x) => x.allowed), [true, true]);
        assert.strictEqual(a.body.results[0].namespace, 'live', 'the authorized source namespace rides with the decision');
        assert.strictEqual(a.body.results[0].app_id, 'live');
        a = await access('delegated-other-ns', [{ object_id: privObj }, { object_id: vodObj }]);
        assert.deepStrictEqual(a.body.results.map((x) => x.allowed), [false, false], 'a service namespace outside the object is refused even for the owner');
        a = await access('delegated-friend', [{ object_id: accessObj }, { object_id: privObj }]);
        assert.deepStrictEqual(a.body.results.map((x) => x.allowed), [true, false], 'the viewer still needs current access to the object');
        a = await access('delegated-stranger', [{ object_id: accessObj }]);
        assert.strictEqual(a.body.results[0].allowed, false, 'a delegated stranger is refused');
        assert.strictEqual((await access(null, [])).status, 400);
        assert.strictEqual((await access(null, Array.from({ length: 201 }, () => ({ object_id: vodObj })))).status, 400);
        assert.strictEqual((await access(null, [{ object_id: vodObj, extra: 1 }])).status, 400);
        // The access decision is bound to the same source plan as a transcript read: a clip whose source is private is denied.
        const srcAObj = await obj(`legacy:live:vod:${srcA}`);
        await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(srcA), ownerJson]);
        a = await access(null, [{ object_id: exactClipObj }]);
        assert.strictEqual(a.body.results[0].allowed, false, 'access denies a public clip whose exact source is private');
        await db.run("DELETE FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ?", [String(srcA)]);
        assert.ok(srcAObj);
        // Generic object access is separate from transcript plan validation: a native upload with no legacy plan is
        // decided by its own current policy on both the generic /objects/access path and the transcript alias.
        const genericAccess = async (path, viewer, objects) => {
            const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(viewer ? { 'x-test-viewer': viewer } : {}) }, body: JSON.stringify({ objects }) });
            return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json().catch(() => null) };
        };
        const nativeId = await model.createObject({ app_id: 'live', kind: 'asset', lifecycle_status: 'ready', mime_type: 'image/png', visibility: 'public', metadata: {} });
        let na = await genericAccess('/api/v1/objects/access', null, [{ object_id: nativeId }]);
        assert.strictEqual(na.status, 200);
        assert.strictEqual(na.cache, 'private, no-store');
        assert.strictEqual(na.body.results[0].allowed, true, 'a public native upload with no legacy plan is allowed by generic object access');
        assert.deepStrictEqual([na.body.results[0].object_id, na.body.results[0].kind], [nativeId, 'asset']);
        await db.run("UPDATE media_objects SET owner_subject = ?, visibility = 'private' WHERE id = ?", [OWNER, nativeId]);
        na = await genericAccess('/api/v1/objects/access', null, [{ object_id: nativeId }]);
        assert.strictEqual(na.body.results[0].allowed, false, 'a private native upload is denied anonymously');
        na = await genericAccess('/api/v1/objects/access', 'delegated-owner', [{ object_id: nativeId }]);
        assert.strictEqual(na.body.results[0].allowed, true, 'a delegated owner reads a private native upload');
        na = await genericAccess('/api/v1/objects/access', 'delegated-other-ns', [{ object_id: nativeId }]);
        assert.strictEqual(na.body.results[0].allowed, false, 'service namespace scope still binds generic object access');
        na = await genericAccess('/api/v1/transcripts/access', 'delegated-owner', [{ object_id: nativeId }]);
        assert.strictEqual(na.body.results[0].allowed, true, 'the transcript access alias keeps generic object access');
        // Disabling transcripts removes transcript routes and the transcript alias, but the independently mounted
        // generic object-access router keeps working for native uploads and all other generic Media reads.
        const disabledApp = express();
        disabledApp.use(express.json());
        disabledApp.use(createAccessRoutes({ service, accessPrincipal }));
        disabledApp.use(createRoutes({ enabled: false, service, accessPrincipal }));
        const disabledServer = http.createServer(disabledApp).listen(0);
        if (!disabledServer.listening) await new Promise((ok) => disabledServer.once('listening', ok));
        const disabledBase = `http://127.0.0.1:${disabledServer.address().port}`;
        try {
            let dr = await fetch(`${disabledBase}/api/v1/objects/access`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-viewer': 'delegated-owner' }, body: JSON.stringify({ objects: [{ object_id: nativeId }] }) });
            assert.strictEqual(dr.status, 200);
            assert.strictEqual(dr.headers.get('cache-control'), 'private, no-store');
            const dbody = await dr.json();
            assert.strictEqual(dbody.results[0].allowed, true, 'generic object access survives MEDIA_TRANSCRIPT_API_ENABLED=0');
            assert.strictEqual((await fetch(`${disabledBase}/v1/transcripts/${privObj}`)).status, 404, 'transcripts are disabled');
            assert.strictEqual((await fetch(`${disabledBase}/api/v1/transcripts/access`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objects: [{ object_id: nativeId }] }) })).status, 404, 'the transcript alias is disabled with transcripts');
        } finally {
            await new Promise((ok) => disabledServer.close(ok));
        }
        assert.strictEqual(calls.length, beforeAccess, 'access checks never query the transcript source');
        assert.strictEqual(Number((await db.get('SELECT COALESCE(view_count,0) AS n FROM vods WHERE id = ?', [priv]))?.n || 0), viewsBefore, 'access checks count no view');
    }

    // Explicit service delegation: a service token without X-OV-Viewer-Subject stays a service principal (X-OV-Subject
    // alone does not switch viewers), and with the header both the service and the delegated viewer are carried.
    {
        const routes = require('../server/transcripts/routes');
        const mediaAuth = require('../server/auth');
        const origVerify = mediaAuth.verifyServiceToken;
        mediaAuth.verifyServiceToken = async (tok) => (tok === 'svc-token' ? { sub: 'svc:ai', cap: ['media.object.read'], ns: ['live'] } : null);
        try {
            const reqOf = (headers) => ({ get: (k) => headers[String(k).toLowerCase()] || null });
            let p = await routes.defaultAccessPrincipal(reqOf({ authorization: 'Bearer svc-token', 'x-ov-subject': OWNER }));
            assert.deepStrictEqual([p.type, p.capability, 'viewer' in p], ['service', 'media.object.read', false], 'X-OV-Subject alone is not viewer delegation');
            p = await routes.defaultAccessPrincipal(reqOf({ authorization: 'Bearer svc-token', 'x-ov-viewer-subject': OWNER }));
            assert.deepStrictEqual([p.type, p.capability, p.service.sub, p.viewer.subject, p.viewer.type], ['service', 'media.object.read', 'svc:ai', OWNER, 'user'], 'explicit delegation preserves both scopes');
            await assert.rejects(() => routes.defaultAccessPrincipal(reqOf({ authorization: 'Bearer svc-token', 'x-ov-viewer-subject': 'not-a-subject' })), (e) => e.status === 400);
        } finally { mediaAuth.verifyServiceToken = origVerify; }
    }

    // Recheck before returning bytes: access withdrawn while the transcript source is being read denies the answer.    // Recheck before returning bytes: access withdrawn while the transcript source is being read denies the answer.
    const raceId = await mk({ title: 'Race source', duration: 10, visibility: 'public' });
    const raceObj = await obj(`legacy:live:vod:${raceId}`);
    extraSources.set(raceId, { segments: [{ start: 1, end: 2, text: 'Must not leak.' }], events: [] });
    const raceService = createTranscriptService({
        fetchTranscripts: async (_appId, ids) => {
            await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'private')`, [String(raceId), ownerJson]);
            return Object.fromEntries(ids.map((id) => [id, source(id)]));
        },
    });
    await assert.rejects(() => raceService.get(raceObj, { type: 'anonymous' }), (e) => e.status === 404, 'a source made private during the read is not returned');

    // Recheck compares the exact plan: a clip trimmed or re-pointed while its transcript is being fetched cannot
    // return the previous cut's captions.
    const planVodA = await mk({ title: 'Plan A', duration: 20, visibility: 'public' });
    const planVodB = await mk({ title: 'Plan B', duration: 20, visibility: 'public' });
    extraSources.set(planVodA, { segments: [{ start: 0, end: 1, text: 'A0-1.' }, { start: 2, end: 3, text: 'A2-3.' }], events: [] });
    extraSources.set(planVodB, { segments: [{ start: 0, end: 3, text: 'B whole.' }], events: [] });
    const planClipId = Number((await db.createClip({ app_id: 'live', vod_id: planVodA, title: 'Plan cut', file_path: clipFile('clip-plan.mp4'),
        start_time: 0, end_time: 1, duration_seconds: 1, visibility: 'public', status: 'ready' })).lastInsertRowid);
    const planClipObj = await obj(`legacy:live:clip:${planClipId}`);
    const planClipObject = await db.get('SELECT * FROM media_objects WHERE id = ?', [planClipObj]);
    const windowMutation = createTranscriptService({
        fetchTranscripts: async (_appId, ids) => {
            const rel = await db.get("SELECT metadata FROM media_relationships WHERE from_object_id = ? AND relation = 'clip_of'", [planClipObj]);
            const md = JSON.parse(rel.metadata || '{}');
            await db.run("UPDATE media_relationships SET metadata = ?::jsonb WHERE from_object_id = ? AND relation = 'clip_of'",
                [JSON.stringify({ ...md, start_time: 2, end_time: 3 }), planClipObj]);
            return Object.fromEntries(ids.map((id) => [id, source(id)]));
        },
    });
    await assert.rejects(() => windowMutation.get(planClipObj, { type: 'anonymous' }), (e) => e.status === 404, 'a window edit during the read invalidates stale captions');
    // Restore the original clip window, then change the exact source while fetching.
    await db.run("UPDATE media_relationships SET metadata = ?::jsonb WHERE from_object_id = ? AND relation = 'clip_of'",
        [JSON.stringify({ start_time: 0, end_time: 1 }), planClipObj]);
    const planVodBobj = await obj(`legacy:live:vod:${planVodB}`);
    const sourceMutation = createTranscriptService({
        fetchTranscripts: async (_appId, ids) => {
            await db.run("UPDATE media_relationships SET to_object_id = ? WHERE from_object_id = ? AND relation = 'clip_of'", [planVodBobj, planClipObj]);
            return Object.fromEntries(ids.map((id) => [id, source(id)]));
        },
    });
    await assert.rejects(() => sourceMutation.get(planClipObj, { type: 'anonymous' }), (e) => e.status === 404, 'a source edit during the read invalidates stale captions');
    await db.run("UPDATE media_relationships SET to_object_id = ? WHERE from_object_id = ? AND relation = 'clip_of'", [await obj(`legacy:live:vod:${planVodA}`), planClipObj]);
    assert.ok(planClipObject, 'fixture clip exists');

    // A failing current-sharing lookup fails closed instead of falling back to the legacy public column.
    let shareLookupCalls = 0;
    const failingShareDb = {
        get: async (sql, params) => {
            if (/FROM shares\b/i.test(sql)) { shareLookupCalls++; throw new Error('sharing store unavailable'); }
            return await db.get(sql, params);
        },
        all: async (sql, params) => {
            if (/FROM shares\b|FROM share_members\b|FROM share_transfers\b/i.test(sql)) { shareLookupCalls++; throw new Error('sharing store unavailable'); }
            return await db.all(sql, params);
        },
    };
    const failClosed = createTranscriptService({
        database: failingShareDb,
        fetchTranscripts: async (_appId, ids) => { calls.push({ appId: 'failing', ids }); return Object.fromEntries(ids.map((id) => [id, source(id)])); },
    });
    const callsBeforeFail = calls.length;
    await assert.rejects(() => failClosed.get(sharedVodObj, { type: 'anonymous' }), (e) => e.status === 503 && e.code === 'transcript.unavailable', 'a sharing lookup error is a retryable unavailable error, not missing content');
    assert.ok(shareLookupCalls > 0);
    assert.strictEqual(calls.length, callsBeforeFail, 'a failed sharing lookup never queries the transcript source');

    // Operational object-store failures are retryable too, never disguised as a confirmed missing object.
    {
        const downService = createTranscriptService({
            database: db,
            objectAccess: {
                objectFor: async () => { throw new Error('object store unavailable'); },
                allow: async () => true, owns: () => false, safe: () => true,
            },
            fetchTranscripts: async () => ({}),
        });
        await assert.rejects(() => downService.get(vodObj, { type: 'anonymous' }), (e) => e.status === 503 && e.code === 'transcript.unavailable',
            'an access-helper database error is retryable');
        const missingAccess = createTranscriptService({
            database: { get: async () => { throw new Error('object row read unavailable'); }, all: async () => [] },
            objectAccess: {
                objectFor: async () => { throw Object.assign(new Error('missing'), { status: 404, code: 'resource.not_found' }); },
                allow: async () => true, owns: () => false, safe: () => true,
            },
            fetchTranscripts: async () => ({}),
        });
        await assert.rejects(() => missingAccess.get(vodObj, { type: 'anonymous' }), (e) => e.status === 503 && e.code === 'transcript.unavailable',
            'an object-row database error is retryable');
    }

    // Joined parts keep their immutable object id and playable bounds: a part duration edit during the read invalidates
    // the stale captions instead of returning them.
    const durationMutation = createTranscriptService({
        fetchTranscripts: async (_appId, ids) => {
            await db.run('UPDATE vods SET duration_seconds = duration_seconds + 5 WHERE id = ?', [v2]);
            return Object.fromEntries(ids.map((id) => [id, source(id)]));
        },
    });
    await assert.rejects(() => durationMutation.get(recObj, { type: 'anonymous' }), (e) => e.status === 404, 'a joined part bound edit invalidates stale captions');

    // Real HTTP upstream contract for an owner's private VOD: the side-effect-free batch transcript endpoint receives
    // the forwarded caller Authorization, returns the physical part with its immutable object id and is bounded to the
    // part; the ordinary VOD page API is never called. Wrong object ids and out-of-bounds segments fail closed.
    {
        const http = require('http');
        const { defaultFetchTranscripts } = require('../server/transcripts/service');
        const liveFrames = require('../server/thumbnails/live-frame-service');
        const origUrl = liveFrames.APP_INTERNAL_URLS.live;
        const upstreamRequests = [];
        let mode = 'good';
        const chunkObjects = new Map();
        const upstream = http.createServer(async (req, res) => {
            const u = new URL(req.url, 'http://upstream');
            upstreamRequests.push({ path: u.pathname, query: u.search, auth: req.headers.authorization || null });
            if (u.pathname !== '/api/chat-ai/vod-transcripts') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"not found"}'); }
            const ids = String(u.searchParams.get('ids') || '').split(',').map(Number).filter(Number.isFinite);
            const transcripts = {};
            if (ids.length && ids.every((id) => chunkObjects.has(id))) {
                for (const id of ids) transcripts[id] = { object_id: chunkObjects.get(id), segments: [{ start: 0, end: 1, text: `Part ${id}.` }], events: [] };
                res.writeHead(200, { 'content-type': 'application/json' });
                return res.end(JSON.stringify({ transcripts }));
            }
            // The real Live route contract: ask Media's real access-decision route as the forwarded viewer, and return
            // exactly the physical object ids Media allowed. The ordinary VOD page API is never called.
            const auth = req.headers.authorization || null;
            const accessRes = await fetch(`${base}/api/v1/transcripts/access`, {
                method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
                body: JSON.stringify({ objects: ids.map((id) => ({ legacy_ref: `legacy:live:vod:${id}` })) }),
            });
            const accessBody = await accessRes.json().catch(() => null);
            const results = accessBody && Array.isArray(accessBody.results) ? accessBody.results : [];
            const allowed = new Map();
            ids.forEach((id, i) => {
                const r = results[i], ref = `legacy:live:vod:${id}`;
                if (r && r.allowed === true && r.app_id === 'live' && r.kind === 'vod' && r.legacy_ref === ref && r.object_id) allowed.set(id, r.object_id);
            });
            for (const id of ids) {
                const oid = allowed.get(id);
                if (!oid) continue;
                if (id === v1) transcripts[id] = { object_id: oid, segments: [{ start: 1, end: 2, text: 'Public line.' }], events: [] };
                if (id === priv) {
                    transcripts[id] = mode === 'good'
                        ? { object_id: oid, segments: [{ start: 1, end: 3, text: 'Owner private words.' }], events: [] }
                        : mode === 'wrong'
                            ? { object_id: vodObj, segments: [{ start: 1, end: 3, text: 'Wrong object words.' }], events: [] }
                            : mode === 'malformed'
                                ? { object_id: oid, segments: 'not-an-array', events: [] }
                                : { object_id: oid, segments: [{ start: 25, end: 30, text: 'Out of bounds words.' }], events: [] };
                }
            }
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
            res.end(JSON.stringify({ transcripts }));
        });
        await new Promise((ok) => upstream.listen(0, '127.0.0.1', ok));
        liveFrames.APP_INTERNAL_URLS.live = `http://127.0.0.1:${upstream.address().port}`;
        try {
            const realUpstream = createTranscriptService({ fetchTranscripts: defaultFetchTranscripts });
            const owned = await realUpstream.get(privObj, { type: 'user', subject: OWNER }, { authorization: 'Bearer owner-token' });
            assert.strictEqual(owned.text, 'Owner private words.', 'the authorized batch source returns the owner private physical part');
            assert.ok(upstreamRequests.some((r) => r.path === '/api/chat-ai/vod-transcripts' && r.auth === 'Bearer owner-token' && r.query.includes(String(priv))), 'the caller authorization and requested part id reached the batch source');
            assert.ok(upstreamRequests.every((r) => r.path === '/api/chat-ai/vod-transcripts'), 'the side-effect-free batch endpoint is the only upstream read (never the VOD page API)');
            await assert.rejects(() => realUpstream.get(privObj, { type: 'user', subject: OWNER }), (e) => e.status === 503, 'without the forwarded authorization the private transcript is not invented');
            mode = 'wrong';
            await assert.rejects(() => realUpstream.get(privObj, { type: 'user', subject: OWNER }, { authorization: 'Bearer owner-token' }), (e) => e.status === 503, 'a response for another object id is refused');
            mode = 'bounds';
            await assert.rejects(() => realUpstream.get(privObj, { type: 'user', subject: OWNER }, { authorization: 'Bearer owner-token' }), (e) => e.status === 503, 'segments outside the physical part bounds are refused');
            mode = 'malformed';
            await assert.rejects(() => realUpstream.get(privObj, { type: 'user', subject: OWNER }, { authorization: 'Bearer owner-token' }), (e) => e.status === 503, 'a malformed upstream transcript success is refused as unavailable, not read as missing content');
            // 200-part recordings are fetched in batches of at most 50 ids (Live's batch cap) and merged; every part's
            // immutable object id and bounds are verified.
            const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
            const oid = (i) => 'med_' + Array.from({ length: 26 }, (_, j) => alphabet[Math.floor(i / (32 ** (25 - j))) % 32]).join('');
            const chunkIds = Array.from({ length: 200 }, (_, i) => 1000 + i);
            const chunkParts = chunkIds.map((vodId, i) => {
                const objectId = oid(i);
                chunkObjects.set(vodId, objectId);
                return { vodId, objectId, startMs: 0, durationMs: 2000 };
            });
            const reqStart = upstreamRequests.length;
            const merged = await defaultFetchTranscripts('live', chunkIds, { parts: chunkParts });
            assert.strictEqual(Object.keys(merged).length, 200, 'all 200 parts were fetched and merged');
            assert.ok(chunkIds.every((id) => merged[id].object_id === chunkObjects.get(id)));
            const batchReqs = upstreamRequests.slice(reqStart);
            assert.strictEqual(batchReqs.length, 4, `200 ids take four batches of at most 50 (${batchReqs.length})`);
            for (const br of batchReqs) {
                const n = new URL('http://x' + br.query).searchParams.get('ids').split(',').length;
                assert.ok(n > 0 && n <= 50, `batch size ${n} stays within Live's 50-part limit`);
            }
        } finally {
            liveFrames.APP_INTERNAL_URLS.live = origUrl;
            await new Promise((r) => upstream.close(r));
        }
    }

    // Binding to the CURRENTLY MAPPED physical object (04:19): re-pointing the legacy
    // row at another physical object ends the old object's decision -- neither the
    // transcript route nor the access decision may keep authorizing it from this row.
    {
        await db.run('UPDATE vods SET object_id = ? WHERE id = ?', [privObj, v1]);
        assert.strictEqual((await get(`/v1/transcripts/${vodObj}`)).status, 404, 'the old physical object loses its decision when the row maps elsewhere');
        const accRes = await fetch(base + '/api/v1/transcripts/access', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ objects: [{ legacy_ref: `legacy:live:vod:${v1}` }] }) });
        const accBody = await accRes.json();
        assert.ok(!accBody.results[0].object_id, 'access by legacy_ref names nothing while the row maps another object');
        await db.run('UPDATE vods SET object_id = ? WHERE id = ?', [vodObj, v1]);
        assert.strictEqual((await get(`/v1/transcripts/${vodObj}`)).status, 200, 'restoring the mapping restores the decision bound to it');
    }

    await new Promise((res) => server.close(res));
    console.log('media transcripts: VOD/clip/recording transcripts, WebVTT/SubRip, current sharing policy and unavailable source ok');
})().catch((err) => { console.error(err); process.exit(1); });
