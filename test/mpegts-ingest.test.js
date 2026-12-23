'use strict';
// POST /api/v1/:app/vods/:id/ingest/mpegts records an MPEG-TS stream (Live's JSMPEG relay: MPEG-1 video + MP2 audio).
// Until now a JSMPEG stream had no VOD, no clips and no transcript, because Media had no MPEG-TS ingest. With a REAL
// ffmpeg: local HTTP sources that start in the middle of a GOP finalize as H.264 + AAC MP4s of the right length that
// decode; sound alone records as audio only; a second source can carry the sound; the source ending ends the
// recording and a stop ends an endless one; off-list hosts/ports, user info and redirects reach nothing; the stream
// key in the URL's path is in no log line and in no ffmpeg argument.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const cp = require('child_process');

const KEY = 'the-stream-key-of-this-test';   // a stand-in, like Live's real ones in the path

(async () => {
    if (cp.spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout?.toString().includes('libx264') !== true) {
        console.log('mpegts ingest: skipped (ffmpeg with libx264 not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-mpegts-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    delete process.env.MEDIA_MPEGTS_PULL_ALLOW;
    process.env.MEDIA_MPEGTS_IDLE_MS = '3000';   // a quiet source ends the recording after 3 s here (15 s by default)

    // Every log line and every ffmpeg argument, to prove the stream key is in none of them.
    const logged = [];
    for (const k of ['log', 'warn', 'error']) {
        const orig = console[k].bind(console);
        console[k] = (...a) => { logged.push(a.map(String).join(' ')); orig(...a); };
    }
    const spawnArgs = [];
    const realSpawn = cp.spawn;
    cp.spawn = (cmd, args, opts) => { spawnArgs.push([cmd, ...(args || [])].join(' ')); return realSpawn(cmd, args, opts); };

    // ── Sources: MPEG-1/MP2 TS like a JSMPEG publisher sends (no B-frames, a 2 s GOP) ──
    const media = dir('src');
    const make = (name, args) => {
        const out = path.join(media, name);
        const r = cp.spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, '-f', 'mpegts', out]);
        assert.strictEqual(r.status, 0, String(r.stderr));
        return out;
    };
    const pic = ['-f', 'lavfi', '-i', 'testsrc=size=321x241:rate=25'];   // odd dimensions on purpose
    const snd = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100'];
    const enc = ['-c:v', 'mpeg1video', '-b:v', '600k', '-g', '50', '-bf', '0', '-c:a', 'mp2', '-b:a', '128k'];
    const both = make('both.ts', [...pic, ...snd, '-t', '10', ...enc]);
    const long = make('long.ts', [...pic, ...snd, '-t', '40', ...enc]);
    const soundOnly = make('sound.ts', [...snd, '-t', '6', '-c:a', 'mp2', '-b:a', '128k']);
    const picOnly = make('picture.ts', [...pic, '-t', '6', '-c:v', 'mpeg1video', '-b:v', '600k', '-g', '50', '-bf', '0']);
    const probe = (file, args) => JSON.parse(cp.execFileSync('ffprobe', ['-v', 'error', '-of', 'json', ...args, file]).toString());
    /** The byte offset (a whole TS packet) of the video packet 1 s after the first keyframe: the middle of a GOP. */
    const midGop = (file) => {
        const pk = probe(file, ['-select_streams', 'v', '-show_entries', 'packet=pts_time,pos,flags']).packets;
        const k0 = Number(pk.find((p) => p.flags.startsWith('K')).pts_time);
        return Math.floor(Number(pk.find((p) => Number(p.pts_time) >= k0 + 1).pos) / 188) * 188;
    };
    const cut = path.join(media, 'cut.ts');
    fs.writeFileSync(cut, fs.readFileSync(both).subarray(midGop(both)));
    const cutVideo = probe(cut, ['-select_streams', 'v', '-show_entries', 'packet=flags', '-read_intervals', '%+#1']).packets[0];
    assert.ok(!cutVideo.flags.startsWith('K'), 'the source joins in the middle of a GOP');
    const cutSeconds = Number(probe(cut, ['-show_entries', 'format=duration']).format.duration);
    const longBuf = fs.readFileSync(long).subarray(midGop(long));
    const longRate = fs.statSync(long).size / 40;   // bytes per second of the endless source

    // The relay stand-in. /endless sends at real-time pace until the reader goes.
    const hits = [];
    let endless = { sent: 0, closed: false };
    const relay = http.createServer((req, res) => {
        hits.push(req.url);
        const file = { [`/${KEY}/cut`]: cut, [`/${KEY}/sound`]: soundOnly, [`/${KEY}/picture`]: picOnly }[req.url];
        if (file) { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); return fs.createReadStream(file).pipe(res); }
        if (req.url === `/${KEY}/stall`) { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.write(longBuf.subarray(0, Math.floor(4 * longRate / 188) * 188)); return; }
        if (req.url === `/${KEY}/redirect`) { res.writeHead(302, { Location: `http://127.0.0.1:${other.address().port}/${KEY}/cut` }); return res.end(); }
        if (req.url === `/${KEY}/endless`) {
            res.writeHead(200, { 'Content-Type': 'video/mp2t' });
            const t0 = Date.now();
            const tick = setInterval(() => {
                const upTo = Math.min(longBuf.length, Math.floor(((Date.now() - t0) / 1000 + 0.5) * longRate / 188) * 188);
                if (upTo > endless.sent) { res.write(longBuf.subarray(endless.sent, upTo)); endless.sent = upTo; }
            }, 40);
            res.on('close', () => { clearInterval(tick); endless.closed = true; });
            return;
        }
        res.writeHead(404); res.end();
    });
    const otherHits = [];
    const other = http.createServer((req, res) => { otherHits.push(req.url); res.writeHead(200, { 'Content-Type': 'video/mp2t' }); fs.createReadStream(cut).pipe(res); });
    const offList = http.createServer((req, res) => { otherHits.push(req.url); res.end(); });
    const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', r));
    await Promise.all([listen(relay), listen(other), listen(offList)]);
    const src = (name, s = relay) => `http://127.0.0.1:${s.address().port}/${KEY}/${name}`;

    // ── 1. The allow list and the URL shape ──
    const config = require('../server/config');
    const recorder = require('../server/vod/recorder');
    const { checkMpegtsUrl } = recorder;
    assert.deepStrictEqual(config.mpegtsPull.allow, ['127.0.0.1:9710-9899'], 'default: Live\'s JSMPEG relay ports on this host');
    assert.deepStrictEqual(checkMpegtsUrl(`http://127.0.0.1:9710/${KEY}/`), { ok: true, host: '127.0.0.1', port: 9710, path: `/${KEY}/` });
    assert.ok(checkMpegtsUrl('HTTP://127.0.0.1:9899/k').ok);
    for (const bad of ['http://127.0.0.1:9709/k', 'http://127.0.0.1:9900/k', 'http://127.0.0.1/k', 'http://localhost:9710/k', 'http://10.0.0.5:9710/k',
        'http://169.254.169.254:9710/latest', 'https://127.0.0.1:9710/k', 'rtmp://127.0.0.1:9710/k', 'file:///etc/passwd', 'concat:http://127.0.0.1:9710/k',
        'http://user:pass@127.0.0.1:9710/k', 'http://127.0.0.1:9710@evil.example/k', 'http://127.0.0.1:9710\\@evil.example/k', 'http://127.0.0.1:9710/k?x=1',
        'http://127.0.0.1:9710/k#f', 'http://127.0.0.1:9710/k -i file:///etc/passwd', 'http://127.0.0.1:9710/k\r\nX: y', 'http://0x7f.0.0.1:9710/k',
        `http://127.0.0.1:9710/${'a'.repeat(3000)}`, '', null, 42]) {
        assert.strictEqual(checkMpegtsUrl(bad).ok, false, `refused: ${JSON.stringify(bad)}`);
    }
    assert.match(checkMpegtsUrl('http://10.0.0.5:9710/k').error, /not an allowed MPEG-TS source \(MEDIA_MPEGTS_PULL_ALLOW\)/);
    assert.match(checkMpegtsUrl('ftp://x/k', undefined, 'audio_url').error, /^audio_url /);
    console.log('✅ only allow-listed http:// host:port pairs with a plain path pass');

    // The test's own sources join the list (and only them: the off-list listener stays off it).
    config.mpegtsPull.allow.push(`127.0.0.1:${relay.address().port}`, `127.0.0.1:${other.address().port}`);

    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-mpegts-test' });
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    const api = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const call = async (method, p, body) => {
        const r = await fetch(`http://127.0.0.1:${api.address().port}/api/v1/live/vods${p}`, { method,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer live-key-mpegts-test' }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const newVod = async () => (await call('POST', '', { title: 'JSMPEG', stream_id: 41 })).body.id;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const settled = async (id, ms = 90000) => {
        for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(250)) {
            const row = await db.getVodById(id);
            if (!row || (!row.is_recording && !recorder.isRecording(id) && row.health_status && row.health_status !== 'pending')) return row || null;
        }
        throw new Error(`vod ${id} did not finalize`);
    };
    const streams = (file) => probe(file, ['-show_entries', 'stream=codec_name,codec_type,width,height:format=duration']);
    const decodes = (file) => {
        const r = cp.spawnSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-']);
        return r.status === 0 && !String(r.stderr).trim();
    };

    // ── 2. Refused before anything starts: 400, no ffmpeg, no request anywhere ──
    const refusedVod = await newVod();
    for (const body of [{ url: src('cut', offList) }, { url: `http://u:p@127.0.0.1:${relay.address().port}/${KEY}/cut` }, { url: 'http://169.254.169.254:80/x' },
        { url: src('cut'), audio_url: src('sound', offList) }, {}]) {
        const r = await call('POST', `/${refusedVod}/ingest/mpegts`, body);
        assert.strictEqual(r.status, 400, `${JSON.stringify(body)} → ${r.status}`);
    }
    assert.strictEqual(recorder.activeCount(), 0, 'no recording started');
    assert.strictEqual(spawnArgs.length, 0, 'no ffmpeg ran');
    assert.deepStrictEqual([hits.length, otherHits.length], [0, 0], 'no source was asked');
    assert.strictEqual((await db.getVodById(refusedVod)).is_recording, 0);
    assert.strictEqual((await call('POST', '/999999/ingest/mpegts', { url: src('cut') })).status, 404, 'a VOD it cannot see is 404, as for RTMP');
    console.log('✅ an off-list port, user info or host is 400 and starts nothing');

    // ── 3. Mid-GOP source, picture and sound: the source ending ends the recording; H.264 + AAC, right length, decodes ──
    const a = await newVod();
    let r = await call('POST', `/${a}/ingest/mpegts`, { url: src('cut') });
    assert.deepStrictEqual([r.status, r.body.status], [202, 'recording']);
    assert.strictEqual((await call('POST', `/${a}/ingest/mpegts`, { url: src('cut') })).status, 409, 'a second start on the same VOD is refused');
    let row = await settled(a);
    assert.strictEqual(row.health_status, 'ok', `finalized ok: ${row.health_status} ${row.health_issues_json}`);
    let info = streams(row.file_path);
    assert.deepStrictEqual(info.streams.map((s) => s.codec_name).sort(), ['aac', 'h264']);
    const v = info.streams.find((s) => s.codec_type === 'video');
    assert.deepStrictEqual([v.width % 2, v.height % 2], [0, 0], `even dimensions: ${v.width}x${v.height}`);
    assert.ok(Math.abs(Number(info.format.duration) - cutSeconds) <= 1, `length ${info.format.duration}s vs the source's ${cutSeconds}s`);
    assert.ok(Math.abs(row.duration_seconds - cutSeconds) <= 1, `stored duration ${row.duration_seconds}s`);
    assert.strictEqual(row.audio_only, false);
    assert.ok(decodes(row.file_path), 'the recording decodes without an error');
    assert.ok(row.file_path.endsWith('.mp4'));
    console.log(`✅ a mid-GOP MPEG-1/MP2 source records as H.264 + AAC (${Number(info.format.duration).toFixed(2)}s of ${cutSeconds.toFixed(2)}s) and finalizes when it ends`);

    // ── 4. Sound alone records as audio only ──
    const b = await newVod();
    assert.strictEqual((await call('POST', `/${b}/ingest/mpegts`, { url: src('sound') })).status, 202);
    row = await settled(b);
    assert.strictEqual(row.health_status, 'ok', `${row.health_status} ${row.health_issues_json}`);
    info = streams(row.file_path);
    assert.deepStrictEqual(info.streams.map((s) => s.codec_name), ['aac'], 'sound only, as AAC');
    assert.strictEqual(row.audio_only, true, 'the row says audio_only');
    assert.ok(Math.abs(Number(info.format.duration) - 6) <= 1, `length ${info.format.duration}s`);
    console.log('✅ a source with sound alone records as audio only');

    // ── 5. Picture on url, sound on audio_url ──
    const c = await newVod();
    assert.strictEqual((await call('POST', `/${c}/ingest/mpegts`, { url: src('picture'), audio_url: src('sound') })).status, 202);
    row = await settled(c);
    assert.strictEqual(row.health_status, 'ok', `${row.health_status} ${row.health_issues_json}`);
    assert.deepStrictEqual(streams(row.file_path).streams.map((s) => s.codec_name).sort(), ['aac', 'h264'], 'the sound comes from audio_url');
    assert.ok(decodes(row.file_path));
    console.log('✅ audio_url adds the sound from a second source');

    // ── 6. An endless source: recording while it runs (kind mpegts), a stop finalizes it and lets go of the source ──
    const d = await newVod();
    assert.strictEqual((await call('POST', `/${d}/ingest/mpegts`, { url: src('endless') })).status, 202);
    await sleep(1500);
    const status = await call('GET', `/${d}/ingest`);
    assert.deepStrictEqual([status.body.recording, status.body.row_recording, status.body.kind], [true, true, 'mpegts']);
    await sleep(5000);
    assert.strictEqual(endless.closed, false, 'the pull is still reading');
    const sentSeconds = endless.sent / longRate;
    assert.strictEqual(recorder.stopRecording(d), true);
    row = await settled(d);
    assert.strictEqual(endless.closed, true, 'the source is let go');
    assert.strictEqual(row.health_status, 'ok', `${row.health_status} ${row.health_issues_json}`);
    info = streams(row.file_path);
    assert.deepStrictEqual(info.streams.map((s) => s.codec_name).sort(), ['aac', 'h264']);
    assert.ok(Math.abs(Number(info.format.duration) - sentSeconds) <= 1, `length ${info.format.duration}s vs ${sentSeconds.toFixed(2)}s sent`);
    assert.ok(decodes(row.file_path));
    console.log(`✅ an endless source records until stopped (${Number(info.format.duration).toFixed(2)}s of ${sentSeconds.toFixed(2)}s sent) and finalizes`);

    // ── 7. A source that goes quiet without closing ends the recording, which keeps what it got ──
    const q = await newVod();
    assert.strictEqual((await call('POST', `/${q}/ingest/mpegts`, { url: src('stall') })).status, 202);
    row = await settled(q);
    assert.strictEqual(row.health_status, 'ok', `${row.health_status} ${row.health_issues_json}`);
    assert.ok(Math.abs(Number(streams(row.file_path).format.duration) - 4) <= 1, 'the 4 s it sent');
    assert.ok(logged.some((l) => /MPEG-TS source 127\.0\.0\.1:\d+ sent nothing for 3 s/.test(l)));
    console.log('✅ a source that goes quiet ends the recording');

    // ── 8. A redirect is not followed: nothing is recorded and no ghost VOD is left ──
    const e = await newVod();
    assert.strictEqual((await call('POST', `/${e}/ingest/mpegts`, { url: src('redirect') })).status, 202);
    assert.strictEqual(await settled(e), null, 'the empty recording is deleted');
    assert.deepStrictEqual(otherHits, [], 'the redirect target got no request');
    assert.ok(logged.some((l) => /MPEG-TS source 127\.0\.0\.1:\d+ answered 302 \(not followed\)/.test(l)), 'the log says why, by host:port');
    console.log('✅ a redirect is not followed');

    // ── 9. The stream key: in no log line, in no ffmpeg argument ──
    assert.ok(spawnArgs.some((s) => s.startsWith('ffmpeg ') && s.includes('pipe:0')), 'ffmpeg ran on a pipe');
    assert.deepStrictEqual(spawnArgs.filter((s) => s.includes(KEY)), [], 'no ffmpeg argument holds the key');
    assert.ok(logged.some((l) => /mpeg-ts pull from 127\.0\.0\.1:\d+/.test(l)));
    assert.deepStrictEqual(logged.filter((l) => l.includes(KEY)), [], 'no log line holds the key');
    console.log('✅ the stream key is in no log line and no ffmpeg argument');

    for (const s of [api, relay, other, offList]) s.close();
    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\n✅ All MPEG-TS ingest tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
