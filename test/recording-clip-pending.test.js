'use strict';
// A clip across a recording's join before its parts are cut (docs/recordings.md §4; plan card 48 MEDIA-04):
// - it is pending (202, status processing, a clip.cut job to follow), not a 409, and only the parts its window touches
//   are queued for their cut: a part outside the window is left alone;
// - it is never more visible than the recording;
// - its job waits while a touched part is not cut, then makes the clip virtual over the parts it touches, and the clip
//   plays both parts' bytes although a part outside its window still has no timeline;
// - a touched part with no verified copy is still 409 (nothing to recover from); a touched part whose earlier cut failed
//   is cut afresh (never the failed job replayed), and only that fresh cut failing fails the clip; a re-cut cuts it
//   afresh again;
// - the retry sweep makes a recording clip a restart failed pending again, also when its job was cancelled;
// - a queue that refuses the cut job (429) makes no clip, and a refused re-cut leaves the clip as it was.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-recording-clip-pending-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_PUBLIC_URL: 'https://media.test',
        MEDIA_HLS_ENABLED: '1', MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const timeline = require('../server/objects/timeline');
    const tools = require('../server/vod/media-tools');
    const thumbService = require('../server/thumbnails/thumbnail-service');
    const vodStorage = require('../server/vod/vod-storage');
    const worker = require('../server/jobs/worker');
    require('../server/jobs/types');
    await vodStorage.tierConfig.init(vodStorage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    const { finalizeVod } = require('../server/vod/finalize');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-rec-pending' });
    thumbService.generateVodThumbnail = async () => null;
    tools.remuxForSeekingDetailed = async () => ({ ok: true, seconds: 30, error: null });
    tools.probeDuration = async () => ({ ok: true, seconds: 30, format: {}, streams: [], error: null });
    tools.remuxForSeeking = async () => true;
    tools.probeVodInfo = async () => ({ duration: 30 });

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    app.use('/api/v1/:app/clips', require('../server/vod/clips-routes'));
    app.use('/api/v1/:app/recordings', require('../server/vod/recordings').router);
    app.use('/o', require('../server/objects/routes').publicRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body) => {
        const headers = { authorization: 'Bearer live-key-rec-pending' };
        if (body && !(body instanceof FormData)) headers['content-type'] = 'application/json';
        const r = await fetch(api + p, { method, headers, body: body && !(body instanceof FormData) ? JSON.stringify(body) : body, redirect: 'manual' });
        return { status: r.status, retryAfter: r.headers.get('retry-after'), body: await r.json().catch(() => null) };
    };
    const get = async (p) => {
        const r = await fetch(api + p, { redirect: 'manual' });
        return { status: r.status, text: Buffer.from(await r.arrayBuffer()) };
    };
    const cmafJobs = async () => (await db.all("SELECT object_id, status FROM media_jobs WHERE job_type = 'object.cmaf'"));
    const cutsOf = async (objectId) => (await db.all("SELECT id, status, idempotency_key FROM media_jobs WHERE job_type = 'object.cmaf' AND object_id = ? ORDER BY id", [objectId]));

    const row = (seq, start, end) => ({ seq, name: timeline.segmentName(seq), start_ms: start, end_ms: end, keyframe_ms: seq > 0 ? start : null,
        key: `x/source/${timeline.segmentName(seq)}`, local_path: null, durable_provider: null, packed_object_id: null, byte_offset: null,
        byte_length: 1000, sha256: String(Math.abs(seq) % 10).repeat(64), durability: 'local', init_name: null });
    const cut = async (part, rows) => {
        const obj = await model.getObject(part.objectId);
        await timeline.replace(obj.id, 'source', rows.map((s) => {
            const p = timeline.localPathFor(obj, 'source', s.name, 'v1');
            fs.mkdirSync(path.dirname(p), { recursive: true });
            part.bytes[s.name] = Buffer.from(`${part.title}:${s.name}`);
            fs.writeFileSync(p, part.bytes[s.name]);
            return { ...s, local_path: p, byte_length: part.bytes[s.name].length };
        }));
    };

    // Three finished 30 s parts of stream 4810, each with a verified local copy; only part 1 is cut (an old stream whose
    // later parts were never cut, as a cold recording is).
    const parts = [];
    for (const title of ['RIVER WATCH (Part 1)', 'RIVER WATCH (Part 2)', 'RIVER WATCH (Part 3)']) {
        const r = await call('POST', '/api/v1/live/vods', { title, user_id: 7, stream_id: 4810 });
        assert.strictEqual(r.status, 201);
        const f = new FormData();
        f.append('chunk', new Blob([Buffer.alloc(40000, 1)], { type: 'video/webm' }), 'a.webm');
        await call('POST', `/api/v1/live/vods/${r.body.id}/chunks`, f);
        const objectId = (await finalizeVod(r.body.id)).object_id;
        await db.run("UPDATE media_locations SET state = 'present', verified_at = ov_now() WHERE object_id = ?", [objectId]);
        parts.push({ id: r.body.id, objectId, title, bytes: {} });
    }
    const [p1, p2, p3] = parts;
    await cut(p1, [row(0, 0, 0), row(1, 0, 4000), row(2, 4000, 8000), row(3, 8000, 10000)]);
    let r = await call('PUT', '/api/v1/live/recordings/stream:4810', { parts: [p1.id, p2.id, p3.id] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const rec = r.body;
    assert.deepStrictEqual(rec.parts.map((x) => [x.vod_id, x.start_ms, x.duration_ms]), [[p1.id, 0, 10000], [p2.id, 10000, 30000], [p3.id, 40000, 30000]]);
    // Finalize queued each part's cut; these parts were never cut (as an old stream's were not), so no job is left.
    await db.run("DELETE FROM media_jobs WHERE job_type = 'object.cmaf'");
    // An unlisted recording: its clip is unlisted at most.
    assert.strictEqual((await call('PUT', `/api/v1/live/vods/${p1.id}`, { visibility: 'unlisted' })).status, 200);

    // ── across the join of parts 1 and 2: pending, and only part 2 is recovered ──
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 8, end_s: 13, recording_time: true, title: 'Splash', visibility: 'public' });
    assert.strictEqual(r.status, 202, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.status, r.body.pending, r.body.code, r.body.recovering], ['processing', true, 'media.recording.pending', [p2.id]]);
    assert.match(r.body.job_id, /^mjob_/);
    const clipId = r.body.id, jobId = r.body.job_id;
    const queued = (await cmafJobs()).map((j) => j.object_id);
    assert.deepStrictEqual(queued, [p2.objectId], 'only the part the window touches is cut: not part 3, not part 1');
    let clip = await db.getClipById(clipId);
    assert.deepStrictEqual([clip.status, clip.vod_id, clip.recording_object_id, clip.visibility], ['processing', p1.id, rec.id, 'unlisted'],
        'on the first part, over the recording, never more visible than it');
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 8, end_s: 13, recording_time: true });
    assert.deepStrictEqual([r.status, r.body.id, r.body.deduplicated, r.body.job_id], [200, clipId, true, jobId], 'a repeat follows the same job');
    console.log('✅ a clip across unready parts is pending with a job, and only its touched part is recovered');

    // ── the job waits while part 2 is not cut, then makes the clip virtual ──
    let job = await worker.runNow(jobId);
    assert.deepStrictEqual([job.status, job.error_code], ['queued', 'media.recording.pending'], 'waiting, to be retried');
    assert.strictEqual((await db.getClipById(clipId)).status, 'processing');
    await cut(p2, [row(0, 0, 0), row(1, 0, 4000), row(2, 4000, 8000), row(3, 8000, 30000)]);   // as long as the part
    job = await worker.runNow(jobId);
    assert.strictEqual(job.status, 'succeeded', JSON.stringify(job));
    clip = await db.getClipById(clipId);
    assert.deepStrictEqual([clip.status, clip.storage_provider, Number(clip.end_time)], ['ready', 'timeline', 13]);
    assert.ok(!(await timeline.has(p3.objectId)), 'part 3 still has no timeline');
    const clipObj = clip.object_id;
    await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [clipObj]);   // to read its playlist unsigned
    const media = (await get(`/o/${clipObj}/source/index.m3u8`)).text.toString();
    assert.ok(media.includes('p1-000003.m4s') && media.includes('#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="p2-init.mp4"') && media.includes('p2-000001.m4s'), media);
    assert.ok(!media.includes('p2-000002.m4s'), 'only its window');
    assert.deepStrictEqual((await get(`/o/${clipObj}/source/p2-000001.m4s`)).text, p2.bytes['000001.m4s'], 'part 2\'s bytes as stored');
    assert.deepStrictEqual((await get(`/o/${clipObj}/source/p1-init.mp4`)).text, p1.bytes['init.mp4']);
    console.log('✅ the job waits for the part, then the clip plays across the join without the part outside it');

    // ── another person's clip of the same moment in recording time is their own; their repeat reuses it ──
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 8, end_s: 13, recording_time: true, user_id: 21 });
    assert.strictEqual(r.status, 201, `another person gets a clip of their own: ${JSON.stringify(r.body)}`);
    assert.notStrictEqual(r.body.id, clipId, 'not the app\'s clip');
    const theirClip = r.body.id;
    assert.deepStrictEqual([String((await db.getClipById(theirClip)).user_id), (await db.getClipById(theirClip)).recording_object_id], ['21', rec.id]);
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 8, end_s: 13, recording_time: true, user_id: 21 });
    assert.deepStrictEqual([r.status, r.body.id, r.body.deduplicated], [200, theirClip, true], 'their repeat is their own clip');
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 8, end_s: 13, recording_time: true });
    assert.deepStrictEqual([r.status, r.body.id, r.body.deduplicated], [200, clipId, true], 'the app\'s repeat is still the app\'s clip');
    console.log('✅ a clip of the same moment in recording time is reused only by the one who made it');

    // ── a touched part with no verified copy: 409, nothing queued ──
    await db.run('UPDATE media_locations SET verified_at = NULL WHERE object_id = ?', [p3.objectId]);
    const n = (await cmafJobs()).length;
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 38, end_s: 42, recording_time: true });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'media.recording.not_ready'], JSON.stringify(r.body));
    assert.strictEqual((await cmafJobs()).length, n, 'no cut of an unverified part');

    // ── a touched part whose earlier cut failed is cut afresh; only that fresh cut failing fails the clip ──
    // Part 3's cut was queued before and failed (a transient failure): the clip is not failed by it.
    await db.run('UPDATE media_locations SET verified_at = ov_now() WHERE object_id = ?', [p3.objectId]);
    await require('../server/objects/timeline-queue').queueCmaf('live', p3.objectId);
    await db.run("UPDATE media_jobs SET status = 'failed' WHERE object_id = ? AND job_type = 'object.cmaf'", [p3.objectId]);
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 38, end_s: 42, recording_time: true });
    assert.deepStrictEqual([r.status, r.body.recovering], [202, [p3.id]], JSON.stringify(r.body));
    const failingJob = r.body.job_id;
    let p3cuts = await cutsOf(p3.objectId);
    assert.deepStrictEqual(p3cuts.map((c) => [c.status, c.idempotency_key.endsWith(`:retry:${failingJob}`)]), [['failed', false], ['queued', true]],
        'a fresh cut keyed on the clip\'s job, not the failed one replayed');
    job = await worker.runNow(failingJob);
    assert.deepStrictEqual([job.status, job.error_code], ['queued', 'media.recording.pending'], 'it waits for the fresh cut');
    assert.strictEqual((await db.getClipById(r.body.id)).status, 'processing');
    assert.strictEqual((await cutsOf(p3.objectId)).length, 2, 'a repeat follows the same fresh cut');
    await db.run('UPDATE media_jobs SET status = \'failed\' WHERE id = ?', [p3cuts[1].id]);
    job = await worker.runNow(failingJob);
    assert.deepStrictEqual([job.status, job.error_code], ['failed', 'media.recording.unavailable']);
    assert.strictEqual((await db.getClipById(r.body.id)).status, 'failed');
    await require('../server/vod/clip-jobs').sweep();
    assert.strictEqual((await db.getClipById(r.body.id)).status, 'failed', 'a clip its job gave up on is left for a re-cut, not swept');
    console.log('✅ an unverified part is still 409; a part whose earlier cut failed is cut afresh, and only that cut failing fails the clip');

    // ── a re-cut keeps a recording clip in recording time ──
    // The failed clip (38-42 s of the recording, over parts 2 and 3) is retried as a recording clip: pending again on
    // its parts, its window unchanged, never a cut of its first part's file at recording times.
    // Part 3's cuts both failed and stay in the queue: the re-cut cuts it afresh again, so the user can recover the clip.
    const failedId = r.body.id;
    r = await call('POST', `/api/v1/live/clips/${failedId}/recut`, {});
    assert.deepStrictEqual([r.status, r.body.pending, r.body.code, r.body.recovering], [202, true, 'media.recording.pending', [p3.id]], JSON.stringify(r.body));
    p3cuts = await cutsOf(p3.objectId);
    assert.deepStrictEqual(p3cuts.map((c) => [c.status, c.idempotency_key.endsWith(`:retry:${r.body.job_id}`)]), [['failed', false], ['failed', false], ['queued', true]],
        'the re-cut queues a fresh cut of part 3');
    job = await worker.runNow(r.body.job_id);
    assert.deepStrictEqual([job.status, job.error_code], ['queued', 'media.recording.pending'], 'the re-cut waits for it, it is not failed by the old cuts');
    const recutJob = await db.get('SELECT params FROM media_jobs WHERE id = ?', [r.body.job_id]);
    assert.strictEqual(JSON.parse(recutJob.params).reason, 'recording', 'the re-cut waits for the parts, it does not cut part 1');
    clip = await db.getClipById(failedId);
    assert.deepStrictEqual([clip.status, Number(clip.start_time), Number(clip.end_time)], ['processing', 38, 42]);
    // A virtual recording clip re-cut keeps its whole window (8-13 s across the join), not part 1's share of it.
    r = await call('POST', `/api/v1/live/clips/${clipId}/recut`, {});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    clip = await db.getClipById(clipId);
    assert.deepStrictEqual([clip.status, clip.storage_provider, Number(clip.start_time), Number(clip.end_time)], ['ready', 'timeline', 8, 13]);
    console.log('✅ a re-cut of a recording clip stays in recording time');

    // ── a restart: a pending clip whose job still waits stays pending; one whose job is gone is failed ──
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 28, end_s: 50, recording_time: true });
    assert.strictEqual(r.status, 202, JSON.stringify(r.body));
    const orphanId = r.body.id;
    const queue = require('../server/jobs/queue');
    await queue.cancel(r.body.job_id, { by: 'test' });
    // A queue at its cap (429 from the clips lane): a new clip is not made and a re-cut leaves the clip as it was, so no
    // clip is left processing with no job to follow it (a repeat would be answered with it until a restart).
    for (let i = 0; i < queue.MAX_ACTIVE_PER_TENANT; i++) {
        await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, request_hash, params, max_attempts) VALUES (?, 'live', 'clip.cut', 'queued', ?, ?, 4)`,
            [`mjob_filler${i}`, `filler${i}`, JSON.stringify({ clip_id: 0, reason: 'cut' })]);
    }
    const refused = (x) => [x.status, x.body && x.body.code, x.retryAfter];
    const clipsNow = async () => Number((await db.get("SELECT COUNT(*) AS n FROM clips WHERE app_id = 'live'")).n);
    const before = await clipsNow();
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 5, end_s: 45, recording_time: true });
    assert.deepStrictEqual(refused(r), [429, 'media.job.too_many', '60'], JSON.stringify(r.body));
    r = await call('POST', '/api/v1/live/clips', { vod_id: p2.id, start_s: 18, end_s: 26, materialize: 1 });   // a VOD clip, cut from its file (no near repeat of a clip above)
    assert.deepStrictEqual(refused(r), [429, 'media.job.too_many', '60'], JSON.stringify(r.body));
    assert.strictEqual(await clipsNow(), before, 'a refused clip is not made');
    assert.strictEqual(await db.get("SELECT id FROM media_objects WHERE kind = 'clip' AND lifecycle_status NOT IN ('deleted', 'purged') AND legacy_ref NOT IN (SELECT 'legacy:' || app_id || ':clip:' || id FROM clips)"), undefined,
        'nor its object');
    const failedClip = async (fields) => (await db.createClip({ app_id: 'live', vod_id: p2.id, stream_id: 4810, user_id: 7, title: 'Refused', file_path: '',
        visibility: 'unlisted', status: 'failed', ...fields })).lastInsertRowid;
    const failedRec = await failedClip({ vod_id: p1.id, recording_object_id: rec.id, start_time: 36, end_time: 45, duration_seconds: 9 });
    const failedVod = await failedClip({ vod_id: p3.id, start_time: 2, end_time: 6, duration_seconds: 4 });   // part 3 has no timeline: a cut
    await db.run("UPDATE clips SET cut_error = 'old', cut_attempts = 2, cut_next_at = '2026-01-01 00:00:00' WHERE id IN (?, ?)", [failedRec, failedVod]);
    for (const id of [failedRec, failedVod]) {
        r = await call('POST', `/api/v1/live/clips/${id}/recut`, {});
        assert.deepStrictEqual(refused(r), [429, 'media.job.too_many', '60'], JSON.stringify(r.body));
        const c = await db.getClipById(id);
        assert.deepStrictEqual([c.status, c.cut_error, Number(c.cut_attempts), String(c.cut_next_at).slice(0, 10)], ['failed', 'old', 2, '2026-01-01'], 'a refused re-cut leaves it as it was');
        assert.strictEqual((await model.getObject((await db.get('SELECT id FROM media_objects WHERE legacy_ref = ?', [`legacy:live:clip:${id}`])).id)).lifecycle_status, 'failed');
    }
    await db.run('DELETE FROM clips WHERE id IN (?, ?)', [failedRec, failedVod]);
    await db.run("DELETE FROM media_jobs WHERE id LIKE 'mjob_filler%'");
    console.log('✅ a refused cut job is 429: no clip is made, and a re-cut leaves the clip as it was');
    // A pending clip the release before this one left with no job (its job refused): a restart fails it, the sweep retries it.
    const jobless = { id: (await db.createClip({ app_id: 'live', vod_id: p1.id, recording_object_id: rec.id, stream_id: 4810, user_id: 7, title: 'Jobless',
        file_path: '', start_time: 5, end_time: 45, duration_seconds: 40, visibility: 'unlisted', status: 'processing' })).lastInsertRowid };
    await require('../server/vod/clip-jobs').start();
    assert.strictEqual((await db.getClipById(failedId)).status, 'processing', 'its job still waits for the parts');
    assert.strictEqual((await db.getClipById(orphanId)).status, 'failed', 'nothing waits for it any more: it is not pending forever');
    assert.strictEqual((await db.getClipById(jobless.id)).status, 'failed');
    assert.strictEqual(Number((await db.getClipById(orphanId)).cut_attempts || 0), 0);
    console.log('✅ a restart keeps a waiting recording clip pending and fails one whose job was cancelled');

    // ── the retry sweep retries a failed recording clip over the recording, never as a clip of its first part ──
    // 5-45 s covers parts 1, 2 and 3; part 3 is not cut. As part 1's clip it would turn virtual over part 1's 0-10 s and
    // be "ready" at 5-10 s, or have part 1's file cut at recording times.
    const cutter = require('../server/vod/clip-cutter');
    const cutFile = cutter.cutClipFile;
    const cutCalls = [];
    cutter.cutClipFile = async (a) => { cutCalls.push(a); return { ok: false, error: 'not in this test' }; };
    await require('../server/vod/clip-jobs').sweep();
    cutter.cutClipFile = cutFile;
    assert.deepStrictEqual(cutCalls, [], 'part 1\'s file is never cut at recording times');
    clip = await db.getClipById(jobless.id);
    assert.deepStrictEqual([clip.status, Number(clip.start_time), Number(clip.end_time)], ['processing', 5, 45], 'pending again, its whole window');
    // The clip a restart failed after its job was cancelled is retried as well, not left failed for having a job row.
    clip = await db.getClipById(orphanId);
    assert.deepStrictEqual([clip.status, Number(clip.cut_attempts)], ['processing', 1], 'a restart-failed clip with a cancelled job is pending again, one attempt spent');
    const orphanJob = await require('../server/vod/clip-jobs').activeCut('live', orphanId);
    assert.ok(orphanJob, 'a new clip.cut job follows it');
    assert.strictEqual(JSON.parse((await db.get('SELECT params FROM media_jobs WHERE id = ?', [orphanJob.id])).params).reason, 'recording');
    const sweptJob = await require('../server/vod/clip-jobs').activeCut('live', jobless.id);
    assert.ok(sweptJob, 'a clip.cut job follows it');
    assert.strictEqual(JSON.parse((await db.get('SELECT params FROM media_jobs WHERE id = ?', [sweptJob.id])).params).reason, 'recording');
    // Part 3's cut the re-cut queued failed as well before the swept job ran: the swept job (no route queued anything for
    // it) cuts part 3 afresh too, instead of failing on that cut.
    await db.run("UPDATE media_jobs SET status = 'failed' WHERE job_type = 'object.cmaf' AND object_id = ? AND status = 'queued'", [p3.objectId]);
    job = await worker.runNow(sweptJob.id);
    assert.deepStrictEqual([job.status, job.error_code], ['queued', 'media.recording.pending'], 'it waits for part 3');
    assert.deepStrictEqual((await cutsOf(p3.objectId)).filter((c) => c.status === 'queued').map((c) => c.idempotency_key.endsWith(`:retry:${sweptJob.id}`)), [true],
        'the sweep\'s retry queues a fresh cut of part 3, keyed on its job');
    await cut(p3, [row(0, 0, 0), row(1, 0, 15000), row(2, 15000, 30000)]);
    job = await worker.runNow(sweptJob.id);
    assert.strictEqual(job.status, 'succeeded', JSON.stringify(job));
    clip = await db.getClipById(jobless.id);
    assert.deepStrictEqual([clip.status, clip.storage_provider, Number(clip.start_time), Number(clip.end_time)], ['ready', 'timeline', 5, 45]);
    job = await worker.runNow(orphanJob.id);
    assert.strictEqual(job.status, 'succeeded', JSON.stringify(job));
    assert.strictEqual((await db.getClipById(orphanId)).status, 'ready');
    await require('../server/vod/clip-jobs').sweep();
    assert.strictEqual(await require('../server/vod/clip-jobs').activeCut('live', jobless.id), null, 'retried once, not on every sweep');
    console.log('✅ the retry sweep retries a failed recording clip over the recording\'s parts');

    // ── a trim of a recording clip stays in recording time ──
    // 8-13 s across the join, narrowed to 1-4 s of it: 9-12 s of the recording, not part 1's share of it (9-10 s).
    r = await call('POST', `/api/v1/live/clips/${clipId}/trim`, { start_s: 1, end_s: 4 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    clip = await db.getClipById(clipId);
    assert.deepStrictEqual([clip.status, clip.storage_provider, Number(clip.start_time), Number(clip.end_time), Number(clip.duration_seconds)], ['ready', 'timeline', 9, 12, 3]);
    const trimmed = (await get(`/o/${clipObj}/source/index.m3u8`)).text.toString();
    assert.ok(trimmed.includes('p1-000003.m4s') && trimmed.includes('p2-000001.m4s'), trimmed);
    console.log('✅ a trim of a recording clip stays in recording time');

    // ── two waiters at once after a failed cut: one fresh cut, not two ──
    await timeline.removeObject(p3.objectId);
    await db.run("UPDATE media_jobs SET status = 'failed' WHERE job_type = 'object.cmaf' AND object_id = ? AND status IN ('queued', 'running', 'succeeded')", [p3.objectId]);
    const qc = require('../server/objects/timeline-queue').queueCmaf;
    const [a, b] = await Promise.all([qc('live', p3.objectId, { retryTag: 'mjob_twice' }), qc('live', p3.objectId, { retryTag: 'mjob_twice' })]);
    assert.ok(a && a === b, `${a} ${b}`);
    assert.strictEqual((await cutsOf(p3.objectId)).filter((c) => c.status === 'queued').length, 1);
    console.log('✅ two waiters at once after a failed cut queue one fresh cut');

    server.close();
    console.log('recording-clip-pending: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
