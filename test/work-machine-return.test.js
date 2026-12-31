'use strict';
// The work machine comes back (server/jobs/work-machine.js, server/jobs/queue.js needOrder and dropMoot). On 2026-12-30
// the machine was away from 13:11 and the heavy lane filled with a day of work. Here, over the real job table: the
// worker's heavy claim takes what somebody opened first, then the newest public recordings (their own work before
// their hover pictures), then other work, the old backfill last; and on the return the system's jobs of a deleted item
// and the hover pictures of a private recording leave the queue, said once, while a tenant's own jobs, a private
// recording's cut and a recording made public again stay.
//   node --import ./test/helpers/pg-preload.mjs test/work-machine-return.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-work-machine-return-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), OBJECTS_PATH: dir('objects'),
        MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });
    if (!globalThis.__ovMediaTestDb) await import('./helpers/pg-preload.mjs');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const queue = require('../server/jobs/queue');
    const machine = require('../server/jobs/work-machine');

    const lines = [];
    const log = console.log, warn = console.warn;
    console.log = (...a) => { const s = a.join(' '); if (s.includes('work machine')) lines.push(s); else log(...a); };
    console.warn = (...a) => { const s = a.join(' '); if (s.includes('work machine')) lines.push(s); else warn(...a); };
    try {
        await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
        const NOW = Date.now();
        const at = (hoursAgo) => new Date(NOW - hoursAgo * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
        const mk = (name, { hoursAgo, visibility = 'public', kind = 'vod' }) => model.createObject({ app_id: 'live', kind, mime_type: 'video/mp4',
            lifecycle_status: 'ready', visibility, size_bytes: 1000, metadata: { title: name }, created_at: at(hoursAgo) });
        const job = async (type, objectId, createdBy) => (await queue.enqueue({ appId: 'live', type, objectId, params: {}, createdBy })).job.id;
        const heavy = queue.typesInLane('heavy');
        const claimAll = async (opts) => { const out = []; for (let r; (r = await queue.claim(heavy, { leaseS: 30, ...opts }));) out.push(r.id); return out; };

        // ── The order the machine takes the backlog in ──
        const a = await mk('public, 2 h old', { hoursAgo: 2 });
        const b = await mk('public, 1 h old', { hoursAgo: 1 });
        const old = await mk('public, 40 days old', { hoursAgo: 24 * 40 });
        const priv = await mk('private, 1 h old', { hoursAgo: 1, visibility: 'private' });
        const backfill = await job('object.sprite', old, 'system:enrich-backfill');
        const other = await job('vod.duration.reconcile', null, 'system:schedule');
        const aPictures = await job('object.sprite', a, 'system:enrich-new');
        const aCut = await job('object.cmaf', a, 'system:timeline');
        const bPictures = await job('object.sprite', b, 'system:enrich-live');
        const bCut = await job('object.cmaf', b, 'system:timeline');
        const opened = await job('rendition.create', old, 'system:rendition');
        const privPictures = await job('object.sprite', priv, 'system:enrich-new');
        const asked = await job('object.waveform', old, 'app:live');
        const want = [opened, asked, bCut, aCut, bPictures, aPictures, other, privPictures, backfill];
        assert.deepStrictEqual(await claimAll({ byNeed: true }), want,
            'opened first, then the newest public recordings (their cut before their pictures), other work, the old backfill last');
        // The same jobs without the need order: oldest first, hover pictures last (any other lane, or a plain claim).
        await db.run("UPDATE media_jobs SET status = 'queued', lease_until = NULL, lease_token = NULL WHERE app_id = 'live'");
        assert.notDeepStrictEqual(await claimAll({}), want, 'the plain claim keeps its old order');
        const worker = fs.readFileSync(path.join(__dirname, '../server/jobs/worker.js'), 'utf8');
        assert.match(worker, /queue\.claim\(lane\.types, \{[^}]*byNeed: lane\.name === 'heavy' \}\)/, "the worker's heavy lane claims by need");
        await db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE app_id = 'live'");
        // What somebody opened goes oldest first whether its object is new or not: a play of a 40-day-old recording
        // queued before a download of the 1-hour-old one, and an API caller's job on the new one after both.
        const openedOld = await job('rendition.create', old, 'system:rendition');
        const freshCut = await job('object.cmaf', b, 'system:timeline');
        const openedNew = await job('rendition.create', b, 'system:download');
        const askedNew = await job('object.waveform', b, 'app:live');
        assert.deepStrictEqual(await claimAll({ byNeed: true }), [openedOld, openedNew, askedNew, freshCut],
            'opened jobs oldest first (a new public recording does not jump ahead), then the new recording\'s own work');
        await db.run("UPDATE media_jobs SET status = 'succeeded', finished_at = ov_now() WHERE app_id = 'live'");
        console.log('✅ the backlog goes in need order: opened, newest public, other work, old backfill');

        // ── On the return: jobs that serve nobody leave the queue ──
        const gone = await mk('deleted', { hoursAgo: 3 });
        const goneCut = await job('object.cmaf', gone, 'system:timeline');
        const goneAsked = await job('object.waveform', gone, 'app:live');
        await db.run("UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = ov_now() WHERE id = ?", [gone]);
        const missing = await job('object.sprite', 'mobj_never_was', 'system:enrich-backfill');
        const privCut = await job('object.cmaf', priv, 'system:timeline');
        const privPics = await job('object.sprite', priv, 'system:enrich-new');
        const privFile = await mk('a private upload', { hoursAgo: 1, visibility: 'private', kind: 'file' });
        const fileOwn = await job('object.sprite', privFile, 'system:enrich-new');
        const publicAgain = await mk('private, then public again', { hoursAgo: 1, visibility: 'private' });
        const againPics = await job('object.sprite', publicAgain, 'system:enrich-new');
        await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [publicAgain]);
        const keep = await job('object.sprite', b, 'system:enrich-live');

        const T0 = Date.parse('2026-12-30T13:11:00Z');
        let reading = { full: ['live'], dueSinceMs: null, taken: true };
        machine._reset({ read: async () => reading, now: () => T0 });
        await machine.check({ now: T0, force: true });
        assert.strictEqual(machine.status().away, true);
        assert.strictEqual((await queue.get(goneCut)).status, 'queued', 'nothing leaves while the machine is away');
        reading = { full: [], dueSinceMs: null, taken: true };
        await machine.check({ now: T0 + 3 * 60 * 1000, force: true });
        const status = async (id) => (await queue.get(id)).status;
        assert.deepStrictEqual(await Promise.all([goneCut, missing, privPics].map(status)), ['cancelled', 'cancelled', 'cancelled'],
            "a deleted item's cut, a missing object's job and a private recording's hover pictures leave");
        assert.strictEqual((await queue.get(privPics)).error, 'its recording is private');
        assert.strictEqual((await queue.get(goneCut)).error, 'its object is gone');
        assert.deepStrictEqual(await Promise.all([goneAsked, privCut, fileOwn, againPics, keep].map(status)), ['queued', 'queued', 'queued', 'queued', 'queued'],
            "a tenant's own job, a private recording's cut, a private file, a recording public again and a public one stay");
        const by = await db.all("SELECT id FROM media_jobs WHERE decided_by = 'system:work-machine' ORDER BY id");
        assert.deepStrictEqual(by.map((r) => r.id), [goneCut, missing, privPics].sort(), 'cancelled by the work machine (queue.commit records each one\'s event)');
        const said = lines.filter((l) => l.includes('left the queue'));
        assert.deepStrictEqual(said, ['[Jobs] work machine back: 3 job(s) left the queue (2 of a deleted item, 1 hover pictures of a private recording)'], 'said once');
        // A second look while it is back does nothing more and says nothing.
        await machine.check({ now: T0 + 6 * 60 * 1000, force: true });
        assert.strictEqual(lines.filter((l) => l.includes('left the queue')).length, 1);
        // Changed while it waited: checked again in the cancel's own transaction.
        await db.run("UPDATE media_objects SET visibility = 'private' WHERE id = ?", [publicAgain]);
        const realGet = db.all;
        db.all = async (sql, params) => { const rows = await realGet(sql, params); if (/FROM media_jobs j LEFT JOIN/.test(sql)) await db.run("UPDATE media_objects SET visibility = 'public' WHERE id = ?", [publicAgain]); return rows; };
        let r;
        try { r = await queue.dropMoot(heavy); } finally { db.all = realGet; }
        assert.deepStrictEqual([r, await status(againPics)], [{ gone: 0, private: 0 }, 'queued'], 'made public again while the cleanup read: it stays');
        console.log('✅ on the return, the jobs of a deleted item and the hover pictures of a private recording leave the queue, said once');

        console.log = log; console.warn = warn;
        console.log('work-machine-return: ok');
        process.exit(0);
    } catch (err) {
        console.log = log; console.warn = warn;
        console.error(err);
        process.exit(1);
    }
})();
