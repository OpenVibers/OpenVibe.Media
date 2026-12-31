'use strict';
/**
 * Live's stream cards read GET /vods/latest-thumbs; a recording black all the way says picture_dark there too, the way
 * the VOD answer says it (thumbnail-service pictureDark), so the card can say "no picture" instead of a black square:
 *   - marked dark and its picture is still the judged black frame: true;
 *   - a row made before the mark existed (picture_dark NULL), or a picture written since without clearing it: false;
 *   - a newer private recording that is dark neither wins nor lends its mark to the public one;
 *   - an upload that clears the mark reads false on the next call;
 *   - a failed lookup answers 500, never a list that says "not dark".
 *
 *   node --import ./test/helpers/pg-preload.mjs test/latest-thumbs-dark.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-latest-thumbs-dark-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });
    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    const BLACK = (n) => `/t/vod-${n}-1796485436700-000000.jpg`;
    const BRIGHT = (n) => `/t/vod-${n}-1796485436700-8a6b4c.jpg`;
    const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();
    async function vod({ msid, thumb, dark, visibility = 'public', created = hoursAgo(2) }) {
        return Number((await db.run(`INSERT INTO vods (app_id, user_id, title, file_path, duration_seconds, thumbnail_url, is_public,
                visibility, picture_dark, managed_stream_id, created_at)
            VALUES ('live', 5, 'a recording', 'x.webm', 60, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [thumb, visibility === 'public' ? 1 : 0, visibility, dark, msid, created])).lastInsertRowid);
    }
    const dark = await vod({ msid: 1, thumb: BLACK(1), dark: true });
    await vod({ msid: 2, thumb: BLACK(2), dark: null });                         // born before migration 0054
    await vod({ msid: 3, thumb: BRIGHT(3), dark: true });                        // previous release wrote a picture
    const pub4 = await vod({ msid: 4, thumb: BRIGHT(4), dark: false, created: hoursAgo(3) });
    await vod({ msid: 4, thumb: BLACK(44), dark: true, visibility: 'private', created: hoursAgo(1) });
    await vod({ msid: 5, thumb: BRIGHT(5), dark: false });

    const express = require('express');
    const app = express();
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = async () => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/live/vods/latest-thumbs?managed_stream_ids=1,2,3,4,5`,
            { headers: { authorization: 'Bearer live-key', 'x-ov-user-id': '77' } });
        return { status: res.status, json: await res.json() };
    };
    try {
        let r = await get();
        assert.strictEqual(r.status, 200);
        const darkOf = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.picture_dark]));
        assert.deepStrictEqual(darkOf(r.json.thumbs), { 1: true, 2: false, 3: false, 4: false, 5: false },
            'only the judged black frame is called dark (NULL rows and later pictures are not)');
        assert.strictEqual(r.json.thumbs[1].vod_id, dark);
        assert.strictEqual(r.json.thumbs[4].vod_id, pub4, 'the newer private recording is not the card');

        // The owner uploads a picture: the mark is cleared and the next call says so.
        await db.run('UPDATE vods SET thumbnail_url = ?, picture_dark = NULL WHERE id = ?', [BRIGHT(11), dark]);
        r = await get();
        assert.strictEqual(r.json.thumbs[1].picture_dark, false, 'an uploaded picture is not dark');

        // A lookup that fails is an error, not "nothing is dark".
        const real = db.latestVodThumbsByManagedStreams;
        db.latestVodThumbsByManagedStreams = async () => { throw new Error('connection reset'); };
        const errLog = console.error; console.error = () => {};
        try { r = await get(); } finally { db.latestVodThumbsByManagedStreams = real; console.error = errLog; }
        assert.strictEqual(r.status, 500);
        assert.strictEqual(r.json.thumbs, undefined, 'no thumbs list on a failed lookup');
        console.log('✅ latest-thumbs says picture_dark as the VOD answer does');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
