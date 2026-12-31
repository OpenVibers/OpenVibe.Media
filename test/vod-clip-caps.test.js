'use strict';
// A VOD made less visible later takes the clips cut from it along (server/vod/vod-clip-caps.js, through
// recordings.syncPart): an owner who makes a one-part VOD private after viewers clipped it leaves no clip public. Each
// clip's row, object and share row are lowered to the VOD's visibility at once, never raised. A clip of another VOD is
// left alone. A share row that cannot be written fails the PUT and changes no clip, and the app's retry lowers them.
// Two changes at once both answer, and a late private never puts back an older choice.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-vod-clip-caps-'));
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
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-vod-clip-caps' });
    thumbService.generateClipThumbnail = async () => null;
    tools.remuxForSeeking = async () => true;
    tools.probeVodInfo = async () => ({ duration: 12, streams: [{ codec_type: 'video' }] });
    const sharing = require('../server/sharing').createSharing({ db: db.getDb(), config: require('../server/config') });

    const app = express();
    app.locals.sharing = sharing;   // as server/index.js mounts it: PUT /vods passes its share rows on
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    app.use('/', require('../server/public/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body) => {
        const h = { authorization: 'Bearer live-key-vod-clip-caps' };
        if (body && !(body instanceof FormData)) h['content-type'] = 'application/json';
        const r = await fetch(`${api}/api/v1/live${p}`, { method, headers: h, body: body && !(body instanceof FormData) ? JSON.stringify(body) : body });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const vodAt = async (visibility) => {
        const r = await call('POST', '/vods', { title: `A ${visibility} VOD`, user_id: 7, visibility });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        return r.body.id;
    };
    // A viewer's clip of the VOD (user 9), registered on the share sheet as the app does.
    const clipOf = async (vodId, visibility) => {
        const f = new FormData();
        f.append('vod_id', String(vodId));
        f.append('visibility', visibility);
        f.append('user_id', '9');
        f.append('video', new Blob([Buffer.alloc(4000, 7)], { type: 'video/webm' }), 'clip.webm');
        const r = await call('POST', '/clips', f);
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.strictEqual(r.body.visibility, visibility);
        await sharing.register('clip', r.body.id, visibility);
        return r.body.id;
    };
    const AUDIENCE = { public: 'public', unlisted: 'link', private: 'private' };
    /** The clip's row, its object, its share row and its unsigned watch page. */
    async function expect(id, want, label) {
        const row = await db.getClipById(id, 'live');
        assert.deepStrictEqual([row.visibility, row.is_public], [want, want === 'public' ? 1 : 0], `${label}: the row`);
        assert.strictEqual((await model.getObject(row.object_id)).visibility, want, `${label}: its object`);
        assert.strictEqual(await sharing.audienceOf('clip', id), AUDIENCE[want], `${label}: its share row`);
        const page = await fetch(`${api}/c/${id}`, { redirect: 'manual' });
        if (want === 'private') assert.strictEqual(page.status, 404, `${label}: unsigned /c/<id> is missing`);
        else assert.notStrictEqual(page.status, 404, `${label}: /c/<id> opens`);
    }

    const vod = await vodAt('public');
    const other = await vodAt('public');
    const pub = await clipOf(vod, 'public');
    const unl = await clipOf(vod, 'unlisted');
    const priv = await clipOf(vod, 'private');
    const elsewhere = await clipOf(other, 'public');

    // ── Unlisted: a public clip becomes unlisted; the others keep theirs ──
    assert.strictEqual((await call('PUT', `/vods/${vod}`, { visibility: 'unlisted' })).status, 200);
    await expect(pub, 'unlisted', 'public clip, VOD unlisted');
    await expect(unl, 'unlisted', 'unlisted clip, VOD unlisted');
    await expect(priv, 'private', 'private clip, VOD unlisted');
    await expect(elsewhere, 'public', 'another VOD\'s clip');
    console.log('✅ a VOD made unlisted lowers its public clips to unlisted');

    // ── Private: every clip of it is private, and its watch page needs a signature ──
    assert.strictEqual((await call('PUT', `/vods/${vod}`, { visibility: 'private' })).status, 200);
    for (const id of [pub, unl, priv]) await expect(id, 'private', `clip ${id}, VOD private`);
    await expect(elsewhere, 'public', 'another VOD\'s clip');
    assert.strictEqual((await call('GET', `/clips/${pub}`)).status, 200, 'the app still reads it');
    console.log('✅ a VOD made private makes every clip of it private');

    // ── Public again: the clips stay as they are; their owners may open them on purpose ──
    assert.strictEqual((await call('PUT', `/vods/${vod}`, { visibility: 'public' })).status, 200);
    for (const id of [pub, unl, priv]) await expect(id, 'private', `clip ${id}, VOD public again`);
    assert.strictEqual((await call('PUT', `/clips/${pub}`, { visibility: 'public' })).status, 200);
    await expect(pub, 'public', 'opened again by hand under a public VOD');
    console.log('✅ a VOD made public again never opens its clips');

    // ── A share row that cannot be written: the PUT fails, no clip changes; the retry lowers it ──
    app.locals.sharing = { ...sharing, syncAudience: async (kind) => { if (kind === 'clip') throw new Error('share row locked'); } };
    const failed = await call('PUT', `/vods/${vod}`, { visibility: 'private' });
    assert.strictEqual(failed.status, 500, 'an error is not read as done');
    app.locals.sharing = sharing;
    await expect(pub, 'public', 'rolled back with its share row');
    assert.strictEqual((await db.getVodById(vod)).visibility, 'private', 'the VOD itself is private already');
    assert.strictEqual((await call('PUT', `/vods/${vod}`, { visibility: 'private' })).status, 200, 'the app asks again');
    await expect(pub, 'private', 'lowered by the retry of the same change');
    console.log('✅ a failed lowering fails the change, and asking again lowers it');

    // ── Two changes at once, and a late private after public ──
    assert.strictEqual((await call('PUT', `/vods/${vod}`, { visibility: 'public' })).status, 200);
    assert.strictEqual((await call('PUT', `/clips/${pub}`, { visibility: 'public' })).status, 200);
    const both = await Promise.all([call('PUT', `/vods/${vod}`, { visibility: 'private' }), call('PUT', `/vods/${vod}`, { visibility: 'private' })]);
    assert.deepStrictEqual(both.map((r) => r.status), [200, 200], 'both answer');
    await expect(pub, 'private', 'two privates at once');
    assert.strictEqual((await call('PUT', `/vods/${vod}`, { visibility: 'public' })).status, 200);
    assert.strictEqual((await call('PUT', `/clips/${pub}`, { visibility: 'public' })).status, 200);
    // A lowering for a private that is no longer the VOD's choice lowers nothing: it reads the VOD again under its lock.
    await db.getDb().tx(async () => assert.deepStrictEqual(await require('../server/vod/vod-clip-caps').capInTx(vod), [], 'the VOD is public now'));
    await expect(pub, 'public', 'a late call for an older choice');
    console.log('✅ two changes at once both answer; a late call never puts back an older choice');

    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('✅ All VOD clip cap tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
