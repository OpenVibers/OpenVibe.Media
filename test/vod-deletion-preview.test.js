'use strict';
// Before a VOD is deleted (plan 16): GET /api/v1/:app/vods/:id/deletion-preview counts what goes with it (stored copies,
// thumbnail, transcript, timeline segments, chapters), names its owner and exact UTC creation time, says the delete
// cannot be undone, and lists every clip cut from it with what happens to that clip. It reads only. The delete then
// keeps every clip (the caller chooses which to delete), and the preview's words for each clip come true.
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
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await db.upsertApp({ app_id: 'games', api_key: 'games-key' });
    const raw = db.getDb();
    const file = (d, name) => { const p = path.join(d, name); fs.writeFileSync(p, Buffer.alloc(64, 1)); return p; };

    const vodFile = file(process.env.VOD_PATH, 'vod-live-1-1.webm');
    await raw.prepare(`INSERT INTO vods (id, app_id, user_id, stream_id, title, file_path, is_public, visibility, duration_seconds,
         thumbnail_url, ai_transcript, created_at, storage_provider) OVERRIDING SYSTEM VALUE
         VALUES (1, 'live', 5, 77, 'Friday stream', ?, 0, 'private', 600, '/t/vod-1.jpg', 'hello', '2026-12-12 21:30:05', 'local')`).run(vodFile);
    await model.sync('vod', 1);
    const vodObject = (await db.get('SELECT object_id FROM vods WHERE id = 1')).object_id;
    assert.ok(vodObject, 'the VOD has an object');
    // Two segments and a chapter and a highlight on the VOD's timeline.
    for (const seq of [0, 1]) {
        await raw.prepare(`INSERT INTO media_timeline (object_id, rendition, seq, name, start_ms, end_ms, key, byte_length, sha256)
             VALUES (?, 'source', ?, ?, ?, ?, ?, 10, 'x')`).run(vodObject, seq, `s${seq}.m4s`, seq * 2000, seq * 2000 + 2000, `k${seq}`);
    }
    await raw.prepare(`INSERT INTO media_timeline_markers (object_id, marker_id, at_ms, kind) VALUES (?, 'c1', 0, 'chapter'), (?, 'h1', 1000, 'highlight')`).run(vodObject, vodObject);

    // Clips cut from it: one with its own file (the streamer's), one virtual over the VOD's segments (the AI's), one
    // still being cut (another person's), and another app's clip naming the same id, never listed.
    await raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, file_path, is_public, visibility, status, storage_provider, auto_generated)
         OVERRIDING SYSTEM VALUE VALUES (10, 'live', 1, 5, 'Own file', ?, 1, 'public', 'ready', 'local', 0)`).run(file(process.env.CLIPS_PATH, 'clip-10.webm'));
    await raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, is_public, visibility, status, storage_provider, auto_generated)
         OVERRIDING SYSTEM VALUE VALUES (11, 'live', 1, 5, 'Virtual', 1, 'public', 'ready', 'timeline', 1)`).run();
    await model.sync('clip', 11);
    await raw.prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, is_public, visibility, status, storage_provider)
         OVERRIDING SYSTEM VALUE VALUES (12, 'live', 1, 8, 'Being cut', 1, 'public', 'processing', 'local')`).run();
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

        let r = await call('GET', '/live/vods/1/deletion-preview');
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        const p = r.json;
        assert.deepStrictEqual(p.vod, { id: 1, title: 'Friday stream', owner_user_id: 5, stream_id: 77, created_at: '2026-12-12T21:30:05Z', timezone: 'UTC' },
            'the exact owner and creation time, with its zone');
        assert.strictEqual(p.irreversible, true, 'a delete cannot be undone');
        assert.strictEqual(p.can_delete, true);
        assert.strictEqual(p.blocked, null);
        assert.deepStrictEqual(p.ongoing, { recording: false, upload: false, stops_on_delete: false });
        assert.deepStrictEqual(p.goes_with_it.copies, ['local'], 'the copy on disk; no remote is configured');
        assert.strictEqual(p.goes_with_it.thumbnail, true);
        assert.strictEqual(p.goes_with_it.transcript, true);
        assert.strictEqual(p.goes_with_it.ai_overview, false);
        assert.strictEqual(p.goes_with_it.timeline_segments, 2);
        assert.strictEqual(p.goes_with_it.chapters, 1);
        assert.strictEqual(p.goes_with_it.highlights, 1);
        assert.deepStrictEqual(p.not_counted_here, ['comments', 'ai_notes', 'rundown', 'pastes', 'feed'], 'other services\' items are named, not guessed');
        assert.strictEqual(p.clips.total, 3, 'the app\'s own clips of this VOD only');
        assert.deepStrictEqual(p.clips.items.map((c) => [c.id, c.after]), [[10, 'keeps_playing'], [11, 'stops_playing'], [12, 'cannot_finish']]);
        assert.deepStrictEqual([p.clips.keeps_playing, p.clips.stops_playing, p.clips.cannot_finish], [1, 1, 1]);
        assert.deepStrictEqual(p.clips.items.map((c) => [c.user_id, c.auto_generated]), [[5, false], [5, true], [8, false]], 'whose each clip is');

        // A recording still going is named: the delete would stop it.
        await raw.prepare('UPDATE vods SET is_recording = 1 WHERE id = 1').run();
        r = await call('GET', '/live/vods/1/deletion-preview');
        assert.deepStrictEqual(r.json.ongoing, { recording: true, upload: false, stops_on_delete: true });
        await raw.prepare('UPDATE vods SET is_recording = 0 WHERE id = 1').run();

        // Who may ask: the same as who may delete. Another user's private VOD is missing; another app cannot name it.
        assert.strictEqual((await call('GET', '/live/vods/1/deletion-preview', { 'x-ov-user-id': '5' })).status, 200, 'its owner');
        assert.strictEqual((await call('GET', '/live/vods/1/deletion-preview', { 'x-ov-user-id': '6' })).status, 404, 'someone else: as if missing');
        assert.strictEqual((await call('GET', '/games/vods/1/deletion-preview', { authorization: 'Bearer games-key' })).status, 404, 'another app');
        assert.strictEqual((await call('GET', '/live/vods/1/deletion-preview', { authorization: '' })).status, 401, 'no key');

        // A retention hold blocks the delete, and the preview says so.
        const hold = await db.get(`INSERT INTO media_holds (object_id, kind, reason) VALUES (?, 'evidence', 'test') RETURNING id`, [vodObject]);
        r = await call('GET', '/live/vods/1/deletion-preview');
        assert.strictEqual(r.json.can_delete, false);
        assert.strictEqual(r.json.blocked.code, 'media.object.held');
        assert.strictEqual((await call('DELETE', '/live/vods/1')).status, 409, 'the delete agrees');
        await db.run('UPDATE media_holds SET released_at = ov_now() WHERE id = ?', [hold.id]);

        // The preview changed nothing.
        assert.ok(fs.existsSync(vodFile), 'the file is still there');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clips')).n), 4);

        // The delete keeps every clip (none is deleted blindly), and what the preview said of each comes true.
        assert.strictEqual((await call('DELETE', '/live/vods/1')).status, 200);
        assert.strictEqual((await call('GET', '/live/vods/1/deletion-preview')).status, 404, 'a deleted VOD has nothing to preview');
        assert.strictEqual((await call('GET', '/live/clips/10')).status, 200, 'the clip with its own file stays');
        assert.ok(fs.existsSync(path.join(process.env.CLIPS_PATH, 'clip-10.webm')), 'and keeps its bytes');
        assert.strictEqual((await call('GET', '/live/clips/11')).status, 200, 'the virtual clip stays listed until its owner deletes it');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM media_timeline WHERE object_id = ?', [vodObject])).n), 0,
            'the segments it played over are gone, as the preview said');
        assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM clips WHERE vod_id = 1')).n), 4, 'no clip was deleted with the VOD');
    } finally {
        await new Promise((r) => server.close(r));
    }
    process.stdout.write('vod deletion preview: counts, clip outcomes, holds and rights; reads only; clips stay\n');
    process.exit(0);
})().catch((err) => { process.stderr.write(String(err && err.stack || err) + '\n'); process.exit(1); });
