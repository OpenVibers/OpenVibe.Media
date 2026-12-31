'use strict';
// What moving a job's work directory off the event loop (jobs/derive.js cleanupWork, PR #1007) must not lose:
// 1. The bytes come back before the next job asks for room. rmSync freed a finished cut's 28.7 GB before the next
//    job started; a removal off the loop is still under way when the worker claims the next one at once. The next
//    job's room checks (derive.checkRoom; segments.checkDisk for object.cmaf, rendition.create and the clip cut) wait
//    for the removals under way before they refuse, instead of turning the next cut away for 30 minutes.
// 2. A removal that fails is seen. A work directory moved aside into .jobs-gone and never removed (a file it cannot
//    unlink) is reported by the storage orphan report an hour after it last changed, as .jobs/<id> of a finished job
//    was before; the hourly sweep that cannot remove it says so.
// 3. loop-watch keeps only the last minute's pauses even when nobody reads /api/ready (it is read at a deploy).
//   node --import ./test/helpers/pg-preload.mjs test/jobs-work-removal-late.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOUR = 3600 * 1000;
const GB = 1024 ** 3;

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-removal-late-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), ASSETS_PATH: dir('assets'), MEDIA_UPLOAD_MIN_FREE_MB: '0',
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });
    const db = require('../server/db/database');
    const derive = require('../server/jobs/derive');
    const segments = require('../server/jobs/segments');
    const orphans = require('../server/vod/orphans-report');
    const loopWatch = require('../server/loop-watch');
    const { statfsSync } = fs;
    const warned = [];
    const { warn } = console;
    console.warn = (...a) => { warned.push(a.join(' ')); };
    try {
        await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
        const jobs = path.join(process.env.OBJECTS_PATH, '.jobs');
        const gone = path.join(process.env.OBJECTS_PATH, '.jobs-gone');
        const id = (n) => `mjob_01M4RDBWXB2ANQJP3W6N1TF7${String(n).padStart(2, 'A')}`;
        const workOf = (jobId, files = 200) => {
            const d = path.join(jobs, jobId, 'out');
            fs.mkdirSync(d, { recursive: true });
            for (let i = 1; i <= files; i++) fs.writeFileSync(path.join(d, `${String(i).padStart(6, '0')}.m4s`), 'x');
            return path.join(jobs, jobId);
        };
        const left = () => (fs.existsSync(gone) ? fs.readdirSync(gone).filter((n) => fs.readdirSync(path.join(gone, n)).length).length : 0);

        // ── 1. The next job's room: the disk has 2 GB free, 30 GB more once the finished cut's files are gone ──
        fs.statfsSync = (p, ...rest) => {
            const st = statfsSync(p, ...rest);
            const free = (left() ? 2 : 32) * GB;
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { bsize: 4096, bavail: free / 4096 });
        };
        const obj = { id: 'med_NEXT', app_id: 'live', namespace: 'live' };
        for (const [name, check] of [
            ['derive.checkRoom (split, remux, previews, sound render, frames)', () => derive.checkRoom(obj, 20 * GB)],
            ['segments.checkDisk (object.cmaf, rendition.create, clip cut)', () => segments.checkDisk(20 * GB)],
        ]) {
            workOf(id(1));
            const removal = derive.cleanupWork(id(1));
            assert.strictEqual(fs.existsSync(path.join(jobs, id(1))), false, 'the job path is free at once');
            assert.ok(left(), 'the removal is still under way');
            await assert.doesNotReject(async () => check(), `${name}: the next job gets the room the finished one gives back`);
            await removal;
            console.log(`✅ ${name} waits for the work directory under removal before it refuses`);
        }
        // Nothing under removal and really no room: refused at once, as before.
        await assert.rejects(async () => derive.checkRoom(obj, 40 * GB), (e) => e.code === 'insufficient_disk');
        await assert.rejects(async () => segments.checkDisk(40 * GB), (e) => e.code === 'insufficient_disk');
        fs.statfsSync = statfsSync;
        console.log('✅ with nothing under removal a job without room is refused at once');

        // ── 2. A removal that fails: an aside directory with a file it cannot unlink ──
        await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params) VALUES (?, 'live', 'object.cmaf', 'failed', '{}')`, [id(2)]);
        workOf(id(2), 3);
        const { unlink } = fs.promises;
        fs.promises.unlink = async (f) => { if (f.includes(id(2))) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; } return unlink(f); };
        await derive.cleanupWork(id(2));
        const stuck = fs.readdirSync(gone).find((n) => n.startsWith(id(2)));
        assert.ok(stuck, 'the directory was moved aside and could not be removed');
        const fresh = await orphans.buildStorageReport({ providers: [], limit: 50 });
        assert.ok(!fresh.unreferenced_local.some((f) => f.path.startsWith(`.jobs-gone${path.sep}${stuck}`)), 'a removal under way is not an orphan');
        const later = await orphans.buildStorageReport({ providers: [], limit: 50, now: Date.now() + 2 * HOUR });
        const listed = later.unreferenced_local.filter((f) => f.path.startsWith(`.jobs-gone${path.sep}${stuck}`));
        assert.strictEqual(listed.length, 3, `an aside directory unchanged for an hour is listed: ${JSON.stringify(later.unreferenced_local)}`);
        assert.ok(/job .*failed.*removal/.test(listed[0].hint), listed[0].hint);
        warned.length = 0;
        await derive.sweepWork();
        assert.ok(warned.some((w) => w.includes(stuck)), `the sweep says it could not remove it: ${warned.join('\n')}`);
        fs.promises.unlink = unlink;
        await derive.sweepWork();
        assert.strictEqual(left(), 0, 'once it can, the sweep removes it');
        console.log('✅ an aside directory that cannot be removed is reported after an hour and warned about by the sweep');

        // ── 3. loop-watch keeps the last minute only, also when status() is never asked ──
        const t0 = Date.now();
        for (let i = 0; i < 5000; i++) loopWatch.record(900, ['old'], t0 - 10 * 60 * 1000 + i);
        loopWatch.record(30, ['now'], t0);
        // Asked as of ten minutes ago: what is kept from then shows. Only the last minute before the newest pause is kept.
        const then = loopWatch.status(t0 - 10 * 60 * 1000 + 5000);
        assert.strictEqual(then.longest_pause_ms_1m, 30, `pauses older than a minute are dropped as new ones come: ${JSON.stringify(then)}`);
        console.log('✅ loop-watch drops pauses older than a minute as it records, not only when /api/ready is read');
    } finally {
        console.warn = warn;
        fs.statfsSync = statfsSync;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    await db.close();
})().catch((e) => { console.error(e); process.exit(1); });
