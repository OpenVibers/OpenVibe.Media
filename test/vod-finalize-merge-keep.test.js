'use strict';
// A recording whose chunk segment did not merge waits for the vod.finalize retry (server/vod/finalize.js,
// server/jobs/vod-finalize.js). The three ways that wait went wrong:
//   1. An empty base file with a segment beside it: ffmpeg's concat cannot open an empty first file, so the merge failed
//      on every attempt and the recording stayed hidden for good. The segment is the recording then
//      (media-tools.concatWebmFiles). Real ffmpeg here.
//   2. The storage sweep offloaded the waiting recording to B2 (it is a finished row), and the retry found no local file
//      and deleted the row as "no media was ever written". The sweep now leaves it here (OFFLOADABLE_WHERE), and finalize
//      never deletes a row whose recording is in remote storage.
//   3. A chunk that arrived after the recording was finished (a retried upload, POST /vods/:id/chunks) opened a session,
//      and the retry answered "skipped: that path finalizes it": nothing ever did. It now waits while the session is
//      written to and settles the recording once the session is idle.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { spawnSync } = require('child_process');

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-finalize-keep-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), THUMBNAILS_PATH: dir('thumbnails'), FILES_PATH: dir('files'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_INVARIANT_SCAN_HOURS: '0',
    });

    const db = require('../server/db/database');
    const worker = require('../server/jobs/worker');
    require('../server/jobs/vod-finalize');
    const tools = require('../server/vod/media-tools');
    const decodeCheck = require('../server/vod/decode-check');
    const thumbService = require('../server/thumbnails/thumbnail-service');
    const vodStorage = require('../server/vod/vod-storage');
    const finalize = require('../server/vod/finalize');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key-merge-keep' });
    decodeCheck.scan = async () => ({ ok: true });
    thumbService.generateVodThumbnail = async () => null;

    const vod = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
    const issues = (v) => JSON.parse(v.health_issues_json || '[]');
    const jobsFor = async (id) => await db.all("SELECT * FROM media_jobs WHERE job_type = 'vod.finalize' AND json_extract(params, '$.vod_id') = ? ORDER BY id", [id]);
    const insert = async (file, title) => Number((await db.run(`INSERT INTO vods (app_id, user_id, title, file_path, is_recording, duration_seconds, is_public, visibility)
        VALUES ('live', 1, ?, ?, 1, 3600, 1, 'public') RETURNING id`, [title, file])).lastInsertRowid);

    // ── 1. An empty base file and a real segment: the segment is the recording (real ffmpeg) ──
    if (!hasFfmpeg) {
        console.log('empty base + segment: skipped (ffmpeg/ffprobe not found)');
    } else {
        const src = path.join(tmp, 'src.webm');
        const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=160x120:rate=10',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libvpx', '-c:a', 'libopus', '-shortest', src]);
        assert.strictEqual(made.status, 0, String(made.stderr));
        const file = path.join(process.env.VOD_PATH, 'vod-live-empty-1.webm');
        fs.writeFileSync(file, '');
        const segment = tools.makeSegmentPath(file, 2);
        fs.copyFileSync(src, segment);
        const id = await insert(file, 'empty base');
        await finalize.finalizeVod(id, { startTimeMs: Date.now() - 3600 * 1000, segmentPath: segment });
        const v = await vod(id);
        assert.strictEqual(v.health_status, 'ok', `the segment became the recording (${v.health_status} ${v.health_issues_json})`);
        assert.ok(!issues(v).includes('merge_failed'), v.health_issues_json);
        assert.ok(v.duration_seconds >= 3 && v.duration_seconds <= 5, `measured from the segment: ${v.duration_seconds}`);
        assert.strictEqual(v.is_public, 1);
        assert.ok(!fs.existsSync(segment), 'the segment is in the recording now');
        assert.strictEqual((await jobsFor(id)).length, 0, 'nothing left to retry');

        // The twin: the chunk route's merge between segments goes through the same call.
        const base2 = path.join(process.env.VOD_PATH, 'vod-live-empty-2.webm');
        fs.writeFileSync(base2, '');
        const seg2 = tools.makeSegmentPath(base2, 2);
        fs.copyFileSync(src, seg2);
        assert.strictEqual(await tools.concatWebmFiles(base2, seg2), true);
        assert.ok(fs.statSync(base2).size > 0 && !fs.existsSync(seg2));
        // A base that has bytes is still concatenated (not replaced).
        const before = fs.statSync(base2).size;
        const seg3 = tools.makeSegmentPath(base2, 3);
        fs.copyFileSync(src, seg3);
        assert.strictEqual(await tools.concatWebmFiles(base2, seg3), true);
        assert.ok((await tools.probeDuration(base2)).seconds > 6, 'both parts are in the file');
        assert.ok(fs.statSync(base2).size > before);
        console.log('✅ an empty base with a segment: the segment is the recording, ready at its measured length');
    }

    // From here the merge and the measurement are stubbed (the merge's ffmpeg is covered above).
    const real = { concat: tools.concatWebmFiles, merge: tools.mergePendingSegments };
    const measurable = (s) => {
        tools.remuxForSeekingDetailed = async () => ({ ok: true, seconds: s, error: null });
        tools.probeDuration = async () => ({ ok: true, seconds: s, format: {}, streams: [], error: null });
    };
    tools.mergePendingSegments = async (file) => {
        let failed = 0;
        for (const seg of tools.getPendingSegmentFiles(file)) if (!(await tools.concatWebmFiles(file, seg))) failed++;
        return failed;
    };
    const mergeFails = () => { tools.concatWebmFiles = async () => false; };
    const mergeWorks = () => {
        tools.concatWebmFiles = async (base, seg) => {
            if (!fs.existsSync(seg)) return true;
            fs.appendFileSync(base, fs.readFileSync(seg));
            fs.unlinkSync(seg);
            return true;
        };
    };

    // ── 2. A recording waiting for its merge retry is not offloaded, and if it is moved anyway the retry keeps it ──
    {
        const file = path.join(process.env.VOD_PATH, 'vod-live-offload-1.webm');
        fs.writeFileSync(file, Buffer.alloc(30000, 9));
        const segment = tools.makeSegmentPath(file, 2);
        fs.writeFileSync(segment, Buffer.alloc(20000, 5));
        const id = await insert(file, 'offload');
        await db.run("UPDATE vods SET created_at = datetime('now', '-3 days') WHERE id = ?", [id]);
        mergeFails();
        measurable(600);
        await finalize.finalizeVod(id, { startTimeMs: Date.now() - 3600 * 1000, segmentPath: segment });
        let v = await vod(id);
        assert.deepStrictEqual([v.health_status, v.duration_seconds, v.is_public], ['needs_review', 600, 0]);
        assert.ok(issues(v).includes('merge_failed'));
        const offloadable = async () => (await db.all(`SELECT id FROM vods WHERE ${vodStorage.OFFLOADABLE_WHERE}`)).map((r) => Number(r.id));
        assert.ok(!(await offloadable()).includes(id), 'the sweep leaves a recording waiting for its merge on this disk');

        // Moved anyway (an operator's move, the drain CLI): the local file is gone, the copy is in B2.
        await db.run("UPDATE vods SET storage_provider = 'b2', storage_key = ? WHERE id = ?", [vodStorage.keyForVod(v), id]);
        fs.unlinkSync(file);
        const js = await jobsFor(id);
        assert.strictEqual(js.length, 1);
        const r = await worker.runNow(js[0].id);
        v = await vod(id);
        assert.ok(v, `the row stays (job ${r.status} ${r.result || r.error_code})`);
        assert.deepStrictEqual([v.storage_provider, v.health_status, v.duration_seconds, v.is_public], ['b2', 'needs_review', 600, 0]);
        assert.ok(fs.existsSync(segment), 'its segment stays');
        assert.notStrictEqual(r.status, 'succeeded', 'not settled as deleted');
        assert.ok(!/deleted/.test(r.result || ''), r.result);

        // Any finalize of a finished recording in B2 (POST /vods/:id/finalize calls the same code): never a delete.
        const done = path.join(process.env.VOD_PATH, 'vod-live-offload-2.webm');
        const id2 = Number((await db.run(`INSERT INTO vods (app_id, user_id, title, file_path, is_recording, duration_seconds, is_public, visibility, health_status, storage_provider, storage_key)
            VALUES ('live', 1, 'in b2', ?, 0, 120, 1, 'public', 'ok', 'b2', 'vods/vod-live-offload-2.webm') RETURNING id`, [done])).lastInsertRowid);
        await finalize.finalizeVod(id2);
        const v2 = await vod(id2);
        assert.ok(v2, 'a finished recording in B2 is not deleted by a finalize');
        assert.deepStrictEqual([v2.health_status, v2.duration_seconds, v2.is_public], ['ok', 120, 1]);
        console.log('✅ a recording waiting for its merge stays on this disk; one in B2 anyway is kept, never deleted');
    }

    // ── 3. A chunk after the recording was finished does not end the retry ──
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body) => {
        const headers = { authorization: 'Bearer live-key-merge-keep' };
        if (body && !(body instanceof FormData)) headers['content-type'] = 'application/json';
        const r = await fetch(api + p, { method, headers, body: body && !(body instanceof FormData) ? JSON.stringify(body) : body });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const chunk = (segmentId, byte) => {
        const f = new FormData();
        f.append('segmentId', String(segmentId));
        f.append('chunk', new Blob([Buffer.alloc(20000, byte)], { type: 'video/webm' }), 'c.webm');
        return f;
    };
    const realNow = Date.now;
    try {
        let r = await call('POST', '/api/v1/live/vods', { title: 'Late chunk', user_id: 5, visibility: 'public' });
        assert.strictEqual(r.status, 201);
        const id = r.body.id;
        assert.strictEqual((await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 1))).body.status, 'created');
        assert.strictEqual((await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(2, 2))).body.status, 'appended');
        mergeFails();
        measurable(300);
        r = await call('POST', `/api/v1/live/vods/${id}/complete`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        let v = await vod(id);
        assert.deepStrictEqual([v.is_recording, v.health_status], [0, 'needs_review']);
        const segment = tools.getPendingSegmentFiles(v.file_path)[0];
        assert.ok(segment, 'the segment waits');

        // The browser's retried upload lands after Stop.
        assert.strictEqual((await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(2, 3))).status, 200);
        const js = await jobsFor(id);
        assert.strictEqual(js.length, 1);
        let job = await worker.runNow(js[0].id);
        assert.deepStrictEqual([job.status, job.error_code], ['queued', 'busy'], `waits while the late chunk is written (${job.status} ${job.result})`);

        // Six minutes later the session is idle (closed): the retry settles the recording.
        const t0 = realNow();
        Date.now = () => t0 + 6 * 60 * 1000;
        mergeWorks();
        measurable(320);
        job = await worker.runNow(job.id);
        Date.now = realNow;
        assert.strictEqual(job.status, 'succeeded', `${job.status} ${job.error_code} ${job.last_error || ''}`);
        assert.strictEqual(JSON.parse(job.result).outcome, 'ready');
        v = await vod(id);
        assert.deepStrictEqual([v.health_status, v.duration_seconds, v.is_public, v.quarantined_at], ['ok', 320, 1, null]);
        assert.ok(!fs.existsSync(segment), 'the segment merged');
        assert.ok(!require('../server/vod/routes').activeChunkUploads.has(Number(id)), 'the idle session is closed');
        console.log('✅ a chunk after Stop: the retry waits while it is written, then merges and makes the recording ready');
    } finally {
        Date.now = realNow;
        tools.concatWebmFiles = real.concat;
        tools.mergePendingSegments = real.merge;
        server.close();
    }

    await db.close();
    // The temporary folder goes best-effort, as in the other tests that remove theirs: on a busy CI runner an entry
    // landed in vods/ while it was being removed (ENOTEMPTY) and failed this file after every assertion had passed.
    // Anything left behind is the runner's own /tmp.
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (err) { console.warn(`temporary folder not removed: ${err.code || err.message}`); }
    console.log('\n✅ All finalize merge-keep tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
