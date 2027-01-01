'use strict';
// POST /vods/:id/chunks on a VOD that is no longer being written (server/vod/routes.js). A browser retries a chunk whose
// answer it lost; when it lands after Stop, the recording may be finished and published already. Without a guard the
// retry took the "server restarted mid-upload" path, appended its bytes to the published file and overwrote
// duration_seconds with the wall-clock time since the row was made. It is refused now when:
//   1. the VOD is ready (same segment, a new segment, and one whose file is in B2, which made a new file and set
//      is_recording = 1 again);
//   2. a finalize of it is running (a chunk and Stop at once).
// Still allowed: a resume after a restart (the row is recording), and a late chunk to a recording that waits for its
// finalize retry (test/vod-finalize-merge-keep.test.js, case 3).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-chunk-after-finish-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), THUMBNAILS_PATH: dir('thumbnails'), FILES_PATH: dir('files'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_INVARIANT_SCAN_HOURS: '0',
    });

    const db = require('../server/db/database');
    const tools = require('../server/vod/media-tools');
    const decodeCheck = require('../server/vod/decode-check');
    const thumbService = require('../server/thumbnails/thumbnail-service');
    const routes = require('../server/vod/routes');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key-chunk-after-finish' });
    decodeCheck.scan = async () => ({ ok: true });
    thumbService.generateVodThumbnail = async () => null;
    tools.remuxForLiveSeeking = async () => null;
    let probeGate = null;   // a promise the measurement waits for (holds a finalize open)
    tools.remuxForSeekingDetailed = async () => ({ ok: true, seconds: 60, error: null });
    tools.probeDuration = async () => { if (probeGate) await probeGate; return { ok: true, seconds: 60, format: {}, streams: [], error: null }; };

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', routes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body) => {
        const headers = { authorization: 'Bearer live-key-chunk-after-finish' };
        if (body && !(body instanceof FormData)) headers['content-type'] = 'application/json';
        const r = await fetch(api + p, { method, headers, body: body && !(body instanceof FormData) ? JSON.stringify(body) : body });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const chunk = (segmentId, byte, size = 20000) => {
        const f = new FormData();
        f.append('segmentId', String(segmentId));
        f.append('chunk', new Blob([Buffer.alloc(size, byte)], { type: 'video/webm' }), 'c.webm');
        return f;
    };
    const vod = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
    const record = async (title) => {
        const r = await call('POST', '/api/v1/live/vods', { title, user_id: 5, visibility: 'public' });
        assert.strictEqual(r.status, 201);
        const id = r.body.id;
        assert.strictEqual((await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 1))).body.status, 'created');
        assert.strictEqual((await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 2))).body.status, 'appended');
        return id;
    };
    const realNow = Date.now;
    try {
        // ── 1. A retried chunk after the recording is ready ──
        const id = await record('Ready');
        let r = await call('POST', `/api/v1/live/vods/${id}/complete`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const ready = await vod(id);
        assert.deepStrictEqual([ready.is_recording, ready.health_status, ready.duration_seconds], [0, 'ok', 60]);
        const bytes = fs.readFileSync(ready.file_path);

        const t0 = realNow();
        Date.now = () => t0 + 2 * 3600 * 1000;   // the retry comes two hours on
        r = await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 9));
        assert.strictEqual(r.status, 409, `a chunk to a ready VOD is refused (${r.status} ${JSON.stringify(r.body)})`);
        r = await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(2, 8));
        assert.strictEqual(r.status, 409, `a new segment to a ready VOD is refused (${r.status} ${JSON.stringify(r.body)})`);
        Date.now = realNow;
        let after = await vod(id);
        assert.ok(fs.readFileSync(ready.file_path).equals(bytes), 'the published file is unchanged');
        assert.deepStrictEqual([after.is_recording, after.duration_seconds, Number(after.file_size), after.file_path],
            [0, 60, Number(ready.file_size), ready.file_path], 'the row is unchanged');
        assert.strictEqual(tools.getPendingSegmentFiles(ready.file_path).length, 0, 'no segment file was made');
        assert.ok(!routes.activeChunkUploads.has(Number(id)), 'no chunk session was opened');
        assert.ok(!fs.readdirSync(process.env.VOD_PATH).some((f) => f.startsWith('chunk-')), 'the refused chunks were removed');

        // Its file offloaded to B2: the first-chunk path made a new file and marked the row recording again.
        fs.renameSync(ready.file_path, ready.file_path + '.moved');
        await db.run("UPDATE vods SET storage_provider = 'b2', storage_key = 'vods/x.webm' WHERE id = ?", [id]);
        r = await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 7));
        assert.strictEqual(r.status, 409, `a chunk to a ready VOD in B2 is refused (${r.status} ${JSON.stringify(r.body)})`);
        after = await vod(id);
        assert.deepStrictEqual([after.is_recording, after.file_path, after.duration_seconds], [0, ready.file_path, 60]);
        assert.ok(!fs.existsSync(ready.file_path), 'no new file was made');
        console.log('✅ a chunk after the recording is ready: refused, the file and its length unchanged');

        // ── 2. A chunk and Stop at once: the chunk that lands while the finalize runs is refused ──
        const id2 = await record('Finalizing');
        const file2 = (await vod(id2)).file_path;
        let release;
        probeGate = new Promise((res) => { release = res; });
        const completing = call('POST', `/api/v1/live/vods/${id2}/complete`);
        for (let i = 0; i < 200 && !require('../server/vod/finalize').isFinalizing(id2); i++) await new Promise((res) => setTimeout(res, 10));
        assert.ok(require('../server/vod/finalize').isFinalizing(id2), 'the finalize is running');
        const size2 = fs.statSync(file2).size;
        r = await call('POST', `/api/v1/live/vods/${id2}/chunks`, chunk(1, 6));
        assert.strictEqual(r.status, 409, `a chunk during the finalize is refused (${r.status} ${JSON.stringify(r.body)})`);
        assert.strictEqual(fs.statSync(file2).size, size2, 'nothing was added while it was measured');
        release();
        probeGate = null;
        r = await completing;
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([(await vod(id2)).health_status, (await vod(id2)).duration_seconds], ['ok', 60]);
        console.log('✅ a chunk while the finalize runs: refused, the recording is measured as it was');

        // ── 3. Still allowed: a resume after a restart (no session in this process, the row is recording) ──
        const id3 = await record('Resume');
        routes.activeChunkUploads.delete(Number(id3));
        const size3 = fs.statSync((await vod(id3)).file_path).size;
        r = await call('POST', `/api/v1/live/vods/${id3}/chunks`, chunk(1, 5, 1000));
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.status, 'appended');
        assert.strictEqual(fs.statSync((await vod(id3)).file_path).size, size3 + 1000);
        console.log('✅ a recording resumed after a restart still takes its chunks');
    } finally {
        Date.now = realNow;
        server.close();
    }

    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\n✅ All chunk-after-finish tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
