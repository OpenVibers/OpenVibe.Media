'use strict';
/**
 * A VOD or clip made private or unlisted, renamed, or deleted through the API is in line in OpenVibe.Search when the
 * answer comes back (search-documents.syncNow), not at the next 10-minute sync: PUT and DELETE /vods/:id and
 * /clips/:id, a VOD delete that takes its clips with it, the other parts of a recording that follow part 1, admin
 * storage's bulk delete, a deleted account's videos and clips, and a clip the app marks machine-made. Two
 * syncs of one page at once take turns and decide from the row as it is then, so a send that started before the
 * change never lands after its tombstone. A Search sync that fails never fails the change.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-search-now-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, { VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), OBJECTS_PATH: dir('objects'),
        THUMBNAILS_PATH: dir('thumbnails'), ASSETS_PATH: dir('assets'), MEDIA_PUBLIC_URL: 'https://media.test' });
    fs.writeFileSync(path.join(tmp, 'vods', 'x.mp4'), 'video bytes');
    fs.writeFileSync(path.join(tmp, 'clips', 'c.webm'), 'clip bytes');

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const events = require('../server/events');
    const search = require('../server/public/search-documents');
    const express = require('express');
    const sharingLib = require('../server/sharing');
    events.init({ eventsUrl: 'http://127.0.0.1:9', clientSecret: 's', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });

    await db.upsertApp({ app_id: 'games', api_key: 'games-key-search-now' });
    const raw = db.getDb();
    const vod = raw.prepare(`INSERT INTO vods (id, app_id, title, description, file_path, is_public, visibility, health_status, created_at, duration_seconds) OVERRIDING SYSTEM VALUE
        VALUES (?, 'games', ?, 'Words about it', '/x.mp4', ?, ?, 'ok', '2026-12-20 10:00:00', 60) RETURNING id`);
    const clip = raw.prepare(`INSERT INTO clips (id, app_id, vod_id, title, file_path, is_public, visibility, auto_generated, status, created_at) OVERRIDING SYSTEM VALUE
        VALUES (?, 'games', ?, ?, '/c.webm', 1, 'public', 0, 'ready', '2026-12-20 11:00:00') RETURNING id`);
    for (const id of [1, 2, 3, 4, 5, 6, 7]) await vod.run(id, `Video ${id}`, 1, 'public');
    await vod.run(9, 'Recording holder', 0, 'private');
    // Clips 11 and 12 belong to video 4, which no route makes private: their own PUTs are what takes them out. Clip 14
    // is video 1's own, which leaves Search with its video (vod-clip-caps.js).
    await clip.run(11, 4, 'Clip 11');
    await clip.run(12, 4, 'Clip 12');
    await clip.run(14, 1, 'Clip 14 of video 1');
    await clip.run(13, 3, 'Clip 13 of video 3');
    // 20: deleted through admin storage's bulk delete; 21 and clip 22: a deleted account's; clip 23: the app marks it machine-made.
    for (const id of [20, 21]) await vod.run(id, `Video ${id}`, 1, 'public');
    await clip.run(22, 21, 'Clip 22 of an erased account');
    await clip.run(23, 7, 'Clip 23');
    for (const id of [1, 2, 3, 4, 5, 6, 7, 9, 20, 21]) await model.sync('vod', id);
    for (const id of [11, 12, 13, 14, 22, 23]) await model.sync('clip', id);
    const erasedSubject = 'usr_01JZ0000000000000000000000';
    await raw.prepare(`UPDATE media_objects SET owner_subject = ? WHERE id IN (SELECT object_id FROM vods WHERE id = 21 UNION SELECT object_id FROM clips WHERE id = 22)`).run(erasedSubject);
    // Videos 5 and 6 are the two parts of one recording.
    const recObject = (await db.get('SELECT object_id FROM vods WHERE id = 9')).object_id;
    await raw.prepare("INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, 'games', 'stream:77', 'closed')").run(recObject);
    await raw.prepare('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id) VALUES (?, 1, 5), (?, 2, 6)').run(recObject, recObject);

    const networkJson = async ({ path: p }) => { const err = new Error(`no mock Network route ${p}`); err.status = 404; throw err; };
    const sharing = sharingLib.createSharing({ db: raw, config: require('../server/config'), networkJson, log: console });
    const app = express();
    app.locals.sharing = sharing;
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, json) => {
        const res = await fetch(base + p, { method, headers: { authorization: 'Bearer games-key-search-now', 'content-type': 'application/json' }, body: json === undefined ? undefined : JSON.stringify(json) });
        const text = await res.text();
        return { status: res.status, text };
    };
    const queued = async () => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((x) => (typeof x.envelope === 'string' ? JSON.parse(x.envelope) : x.envelope)).filter((e) => /^media\.index_document\./.test(e.event_type));
    const last = async (type, id) => (await queued()).filter((e) => e.payload.type === type && e.payload.id === String(id)).at(-1);
    const gone = async (type, id, what) => {
        const e = await last(type, id);
        assert.ok(e, `${what}: something was sent for ${type} ${id}`);
        assert.strictEqual(e.event_type, 'media.index_document.deleted', `${what}: the last word Search has is a tombstone`);
        assert.strictEqual(Number((await db.get('SELECT deleted FROM search_doc_pushes WHERE kind = ? AND media_id = ?', [type, id])).deleted), 1, `${what}: recorded as sent`);
    };

    try {
        await search.sync();
        for (const id of [1, 2, 3, 4, 5, 6, 7, 20, 21]) assert.strictEqual((await last('vod', id)).event_type, 'media.index_document.upserted', `video ${id} is in Search`);
        for (const id of [11, 12, 13, 14, 22, 23]) assert.strictEqual((await last('clip', id)).event_type, 'media.index_document.upserted', `clip ${id} is in Search`);

        // ── PUT: private and unlisted go out of Search at once; public and a new title come back at once ──
        let r = await call('PUT', '/api/v1/games/vods/1', { visibility: 'private' });
        assert.strictEqual(r.status, 200, r.text);
        await gone('vod', 1, 'video made private');
        assert.strictEqual((await db.getClipById(14)).visibility, 'private', 'its clip follows it');
        await gone('clip', 14, 'a clip of a video made private, lowered with it');
        r = await call('PUT', '/api/v1/games/vods/7', { visibility: 'unlisted' });
        assert.strictEqual(r.status, 200, r.text);
        await gone('vod', 7, 'video made unlisted');
        r = await call('PUT', '/api/v1/games/clips/11', { visibility: 'private' });
        assert.strictEqual(r.status, 200, r.text);
        await gone('clip', 11, 'clip made private');
        r = await call('PUT', '/api/v1/games/vods/1', { visibility: 'public' });
        assert.strictEqual(r.status, 200, r.text);
        let e = await last('vod', 1);
        assert.strictEqual(e.event_type, 'media.index_document.upserted', 'public again: back in Search');
        assert.strictEqual(e.payload.revision, 3);
        r = await call('PUT', '/api/v1/games/vods/1', { title: 'New name', description: 'New words' });
        assert.strictEqual(r.status, 200, r.text);
        e = await last('vod', 1);
        assert.strictEqual(e.payload.title, 'New name', 'a new title is in Search at once');
        assert.ok(!JSON.stringify(e.payload).includes('Words about it'), 'and the old words are not');
        r = await call('PUT', '/api/v1/games/clips/12', { description: 'Clip words' });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual((await last('clip', 12)).payload.summary, 'Clip words', 'a clip\'s new words too');
        console.log('✅ PUT: private and unlisted leave Search at once, public and new words come back at once');

        // ── DELETE ──
        r = await call('DELETE', '/api/v1/games/vods/2');
        assert.strictEqual(r.status, 200, r.text);
        await gone('vod', 2, 'video deleted');
        r = await call('DELETE', '/api/v1/games/clips/12');
        assert.strictEqual(r.status, 200, r.text);
        await gone('clip', 12, 'clip deleted');
        r = await call('DELETE', '/api/v1/games/vods/3', { also_delete: ['clips'] });
        assert.strictEqual(r.status, 200, r.text);
        await gone('vod', 3, 'video deleted with its clips');
        await gone('clip', 13, 'a clip deleted with its video');
        console.log('✅ DELETE: the video, the clip, and the clips deleted with a video leave Search at once');

        // ── The other ways a video or clip goes: admin storage's bulk delete, a deleted account, a clip made machine-made ──
        r = await call('DELETE', '/api/v1/games/admin/storage/vods/bulk', { ids: [20] });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(JSON.parse(r.text).deleted, 1, r.text);
        await gone('vod', 20, 'video deleted by the bulk delete');
        const erased = await require('../server/account-data').erase(raw, [erasedSubject], { resolve: async () => new Map() });
        assert.strictEqual(erased.erased.vods, 1, JSON.stringify(erased));
        assert.strictEqual(erased.erased.clips, 1, JSON.stringify(erased));
        await gone('vod', 21, 'a deleted account\'s video');
        await gone('clip', 22, 'a deleted account\'s clip');
        r = await call('PUT', '/api/v1/games/clips/23', { auto_generated: true });
        assert.strictEqual(r.status, 200, r.text);
        await gone('clip', 23, 'a clip the app marked machine-made (never indexed)');
        console.log('✅ the bulk delete, a deleted account and a machine-made clip leave Search at once');

        // ── A recording: part 2 follows part 1 out of Search ──
        r = await call('PUT', '/api/v1/games/vods/5', { visibility: 'private' });
        assert.strictEqual(r.status, 200, r.text);
        await gone('vod', 5, 'part 1 made private');
        assert.strictEqual((await db.getVodById(6)).visibility, 'private', 'part 2 follows part 1');
        await gone('vod', 6, 'part 2, made private with part 1');
        console.log('✅ recording: the other parts leave Search with the part that was changed');

        // ── Two syncs at once: one that read the row before it went private never lands after the tombstone ──
        // The change (and its own sync) comes right after the first sync read video 4 as public. A read made outside
        // the page's lock lets it in between; a read made under the lock makes it wait for the first sync to finish,
        // as a second connection would.
        const crawl = require('../server/public/crawl');
        const realSandbox = crawl.sandboxApps;
        const change = async () => {
            await raw.prepare("UPDATE vods SET visibility = 'private', is_public = 0 WHERE id = 4").run();
            await search.syncOne('vod', 4);
        };
        let readUnlocked = null;
        crawl.sandboxApps = async () => {
            if (readUnlocked === null) { readUnlocked = !raw.inTransaction(); if (readUnlocked) await change(); }
            return await realSandbox();
        };
        try { await search.syncOne('vod', 4); } finally { crawl.sandboxApps = realSandbox; }
        if (!readUnlocked) await change();
        await gone('vod', 4, 'a sync that started before the change');
        console.log('✅ two syncs at once: the tombstone is the last word');

        // ── A Search sync that fails never fails the change ──
        const realStatus = events.status;
        events.status = async () => { throw new Error('outbox down'); };
        try {
            r = await call('PUT', '/api/v1/games/clips/13', { visibility: 'private' });
            assert.strictEqual(r.status, 404, 'clip 13 is gone');
            r = await call('DELETE', '/api/v1/games/vods/6');
            assert.strictEqual(r.status, 200, `the delete still answers: ${r.text}`);
            assert.strictEqual(await db.get('SELECT id FROM vods WHERE id = 6'), undefined, 'and is done');
        } finally { events.status = realStatus; }
        assert.ok(/outbox down/.test(search.status().lastError), 'the failure is kept for the status page');
        console.log('✅ a Search sync that fails leaves the change done');

        console.log('\n✅ All search-now tests passed');
    } finally {
        server.close();
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
