'use strict';
// A directly uploaded clip (POST /api/v1/:app/clips, multipart `video`) that names its VOD is never more visible than
// that VOD, like a clip cut from it: a private VOD's clip is private and an unlisted one's at most unlisted, asked for
// nothing (public) or for public. The VOD is read right before the write, so one made private during the remux counts.
// A vod_id that names no VOD here, or someone else's private one for an acting user, answers 404 and keeps nothing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-clip-upload-vis-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_PUBLIC_URL: 'https://media.test',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const tools = require('../server/vod/media-tools');
    const thumbService = require('../server/thumbnails/thumbnail-service');
    const vodStorage = require('../server/vod/vod-storage');
    await vodStorage.tierConfig.init(vodStorage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-clip-upload-vis' });
    // No ffmpeg: the remux and the probe answer as a real 12 s clip would.
    thumbService.generateClipThumbnail = async () => null;
    let duringRemux = async () => {};
    tools.remuxForSeeking = async () => { await duringRemux(); return true; };
    tools.probeVodInfo = async () => ({ duration: 12, streams: [{ codec_type: 'video' }] });

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body, headers = {}) => {
        const h = { authorization: 'Bearer live-key-clip-upload-vis', ...headers };
        if (body && !(body instanceof FormData)) h['content-type'] = 'application/json';
        const r = await fetch(`${api}/api/v1/live${p}`, { method, headers: h, body: body && !(body instanceof FormData) ? JSON.stringify(body) : body });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const upload = (fields, headers) => {
        const f = new FormData();
        for (const [k, v] of Object.entries(fields)) if (v !== undefined) f.append(k, String(v));
        f.append('video', new Blob([Buffer.alloc(4000, 7)], { type: 'video/webm' }), 'clip.webm');
        return call('POST', '/clips', f, headers);
    };
    const vodAt = async (visibility) => {
        const r = await call('POST', '/vods', { title: `A ${visibility} VOD`, user_id: 7, visibility });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        return r.body.id;
    };
    const clipFiles = () => fs.readdirSync(process.env.CLIPS_PATH).length;
    const clipCount = async () => Number((await db.get('SELECT COUNT(*) AS n FROM clips')).n);
    /** Uploads, then checks the answer, the row, the row's object and the unsigned public page. */
    async function expect(fields, want, label) {
        const r = await upload(fields);
        assert.strictEqual(r.status, 201, `${label}: ${JSON.stringify(r.body)}`);
        assert.deepStrictEqual([r.body.visibility, r.body.is_public], [want, want === 'public'], `${label}: the answer`);
        const row = await db.getClipById(r.body.id, 'live');
        assert.deepStrictEqual([row.visibility, row.is_public], [want, want === 'public' ? 1 : 0], `${label}: the row`);
        assert.strictEqual((await model.getObject(row.object_id)).visibility, want, `${label}: its object`);
        const page = await fetch(`${api}/c/${r.body.id}`, { redirect: 'manual' });
        if (want === 'private') assert.strictEqual(page.status, 404, `${label}: unsigned /c/<id> is missing`);
        else assert.notStrictEqual(page.status, 404, `${label}: /c/<id> opens`);
        return row;
    }

    const priv = await vodAt('private');
    const unlisted = await vodAt('unlisted');
    const pub = await vodAt('public');

    // ── A private VOD's uploaded clip is private, asked for nothing or for public ──
    await expect({ vod_id: priv, title: 'up' }, 'private', 'private VOD, asked nothing');
    await expect({ vod_id: priv, visibility: 'public' }, 'private', 'private VOD, asked public');
    await expect({ vod_id: priv, visibility: 'unlisted' }, 'private', 'private VOD, asked unlisted');
    // ── An unlisted VOD's is at most unlisted ──
    await expect({ vod_id: unlisted }, 'unlisted', 'unlisted VOD, asked nothing');
    await expect({ vod_id: unlisted, visibility: 'public' }, 'unlisted', 'unlisted VOD, asked public');
    await expect({ vod_id: unlisted, visibility: 'private' }, 'private', 'unlisted VOD, asked private');
    // ── A public VOD, and no VOD at all, keep what was asked ──
    await expect({ vod_id: pub }, 'public', 'public VOD, asked nothing');
    await expect({ vod_id: pub, visibility: 'unlisted' }, 'unlisted', 'public VOD, asked unlisted');
    await expect({ stream_id: 5 }, 'public', 'no vod_id');
    await expect({ vod_id: '', visibility: 'unlisted' }, 'unlisted', 'an empty vod_id is no vod_id');
    console.log('✅ an uploaded clip is never more visible than the VOD it names');

    // ── Made private while the upload was being remuxed: the clip is private ──
    const turning = await vodAt('public');
    duringRemux = async () => { assert.strictEqual((await call('PUT', `/vods/${turning}`, { visibility: 'private' })).status, 200); };
    await expect({ vod_id: turning, visibility: 'public' }, 'private', 'made private during the remux');
    duringRemux = async () => {};
    console.log('✅ the VOD is read right before the write');

    // ── A vod_id that names nothing here answers as missing, and keeps neither the row nor the file ──
    const before = [await clipCount(), clipFiles()];
    for (const bad of [999999, 'abc', '12x', -3]) {
        const r = await upload({ vod_id: bad, visibility: 'public' });
        assert.deepStrictEqual([r.status, r.body.error], [404, 'VOD not found'], `vod_id ${bad}`);
    }
    await db.upsertApp({ app_id: 'other', api_key: 'other-key-clip-upload-vis' });
    const otherForm = new FormData();
    otherForm.append('vod_id', String(pub));
    otherForm.append('video', new Blob([Buffer.alloc(4000, 7)], { type: 'video/webm' }), 'clip.webm');
    const cross = await fetch(`${api}/api/v1/other/clips`, { method: 'POST', headers: { authorization: 'Bearer other-key-clip-upload-vis' }, body: otherForm });
    assert.strictEqual(cross.status, 404, 'another tenant\'s VOD is missing');
    // An acting user and someone else's private VOD: missing too. Its owner may upload a clip of it, kept private.
    assert.strictEqual((await upload({ vod_id: priv, visibility: 'public' }, { 'x-ov-user-id': '8' })).status, 404, 'someone else\'s private VOD');
    assert.deepStrictEqual([await clipCount(), clipFiles()], before, 'nothing kept for a refused upload');
    const own = await upload({ vod_id: priv, visibility: 'public' }, { 'x-ov-user-id': '7' });
    assert.deepStrictEqual([own.status, own.body.visibility], [201, 'private'], 'the owner\'s clip of their private VOD');
    console.log('✅ a vod_id that is not a VOD here answers 404 and keeps nothing');

    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('✅ All clip upload visibility tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
