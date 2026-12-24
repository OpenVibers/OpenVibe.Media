'use strict';
// Sounds after they are made (docs/sounds.md): PATCH a title, a visibility or a new recipe (a new version; the same edit
// again is none; an edit from an old version is a conflict), GET /versions, DELETE (for good, renders too), the list of
// sounds made from my own moments (?made_from=me, without who made them), and /withdraw by the owner of a quoted moment:
// the sound stops playing at once, a signed address handed out before stops too, a restored source brings nothing back,
// and a render that was running when it was taken back saves no file. Two sounds of the same edit share one render: when
// one is deleted or taken back the other renders again on its next read; every new encode counts against the day's
// allowance; DELETE takes the delete verb; a browser's preflight allows PATCH. Skipped without ffmpeg.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) { console.log('sound edits: skipped (ffmpeg not found)'); return; }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-sound-edits-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    for (const [k, n] of [['VOD_PATH', 'vods'], ['CLIPS_PATH', 'clips'], ['FILES_PATH', 'files'], ['THUMBNAILS_PATH', 'thumbnails'], ['PASTES_PATH', 'pastes'], ['OBJECTS_PATH', 'objects']]) process.env[k] = dir(n);
    process.env.MEDIA_JOBS_POLL_MS = '50';
    process.env.MEDIA_INVARIANT_SCAN_HOURS = '0';
    process.env.MEDIA_UPLOAD_MIN_FREE_MB = '0';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';

    // The Network stand-in: tokens, and identity_legacy_map for Live's users (a sound made for an app's user is owned by
    // their usr_ subject, sounds/routes.js storedMakerOf).
    const subjectOf = (id) => `usr_01JFS${String(id).padStart(21, '0')}`;
    const stub = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end('{"access_token":"tok","token_type":"Bearer","expires_in":300}');
            if (req.url === '/internal/identity/resolve-batch') {
                const q = JSON.parse(raw);
                return res.end(JSON.stringify({ results: Object.fromEntries(q.ids.map((id) => [id, q.system === 'live' ? { subject: { type: 'user', id: subjectOf(id) } } : null])) }));
            }
            res.end('{}');
        });
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const stubUrl = `http://127.0.0.1:${stub.address().port}`;
    require('../server/config').network.internalUrl = stubUrl;
    process.env.OV_OAUTH_CLIENT_SECRET = 'test-client-secret';
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };

    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    await db.run('UPDATE apps SET allowed_origins = ? WHERE app_id = ?', [JSON.stringify(['https://openvibe.live']), 'live']);
    const auth = require('../server/auth');
    const { serviceAuth } = require('openvibe-contracts');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const svc = (cap) => serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub: 'svc:live', actor_type: 'service', aud: ['openvibe.media'], cap, ns: ['live'],
        iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, jti: `tok_${crypto.randomBytes(6).toString('hex')}` }, keys.privateKey);
    require('../server/events').init({ eventsUrl: stubUrl, clientSecret: 's', networkUrl: stubUrl, intervalMs: 60000 });
    const model = require('../server/objects/model');
    const queue = require('../server/jobs/queue');
    const worker = require('../server/jobs/worker');
    const render = require('../server/sounds/render');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.options('/api/v2/:app/*', auth.tenantPreflight);   // as server/index.js
    app.use('/api/v2/:app/sounds', require('../server/sounds/routes'));
    app.use('/api/v2/:app/objects', require('../server/objects/routes'));
    app.use('/api/v2/:app/jobs', require('../server/jobs/routes'));
    app.use('/o', require('../server/objects/routes').publicRouter);
    app.use(require('../server/sounds/routes').publicRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { body, key, user = 5, bearer = 'live-key' } = {}) => {
        const res = await fetch(api + p, { method, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', 'x-ov-user-id': String(user), ...(key && { 'idempotency-key': key }) } });
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
    };
    const anon = async (url) => { const res = await fetch(url.startsWith('http') ? url.replace('https://media.test', api) : api + url, { redirect: 'manual' }); return { status: res.status, location: res.headers.get('location') }; };
    await worker.start();

    const mk = async (name, owner, visibility) => {
        const f = path.join(process.env.VOD_PATH, name);
        assert.strictEqual(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12', '-c:a', 'aac', f]).status, 0);
        const id = await model.createObject({ app_id: 'live', owner_user_id: owner, lifecycle_status: 'ready', kind: 'file', visibility, mime_type: 'audio/mp4', size_bytes: fs.statSync(f).size });
        await model.upsertLocation(id, { provider: 'local', key: f, state: 'present', size_bytes: fs.statSync(f).size, verified: true });
        return id;
    };
    const mine = await mk('mine.m4a', 5, 'unlisted');     // the maker's own recording
    const hers = await mk('hers.m4a', 6, 'public');       // user 6's, quoted by the maker
    const recipe = (to) => ({ v: 1, parts: [{ src: mine, from_ms: 0, to_ms: 2000 }, { src: hers, from_ms: 1000, to_ms: to }] });
    const ready = async (id, user = 5) => {
        let s = null;
        assert.ok(await waitFor(async () => { s = (await call('GET', `/api/v2/live/sounds/${id}`, { user })).body.sound; return s.status !== 'rendering'; }), 'the render finishes');
        return s;
    };
    const versionsOf = async (id) => (await call('GET', `/api/v2/live/sounds/${id}/versions`)).body.versions.map((v) => [v.version, v.head, v.duration_ms]);

    const made = await call('POST', '/api/v2/live/sounds', { key: 'k1', body: { title: 'Two voices', visibility: 'unlisted', recipe: recipe(3000) } });
    assert.strictEqual(made.status, 202, JSON.stringify(made.body));
    const snd = made.body.sound.id;
    const v1 = await ready(snd);
    assert.strictEqual(v1.status, 'ready', JSON.stringify(v1));
    assert.deepStrictEqual(await versionsOf(snd), [[1, true, 4000]]);

    // ── A sound quotes recordings, never another sound's render: a check of that render would see only its maker's file,
    //    not the voices in it, so one made private since would still be heard through it ──
    const ofSound = { v: 1, parts: [{ src: v1.media_id, from_ms: 0, to_ms: 1000 }] };
    const quoting = await call('POST', '/api/v2/live/sounds', { key: 'k-of-sound', body: { recipe: ofSound } });
    assert.deepStrictEqual([quoting.status, quoting.body && quoting.body.code], [422, 'media.sound.source_is_sound'], `a render is not a source: ${JSON.stringify(quoting.body)}`);
    assert.deepStrictEqual([(await call('POST', '/api/v2/live/sounds', { user: 7, key: 'k-of-sound-7', body: { recipe: ofSound } })).status,
        (await call('PATCH', `/api/v2/live/sounds/${snd}`, { body: { recipe: ofSound } })).status], [404, 422], "to someone who may not see it, it is missing; nor is it an edit");
    // One made before this was refused: neither downloaded, nor played, nor said to be rendering
    const legacy = 'snd_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const owner5 = (await db.get('SELECT owner_subject FROM media_sounds WHERE id = ?', [snd])).owner_subject;
    const recipes = require('../server/sounds/recipe');
    const legacyRecipe = recipes.validate(ofSound);
    await db.run("INSERT INTO media_sounds (id, app_id, namespace, owner_subject, owner_user_id, visibility) VALUES (?, 'live', 'live', ?, '5', 'unlisted')", [legacy, owner5]);
    await db.run('INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, 1, ?, ?, ?)', [legacy, JSON.stringify(legacyRecipe), recipes.bodyHash(legacyRecipe), owner5]);
    await db.run('INSERT INTO media_sound_inputs (sound_id, version, object_id, from_ms, to_ms) VALUES (?, 1, ?, 0, 1000)', [legacy, v1.media_id]);
    const legacyDl = await call('GET', `/api/v2/live/sounds/${legacy}/download`);
    assert.strictEqual(legacyDl.status, 404, `a sound over another sound's render is not handed out: ${JSON.stringify(legacyDl.body)}`);
    assert.strictEqual((await anon(`/s/${legacy}/audio`)).status, 404, 'nor played');
    const legacySeen = (await call('GET', `/api/v2/live/sounds/${legacy}`)).body.sound;
    assert.deepStrictEqual([legacySeen.status, legacySeen.error_code], ['failed', 'media.sound.source_is_sound'], JSON.stringify(legacySeen));
    assert.strictEqual(await db.get("SELECT id FROM media_jobs WHERE job_type = 'sound.render' AND params::text LIKE ?", [`%${legacy}%`]), undefined, 'and nothing encodes it');
    require('../server/actor-limits').limits.reset();   // the checks above are not the edits' budget (10 a minute)

    // ── PATCH: the maker's only; the same recipe again is no new version; an edit from an old version is a conflict ──
    assert.strictEqual((await call('PATCH', `/api/v2/live/sounds/${snd}`, { user: 6, body: { title: 'Mine now' } })).status, 404, "someone else's sound is missing to them");
    assert.strictEqual((await call('PATCH', `/api/v2/live/sounds/${snd}`, { body: { colour: 'red' } })).status, 400);
    const same = await call('PATCH', `/api/v2/live/sounds/${snd}`, { body: { recipe: recipe(3000) } });
    assert.deepStrictEqual([same.status, same.body.changed, same.body.sound.version], [200, false, 1], 'the same recipe is no new version');
    const edit = await call('PATCH', `/api/v2/live/sounds/${snd}`, { body: { recipe: recipe(4000), version: 1, title: 'Two voices, longer' } });
    assert.deepStrictEqual([edit.status, edit.body.changed, edit.body.sound.version, edit.body.sound.duration_ms, edit.body.sound.title], [200, true, 2, 5000, 'Two voices, longer'], JSON.stringify(edit.body));
    const retry = await call('PATCH', `/api/v2/live/sounds/${snd}`, { body: { recipe: recipe(4000), version: 1, title: 'Two voices, longer' } });
    assert.deepStrictEqual([retry.status, retry.body.changed, retry.body.sound.version], [200, false, 2], 'a retry after a lost reply makes no third version');
    const both = await Promise.all([5000, 6000].map((to) => call('PATCH', `/api/v2/live/sounds/${snd}`, { body: { recipe: recipe(to), version: 2 } })));
    assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 409], 'two edits of version 2 at once: one wins, one is told');
    assert.strictEqual(both.find((r) => r.status === 409).body.code, 'media.sound.version_conflict');
    assert.deepStrictEqual((await versionsOf(snd)).map(([v, head]) => [v, head]), [[3, true], [2, false], [1, false]], 'every recipe is kept, newest first');
    const up = await call('PATCH', `/api/v2/live/sounds/${snd}`, { body: { visibility: 'public' } });
    assert.strictEqual(up.body.sound.visibility, 'unlisted', 'never more visible than its least visible source');
    assert.strictEqual((await ready(snd)).status, 'ready', 'the new version is rendered');

    // ── ?made_from=me: user 6 sees the sounds that quote her, with only her moments and never who made them ──
    const quiet = await call('POST', '/api/v2/live/sounds', { key: 'k2', body: { title: 'My private notes', visibility: 'private', recipe: { v: 1, parts: [{ src: hers, from_ms: 0, to_ms: 1500 }] } } });
    const deleted = await call('POST', '/api/v2/live/sounds', { key: 'k3', body: { recipe: { v: 1, parts: [{ src: hers, from_ms: 0, to_ms: 2500 }] } } });
    await ready(quiet.body.sound.id);
    await ready(deleted.body.sound.id);
    assert.strictEqual((await call('GET', '/api/v2/live/sounds')).status, 400, 'only made_from=me is a list for now');
    let list = (await call('GET', '/api/v2/live/sounds?made_from=me', { user: 6 })).body;
    assert.deepStrictEqual(list.sounds.map((s) => s.id), [deleted.body.sound.id, quiet.body.sound.id, snd]);
    const row = list.sounds.find((s) => s.id === snd);
    assert.deepStrictEqual(row.moments.map((m) => [m.object_id, m.from_ms]), [[hers, 1000], [hers, 1000], [hers, 1000]], 'her moment in each of the three versions');
    assert.ok(!JSON.stringify(list).includes(mine), "the maker's own moments are not shown to her");
    assert.ok(!/"owner|"maker|user:5/.test(JSON.stringify(list)), 'nor who made them');
    assert.deepStrictEqual([row.title, list.sounds.find((s) => s.id === quiet.body.sound.id).title], ['Two voices, longer', null], "a private sound's title is not hers to read");
    assert.deepStrictEqual((await call('GET', '/api/v2/live/sounds?made_from=me', { user: 7 })).body.sounds, [], 'nothing quotes user 7');
    assert.deepStrictEqual((await call('GET', '/api/v2/live/sounds?made_from=me&limit=1', { user: 6 })).body.next_before, deleted.body.sound.id);

    // ── DELETE: for good, twice is fine, the renders go, and a restored source brings nothing back ──
    const gone = deleted.body.sound;
    const goneRender = (await call('GET', `/api/v2/live/sounds/${gone.id}`)).body.sound.media_id;
    assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${gone.id}`, { user: 6 })).status, 404, 'not hers to delete');
    assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${gone.id}`)).status, 204);
    assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${gone.id}`)).status, 204, 'twice is the same');
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${gone.id}`)).body.sound.status, 'deleted');
    assert.strictEqual((await model.getObject(goneRender)).lifecycle_status, 'deleted', 'its render is deleted with it');
    assert.strictEqual((await anon(`/s/${gone.id}/audio`)).status, 404);
    assert.ok(!(await call('GET', '/api/v2/live/sounds?made_from=me', { user: 6 })).body.sounds.some((s) => s.id === gone.id), 'a deleted sound is not listed');

    // ── /withdraw: only the owner of a quoted moment; at once and for good ──
    const head = (await call('GET', `/api/v2/live/sounds/${snd}`)).body.sound;
    const before = await anon(`/s/${snd}/audio`);
    assert.strictEqual(before.status, 302, 'it plays before');
    const dl = await call('GET', `/api/v2/live/sounds/${snd}/download`);
    assert.strictEqual(dl.status, 302);
    assert.strictEqual((await anon(before.location)).status, 200, 'the signed address works before');
    // A render whose copy is remote passes through Media: no storage address to keep playing after it is taken back
    const placement = require('../server/placement/router');
    const realRoute = placement.route;
    const bytes = fs.readFileSync((await model.getObject(head.media_id)).canonical_key);
    const storageReads = [];
    const storage = http.createServer((req, res) => {
        storageReads.push(req.headers.range || null);
        const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (!m) { res.writeHead(200, { 'content-length': bytes.length }); return res.end(bytes); }
        const a = Number(m[1]); const b = m[2] ? Number(m[2]) : bytes.length - 1;
        res.writeHead(206, { 'content-length': b - a + 1, 'content-range': `bytes ${a}-${b}/${bytes.length}` });
        res.end(bytes.subarray(a, b + 1));
    });
    await new Promise((r) => storage.listen(0, '127.0.0.1', r));
    const storageUrl = `http://127.0.0.1:${storage.address().port}/bucket/render?X-Amz-Signature=1`;
    placement.route = async (opts) => (opts.object && opts.object.id === head.media_id
        ? { provider: 'b2', url: storageUrl, candidates: [{ provider: 'b2', key: 'objects/render', state: 'present' }] } : realRoute(opts));
    try {
        const viaMedia = await fetch(before.location.replace('https://media.test', api), { redirect: 'manual' });
        assert.deepStrictEqual([viaMedia.status, viaMedia.headers.get('location')], [200, null], 'no redirect to the storage address');
        assert.ok(Buffer.from(await viaMedia.arrayBuffer()).equals(bytes), 'the bytes come through Media');
        const ranged = await fetch(before.location.replace('https://media.test', api), { redirect: 'manual', headers: { range: 'bytes=0-9' } });
        assert.deepStrictEqual([ranged.status, ranged.headers.get('content-range'), (await ranged.arrayBuffer()).byteLength], [206, `bytes 0-9/${bytes.length}`, 10], 'a seek is passed on');
        assert.deepStrictEqual(storageReads, [null, 'bytes=0-9']);
    } finally {
        placement.route = realRoute;
        storage.close();
    }
    // A copy a job made of the render before (a split part follows no variant row), and the jobs API makes no more of it.
    // Today no job copies a render (derive.isSoundRender), so its mark is lifted while that old split runs.
    const mark = (await db.get('SELECT render_of_sound FROM media_objects WHERE id = ?', [head.media_id])).render_of_sound;
    assert.ok(mark, 'the render job marks its render');
    const refusedSplit = (await queue.enqueue({ appId: 'live', type: 'object.split', objectId: head.media_id, params: { parts: 2 }, createdBy: 'test' })).job;
    worker.kick();
    assert.strictEqual((await queue.waitFor(refusedSplit.id)).status, 'failed', 'a job asked to copy a render makes nothing of it');
    await db.run('UPDATE media_objects SET render_of_sound = NULL WHERE id = ?', [head.media_id]);
    const splitJob = (await queue.enqueue({ appId: 'live', type: 'object.split', objectId: head.media_id, params: { parts: 2 }, createdBy: 'test' })).job;
    worker.kick();
    const split = await queue.waitFor(splitJob.id);
    await db.run('UPDATE media_objects SET render_of_sound = ? WHERE id = ?', [mark, head.media_id]);
    assert.strictEqual(split && split.status, 'succeeded', JSON.stringify(split && queue.jobPublic(split)));
    const parts = queue.parseJson(split.result, {}).parts.map((p) => p.object_id);
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${parts[0]}`)).status, 200, "a part is the maker's while the sound plays");
    const copyJob = await call('POST', '/api/v2/live/jobs', { key: 'k-remux', body: { type: 'object.remux', object_id: head.media_id } });
    assert.deepStrictEqual([copyJob.status, copyJob.body && copyJob.body.code], [400, 'media.job.invalid'], `the jobs API copies no render: ${JSON.stringify(copyJob.body)}`);
    assert.strictEqual((await call('POST', `/api/v2/live/sounds/${snd}/withdraw`, { user: 7 })).status, 404, 'a stranger may not take it back');
    assert.strictEqual((await call('POST', `/api/v2/live/sounds/${snd}/withdraw`, { user: 6, body: { reason: 'because' } })).status, 400);
    const w = await call('POST', `/api/v2/live/sounds/${snd}/withdraw`, { user: 6, body: { reason: 'not_consented' } });
    assert.deepStrictEqual([w.status, w.body.sound.status], [200, 'withdrawn'], JSON.stringify(w.body));
    assert.strictEqual((await anon(`/s/${snd}/audio`)).status, 404, 'it stops playing at once');
    assert.strictEqual((await anon(before.location)).status, 410, 'an address signed before stops too (the file is gone)');
    assert.strictEqual((await anon(dl.headers.get('location'))).status, 410, 'and so does the download handed out before');
    assert.strictEqual((await model.getObject(head.media_id)).lifecycle_status, 'deleted', 'its render is deleted');
    assert.deepStrictEqual(await Promise.all(parts.map(async (id) => (await model.getObject(id)).lifecycle_status)), ['deleted', 'deleted'], 'and the copies a job made of it');
    const back = await call('POST', `/api/v2/live/objects/${head.media_id}/restore`);
    assert.deepStrictEqual([back.status, (await model.getObject(head.media_id)).lifecycle_status], [404, 'deleted'], `its maker cannot restore the render: ${JSON.stringify(back.body)}`);
    assert.strictEqual((await call('POST', `/api/v2/live/objects/${parts[0]}/restore`)).status, 404, 'nor a copy of it');
    assert.strictEqual((await anon(before.location)).status, 410, 'so the address signed before stays dead');
    const seen = (await call('GET', `/api/v2/live/sounds/${snd}`)).body.sound;
    assert.deepStrictEqual([seen.status, seen.withdrawn_reason, seen.media_id], ['withdrawn', 'not_consented', null], 'the maker is told it was taken back');
    assert.ok(!JSON.stringify(seen).includes('user:6'), 'but not by whom');
    assert.deepStrictEqual([(await call('PATCH', `/api/v2/live/sounds/${snd}`, { body: { title: 'Back?' } })).status, (await call('GET', `/api/v2/live/sounds/${snd}/download?format=wav`)).status], [409, 404],
        'a withdrawn sound cannot be edited or downloaded');
    assert.deepStrictEqual([(await call('POST', `/api/v2/live/sounds/${snd}/withdraw`, { user: 6 })).body.sound.status], ['withdrawn'], 'twice is the same');
    assert.strictEqual((await db.get('SELECT withdrawn_reason FROM media_sounds WHERE id = ?', [snd])).withdrawn_reason, 'not_consented', 'the first withdrawal is kept');
    list = (await call('GET', '/api/v2/live/sounds?made_from=me', { user: 6 })).body;
    assert.strictEqual(list.sounds.find((s) => s.id === snd).withdrawn_by_you, true);
    await model.softDelete(await model.getObject(hers));
    await model.restore(await model.getObject(hers));
    assert.deepStrictEqual([(await db.get('SELECT status FROM media_sounds WHERE id = ?', [snd])).status, (await db.get('SELECT status FROM media_sounds WHERE id = ?', [gone.id])).status,
        (await model.getObject(head.media_id)).lifecycle_status, (await model.getObject(goneRender)).lifecycle_status], ['withdrawn', 'deleted', 'deleted', 'deleted'],
    'a restored source brings back neither the sounds nor their renders');
    assert.strictEqual((await anon(`/s/${quiet.body.sound.id}/audio`)).status, 404, 'private stays private');

    // ── The same edit twice is one render; deleting one sound takes that file, and the other renders again when it is next
    //    played, with nobody editing or downloading it ──
    const twin = { v: 1, parts: [{ src: hers, from_ms: 500, to_ms: 3000 }] };
    const twinA = (await call('POST', '/api/v2/live/sounds', { user: 7, key: 'k-twin-a', body: { visibility: 'unlisted', recipe: twin } })).body.sound;
    const shared = await ready(twinA.id, 7);
    const twinB = await call('POST', '/api/v2/live/sounds', { user: 7, key: 'k-twin-b', body: { visibility: 'unlisted', recipe: twin } });
    assert.deepStrictEqual([twinB.body.deduped, twinB.body.sound.media_id], [true, shared.media_id], 'one render for both');
    assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${twinA.id}`, { user: 7 })).status, 204);
    assert.strictEqual((await model.getObject(shared.media_id)).lifecycle_status, 'deleted', 'the shared file goes with the deleted sound');
    const replayA = await anon(`/s/${twinB.body.sound.id}/audio`);
    assert.strictEqual(replayA.status, 503, 'the survivor is being made again');
    const again = await db.get("SELECT id FROM media_jobs WHERE job_type = 'sound.render' AND params::text LIKE ?", [`%${twinB.body.sound.id}%`]);
    assert.ok(again, 'its public read alone started the render again');
    assert.ok(await waitFor(async () => (await queue.get(again.id)).status === 'succeeded'), JSON.stringify(queue.jobPublic(await queue.get(again.id))));
    const replayed = await anon(`/s/${twinB.body.sound.id}/audio`);
    assert.strictEqual(replayed.status, 302, 'and then it plays');
    const survivor = (await call('GET', `/api/v2/live/sounds/${twinB.body.sound.id}`, { user: 7 })).body.sound;
    assert.strictEqual(survivor.status, 'ready');
    assert.notStrictEqual(survivor.media_id, shared.media_id, 'from a new file');
    assert.ok(replayed.location.includes(`/o/${survivor.media_id}?`));
    assert.strictEqual((await model.getObject(shared.media_id)).lifecycle_status, 'deleted', 'the deleted sound\'s file stays deleted');
    assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${twinA.id}`, { user: 7 })).status, 204, 'a repeated DELETE (a lost reply) is fine');
    assert.strictEqual((await model.getObject(survivor.media_id)).lifecycle_status, 'ready', "and leaves the survivor's new file alone");
    assert.strictEqual((await anon(`/s/${twinB.body.sound.id}/audio`)).status, 302, 'which still plays');

    // ── Every new encode counts against the day's allowance, a retry of a cache row whose render is gone too ──
    const owner7 = (await db.get('SELECT owner_subject FROM media_sounds WHERE id = ?', [survivor.id])).owner_subject;
    await model.softDelete(await model.getObject(survivor.media_id));
    await db.run('INSERT INTO media_sound_encodes (job_id, app_id, owner_subject, render_key, format, duration_ms) VALUES (?, ?, ?, ?, ?, ?)', ['job_filler', 'live', owner7, 'f'.repeat(64), 'm4a', 4 * 3600 * 1000]);
    const over = await call('GET', `/api/v2/live/sounds/${survivor.id}/download`, { user: 7 });
    assert.deepStrictEqual([over.status, over.body && over.body.code], [429, 'media.sound.daily_limit'], `a retry past the day's allowance is refused: ${JSON.stringify(over.body)}`);
    const waiting = await fetch(`${api}/s/${survivor.id}/audio`, { redirect: 'manual' });
    assert.deepStrictEqual([waiting.status, (await waiting.json()).code, Number(waiting.headers.get('retry-after')) >= 1], [503, 'media.sound.daily_limit', true], 'a read waits for the allowance too');
    // Room for one more encode of this edit (2.5 s), not two: the same edit encoded again counts again
    const spent7 = Number((await db.get("SELECT COALESCE(SUM(duration_ms), 0) AS n FROM media_sound_encodes WHERE owner_subject = ? AND job_id != 'job_filler'", [owner7])).n);
    assert.ok(spent7 >= 5000, `the encodes of the twins are in the ledger: ${spent7}`);
    await db.run("UPDATE media_sound_encodes SET duration_ms = ? WHERE job_id = 'job_filler'", [4 * 3600 * 1000 - spent7 - 3750]);
    const within = await call('GET', `/api/v2/live/sounds/${survivor.id}/download`, { user: 7 });
    assert.strictEqual(within.status, 202, `within it, the retry starts: ${JSON.stringify(within.body)}`);
    assert.ok(await waitFor(async () => (await queue.get(within.body.job.id)).status === 'succeeded'), 'the retry renders');
    await model.softDelete(await model.getObject((await call('GET', `/api/v2/live/sounds/${survivor.id}`, { user: 7 })).body.sound.media_id));
    const twice = await call('GET', `/api/v2/live/sounds/${survivor.id}/download`, { user: 7 });
    assert.deepStrictEqual([twice.status, twice.body && twice.body.code], [429, 'media.sound.daily_limit'], `the same edit encoded again counts again: ${JSON.stringify(twice.body)}`);
    await db.run("DELETE FROM media_sound_encodes WHERE job_id = 'job_filler'");
    assert.strictEqual((await ready(survivor.id, 7)).status, 'ready', 'within the allowance again, its read makes it again');

    // ── DELETE takes the delete verb (media.object.delete), not transform ──
    const transformOnly = await call('DELETE', `/api/v2/live/sounds/${survivor.id}`, { user: 7, bearer: svc(['media.derivative.create']) });
    assert.deepStrictEqual([transformOnly.status, transformOnly.body && transformOnly.body.code], [403, 'capability.denied'], 'transform alone may not delete');
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${survivor.id}`, { user: 7, bearer: svc(['media.object.read']) })).body.sound.status, 'ready', 'and nothing was deleted');
    assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${survivor.id}`, { user: 7, bearer: svc(['media.object.delete']) })).status, 204, 'the delete verb deletes');

    // ── A browser from an allowed origin may PATCH: the tenant preflight names it ──
    const pre = await fetch(`${api}/api/v2/live/sounds/${snd}`, { method: 'OPTIONS', headers: { origin: 'https://openvibe.live', 'access-control-request-method': 'PATCH' } });
    assert.strictEqual(pre.status, 204);
    assert.strictEqual(pre.headers.get('access-control-allow-origin'), 'https://openvibe.live');
    assert.ok((pre.headers.get('access-control-allow-methods') || '').split(/,\s*/).includes('PATCH'), pre.headers.get('access-control-allow-methods'));
    assert.strictEqual(auth.TENANT_CORS_METHODS, 'GET, POST, PUT, PATCH, DELETE, OPTIONS');

    // ── Taken back while its render runs: the job saves no file ──
    const original = render.render;
    let withdrawDuring = null;
    render.render = async (opts) => { const out = await original(opts); if (withdrawDuring) { await withdrawDuring(); withdrawDuring = null; } return out; };
    const late = await call('POST', '/api/v2/live/sounds', { key: 'k4', body: { recipe: { v: 1, parts: [{ src: hers, from_ms: 0, to_ms: 3500 }] } } });
    const lateId = late.body.sound.id;
    withdrawDuring = async () => assert.strictEqual((await call('POST', `/api/v2/live/sounds/${lateId}/withdraw`, { user: 6 })).status, 200);
    assert.ok(await waitFor(async () => ['failed', 'succeeded'].includes((await queue.get(late.body.sound.job_id)).status)), 'the job ends');
    const lateJob = await queue.get(late.body.sound.job_id);
    assert.deepStrictEqual([lateJob.status, withdrawDuring], ['failed', null], `it was taken back mid-render and failed: ${lateJob.status}`);
    assert.strictEqual((await db.all("SELECT id FROM media_objects WHERE kind = 'asset' AND lifecycle_status = 'ready' AND metadata LIKE ?", [`%${lateId}%`])).length, 0, 'and saved no file');

    // ── A job two sounds share fails when one is taken back mid-render; the other renders again on its next read ──
    const pair = { v: 1, parts: [{ src: hers, from_ms: 200, to_ms: 2600 }] };
    const first = (await call('POST', '/api/v2/live/sounds', { key: 'k-pair-a', body: { recipe: pair } })).body.sound;
    let second = null;
    withdrawDuring = async () => {
        second = await call('POST', '/api/v2/live/sounds', { key: 'k-pair-b', body: { recipe: pair } });
        assert.strictEqual((await call('POST', `/api/v2/live/sounds/${first.id}/withdraw`, { user: 6 })).status, 200);
    };
    assert.ok(await waitFor(async () => ['failed', 'succeeded'].includes((await queue.get(first.job_id)).status)), 'the shared job ends');
    assert.deepStrictEqual([second.body.deduped, second.body.sound.job_id, (await queue.get(first.job_id)).status], [true, first.job_id, 'failed'], 'the second sound joined the job that failed');
    const rejoined = await ready(second.body.sound.id);
    assert.strictEqual(rejoined.status, 'ready', `its read rendered it again: ${JSON.stringify(rejoined)}`);
    assert.notStrictEqual(rejoined.job_id, first.job_id);
    assert.strictEqual((await call('POST', `/api/v2/live/sounds/${first.id}/withdraw`, { user: 6 })).status, 200, 'taking it back again is fine');
    assert.strictEqual((await model.getObject(rejoined.media_id)).lifecycle_status, 'ready', "and leaves the other sound's new file alone");

    // ── A source made private while its render runs: the job saves no file ──
    const mid = await mk('mid.m4a', 6, 'public');
    withdrawDuring = async () => { await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [mid]); };
    const hush = (await call('POST', '/api/v2/live/sounds', { key: 'k-mid', body: { recipe: { v: 1, parts: [{ src: mid, from_ms: 0, to_ms: 2000 }] } } })).body.sound;
    const hushJob = await queue.waitFor(hush.job_id);
    assert.deepStrictEqual([hushJob && hushJob.status, hushJob && hushJob.error_code, withdrawDuring], ['failed', 'media.object.not_found', null],
        `made private mid-render, it failed: ${JSON.stringify(hushJob && queue.jobPublic(hushJob))}`);
    assert.strictEqual((await db.all("SELECT id FROM media_objects WHERE kind = 'asset' AND lifecycle_status = 'ready' AND metadata LIKE ?", [`%${hush.id}%`])).length, 0, 'and saved no file');
    render.render = original;

    // ── A source made private by its owner, or hidden, after the sound was made: the maker's download and read no longer
    //    hand out her audio or encode it again (as /s/ already refuses), and the read says why it will not play ──
    const later = await mk('later.m4a', 6, 'public');
    const quote = { v: 1, parts: [{ src: later, from_ms: 0, to_ms: 2000 }] };
    const qa = (await call('POST', '/api/v2/live/sounds', { user: 8, key: 'k-later-a', body: { visibility: 'unlisted', recipe: quote } })).body.sound;
    assert.strictEqual((await ready(qa.id, 8)).status, 'ready');
    const qb = (await call('POST', '/api/v2/live/sounds', { user: 8, key: 'k-later-b', body: { visibility: 'unlisted', recipe: quote } })).body.sound;
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${qa.id}/download`, { user: 8 })).status, 302, 'it downloads while she shares it');
    const qaFile = (await call('GET', `/api/v2/live/sounds/${qa.id}`, { user: 8 })).body.sound.media_id;
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${qaFile}/download`, { user: 8 })).status, 200, 'its file is the maker\'s asset');
    // A copy made before jobs refused to copy a render (derive.isSoundRender): its mark is lifted while that remux runs.
    const qaMark = (await db.get('SELECT render_of_sound FROM media_objects WHERE id = ?', [qaFile])).render_of_sound;
    await db.run('UPDATE media_objects SET render_of_sound = NULL WHERE id = ?', [qaFile]);
    const remuxJob = (await queue.enqueue({ appId: 'live', type: 'object.remux', objectId: qaFile, params: {}, createdBy: 'test' })).job;
    worker.kick();
    const remuxed = await queue.waitFor(remuxJob.id);
    await db.run('UPDATE media_objects SET render_of_sound = ? WHERE id = ?', [qaMark, qaFile]);
    assert.strictEqual(remuxed && remuxed.status, 'succeeded', JSON.stringify(remuxed && queue.jobPublic(remuxed)));
    const qaCopy = queue.parseJson(remuxed.result, {}).object_id;
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${qaCopy}`, { user: 8 })).status, 200, 'a copy a job made of it is hers while she shares it');
    const heldLink = (await call('GET', `/api/v2/live/objects/${qaFile}/download`, { user: 8 })).body.url;
    assert.strictEqual((await anon(heldLink)).status, 200, 'and an address signed now plays');
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [later]);
    const jobsOf = async (id) => (await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render' AND params::text LIKE ?", [`%${id}%`])).length;
    const qaJobs = await jobsOf(qa.id);
    const closed = [await call('GET', `/api/v2/live/sounds/${qa.id}/download`, { user: 8 }), await call('GET', `/api/v2/live/sounds/${qa.id}/download?format=wav`, { user: 8 })];
    assert.deepStrictEqual(closed.map((r) => r.status), [404, 404], `her now private audio is not handed out, nor encoded again: ${JSON.stringify(closed.map((r) => r.body))}`);
    assert.strictEqual(await jobsOf(qa.id), qaJobs, 'no new encode of it');
    assert.deepStrictEqual([(await call('GET', `/api/v2/live/objects/${qaFile}/download`, { user: 8 })).status, (await call('GET', `/api/v2/live/objects/${qaFile}`, { user: 8 })).status],
        [404, 404], 'nor is the file handed out through the objects API');
    assert.deepStrictEqual([(await call('GET', `/api/v2/live/objects/${qaCopy}`, { user: 8 })).status, (await call('GET', `/api/v2/live/objects/${qaCopy}/download`, { user: 8 })).status],
        [404, 404], 'nor a copy a job made of it before');
    assert.strictEqual((await anon(heldLink)).status, 404, 'and an address signed before stops now, not at its expiry');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${qaFile}`, { user: '' })).status, 200, 'the tenant itself (no user) still sees its asset');
    const shut = (await call('GET', `/api/v2/live/sounds/${qa.id}`, { user: 8 })).body.sound;
    assert.deepStrictEqual([shut.status, shut.media_id, shut.error_code], ['failed', null, 'media.object.not_found'], `the read says it will not play: ${JSON.stringify(shut)}`);
    assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${qa.id}`, { user: 8 })).status, 204);   // takes the shared render
    const qbJobs = await jobsOf(qb.id);
    const qbSeen = (await call('GET', `/api/v2/live/sounds/${qb.id}`, { user: 8 })).body.sound;
    assert.deepStrictEqual([await jobsOf(qb.id), qbSeen.status], [qbJobs, 'failed'], 'the twin is not made again from her private audio on its read');
    await db.run("UPDATE media_objects SET visibility = 'public', review_status = 'hidden' WHERE id = ?", [later]);
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${qb.id}/download?format=mp3`, { user: 8 })).status, 404, 'nor from a hidden source');
    await db.run("UPDATE media_objects SET review_status = 'clear' WHERE id = ?", [later]);
    assert.strictEqual((await ready(qb.id, 8)).status, 'ready', 'once she shares it again, its read makes it again');

    worker.stop();
    server.close();
    stub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('sound edits: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
