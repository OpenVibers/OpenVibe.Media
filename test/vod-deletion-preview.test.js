'use strict';
// Before a VOD is deleted (plan 16): GET /api/v1/:app/vods/:id/deletion-preview counts what goes with it (the stored
// copies its inventory names on the providers this node reaches, thumbnail, transcript, playable timelines, chapters),
// names its owner and exact UTC creation time, says the delete cannot be undone, says whether a recording or upload is
// active, stale or unknown, says what happens to the recording it is a part of, and lists every clip that depends on it
// (paged, past 500; UTC clips included) with what happens to that clip, disclosing only what the caller may see. A
// canonical broadcast part's writer counts as ongoing, a pending copy is not counted as removed, and a fate reads the
// timeline fresh (an init and a segment) and a file clip's file. It reads only. The delete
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
        // The recording's joined rows are a 20 s warm cache for players; the preview answers for now. A part whose
        // timeline went since the last read leaves a recording that plays nothing, and the preview says so at once.
        const v2Rows = await db.all('SELECT * FROM media_timeline WHERE object_id = ? ORDER BY seq', [v2.object]);
        await db.run('DELETE FROM media_timeline WHERE object_id = ?', [v2.object]);
        p = await preview(2);
        assert.deepStrictEqual([p.recording.plays_now, p.recording.stops_playing, p.clips.items[0].after], [false, false, 'not_playing_now'],
            'read past the warm cache: a recording missing a part\'s timeline plays nothing now');
        await cut(v2.object);
        assert.strictEqual(v2Rows.length, 3);
        p = await preview(2);
        assert.deepStrictEqual([p.recording.plays_now, p.clips.items[0].after], [true, 'stops_playing'], 'and plays again once it is back');

        // (1) Copies come from the VOD's inventory, checked against what this node reaches: a configured provider's copy
        // goes, an unconfigured one's stays.
        await db.run("INSERT INTO media_locations (object_id, provider, key, state) VALUES (?, 'b2', 'vods/vod-live-1.webm', 'present'), (?, 'r2', 'vods/vod-live-1.webm', 'present')",
            [vodObject, vodObject]);
        const realConfigured = vodStorage.providerConfigured;
        vodStorage.providerConfigured = (name) => name === 'b2';
        try { p = await preview(1); } finally { vodStorage.providerConfigured = realConfigured; }
        assert.deepStrictEqual(p.goes_with_it.copies, ['b2', 'local'], 'the copies the inventory names on reachable providers');
        assert.deepStrictEqual(p.copies_staying, ['r2'], 'a copy on a provider this node does not reach is not claimed as removed');
        assert.deepStrictEqual(p.copies_unconfirmed, []);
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
             SELECT 'live', 4, 5, 'c' || g, ?, 1, 'public', 'ready' FROM generate_series(1, 503) g`).run(path.join(process.env.CLIPS_PATH, 'clip-10.webm'));
        const big1 = await preview(4, {}, '?clips_limit=9999');
        assert.deepStrictEqual([big1.clips.limit, big1.clips.items.length, big1.clips.total, big1.clips.keeps_playing], [500, 500, 503, 503]);
        assert.strictEqual(big1.clips.next_after, big1.clips.items[499].id);
        const big2 = await preview(4, {}, `?clips_after=${big1.clips.next_after}`);
        assert.deepStrictEqual([big2.clips.items.length, big2.clips.next_after], [3, null], 'the rest, and no further page');

        // UTC clips (clip/utc-store.js) are created with vod_id = null and tied to their source by media_utc_clips: the
        // canonical object they cut (object_id) and the source the window pinned (source.pinObjectId / vodId). An
        // accepted one in flight over this VOD cannot finish once it goes; a published one has its own rows and keeps
        // playing. Each is disclosed by the clip rule (UTC clips are private: the app, or their own user).
        const v5 = await vod(5, 'UTC source');
        await cut(v5.object);
        const utcClip = async (id, { userId, status, objectId, source }) => {
            await clip(id, { vod_id: null, user_id: userId, title: `UTC ${id}`, utc_clip: true, visibility: 'private', is_public: 0, status,
                start_time: 0, end_time: 2 });
            const clipObject = (await db.get('SELECT object_id FROM clips WHERE id = ?', [id])).object_id;
            await db.run(`INSERT INTO media_utc_clips (scope_key, request_hash, app_id, object_id, principal, axis, from_ms, to_ms, source,
                clip_id, clip_object_id, job_id, accepted) VALUES (?, 'h', 'live', ?, '{}'::jsonb, 'elapsed', 0, 2000, ?::jsonb, ?, ?, ?, '{}'::jsonb)`,
            [`scope-${id}`, objectId, JSON.stringify(source), id, clipObject, `job-${id}`]);
            return clipObject;
        };
        await utcClip(9001, { userId: 5, status: 'processing', objectId: 'obj_broadcast_of_5', source: { pinObjectId: v5.object, vodId: 5, format: 'utc-v1' } });
        await cut(await utcClip(9002, { userId: 5, status: 'ready', objectId: v5.object, source: { pinObjectId: v5.object, vodId: null, format: 'static-v1' } }));
        await utcClip(9003, { userId: 8, status: 'processing', objectId: 'obj_broadcast_of_5', source: { pinObjectId: v5.object, vodId: 5, format: 'utc-v1' } });
        await utcClip(9004, { userId: 5, status: 'processing', objectId: v2.object, source: { pinObjectId: v2.object, vodId: 2, format: 'utc-v1' } });
        await utcClip(9005, { userId: 5, status: 'processing', objectId: recId, source: { pinObjectId: v1.object, vodId: 1, format: 'utc-v1' } });
        // (4) A clip whose own timeline has media segments and no init plays nothing; nor does a file clip whose file is gone.
        await clip(9010, { vod_id: 5, user_id: 5, title: 'No init', storage_provider: 'timeline', ...pub });
        const noInit = (await db.get('SELECT object_id FROM clips WHERE id = 9010')).object_id;
        await raw.prepare(`INSERT INTO media_timeline (object_id, rendition, seq, name, start_ms, end_ms, key, byte_length, sha256)
             VALUES (?, 'source', 1, 's1.m4s', 0, 2000, ?, 10, 'x')`).run(noInit, `${noInit}/k1`);
        await clip(9011, { vod_id: 5, user_id: 5, title: 'File gone', file_path: path.join(tmp, 'nowhere', 'clip-9011.webm'), storage_provider: 'local', ...pub });
        p = await preview(5);
        assert.deepStrictEqual(p.clips.items.map((c) => [c.id, c.after, c.utc]), [[9001, 'cannot_finish', true], [9002, 'keeps_playing', true],
            [9003, 'cannot_finish', true], [9010, 'not_playing_now', false], [9011, 'not_playing_now', false]],
            'UTC clips over or pinned to this VOD are listed with their fate; a timeline with no init or a missing file plays nothing');
        assert.deepStrictEqual([p.clips.total, p.clips.cannot_finish, p.clips.keeps_playing, p.clips.not_playing_now], [5, 2, 1, 2]);
        p = await preview(5, { 'x-ov-user-id': '5' });
        assert.deepStrictEqual(p.clips.items.map((c) => c.id), [9001, 9002, 9010, 9011], 'someone else\'s private UTC clip is not disclosed');
        p = await preview(2);
        assert.deepStrictEqual(p.clips.items.map((c) => [c.id, c.after, c.over_recording]), [[15, 'stops_playing', true], [9004, 'cannot_finish', false],
            [9005, 'cannot_finish', true]], 'a UTC clip over this part or over its recording');

        // (4) Copies: a pending copy is not a copy the delete removes; the delete still tries that provider.
        await db.run("INSERT INTO media_locations (object_id, provider, key, state) VALUES (?, 'b2', 'vods/vod-live-5.webm', 'pending')", [v5.object]);
        vodStorage.providerConfigured = (name) => name === 'b2';
        try { p = await preview(5); } finally { vodStorage.providerConfigured = realConfigured; }
        assert.deepStrictEqual([p.goes_with_it.copies, p.copies_unconfirmed, p.copies_staying], [['local'], ['b2'], []],
            'a pending copy is unconfirmed, not counted as removed');

        // (5) The delete's own rule for the copies that stay (vod-storage.expectedRemotes): B2 once the VOD left local,
        // R2 while it plays from R2, reported failed/not_configured on a node without them. With no inventory yet
        // (no object), the preview names the same copies as staying, and the delete then says so of each.
        const unsynced = async (id, provider) => {
            await raw.prepare(`INSERT INTO vods (id, app_id, user_id, stream_id, title, file_path, file_size, is_public, visibility, created_at,
                 storage_provider, storage_key) OVERRIDING SYSTEM VALUE VALUES (?, 'live', 5, 79, 'Moved', ?, 64, 0, 'private', '2026-12-12 21:30:05', ?, ?)`)
                .run(id, file(process.env.VOD_PATH, `vod-live-${id}.webm`), provider, `vods/vod-live-${id}.webm`);
        };
        await unsynced(30, 'local');   // restored to local, its B2 copy kept (storage_key)
        await unsynced(31, 'r2');      // promoted to R2, its canonical B2 copy kept
        for (const [id, staying] of [[30, ['b2']], [31, ['b2', 'r2']]]) {
            p = await preview(id);
            assert.deepStrictEqual([p.goes_with_it.copies, p.copies_unconfirmed, p.copies_staying], [['local'], [], staying],
                `VOD ${id}: the copies the delete reports as not configured here are the ones the preview says stay`);
            const del = await call('DELETE', `/live/vods/${id}`);
            assert.strictEqual(del.status, 200, JSON.stringify(del.json));
            assert.deepStrictEqual(del.json.deletion.copies.filter((c) => c.reason === 'not_configured').map((c) => c.where).sort(), staying,
                `VOD ${id}: the delete keeps what the preview said stays`);
        }

        // Canonical broadcast parts are written by the canonical recorder: the row says is_recording = 0 with no file
        // (broadcasts/authority.js), so only media_broadcast_parts can tell. A writing part under a live lease is
        // active; any other listed part is unknown, as /ingest answers it; a failed lookup is a 500, never "none".
        await raw.prepare("INSERT INTO vods (id, app_id, user_id, stream_id, title, is_recording, visibility) OVERRIDING SYSTEM VALUE VALUES (6, 'live', 5, 78, 'Canonical part', 0, 'private')").run();
        const broadcast = await model.createObject({ app_id: 'live', owner_subject: 'usr_5', kind: 'asset', lifecycle_status: 'ready', mime_type: 'video/mp4', visibility: 'private' });
        await db.run(`INSERT INTO media_broadcasts (object_id, owner_subject, source_key, revision, state, generation, changed_at)
            VALUES (?, 'usr_5', 'source-5', 1, 'live', 1, ?)`, [broadcast, new Date().toISOString()]);
        await db.run('INSERT INTO media_broadcast_live_aliases (live_stream_id, object_id) VALUES (78, ?)', [broadcast]);
        await db.run(`INSERT INTO media_broadcast_parts (object_id, part_id, live_stream_id, legacy_vod_id, generation, owner_fence_digest,
            journal_lineage, lease_until_at, state, from_ms, gap_reason, manifest_digest)
            VALUES (?, 'part1', 78, 6, 1, ?, 'epoch_1', ?, 'writing', 0, 'unknown', ?)`, [broadcast, 'a'.repeat(64), new Date(Date.now() + 60_000).toISOString(), 'b'.repeat(64)]);
        p = await preview(6);
        assert.deepStrictEqual(p.ongoing, { recording: { state: 'active', last_activity_at: null, authority: 'canonical' },
            upload: { state: 'none', last_activity_at: null }, stops_on_delete: true }, 'the canonical writer holds a live lease: the delete cuts it');
        await db.run('UPDATE media_broadcast_parts SET lease_until_at = ? WHERE legacy_vod_id = 6', [new Date(Date.now() - 60_000).toISOString()]);
        p = await preview(6);
        assert.deepStrictEqual([p.ongoing.recording.state, p.ongoing.stops_on_delete], ['unknown', null], 'a lapsed lease proves nothing idle');
        await db.run("UPDATE media_broadcast_parts SET state = 'fenced', lease_until_at = ? WHERE legacy_vod_id = 6", [new Date(Date.now() + 60_000).toISOString()]);
        p = await preview(6);
        assert.deepStrictEqual([p.ongoing.recording.state, p.ongoing.stops_on_delete], ['unknown', null], 'a fenced part is unknown');
        {
            const realGet = db.get;
            db.get = async (sql, ...rest) => {
                if (/media_broadcast_parts/.test(String(sql))) throw new Error('statement timeout');
                return await realGet(sql, ...rest);
            };
            let failed;
            try { failed = await call('GET', '/live/vods/6/deletion-preview'); } finally { db.get = realGet; }
            assert.strictEqual(failed.status, 500, 'a failed canonical lookup is not "nothing ongoing"');
        }

        // A clip over a recording plays from the parts its window touches (recordings.windowRows), even while another
        // part is not cut yet and the recording as a whole plays nothing. Deleting any part still stops it: the
        // recording then names a part with no VOD, and no window over it plays.
        const w1 = await vod(40, 'Saturday stream');
        const w2 = await vod(41, 'Saturday stream (Part 2)');
        await vod(42, 'Saturday stream (Part 3)');
        await cut(w1.object);
        await cut(w2.object);
        await recordings.setParts('live', 'stream:80', [40, 41, 42]);
        const rec2 = (await db.get('SELECT recording_object_id FROM media_recording_parts WHERE vod_id = 41')).recording_object_id;
        await clip(18, { vod_id: 40, recording_object_id: rec2, user_id: 5, title: 'Within part 1', storage_provider: 'timeline', start_time: 1, end_time: 3, ...pub });
        const clip18 = await model.getObject((await db.get('SELECT object_id FROM clips WHERE id = 18')).object_id);
        const hls = require('../server/objects/hls');
        assert.ok((await hls.timelineOf(clip18, { derive: false })).rows.some((r) => Number(r.seq) > 0), 'the clip plays now from part 1 alone');
        p = await preview(41);
        assert.deepStrictEqual([p.recording.plays_now, p.recording.stops_playing], [false, false], 'part 3 is not cut: the recording plays nothing whole');
        assert.deepStrictEqual(p.clips.items.map((c) => [c.id, c.after, c.over_recording]), [[18, 'stops_playing', true]],
            'a clip over the recording that plays from other parts still stops when this part goes');
        assert.strictEqual((await call('DELETE', '/live/vods/41')).status, 200);
        assert.ok(!(await hls.timelineOf(clip18, { derive: false, fresh: true })).rows.some((r) => Number(r.seq) > 0), 'and after the delete it plays nothing, as the preview said');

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
