'use strict';
/**
 * Sound peaks, GET /v1/sounds/:objectId/peaks (media.sound-peaks@1 from openvibe-contracts, server/sounds/peaks.js):
 * a real decode of a known tone, every answer checked against the released contract, the four levels and windows,
 * the switch off by default (a 404 an anon's page can read), private = missing (the same 404, CORS and all), only a
 * public sound's answer to an anon kept by shared caches, no sound is a 422 (never an empty waveform), one decode for two
 * callers, a failed decode never cached, and access and the file checked again after the decode.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const jwt = require('jsonwebtoken');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
        console.log('sound peaks: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-peaks-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';
    delete process.env.MEDIA_SOUND_PEAKS;

    // One second of a half-scale 440 Hz tone, then one second of silence, at 8 kHz: the peaks are known exactly.
    const tone = (file) => {
        const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc=exprs='if(lt(t,1),0.5*sin(2*PI*440*t),0)':s=8000:d=2",
            '-c:a', 'pcm_s16le', file]);
        assert.strictEqual(r.status, 0, String(r.stderr));
        return file;
    };
    const toneFile = tone(path.join(process.env.VOD_PATH, 'tone.wav'));
    const privFile = tone(path.join(process.env.VOD_PATH, 'private-tone.wav'));
    const raceFile = tone(path.join(process.env.VOD_PATH, 'race-tone.wav'));
    const silentVideo = path.join(process.env.VOD_PATH, 'no-sound.mp4');
    fs.copyFileSync(path.join(__dirname, 'fixtures/live-timeline/synthetic-cmaf.mp4'), silentVideo);

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const auth = require('../server/auth');
    const contracts = require('openvibe-contracts');
    const { createRoutes } = require('../server/sounds/peaks-routes');
    const { createPeaksService, decodeLevels } = require('../server/sounds/peaks');
    const { createFrameService } = require('../server/frames/service');
    const realDerive = require('../server/jobs/derive');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const now = Math.floor(Date.now() / 1000);
    const ownerToken = jwt.sign({ iss: 'https://openvibe.network', sub: 7, subject_id: OWNER, aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600 }, keys.privateKey, { algorithm: 'RS256' });

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (title, file, visibility = 'public') => {
        const r = await db.createVod({ app_id: 'live', title, user_id: 7, file_path: file, file_size: fs.statSync(file).size, duration_seconds: 2, visibility });
        const obj = await model.getObjectByLegacyRef(`legacy:live:vod:${Number(r.lastInsertRowid)}`);
        assert.ok(obj && obj.lifecycle_status === 'ready', 'the fixture VOD projects a ready object');
        return obj.id;
    };
    const pub = await mk('Tone', toneFile);
    const priv = await mk('Private tone', privFile, 'private');
    await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, priv]);
    const race = await mk('Race tone', raceFile);
    const silent = await mk('No sound', silentVideo);

    const frames = createFrameService();
    const servers = [];
    const serve = async (routes) => {
        const app = require('express')();
        app.use(routes);
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        servers.push(server);
        const base = 'http://127.0.0.1:' + server.address().port;
        return async (p, headers = {}) => {
            const res = await fetch(base + p, { headers });
            const text = await res.text();
            let body = null; try { body = JSON.parse(text); } catch { /* not JSON */ }
            return { status: res.status, headers: res.headers, body, text };
        };
    };
    const counted = (decode = decodeLevels) => { const fn = (source) => { fn.calls++; return decode(source); }; fn.calls = 0; return fn; };
    const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
    const valid = (body) => { const v = contracts.validate('media.sound-peaks@1', body); assert.ok(v.valid, JSON.stringify(v.errors)); };

    try {
        // Off by default: with MEDIA_SOUND_PEAKS unset the route is not there. Its 404 is Media's own for a path nothing
        // serves, with CORS, so the player on another site reads a 404 instead of logging a CORS error.
        const off = await serve(createRoutes({ service: createPeaksService({ frames }) }));
        let r = await off(`/v1/sounds/${pub}/peaks`);
        assert.strictEqual(r.status, 404, 'the peaks route is off unless MEDIA_SOUND_PEAKS=1');
        assert.deepStrictEqual(r.body, { error: 'Not found' }, 'the switched-off 404 is the app\'s plain one');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', 'a page on another site can read the switched-off 404');
        assert.strictEqual(r.headers.get('cache-control'), null, 'the switched-off 404 is not made cacheable');

        const decode = counted();
        const get = await serve(createRoutes({ service: createPeaksService({ frames, decode }), enabled: true }));

        // Level 0, the whole sound: 100 points of 20 ms, the tone in the first 50 and silence after. A public sound
        // answered to an anon may be kept by the browser and shared caches across pages, apart from a signed-in read.
        r = await get(`/v1/sounds/${pub}/peaks?level=0`);
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        valid(r.body);
        assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=300', 'a public sound\'s peaks are cacheable');
        assert.strictEqual(r.headers.get('vary'), 'Authorization');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', 'an anonymous reader of a public sound gets CORS');
        assert.deepStrictEqual([r.body.object_id, r.body.version, r.body.bits, r.body.channels, r.body.sample_rate, r.body.samples_per_pixel, r.body.bucket_ms],
            [pub, 2, 8, 1, 8000, 160, 20]);
        assert.deepStrictEqual([r.body.from_ms, r.body.to_ms, r.body.length, r.body.duration_ms], [0, 2000, 100, 2000]);
        for (let p = 0; p < 50; p++) {
            const [lo, hi] = r.body.data.slice(2 * p, 2 * p + 2);
            assert.ok(hi >= 60 && hi <= 64 && lo <= -60 && lo >= -64, `point ${p} holds the half-scale tone: ${lo}, ${hi}`);
        }
        assert.ok(r.body.data.slice(100).every((v) => v === 0), 'the silent second is flat');

        // Level 3 (1280 ms): two points, the last one partial, and the answer stops at the end of the sound.
        r = await get(`/v1/sounds/${pub}/peaks?level=3`);
        assert.strictEqual(r.status, 200, r.text);
        valid(r.body);
        assert.deepStrictEqual([r.body.bucket_ms, r.body.samples_per_pixel, r.body.length, r.body.to_ms], [1280, 10240, 2, 2000]);
        assert.ok(r.body.data[1] >= 60 && r.body.data[2] === 0 && r.body.data[3] === 0, 'the coarse level folds the finer one');

        // A window is snapped outward to whole points; the default level is 1 (80 ms).
        r = await get(`/v1/sounds/${pub}/peaks?from_ms=500&to_ms=1500`);
        assert.strictEqual(r.status, 200, r.text);
        valid(r.body);
        assert.deepStrictEqual([r.body.bucket_ms, r.body.from_ms, r.body.to_ms, r.body.length], [80, 480, 1520, 13]);
        r = await get(`/v1/sounds/${pub}/peaks?level=2&to_ms=999999`);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.to_ms, 2000, 'to_ms past the end stops at the end');
        assert.strictEqual(decode.calls, 1, 'one decode serves every level and window of the same file');

        for (const [q, why] of [['level=4', 'level 4'], ['level=1.5', 'a fraction'], ['from_ms=abc', 'not a number'], ['from_ms=900&to_ms=900', 'an empty window'], ['from_ms=2000', 'starting at the end']]) {
            r = await get(`/v1/sounds/${pub}/peaks?${q}`);
            assert.strictEqual(r.status, 400, `${why} is refused: ${r.text}`);
            assert.strictEqual(r.body.code, 'sounds.invalid_request');
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', `an anon's page reads the refusal of ${why}`);
            assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', 'a refusal is never cached');
        }
        // The same public sound read with a person's token is that person's answer: never kept by a shared cache.
        r = await get(`/v1/sounds/${pub}/peaks`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', 'a signed-in read stays no-store');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), null);

        // Private is missing to others: the anon's 404 carries CORS, like a missing sound's, and its body and headers are
        // the missing one's to the byte, so nothing tells them apart. The owner reads it, never from a shared cache.
        const headersOf = (res) => [...res.headers].filter(([k]) => !['date', 'connection', 'keep-alive'].includes(k));
        r = await get(`/v1/sounds/${priv}/peaks`);
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.body.code, 'resource.not_found');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', 'an anon\'s page reads the 404 without a CORS error');
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', 'a 404 is never cached');
        const missingSound = await get('/v1/sounds/med_01JAB2C3D4E5F6G7H8J9K0MNPQ/peaks');
        assert.strictEqual(missingSound.status, 404, 'an unknown id is missing');
        assert.strictEqual(missingSound.text, r.text, 'a private sound\'s 404 says what a missing one says');
        assert.deepStrictEqual(headersOf(missingSound), headersOf(r), 'a private sound\'s 404 has the missing one\'s headers');
        r = await get(`/v1/sounds/${priv}/peaks`, { Authorization: 'Bearer ' + ownerToken });
        assert.strictEqual(r.status, 200, r.text);
        valid(r.body);
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', 'a private sound\'s peaks are never kept by a shared cache');

        // A video without sound is a 422, never an empty waveform.
        r = await get(`/v1/sounds/${silent}/peaks`);
        assert.strictEqual(r.status, 422, r.text);
        assert.strictEqual(r.body.code, 'sounds.no_audio');

        // A sound that is only a sound: an uploaded audio file (kind file) and a sound asset have peaks, like a video;
        // the frame rules alone answered them as missing. Private stays missing to a signed-out caller and to another
        // account, and the owner reads it.
        {
            const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
            const otherToken = jwt.sign({ iss: 'https://openvibe.network', sub: 8, subject_id: OTHER, aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600 }, keys.privateKey, { algorithm: 'RS256' });
            const audioObject = async (kind, file, visibility, owner = null) => {
                const id = await model.createObject({ app_id: 'live', kind, mime_type: 'audio/wav', visibility, lifecycle_status: 'ready', owner_subject: owner, size_bytes: fs.statSync(file).size });
                await model.upsertLocation(id, { provider: 'local', key: file, state: 'present' });
                return id;
            };
            const upload = await audioObject('file', tone(path.join(process.env.OBJECTS_PATH, 'upload.wav')), 'public');
            const asset = await audioObject('asset', tone(path.join(process.env.OBJECTS_PATH, 'asset.wav')), 'unlisted');
            const mine = await audioObject('file', tone(path.join(process.env.OBJECTS_PATH, 'mine.wav')), 'private', OWNER);
            for (const id of [upload, asset]) {
                r = await get(`/v1/sounds/${id}/peaks?level=0`);
                assert.strictEqual(r.status, 200, 'an audio object has peaks: ' + r.text.slice(0, 300));
                valid(r.body);
                assert.deepStrictEqual([r.body.object_id, r.body.length, r.body.duration_ms], [id, 100, 2000]);
                assert.ok(r.body.data[1] >= 60 && r.body.data.slice(100).every((v) => v === 0), 'the audio file holds the tone, then silence');
                // Only public is cacheable: an unlisted sound is read by whoever has its address, not by every cache.
                assert.strictEqual(r.headers.get('cache-control'), id === upload ? 'public, max-age=300' : 'private, no-store', 'cacheable only when public');
            }
            for (const [headers, who] of [[{}, 'a signed-out caller'], [{ Authorization: 'Bearer ' + otherToken }, 'another account']]) {
                r = await get(`/v1/sounds/${mine}/peaks`, headers);
                assert.deepStrictEqual([r.status, r.body && r.body.code], [404, 'resource.not_found'], `a private audio file is missing to ${who}: ${r.text}`);
                assert.ok(!r.text.includes('"data"'));
                assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
            }
            r = await get(`/v1/sounds/${mine}/peaks`, { Authorization: 'Bearer ' + ownerToken });
            assert.strictEqual(r.status, 200, r.text.slice(0, 300));
            valid(r.body);
            await db.run("UPDATE media_objects SET lifecycle_status = 'deleted' WHERE id = ?", [upload]);
            assert.strictEqual((await get(`/v1/sounds/${upload}/peaks`)).status, 404, 'a deleted audio file is missing, even with its peaks in memory');
        }

        // An object lookup that fails is unknown, a retryable 503, never "missing"; a lookup that finds nothing stays 404.
        {
            const realAccess = require('../server/timelines/access');
            const broken = createFrameService({ objectAccess: { ...realAccess, objectFor: async () => { throw new Error('database down'); } } });
            const svc = await serve(createRoutes({ service: createPeaksService({ frames: broken, decode: counted() }), enabled: true }));
            r = await svc(`/v1/sounds/${pub}/peaks`);
            assert.deepStrictEqual([r.status, r.body && r.body.code], [503, 'sounds.unavailable'], 'a failed lookup is not a missing sound: ' + r.text);
            assert.strictEqual(r.headers.get('retry-after'), '5');
            assert.ok(!r.text.includes('"data"'));
            const absent = createFrameService({ objectAccess: { ...realAccess, objectFor: async (id, p) => realAccess.objectFor(id, p) } });
            const svc2 = await serve(createRoutes({ service: createPeaksService({ frames: absent, decode: counted() }), enabled: true }));
            assert.strictEqual((await svc2('/v1/sounds/med_01JAB2C3D4E5F6G7H8J9K0MNPQ/peaks')).status, 404, 'a missing object stays 404');
            assert.strictEqual((await svc2(`/v1/sounds/${priv}/peaks`)).status, 404, 'a private object stays 404');
        }

        // Two callers at once share one decode.
        {
            const g = gate();
            const twice = counted(async (source) => { await g.p; return decodeLevels(source); });
            const both = await serve(createRoutes({ service: createPeaksService({ frames, decode: twice }), enabled: true }));
            const a = both(`/v1/sounds/${pub}/peaks?level=0`), b = both(`/v1/sounds/${pub}/peaks?level=3`);
            await new Promise((ok) => setTimeout(ok, 100));
            g.open();
            const [ra, rb] = await Promise.all([a, b]);
            assert.deepStrictEqual([ra.status, rb.status], [200, 200]);
            assert.strictEqual(twice.calls, 1, 'two callers of the same file wait for one decode');
        }

        // A failed decode is a retryable 503 and is not kept: the next call decodes again.
        {
            let fail = true;
            const flaky = counted(async (source) => {
                if (fail) { fail = false; throw Object.assign(new Error('decoder fell over'), { status: 503, code: 'sounds.unavailable' }); }
                return decodeLevels(source);
            });
            const once = await serve(createRoutes({ service: createPeaksService({ frames, decode: flaky }), enabled: true }));
            r = await once(`/v1/sounds/${pub}/peaks`);
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.headers.get('retry-after'), '5');
            r = await once(`/v1/sounds/${pub}/peaks`);
            assert.strictEqual(r.status, 200, 'the failure was not cached as a result: ' + r.text);
            assert.strictEqual(flaky.calls, 2);
        }

        // Made private while it was decoded: the anonymous caller gets missing, not the peaks.
        {
            const g = gate(), started = gate();
            const slow = async (source) => { started.open(); await g.p; return decodeLevels(source); };
            const svc = await serve(createRoutes({ service: createPeaksService({ frames, decode: slow }), enabled: true }));
            const pending = svc(`/v1/sounds/${race}/peaks`);
            await started.p;
            await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [race]);
            g.open();
            r = await pending;
            assert.strictEqual(r.status, 404, 'access is checked again after the decode: ' + r.text);
            assert.ok(!r.text.includes('"data"'), 'no peaks reach a caller who lost access');
            await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [race]);
        }

        // The file replaced while it was decoded: the old peaks are not answered for the new file.
        {
            const g = gate(), started = gate();
            const slow = async (source) => { started.open(); await g.p; return decodeLevels(source); };
            const svc = await serve(createRoutes({ service: createPeaksService({ frames, decode: slow }), enabled: true }));
            const pending = svc(`/v1/sounds/${race}/peaks`);
            await started.p;
            fs.appendFileSync(raceFile, Buffer.alloc(1600));
            g.open();
            r = await pending;
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.body.code, 'sounds.source_changed');
        }

        // A source lookup that fails is unknown (503), not "no sound"; a file only in the cloud and a gone file say so.
        for (const [resolveSource, status, code] of [
            [async () => { throw new Error('placement down'); }, 503, 'sounds.unavailable'],
            [async () => ({ input: 'https://b2.test/vod.mp4', remote: true }), 409, 'sounds.peaks_cold'],
            [async () => null, 410, 'sounds.source_gone'],
        ]) {
            const svc = await serve(createRoutes({ service: createPeaksService({ frames, deriveJobs: { ...realDerive, resolveSource }, decode: counted() }), enabled: true }));
            r = await svc(`/v1/sounds/${race}/peaks`);
            assert.deepStrictEqual([r.status, r.body && r.body.code], [status, code], r.text);
        }

        // Full: one decode runs, none may wait, so another sound is told to retry.
        {
            const g = gate(), started = gate();
            const slow = async (source) => { started.open(); await g.p; return decodeLevels(source); };
            const svc = await serve(createRoutes({ service: createPeaksService({ frames, decode: slow, maxDecodes: 1, maxWaiting: 0 }), enabled: true }));
            const first = svc(`/v1/sounds/${pub}/peaks`);
            await started.p;
            r = await svc(`/v1/sounds/${race}/peaks`);
            assert.strictEqual(r.status, 429, r.text);
            assert.strictEqual(r.headers.get('retry-after'), '5');
            g.open();
            assert.strictEqual((await first).status, 200);
        }

        console.log('sound peaks: contract answers, levels, windows, switch, privacy, no sound, one decode, no cached failure and rechecks ok');
    } finally {
        for (const s of servers) await new Promise((ok) => s.close(ok));
        fs.rmSync(tmp, { recursive: true, force: true });
        await globalThis.__ovMediaTestDbClose?.();
    }
})().catch((err) => { console.error(err); process.exit(1); });
