'use strict';
// The backfills read every candidate's last job in one statement at the start of a window (server/jobs/attempts.js),
// but the walk then takes its time: the thumbnail sweep checks each item's source (a stored copy's HEAD, a file stat)
// and both queue jobs one after another. A job of a later item that ends meanwhile (the owner's regenerate, finalize, a
// worker) is not in that list. The one-item read the sweeps sent before 12-28 was made right before the item's
// decision and saw it; so must the batched one: an item the list calls due is asked again right before it is queued.
// Here the first item's enqueue stands in for that time: while it runs, the second item's job ends (succeeded now).
// The sweep must leave the second item alone, as it did before.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-attempt-fresh-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0', MEDIA_UPLOAD_MIN_FREE_MB: '0',
    });
    const db = require('../server/db/database');
    const queue = require('../server/jobs/queue');
    const previewJob = require('../server/jobs/preview');
    const thumbnailJob = require('../server/jobs/thumbnail');
    const at = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    const now = Date.now();

    async function scenario(app, type, sweep) {
        await db.upsertApp({ app_id: app, api_key: `${app}-key` });
        // Two public, finished vods with a real file, a lost picture and no preview; each one's last job failed 7 h ago,
        // so both are due. `older` has the lower id, so the walk (newest first) reaches it second.
        const ids = [];
        for (const name of ['older', 'newer']) {
            const file = path.join(process.env.VOD_PATH, `${app}-${name}.mp4`);
            fs.writeFileSync(file, Buffer.alloc(64 * 1024));
            ids.push(Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, duration_seconds, thumbnail_url,
                    health_status, is_recording, is_public, visibility, audio_only, created_at)
                VALUES (?, ?, ?, ?, 60, '/t/vod-gone-1.jpg', 'ok', 0, 1, 'public', false, ?) RETURNING id`,
            [app, name, file, 64 * 1024, at(now - 24 * 3600 * 1000)])).lastInsertRowid));
        }
        const [older, newer] = ids;
        for (const id of ids) {
            await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, error_code, params, created_at)
                VALUES (?, ?, ?, 'failed', 'generate_failed', ?, ?)`,
            [`old-${app}-${id}`, app, type, JSON.stringify({ kind: 'vod', id }), at(now - 7 * 3600 * 1000)]);
        }
        const original = queue.enqueue;
        const asked = [];
        queue.enqueue = async (opts) => {
            asked.push(Number(opts.params.id));
            if (Number(opts.params.id) === newer) {
                // While the sweep is busy with `newer`, the older item's job runs and succeeds.
                await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params, result, created_at)
                    VALUES (?, ?, ?, 'succeeded', ?, ?, ?)`,
                [`meanwhile-${app}-${older}`, app, type, JSON.stringify({ kind: 'vod', id: older }),
                    JSON.stringify({ kind: 'vod', id: older, url: '/t/vod-new.jpg' }), at(now)]);
            }
            return await original(opts);
        };
        let out;
        try { out = await sweep({ appId: app, now, limit: 5 }); } finally { queue.enqueue = original; }
        const queuedFor = async (id) => (await db.all(`SELECT id FROM media_jobs WHERE app_id = ? AND job_type = ? AND status = 'queued'
            AND params::jsonb ->> 'id' = ?`, [app, type, String(id)])).length;
        assert.deepStrictEqual(asked, [newer], `${type}: only the item still due is queued (asked for ${asked.join(', ')})`);
        assert.strictEqual(await queuedFor(newer), 1, `${type}: the due item is queued`);
        assert.strictEqual(await queuedFor(older), 0, `${type}: the item whose job just succeeded is not queued again`);
        assert.strictEqual(out.queued, 1, `${type}: one job queued`);
    }

    await scenario('fresh-preview', 'preview.make', previewJob.sweepMissing);
    await scenario('fresh-thumbs', 'thumbnail.regenerate', thumbnailJob.sweepMissing);
    console.log('backfill attempt fresh: an item whose job ended during the sweep is not queued again');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
