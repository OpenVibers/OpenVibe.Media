'use strict';
// An item's latest preview/thumbnail job is read from an index, once per backfill window (12-28). Production, 11-18 to
// 12-28: "the newest preview.make job of this vod" was the database's busiest statement, 2.1 million reads at 22 ms
// (13 hours), each reading every job of the tenant and type, and the backfills asked it again for every candidate of
// their window every few minutes. This test fills media_jobs with 12000 rows and checks: the one-item statement and
// the batched read both plan on idx_media_jobs_item_attempts (migration 0071) and not on a scan of media_jobs; the
// batched read answers exactly what the one-item read answered (newest by created_at, then id); and each sweep reads
// the jobs of its whole window in one statement, not one per item.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-job-attempts-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0', MEDIA_UPLOAD_MIN_FREE_MB: '0',
    });
    const db = require('../server/db/database');
    const { latestAttempts } = require('../server/jobs/attempts');
    const previewJob = require('../server/jobs/preview');
    const thumbnailJob = require('../server/jobs/thumbnail');
    const owner = globalThis.__ovMediaTestDbAsOwner;
    for (const app of ['live', 'other', 'sweep']) await db.upsertApp({ app_id: app, api_key: `${app}-key` });

    // 12000 jobs: two tenants, three types, 100 vods and 100 clips with about 20 attempts each; pairs of one item's
    // attempts share a created_at, so the id breaks the tie as it did in the one-item read.
    await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params, created_at)
        SELECT 'job-' || lpad(g::text, 6, '0'), CASE WHEN g % 10 = 0 THEN 'other' ELSE 'live' END,
            (ARRAY['preview.make', 'thumbnail.regenerate', 'object.cmaf'])[1 + g % 3],
            (ARRAY['succeeded', 'failed', 'failed', 'cancelled'])[1 + (g / 3) % 4],
            json_build_object('kind', CASE WHEN (g / 12) % 2 = 0 THEN 'vod' ELSE 'clip' END, 'id', (g / 24) % 100,
                'pad', repeat('x', 120))::text,
            to_char(timestamp '2026-11-18 00:00:00' + (g / 6) * interval '1 minute', 'YYYY-MM-DD HH24:MI:SS')
        FROM generate_series(1, 12000) AS g`);
    await owner('ANALYZE media_jobs');

    // The statement production measured, as preview.js and thumbnail.js sent it before this change.
    const oneItem = `SELECT status, error_code, result, created_at FROM media_jobs
        WHERE app_id = ? AND job_type = ? AND params::jsonb ->> 'kind' = ? AND params::jsonb ->> 'id' = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`;
    const plan = async (sql, params) => (await db.all(`EXPLAIN ${sql}`, params)).map((r) => Object.values(r)[0]).join('\n');
    const batched = async (fn) => {
        const seen = [];
        const original = db.all;
        db.all = async (sql, params = []) => { if (/params::jsonb ->> 'id'/.test(sql)) seen.push({ sql, params }); return await original(sql, params); };
        try { await fn(); } finally { db.all = original; }
        return seen;
    };
    const ids = Array.from({ length: 100 }, (_, i) => i).concat([999]);
    const [read] = await batched(() => latestAttempts('live', 'preview.make', 'vod', ids));
    assert.ok(read, 'latestAttempts reads media_jobs');

    // Without the index both reads scan the tenant's jobs; with it each item is one index entry.
    await owner('DROP INDEX idx_media_jobs_item_attempts');
    const before = await plan(oneItem, ['live', 'preview.make', 'vod', '7']);
    assert.ok(!before.includes('idx_media_jobs_item_attempts'), before);
    await owner(fs.readFileSync(path.join(__dirname, '../migrations/0071_media_jobs_item_attempts.sql'), 'utf8'));
    await owner('ANALYZE media_jobs');
    for (const type of ['preview.make', 'thumbnail.regenerate']) {
        for (const kind of ['vod', 'clip']) {
            const p = await plan(oneItem, ['live', type, kind, '7']);
            assert.ok(p.includes('idx_media_jobs_item_attempts') && !/Seq Scan on media_jobs/.test(p), `${type} ${kind}, one item:\n${p}`);
            assert.ok(!/\bSort\b/.test(p), `the index gives the newest first, no sort:\n${p}`);
        }
    }
    const after = await plan(read.sql, read.params);
    assert.ok(after.includes('idx_media_jobs_item_attempts') && !/Seq Scan on media_jobs/.test(after), `batched:\n${after}`);

    // The batched read answers what the one-item read answered, item by item.
    for (const type of ['preview.make', 'thumbnail.regenerate']) {
        for (const kind of ['vod', 'clip']) {
            const got = await latestAttempts('live', type, kind, ids);
            for (const id of ids) {
                const one = await db.get(oneItem, ['live', type, kind, String(id)]);
                assert.deepStrictEqual(got.get(String(id)) || null, one ? { ...one } : null, `${type} ${kind} ${id}`);
            }
            assert.ok(!got.has('999'), 'an item with no job is not in the answer');
        }
    }
    assert.strictEqual((await latestAttempts('live', 'preview.make', 'vod', [])).size, 0, 'no items, no read');

    // The sweeps: 40 public vods whose picture file is gone and that have no preview; each has a preview job that
    // failed an hour ago (not due) and a thumbnail job still running. Each sweep reads their jobs once, not 40 times.
    const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const vods = [];
    for (let i = 0; i < 40; i++) {
        vods.push(Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, duration_seconds, thumbnail_url,
                health_status, is_recording, is_public, visibility, audio_only, created_at)
            VALUES ('sweep', ?, ?, 4096, 60, '/t/vod-gone-1.jpg', 'ok', 0, 1, 'public', false, ?) RETURNING id`,
        [`vod ${i}`, path.join(process.env.VOD_PATH, `v${i}.mp4`), hourAgo])).lastInsertRowid));
    }
    for (const id of vods) {
        await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, error_code, params, created_at)
            VALUES (?, 'sweep', 'preview.make', 'failed', 'encode_failed', ?, ?), (?, 'sweep', 'thumbnail.regenerate', 'running', NULL, ?, ?)`,
        [`p-${id}`, JSON.stringify({ kind: 'vod', id }), hourAgo, `t-${id}`, JSON.stringify({ kind: 'vod', id }), hourAgo]);
    }
    const reads = async (fn) => {
        const seen = [];
        const original = { get: db.get, all: db.all };
        for (const f of ['get', 'all']) db[f] = async (sql, params = []) => { if (/params::jsonb ->> 'id'/.test(sql)) seen.push(sql); return await original[f](sql, params); };
        let out;
        try { out = await fn(); } finally { Object.assign(db, original); }
        return { out, n: seen.length };
    };
    const now = Date.now();
    const preview = await reads(() => previewJob.sweepMissing({ appId: 'sweep', now, limit: 2 }));
    assert.deepStrictEqual(preview.out, { missing: 40, queued: 0 }, 'every vod lacks a preview, none is due');
    assert.strictEqual(preview.n, 1, `the preview sweep reads its window's jobs once (read ${preview.n} times)`);
    const thumbs = await reads(() => thumbnailJob.sweepMissing({ appId: 'sweep', now, limit: 2 }));
    assert.deepStrictEqual(thumbs.out, { missing: 40, queued: 0 }, 'every vod lacks a picture, each has a job running');
    assert.strictEqual(thumbs.n, 1, `the thumbnail sweep reads its window's jobs once (read ${thumbs.n} times)`);
    // Once a failed preview is due again (6 h later) the sweep queues it as before.
    const later = await previewJob.sweepMissing({ appId: 'sweep', now: now + 7 * 3600 * 1000, limit: 2 });
    assert.deepStrictEqual(later, { missing: 2, queued: 2 }, 'due items are queued, a batch at a time (the walk stops at the batch)');

    console.log(`job attempts index: before\n${before}\nafter (batched)\n${after}`);
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
