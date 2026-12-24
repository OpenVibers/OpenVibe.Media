'use strict';
/**
 * A clip's or recording's card never shows a black picture when its video has a better one (12-24, clip 604: 24 s,
 * black but for 16.6–18.4 s; its picture was pure black). Made videos:
 *   - black at the start and the end, a picture in the middle: the clip gets the middle frame, picture_dark false;
 *   - black all the way (a clip and a VOD): the frame stays and the row and the list say picture_dark true;
 *   - a dark night scene: its own dark frame stays (no search, not marked), even with a bright moment elsewhere;
 *   - a virtual clip inside its VOD: the search stays inside the clip (a red scene outside it is never taken).
 * The one-time pass (sweepDarkRedo) asks for one black picture of the last 30 days at a time, never twice, then is done.
 * A picture someone uploads clears the mark, and wins over one being made meanwhile or a redo queued before it; a
 * picture the previous release writes (it knows no picture_dark) is not called dark. A night frame one of the first
 * points decoded is kept over the black one before it, and an item another job has keeps the pass open.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/thumbnail-dark.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

(async () => {
    if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) { console.log('thumbnail dark: skipped (no ffmpeg)'); return; }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-thumb-dark-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });
    delete process.env.MEDIA_THUMBNAIL_DARK_REDO;
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const thumbs = require('../server/thumbnails/thumbnail-service');
    const jobs = require('../server/jobs/thumbnail');
    const { clipPublic } = require('../server/vod/clips-routes');
    const { vodPublic } = require('../server/vod/finalize');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    /** A video of solid-colour segments, [[colour, seconds], …]. */
    function makeVideo(name, segments) {
        const file = path.join(process.env.VOD_PATH, name);
        const args = ['-v', 'error', '-y'];
        segments.forEach(([c, d]) => args.push('-f', 'lavfi', '-i', `color=c=${c}:s=160x90:r=10:d=${d}`));
        args.push('-filter_complex', `${segments.map((_, i) => `[${i}]`).join('')}concat=n=${segments.length}:v=1:a=0`,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '10', file);
        const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
        assert.strictEqual(r.status, 0, `made ${name}: ${r.stderr}`);
        return file;
    }
    const rgbOf = (url) => { const h = thumbs.colourFromName(url).slice(1); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); };
    const isGreen = ([r, g, b]) => g > 120 && r < 60 && b < 60;
    const daysAgo = (n) => new Date(Date.now() - n * 24 * 3600 * 1000).toISOString();
    async function clip({ file = null, vodId = null, start = 0, end = 10, thumb = null, dark = null, created = daysAgo(1) }) {
        const id = Number((await db.run(`INSERT INTO clips (app_id, vod_id, user_id, channel_user_id, title, file_path, thumbnail_url, start_time,
                end_time, duration_seconds, is_public, visibility, status, picture_dark, created_at)
            VALUES ('live', ?, 7, 7, 'a clip', ?, ?, ?, ?, ?, 1, 'public', 'ready', ?, ?) RETURNING id`,
        [vodId, file, thumb, start, end, end - start, dark, created])).lastInsertRowid);
        await model.sync('clip', id);
        return id;
    }
    async function vod(file, seconds) {
        const id = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, duration_seconds, health_status, is_recording, is_public, visibility, created_at)
            VALUES ('live', 'a recording', ?, ?, ?, 'ok', 0, 1, 'public', ?) RETURNING id`, [file, fs.statSync(file).size, seconds, daysAgo(1)])).lastInsertRowid);
        await model.sync('vod', id);
        return id;
    }
    const darkOf = async (table, id) => (await db.get(`SELECT picture_dark FROM ${table} WHERE id = ?`, [id])).picture_dark;

    // ── 1. Clip 604's shape: black, 1.8 s of picture at 16.6 s, black again. The card gets the middle. ──
    const like604 = makeVideo('like604.mp4', [['black', 16.6], ['0x00c000', 1.8], ['black', 5.6]]);
    const c604 = await clip({ file: like604, end: 24 });
    const url604 = await thumbs.generateClipThumbnail(c604, like604);
    assert.ok(isGreen(rgbOf(url604)), `the middle frame is taken, not the black start: ${url604}`);
    assert.strictEqual(await darkOf('clips', c604), false, 'a picture was found: not dark');
    assert.strictEqual((await clipPublic(await db.getClipById(c604), { hls: false })).picture_dark, false);

    // ── 2. Black all the way: the frame stays and the row and the list say so. ──
    const allBlack = makeVideo('black.mp4', [['black', 10]]);
    const cBlack = await clip({ file: allBlack });
    const urlBlack = await thumbs.generateClipThumbnail(cBlack, allBlack);
    assert.ok(urlBlack && rgbOf(urlBlack).every((v) => v < 6), `a black video keeps its (black) frame: ${urlBlack}`);
    assert.strictEqual(await darkOf('clips', cBlack), true, 'the clip is marked dark');
    assert.strictEqual((await clipPublic(await db.getClipById(cBlack), { hls: false })).picture_dark, true, 'the list reads picture_dark');
    const vBlack = await vod(allBlack, 10);
    assert.ok(await thumbs.generateVodThumbnail(vBlack, allBlack, { liveEdge: false }));
    assert.strictEqual(await darkOf('vods', vBlack), true, 'a recording black all the way is marked too');
    assert.strictEqual((await vodPublic(await db.getVodById(vBlack), { hls: false })).picture_dark, true);

    // ── 3. A dark night scene keeps its own frame: dark is not black, so nothing is searched or marked. ──
    const night = makeVideo('night.mp4', [['0x0c0c0c', 4], ['0x00c000', 2], ['0x0c0c0c', 4]]);
    const cNight = await clip({ file: night });
    const urlNight = await thumbs.generateClipThumbnail(cNight, night);
    const rgbNight = rgbOf(urlNight);
    assert.ok(!isGreen(rgbNight) && rgbNight.every((v) => v >= 6 && v < 20), `the night frame stays: ${urlNight}`);
    assert.strictEqual(await darkOf('clips', cNight), false, 'a dark scene is not marked dark');

    // ── 4. A virtual clip (12–36 s of its VOD) searches its own window, through the job: never the red scene before it. ──
    const host = makeVideo('host.mp4', [['red', 10], ['black', 15], ['0x00c000', 1.8], ['black', 13.2]]);
    const hostVod = await vod(host, 40);
    const cVirtual = await clip({ vodId: hostVod, start: 12, end: 36 });
    const out = await jobs.spec.run({ app_id: 'live', params: { kind: 'clip', id: cVirtual } }, {});
    assert.ok(out && out.url && isGreen(rgbOf(out.url)), `the clip's own middle, not its VOD's red start: ${JSON.stringify(out)}`);
    assert.strictEqual(await darkOf('clips', cVirtual), false);

    // ── 5. The one-time pass: off by default; one black picture of the last 30 days at a time, never twice. ──
    assert.strictEqual(require('../server/config').jobs.thumbnailDarkRedo, false, 'the pass is off unless switched on');
    const blackName = (n) => { const f = `clip-${n}-1796485436700-000000.jpg`; fs.writeFileSync(path.join(thumbs.THUMB_DIR, f), 'black'); return `/t/${f}`; };
    const brightName = 'clip-77-1796485436700-80a0c0.jpg';
    fs.writeFileSync(path.join(thumbs.THUMB_DIR, brightName), 'bright');
    const stale = await clip({ file: like604, end: 24, thumb: blackName(1), created: daysAgo(3) });          // made before the change
    const staleToo = await clip({ file: like604, end: 24, thumb: blackName(2), created: daysAgo(2) });
    const tooOld = await clip({ file: like604, end: 24, thumb: blackName(3), created: daysAgo(40) });
    const judged = await clip({ file: allBlack, thumb: blackName(4), dark: true });
    const bright = await clip({ file: like604, end: 24, thumb: `/t/${brightName}` });
    const both = await Promise.all([jobs.sweepDarkRedo(), jobs.sweepDarkRedo()]);
    assert.strictEqual(both.reduce((n, r) => n + r.queued, 0), 1, `two sweeps at once queue one job: ${JSON.stringify(both)}`);
    const asked = () => db.all(`SELECT id, params, status FROM media_jobs WHERE created_by = 'system:thumbnail-dark-redo' ORDER BY created_at, id`);
    let rows = await asked();
    assert.deepStrictEqual(rows.map((r) => JSON.parse(r.params)), [{ kind: 'clip', id: staleToo }], 'the newest black picture first');
    assert.deepStrictEqual(await jobs.sweepDarkRedo(), { done: false, queued: 0, waiting: true }, 'one at a time');
    const redo = await jobs.spec.run({ app_id: 'live', params: JSON.parse(rows[0].params) }, {});
    assert.ok(isGreen(rgbOf(redo.url)), 'the redo finds the picture');
    await db.run(`UPDATE media_jobs SET status = 'failed' WHERE id = ?`, [rows[0].id]);   // even a failed try is its mark
    assert.strictEqual((await jobs.sweepDarkRedo()).queued, 1);
    rows = await asked();
    assert.deepStrictEqual(rows.map((r) => JSON.parse(r.params).id), [staleToo, stale], 'the next one, and never the first again');
    await db.run(`UPDATE media_jobs SET status = 'succeeded' WHERE id = ?`, [rows[1].id]);
    assert.deepStrictEqual(await jobs.sweepDarkRedo(), { done: true, queued: 0 }, 'nothing left: done');
    assert.strictEqual((await asked()).length, 2, `not the 40-day-old, the judged or the bright one (${tooOld}, ${judged}, ${bright})`);
    await db.run(`UPDATE clips SET picture_dark = NULL, thumbnail_url = ? WHERE id = ?`, [blackName(5), bright]);
    assert.deepStrictEqual(await jobs.sweepDarkRedo(), { done: true, queued: 0 }, 'once done, the pass stays done');

    // ── 6. A picture someone chose replaces the frame: the dark mark does not stay under it. ──
    const http = require('http');
    const app = require('express')();
    app.use(require('express').json({ limit: '1mb' }));
    app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const chosen = fs.readFileSync(path.join(thumbs.THUMB_DIR, path.basename(url604)));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/live/thumbnails/clip/${cBlack}`, {
        method: 'POST', headers: { authorization: 'Bearer live-key', 'content-type': 'application/json' },
        body: JSON.stringify({ image: chosen.toString('base64') }),
    });
    assert.strictEqual(res.status, 200, await res.text());
    assert.strictEqual(await darkOf('clips', cBlack), null, 'a chosen picture is not judged dark');
    assert.strictEqual((await clipPublic(await db.getClipById(cBlack), { hls: false })).picture_dark, false);
    const uploadTo = async (id) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/live/thumbnails/clip/${id}`, {
            method: 'POST', headers: { authorization: 'Bearer live-key', 'content-type': 'application/json' },
            body: JSON.stringify({ image: chosen.toString('base64') }),
        });
        assert.strictEqual(r.status, 200);
        return (await r.json()).url;
    };
    const onDisk = (url) => fs.existsSync(path.join(thumbs.THUMB_DIR, path.basename(url)));

    // ── 7. A picture uploaded while the search runs (between the row's read and its write) wins over the black frame. ──
    const cRace = await clip({ file: allBlack });
    const realWithObject = db.withObject;
    let hooked = false, uploaded = null, made = null;
    db.withObject = async (kind, id, write) => {
        if (!hooked && kind === 'clip' && Number(id) === cRace) {
            hooked = true;   // the upload's own write passes straight through
            uploaded = await uploadTo(cRace);
            // The frame being made is staged privately (a .thumb-* folder), never under the gallery root before it wins.
            made = fs.readdirSync(thumbs.THUMB_DIR).filter((d) => d.startsWith('.thumb-'))
                .flatMap((d) => fs.readdirSync(path.join(thumbs.THUMB_DIR, d)).map((f) => path.join(thumbs.THUMB_DIR, d, f)))[0];
        }
        return await realWithObject(kind, id, write);
    };
    let raced;
    try { raced = await thumbs.generateClipThumbnail(cRace, allBlack); } finally { db.withObject = realWithObject; }
    assert.ok(uploaded && made, 'the upload came in while the picture was being made');
    assert.strictEqual(raced, uploaded, 'the answer is the picture the row names now');
    const rowRace = await db.getClipById(cRace);
    assert.strictEqual(rowRace.thumbnail_url, uploaded, 'the uploaded picture stays');
    assert.strictEqual(rowRace.picture_dark, null, 'and it is not marked dark');
    assert.ok(onDisk(uploaded), 'its file stays');
    assert.ok(!fs.existsSync(made), 'the black frame made meanwhile is not left behind');
    assert.deepStrictEqual(fs.readdirSync(thumbs.THUMB_DIR).filter((f) => f.startsWith(`clip-${cRace}-`)), [path.basename(uploaded)],
        'nor published under the gallery root');

    // ── 8. The previous release (mixed-version window) writes a picture without knowing picture_dark: not called dark. ──
    const cOld = await clip({ file: allBlack });
    await thumbs.generateClipThumbnail(cOld, allBlack);
    assert.strictEqual((await clipPublic(await db.getClipById(cOld), { hls: false })).picture_dark, true);
    await db.run('UPDATE clips SET thumbnail_url = ? WHERE id = ?', [`/t/clip-${cOld}-1796485436799.jpg`, cOld]);   // its upload's statement
    assert.strictEqual((await clipPublic(await db.getClipById(cOld), { hls: false })).picture_dark, false, 'an upload is not a dark frame');
    await db.run('UPDATE vods SET thumbnail_url = ? WHERE id = ?', [`/t/vod-${vBlack}-1796485436799-80a0c0.jpg`, vBlack]);   // a bright frame
    assert.strictEqual((await vodPublic(await db.getVodById(vBlack), { hls: false })).picture_dark, false, 'a bright picture is not dark');

    // ── 9. A redo job queued for a black picture leaves the picture the owner uploaded before it ran. ──
    const cLate = await clip({ file: like604, end: 24, thumb: blackName(6) });
    const queued = await require('../server/jobs/queue').enqueue({ appId: 'live', type: 'thumbnail.regenerate', params: { kind: 'clip', id: cLate }, createdBy: 'system:thumbnail-dark-redo' });
    const ownPick = await uploadTo(cLate);
    const late = await jobs.spec.run(require('../server/jobs/queue').jobPublic(await db.get('SELECT * FROM media_jobs WHERE id = ?', [queued.job.id])), {});
    assert.deepStrictEqual({ url: late.url, skipped: late.skipped, reason: late.reason }, { url: ownPick, skipped: true, reason: 'picture_changed' });
    assert.strictEqual((await db.getClipById(cLate)).thumbnail_url, ownPick, 'the owner\'s picture stays');
    server.close();

    // ── 10. A night frame one of the first points decoded is kept, not the black one before it (24 s VOD: luma 12 only at
    // 5.8–6.2 s, black elsewhere). The points are 3 s, 6 s, …: 6 s decodes the scene; none of the 16 later moments does. ──
    const blip = makeVideo('night-blip.mp4', [['black', 5.8], ['0x0c0c0c', 0.4], ['black', 17.8]]);
    const vBlip = await vod(blip, 24);
    const urlBlip = await thumbs.generateVodThumbnail(vBlip, blip, { liveEdge: false });
    assert.ok(thumbs.lumaFromName(urlBlip) >= thumbs.NEARLY_BLACK_LUMA, `the decoded night frame is the picture, not black: ${urlBlip}`);
    assert.strictEqual(await darkOf('vods', vBlip), false, 'a video with a night frame is not marked dark');

    // ── 11. The redo's last item has an ordinary backfill job active: the pass is not done, and when that job fails the
    // redo asks for the item itself. ──
    const queue = require('../server/jobs/queue');
    await db.run(`UPDATE media_jobs SET status = 'succeeded' WHERE id = ?`, [queued.job.id]);   // 9's redo job, run by hand above
    await db.run(`UPDATE clips SET picture_dark = false WHERE id = ?`, [bright]);                // 5's last one: only the item below is left
    await db.run(`DELETE FROM media_settings WHERE key = 'thumbnail_dark_redo.done'`);         // the pass starts again
    const cBusy = await clip({ file: like604, end: 24, thumb: blackName(7), created: daysAgo(0.5) });
    const backfill = await queue.enqueue({ appId: 'live', type: 'thumbnail.regenerate', params: { kind: 'clip', id: cBusy }, dedupeActive: true, createdBy: 'system:thumbnail-backfill' });
    assert.ok(backfill.created);
    assert.deepStrictEqual(await jobs.sweepDarkRedo(), { done: false, queued: 0 }, 'not done while another job has the last black item');
    await db.run(`UPDATE media_jobs SET status = 'failed', error_code = 'generate_failed' WHERE id = ?`, [backfill.job.id]);
    assert.deepStrictEqual(await jobs.sweepDarkRedo(), { done: false, queued: 1 }, 'that job failed: the redo asks for the item');
    assert.ok((await asked()).some((r) => JSON.parse(r.params).id === cBusy && r.status === 'queued'), 'the redo job is for that item');

    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('thumbnail dark: the middle of a black-edged clip is taken; all-black is marked; a night scene keeps its frame; the redo pass goes one at a time, once');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
