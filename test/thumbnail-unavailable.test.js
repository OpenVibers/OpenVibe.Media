'use strict';
// thumbnail.regenerate on a recording with nothing to take a frame from: the five jobs that failed on
// production (2026-09-23 21:36:41, generate_failed) were Live asking for thumbnails of zero-byte VODs
// (health zero_byte, quarantined). Media ran ffmpeg on the empty files and answered 500. Now such a
// request fails at once as media_unavailable (permanent) and the v1 route answers 404, whether the
// health scan already marked the VOD or the file is simply empty or gone.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-thumbfail-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_INVARIANT_SCAN_HOURS: '0',
    });

    const db = require('../server/db/database');
    const queue = require('../server/jobs/queue');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-thumbfail' });

    const V = process.env.VOD_PATH;
    const insVod = async (file, health) => Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
        VALUES ('live', 't', ?, 0, 1, 'public', ?) RETURNING id`, [file, health])).lastInsertRowid);
    fs.writeFileSync(path.join(V, 'zero-marked.mp4'), '');
    fs.writeFileSync(path.join(V, 'zero-unscanned.mp4'), '');
    const marked = await insVod(path.join(V, 'zero-marked.mp4'), 'zero_byte');          // as on production
    const unscanned = await insVod(path.join(V, 'zero-unscanned.mp4'), 'unknown');      // empty, not scanned yet
    const missing = await insVod(path.join(V, 'gone.mp4'), 'ok');                        // no file, not offloaded
    fs.writeFileSync(path.join(V, 'tiny.mp4'), Buffer.alloc(526, 1));
    const tiny = await insVod(path.join(V, 'tiny.mp4'), 'ok');                           // 526 bytes, health ok (VOD 1803)

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
    const server = app.listen(0, '127.0.0.1');
    const post = (p) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method: 'POST', headers: { Authorization: 'Bearer live-key-thumbfail', 'Content-Length': 0 } },
            (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b || '{}') })); });
        req.on('error', reject);
        req.end();
    });

    (async () => {
        await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
        for (const id of [marked, unscanned, missing]) {
            const t0 = Date.now();
            const r = await post(`/api/v1/live/thumbnails/vod/${id}`);
            assert.strictEqual(r.status, 404, `vod ${id}: ${JSON.stringify(r.body)}`);
            assert.strictEqual(r.body.error, 'Media file unavailable');
            assert.strictEqual(r.body.code, 'media.unavailable', 'a code the caller can keep the answer by (a day, like no_video)');
            assert.strictEqual(r.body.job_id, undefined, 'no source anywhere: checked before queuing, no job is made');
            assert.ok(Date.now() - t0 < 5000, 'refused before any ffmpeg run');
        }
        // A small but present source queues; the job marks it done with the reason (never retried).
        const tinyRes = await post(`/api/v1/live/thumbnails/vod/${tiny}`);
        assert.strictEqual(tinyRes.status, 404, `vod ${tiny}: ${JSON.stringify(tinyRes.body)}`);
        assert.ok(tinyRes.body.job_id, 'a present file is a source: the job is queued and finishes with the reason');
        assert.match(tinyRes.body.reason, /too small to hold a picture \(526 bytes\)/);
        assert.strictEqual((await queue.get(tinyRes.body.job_id)).status, 'succeeded');
        const tinySkip = queue.parseJson((await queue.get(tinyRes.body.job_id)).result, {});
        assert.strictEqual(tinySkip.source_id, tiny, 'the skip names the source that was unusable');
        assert.match(tinySkip.source_sig, new RegExp(`^${tiny}:file:526:\\d+:\\d+:\\d+$`), 'and the file identity that was checked');
        // An audio-only recording (a browser broadcast with no camera; VODs 5718 and 5721 on 2026-10-12) has no frame,
        // but it is not a failure any more: the job makes the streamer's avatar card and marks the row audio_only (R4).
        if (require('child_process').spawnSync('ffmpeg', ['-version']).status === 0) {
            const audio = path.join(V, 'audio-only.webm');
            const mk = require('child_process').spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libopus', audio]);
            assert.strictEqual(mk.status, 0, String(mk.stderr));
            const id = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
                VALUES ('live', 't', ?, ?, 1, 'public', 'ok') RETURNING id`, [audio, fs.statSync(audio).size])).lastInsertRowid);
            const r = await post(`/api/v1/live/thumbnails/vod/${id}`);
            assert.strictEqual(r.status, 200, JSON.stringify(r.body));
            assert.match(r.body.url, new RegExp(`^/t/vod-${id}-\\d+\\.jpg$`), 'the avatar card, not a 404');
            const job = await queue.get(r.body.job_id);
            assert.deepStrictEqual([job.status, job.error_code, job.attempts], ['succeeded', null, 1]);
            assert.strictEqual((await db.get('SELECT audio_only FROM vods WHERE id = ?', [id])).audio_only, true);
        } else console.log('audio-only case skipped (ffmpeg not found)');
        // A clip whose cut failed (clips 495-498 of VOD 6010, 2026-10-27): 404 at once, and no job is made for it.
        const jobsBefore = (await db.all('SELECT COUNT(*) AS n FROM media_jobs'))[0].n;
        await db.run("INSERT INTO clips (id, app_id, vod_id, title, status) OVERRIDING SYSTEM VALUE VALUES (495, 'live', ?, 'never cut', 'failed')", [missing]);
        const notCut = await post('/api/v1/live/thumbnails/clip/495');
        assert.deepStrictEqual([notCut.status, notCut.body.code], [404, 'media.clip_not_cut'], JSON.stringify(notCut.body));
        assert.strictEqual((await db.all('SELECT COUNT(*) AS n FROM media_jobs'))[0].n, jobsBefore, 'no job for a clip that was never cut');
        const notCutJob = await queue.enqueue({ appId: 'live', type: 'thumbnail.regenerate', params: { kind: 'clip', id: 495 }, maxAttempts: 1, createdBy: 'test' });
        await require('../server/jobs/worker').runNow(notCutJob.job.id);
        const ran = await queue.get(notCutJob.job.id);
        assert.strictEqual(ran.status, 'succeeded', 'a job that ran anyway is marked done');
        assert.strictEqual(queue.parseJson(ran.result, {}).reason, 'media_unavailable', 'with the reason');
        assert.deepStrictEqual([ran.attempts, ran.max_attempts], [1, 1], 'and never retried');
        // A recording whose data cannot be decoded where the frame is taken (VOD 6013, 2026-10-27): media_unavailable
        // (404) once its health scan flagged it for review; a recording not flagged still fails as retryable.
        if (require('child_process').spawnSync('ffmpeg', ['-version']).status === 0) {
            const full = path.join(V, 'full.webm');
            const mk = require('child_process').spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=4',
                '-c:v', 'libvpx-vp9', '-b:v', '400k', full]);
            assert.strictEqual(mk.status, 0, String(mk.stderr));
            const damaged = path.join(V, 'damaged.webm');
            fs.writeFileSync(damaged, fs.readFileSync(full).subarray(0, 1500));   // the header and a broken first frame
            const insDamaged = async (health) => Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
                VALUES ('live', 't', ?, 1500, 1, 'public', ?) RETURNING id`, [damaged, health])).lastInsertRowid);
            const flagged = await post(`/api/v1/live/thumbnails/vod/${await insDamaged('needs_review')}`);
            assert.strictEqual(flagged.status, 404, JSON.stringify(flagged.body));
            assert.strictEqual(flagged.body.code, 'media.unavailable');
            assert.strictEqual(queue.parseJson((await queue.get(flagged.body.job_id)).result, {}).reason, 'media_unavailable');
            const unflagged = await post(`/api/v1/live/thumbnails/vod/${await insDamaged('ok')}`);
            assert.strictEqual(unflagged.status, 500, JSON.stringify(unflagged.body));
            assert.strictEqual((await queue.get(unflagged.body.job_id)).error_code, 'generate_failed');
            await db.run("DELETE FROM media_jobs WHERE error_code = 'generate_failed'");   // the check below is about the others
            // A missing original with a healthy sibling part: preflight and the job use that same resolved source.
            const missingOriginal = await insVod(path.join(V, 'missing-original.webm'), 'missing_file');
            const healthySibling = await insVod(full, 'ok');
            await db.run('UPDATE vods SET file_size = ? WHERE id = ?', [fs.statSync(full).size, healthySibling]);
            const model = require('../server/objects/model');
            const recId = await model.createObject({ app_id: 'live', kind: 'asset' });
            await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?, 'live', 'thumb-part-fixture')", [recId]);
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 1, ?, 0, 0)', [recId, missingOriginal]);
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 2, ?, 0, 0)', [recId, healthySibling]);
            const siblingRes = await post(`/api/v1/live/thumbnails/vod/${missingOriginal}`);
            assert.strictEqual(siblingRes.status, 200, JSON.stringify(siblingRes.body));
            assert.ok(siblingRes.body.job_id, 'the healthy sibling is a source');
            assert.strictEqual((await queue.get(siblingRes.body.job_id)).status, 'succeeded', 'the job opens the resolved sibling');
        } else console.log('damaged-recording case skipped (ffmpeg not found)');
        // A missing R2 recording falls back to a healthy local sibling part before the remote row is taken as present.
        {
            const thumbJob = require('../server/jobs/thumbnail');
            const r2Missing = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status, storage_provider, storage_key)
                VALUES ('live', 't', ?, 5000, 1, 'public', 'missing_file', 'r2', 'vods/r2-gone.webm') RETURNING id`, [path.join(V, 'r2-gone.webm')])).lastInsertRowid);
            const r2SiblingFile = path.join(V, 'r2-sibling.webm');
            fs.writeFileSync(r2SiblingFile, Buffer.alloc(2048, 2));
            const r2Sibling = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
                VALUES ('live', 't', ?, ?, 1, 'public', 'ok') RETURNING id`, [r2SiblingFile, fs.statSync(r2SiblingFile).size])).lastInsertRowid);
            const r2Rec = await require('../server/objects/model').createObject({ app_id: 'live', kind: 'asset' });
            await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?, 'live', 'thumb-r2-part-fixture')", [r2Rec]);
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 1, ?, 0, 0)', [r2Rec, r2Missing]);
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 2, ?, 0, 0)', [r2Rec, r2Sibling]);
            const r2Check = await thumbJob.checkSource('live', 'vod', r2Missing);
            assert.strictEqual(r2Check.ok, true, 'a missing R2 recording falls back to its healthy sibling');
            assert.strictEqual(r2Check.source.kind, 'file');
            assert.strictEqual(r2Check.source.value, r2SiblingFile, 'the sibling file is the resolved source');
            // A tiny original does not win over a healthy sibling either.
            const tinyOrigFile = path.join(V, 'tiny-original-sibling-case.webm');
            fs.writeFileSync(tinyOrigFile, Buffer.alloc(526, 4));
            const tinyOrig = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
                VALUES ('live', 't', ?, 526, 1, 'public', 'ok') RETURNING id`, [tinyOrigFile])).lastInsertRowid);
            const bigSibFile = path.join(V, 'tiny-original-healthy-sibling.webm');
            fs.writeFileSync(bigSibFile, Buffer.alloc(2048, 5));
            const bigSib = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
                VALUES ('live', 't', ?, ?, 1, 'public', 'ok') RETURNING id`, [bigSibFile, fs.statSync(bigSibFile).size])).lastInsertRowid);
            const rec2 = await require('../server/objects/model').createObject({ app_id: 'live', kind: 'asset' });
            await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?, 'live', 'thumb-tiny-sibling-part-fixture')", [rec2]);
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 1, ?, 0, 0)', [rec2, tinyOrig]);
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 2, ?, 0, 0)', [rec2, bigSib]);
            const tinyPick = await thumbJob.checkSource('live', 'vod', tinyOrig);
            assert.strictEqual(tinyPick.ok, true);
            assert.strictEqual(tinyPick.source.value, bigSibFile, 'the healthy sibling beats the tiny original');
            assert.strictEqual(tinyPick.sourceId, bigSib, 'and its row is the picked source');
            // A healthy local sibling whose row size metadata is stale small is still judged by the bytes actually on disk,
            // and the missing original is not marked zero-byte for it.
            const staleOrigFile = path.join(V, 'stale-size-original-gone.webm');
            const staleOrig = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
                VALUES ('live', 't', ?, 5000, 1, 'public', 'missing_file') RETURNING id`, [staleOrigFile])).lastInsertRowid);
            const staleSibFile = path.join(V, 'stale-size-healthy-sibling.webm');
            fs.writeFileSync(staleSibFile, Buffer.alloc(2048, 6));
            const staleSib = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
                VALUES ('live', 't', ?, 100, 1, 'public', 'ok') RETURNING id`, [staleSibFile])).lastInsertRowid);
            const rec3 = await require('../server/objects/model').createObject({ app_id: 'live', kind: 'asset' });
            await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?, 'live', 'thumb-stale-size-part-fixture')", [rec3]);
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 1, ?, 0, 0)', [rec3, staleOrig]);
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 2, ?, 0, 0)', [rec3, staleSib]);
            const thumbs = require('../server/thumbnails/thumbnail-service');
            const realHas = thumbs.hasVideoStream, realGen = thumbs.generateVodThumbnail;
            try {
                thumbs.hasVideoStream = async () => true;
                thumbs.generateVodThumbnail = async (id) => { await db.run('UPDATE vods SET thumbnail_url = ? WHERE id = ?', [`/t/vod-${id}-1.jpg`, id]); return `/t/vod-${id}-1.jpg`; };
                const staleRes = await post(`/api/v1/live/thumbnails/vod/${staleOrig}`);
                assert.strictEqual(staleRes.status, 200, JSON.stringify(staleRes.body));
                assert.strictEqual(staleRes.body.url, `/t/vod-${staleOrig}-1.jpg`, 'the healthy sibling file is the source despite stale metadata');
                assert.strictEqual((await db.get('SELECT health_status FROM vods WHERE id = ?', [staleOrig])).health_status, 'missing_file', 'the original is not marked empty for the sibling');
            } finally {
                thumbs.hasVideoStream = realHas;
                thumbs.generateVodThumbnail = realGen;
            }
            // Replacing a failed source with a different file of the same length is still a new source for the skip fingerprint.
            const hopFile = path.join(V, 'same-length-source.webm');
            fs.writeFileSync(hopFile, Buffer.alloc(526, 9));
            const hop = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
                VALUES ('live', 't', ?, 526, 1, 'public', 'ok') RETURNING id`, [hopFile])).lastInsertRowid);
            const hopSig1 = (await thumbJob.checkSource('live', 'vod', hop)).sourceSig;
            await new Promise((r) => setTimeout(r, 10));
            fs.writeFileSync(hopFile, Buffer.alloc(526, 10));
            const hopSig2 = (await thumbJob.checkSource('live', 'vod', hop)).sourceSig;
            assert.notStrictEqual(hopSig2, hopSig1, 'a same-length replacement changes the source identity');
            const hopSkip = { status: 'succeeded', result: { skipped: true, reason: 'media_unavailable', source_id: hop, source_sig: hopSig1 } };
            assert.strictEqual(thumbJob.dueAt(hopSkip, hop, hopSig2), 0, 'a same-length replacement clears the old skip');
            // A remote object's identity includes its provider ETag/version; a same-key, same-size replacement is new.
            const storage = require('../server/vod/vod-storage');
            const realResolve = storage.resolveMediaSource, realHead = storage.headObject;
            try {
                const remoteRowId = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status, storage_provider, storage_key)
                    VALUES ('live', 't', ?, 2048, 1, 'public', 'ok', 'r2', 'vods/remote-etag.webm') RETURNING id`, [path.join(V, 'remote-etag-gone.webm')])).lastInsertRowid);
                storage.resolveMediaSource = async () => ({ kind: 'url', value: 'https://r2.example/vods/remote-etag.webm?sig=1', provider: 'r2' });
                storage.headObject = async () => ({ size: 2048, etag: '"v1"' });
                const remSig1 = (await thumbJob.checkSource('live', 'vod', remoteRowId)).sourceSig;
                storage.headObject = async () => ({ size: 2048, etag: '"v2"' });
                const remSig2 = (await thumbJob.checkSource('live', 'vod', remoteRowId)).sourceSig;
                assert.match(String(remSig1), /"v1":2048/, 'the remote fingerprint carries the ETag and size');
                assert.notStrictEqual(remSig2, remSig1, 'a same-size remote replacement changes the ETag identity');
                const remSkip = { status: 'succeeded', result: { skipped: true, reason: 'media_unavailable', source_id: remoteRowId, source_sig: remSig1 } };
                assert.strictEqual(thumbJob.dueAt(remSkip, remoteRowId, remSig2), 0, 'a remote ETag replacement clears the old skip');
                storage.headObject = async () => { throw new Error('HEAD temporarily down'); };
                const remUnknown = (await thumbJob.checkSource('live', 'vod', remoteRowId)).sourceSig;
                assert.match(String(remUnknown), /:unknown$/, 'a failed HEAD gives an unknown generation');
                const unknownDelay = thumbJob.dueAt(remSkip, remoteRowId, remUnknown);
                assert.ok(Number.isFinite(unknownDelay) && unknownDelay > 0, 'a transient HEAD failure is not a new generation and never terminal');
                const unknownSkip = { status: 'succeeded', result: { skipped: true, reason: 'media_unavailable', source_id: remoteRowId, source_sig: remUnknown } };
                const recoveredDelay = thumbJob.dueAt(unknownSkip, remoteRowId, remSig1);
                assert.ok(Number.isFinite(recoveredDelay) && recoveredDelay > 0, 'a skipped unknown source is revalidated later, so new bytes can still be used');
                // Repeated unknown-provenance failures must not exhaust the terminal retry budget.
                for (let i = 0; i < 3; i++) {
                    await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params, result, error_code, error, attempts, max_attempts)
                        VALUES (?, 'live', 'thumbnail.regenerate', 'failed', ?, ?, 'generate_failed', 'Failed to generate thumbnail', 1, 1)`,
                        [`mjob_test_unknown_${i}`, JSON.stringify({ kind: 'vod', id: remoteRowId }), JSON.stringify({ source_sig: remUnknown })]);
                }
                assert.strictEqual(await thumbJob.failedBefore('live', 'vod', remoteRowId, remUnknown), 0, 'unknown versions never count toward give-up');
                assert.strictEqual(await thumbJob.failedBefore('live', 'vod', remoteRowId, remSig1), 0, 'and never exhaust a verified replacement');
                await db.run("DELETE FROM media_jobs WHERE id LIKE 'mjob_test_unknown_%'");
            } finally { storage.resolveMediaSource = realResolve; storage.headObject = realHead; }
        }
        // A presign/storage failure is temporary: the job fails retryably (not a permanent skip), and succeeds once storage answers.
        {
            const storage = require('../server/vod/vod-storage');
            const thumbs = require('../server/thumbnails/thumbnail-service');
            const realResolve = storage.resolveMediaSource, realHas = thumbs.hasVideoStream, realGen = thumbs.generateVodThumbnail;
            const remoteId = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status, storage_provider, storage_key)
                VALUES ('live', 't', ?, 4096, 1, 'public', 'ok', 'r2', 'vods/storage-retry.webm') RETURNING id`, [path.join(V, 'storage-retry-gone.webm')])).lastInsertRowid);
            try {
                storage.resolveMediaSource = async () => null;
                const r1 = await post(`/api/v1/live/thumbnails/vod/${remoteId}`);
                assert.strictEqual(r1.status, 503, JSON.stringify(r1.body));
                const j1 = await queue.get(r1.body.job_id);
                assert.deepStrictEqual([j1.status, j1.error_code], ['failed', 'storage_unavailable'], 'a storage failure is retryable, not a permanent skip');
                assert.ok(Number.isFinite(require('../server/jobs/thumbnail').dueAt(j1)), 'backfill will try again later');
                const recovered = path.join(V, 'storage-recovered.webm');
                fs.writeFileSync(recovered, Buffer.alloc(4096, 7));
                storage.resolveMediaSource = async () => ({ kind: 'file', value: recovered });
                thumbs.hasVideoStream = async () => true;
                thumbs.generateVodThumbnail = async (id) => { await db.run('UPDATE vods SET thumbnail_url = ? WHERE id = ?', [`/t/vod-${id}-1.jpg`, id]); return `/t/vod-${id}-1.jpg`; };
                const r2 = await post(`/api/v1/live/thumbnails/vod/${remoteId}`);
                assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
                assert.strictEqual(r2.body.url, `/t/vod-${remoteId}-1.jpg`, 'once storage recovers, the retry succeeds');
            } finally {
                storage.resolveMediaSource = realResolve;
                thumbs.hasVideoStream = realHas;
                thumbs.generateVodThumbnail = realGen;
            }
        }
        const markedRes = await post(`/api/v1/live/thumbnails/vod/${marked}`);
        assert.ok(/empty \(0 bytes\)/.test(markedRes.body.reason));
        assert.strictEqual((await db.all("SELECT COUNT(*) AS n FROM media_jobs WHERE error_code = 'generate_failed'"))[0].n, 0, 'none of them is a generate failure any more');
        // VOD 1803 for real (2026-11-02): 526 bytes, but on R2, so no local file to measure. The size the row recorded is
        // enough: media_unavailable (404) before any download or ffmpeg run.
        const remoteTiny = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status, storage_provider, storage_key)
            VALUES ('live', 't', ?, 526, 1, 'public', 'ok', 'r2', 'vods/tiny-remote.webm') RETURNING id`, [path.join(V, 'offloaded-away.webm')])).lastInsertRowid);
        const rt = await post(`/api/v1/live/thumbnails/vod/${remoteTiny}`);
        assert.strictEqual(rt.status, 404, JSON.stringify(rt.body));
        assert.match(rt.body.reason, /too small to hold a picture \(526 bytes\)/);
        // And it is rated empty, so no public list offers it (12-11: VOD 1803 was a channel's #1 most watched with no
        // picture); the owner's own list still has it.
        assert.strictEqual((await db.get('SELECT health_status FROM vods WHERE id = ?', [remoteTiny])).health_status, 'zero_byte');
        const pub = await db.listVods('live', { order: 'views', limit: 500 });
        assert.ok(!(pub.vods || pub).some((v) => Number(v.id) === remoteTiny), 'not in a public list');
        const own = await db.listVods('live', { order: 'views', limit: 500, include_private: true });
        assert.ok((own.vods || own).some((v) => Number(v.id) === remoteTiny), 'still in the owner\'s own list');
        // VOD 6030 (2026-11-02: 907 KB on B2, health ok, 47 failed jobs in two days): after three failed draws this week
        // the job stops trying and answers unavailable (404), which its callers keep for a long while.
        fs.writeFileSync(path.join(V, 'stubborn.webm'), Buffer.alloc(4096, 7));
        const stubborn = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
            VALUES ('live', 't', ?, 4096, 1, 'public', 'ok') RETURNING id`, [path.join(V, 'stubborn.webm')])).lastInsertRowid);
        const { failedBefore, GIVE_UP_AFTER, checkSource } = require('../server/jobs/thumbnail');
        const stubbornSig = (await checkSource('live', 'vod', stubborn)).sourceSig;
        for (let i = 0; i < GIVE_UP_AFTER; i++) {
            await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params, result, error_code, error, attempts, max_attempts)
                VALUES (?, 'live', 'thumbnail.regenerate', 'failed', ?, ?, 'generate_failed', 'Failed to generate thumbnail', 1, 1)`, [`mjob_test_stubborn_${i}`, JSON.stringify({ kind: 'vod', id: stubborn }), JSON.stringify({ source_sig: stubbornSig })]);
        }
        assert.strictEqual(await failedBefore('live', 'vod', stubborn), GIVE_UP_AFTER);
        assert.strictEqual(await failedBefore('live', 'vod', stubborn, stubbornSig), GIVE_UP_AFTER, 'the same generation counts its failures');
        assert.strictEqual(await failedBefore('live', 'vod', stubborn, stubbornSig + ':replacement'), 0, 'a replacement generation is not exhausted');
        assert.strictEqual(await failedBefore('live', 'vod', remoteTiny), 0, 'counted per recording');
        const t1 = Date.now();
        const gaveUp = await post(`/api/v1/live/thumbnails/vod/${stubborn}`);
        assert.strictEqual(gaveUp.status, 404, JSON.stringify(gaveUp.body));
        const gaveUpJob = await queue.get(gaveUp.body.job_id);
        assert.strictEqual(gaveUpJob.status, 'succeeded');
        assert.match(queue.parseJson(gaveUpJob.result, {}).message, /No frame could be drawn from this vod \(3 tries this week\)/);
        assert.ok(Date.now() - t1 < 5000, 'refused before any ffmpeg run');
        server.close();
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('✅ thumbnail.regenerate on an empty or missing recording, a clip never cut or a damaged recording under review: media_unavailable; on an audio-only one: an avatar card and 200');
        process.exit(0);
    })().catch((err) => { console.error(err); server.close(); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
