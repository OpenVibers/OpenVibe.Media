'use strict';
// Hover previews (plan 355): preview.make writes a 6 s, 320 px, muted MP4 H.264 and WebM beside the thumbnail,
// under 400 KB, starting at a moment with motion; the backfill queues public items only, newest first; the seek
// ladder moves past a black frame instead of leaving the item without a picture.
//   node --import ./test/helpers/pg-preload.mjs test/preview-hover.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-preview-hover-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0', MEDIA_UPLOAD_MIN_FREE_MB: '0',
    });

    const db = require('../server/db/database');
    const previewJob = require('../server/jobs/preview');
    const thumbService = require('../server/thumbnails/thumbnail-service');
    const previewService = require('../server/thumbnails/preview-service');
    const model = require('../server/objects/model');
    const events = require('../server/events');
    const contracts = require('openvibe-contracts');
    const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

    // ── The seek ladder and the range parser, no ffmpeg needed ──
    assert.deepStrictEqual(thumbService.frameSeekCandidates(0.8), [0.4, 0.1, 0]);
    assert.strictEqual(thumbService.frameSeekCandidates(60)[0], 6, 'a minute-long item is grabbed at 10%, not second 0');
    assert.ok(thumbService.frameSeekCandidates(2)[0] >= 0.5, 'a two-second item is not grabbed at 0');
    assert.deepStrictEqual(thumbService.frameSeekCandidates(0, { liveEdge: true, lastPts: 42 }), [39, 41, 0.5]);
    assert.strictEqual(thumbService.frameSeekCandidates(60).length, new Set(thumbService.frameSeekCandidates(60)).size, 'no duplicate seeks');
    assert.deepStrictEqual(previewService.parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
    assert.deepStrictEqual(previewService.parseRange('bytes=-100', 1000), { start: 900, end: 999 });
    assert.strictEqual(previewService.parseRange('bytes=1000-', 1000), null);
    assert.deepStrictEqual(previewJob.pickWindow(60), { len: 6, anchor: 6 });
    assert.deepStrictEqual(previewJob.pickWindow(3), { len: 3, anchor: 0 });
    assert.strictEqual(previewService.normalizePreviewUrl('/p/vod-1-2.mp4'), '/t/vod-1-2.mp4', 'an old /p URL is served at /t');
    assert.strictEqual(previewService.normalizePreviewUrl('/t/vod-1-2.mp4'), '/t/vod-1-2.mp4');
    assert.strictEqual(previewService.normalizePreviewUrl(null), null);

    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const VIDEO = path.join(process.env.VOD_PATH, 'bright.mp4');
    const LEADER = path.join(process.env.VOD_PATH, 'black-leader.mp4');
    if (hasFfmpeg) {
        // A moving test pattern cuts to a solid colour halfway: a real cut the scene scan can report.
        assert.strictEqual(spawnSync('ffmpeg', ['-v', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x180:rate=15',
            '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=4:r=15',
            '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', VIDEO], { stdio: 'ignore' }).status, 0);
        // Two seconds of black, then six seconds of moving test pattern: the first seek candidate is black.
        assert.strictEqual(spawnSync('ffmpeg', ['-v', 'error', '-y',
            '-f', 'lavfi', '-i', 'color=c=black:s=320x180:d=2:r=15',
            '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x180:rate=15',
            '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', LEADER], { stdio: 'ignore' }).status, 0);
    }

    async function insertVod({ title, file = VIDEO, thumb = '/t/vod-present-1.jpg', audio = false, isPublic = true, created_at = new Date(Date.now() - 3600 * 1000).toISOString(), duration = 8 }) {
        const id = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, duration_seconds, thumbnail_url, health_status,
                is_recording, is_public, visibility, audio_only, created_at)
            VALUES ('live', ?, ?, ?, ?, ?, 'ok', 0, ?, ?, ?, ?) RETURNING id`,
        [title, file, file && fs.existsSync(file) ? fs.statSync(file).size : 0, duration, thumb,
            isPublic ? 1 : 0, isPublic ? 'public' : 'private', !!audio, created_at])).lastInsertRowid);
        return id;
    }
    async function insertClip({ title, isPublic = true, created_at = new Date(Date.now() - 3600 * 1000).toISOString(), vodId = null }) {
        return Number((await db.run(`INSERT INTO clips (app_id, title, vod_id, file_path, duration_seconds, thumbnail_url, status, is_public, visibility, created_at)
            VALUES ('live', ?, ?, NULL, 8, '/t/clip-present-1.jpg', 'ready', ?, ?, ?) RETURNING id`,
        [title, vodId, isPublic ? 1 : 0, isPublic ? 'public' : 'private', created_at])).lastInsertRowid);
    }
    fs.writeFileSync(path.join(thumbService.THUMB_DIR, 'vod-present-1.jpg'), Buffer.from('a file, not a real jpeg'));
    fs.writeFileSync(path.join(thumbService.THUMB_DIR, 'clip-present-1.jpg'), Buffer.from('a file, not a real jpeg'));

    const old = await insertVod({ title: 'old', created_at: new Date(Date.now() - 30 * 86400000).toISOString() });
    const recent = await insertVod({ title: 'recent' });
    const objectId = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'public', lifecycle_status: 'ready',
        mime_type: 'video/mp4', size_bytes: 4096, content_hash: crypto.createHash('sha256').update('preview-hover-fixture').digest('hex'),
        canonical_provider: 'local', canonical_key: '/tmp/preview-hover-fixture.mp4' });
    await db.run('UPDATE vods SET object_id = ? WHERE id = ?', [objectId, recent]);
    events.init({ eventsUrl: 'http://127.0.0.1:1', clientSecret: 's', networkUrl: 'http://127.0.0.1:1', intervalMs: 3600000, fetchImpl: async () => { throw new Error('off'); } });
    const audioOnly = await insertVod({ title: 'audio', audio: true });
    const privateVod = await insertVod({ title: 'private', isPublic: false });
    const clip = await insertClip({ title: 'recent clip', vodId: recent });
    await insertClip({ title: 'private clip', isPublic: false });

    // ── The backfill: public, non-audio, picture first, preview missing, newest first ──
    const swept = await previewJob.sweepMissing({ appId: 'live', now: Date.now(), limit: 10 });
    const queued = (await db.all("SELECT params FROM media_jobs WHERE app_id = 'live' AND job_type = 'preview.make' ORDER BY id"))
        .map((r) => JSON.parse(r.params).id).sort((a, b) => a - b);
    assert.deepStrictEqual(swept, { missing: 3, queued: 3 }, `recent vod, old vod and the clip (saw ${JSON.stringify(swept)})`);
    assert.deepStrictEqual(queued, [old, recent, clip].sort((a, b) => a - b), 'audio-only and private items were skipped');

    if (!hasFfmpeg) { console.log('preview-hover: encode checks skipped (ffmpeg not found)'); return; }

    // ── The job makes both formats, 320 px wide, muted, under 400 KB, and points the row at them ──
    const out = await previewJob.spec.run({ app_id: 'live', params: { kind: 'vod', id: recent } }, {});
    assert.match(out.preview_url, /^\/t\/vod-\d+-\d+\.mp4$/);
    assert.match(out.preview_webm_url, /^\/t\/vod-\d+-\d+\.webm$/);
    assert.ok(out.bytes > 0 && out.bytes <= previewService.MAX_BYTES, `mp4 ${out.bytes} bytes`);
    assert.ok(out.webm_bytes > 0 && out.webm_bytes <= previewService.MAX_BYTES, `webm ${out.webm_bytes} bytes`);
    assert.ok(out.start_seconds >= 0 && out.start_seconds + out.seconds <= 8.1, 'the window is inside the source');
    for (const url of [out.preview_url, out.preview_webm_url]) {
        const file = path.join(previewService.PREVIEW_DIR, path.basename(url));
        assert.ok(fs.existsSync(file), `${url} is on disk`);
        const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height,codec_type', '-of', 'json', file], { encoding: 'utf8' });
        const streams = JSON.parse(probe.stdout).streams;
        assert.ok(streams.every((s) => s.codec_type === 'video'), 'no audio track (muted)');
        assert.strictEqual(streams[0].width, 320, '320 px wide');
        const dur = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
        assert.ok(Number(dur.stdout) <= 6.2, `about 6 s (${dur.stdout.trim()})`);
    }
    const row = await db.get('SELECT preview_url, preview_webm_url FROM vods WHERE id = ?', [recent]);
    assert.strictEqual(row.preview_url, out.preview_url, 'the row names the MP4');
    assert.strictEqual(row.preview_webm_url, out.preview_webm_url, 'and the WebM');
    const sceneEvents = async () => (await db.all('SELECT envelope FROM event_outbox ORDER BY id')).map((r) => typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope).filter((e) => e.event_type === 'media.frame.scene');
    const firstScenes = await sceneEvents();
    assert.strictEqual(firstScenes.length, 1, 'the preview job commits one media.frame.scene outbox event');
    const sceneEnv = firstScenes[0];
    assert.strictEqual(sceneEnv.subject.id, objectId);
    assert.strictEqual(sceneEnv.payload.object_id, objectId);
    assert.strictEqual(sceneEnv.payload.id, `preview_vod_${recent}`);
    assert.ok(Number.isInteger(sceneEnv.payload.at_ms) && sceneEnv.payload.at_ms >= 0 && sceneEnv.payload.at_ms <= 8000, 'elapsed scan offset, not job time');
    assert.ok(!('at' in sceneEnv.payload), 'the job run time is not part of the contract payload');
    assert.ok(sceneEnv.payload.score > 0 && sceneEnv.payload.score <= 1);
    assert.ok(contracts.validate('media.frame.scene@1', sceneEnv.payload).valid);

    // A second run replaces the pair and removes the old files, without duplicating the scene moment.
    const again = await previewJob.spec.run({ app_id: 'live', params: { kind: 'vod', id: recent } }, {});
    assert.notStrictEqual(again.preview_url, out.preview_url, 'a new picture gets new names');
    assert.ok(!fs.existsSync(path.join(previewService.PREVIEW_DIR, path.basename(out.preview_url))), 'the old pair is removed');
    assert.strictEqual((await sceneEvents()).length, 1, 'a re-run of the same moment does not enqueue a second event');

    // A recording made private while ffmpeg runs is rechecked in the publishing transaction: no row update, no scene event.
    const originalGetVod = db.getVodById;
    for (const [label, onSecond] of [
        ['private', (fresh) => ({ ...fresh, visibility: 'private', is_public: 0 })],
        ['deleted', () => null],
    ]) {
        let lookups = 0;
        db.getVodById = async function (idArg, appArg) {
            const fresh = await originalGetVod.call(db, idArg, appArg);
            lookups++;
            if (lookups === 2 && Number(idArg) === recent) return onSecond(fresh);
            return fresh;
        };
        let raced;
        try {
            raced = await previewJob.spec.run({ app_id: 'live', params: { kind: 'vod', id: recent } }, {});
        } finally {
            db.getVodById = originalGetVod;
        }
        assert.strictEqual(raced.preview_url, null, `${label} during encoding: no new preview URL published`);
        assert.strictEqual((await sceneEvents()).length, 1, `${label} during encoding: no new scene event`);
        assert.strictEqual((await db.get('SELECT preview_url FROM vods WHERE id = ?', [recent])).preview_url, again.preview_url, `${label} during encoding: old row untouched`);
    }

    // ── A black first frame is skipped: the picture comes from later in the file ──
    const leader = await insertVod({ title: 'black leader', file: LEADER, duration: 8 });
    const made = await thumbService.generateVodThumbnail(leader, LEADER);
    assert.match(made, /^\/t\/vod-\d+-\d+-[0-9a-f]{6}\.jpg$/);
    assert.strictEqual(await thumbService.frameIsBlack(path.join(thumbService.THUMB_DIR, path.basename(made))), false,
        'the thumbnail is not the black leader');

    events._reset();
    console.log('preview-hover: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
