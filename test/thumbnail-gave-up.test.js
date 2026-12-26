'use strict';
// thumbnail.regenerate judges a source by the bytes its store really holds, and keeps a give-up.
//  - Size: a remote copy is measured by the provider's HEAD of the copy that was chosen, not the size the row recorded
//    (missing on some rows, stale on others). The recorded size is used only when the HEAD cannot say.
//  - Give-up: after three failed draws from the same verified bytes the item saves that fingerprint
//    (thumbnail_gave_up). The failures were only counted over the last week and their jobs are pruned, so the same
//    file was drawn from again; now neither a later ask, a restart nor the backfill queues a job for it, and a replaced
//    file is tried again.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-thumbgaveup-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_INVARIANT_SCAN_HOURS: '0',
    });
    const db = require('../server/db/database');
    const queue = require('../server/jobs/queue');
    const thumbJob = require('../server/jobs/thumbnail');
    const storage = require('../server/vod/vod-storage');
    const thumbs = require('../server/thumbnails/thumbnail-service');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-gaveup' });
    await db.upsertApp({ app_id: 'gu', api_key: 'gu-key-gaveup' });
    const V = process.env.VOD_PATH;

    // The service migrates at boot and the SDK refuses two migrations with one number: main took 0059.
    const numbers = fs.readdirSync(path.join(__dirname, '../migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f)).map((f) => f.slice(0, 4));
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
    assert.ok(fs.existsSync(path.join(__dirname, '../migrations/0060_thumbnail_gave_up.sql')), 'the give-up is migration 0060');

    // The stores and ffmpeg are stubs: a HEAD answer per key, and a frame drawer that counts its runs.
    const heads = new Map();
    let draws = 0, drawOk = false;
    storage.headObject = async (provider, key) => {
        const h = heads.get(`${provider}:${key}`);
        if (h instanceof Error) throw h;
        return h === undefined ? null : h;
    };
    storage.resolveMediaSource = async (v) => {
        const local = path.join(V, path.basename(v.file_path || ''));
        if (v.file_path && fs.existsSync(local)) return { kind: 'file', value: local };
        if (v.storage_provider && v.storage_provider !== 'local') return { kind: 'url', value: `https://store.example/${v.storage_key}?sig=1`, provider: v.storage_provider, key: v.storage_key };
        return null;
    };
    thumbs.hasVideoStream = async () => true;
    thumbs.generateVodThumbnail = async (id) => {
        draws++;
        if (!drawOk) return null;
        const url = `/t/vod-${id}-${Date.now()}.jpg`;
        fs.writeFileSync(path.join(process.env.THUMBNAILS_PATH, path.basename(url)), Buffer.alloc(64, 1));
        await db.run('UPDATE vods SET thumbnail_url = ? WHERE id = ?', [url, id]);
        return url;
    };

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const post = (appId, p) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/v1/${appId}/thumbnails/${p}`, method: 'POST',
            headers: { Authorization: `Bearer ${appId}-key-gaveup`, 'Content-Length': 0 } },
        (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b || '{}') })); });
        req.on('error', reject);
        req.end();
    });
    const remoteVod = async (appId, key, recorded, health = 'ok') => Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status, storage_provider, storage_key)
        VALUES (?, 't', ?, ?, 1, 'public', ?, 'b2', ?) RETURNING id`, [appId, path.join(V, `${key}-offloaded.webm`), recorded, health, `vods/${key}.webm`])).lastInsertRowid);
    const jobCount = async (appId) => Number((await db.get('SELECT COUNT(*) AS n FROM media_jobs WHERE app_id = ?', [appId])).n);

    try {
        // 1. A B2 copy whose row recorded no size: the HEAD says 526 bytes, a header and no frame. 404 before any draw
        //    (it used to go to ffmpeg, fail as generate_failed and be asked again every few hours).
        const noSize = await remoteVod('live', 'no-size', null);
        heads.set('b2:vods/no-size.webm', { size: 526, etag: '"a1"' });
        draws = 0;
        const r1 = await post('live', `vod/${noSize}`);
        assert.strictEqual(r1.status, 404, JSON.stringify(r1.body));
        assert.match(r1.body.reason, /too small to hold a picture \(526 bytes\)/, 'the stored size, from the provider');
        assert.strictEqual(draws, 0, 'no draw from a 526-byte copy');

        // 2. A copy recorded small (stale) whose store now holds a full file: drawn, and not rated empty.
        const stale = await remoteVod('live', 'stale-small', 526);
        heads.set('b2:vods/stale-small.webm', { size: 900 * 1024, etag: '"b1"' });
        draws = 0; drawOk = true;
        const r2 = await post('live', `vod/${stale}`);
        assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
        assert.strictEqual(draws, 1, 'the real stored size is enough to draw');
        assert.notStrictEqual((await db.get('SELECT health_status FROM vods WHERE id = ?', [stale])).health_status, 'zero_byte', 'not rated empty by a stale row');

        // 3. The HEAD cannot say (it failed, or answered no length): the recorded size still decides, as before.
        const headDown = await remoteVod('live', 'head-down', 526);
        heads.set('b2:vods/head-down.webm', new Error('HEAD timed out'));
        const r3 = await post('live', `vod/${headDown}`);
        assert.strictEqual(r3.status, 404, JSON.stringify(r3.body));
        assert.match(r3.body.reason, /\(526 bytes\)/, 'a failed HEAD falls back to the recorded size');
        const noLength = await remoteVod('live', 'no-length', 4096);
        heads.set('b2:vods/no-length.webm', { size: 0, etag: '"c1"' });
        draws = 0;
        assert.strictEqual((await post('live', `vod/${noLength}`)).status, 200, 'a HEAD with no length is not an empty file');
        assert.strictEqual(draws, 1);

        // 4. The same rule for a sibling part on B2 with no recorded size: its HEAD says it has a whole file, so it is the
        //    source for a part whose own file is gone (it used to be passed over for its missing size).
        const goneOriginal = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status)
            VALUES ('live', 't', ?, 5000, 1, 'public', 'missing_file') RETURNING id`, [path.join(V, 'sibling-case-gone.webm')])).lastInsertRowid);
        const sib = await remoteVod('live', 'sibling-unsized', null);
        heads.set('b2:vods/sibling-unsized.webm', { size: 64 * 1024, etag: '"d1"' });
        const rec = await require('../server/objects/model').createObject({ app_id: 'live', kind: 'asset' });
        await db.run("INSERT INTO media_recordings (object_id, app_id, group_key) VALUES (?, 'live', 'gave-up-sibling-fixture')", [rec]);
        await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 1, ?, 0, 0)', [rec, goneOriginal]);
        await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, 2, ?, 0, 0)', [rec, sib]);
        const sibCheck = await thumbJob.checkSource('live', 'vod', goneOriginal);
        assert.strictEqual(sibCheck.ok, true, JSON.stringify(sibCheck));
        assert.strictEqual(sibCheck.sourceId, sib, 'the unsized B2 sibling is measured by its store and used');

        // 5. The give-up is kept. A file ffmpeg read and drew no frame from three times (VOD 6030 on 2026-11-02: 47 failed
        //    jobs): each failure says so (no_frame). Failures that never read the bytes are thumbnail-gave-up-unread's.
        const stubbornFile = path.join(V, 'stubborn.webm');
        fs.writeFileSync(stubbornFile, Buffer.alloc(4096, 7));
        const stubborn = Number((await db.run(`INSERT INTO vods (app_id, title, file_path, file_size, is_public, visibility, health_status, created_at)
            VALUES ('gu', 't', ?, 4096, 1, 'public', 'ok', '2026-01-01 00:00:00') RETURNING id`, [stubbornFile])).lastInsertRowid);
        const sig = (await thumbJob.checkSource('gu', 'vod', stubborn)).sourceSig;
        for (let i = 0; i < thumbJob.GIVE_UP_AFTER; i++) {
            await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params, result, error_code, error, attempts, max_attempts)
                VALUES (?, 'gu', 'thumbnail.regenerate', 'failed', ?, ?, 'generate_failed', 'Failed to generate thumbnail', 1, 1)`,
            [`mjob_gaveup_${i}`, JSON.stringify({ kind: 'vod', id: stubborn }), JSON.stringify({ source_sig: sig, no_frame: true })]);
        }
        draws = 0; drawOk = false;
        const g1 = await post('gu', `vod/${stubborn}`);
        assert.strictEqual(g1.status, 404, JSON.stringify(g1.body));
        assert.match(g1.body.reason, /3 tries this week/);
        assert.strictEqual((await db.get('SELECT thumbnail_gave_up FROM vods WHERE id = ?', [stubborn])).thumbnail_gave_up, sig, 'saved with the bytes it was about');

        // A week on, or after the prune: the failed jobs are gone. Asked again, twice at once, and by the backfill.
        await db.run("DELETE FROM media_jobs WHERE app_id = 'gu'");
        const [a, b] = await Promise.all([post('gu', `vod/${stubborn}`), post('gu', `vod/${stubborn}`)]);
        for (const r of [a, b]) {
            assert.strictEqual(r.status, 404, JSON.stringify(r.body));
            assert.strictEqual(r.body.code, 'media.unavailable');
            assert.match(r.body.reason, /3 tries on the same file/);
            assert.strictEqual(r.body.job_id, undefined, 'no job for a file it gave up on');
        }
        const swept = await thumbJob.sweepMissing({ appId: 'gu', minAgeMs: 0 });
        assert.strictEqual(swept.queued, 0, 'the backfill queues nothing for it');
        assert.strictEqual(await jobCount('gu'), 0, 'not one job row');
        // A job queued anyway (the v2 jobs API, ?force=1) draws nothing from those bytes either.
        const forced = await queue.enqueue({ appId: 'gu', type: 'thumbnail.regenerate', params: { kind: 'vod', id: stubborn }, maxAttempts: 1, createdBy: 'test' });
        await require('../server/jobs/worker').runNow(forced.job.id);
        const ran = queue.parseJson((await queue.get(forced.job.id)).result, {});
        assert.deepStrictEqual([ran.reason, ran.source_sig], ['media_unavailable', sig]);
        assert.strictEqual(draws, 0, 'no draw after the give-up');

        // A replaced file is new bytes: it is tried again, and its picture is made.
        await new Promise((r) => setTimeout(r, 10));
        fs.writeFileSync(stubbornFile, Buffer.alloc(8192, 9));
        drawOk = true;
        const fresh = await post('gu', `vod/${stubborn}`);
        assert.strictEqual(fresh.status, 200, JSON.stringify(fresh.body));
        assert.strictEqual(draws, 1, 'the replaced file is drawn from');

        // An unverified source (a failed HEAD) is never saved as given up, whatever its failures.
        const flaky = await remoteVod('gu', 'flaky-head', 4096);
        heads.set('b2:vods/flaky-head.webm', new Error('HEAD down'));
        const flakySig = (await thumbJob.checkSource('gu', 'vod', flaky)).sourceSig;
        assert.match(String(flakySig), /:unknown$/);
        for (let i = 0; i < thumbJob.GIVE_UP_AFTER; i++) {
            await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, params, result, error_code, error, attempts, max_attempts)
                VALUES (?, 'gu', 'thumbnail.regenerate', 'failed', ?, ?, 'generate_failed', 'Failed to generate thumbnail', 1, 1)`,
            [`mjob_flaky_${i}`, JSON.stringify({ kind: 'vod', id: flaky }), JSON.stringify({ source_sig: flakySig, no_frame: true })]);
        }
        await post('gu', `vod/${flaky}`);
        assert.strictEqual((await db.get('SELECT thumbnail_gave_up FROM vods WHERE id = ?', [flaky])).thumbnail_gave_up, null, 'nothing saved for unseen bytes');

        console.log('✅ thumbnails: the stored size by its store, and a give-up kept with the bytes it was about');
    } finally {
        server.close();
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
