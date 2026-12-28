'use strict';
/**
 * A VOD or clip's visibility is one of three words: public, unlisted, private. Any other word (an audience word Media's
 * own answers use, 'people' or 'link', or a typo like 'Private') is refused with 400 by POST /vods, PUT /vods/:id and
 * PUT /clips/:id before anything is written, and a write below the routes that still gets one stores private. The row,
 * its media object, the public list and the share sheet all agree.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-vis-words-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.ASSETS_PATH = dir('assets');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    delete process.env.EVENTS_URL;
    delete process.env.OV_OAUTH_CLIENT_SECRET;

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const recordings = require('../server/vod/recordings');
    const express = require('express');
    const sharingLib = require('../server/sharing');

    await db.upsertApp({ app_id: 'games', api_key: 'games-key' });
    const raw = db.getDb();
    const networkJson = async ({ path: p }) => { const err = new Error(`no mock Network route ${p}`); err.status = 404; throw err; };
    const sharing = sharingLib.createSharing({ db: raw, config: require('../server/config'), networkJson, log: console });

    const app = express();
    app.locals.sharing = sharing;
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, json) => {
        const res = await fetch(base + p, { method, headers: { authorization: 'Bearer games-key', 'content-type': 'application/json' }, body: json === undefined ? undefined : JSON.stringify(json) });
        const text = await res.text();
        return { status: res.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() };
    };
    const state = async (kind, id) => {
        const table = kind === 'vod' ? 'vods' : 'clips';
        const row = await db.get(`SELECT title, visibility, is_public FROM ${table} WHERE id = ?`, [id]);
        const obj = await db.get('SELECT visibility FROM media_objects WHERE legacy_ref = ?', [`legacy:games:${kind}:${id}`]);
        const listed = kind === 'vod'
            ? (await db.listVods('games', { limit: 500 })).some((v) => Number(v.id) === Number(id))
            : (await db.listClips('games', { limit: 500 })).some((c) => Number(c.id) === Number(id));
        return { title: row.title, row: row.visibility, is_public: Number(row.is_public), object: obj && obj.visibility, listed, sheet: await sharing.audienceOf(kind, id) };
    };
    const notPublic = (s, what) => {
        assert.notStrictEqual(s.row, 'public', `${what}: the row is not public`);
        assert.strictEqual(s.is_public, 0, `${what}: is_public is 0`);
        assert.notStrictEqual(s.object, 'public', `${what}: the object is not public`);
        assert.strictEqual(s.listed, false, `${what}: not in the public list`);
        assert.notStrictEqual(s.sheet, 'public', `${what}: the share sheet does not say Everyone`);
    };

    try {
        // ── POST /vods: an unknown word makes no row ──
        const before = (await db.get('SELECT COUNT(*) AS n FROM vods')).n;
        for (const word of ['people', 'link', 'Private', '', 1, true]) {
            const r = await call('POST', '/api/v1/games/vods', { title: 'Odd word', visibility: word });
            assert.strictEqual(r.status, 400, `POST with ${JSON.stringify(word)}: ${r.text}`);
            assert.strictEqual(r.body.code, 'media.vod.invalid_visibility');
        }
        assert.strictEqual((await db.get('SELECT COUNT(*) AS n FROM vods')).n, before, 'no VOD was created');

        // The three words still work, and no visibility is the old default.
        let r = await call('POST', '/api/v1/games/vods', { title: 'Mine', visibility: 'private' });
        assert.strictEqual(r.status, 201, r.text);
        const vodId = r.body.id;
        notPublic(await state('vod', vodId), 'created private');
        r = await call('POST', '/api/v1/games/vods', { title: 'Default' });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual((await state('vod', r.body.id)).row, 'public', 'no visibility is public, as before');

        // ── PUT /vods/:id: refused, nothing written (not even the title sent with it) ──
        for (const word of ['people', 'Private', 'link', null]) {
            r = await call('PUT', `/api/v1/games/vods/${vodId}`, { title: 'Renamed', visibility: word });
            assert.strictEqual(r.status, 400, `PUT with ${JSON.stringify(word)}: ${r.text}`);
            const s = await state('vod', vodId);
            notPublic(s, `PUT ${JSON.stringify(word)}`);
            assert.strictEqual(s.row, 'private');
            assert.strictEqual(s.title, 'Mine', 'the title sent with it was not saved');
        }
        r = await call('PUT', `/api/v1/games/vods/${vodId}`, { visibility: 'unlisted' });
        assert.strictEqual(r.status, 200, r.text);
        let s = await state('vod', vodId);
        assert.deepStrictEqual([s.row, s.object, s.sheet, s.listed], ['unlisted', 'unlisted', 'link', false], 'a known word still saves');

        // ── PUT /clips/:id ──
        const clip = await db.createClip({ app_id: 'games', vod_id: vodId, title: 'Clip', file_path: path.join(process.env.CLIPS_PATH, 'c.mp4'), visibility: 'private' });
        const clipId = Number(clip.lastInsertRowid);
        for (const word of ['people', 'Private', 'link']) {
            r = await call('PUT', `/api/v1/games/clips/${clipId}`, { title: 'Renamed', visibility: word });
            assert.strictEqual(r.status, 400, `clip PUT with ${word}: ${r.text}`);
            assert.strictEqual(r.body.code, 'media.clip.invalid_visibility');
            s = await state('clip', clipId);
            notPublic(s, `clip PUT ${word}`);
            assert.strictEqual(s.title, 'Clip', 'the clip title sent with it was not saved');
        }
        r = await call('PUT', `/api/v1/games/clips/${clipId}`, { visibility: 'public' });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual((await state('clip', clipId)).row, 'public', 'a known word still saves on a clip');

        // ── Below the routes: an unknown word stores private, never public ──
        await db.setVodVisibility(vodId, 'people');
        notPublic(s = await state('vod', vodId), 'setVodVisibility people');
        assert.strictEqual(s.row, 'private');
        await db.setClipVisibility(clipId, 'Private');
        notPublic(s = await state('clip', clipId), 'setClipVisibility Private');
        assert.strictEqual(s.row, 'private');
        const created = await db.createVod({ app_id: 'games', title: 'Direct', visibility: 'link' });
        notPublic(await state('vod', Number(created.lastInsertRowid)), 'createVod link');

        // A recording's other parts follow a part's word: an unknown one makes them private too.
        const partA = Number((await db.createVod({ app_id: 'games', title: 'Part 1', visibility: 'public' })).lastInsertRowid);
        const partB = Number((await db.createVod({ app_id: 'games', title: 'Part 2', visibility: 'public' })).lastInsertRowid);
        const rec = await model.createObject({ app_id: 'games', kind: 'asset', visibility: 'public' });
        await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?, 'games', 'vis-words')", [rec]);
        await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 1, ?, 0, 0)', [rec, partA]);
        await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 2, ?, 0, 0)', [rec, partB]);
        // What applies is the changed part's own row, here one an older version stored with a word nobody knows.
        await db.run("UPDATE vods SET visibility = 'people' WHERE id = ?", [partA]);
        await recordings.syncPart(partA, { visibility: 'people' });
        assert.strictEqual((await state('vod', partB)).row, 'private', 'the other part is private');
        assert.strictEqual((await model.getObject(rec)).visibility, 'private', 'and the recording object');

        console.log('✅ media visibility words: unknown words are refused (400) or stored private, never public');
    } finally {
        await new Promise((r) => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
