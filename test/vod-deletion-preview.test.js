'use strict';
// Before a VOD is deleted (plan 16): GET /api/v1/:app/vods/:id/deletion-preview counts what goes with it (the stored
// copies its inventory names on the providers this node reaches, thumbnail, transcript, playable timelines, chapters),
// names its owner and exact UTC creation time, says the delete cannot be undone, says whether a recording or upload is
// active, stale or unknown, says what happens to the recording it is a part of, and lists every clip that depends on it
// (paged, past 500) with what happens to that clip, disclosing only what the caller may see. It reads only. The delete
// then keeps every clip (the caller chooses which to delete), and the preview's words for each clip come true.
//   node test/vod-deletion-preview.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-delprev-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        OBJECTS_PATH: dir('objects'), THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'),
        MEDIA_PUBLIC_URL: 'https://media.test',
    });
    for (const k of Object.keys(process.env)) if (/^MEDIA_(B2|R2)_/.test(k)) delete process.env[k];
    delete process.env.EVENTS_URL;
    console.log = () => {};
    console.warn = () => {};

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const vodStorage = require('../server/vod/vod-storage');
    const chunkSessions = require('../server/vod/chunk-sessions');
    const recordings = require('../server/vod/recordings');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await db.upsertApp({ app_id: 'games', api_key: 'games-key' });
    const raw = db.getDb();
    const file = (d, name) => { const p = path.join(d, name); fs.writeFileSync(p, Buffer.alloc(64, 1)); return p; };

    // A source timeline: init + two 2 s media segments; `extra` adds a rendition with no init (it plays nothing).
    const cut = async (objectId, extra = false) => {
        for (const seq of [0, 1, 2]) {
            await raw.prepare(`INSERT INTO media_timeline (object_id, rendition, seq, name, start_ms, end_ms, key, byte_length, sha256)
                 VALUES (?, 'source', ?, ?, ?, ?, ?, 10, 'x')`).run(objectId, seq, seq ? `s${seq}.m4s` : 'init.mp4',
                seq ? (seq - 1) * 2000 : 0, seq ? seq * 2000 : 0, `${objectId}/k${seq}`);
        }
        if (extra) {
            await raw.prepare(`INSERT INTO media_timeline (object_id, rendition, seq, name, start_ms, end_ms, key, byte_length, sha256)
                 VALUES (?, '720p', 1, 's1.m4s', 0, 2000, ?, 10, 'x')`).run(objectId, `${objectId}/720-1`);
        }
    };
    const vod = async (id, title, { fileName = `vod-live-${id}.webm`, visibility = 'private' } = {}) => {
        const f = fileName ? file(process.env.VOD_PATH, fileName) : null;
        await raw.prepare(`INSERT INTO vods (id, app_id, user_id, stream_id, title, file_path, file_size, is_public, visibility, duration_seconds,
             thumbnail_url, ai_transcript, created_at, storage_provider) OVERRIDING SYSTEM VALUE
             VALUES (?, 'live', 5, 77, ?, ?, 64, 0, ?, 600, '/t/vod.jpg', 'hello', '2026-12-12 21:30:05', 'local')`).run(id, title, f, visibility);
        await model.sync('vod', id);
        return { file: f, object: (await db.get('SELECT object_id FROM vods WHERE id = ?', [id])).object_id };
    };

    const v1 = await vod(1, 'Friday stream');
    const v2 = await vod(2, 'Friday stream (Part 2)');
    const v3 = await vod(3, 'Friday stream (Part 3)');
    const vodFile = v1.file, vodObject = v1.object;
    assert.ok(vodObject && v2.object && v3.object, 'the VODs have objects');
    await cut(vodObject, true);
    await cut(v2.object);
    await cut(v3.object);
    await raw.prepare(`INSERT INTO media_timeline_markers (object_id, marker_id, at_ms, kind) VALUES (?, 'c1', 0, 'chapter'), (?, 'h1', 1000, 'highlight')`).run(vodObject, vodObject);

    // Clips that depend on VOD 1. Their owners and visibility decide who may learn of them.
    const clip = async (id, cols) => {
        const names = Object.keys(cols);
        await raw.prepare(`INSERT INTO clips (id, app_id, ${names.join(', ')}) OVERRIDING SYSTEM VALUE VALUES (?, 'live', ${names.map(() => '?').join(', ')})`)
            .run(id, ...names.map((k) => cols[k]));
        await model.sync('clip', id);
    };
    const pub = { is_public: 1, visibility: 'public', status: 'ready' };
    await clip(10, { vod_id: 1, user_id: 5, title: 'Own file', file_path: file(process.env.CLIPS_PATH, 'clip-10.webm'), storage_provider: 'local', auto_generated: 0, ...pub });
    await clip(11, { vod_id: 1, user_id: 5, title: 'Virtual', storage_provider: 'timeline', auto_generated: 1, start_time: 1, end_time: 3, ...pub });
    await clip(12, { vod_id: 1, user_id: 8, title: 'Being cut', storage_provider: 'local', is_public: 1, visibility: 'public', status: 'processing' });
    await clip(14, { vod_id: 1, user_id: 8, title: 'Someone else\'s private clip', file_path: file(process.env.CLIPS_PATH, 'clip-14.webm'), is_public: 0, visibility: 'private', status: 'ready' });
    await clip(16, { vod_id: 1, user_id: 8, title: 'Someone else\'s public clip', file_path: file(process.env.CLIPS_PATH, 'clip-16.webm'), ...pub });
    await clip(17, { vod_id: 1, user_id: 5, title: 'Window past the end', storage_provider: 'timeline', start_time: 100, end_time: 200, ...pub });
    await raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, file_path, is_public, visibility, status)
         OVERRIDING SYSTEM VALUE VALUES (13, 'games', 1, 9, 'Not live''s', 'g.webm', 1, 'public', 'ready')`).run();

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    const server = http.createServer(app);

    try {
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}/api/v1`;
        const call = async (method, p, headers = {}) => {
            const res = await fetch(base + p, { method, headers: { authorization: 'Bearer live-key', ...headers } });
            return { status: res.status, json: await res.json().catch(() => null) };
        };
        const preview = async (id, headers, q = '') => {
            const r = await call('GET', `/live/vods/${id}/deletion-preview${q}`, headers);
            assert.strictEqual(r.status, 200, JSON.stringify(r.json));
            return r.json;
        };

        // (3) Surviving parts: VOD 2 is part 2 of 3, and part 3's VOD is already gone, so it neither stays nor plays.
        await recordings.setParts('live', 'stream:77', [1, 2, 3]);
        const recId = (await db.get('SELECT recording_object_id FROM media_recording_parts WHERE vod_id = 2')).recording_object_id;
        await db.run('DELETE FROM vods WHERE id = 3');
        let p = await preview(2);
        assert.deepStrictEqual(p.recording, { id: recId, part: 2, parts: 3, parts_staying: 1, plays_now: false, stops_playing: false },
            'only a part whose VOD still exists stays; a recording missing a part plays nothing already');

        // The recording re-formed over two parts plays whole, and deleting either part stops all of it.
        await recordings.setParts('live', 'stream:77', [1, 2]);
        await clip(15, { vod_id: 1, recording_object_id: recId, user_id: 5, title: 'Over the join', storage_provider: 'timeline', start_time: 1, end_time: 5, ...pub });
        p = await preview(2);
        assert.deepStrictEqual(p.recording, { id: recId, part: 2, parts: 2, parts_staying: 1, plays_now: true, stops_playing: true },
            'a recording plays whole or not at all');
        assert.deepStrictEqual(p.clips.items.map((c) => [c.id, c.after, c.over_recording]), [[15, 'stops_playing', true]],
            'a clip over the recording depends on every part, not just the one its vod_id names');

        // (1) Copies come from the VOD's inventory, checked against what this node reaches: a configured provider's copy
        // goes, an unconfigured one's stays.
        await db.run("INSERT INTO media_locations (object_id, provider, key, state) VALUES (?, 'b2', 'vods/vod-live-1.webm', 'present'), (?, 'r2', 'vods/vod-live-1.webm', 'present')",
            [vodObject, vodObject]);
        const realConfigured = vodStorage.providerConfigured;
        vodStorage.providerConfigured = (name) => name === 'b2';
        try { p = await preview(1); } finally { vodStorage.providerConfigured = realConfigured; }
        assert.deepStrictEqual(p.goes_with_it.copies, ['b2', 'local'], 'the copies the inventory names on reachable providers');
        assert.deepStrictEqual(p.copies_staying, ['r2'], 'a copy on a provider this node does not reach is not claimed as removed');
        p = await preview(1);
        assert.deepStrictEqual([p.goes_with_it.copies, p.copies_staying], [['local'], ['b2', 'r2']], 'nothing configured: only the disk copy goes');

        assert.deepStrictEqual(p.vod, { id: 1, title: 'Friday stream', owner_user_id: 5, stream_id: 77, created_at: '2026-12-12T21:30:05Z', timezone: 'UTC' },
            'the exact owner and creation time, with its zone');
        assert.strictEqual(p.irreversible, true, 'a delete cannot be undone');
        assert.strictEqual(p.can_delete, true);
        assert.strictEqual(p.blocked, null);
        assert.strictEqual(p.goes_with_it.thumbnail, true);
        assert.strictEqual(p.goes_with_it.transcript, true);
        assert.strictEqual(p.goes_with_it.ai_overview, false);
        // (3) Playable timelines: the init is not a segment, and a rendition with no init plays nothing.
        assert.deepStrictEqual(p.goes_with_it.timelines, [{ rendition: 'source', segments: 2, duration_ms: 4000 }]);
        assert.strictEqual(p.goes_with_it.timeline_segments, 2);
        assert.strictEqual(p.goes_with_it.chapters, 1);
        assert.strictEqual(p.goes_with_it.highlights, 1);
        assert.strictEqual(p.recording.part, 1);
        assert.deepStrictEqual(p.not_counted_here, ['comments', 'ai_notes', 'rundown', 'pastes', 'feed'], 'other services\' items are named, not guessed');

        // (2)+(3) The app key sees every clip of its own (never another app's), each with what actually happens to it.
        assert.strictEqual(p.clips.scope, 'all');
        assert.strictEqual(p.clips.total, 7, 'the app\'s own clips of this VOD and of its recording only');
        assert.deepStrictEqual(p.clips.items.map((c) => [c.id, c.after]), [[10, 'keeps_playing'], [11, 'stops_playing'], [12, 'cannot_finish'],
            [14, 'keeps_playing'], [15, 'stops_playing'], [16, 'keeps_playing'], [17, 'not_playing_now']]);
        assert.deepStrictEqual([p.clips.keeps_playing, p.clips.stops_playing, p.clips.cannot_finish, p.clips.not_playing_now], [3, 2, 1, 1]);
        assert.deepStrictEqual(p.clips.items.slice(0, 2).map((c) => [c.user_id, c.auto_generated]), [[5, false], [5, true]], 'whose each clip is');
        assert.strictEqual(p.clips.next_after, null);

        // (2) Acting for the VOD's owner: their own clips and other people's public, ready ones. Another person's private
        // clip, or one still being cut, is not listed and not counted.
        p = await preview(1, { 'x-ov-user-id': '5' });
        assert.strictEqual(p.clips.scope, 'yours_and_public');
        assert.deepStrictEqual(p.clips.items.map((c) => c.id), [10, 11, 15, 16, 17]);
        assert.strictEqual(p.clips.total, 5);
        assert.strictEqual(p.clips.cannot_finish, 0, 'someone else\'s clip in the making is not disclosed');
        assert.ok(!JSON.stringify(p).includes('private clip'), 'nothing of another person\'s private clip');

        // (3) Paged: a cursor walks every item; the counts stay over all of them.
        const page1 = await preview(1, {}, '?clips_limit=3');
        assert.deepStrictEqual([page1.clips.items.map((c) => c.id), page1.clips.next_after, page1.clips.total], [[10, 11, 12], 12, 7]);
        const page3 = await preview(1, {}, '?clips_limit=3&clips_after=15');
        assert.deepStrictEqual([page3.clips.items.map((c) => c.id), page3.clips.next_after, page3.clips.stops_playing], [[16, 17], null, 2]);

        // (4) What a delete would cut short: active, stale or unknown, never a stale flag passed off as a live recording.
        assert.deepStrictEqual(p.ongoing, { recording: { state: 'none', last_activity_at: null }, upload: { state: 'none', last_activity_at: null }, stops_on_delete: false });
        await raw.prepare('UPDATE vods SET is_recording = 1 WHERE id = 1').run();
        const now = new Date();
        fs.utimesSync(vodFile, now, now);
        p = await preview(1);
        assert.deepStrictEqual([p.ongoing.recording.state, p.ongoing.stops_on_delete], ['active', true], 'its file is still growing: the delete stops it');
        const hourAgo = new Date(Date.now() - 3600_000);
        fs.utimesSync(vodFile, hourAgo, hourAgo);
        p = await preview(1);
        assert.deepStrictEqual([p.ongoing.recording.state, p.ongoing.stops_on_delete], ['stale', false],
            'flagged but nothing written for an hour: stale, nothing to cut short');
        assert.ok(Math.abs(Date.parse(p.ongoing.recording.last_activity_at) - hourAgo.getTime()) < 2000, 'when it last wrote, in UTC');
        chunkSessions.sessions.set(1, { lastChunkAt: Date.now() - chunkSessions.CHUNK_SESSION_IDLE_MS - 1000 });
        p = await preview(1);
        assert.deepStrictEqual([p.ongoing.upload.state, p.ongoing.recording.state, p.ongoing.stops_on_delete], ['stale', 'stale', false], 'an idle chunk session is stale');
        chunkSessions.sessions.set(1, { lastChunkAt: Date.now() });
        p = await preview(1);
        assert.deepStrictEqual([p.ongoing.upload.state, p.ongoing.recording.state, p.ongoing.stops_on_delete], ['active', 'active', true], 'a chunk just arrived');
        chunkSessions.sessions.delete(1);
        await raw.prepare("INSERT INTO vods (id, app_id, user_id, title, is_recording, visibility) OVERRIDING SYSTEM VALUE VALUES (4, 'live', 5, 'No file yet', 1, 'private')").run();
        p = await preview(4);
        assert.deepStrictEqual([p.ongoing.recording.state, p.ongoing.stops_on_delete], ['unknown', null], 'flagged with no file to look at: unknown, not "not recording"');
        await raw.prepare('UPDATE vods SET is_recording = 0 WHERE id IN (1, 4)').run();

        // (3) Past 500: a VOD with 503 clips lists 500, then the rest from the cursor; the counts cover all 503.
        await raw.prepare(`INSERT INTO clips (app_id, vod_id, user_id, title, file_path, is_public, visibility, status)
             SELECT 'live', 4, 5, 'c' || g, 'c' || g || '.webm', 1, 'public', 'ready' FROM generate_series(1, 503) g`).run();
        const big1 = await preview(4, {}, '?clips_limit=9999');
        assert.deepStrictEqual([big1.clips.limit, big1.clips.items.length, big1.clips.total, big1.clips.keeps_playing], [500, 500, 503, 503]);
        assert.strictEqual(big1.clips.next_after, big1.clips.items[499].id);
        const big2 = await preview(4, {}, `?clips_after=${big1.clips.next_after}`);
        assert.deepStrictEqual([big2.clips.items.length, big2.clips.next_after], [3, null], 'the rest, and no further page');

        // Who may ask: the same as who may delete. Another user's private VOD is missing; another app cannot name it.
        assert.strictEqual((await call('GET', '/live/vods/1/deletion-preview', { 'x-ov-user-id': '6' })).status, 404, 'someone else: as if missing');
        assert.strictEqual((await call('GET', '/games/vods/1/deletion-preview', { authorization: 'Bearer games-key' })).status, 404, 'another app');
        assert.strictEqual((await call('GET', '/live/vods/1/deletion-preview', { authorization: '' })).status, 401, 'no key');

        // A retention hold blocks the delete, and the preview says so.
        const hold = await db.get(`INSERT INTO media_holds (object_id, kind, reason) VALUES (?, 'evidence', 'test') RETURNING id`, [vodObject]);
        p = await preview(1);
        assert.strictEqual(p.can_delete, false);
        assert.strictEqual(p.blocked.code, 'media.object.held');
        assert.strictEqual((await call('DELETE', '/live/vods/1')).status, 409, 'the delete agrees');
        // A hold lookup that fails is not "no hold": the preview does not promise the delete is free, and the delete
        // does not go ahead on a VOD it could not check. The hold is still on while the lookup fails.
        const realGet = db.get;
        db.get = async (sql, ...rest) => {
            if (/media_holds/.test(String(sql))) throw new Error('statement timeout');
            return await realGet(sql, ...rest);
        };
        let failedPreview, failedDelete;
        try {
            failedPreview = await call('GET', '/live/vods/1/deletion-preview');
            failedDelete = await call('DELETE', '/live/vods/1');
        } finally { db.get = realGet; }
        assert.strictEqual(failedPreview.status, 500, `a failed hold lookup is not "can delete": ${JSON.stringify(failedPreview.json)}`);
        assert.strictEqual(failedDelete.status, 500, 'the delete refuses a VOD whose hold it could not check');
        assert.ok(await db.get('SELECT id FROM vods WHERE id = 1'), 'the held VOD is still there');
        await db.run('UPDATE media_holds SET released_at = ov_now() WHERE id = ?', [hold.id]);

        // The preview changed nothing.
        assert.ok(fs.existsSync(vodFile), 'the file is still there');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clips WHERE vod_id = 1')).n), 8);

        // The delete keeps every clip (none is deleted blindly), and what the preview said of each comes true.
        assert.strictEqual((await call('DELETE', '/live/vods/1')).status, 200);
        assert.strictEqual((await call('GET', '/live/vods/1/deletion-preview')).status, 404, 'a deleted VOD has nothing to preview');
        assert.strictEqual((await call('GET', '/live/clips/10')).status, 200, 'the clip with its own file stays');
        assert.ok(fs.existsSync(path.join(process.env.CLIPS_PATH, 'clip-10.webm')), 'and keeps its bytes');
        assert.strictEqual((await call('GET', '/live/clips/11')).status, 200, 'the virtual clip stays listed until its owner deletes it');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM media_timeline WHERE object_id = ?', [vodObject])).n), 0,
            'the segments it played over are gone, as the preview said');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clips WHERE vod_id = 1')).n), 8, 'no clip was deleted with the VOD');
    } finally {
        await new Promise((r) => server.close(r));
    }
    process.stdout.write('vod deletion preview: inventory copies, visible clips, parts and playable timelines, paging, active/stale/unknown; reads only; clips stay\n');
    process.exit(0);
})().catch((err) => { process.stderr.write(String(err && err.stack || err) + '\n'); process.exit(1); });
