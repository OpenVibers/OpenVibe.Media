'use strict';
// The missing-picture backfill (server/jobs/thumbnail.js sweepMissing): a scheduled, due-based sweep of
// stored public VODs whose thumbnail is absent or whose file is gone. It queues the existing
// thumbnail.regenerate job for a small batch, does not retry one that is active or recently failed, and
// logs its count. The job it queues makes a real picture (checked with a 2-second test video), and a row
// that already has a thumbnail file is left alone.
//   node --import ./test/helpers/pg-preload.mjs test/thumbnail-backfill.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-thumb-backfill-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const jobs = require('../server/jobs/thumbnail');
    const THUMB_DIR = require('../server/thumbnails/thumbnail-service').THUMB_DIR;
    const AGE = Date.now() - 3600 * 1000;
    const oldIso = new Date(AGE).toISOString();

    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    const video = path.join(process.env.VOD_PATH, 'clip.mp4');
    const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
    if (hasFfmpeg) {
        const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video], { stdio: 'ignore' });
        assert.strictEqual(r.status, 0, 'the test video was made');
    } else {
        // No ffmpeg in CI still leaves the fixture a real source file (size/bytes only matter to the source check).
        fs.writeFileSync(video, Buffer.alloc(4096, 1));
    }

    async function insert({ title, thumb = null, file = video, audio = false, recording = false, isPublic = true, created_at = oldIso, health = 'ok', managed_stream_id = null }) {
        const id = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, duration_seconds, thumbnail_url, health_status,
                is_recording, is_public, visibility, audio_only, created_at, managed_stream_id)
            VALUES ('live', ?, ?, ?, 60, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [title, file, file && fs.existsSync(file) ? fs.statSync(file).size : 0, thumb, health,
            recording ? 1 : 0, isPublic ? 1 : 0, isPublic ? 'public' : 'private', audio ? 1 : 0, created_at, managed_stream_id])).lastInsertRowid);
        await model.sync('vod', id);
        return id;
    }

    // A picture file that is really there.
    fs.writeFileSync(path.join(THUMB_DIR, 'vod-present-1.jpg'), Buffer.from('not-a-real-jpeg-but-a-file'));
    // A picture that is there but black (its name carries its colour, 000000): a frame from a stream's black start.
    fs.writeFileSync(path.join(THUMB_DIR, 'vod-dark-1796485436700-000000.jpg'), Buffer.from('a-black-frame'));

    const noPicture = await insert({ title: 'no picture yet' });
    const lostFile = await insert({ title: 'picture file gone', thumb: '/t/vod-lost-file-1.jpg' });
    const present = await insert({ title: 'picture present', thumb: '/t/vod-present-1.jpg' });
    const audioOnly = await insert({ title: 'audio only', audio: true });
    const recording = await insert({ title: 'still recording', recording: true });
    const tooNew = await insert({ title: 'just finalized', created_at: new Date().toISOString() });
    const privateVod = await insert({ title: 'private', isPublic: false });
    const broken = await insert({ title: 'missing file', health: 'missing_file' });
    const dark = await insert({ title: 'black picture', thumb: '/t/vod-dark-1796485436700-000000.jpg' });

    // The newest recording per slot wins deterministically (same created_at: the newer id), and it says
    // when it has no frame to show, so Live's card can carry the flag instead of a 1×1 fallback.
    const olderSlotVod = await insert({ title: 'slot older', thumb: '/t/vod-present-1.jpg', managed_stream_id: 77 });
    const newestSlotVod = await insert({ title: 'slot newest audio', thumb: '/t/vod-present-1.jpg', audio: true, managed_stream_id: 77 });
    assert.ok(olderSlotVod < newestSlotVod);
    const thumb = (await db.latestVodThumbsByManagedStreams('live', [77]))[77];
    assert.deepStrictEqual(thumb, { vod_id: newestSlotVod, thumbnail_url: '/t/vod-present-1.jpg', audio_only: true, picture_dark: false },
        'latest-thumbs picks the newest row and carries audio_only for the card');

    assert.strictEqual(jobs.hasPicture({ thumbnail_url: '/t/vod-present-1.jpg' }), true, 'present file is a picture');
    assert.strictEqual(jobs.hasPicture({ thumbnail_url: '/t/vod-lost-file-1.jpg' }), false, 'a URL whose file is gone is not');

    // ── 1. A small, due batch: missing pictures only, not recordings/new/private/broken ones ──
    const now = Date.now();
    const first = await jobs.sweepMissing({ appId: 'live', now, limit: 10 });
    assert.deepStrictEqual(first, { missing: 4, queued: 4 }, 'no picture, lost file, audio-only, and the black picture (12-05)');
    const queued = (await db.all("SELECT params FROM media_jobs WHERE app_id = 'live' AND job_type = 'thumbnail.regenerate' ORDER BY id"))
        .map((r) => JSON.parse(r.params).id).sort((a, b) => a - b);
    assert.deepStrictEqual(queued, [noPicture, lostFile, audioOnly, dark].sort((a, b) => a - b),
        `only the missing ones were queued (saw ${JSON.stringify(queued)}; ${present}/${recording}/${tooNew}/${privateVod}/${broken} were skipped)`);

    // ── 2. Due based: an active job is not queued twice, and a failed one waits ──
    const again = await jobs.sweepMissing({ appId: 'live', now: now + 60 * 1000, limit: 10 });
    assert.deepStrictEqual(again, { missing: 4, queued: 0 }, 'active jobs are not queued again');
    // A black picture is redone once: after a finished regeneration it stays (that recording really is dark).
    assert.strictEqual(jobs.isBlackName('/t/vod-dark-1796485436700-000000.jpg'), true);
    assert.strictEqual(jobs.isBlackName('/t/vod-x-1796485436700-8a6b4c.jpg'), false);
    await db.run(`UPDATE media_jobs SET status = 'succeeded', created_at = ? WHERE job_type = 'thumbnail.regenerate' AND params = ?`,
        [new Date(now - 60 * 60 * 1000).toISOString(), JSON.stringify({ kind: 'vod', id: dark })]);
    await db.run(`UPDATE media_jobs SET status = 'failed', error_code = 'generate_failed', created_at = ? WHERE job_type = 'thumbnail.regenerate' AND params = ?`,
        [new Date(now - 60 * 60 * 1000).toISOString(), JSON.stringify({ kind: 'vod', id: noPicture })]);
    const third = await jobs.sweepMissing({ appId: 'live', now: now + 2 * 60 * 1000, limit: 10 });
    assert.strictEqual(third.queued, 0, 'a generate_failed attempt waits six hours');

    // ── 3. The queued job makes the picture: a real frame from the stored video ──
    if (hasFfmpeg) {
        const before = await db.get('SELECT thumbnail_url FROM vods WHERE id = ?', [lostFile]);
        assert.strictEqual(before.thumbnail_url, '/t/vod-lost-file-1.jpg');
        const out = await jobs.spec.run({ app_id: 'live', params: { kind: 'vod', id: lostFile } }, {});
        assert.match(out.url, /^\/t\/vod-\d+-\d+-[0-9a-f]{6}\.jpg$/);
        const after = await db.get('SELECT thumbnail_url FROM vods WHERE id = ?', [lostFile]);
        assert.strictEqual(after.thumbnail_url, out.url, 'the row names the new picture');
        assert.ok(fs.existsSync(path.join(THUMB_DIR, path.basename(out.url))), 'the file is there');
        assert.strictEqual(jobs.hasPicture(after), true, 'and the sweep no longer sees it as missing');
    } else {
        console.log('thumbnail-backfill: generation check skipped (ffmpeg not found)');
    }

    // A dark picture whose last job was skipped (media_unavailable, no frame drawn) is not a finished redraw: the
    // sweep checks its source again, so an unknown remote version gets its retry date and queues again.
    {
        fs.writeFileSync(path.join(THUMB_DIR, 'vod-dark-skipped-check-1796485436700-000000.jpg'), Buffer.from('a-black-frame'));
        const darkSkipped = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, duration_seconds, thumbnail_url, health_status,
                is_public, visibility, created_at, storage_provider, storage_key)
            VALUES ('live', 'dark skipped last time', ?, 4096, 60, '/t/vod-dark-skipped-check-1796485436700-000000.jpg', 'ok', 1, 'public', ?, 'r2', 'vods/dark-skipped-check.webm')
            RETURNING id`, [path.join(process.env.VOD_PATH, 'dark-skipped-gone.webm'), oldIso])).lastInsertRowid);
        const skippedSig = `${darkSkipped}:remote:r2:vods/dark-skipped-check.webm:unknown`;
        await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params, result, created_at, attempts, max_attempts)
            VALUES (?, 'live', 'thumbnail.regenerate', 'succeeded', ?, ?, ?, 1, 1)`,
            [`mjob_test_dark_skipped_${darkSkipped}`, JSON.stringify({ kind: 'vod', id: darkSkipped }),
                JSON.stringify({ skipped: true, reason: 'media_unavailable', message: 'Media file unavailable', kind: 'vod', id: darkSkipped, source_id: darkSkipped, source_sig: skippedSig }),
                new Date(now - 8 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19)]);
        const darkSweep = await jobs.sweepMissing({ appId: 'live', now: Date.now(), limit: 10 });
        assert.ok(darkSweep.queued >= 1, `a skipped dark job lets the sweep check its source again (${JSON.stringify(darkSweep)})`);
        const darkQueued = await db.get("SELECT status FROM media_jobs WHERE app_id = 'live' AND job_type = 'thumbnail.regenerate' AND params = ? AND status = 'queued' ORDER BY id DESC LIMIT 1", [JSON.stringify({ kind: 'vod', id: darkSkipped })]);
        assert.ok(darkQueued, 'the dark picture with an unknown skipped source is queued again once due');
    }

    // A cancelled dark-redraw job produced no frame: it is not a completed draw, so the sweep tries again when due.
    {
        fs.writeFileSync(path.join(THUMB_DIR, 'vod-dark-cancelled-check-1796485436702-000000.jpg'), Buffer.from('a-black-frame'));
        const darkSrc = path.join(process.env.VOD_PATH, 'dark-cancelled.webm');
        fs.writeFileSync(darkSrc, Buffer.alloc(4096, 9));
        const darkCancelled = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, duration_seconds, thumbnail_url, health_status,
                is_public, visibility, created_at)
            VALUES ('live', 'dark cancelled redraw', ?, 4096, 60, '/t/vod-dark-cancelled-check-1796485436702-000000.jpg', 'ok', 1, 'public', ?)
            RETURNING id`, [darkSrc, oldIso])).lastInsertRowid);
        await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, error_code, params, result, created_at, attempts, max_attempts)
            VALUES (?, 'live', 'thumbnail.regenerate', 'cancelled', 'cancelled', ?, NULL, ?, 1, 1)`,
            [`mjob_test_dark_cancelled_${darkCancelled}`, JSON.stringify({ kind: 'vod', id: darkCancelled }),
                new Date(now - 2 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19)]);
        const cSweep = await jobs.sweepMissing({ appId: 'live', now: Date.now(), limit: 10 });
        assert.ok(cSweep.queued >= 1, `a cancelled dark redraw is retried when due (${JSON.stringify(cSweep)})`);
        const cQueued = await db.get("SELECT status FROM media_jobs WHERE app_id = 'live' AND job_type = 'thumbnail.regenerate' AND params = ? AND status = 'queued' ORDER BY id DESC LIMIT 1", [JSON.stringify({ kind: 'vod', id: darkCancelled })]);
        assert.ok(cQueued, 'the cancelled redraw did not count as a draw; the dark row queued again');
    }

    // A recording the health scan marked missing, whose sibling part is healthy and whose picture is gone:
    // the backfill lets that marked row through its source check and queues it.
    {
        const sibPath = path.join(process.env.VOD_PATH, 'marked-sibling.webm');
        fs.writeFileSync(sibPath, Buffer.alloc(4096, 'sibling'));
        fs.writeFileSync(path.join(THUMB_DIR, 'vod-sib-has-picture.jpg'), Buffer.from('picture'));
        const marked = await insert({ title: 'marked missing original', thumb: null, file: path.join(process.env.VOD_PATH, 'marked-gone.webm'), health: 'missing_file' });
        const sibling = await insert({ title: 'marked original sibling', thumb: '/t/vod-sib-has-picture.jpg', file: sibPath, health: 'ok' });
        const rec = await model.createObject({ app_id: 'live', kind: 'asset' });
        await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?, 'live', 'backfill-marked-sibling')", [rec]);
        await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 1, ?, 0, 0)', [rec, marked]);
        await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 2, ?, 0, 0)', [rec, sibling]);
        const markedSweep = await jobs.sweepMissing({ appId: 'live', now: Date.now(), limit: 10 });
        assert.ok(markedSweep.queued >= 1, `a marked row with a healthy sibling queues (${JSON.stringify(markedSweep)})`);
        const queuedRow = await db.get("SELECT params FROM media_jobs WHERE app_id = 'live' AND job_type = 'thumbnail.regenerate' AND params::jsonb ->> 'id' = ?", [String(marked)]);
        assert.ok(queuedRow && JSON.parse(queuedRow.params).id === marked, 'the marked original itself was queued');
    }

    // An old media_unavailable skip is tied to the source that was unusable: a sibling that becomes usable later is checked.
    {
        const origFile = path.join(process.env.VOD_PATH, 'skip-tiny-orig.webm');
        fs.writeFileSync(origFile, Buffer.alloc(526, 6));
        const orig = await insert({ title: 'tiny original with old skip', thumb: null, file: origFile });
        await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params, result, attempts, max_attempts)
            VALUES (?, 'live', 'thumbnail.regenerate', 'succeeded', ?, ?, 1, 2)`,
            [`mjob_test_skip_orig_${orig}`, JSON.stringify({ kind: 'vod', id: orig }),
                JSON.stringify({ skipped: true, reason: 'media_unavailable', message: 'The media file is too small to hold a picture (526 bytes)', kind: 'vod', id: orig, source_id: orig, source_sig: `${orig}:file:526:1:100:100` })]);
        const sibFile = path.join(process.env.VOD_PATH, 'skip-tiny-sibling.webm');
        fs.writeFileSync(sibFile, Buffer.alloc(4096, 8));
        fs.writeFileSync(path.join(THUMB_DIR, 'vod-sib-picture2.jpg'), Buffer.from('picture'));
        const sib = await insert({ title: 'tiny original sibling now usable', thumb: '/t/vod-sib-picture2.jpg', file: sibFile });
        const rec2 = await model.createObject({ app_id: 'live', kind: 'asset' });
        await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?, 'live', 'backfill-skip-tied-source')", [rec2]);
        await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 1, ?, 0, 0)', [rec2, orig]);
        await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 2, ?, 0, 0)', [rec2, sib]);
        const oldSkip = { status: 'succeeded', result: { skipped: true, reason: 'media_unavailable', source_id: orig, source_sig: `${orig}:file:526:1:100:100` } };
        assert.strictEqual(jobs.dueAt(oldSkip, sib, `${sib}:file:4096:2:200:200`), 0, 'a different usable source clears the old skip');
        assert.strictEqual(jobs.dueAt(oldSkip, orig, `${orig}:file:526:1:100:100`), Infinity, 'the same failed source stays skipped');
        assert.strictEqual(jobs.dueAt(oldSkip, orig, `${orig}:file:526:2:200:200`), 0, 'a same-length replacement on the same row clears the old skip');
        assert.strictEqual(jobs.dueAt({ status: 'succeeded', result: { skipped: true, reason: 'media_unavailable' } }, orig), 0, 'a legacy skip without provenance is revalidated once');
        assert.strictEqual(jobs.dueAt({ status: 'succeeded', result: { skipped: true, reason: 'media_unavailable', source_id: orig } }, orig), 0, 'a legacy skip without a fingerprint is revalidated once');
        const skipSweep = await jobs.sweepMissing({ appId: 'live', now: Date.now(), limit: 10 });
        assert.ok(skipSweep.queued >= 1, `the usable sibling reopens the recording (${JSON.stringify(skipSweep)})`);
        const queuedAgain = await db.get("SELECT status FROM media_jobs WHERE app_id = 'live' AND job_type = 'thumbnail.regenerate' AND status = 'queued' AND params::jsonb ->> 'id' = ?", [String(orig)]);
        assert.ok(queuedAgain, 'the original is queued again for its sibling');
    }

    console.log('thumbnail-backfill: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
