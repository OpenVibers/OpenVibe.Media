'use strict';
// Sounds rendered from ranges (docs/sounds.md, plan-audio piece 3): the recipe's arithmetic and refusals, three moments of
// two recordings stitched into one m4a whose length is the recipe's to ±20 ms and whose loudness is -16 LUFS ±1 LU, the
// render cache (one job for the same edit), idempotency, the public /s/:snd/audio answer for who may hear it, downloads in
// another format, deletion of any source taking the render and the sound with it, restore only once every source is back,
// and a sandbox tenant with no public URL. The ffmpeg parts are skipped without ffmpeg.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-sounds-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    for (const [k, n] of [['VOD_PATH', 'vods'], ['CLIPS_PATH', 'clips'], ['FILES_PATH', 'files'], ['THUMBNAILS_PATH', 'thumbnails'], ['PASTES_PATH', 'pastes'], ['OBJECTS_PATH', 'objects']]) process.env[k] = dir(n);
    process.env.MEDIA_JOBS_POLL_MS = '50';
    process.env.MEDIA_INVARIANT_SCAN_HOURS = '0';
    process.env.MEDIA_UPLOAD_MIN_FREE_MB = '0';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    // Network's keys, before any server module loads them: the person signed in to openvibe.media (the ov_token cookie) is
    // a real RS256 JWT verified offline against this JWKS.
    const crypto = require('crypto');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwksDoc = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'sounds-test-1', alg: 'RS256', use: 'sig' }] };
    const jwks = http.createServer((req, res) => {
        if (String(req.url).includes('/.well-known/jwks')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(jwksDoc)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => jwks.listen(0, '127.0.0.1', r));
    const NETWORK_ORIGIN = `http://127.0.0.1:${jwks.address().port}`;
    process.env.OV_NETWORK_URL = NETWORK_ORIGIN;
    const mintSession = (subjectId) => {
        const now = Math.floor(Date.now() / 1000);
        const b64u = (x) => Buffer.from(x).toString('base64url');
        const data = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'sounds-test-1' }))}.${b64u(JSON.stringify({ sub: subjectId, subject_id: subjectId, aud: 'openvibe.media', iss: NETWORK_ORIGIN, iat: now, exp: now + 3600 }))}`;
        return `${data}.${crypto.sign(null, Buffer.from(data), privateKey).toString('base64url')}`;
    };
    const recipes = require('../server/sounds/recipe');
    const render = require('../server/sounds/render');

    // ── The recipe: the plan's Tuesday example, its arithmetic and its cut map ──
    const A = 'med_01JFA000000000000000000000';
    const B = 'med_01JFB000000000000000000000';
    const tuesday = recipes.validate({ v: 1, parts: [
        { src: A, from_ms: 812300, to_ms: 819900, fade_in_ms: 20, fade_out_ms: 80 },
        { src: B, from_ms: 1000, to_ms: 5400, join: { crossfade_ms: 250 } },
        { src: A, from_ms: 905000, to_ms: 911200, join: { gap_ms: 400 } }], out: { loudness_lufs: -16, channels: 1 } });
    const t = recipes.timeline(tuesday);
    assert.strictEqual(t.duration_ms, 18350, '7600 + 4400 - 250 + 400 + 6200');
    assert.deepStrictEqual(t.cuts, [{ at_ms: 7350, kind: 'crossfade', from: `${B}:1000` }, { at_ms: 11750, kind: 'gap', from: `${A}:905000` }]);
    assert.deepStrictEqual(t.moments, [`${A}:812300-819900`, `${B}:1000-5400`, `${A}:905000-911200`]);
    assert.deepStrictEqual(recipes.timeline(recipes.validate({ v: 1, parts: [{ src: A, from_ms: 0, to_ms: 1000 }] })).cuts, [], 'one part with no edits has no cuts');
    assert.deepStrictEqual(recipes.validate({ v: 1, parts: [{ src: A, from_ms: 0, to_ms: 1000 }] }).out, { loudness_lufs: -16, channels: 1 }, 'podcast loudness, mono by default');
    const refusal = (recipe) => { try { recipes.validate(recipe); return null; } catch (e) { return [e.status, e.code]; } };
    const one = (extra) => ({ v: 1, parts: [{ src: A, from_ms: 0, to_ms: 1000, ...extra }] });
    assert.deepStrictEqual(refusal(one({ pitch: 2 })), [422, 'sound.refused'], 'pitch is refused for good');
    assert.deepStrictEqual(refusal(one({ reverse: true })), [422, 'sound.refused'], 'reversing is refused');
    assert.deepStrictEqual(refusal({ v: 1, parts: [{ src: A, from_ms: 0, to_ms: 249 }] }), [422, 'sound.refused'], 'a part under 250 ms is refused');
    assert.deepStrictEqual(refusal(one({ speed: 1.25 })), [422, 'sound.not_yet'], 'speed comes later');
    assert.deepStrictEqual(refusal({ ...one({}), bed: { src: B } }), [422, 'sound.not_yet'], 'a music bed comes later');
    assert.deepStrictEqual(refusal(one({ mute: [] })), [422, 'sound.not_yet'], 'bleeps come later');
    assert.deepStrictEqual(refusal(one({ colour: 'red' })), [400, 'media.sound.invalid'], 'an unknown field is a mistake');
    assert.deepStrictEqual(refusal({ v: 1, parts: Array.from({ length: 65 }, (_, i) => ({ src: A, from_ms: i * 1000, to_ms: i * 1000 + 500 })) }), [400, 'media.sound.invalid'], 'at most 64 parts');
    assert.deepStrictEqual(refusal({ v: 1, parts: [{ src: A, from_ms: 0, to_ms: 1000 }, { src: B, from_ms: 0, to_ms: 1000, join: { crossfade_ms: 1000 } }] }), [400, 'media.sound.invalid'], 'a crossfade shorter than both parts');
    assert.deepStrictEqual(refusal({ v: 1, parts: [{ src: 'legacy:live:vod:1', from_ms: 0, to_ms: 1000 }] }), [400, 'media.sound.invalid']);
    assert.deepStrictEqual(refusal({ ...one({}), out: { loudness_lufs: -30 } }), [400, 'media.sound.invalid'], 'only the three loudness targets');
    const gens = { [A]: 'g1', [B]: 'g1' };
    assert.notStrictEqual(recipes.renderKey(tuesday, gens, 'm4a'), recipes.renderKey(tuesday, { ...gens, [B]: 'g2' }, 'm4a'), 'a new source generation is a new render');
    assert.notStrictEqual(recipes.renderKey(tuesday, gens, 'm4a'), recipes.renderKey(tuesday, gens, 'wav'), 'each format has its key');
    assert.match(render.graph(tuesday), /acrossfade=d=0\.250/);
    assert.match(render.graph(tuesday), /apad=pad_dur=0\.400/);
    assert.match(render.graph(tuesday), /afade=t=out:st=7\.520:d=0\.080/);

    const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
    if (!hasFfmpeg) { console.log('sound render: skipped (ffmpeg not found)'); jwks.close(); fs.rmSync(tmp, { recursive: true, force: true }); return; }

    // The Network stand-in: tokens, and identity_legacy_map for Live's users 5, 6, 7 and 9 (8 has no account). `network.down`
    // makes resolve-batch fail; `network.asked` counts its calls.
    const SUBJECTS = { 5: 'usr_01JFS500000000000000000005', 6: 'usr_01JFS600000000000000000006', 7: 'usr_01JFS700000000000000000007', 9: 'usr_01JFS900000000000000000009' };
    const network = { down: false, asked: 0 };
    const stub = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end('{"access_token":"tok","token_type":"Bearer","expires_in":300}');
            if (req.url === '/internal/identity/resolve-batch') {
                network.asked++;
                if (network.down) { res.statusCode = 503; return res.end('{"error":"unavailable"}'); }
                const q = JSON.parse(raw);
                const results = Object.fromEntries(q.ids.map((id) => [id, SUBJECTS[id] && q.system === 'live' ? { subject: { type: 'user', id: SUBJECTS[id] } } : null]));
                return res.end(JSON.stringify({ results }));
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
    await db.upsertApp({ app_id: 'sbx', api_key: 'sbx-key' });
    await db.run("UPDATE apps SET env = 'sandbox' WHERE app_id = 'sbx'");
    require('../server/events').init({ eventsUrl: stubUrl, clientSecret: 's', networkUrl: stubUrl, intervalMs: 60000 });
    const model = require('../server/objects/model');
    const queue = require('../server/jobs/queue');
    const worker = require('../server/jobs/worker');
    require('../server/vod/recorder').activeCount = () => 1;   // a stream is live: the sound lane still runs
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v2/:app/sounds', require('../server/sounds/routes'));
    app.use('/api/v2/:app/objects', require('../server/objects/routes'));
    app.use('/api/v2/:app/jobs', require('../server/jobs/routes'));
    app.use('/o', require('../server/objects/routes').publicRouter);
    app.use(require('../server/sounds/routes').publicRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { body, key, user = 5, appKey = 'live-key', headers = {} } = {}) => {
        const res = await fetch(api + p, { method, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body),
            headers: { authorization: `Bearer ${appKey}`, 'content-type': 'application/json', ...(user != null && { 'x-ov-user-id': String(user) }), ...(key && { 'idempotency-key': key }), ...headers } });
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
    };
    const anon = async (p) => { const res = await fetch(api + p, { redirect: 'manual' }); return { status: res.status, location: res.headers.get('location') }; };
    await worker.start();
    await require('../server/auth').networkKeys().start();

    // Two recordings of user 5: a 20 s tone and a 10 s noise, quiet and unequal, so making them even has work to do.
    const mk = (name, args, appId = 'live', visibility = 'unlisted', owner = 5) => {
        const f = path.join(process.env.VOD_PATH, name);
        const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, f]);
        assert.strictEqual(r.status, 0, String(r.stderr));
        return (async () => {
            const id = await model.createObject({ app_id: appId, owner_user_id: owner, lifecycle_status: 'ready', kind: 'file', visibility, mime_type: 'audio/mp4', size_bytes: fs.statSync(f).size });
            await model.upsertLocation(id, { provider: 'local', key: f, state: 'present', size_bytes: fs.statSync(f).size, verified: true });
            return id;
        })();
    };
    const tone = await mk('tone.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=20', '-af', 'volume=-28dB', '-c:a', 'aac']);
    const noise = await mk('noise.m4a', ['-f', 'lavfi', '-i', 'anoisesrc=color=pink:sample_rate=48000:amplitude=0.05:duration=10', '-c:a', 'aac']);
    const probeMs = (file) => Math.round(Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout) * 1000);
    const loudness = (file) => Number(/Integrated loudness:\s+I:\s+(-?[\d.]+) LUFS/.exec(spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128', '-f', 'null', '-'], { encoding: 'utf8' }).stderr)[1]);
    const fileOf = async (id) => (await model.listLocations(id))[0].key;
    const waitSound = async (id, { appId = 'live', appKey = 'live-key', user = 5 } = {}) => {
        let s = null;
        assert.ok(await waitFor(async () => { s = (await call('GET', `/api/v2/${appId}/sounds/${id}`, { appKey, user })).body.sound; return s.status !== 'rendering'; }), 'the render finishes');
        return s;
    };

    // ── Three moments from two recordings → one m4a ──
    const recipe = { v: 1, parts: [
        { src: tone, from_ms: 2000, to_ms: 9600, fade_in_ms: 20, fade_out_ms: 80 },
        { src: noise, from_ms: 1000, to_ms: 5400, join: { crossfade_ms: 250 } },
        { src: tone, from_ms: 12000, to_ms: 18200, join: { gap_ms: 400 } }], out: { loudness_lufs: -16, channels: 1 } };
    const body = { title: "Tuesday's best 18 seconds", visibility: 'unlisted', recipe };
    assert.strictEqual((await call('POST', '/api/v2/live/sounds', { body })).status, 400, 'an Idempotency-Key is required');
    const made = await call('POST', '/api/v2/live/sounds', { body, key: 'tuesday-1' });
    assert.strictEqual(made.status, 202, JSON.stringify(made.body));
    const s1 = made.body.sound;
    assert.match(s1.id, /^snd_[0-9A-Z]{26}$/);
    assert.deepStrictEqual([s1.status, s1.version, s1.duration_ms, s1.visibility, made.body.deduped], ['rendering', 1, 18350, 'unlisted', false]);
    assert.deepStrictEqual(s1.cuts.map((c) => [c.at_ms, c.kind]), [[7350, 'crossfade'], [11750, 'gap']]);
    assert.strictEqual(s1.url, `https://media.test/s/${s1.id}`);
    const ready = await waitSound(s1.id);
    assert.strictEqual(ready.status, 'ready', JSON.stringify(ready));
    // The sound is ready once its file is committed (the job's checkpoint); the job records its result just after, so
    // wait for the job to end before reading it (test-pg read it in between: result was still null).
    const job = queue.jobPublic(await queue.waitFor(ready.job_id));
    assert.strictEqual(job.status, 'succeeded', JSON.stringify(job));
    assert.strictEqual(job.type, 'sound.render');
    const renderObj = await model.getObject(ready.media_id);
    assert.deepStrictEqual([renderObj.kind, renderObj.mime_type, renderObj.visibility, Number(renderObj.owner_user_id)], ['asset', 'audio/mp4', 'private', 5]);
    const m4a = await fileOf(ready.media_id);
    assert.ok(Math.abs(probeMs(m4a) - 18350) <= 20, `the m4a is the recipe's length ±20 ms: ${probeMs(m4a)}`);
    assert.ok(Math.abs(job.result.duration_ms - 18350) <= 20, 'the job reports the measured length');
    const lufs = loudness(m4a);
    assert.ok(Math.abs(lufs - -16) <= 1, `integrated loudness is -16 LUFS ±1 LU: ${lufs}`);
    assert.match(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags=comment', '-of', 'csv=p=0', m4a], { encoding: 'utf8' }).stdout,
        new RegExp(`Made on OpenVibe from: https://media.test/m/${tone}/2000-9600 .*stitched from 3 moments`));
    const rels = await db.all("SELECT to_object_id FROM media_relationships WHERE from_object_id = ? AND relation = 'derived_from' ORDER BY to_object_id", [ready.media_id]);
    assert.deepStrictEqual(rels.map((r) => r.to_object_id), [tone, noise].sort(), 'derived from every source');
    assert.strictEqual((await db.all('SELECT 1 FROM media_variants WHERE derived_object_id = ?', [ready.media_id])).length, 2, 'one variant per source');

    // ── The cache: a replay, the same edit under another key, and a key reused for another edit ──
    const replay = await call('POST', '/api/v2/live/sounds', { body, key: 'tuesday-1' });
    assert.deepStrictEqual([replay.status, replay.headers.get('idempotent-replayed'), replay.body.sound.id], [200, 'true', s1.id]);
    const again = await call('POST', '/api/v2/live/sounds', { body: { ...body, title: 'Same edit, new name' }, key: 'tuesday-2' });
    assert.strictEqual(again.status, 202);
    assert.notStrictEqual(again.body.sound.id, s1.id, 'a second sound');
    assert.deepStrictEqual([again.body.deduped, again.body.sound.status, again.body.sound.media_id], [true, 'ready', ready.media_id], 'it is answered from the cache');
    assert.strictEqual((await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render'")).length, 1, 'the same edit made one job');
    const conflict = await call('POST', '/api/v2/live/sounds', { body: { ...body, title: 'Other' }, key: 'tuesday-1' });
    assert.deepStrictEqual([conflict.status, conflict.body.code], [409, 'media.sound.idempotency_conflict']);
    assert.strictEqual((await call('POST', '/api/v2/live/sounds', { body: { ...body, recipe: { ...recipe, out: { pitch: 3 } } }, key: 'k-pitch' })).body.code, 'sound.refused');

    // ── Who may hear it: anyone with the link while every source is unlisted, nobody once one is private ──
    const heard = await anon(`/s/${s1.id}/audio`);
    assert.strictEqual(heard.status, 302);
    assert.match(heard.location, new RegExp(`^https://media\\.test/o/${ready.media_id}\\?snd=${s1.id}&exp=\\d+&sig=`), 'a short signed address of the render, for this sound');
    assert.strictEqual((await anon(`/s/snd_01JG0000000000000000000000/audio`)).status, 404);
    const other = await call('GET', `/api/v2/live/sounds/${s1.id}`, { user: 6 });
    assert.strictEqual(other.status, 404, "another person's sound is missing to them");
    const privateSrc = await mk('mine.m4a', ['-f', 'lavfi', '-i', 'sine=duration=3', '-c:a', 'aac'], 'live', 'private');
    const theirs = await call('POST', '/api/v2/live/sounds', { user: 6, key: 'k-6', body: { recipe: { v: 1, parts: [{ src: privateSrc, from_ms: 0, to_ms: 2000 }] } } });
    assert.deepStrictEqual([theirs.status, theirs.body.code], [404, 'media.object.not_found'], "a private source is missing to another person");
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [noise]);
    assert.strictEqual((await db.get('SELECT visibility FROM media_sounds WHERE id = ?', [s1.id])).visibility, 'private', 'a source lowered lowers the sound');
    assert.strictEqual((await anon(`/s/${s1.id}/audio`)).status, 404, 'and nobody else may hear it');
    await db.run("UPDATE media_objects SET visibility = 'unlisted' WHERE id = ?", [noise]);
    assert.strictEqual((await db.get('SELECT visibility FROM media_sounds WHERE id = ?', [s1.id])).visibility, 'private', 'raising it again never raises the sound');
    // The maker signed in to openvibe.media opens their private sound's page and hears it: the browser sends the ov_token
    // cookie, no bearer. Someone else signed in, and a cookie that does not verify, are anonymous: 404.
    const page = async (p, cookie) => (await fetch(api + p, { redirect: 'manual', headers: cookie ? { cookie } : {} }));
    const makerCookie = `ov_token=${mintSession(SUBJECTS[5])}`;
    assert.strictEqual((await page(`/s/${s1.id}`, makerCookie)).status, 200, 'the signed-in maker opens the page of their private sound');
    const makerAudio = await page(`/s/${s1.id}/audio`, makerCookie);
    assert.strictEqual(makerAudio.status, 302, 'and its player plays for them');
    const makerHeard = new URL(makerAudio.headers.get('location'));
    assert.strictEqual((await fetch(`${api}${makerHeard.pathname}${makerHeard.search}`, { redirect: 'manual' })).status, 200, "the maker's link serves the render");
    assert.strictEqual((await page(`/s/${s1.id}`, `ov_token=${mintSession(SUBJECTS[6])}`)).status, 404, 'another person signed in: missing');
    assert.strictEqual((await page(`/s/${s1.id}/audio`, `ov_token=${mintSession(SUBJECTS[6])}`)).status, 404);
    assert.strictEqual((await page(`/s/${s1.id}`, 'ov_token=not-a-token')).status, 404, 'a cookie that does not verify is nobody');
    assert.strictEqual((await page(`/s/${s1.id}`)).status, 404, 'and no cookie: missing');

    // ── A download in another format: made on request, then cached ──
    const dl = await call('GET', `/api/v2/live/sounds/${s1.id}/download?format=wav`);
    assert.strictEqual(dl.status, 202, JSON.stringify(dl.body));
    assert.ok(await waitFor(async () => (await queue.get(dl.body.job.id)).status === 'succeeded'), JSON.stringify(queue.jobPublic(await queue.get(dl.body.job.id))));
    const wavId = (await queue.get(dl.body.job.id)) && queue.jobPublic(await queue.get(dl.body.job.id)).result.object_id;
    assert.strictEqual((await model.getObject(wavId)).mime_type, 'audio/wav');
    assert.ok(Math.abs(probeMs(await fileOf(wavId)) - 18350) <= 20, 'the wav is the same length');
    const dl2 = await call('GET', `/api/v2/live/sounds/${s1.id}/download?format=wav`);
    assert.strictEqual(dl2.status, 302);
    assert.match(dl2.headers.get('location'), new RegExp(`/o/${wavId}\\?exp=`));
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${s1.id}/download?format=aiff`)).status, 400);

    // ── A download rechecks every source: user 5 quotes user 6's public recording, which 6 then makes private or hides ──
    const bobs = await mk('bob.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-c:a', 'aac'], 'live', 'public', 6);
    const quoted = await call('POST', '/api/v2/live/sounds', { key: 'quote-bob', body: { visibility: 'public', recipe: { v: 1, parts: [{ src: bobs, from_ms: 0, to_ms: 3000 }] } } });
    assert.strictEqual(quoted.status, 202, JSON.stringify(quoted.body));
    assert.strictEqual((await waitSound(quoted.body.sound.id)).status, 'ready');
    const qdl = (format = 'm4a') => call('GET', `/api/v2/live/sounds/${quoted.body.sound.id}/download?format=${format}`);
    assert.strictEqual((await qdl()).status, 302, 'while the source is public its quote downloads');
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [bobs]);
    const jobsBefore = (await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render'")).length;
    assert.deepStrictEqual([(await qdl()).status, (await qdl()).body.code], [404, 'media.sound.not_found'], 'the cached render of a now-private source is not handed out');
    assert.strictEqual((await qdl('mp3')).status, 404, 'nor rendered again in another format');
    assert.strictEqual((await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render'")).length, jobsBefore, 'and no render job is started');
    await db.run("UPDATE media_objects SET visibility = 'public', review_status = 'hidden' WHERE id = ?", [bobs]);
    assert.strictEqual((await qdl()).status, 404, 'a hidden source: the same');
    await db.run("UPDATE media_objects SET review_status = NULL WHERE id = ?", [bobs]);
    assert.strictEqual((await qdl()).status, 302, 'made public and visible again, it downloads again');

    // ── A link signed before a source was quarantined, hidden or made private stops at once, not when it expires ──
    const resetLimits = () => require('../server/actor-limits').limits.reset();   // these checks download more than 10 a minute
    resetLimits();
    const signedAt = new URL((await qdl()).headers.get('location'));
    const viaLink = async (u = signedAt) => (await fetch(`${api}${u.pathname}${u.search}`, { redirect: 'manual' })).status;
    assert.strictEqual(await viaLink(), 200, 'the signed link serves the render');
    await db.run("UPDATE media_objects SET review_status = 'quarantined' WHERE id = ?", [bobs]);
    assert.strictEqual(await viaLink(), 404, 'a link signed before its source was quarantined serves nothing');
    await db.run("UPDATE media_objects SET review_status = 'hidden' WHERE id = ?", [bobs]);
    assert.strictEqual(await viaLink(), 404, 'nor once it is hidden');
    await db.run("UPDATE media_objects SET review_status = NULL, visibility = 'private' WHERE id = ?", [bobs]);
    assert.strictEqual(await viaLink(), 404, 'nor once its owner made it private');
    await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [bobs]);
    assert.strictEqual(await viaLink(), 200, 'visible again, the same link serves again');
    const appKeyDl = await call('GET', `/api/v2/live/sounds/${quoted.body.sound.id}/download`, { user: null });
    assert.strictEqual(appKeyDl.status, 302, 'the app key downloads its user\'s sound');
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [bobs]);
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${quoted.body.sound.id}/download`, { user: null })).status, 404,
        "and not once a source is private to someone else than the sound's maker: no link it could be handed would serve");
    await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [bobs]);

    // ── The render is also an object of its maker: the objects API rechecks its sources the same way, and nothing is
    // made from a render (no MP4 copy, no timeline, no sound quoting it), so no copy outlives that recheck ──
    const quotedRender = (await waitSound(quoted.body.sound.id)).media_id;
    const objDl = (q = '') => call('GET', `/api/v2/live/objects/${quotedRender}/download${q}`);
    assert.strictEqual((await objDl()).status, 200, 'while its source may be quoted, the maker downloads the render object');
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [bobs]);
    assert.deepStrictEqual([(await objDl()).status, (await objDl()).body.code, (await objDl('?format=mp4')).status], [404, 'media.object.not_found', 404],
        "once its source is private to someone else, the objects API does not hand the render out either");
    await db.run("UPDATE media_objects SET visibility = 'public', review_status = 'hidden' WHERE id = ?", [bobs]);
    assert.strictEqual((await objDl()).status, 404, 'nor once the source is hidden');
    await db.run("UPDATE media_objects SET review_status = NULL WHERE id = ?", [bobs]);
    assert.strictEqual((await objDl()).status, 200, 'visible again, it downloads again');
    assert.strictEqual((await objDl('?format=mp4')).status, 400, 'a render is no source of an MP4 copy (its formats come from the sounds API)');
    const ofRender = await call('POST', '/api/v2/live/sounds', { key: 'of-render', body: { recipe: { v: 1, parts: [{ src: quotedRender, from_ms: 0, to_ms: 2000 }] } } });
    assert.deepStrictEqual([ofRender.status, ofRender.body.code], [422, 'media.sound.source_is_sound'], "a sound quotes recordings, not another sound's render");

    // ── A sound the previous release stored for an app's user under their app-local owner (app:live:user:9: it did not yet
    // resolve the Network subject) answers the same request after the upgrade: replayed, never a second sound and encode ──
    resetLimits();
    const legacyBody = { title: 'Before the upgrade', visibility: 'unlisted', recipe: { v: 1, parts: [{ src: tone, from_ms: 0, to_ms: 1200 }] } };
    const legacyRecipe = recipes.validate(legacyBody.recipe);
    const legacySound = 'snd_01JG9999999999999999999999';
    await db.run(`INSERT INTO media_sounds (id, app_id, namespace, owner_subject, owner_user_id, title, visibility, idempotency_key, request_hash)
                  VALUES (?, 'live', ?, 'app:live:user:9', '9', ?, 'unlisted', 'legacy-1', ?)`,
    [legacySound, (await db.get('SELECT namespace FROM media_sounds WHERE id = ?', [s1.id])).namespace, legacyBody.title,
        recipes.bodyHash({ title: legacyBody.title, visibility: legacyBody.visibility, recipe: legacyRecipe })]);
    await db.run('INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, 1, ?, ?, ?)',
        [legacySound, JSON.stringify(legacyRecipe), recipes.bodyHash(legacyRecipe), 'app:live:user:9']);
    const legacyCounts = async () => [(await db.all('SELECT id FROM media_sounds')).length, (await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render'")).length];
    const legacyBefore = await legacyCounts();
    const legacyReplay = await call('POST', '/api/v2/live/sounds', { user: 9, key: 'legacy-1', body: legacyBody });
    assert.deepStrictEqual([legacyReplay.status, legacyReplay.headers.get('idempotent-replayed'), legacyReplay.body.sound && legacyReplay.body.sound.id], [200, 'true', legacySound],
        `the same user and key replay the sound stored before the upgrade: ${JSON.stringify(legacyReplay.body)}`);
    const legacyConflict = await call('POST', '/api/v2/live/sounds', { user: 9, key: 'legacy-1', body: { ...legacyBody, title: 'Another' } });
    assert.deepStrictEqual([legacyConflict.status, legacyConflict.body.code], [409, 'media.sound.idempotency_conflict'], 'and another body under that key is a conflict');
    assert.deepStrictEqual(await legacyCounts(), legacyBefore, 'no second sound and no encode');
    await db.run('DELETE FROM media_sound_versions WHERE sound_id = ?', [legacySound]);
    await db.run('DELETE FROM media_sounds WHERE id = ?', [legacySound]);

    // ── A maker named by X-OV-User-Id quotes their own private recording that names them by their subject alone: create
    // resolves the subject, and so does every read that asks again (the status, a download, an edit, the render object) ──
    resetLimits();
    const subjFile = path.join(process.env.VOD_PATH, 'subject-only.m4a');
    assert.strictEqual(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=510:duration=4', '-c:a', 'aac', subjFile]).status, 0);
    const subjOnly = await model.createObject({ app_id: 'live', owner_subject: SUBJECTS[5], lifecycle_status: 'ready', kind: 'file', visibility: 'private',
        mime_type: 'audio/mp4', size_bytes: fs.statSync(subjFile).size });
    await model.upsertLocation(subjOnly, { provider: 'local', key: subjFile, state: 'present', size_bytes: fs.statSync(subjFile).size, verified: true });
    const subjMade = await call('POST', '/api/v2/live/sounds', { key: 'subject-only', body: { recipe: { v: 1, parts: [{ src: subjOnly, from_ms: 0, to_ms: 2000 }] } } });
    assert.strictEqual(subjMade.status, 202, JSON.stringify(subjMade.body));
    const subjReady = await waitSound(subjMade.body.sound.id);
    assert.deepStrictEqual([subjReady.status, subjReady.error_code], ['ready', undefined], `its maker reads it ready, not failed: ${JSON.stringify(subjReady)}`);
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${subjMade.body.sound.id}/download`)).status, 302, 'downloads it');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${subjReady.media_id}/download`)).status, 200, 'and its render object');
    const subjEdit = await call('PATCH', `/api/v2/live/sounds/${subjMade.body.sound.id}`, { body: { version: 1, recipe: { v: 1, parts: [{ src: subjOnly, from_ms: 0, to_ms: 2500 }] } } });
    assert.deepStrictEqual([subjEdit.status, subjEdit.body.sound && subjEdit.body.sound.version], [200, 2], `and edits it over the same source: ${JSON.stringify(subjEdit.body)}`);
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${subjMade.body.sound.id}`, { user: 6 })).status, 404, 'another user still finds no such sound');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${subjReady.media_id}/download`, { user: 6 })).status, 404, 'nor its render');

    // ── An ordinary upload whose metadata names a sound_id and a render_key is no render: only the render job marks one ──
    const lookFile = path.join(process.env.VOD_PATH, 'lookalike.m4a');
    assert.strictEqual(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=770:duration=3', '-c:a', 'aac', lookFile]).status, 0);
    const lookalike = await model.createObject({ app_id: 'live', owner_user_id: 5, lifecycle_status: 'ready', kind: 'asset', visibility: 'private', mime_type: 'audio/mp4',
        size_bytes: fs.statSync(lookFile).size, metadata: { sound_id: s1.id, render_key: 'f'.repeat(64), filename: 'lookalike.m4a' } });
    await model.upsertLocation(lookalike, { provider: 'local', key: lookFile, state: 'present', size_bytes: fs.statSync(lookFile).size, verified: true });
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${lookalike}/download`)).status, 200, 'its owner downloads it');
    const quotesLookalike = await call('POST', '/api/v2/live/sounds', { key: 'lookalike', body: { recipe: { v: 1, parts: [{ src: lookalike, from_ms: 0, to_ms: 2000 }] } } });
    assert.strictEqual(quotesLookalike.status, 202, `and it is a recording a sound may quote: ${JSON.stringify(quotesLookalike.body)}`);
    assert.ok((await model.getObject(quotedRender)).render_of_sound === quoted.body.sound.id, 'a real render is marked by its column');

    // ── Two makers' identical edits are two renders, each with its own variant: deleting the source takes both ──
    resetLimits();
    const shared = await mk('shared.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=4', '-c:a', 'aac'], 'live', 'public', 6);
    const sharedRecipe = { v: 1, parts: [{ src: shared, from_ms: 0, to_ms: 2500 }] };
    const by5 = await call('POST', '/api/v2/live/sounds', { user: 5, key: 'shared-5', body: { recipe: sharedRecipe } });
    const by9 = await call('POST', '/api/v2/live/sounds', { user: 9, key: 'shared-9', body: { recipe: sharedRecipe } });
    assert.deepStrictEqual([by5.status, by9.status], [202, 202], JSON.stringify([by5.body, by9.body]));
    const render5 = (await waitSound(by5.body.sound.id)).media_id;
    const render9 = (await waitSound(by9.body.sound.id, { user: 9 })).media_id;
    assert.ok(render5 && render9 && render5 !== render9, 'two people never share one output object');
    assert.deepStrictEqual((await db.all('SELECT derived_object_id FROM media_variants WHERE object_id = ? ORDER BY derived_object_id', [shared])).map((v) => v.derived_object_id),
        [render5, render9].sort(), 'the source names both renders: the second did not overwrite the first');
    const link5 = new URL((await call('GET', `/api/v2/live/sounds/${by5.body.sound.id}/download`, { user: 5 })).headers.get('location'));
    assert.strictEqual(await viaLink(link5), 200);
    await model.softDelete(await model.getObject(shared));
    assert.deepStrictEqual([(await model.getObject(render5)).lifecycle_status, (await model.getObject(render9)).lifecycle_status], ['deleted', 'deleted'],
        'deleting the source deletes both makers\' renders');
    assert.notStrictEqual(await viaLink(link5), 200, "and the first maker's unexpired link serves nothing");

    // ── A source re-cut (new bytes, another render key): the status read and a listener start its render, once ──
    resetLimits();
    const recutSrc = await mk('recut.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=360:duration=4', '-c:a', 'aac'], 'live', 'public', 5);
    const recutMade = await call('POST', '/api/v2/live/sounds', { key: 'recut-1', body: { visibility: 'public', title: 'Re <cut>', recipe: { v: 1, parts: [{ src: recutSrc, from_ms: 0, to_ms: 1000 }, { src: recutSrc, from_ms: 2000, to_ms: 3000, join: { gap_ms: 300 } }] } } });
    assert.strictEqual(recutMade.status, 202, JSON.stringify(recutMade.body));
    const recutId = recutMade.body.sound.id;
    const firstRender = (await waitSound(recutId)).media_id;
    assert.strictEqual((await anon(`/s/${recutId}/audio`)).status, 302);
    const pageRes = await fetch(`${api}/s/${recutId}`, { redirect: 'manual' });
    const pageHtml = await pageRes.text();
    assert.strictEqual(pageRes.status, 200, "the sound's url is its page");
    assert.ok(pageHtml.includes(`https://media.test/s/${recutId}/audio`) && pageHtml.includes('Re &lt;cut&gt;') && /a gap/.test(pageHtml), 'with its player, its title escaped and its cut');
    assert.strictEqual((await fetch(`${api}/s/${s1.id}`, { redirect: 'manual' })).status, 404, 'a private sound has no page for others');
    assert.strictEqual((await fetch(`${api}/s/snd_01JG0000000000000000000000`, { redirect: 'manual' })).status, 404);
    const recutJobs = async () => (await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render' AND params::jsonb ->> 'sound_id' = ?", [recutId])).length;
    assert.strictEqual(await recutJobs(), 1);
    await db.run("UPDATE media_objects SET content_hash = ? WHERE id = ?", ['c'.repeat(64), recutSrc]);
    const [heardA, heardB, statusNow] = await Promise.all([anon(`/s/${recutId}/audio`), anon(`/s/${recutId}/audio`), call('GET', `/api/v2/live/sounds/${recutId}`)]);
    assert.ok([heardA.status, heardB.status].every((c) => c === 503 || c === 302), JSON.stringify([heardA, heardB]));
    assert.ok(statusNow.body.sound.status !== 'rendering' || statusNow.body.sound.job_id, `"rendering" names its job: ${JSON.stringify(statusNow.body.sound)}`);
    assert.strictEqual(await recutJobs(), 2, 'one new render for the new key, started by whoever asked first, not one each');
    const reRendered = await waitSound(recutId);
    assert.ok(reRendered.status === 'ready' && reRendered.media_id !== firstRender, JSON.stringify(reRendered));
    const heardNow = await anon(`/s/${recutId}/audio`);
    assert.deepStrictEqual([heardNow.status, new RegExp(`/o/${reRendered.media_id}\\?`).test(heardNow.location)], [302, true], 'and listeners hear the new render');
    // A render that failed is not started again by listeners (each would spend the maker's day): they are told, once.
    const doomedRender = await call('POST', '/api/v2/live/sounds', { key: 'past-end', body: { visibility: 'public', recipe: { v: 1, parts: [{ src: recutSrc, from_ms: 0, to_ms: 9000 }] } } });
    assert.strictEqual(doomedRender.status, 202, JSON.stringify(doomedRender.body));
    const failedSound = await waitSound(doomedRender.body.sound.id);
    assert.strictEqual(failedSound.status, 'failed', JSON.stringify(failedSound));
    const failedJobs = async () => (await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render' AND params::jsonb ->> 'sound_id' = ?", [failedSound.id])).length;
    const deaf = await fetch(`${api}/s/${failedSound.id}/audio`, { redirect: 'manual' });
    assert.deepStrictEqual([deaf.status, deaf.headers.get('retry-after'), (await deaf.json()).code], [503, null, 'media.sound.failed']);
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${failedSound.id}`)).body.sound.status, 'failed');
    assert.strictEqual(await failedJobs(), 1, 'neither the listener nor the status read started it again');

    // ── A listener's saved link is checked as that listener: it stops once the maker makes their own source private ──
    resetLimits();
    const ownPub = await mk('ownpub.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=500:duration=4', '-c:a', 'aac'], 'live', 'public', 5);
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [SUBJECTS[5], ownPub]);
    const listened = await call('POST', '/api/v2/live/sounds', { key: 'listen-1', body: { visibility: 'public', recipe: { v: 1, parts: [{ src: ownPub, from_ms: 0, to_ms: 2000 }] } } });
    assert.strictEqual(listened.status, 202, JSON.stringify(listened.body));
    const listenedRender = (await waitSound(listened.body.sound.id)).media_id;
    const listenerLink = new URL((await anon(`/s/${listened.body.sound.id}/audio`)).location);
    const makerLink = new URL((await call('GET', `/api/v2/live/sounds/${listened.body.sound.id}/download`)).headers.get('location'));
    assert.deepStrictEqual([await viaLink(listenerLink), await viaLink(makerLink)], [200, 200], 'both links serve while the sound is public');
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [ownPub]);
    assert.strictEqual((await db.get('SELECT visibility FROM media_sounds WHERE id = ?', [listened.body.sound.id])).visibility, 'private');
    assert.strictEqual(await viaLink(listenerLink), 404, "a listener's saved link stops once the maker makes their own source private");
    assert.strictEqual(await viaLink(makerLink), 200, "the maker's own link still serves them");
    const signing = require('../server/objects/signing');
    const hearOf = (id, snd = listened.body.sound.id) => new URL(signing.signedHearUrl(id, snd).url);
    assert.strictEqual(await viaLink(hearOf(privateSrc)), 404, "a listener's signature opens a render and nothing else");

    // ── One render, two sounds: an edit saved privately, then published over the same public sources. The render cache
    // answers the second sound with the first one's render; a listener's link is bound to the sound they asked for ──
    resetLimits();
    const twinSrc = await mk('twin.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=610:duration=4', '-c:a', 'aac'], 'live', 'public', 5);
    const twinRecipe = { v: 1, parts: [{ src: twinSrc, from_ms: 0, to_ms: 2500 }] };
    const draft = await call('POST', '/api/v2/live/sounds', { key: 'twin-draft', body: { visibility: 'private', recipe: twinRecipe } });
    assert.strictEqual(draft.status, 202, JSON.stringify(draft.body));
    const twinRender = (await waitSound(draft.body.sound.id)).media_id;
    // An app acting for another person (X-OV-Subject, no user id) is not handed the private sound by its render's id:
    // the objects download asks who owns the sound, as the sounds download does.
    const asSubject = (subject) => ({ user: null, headers: { 'x-ov-subject': subject } });
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${draft.body.sound.id}/download`, asSubject(SUBJECTS[6]))).status, 404, "another person's private sound: missing");
    const foreignObjDl = await call('GET', `/api/v2/live/objects/${twinRender}/download`, asSubject(SUBJECTS[6]));
    assert.deepStrictEqual([foreignObjDl.status, foreignObjDl.body && foreignObjDl.body.url], [404, undefined], 'and its render is missing through the objects API too');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${twinRender}/download?redirect=1`, asSubject(SUBJECTS[6]))).status, 404, 'also as a redirect');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${twinRender}/download`, asSubject(SUBJECTS[5]))).status, 200, 'its maker downloads it');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${twinRender}/download`, { user: 5 })).status, 200, 'so does the app for its user');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${twinRender}/download`, { user: 6 })).status, 404, 'not for another user');
    // Nor is its metadata (the draft's sound id and its cuts: source ids and offsets) read through the generic objects
    // and jobs APIs: by id, in a list, or as the render job's params and result.
    const draftJob = (await waitSound(draft.body.sound.id)).job_id;
    const foreignRead = await call('GET', `/api/v2/live/objects/${twinRender}`, asSubject(SUBJECTS[6]));
    assert.deepStrictEqual([foreignRead.status, foreignRead.body && foreignRead.body.metadata], [404, undefined], "another person does not read the private draft's render");
    const foreignList = await call('GET', '/api/v2/live/objects?limit=200', asSubject(SUBJECTS[6]));
    assert.strictEqual(foreignList.status, 200);
    const renderIds = new Set((await db.all('SELECT id FROM media_objects WHERE render_of_sound IS NOT NULL')).map((r) => r.id));
    assert.ok(renderIds.has(twinRender) && foreignList.body.objects.length >= 1, 'the list answers (the lookalike upload above is an ordinary object)');
    assert.deepStrictEqual(foreignList.body.objects.filter((o) => renderIds.has(o.id)).map((o) => o.id), [], 'nor lists any render of another person');
    const foreignJob = await call('GET', `/api/v2/live/jobs/${draftJob}`, asSubject(SUBJECTS[6]));
    assert.deepStrictEqual([foreignJob.status, foreignJob.body && foreignJob.body.job], [404, undefined], 'nor reads its render job');
    const foreignJobs = await call('GET', '/api/v2/live/jobs?type=sound.render&limit=200', asSubject(SUBJECTS[6]));
    assert.deepStrictEqual([foreignJobs.status, foreignJobs.body.jobs.map((j) => j.id)], [200, []], 'nor lists the render jobs of another person');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${twinRender}`, { user: null, headers: { 'x-ov-subject': 'nobody' } })).status, 404, 'a malformed subject owns nothing');
    const makerRead = await call('GET', `/api/v2/live/objects/${twinRender}`, asSubject(SUBJECTS[5]));
    assert.deepStrictEqual([makerRead.status, makerRead.body.metadata.sound_id], [200, draft.body.sound.id], 'its maker reads it');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${twinRender}`, { user: 5 })).status, 200, 'so does the app for its user');
    assert.strictEqual((await call('GET', `/api/v2/live/objects/${twinRender}`, { user: null })).status, 200, 'and the app acting for nobody');
    assert.ok((await call('GET', '/api/v2/live/objects?limit=200', asSubject(SUBJECTS[5]))).body.objects.some((o) => o.id === twinRender), 'its maker lists it');
    assert.ok((await call('GET', '/api/v2/live/objects?limit=200', { user: null })).body.objects.some((o) => o.id === twinRender), 'so does the app');
    assert.strictEqual((await call('GET', `/api/v2/live/jobs/${draftJob}`, asSubject(SUBJECTS[5]))).status, 200, 'its maker reads the render job');
    assert.ok((await call('GET', '/api/v2/live/jobs?type=sound.render&limit=200', asSubject(SUBJECTS[5]))).body.jobs.some((j) => j.id === draftJob), 'and lists it');
    assert.ok((await call('GET', '/api/v2/live/jobs?type=sound.render&limit=200', { user: 5 })).body.jobs.some((j) => j.id === draftJob), 'so does the app for its user');
    assert.strictEqual((await call('GET', `/api/v2/live/jobs/${draftJob}`, { user: null })).status, 200, 'and the app acting for nobody');
    // Nor is the draft handed out as an upload's duplicate: an app acting for another person names the maker's user id in
    // the body and the render's file hash (the published twin's file), and gets a new upload, never the render.
    const twinHash = (await model.getObject(twinRender)).content_hash;
    assert.match(String(twinHash), /^[a-f0-9]{64}$/, 'the render has a file hash');
    const dupBody = { kind: 'file', size_bytes: 1000, mime_type: 'audio/mp4', content_hash: twinHash, user_id: 5 };
    for (const [who, as] of [['an app acting for another person', asSubject(SUBJECTS[6])], ['the app for its maker', { user: 5 }], ['the app acting for nobody', { user: null }]]) {
        const dup = await call('POST', '/api/v2/live/objects', { ...as, body: dupBody });
        assert.strictEqual(dup.status, 201, `${who}: ${JSON.stringify(dup.body)}`);
        assert.ok(dup.body.duplicate !== true && dup.body.id !== twinRender, `${who}: a render is no upload's duplicate`);
        assert.ok(!JSON.stringify(dup.body).includes(draft.body.sound.id), `${who}: nothing of the draft is in the answer`);
        await require('../server/objects/namespaces').settle(dup.body.id);   // as the init undoes an upload it stored nothing for
        await db.run('DELETE FROM media_objects WHERE id = ?', [dup.body.id]);
    }
    // A restore drill (MEDIA_DRILL) opens its copy without migrations. Over one from before sounds (no media_sounds table,
    // no render_of_sound column; sounds/schema.js), and over one from between 0055 and 0058 (the table, no column), the
    // object and job lists of a person still answer, and still hide another person's renders (known there by the marks
    // the render job left, as migration 0058 reads them) and every render job. An ordinary asset whose metadata names a
    // render_key is no render there either: it is listed and read as ever.
    const drillMod = require('../server/drill');
    const soundSchema = require('../server/sounds/schema');
    // DDL as the schema's owner (test/helpers/pg-preload.mjs): under test:pg the test's own role may not alter a table.
    const asOwner = globalThis.__ovMediaTestDbAsOwner;
    const plainTwin = await model.createObject({ app_id: 'live', owner_user_id: 5, lifecycle_status: 'ready', kind: 'asset', visibility: 'public',
        mime_type: 'audio/mp4', size_bytes: 10, metadata: { sound_id: draft.body.sound.id, render_key: 'e'.repeat(64), notes: { render_key: 'mine' } } });
    for (const copy of ['from before sounds', 'from between 0055 and 0058']) {
        await asOwner('ALTER TABLE media_objects RENAME COLUMN render_of_sound TO render_of_sound_later');
        if (copy === 'from before sounds') await asOwner('ALTER TABLE media_sounds RENAME TO media_sounds_later');
        drillMod.enabled = true;
        soundSchema.forget();
        try {
            await soundSchema.schema();   // as server/index.js asks before a drill serves
            const drillObjects = await call('GET', '/api/v2/live/objects?limit=200', asSubject(SUBJECTS[6]));
            assert.strictEqual(drillObjects.status, 200, `a person's object list in a drill ${copy}: ${JSON.stringify(drillObjects.body)}`);
            assert.ok(drillObjects.body.objects.length >= 1, `${copy}: it lists the ordinary objects`);
            assert.deepStrictEqual(drillObjects.body.objects.filter((o) => renderIds.has(o.id)).map((o) => o.id), [], `${copy}: and no render of another person`);
            assert.ok(drillObjects.body.objects.some((o) => o.id === plainTwin), `${copy}: another person's ordinary asset naming a render_key is listed`);
            assert.strictEqual((await call('GET', `/api/v2/live/objects/${plainTwin}`, asSubject(SUBJECTS[6]))).status, 200, `${copy}: and read`);
            assert.strictEqual((await call('GET', `/api/v2/live/objects/${twinRender}`, asSubject(SUBJECTS[6]))).status, 404, `${copy}: a render of another person is not`);
            assert.strictEqual((await call('GET', '/api/v2/live/objects?limit=200', { user: 5 })).status, 200, `${copy}: an app's user's list too`);
            const drillJobs = await call('GET', '/api/v2/live/jobs?limit=200', asSubject(SUBJECTS[6]));
            assert.strictEqual(drillJobs.status, 200, `a person's job list in a drill ${copy}: ${JSON.stringify(drillJobs.body)}`);
            assert.deepStrictEqual(drillJobs.body.jobs.filter((j) => j.type === 'sound.render'), [], `${copy}: with no render job of another person`);
            assert.strictEqual((await call('GET', '/api/v2/live/jobs?limit=200', { user: 5 })).status, 200, `${copy}: an app's user's job list too`);
            if (copy === 'from before sounds') assert.strictEqual((await call('GET', `/api/v2/live/jobs/${draftJob}`, asSubject(SUBJECTS[5]))).status, 404, 'a render job is read by no person there');
        } finally {
            if (copy === 'from before sounds') await asOwner('ALTER TABLE media_sounds_later RENAME TO media_sounds');
            await asOwner('ALTER TABLE media_objects RENAME COLUMN render_of_sound_later TO render_of_sound');
            drillMod.enabled = false;
            soundSchema.forget();
        }
    }
    const published = await call('POST', '/api/v2/live/sounds', { key: 'twin-public', body: { visibility: 'public', title: 'Published', recipe: twinRecipe } });
    assert.deepStrictEqual([published.status, published.body.deduped, published.body.sound.media_id, published.body.sound.visibility], [202, true, twinRender, 'public'],
        'the published sound is answered by the draft\'s render');
    assert.strictEqual((await fetch(`${api}/s/${published.body.sound.id}`, { redirect: 'manual' })).status, 200, 'its page opens');
    const playerAt = await anon(`/s/${published.body.sound.id}/audio`);
    assert.strictEqual(playerAt.status, 302);
    const playerLink = new URL(playerAt.location);
    assert.strictEqual(playerLink.searchParams.get('snd'), published.body.sound.id, 'the link names the sound it was handed out for');
    assert.strictEqual(await viaLink(playerLink), 200, 'and its player plays: the link is checked against the published sound, not the private draft');
    // The listener's answer names the published sound, never the private draft (its id and version were the filename).
    const played = await fetch(`${api}${playerLink.pathname}${playerLink.search}`, { method: 'HEAD', redirect: 'manual' });
    const disposition = String(played.headers.get('content-disposition'));
    assert.strictEqual(played.status, 200);
    assert.ok(!disposition.includes(draft.body.sound.id), `the draft's id is not in the listener's answer: ${disposition}`);
    assert.ok(disposition.includes(`${published.body.sound.id}.m4a`), `the file is named for the sound they hear: ${disposition}`);
    for (const [h, v] of played.headers) assert.ok(!String(v).includes(draft.body.sound.id), `nor in ${h}`);
    const makerPlayed = await fetch(`${api}/o/${twinRender}?${new URLSearchParams(new URL(signing.signedDownloadUrl(twinRender).url).search)}`, { method: 'HEAD', redirect: 'manual' });
    assert.ok(String(makerPlayed.headers.get('content-disposition')).includes(`${draft.body.sound.id}-v1.m4a`), "the maker's own link keeps the render's name");
    assert.strictEqual((await anon(`/s/${draft.body.sound.id}/audio`)).status, 404, 'the private draft is still heard by nobody else');
    const retargeted = new URL(playerLink);
    retargeted.searchParams.set('snd', draft.body.sound.id);
    assert.strictEqual(await viaLink(retargeted), 404, 'a link moved to another sound does not verify');
    assert.strictEqual(await viaLink(hearOf(twinRender, quoted.body.sound.id)), 404, "a listener's link of another public edit does not open this render");
    const unbound = new URL(playerLink);
    unbound.searchParams.delete('snd');
    assert.strictEqual(await viaLink(unbound), 404, 'nor one that names no sound');
    await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [twinSrc]);
    assert.strictEqual(await viaLink(playerLink), 404, 'the published sound made private through its source: its saved link stops');
    await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [twinSrc]);

    // ── A render's copy on B2/R2 is passed on by Media, never handed out as a presigned URL that outlives a quarantine ──
    const remoteFile = await fileOf(listenedRender);
    const remote = { hits: 0 };
    const remoteServer = http.createServer((req, res) => {
        remote.hits++;
        const bytes = fs.readFileSync(remoteFile);
        const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
        if (!m) { res.writeHead(200, { 'content-length': bytes.length }); return res.end(bytes); }
        const end = m[2] ? Math.min(Number(m[2]), bytes.length - 1) : bytes.length - 1;
        res.writeHead(206, { 'content-length': end - Number(m[1]) + 1, 'content-range': `bytes ${m[1]}-${end}/${bytes.length}` });
        res.end(bytes.subarray(Number(m[1]), end + 1));
    });
    await new Promise((r) => remoteServer.listen(0, '127.0.0.1', r));
    const remoteUrl = `http://127.0.0.1:${remoteServer.address().port}/b2/${listenedRender}?X-Amz-Signature=x`;
    const placement = require('../server/placement/router');
    const storage = require('../server/vod/vod-storage');
    const [realRoute, realPresign] = [placement.route, storage.presignGet];
    placement.route = async () => ({ provider: 'b2', url: remoteUrl, candidates: [{ provider: 'b2', key: `live/${listenedRender}` }] });
    storage.presignGet = async () => remoteUrl;
    let viaRemote, rangeRemote, quarantinedRemote;
    try {
        viaRemote = await fetch(`${api}${makerLink.pathname}${makerLink.search}`, { redirect: 'manual' });
        rangeRemote = await fetch(`${api}${makerLink.pathname}${makerLink.search}`, { redirect: 'manual', headers: { range: 'bytes=0-99' } });
        await db.run("UPDATE media_objects SET review_status = 'quarantined' WHERE id = ?", [ownPub]);
        remote.hits = 0;
        quarantinedRemote = await fetch(`${api}${makerLink.pathname}${makerLink.search}`, { redirect: 'manual' });
    } finally { placement.route = realRoute; storage.presignGet = realPresign; remoteServer.close(); }
    assert.deepStrictEqual([viaRemote.status, viaRemote.headers.get('location')], [200, null], 'a remote copy is read by Media, not redirected to');
    assert.ok(Buffer.from(await viaRemote.arrayBuffer()).equals(fs.readFileSync(remoteFile)), 'its bytes are passed on whole');
    assert.deepStrictEqual([rangeRemote.status, (await rangeRemote.arrayBuffer()).byteLength], [206, 100], 'a range is passed on');
    assert.deepStrictEqual([quarantinedRemote.status, remote.hits], [404, 0], 'once the source is quarantined the next read gets nothing, and B2 is not asked');

    // ── A status read after a quarantined source is re-cut starts no render (it would spend the maker's day on audio
    // nobody may hear), and a render queued before the quarantine makes no audio of it ──
    const listenedJobs = async () => (await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render' AND params::jsonb ->> 'sound_id' = ?", [listened.body.sound.id])).length;
    const jobsQuarantined = await listenedJobs();
    await db.run("UPDATE media_objects SET content_hash = ? WHERE id = ?", ['d'.repeat(64), ownPub]);
    const quarantinedStatus = (await call('GET', `/api/v2/live/sounds/${listened.body.sound.id}`)).body.sound;
    assert.deepStrictEqual([quarantinedStatus.status, quarantinedStatus.error_code], ['failed', 'media.object.not_found'], JSON.stringify(quarantinedStatus));
    const quarantinedReplay = await call('POST', '/api/v2/live/sounds', { key: 'listen-1', body: { visibility: 'public', recipe: { v: 1, parts: [{ src: ownPub, from_ms: 0, to_ms: 2000 }] } } });
    assert.deepStrictEqual([quarantinedReplay.status, quarantinedReplay.body.code], [404, 'media.object.not_found'], 'a replay quotes its sources again first');
    assert.strictEqual(await listenedJobs(), jobsQuarantined, 'neither the status read nor a replay started a render of the quarantined source');
    await assert.rejects(require('../server/jobs/sound-render').spec.run({ id: 'mjob_01JG0000000000000000000000', app_id: 'live',
        params: { sound_id: listened.body.sound.id, version: 1, format: 'm4a', render_key: 'e'.repeat(64) } }, { signal: new AbortController().signal, checkpoint: null }),
    (e) => e.code === 'sound.source_unavailable' && e.permanent === true, 'a queued render of a since-quarantined source fails for good, before ffmpeg');
    await db.run('UPDATE media_objects SET review_status = NULL WHERE id = ?', [ownPub]);

    // ── Upgrading a database that ran 0055 alone: a render whose variant a second maker's identical edit overwrote (the
    // old variant name was the key's) is still marked, given its variant back, and deleted with a source already deleted ──
    const oldRender = listenedRender;
    await db.run('UPDATE media_objects SET render_of_sound = NULL WHERE id = ?', [oldRender]);
    await db.run('DELETE FROM media_variants WHERE derived_object_id = ?', [oldRender]);
    await db.run('UPDATE media_sound_renders SET object_id = NULL WHERE object_id = ?', [oldRender]);
    await model.softDelete(await model.getObject(ownPub));
    assert.strictEqual((await model.getObject(oldRender)).lifecycle_status, 'ready', 'with no variant, the source delete left the old render');
    // And one the release before left as it is now: a render under a hold whose sound the source's owner then took back
    // (withdrawal removes its variant and keeps the held render), and whose source was deleted after. The upgrade must not
    // delete it (0001's hold guard raises, and Media would not boot) nor give it its variant back (a held render tied to
    // its source again would stop that source's delete once it is restored).
    resetLimits();
    const heldSrc = await mk('heldsrc.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=600:duration=3', '-c:a', 'aac'], 'live', 'public', 6);
    const heldSnd = await call('POST', '/api/v2/live/sounds', { user: 9, key: 'held-1', body: { visibility: 'public', recipe: { v: 1, parts: [{ src: heldSrc, from_ms: 0, to_ms: 2000 }] } } });
    assert.strictEqual(heldSnd.status, 202, JSON.stringify(heldSnd.body));
    const heldRender = (await waitSound(heldSnd.body.sound.id, { user: 9 })).media_id;
    const renderHold = await model.placeHold({ object_id: heldRender, kind: 'moderation', reason: 'report under review' });
    const takenBack = await call('POST', `/api/v2/live/sounds/${heldSnd.body.sound.id}/withdraw`, { user: 6, body: { reason: 'other' } });
    assert.deepStrictEqual([takenBack.status, takenBack.body.sound && takenBack.body.sound.status], [200, 'withdrawn'], JSON.stringify(takenBack.body));
    const heldVariants = async () => (await db.all('SELECT object_id FROM media_variants WHERE derived_object_id = ?', [heldRender])).length;
    assert.deepStrictEqual([(await model.getObject(heldRender)).lifecycle_status, await heldVariants()], ['ready', 0], 'withdrawal keeps the held render, without its variant');
    await model.softDelete(await model.getObject(heldSrc));
    await db.run('UPDATE media_objects SET render_of_sound = NULL WHERE id = ?', [heldRender]);
    // And a render not held itself whose MP4 (its remux variant, GET …/download?format=mp4) is: a second maker's identical
    // edit had taken its variant, so its source's delete left it ready. The upgrade gives the variant back, but deleting
    // the render would delete the held MP4 with it (0013) and raise in the hold guard: it stays, with its MP4.
    const mp4Src = await mk('mp4src.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=700:duration=3', '-c:a', 'aac'], 'live', 'public', 6);
    const mp4Snd = await call('POST', '/api/v2/live/sounds', { user: 9, key: 'held-mp4-1', body: { visibility: 'public', recipe: { v: 1, parts: [{ src: mp4Src, from_ms: 0, to_ms: 2000 }] } } });
    assert.strictEqual(mp4Snd.status, 202, JSON.stringify(mp4Snd.body));
    const mp4Render = (await waitSound(mp4Snd.body.sound.id, { user: 9 })).media_id;
    const mp4Of = async (render) => {
        const r = await model.getObject(render);
        const id = await model.createObject({ app_id: 'live', owner_subject: r.owner_subject, owner_user_id: r.owner_user_id, lifecycle_status: 'ready',
            kind: 'file', visibility: 'private', mime_type: 'video/mp4', size_bytes: 10, metadata: { derived_from: render } });
        await model.setVariant(render, 'remux', id, 'object.remux');
        await model.setRelationship(id, 'derived_from', render, { job_id: null, method: 'remux' });   // as adopt() writes it (jobs/derive.js)
        return id;
    };
    const heldMp4 = await mp4Of(mp4Render);
    const mp4Hold = await model.placeHold({ object_id: heldMp4, kind: 'moderation', reason: 'report under review' });
    await db.run("DELETE FROM media_variants WHERE derived_object_id = ? AND variant_name LIKE 'snd-%'", [mp4Render]);
    await db.run('UPDATE media_objects SET render_of_sound = NULL WHERE id = ?', [mp4Render]);
    await model.softDelete(await model.getObject(mp4Src));
    assert.deepStrictEqual([(await model.getObject(mp4Render)).lifecycle_status, (await model.getObject(heldMp4)).lifecycle_status], ['ready', 'ready'],
        'with no variant, the source delete left the render and its held MP4');
    const markSql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0058_sound_render_mark.sql'), 'utf8')
        .split('\n').filter((l) => !l.startsWith('--')).join('\n').split(/;\s*(?:\n|$)/).map((q) => q.trim()).filter(Boolean);
    assert.ok(markSql.length === 4 && /^ALTER TABLE media_objects ADD COLUMN IF NOT EXISTS render_of_sound\b/.test(markSql[0]), 'the column, then the three backfills');
    // ADD COLUMN IF NOT EXISTS is a no-op here (the column is there, only its value was cleared). Only on PGlite: under
    // test:pg the test runs as the service role, and PostgreSQL checks table ownership before IF NOT EXISTS (the migration
    // runner applies migrations as the owner). The backfills are data changes the service role may make, so they run on both.
    for (const q of markSql) if (!q.startsWith('ALTER TABLE') || process.env.MEDIA_TEST_STORE !== 'pg') await db.getDb().query(q);
    const upgraded = await model.getObject(oldRender);
    assert.deepStrictEqual([upgraded.render_of_sound, upgraded.lifecycle_status], [listened.body.sound.id, 'deleted'], 'marked by its links, and deleted with its source');
    assert.deepStrictEqual((await db.all('SELECT object_id, variant_name FROM media_variants WHERE derived_object_id = ?', [oldRender])).map((v) => [v.object_id, v.variant_name]),
        [[ownPub, `snd-${oldRender}-m4a`]], 'its variant is back, named by the render');
    assert.notStrictEqual(await viaLink(makerLink), 200, 'and its signed link serves nothing');
    const lookalikeAfter = await model.getObject(lookalike);
    assert.strictEqual(lookalikeAfter.render_of_sound, null, 'an ordinary upload with sound metadata is still no render');
    const heldAfter = await model.getObject(heldRender);
    assert.deepStrictEqual([heldAfter.render_of_sound, heldAfter.lifecycle_status], [heldSnd.body.sound.id, 'ready'], 'the held render is marked and kept: the upgrade went through');
    assert.strictEqual(await heldVariants(), 0, 'its sound was taken back: its variant is not given back');
    await model.restore(await model.getObject(heldSrc));
    await model.softDelete(await model.getObject(heldSrc));
    assert.deepStrictEqual([(await model.getObject(heldSrc)).lifecycle_status, (await model.getObject(heldRender)).lifecycle_status,
        (await db.get('SELECT status FROM media_sounds WHERE id = ?', [heldSnd.body.sound.id])).status], ['deleted', 'ready', 'withdrawn'],
    'the restored source is deleted again by its owner, the held render stays, and the sound stays taken back');
    await model.releaseHold(renderHold.id);
    const mp4After = await model.getObject(mp4Render);
    assert.deepStrictEqual([mp4After.render_of_sound, mp4After.lifecycle_status, (await model.getObject(heldMp4)).lifecycle_status],
        [mp4Snd.body.sound.id, 'ready', 'ready'], 'the render of a held MP4 is marked and kept, and so is the MP4: the upgrade went through');
    await model.releaseHold(mp4Hold.id);
    await model.softDelete(await model.getObject(mp4Render));
    // The same at run time: taking back (or deleting) a sound whose render's MP4 is held answers, drops the variants and
    // keeps the render with its MP4, as it keeps a held render. It raised in the hold guard and rolled the withdrawal back.
    resetLimits();
    const liveSrc = await mk('mp4live.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=800:duration=3', '-c:a', 'aac'], 'live', 'public', 6);
    const twoHeld = [];
    for (const [key, take] of [['held-mp4-2', 'withdraw'], ['held-mp4-3', 'delete']]) {
        const snd = await call('POST', '/api/v2/live/sounds', { user: 9, key, body: { visibility: 'public', title: key, recipe: { v: 1, parts: [{ src: liveSrc, from_ms: 0, to_ms: key === 'held-mp4-2' ? 2000 : 2500 }] } } });
        assert.strictEqual(snd.status, 202, JSON.stringify(snd.body));
        const render = (await waitSound(snd.body.sound.id, { user: 9 })).media_id;
        const mp4 = await mp4Of(render);
        const hold = await model.placeHold({ object_id: mp4, kind: 'moderation', reason: 'report under review' });
        const done = take === 'withdraw'
            ? await call('POST', `/api/v2/live/sounds/${snd.body.sound.id}/withdraw`, { user: 6, body: { reason: 'not_consented' } })
            : await call('DELETE', `/api/v2/live/sounds/${snd.body.sound.id}`, { user: 9 });
        assert.strictEqual(done.status, take === 'withdraw' ? 200 : 204, `${take} with a held MP4 of its render: ${JSON.stringify(done.body)}`);
        assert.deepStrictEqual([(await db.get('SELECT status FROM media_sounds WHERE id = ?', [snd.body.sound.id])).status, (await model.getObject(render)).lifecycle_status,
            (await model.getObject(mp4)).lifecycle_status, (await db.all("SELECT 1 FROM media_variants WHERE derived_object_id = ? AND variant_name LIKE 'snd-%'", [render])).length],
        [take === 'withdraw' ? 'withdrawn' : 'deleted', 'ready', 'ready', 0], `${take}: the sound goes, the render loses its variant and stays with its held MP4`);
        // The held MP4 is the taken-back audio: listed to nobody but its maker, as its render is not (sounds/schema.js
        // notRenderSql, also for S3: test/s3-zones.test.js). Above all not to the source's owner who took it back.
        const listedTo6 = (await call('GET', '/api/v2/live/objects?limit=200', asSubject(SUBJECTS[6]))).body.objects.map((o) => o.id);
        assert.deepStrictEqual([listedTo6.includes(render), listedTo6.includes(mp4)], [false, false], `${take}: another person lists neither the render nor its held MP4`);
        assert.ok((await call('GET', '/api/v2/live/objects?limit=200', asSubject(SUBJECTS[9]))).body.objects.some((o) => o.id === mp4), `${take}: its maker still lists it`);
        const again = take === 'withdraw'
            ? await call('POST', `/api/v2/live/sounds/${snd.body.sound.id}/withdraw`, { user: 6, body: { reason: 'not_consented' } })
            : await call('DELETE', `/api/v2/live/sounds/${snd.body.sound.id}`, { user: 9 });
        assert.deepStrictEqual([again.status, (await model.getObject(mp4)).lifecycle_status], [done.status, 'ready'], `${take} sent again answers the same`);
        twoHeld.push({ render, hold });
    }
    for (const { render, hold } of twoHeld) {
        await model.releaseHold(hold.id);
        await model.softDelete(await model.getObject(render));
    }
    // Two sounds of one maker with the same edit share one render (the cache), whose own sound is the first. Deleting the
    // first while the render's MP4 is held keeps the render ready, but /o/:id refuses it now (its sound is gone): the
    // second sound renders its own instead of being sent there. dropRenders evicts the cache row; a row the previous
    // release left naming such a render (it did not evict) is no cache hit either (jobs/sound-render.js cachedObject).
    resetLimits();
    const heldTwinSrc = await mk('twinheld.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=900:duration=3', '-c:a', 'aac'], 'live', 'public', 6);
    const heldTwinRecipe = { v: 1, parts: [{ src: heldTwinSrc, from_ms: 0, to_ms: 2000 }] };
    const playable = async (sndId) => {
        const heard = await anon(`/s/${sndId}/audio`);
        if (heard.status !== 302) return heard.status;
        const u = new URL(heard.location);
        return (await fetch(`${api}${u.pathname}${u.search}`, { redirect: 'manual' })).status;
    };
    for (const [n, left] of [[1, 'evicted'], [2, 'left by the previous release']]) {
        const first = await call('POST', '/api/v2/live/sounds', { user: 9, key: `twin-held-${n}a`, body: { visibility: 'public', title: `first ${n}`, recipe: heldTwinRecipe } });
        assert.strictEqual(first.status, 202, JSON.stringify(first.body));
        const shared = (await waitSound(first.body.sound.id, { user: 9 })).media_id;
        const second = await call('POST', '/api/v2/live/sounds', { user: 9, key: `twin-held-${n}b`, body: { visibility: 'public', title: `second ${n}`, recipe: heldTwinRecipe } });
        assert.deepStrictEqual([second.status, second.body.sound.media_id], [202, shared], 'the same edit is answered by the same render');
        assert.strictEqual(await playable(second.body.sound.id), 200, 'the second sound plays the shared render');
        const mp4 = await mp4Of(shared);
        const hold = await model.placeHold({ object_id: mp4, kind: 'moderation', reason: 'report under review' });
        const cacheRow = await db.get('SELECT * FROM media_sound_renders WHERE object_id = ?', [shared]);
        assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${first.body.sound.id}`, { user: 9 })).status, 204);
        assert.deepStrictEqual([(await model.getObject(shared)).lifecycle_status, (await model.getObject(mp4)).lifecycle_status], ['ready', 'ready'], 'the held MP4 keeps the render');
        assert.deepStrictEqual(await db.all('SELECT render_key FROM media_sound_renders WHERE object_id = ?', [shared]), [], 'and the cache no longer names it');
        if (n === 2) {
            await db.run(`INSERT INTO media_sound_renders (app_id, owner_subject, render_key, format, object_id, job_id, duration_ms, cuts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [cacheRow.app_id, cacheRow.owner_subject, cacheRow.render_key, cacheRow.format, cacheRow.object_id, cacheRow.job_id, cacheRow.duration_ms, cacheRow.cuts]);
        }
        const survivor = await waitSound(second.body.sound.id, { user: 9 });
        assert.deepStrictEqual([survivor.status, survivor.media_id !== shared], ['ready', true], `${left}: the second sound has a render of its own: ${JSON.stringify(survivor)}`);
        assert.strictEqual((await model.getObject(survivor.media_id)).render_of_sound, second.body.sound.id);
        assert.strictEqual(await playable(second.body.sound.id), 200, `${left}: and it plays`);
        resetLimits();
        const survivorDl = await call('GET', `/api/v2/live/sounds/${second.body.sound.id}/download`, { user: 9 });
        assert.strictEqual(survivorDl.status, 302, JSON.stringify(survivorDl.body));
        const dlUrl = new URL(survivorDl.headers.get('location'));
        assert.deepStrictEqual([dlUrl.pathname, (await fetch(`${api}${dlUrl.pathname}${dlUrl.search}`, { redirect: 'manual' })).status], [`/o/${survivor.media_id}`, 200], `${left}: and downloads`);
        assert.strictEqual(await playable(first.body.sound.id), 404, 'the deleted sound plays nothing');
        // The first delete sent again: the survivor's own render and its cache row stay.
        assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${first.body.sound.id}`, { user: 9 })).status, 204);
        assert.deepStrictEqual([(await model.getObject(survivor.media_id)).lifecycle_status, (await db.all('SELECT 1 FROM media_sound_renders WHERE object_id = ?', [survivor.media_id])).length,
            await playable(second.body.sound.id)], ['ready', 1, 200], `${left}: a replayed delete of the first leaves the second's render`);
        // The hold released, deleting the second (the last of the two) takes the first one's render too, which nothing
        // names any more but its render key, as well as its own: deleting both sounds leaves none of their audio.
        await model.releaseHold(hold.id);
        assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${second.body.sound.id}`, { user: 9 })).status, 204);
        assert.deepStrictEqual([await model.getObject(shared), await model.getObject(mp4), await model.getObject(survivor.media_id)].map((o) => o.lifecycle_status),
            ['deleted', 'deleted', 'deleted'], `${left}: both sounds deleted, the first held, leave no render ready`);
    }
    // The other order: the second sound (the one the shared render was not made for) is deleted while the render's MP4 is
    // held. That delete takes the render's variants and cache rows, the two ways the first one's delete found it; the
    // first one's delete, after the hold is released, still finds it by its mark (render_of_sound). Also when the first
    // is taken back rather than deleted (withdraw, as its source's owner).
    for (const end of ['delete', 'withdraw']) {
        resetLimits();
        const first = await call('POST', '/api/v2/live/sounds', { user: 9, key: `twin-order-${end}-a`, body: { visibility: 'public', title: `first ${end}`, recipe: heldTwinRecipe } });
        assert.strictEqual(first.status, 202, JSON.stringify(first.body));
        const shared = (await waitSound(first.body.sound.id, { user: 9 })).media_id;
        const second = await call('POST', '/api/v2/live/sounds', { user: 9, key: `twin-order-${end}-b`, body: { visibility: 'public', title: `second ${end}`, recipe: heldTwinRecipe } });
        assert.deepStrictEqual([second.status, second.body.sound.media_id], [202, shared], 'the same edit is answered by the same render');
        assert.strictEqual((await model.getObject(shared)).render_of_sound, first.body.sound.id, 'the shared render is the first sound\'s');
        const mp4 = await mp4Of(shared);
        const hold = await model.placeHold({ object_id: mp4, kind: 'moderation', reason: 'report under review' });
        assert.strictEqual((await call('DELETE', `/api/v2/live/sounds/${second.body.sound.id}`, { user: 9 })).status, 204);
        assert.deepStrictEqual([(await model.getObject(shared)).lifecycle_status, await db.all('SELECT 1 FROM media_sound_renders WHERE object_id = ?', [shared]),
            await db.all("SELECT 1 FROM media_variants WHERE derived_object_id = ? AND variant_name LIKE 'snd-%'", [shared])], ['ready', [], []],
        'the held MP4 keeps the render, with no cache row or variant naming it');
        await model.releaseHold(hold.id);
        const gone = end === 'withdraw'
            ? await call('POST', `/api/v2/live/sounds/${first.body.sound.id}/withdraw`, { user: 6, body: { reason: 'not_consented' } })
            : await call('DELETE', `/api/v2/live/sounds/${first.body.sound.id}`, { user: 9 });
        assert.strictEqual(gone.status, end === 'withdraw' ? 200 : 204, JSON.stringify(gone.body));
        assert.deepStrictEqual([(await model.getObject(shared)).lifecycle_status, (await model.getObject(mp4)).lifecycle_status], ['deleted', 'deleted'],
            `${end}: the second sound gone first, the first one's ${end} after the hold still takes its render and MP4`);
    }

    // ── Deleting any source deletes the renders and the sounds; restoring brings them back once every source is ready ──
    const st = async (id) => (await model.getObject(id)).lifecycle_status;
    const soundStatus = async (id) => (await db.get('SELECT status FROM media_sounds WHERE id = ?', [id])).status;
    await model.softDelete(await model.getObject(tone));
    assert.deepStrictEqual([await st(ready.media_id), await st(wavId)], ['deleted', 'deleted'], 'the renders follow the source (0013)');
    assert.deepStrictEqual([await soundStatus(s1.id), await soundStatus(again.body.sound.id)], ['deleted', 'deleted'], 'the sounds follow it (0055)');
    assert.strictEqual((await anon(`/s/${s1.id}/audio`)).status, 404);
    await sleep(1100);   // the second delete is a later second than the first
    await model.softDelete(await model.getObject(noise));
    await model.restore(await model.getObject(tone));
    assert.deepStrictEqual([await st(ready.media_id), await soundStatus(s1.id)], ['deleted', 'deleted'], 'one of two sources back: still deleted');
    await model.restore(await model.getObject(noise));
    assert.deepStrictEqual([await st(ready.media_id), await st(wavId), await soundStatus(s1.id)], ['ready', 'ready', 'active'], 'both back: the render and the sound return');
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${s1.id}`)).body.sound.status, 'ready');
    assert.deepStrictEqual([await soundStatus(again.body.sound.id), (await anon(`/s/${again.body.sound.id}/audio`)).status], ['active', 404],
        'the second sound is back, and stays private: the source was private for a while');

    // ── A project sandbox: no public URL, and /s/ answers 404 ──
    const sbxSrc = await mk('sbx.m4a', ['-f', 'lavfi', '-i', 'sine=duration=3', '-c:a', 'aac'], 'sbx', 'unlisted');
    const sbxBody = { visibility: 'public', recipe: { v: 1, parts: [{ src: sbxSrc, from_ms: 0, to_ms: 2000 }] } };
    const sbxUser = await call('POST', '/api/v2/sbx/sounds', { appKey: 'sbx-key', key: 'sbx-1', body: sbxBody });
    assert.deepStrictEqual([sbxUser.status, sbxUser.body.code], [400, 'media.sound.subject_required'],
        "an app whose user ids Network cannot map must name the maker's subject: else the sound outlives the account");
    const sbx = await call('POST', '/api/v2/sbx/sounds', { appKey: 'sbx-key', key: 'sbx-1', body: sbxBody, headers: { 'x-ov-subject': SUBJECTS[5] } });
    assert.strictEqual(sbx.status, 202, JSON.stringify(sbx.body));
    assert.deepStrictEqual([sbx.body.sound.url, sbx.body.sound.audio_url, sbx.body.sound.visibility], [null, null, 'unlisted']);
    assert.strictEqual((await waitSound(sbx.body.sound.id, { appId: 'sbx', appKey: 'sbx-key' })).status, 'ready');
    assert.strictEqual((await anon(`/s/${sbx.body.sound.id}/audio`)).status, 404, 'sandbox sounds are never public');
    // The jobs API cannot start a render on its own.
    assert.ok(queue.typeSpec('sound.render').lane === 'sound');

    // ── The daily allowance counts every render started, also one asked for again after its job failed ──
    // User 7 asks for 4 hours of their own 20 s recording (12 hours a day when every source is your own): each job fails
    // at once (the parts run past the source's end), and asking again over the failed render row starts a new job.
    const seven = await mk('seven.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=550:duration=20', '-c:a', 'aac'], 'live', 'private', 7);
    const long = { v: 1, parts: Array.from({ length: 8 }, () => ({ src: seven, from_ms: 0, to_ms: 30 * 60 * 1000 })) };
    let lastSound = null;
    for (const n of [1, 2, 3]) {
        const r = await call('POST', '/api/v2/live/sounds', { user: 7, key: `long-${n}`, body: { recipe: long } });
        assert.strictEqual(r.status, 202, `render ${n} of 4 hours is within the 12: ${JSON.stringify(r.body)}`);
        assert.strictEqual(r.body.deduped, false, `render ${n} is a new job`);
        lastSound = r.body.sound;
        assert.ok(await waitFor(async () => (await queue.get(lastSound.job_id)).status === 'failed'), 'the render fails');
    }
    const over = await call('POST', '/api/v2/live/sounds', { user: 7, key: 'long-4', body: { recipe: long } });
    assert.deepStrictEqual([over.status, over.body.code], [429, 'media.sound.daily_limit'], `a fourth try is past the day's 12 hours: ${JSON.stringify(over.body)}`);
    assert.ok(Number(over.headers.get('retry-after')) > 0);
    const overDl = await call('GET', `/api/v2/live/sounds/${lastSound.id}/download?format=m4a`, { user: 7 });
    assert.deepStrictEqual([overDl.status, overDl.body.code], [429, 'media.sound.daily_limit'], 'so is a download that would render the failed one again');
    assert.strictEqual((await db.all("SELECT id FROM media_jobs WHERE job_type = 'sound.render' AND owner_user_id = 7")).length, 3, 'three jobs, no fourth');

    worker.stop();
    // ── A source changed between the check and the write is read again under a lock before the sound is stored ──
    const soundsJobs = require('../server/jobs/sound-render');
    const realLoad = soundsJobs.loadSources;
    const racing = async (change, key, recipeOf) => {
        let first = true;
        soundsJobs.loadSources = async (...a) => { const r = await realLoad(...a); if (first) { first = false; await change(); } return r; };
        try { return await call('POST', '/api/v2/live/sounds', { user: 9, key, body: { visibility: 'public', recipe: recipeOf } }); } finally { soundsJobs.loadSources = realLoad; }
    };
    const countSounds = async () => (await db.all('SELECT id FROM media_sounds')).length;
    let before = await countSounds();
    const madePrivate = await racing(() => db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [bobs]), 'race-private', { v: 1, parts: [{ src: bobs, from_ms: 0, to_ms: 2000 }] });
    assert.deepStrictEqual([madePrivate.status, madePrivate.body.code, await countSounds()], [404, 'media.object.not_found', before],
        "a source its owner made private while the request was checked is not quoted: else the sound stays public once it is raised again");
    await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [bobs]);
    const doomed = await mk('doomed.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=220:duration=3', '-c:a', 'aac'], 'live', 'unlisted', 9);
    before = await countSounds();
    const madeGone = await racing(async () => model.softDelete(await model.getObject(doomed)), 'race-deleted', { v: 1, parts: [{ src: doomed, from_ms: 0, to_ms: 2000 }] });
    assert.deepStrictEqual([madeGone.status, await countSounds()], [404, before], 'nor a source deleted meanwhile: the sound would stay active over it');
    const ownSrc = await mk('own.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=660:duration=3', '-c:a', 'aac'], 'live', 'unlisted', 9);
    const madeOwnPrivate = await racing(() => db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [ownSrc]), 'race-own', { v: 1, parts: [{ src: ownSrc, from_ms: 0, to_ms: 2000 }] });
    assert.strictEqual(madeOwnPrivate.status, 202, JSON.stringify(madeOwnPrivate.body));
    assert.deepStrictEqual([madeOwnPrivate.status, madeOwnPrivate.body.sound.visibility], [202, 'private'], 'the maker\'s own source made private meanwhile: the sound is private');

    // ── The daily allowance is counted under the maker's allowance lock on every path that starts an encode (create and
    // download), so two requests at once cannot both pass on the same remaining allowance. That lock is taken after the
    // render's cache row on every path (ensureRender's admit), so a create and a download retrying one failed render
    // take their locks in one order ──
    const realEnqueue = queue.enqueue;
    let lockedAt = null;
    queue.enqueue = async (o) => {
        lockedAt = Number((await db.get(`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted
            AND objid = (hashtext(?)::bigint & 4294967295)::oid`, [`media.sounds.daily:live:${SUBJECTS[5]}`])).n);
        return realEnqueue(o);
    };
    let flac, retried;
    try {
        flac = await qdl('flac');
        retried = await call('GET', `/api/v2/live/sounds/${lastSound.id}/download?format=m4a`, { user: 7 });
    } finally { queue.enqueue = realEnqueue; }
    assert.strictEqual(flac.status, 202, JSON.stringify(flac.body));
    assert.strictEqual(lockedAt, 1, 'a download that starts a render holds the allowance lock of its maker');
    assert.strictEqual(retried.status, 429, 'the retry of a failed render reaches the allowance');
    // ── A sound erased while its render runs (its maker's account deleted) keeps no render object and no file ──
    const gone = await call('POST', '/api/v2/live/sounds', { key: 'gone-1', body: { recipe: { v: 1, parts: [{ src: tone, from_ms: 0, to_ms: 1500 }] } } });
    assert.strictEqual(gone.status, 202, JSON.stringify(gone.body));
    const goneJob = queue.jobPublic(await queue.get(gone.body.sound.job_id));
    const filesIn = (d) => (fs.existsSync(d) ? fs.readdirSync(d).length : 0);
    const objectDir = path.join(process.env.OBJECTS_PATH, 'live');
    const [assetsBefore, filesBefore] = [(await db.all("SELECT id FROM media_objects WHERE kind = 'asset'")).length, filesIn(objectDir)];
    await assert.rejects(require('../server/jobs/sound-render').spec.run(goneJob, { signal: new AbortController().signal, checkpoint: null,
        saveCheckpoint: async (cp, alsoInTx) => {
            await db.run('DELETE FROM media_sounds WHERE id = ?', [gone.body.sound.id]);   // what account-data erase() does
            await db.getDb().tx(alsoInTx);
        } }), (e) => e.code === 'not_found' && e.permanent === true);
    assert.deepStrictEqual([(await db.all("SELECT id FROM media_objects WHERE kind = 'asset'")).length, filesIn(objectDir)], [assetsBefore, filesBefore],
        'the finished render is dropped, not kept for an erased sound');

    // ── The maker of an X-OV-User-Id sound is their Network subject, so their account's export and erasure find it ──
    // (an app-local "app:live:user:5" owner matched no usr_ subject: the sound, its versions, inputs, cache rows and
    // render object outlived an erasure Media confirmed).
    const accountData = require('../server/account-data');
    const s1Row = await db.get('SELECT owner_subject, owner_user_id FROM media_sounds WHERE id = ?', [s1.id]);
    assert.deepStrictEqual([s1Row.owner_subject, s1Row.owner_user_id], [SUBJECTS[5], '5'], 'user 5 is resolved to their usr_ subject');
    assert.strictEqual((await model.getObject(ready.media_id)).owner_subject, SUBJECTS[5], 'and so is the render object');
    assert.strictEqual((await call('GET', `/api/v2/live/sounds/${s1.id}`)).status, 200, 'the app still reads it as user 5');
    const eightBefore = (await db.all('SELECT id FROM media_sounds')).length;
    const eight = await call('POST', '/api/v2/live/sounds', { user: 8, key: 'eight-1', body: { recipe: { v: 1, parts: [{ src: tone, from_ms: 0, to_ms: 1000 }] } } });
    assert.deepStrictEqual([eight.status, eight.body.code], [422, 'media.sound.subject_unknown'], 'a user with no account cannot own a sound');
    network.down = true;
    const down = await call('POST', '/api/v2/live/sounds', { user: 7, key: 'down-1', body: { recipe: { v: 1, parts: [{ src: seven, from_ms: 0, to_ms: 1000 }] } } });
    network.down = false;
    assert.deepStrictEqual([down.status, down.body.code, Number(down.headers.get('retry-after')) > 0], [503, 'media.sound.identity_unavailable', true],
        'Network failing is not read as "no subject": the request is refused, to be asked again');
    assert.strictEqual((await db.all('SELECT id FROM media_sounds')).length, eightBefore, 'neither made a sound');
    const exported = await accountData.exportPart(db.getDb(), [SUBJECTS[5]]);
    const soundsOf5 = (exported.files.find((f) => f.name === 'sounds.json') || { content: [] }).content.map((x) => x.id);
    assert.ok(soundsOf5.includes(s1.id) && soundsOf5.includes(quoted.body.sound.id), "user 5's export carries their sounds");
    const mine5 = (await db.all('SELECT id FROM media_sounds WHERE owner_user_id = ?', ['5'])).map((r) => r.id);
    const renders5 = (await db.all("SELECT id FROM media_objects WHERE render_of_sound IS NOT NULL AND owner_user_id = 5 AND lifecycle_status != 'deleted'")).map((r) => r.id);
    assert.ok(mine5.length >= 3 && renders5.length >= 2, `user 5 made sounds and renders: ${mine5.length}, ${renders5.length}`);
    const erased = await accountData.erase(db.getDb(), [SUBJECTS[5]]);
    assert.strictEqual(erased.erased.sounds, mine5.length, `every sound user 5 made is erased by their usr_ subject: ${JSON.stringify(erased)}`);
    assert.strictEqual((await db.all(`SELECT id FROM media_sounds WHERE owner_user_id = '5'`)).length, 0, 'no sound of theirs is left');
    assert.strictEqual((await db.all(`SELECT 1 FROM media_sound_versions WHERE sound_id IN (${mine5.map(() => '?').join(',')})`, mine5)).length, 0, 'nor a version');
    assert.strictEqual((await db.all(`SELECT 1 FROM media_sound_inputs WHERE sound_id IN (${mine5.map(() => '?').join(',')})`, mine5)).length, 0, 'nor an input');
    assert.strictEqual((await db.all('SELECT 1 FROM media_sound_renders WHERE owner_subject = ?', [SUBJECTS[5]])).length, 0, 'nor a render cache row');
    for (const id of renders5) assert.strictEqual(await st(id), 'deleted', `their render ${id} is erased`);

    server.close();
    stub.close();
    jwks.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('sound render: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
