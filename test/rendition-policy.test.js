'use strict';
// Optional renditions are source-only by default (server/objects/rendition-grants.js). With MEDIA_RENDITIONS on, a
// lower rung is queued, run and listed only for an object an administrator approved it for, after reading its
// CPU/storage estimate; rows made before an approval was needed are stored but not listed; a failed rung leaves the
// source playing; a withdrawn approval stops the queued job and a later approval gets a new job, not a replay.
// No ffmpeg: the timeline rows are written directly.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-rendition-policy-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    for (const [k, n] of [['VOD_PATH', 'vods'], ['CLIPS_PATH', 'clips'], ['FILES_PATH', 'files'], ['THUMBNAILS_PATH', 'thumbnails'], ['PASTES_PATH', 'pastes'], ['OBJECTS_PATH', 'objects']]) process.env[k] = dir(n);
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.MEDIA_INVARIANT_SCAN_HOURS = '0';
    process.env.MEDIA_HLS_ENABLED = '1';
    process.env.MEDIA_RENDITIONS = '1';
    process.env.MEDIA_HLS_STARTUP_SECONDS = '0';
    for (const p of ['B2', 'R2']) for (const k of ['ENDPOINT', 'BUCKET', 'KEY_ID', 'APP_KEY', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) process.env[`MEDIA_${p}_${k}`] = '';

    // The approvals table is migration 0072. Migrate refuses a migration numbered below one a database already applied,
    // and two files with one number are one migration id, so it must come after every migration main had shipped when
    // this was merged (up to 0071, job item attempts; 0070 is the content visitors seen), share its number with
    // none, and apply on a database that ran only the migrations numbered below it.
    const migDir = path.join(__dirname, '../migrations');
    const MINE = '0072_rendition_grants.sql';
    assert.ok(fs.existsSync(path.join(migDir, MINE)), 'the approvals are migration 0072');
    assert.deepStrictEqual(fs.readdirSync(migDir).filter((f) => f.startsWith('0072_')), [MINE], 'one migration numbered 0072');
    assert.deepStrictEqual(fs.readdirSync(migDir).filter((f) => f.endsWith('_rendition_grants.sql')), [MINE], 'the approvals under one number only');
    for (const shipped of ['0060_thumbnail_gave_up.sql', '0062_no_good_copy_indexes.sql', '0063_b2_read_refusals.sql', '0064_transcript_index_pushes.sql', '0066_crawler_b2_read_days.sql', '0067_location_provider_checksum.sql', '0068_b2_cap_alert_days.sql', '0070_content_visitors_seen.sql', '0071_media_jobs_item_attempts.sql']) {
        assert.ok(fs.existsSync(path.join(migDir, shipped)), `${shipped} is on main`);
        assert.ok(shipped < MINE, `${shipped} is numbered below the approvals`);
    }
    {
        const { createDb } = require('openvibe-sdk/db');
        const quiet = { log() {}, warn() {}, error() {} };
        const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-0072-'));
        for (const f of fs.readdirSync(migDir)) if (f.endsWith('.sql') && f < MINE) fs.copyFileSync(path.join(migDir, f), path.join(before, f));
        const mdb = createDb({ pglite: true, service: 'rendition-grants-migration-test' });
        await mdb.migrate({ dir: before, log: quiet });
        fs.copyFileSync(path.join(migDir, MINE), path.join(before, MINE));
        const step = await mdb.migrate({ dir: before, log: quiet });
        assert.deepStrictEqual(step.applied.map((a) => a.id), ['0072'], 'the approvals apply after the migrations below them');
        assert.ok(await mdb.value("SELECT to_regclass('media_rendition_grants')::text"), 'the approvals table exists');
        await mdb.close();
        fs.rmSync(before, { recursive: true, force: true });
    }

    const config = require('../server/config');
    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-policy' });
    await db.upsertApp({ app_id: 'other', api_key: 'other-key-policy' });
    const model = require('../server/objects/model');
    const queue = require('../server/jobs/queue');
    require('../server/jobs/types');
    const worker = require('../server/jobs/worker');
    const hls = require('../server/objects/hls');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/admin/storage', require('../server/admin/routes'));
    app.use('/api/v2/:app/jobs', require('../server/jobs/routes'));
    app.use('/o', require('../server/objects/routes').publicRouter);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { body, key = 'live-key-policy', headers = {} } = {}) => {
        const res = await fetch(api + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const master = async (id) => { const r = await fetch(`${api}/o/${id}/master.m3u8`); return { status: r.status, text: await r.text() }; };
    const rendJobs = async (id) => db.all("SELECT * FROM media_jobs WHERE job_type = 'rendition.create' AND object_id = ? ORDER BY created_at, id", [id]);
    // Each row names a real local file, so a segment the route may serve answers 200 with its bytes.
    const rows = async (id, rendition, n) => {
        for (let seq = 0; seq <= n; seq++) {
            const name = seq ? `00000${seq}.m4s` : 'init.mp4';
            const local = path.join(dir(`segs/${id}/${rendition}`), name);
            fs.writeFileSync(local, `${id}/${rendition}/${name}`);
            await db.run(`INSERT INTO media_timeline (object_id, rendition, seq, name, start_ms, end_ms, key, byte_length, sha256, local_path)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, rendition, seq, name, seq ? (seq - 1) * 2000 : 0, seq * 2000,
                `${id}/${rendition}/${seq}`, seq ? 100000 : 900, `${rendition}${seq}`.padEnd(64, '0'), local]);
        }
    };
    // The rung's init and a media segment, fetched by their predictable names: [status, status].
    const segs = async (id, rendition = '720p') => Promise.all(['init.mp4', '000001.m4s'].map(async (n) => (await fetch(`${api}/o/${id}/${rendition}/${n}`)).status));
    // A ready 1080p video with a 6 s source timeline.
    const video = async (extraRows = null) => {
        const id = await model.createObject({ app_id: 'live', owner_user_id: 5, visibility: 'public', lifecycle_status: 'ready', kind: 'file', mime_type: 'video/mp4', size_bytes: 50000000,
            metadata: { duration_seconds: 6, renditions: { source: { width: 1920, height: 1080, codecs: 'avc1.640028' } } } });
        await rows(id, 'source', 3);
        if (extraRows) await rows(id, extraRows, 3);
        return id;
    };

    // ── Born before: 720p rows from the release without approvals are stored, not listed, not queued, not served ──
    const old = await video('720p');
    assert.strictEqual(await hls.discoveryForObject(await model.getObject(old)) !== null, true, 'download?format=json still answers the source playlist');
    const m0 = await master(old);
    assert.strictEqual(m0.status, 200);
    assert.ok(m0.text.includes('source/index.m3u8') && !m0.text.includes('720p'), m0.text);
    assert.strictEqual((await fetch(`${api}/o/${old}/720p/index.m3u8`)).status, 404, 'an unapproved rung is not offered by its own URL');
    assert.deepStrictEqual(await segs(old), [404, 404], 'nor are its stored init and segments served by their names');
    assert.deepStrictEqual(await segs(old, 'source'), [200, 200], 'while the source segments play');
    assert.strictEqual((await rendJobs(old)).length, 0, 'neither the download nor the master path queued a job');
    const posted = await call('POST', '/api/v2/live/jobs', { body: { type: 'rendition.create', object_id: old, params: { rendition: '720p' } } });
    assert.deepStrictEqual([posted.status, posted.body && posted.body.code], [409, 'media.rendition.not_approved'], JSON.stringify(posted.body));
    assert.strictEqual((await rendJobs(old)).length, 0, 'a posted job is refused too');
    console.log('✅ no approval: no job (lazy or posted), no playlist entry, and the stored 720p init/segments are not served');

    // ── Nor packed: object.pack of an unapproved rung is refused when posted and when it runs; the source still packs ──
    const packJobs = async (id) => db.all("SELECT * FROM media_jobs WHERE job_type = 'object.pack' AND object_id = ? ORDER BY created_at, id", [id]);
    const packPosted = await call('POST', '/api/v2/live/jobs', { body: { type: 'object.pack', object_id: old, params: { rendition: '720p' } } });
    assert.deepStrictEqual([packPosted.status, packPosted.body && packPosted.body.code], [409, 'media.rendition.not_approved'], JSON.stringify(packPosted.body));
    assert.strictEqual((await packJobs(old)).length, 0, 'a posted pack of an unapproved rung is refused');
    const sourcePack = await call('POST', '/api/v2/live/jobs', { body: { type: 'object.pack', object_id: old, params: { rendition: 'source' } } });
    assert.ok(sourcePack.status === 200 || sourcePack.status === 201 || sourcePack.status === 202, `the source still packs (${sourcePack.status} ${JSON.stringify(sourcePack.body)})`);
    // A pack queued without the route (an older queue row, or one queued before a withdrawal) is refused when it runs.
    const stale = await queue.enqueue({ appId: 'live', type: 'object.pack', objectId: old, params: { rendition: '720p' }, createdBy: 'system:timeline' });
    const staleRun = await worker.runNow(stale.job.id);
    assert.deepStrictEqual([staleRun.status, staleRun.error_code], ['failed', 'media.rendition.not_approved'], 'an unapproved rung is not packed when the job runs');
    assert.strictEqual((await db.all("SELECT * FROM media_timeline WHERE object_id = ? AND rendition = '720p' AND packed_object_id IS NOT NULL", [old])).length, 0, 'no 720p row was packed');
    console.log('✅ no approval: object.pack of the stored 720p rung is refused when posted and when run; the source still packs');

    // ── The estimate comes first, and approval must name it ──
    const v = await video();
    // Not approved and not made: playing it (the master playlist, download?format=json) queues no job.
    assert.ok(!(await master(v)).text.includes('720p'));
    await hls.discoveryForObject(await model.getObject(v));
    assert.strictEqual(await require('../server/objects/timeline-queue').queueRendition('live', v), null, 'nothing to queue without an approval');
    assert.strictEqual((await rendJobs(v)).length, 0, 'a play request never queues an unapproved rung');
    const st = await call('GET', `/api/v1/live/admin/storage/renditions/${v}`);
    assert.strictEqual(st.status, 200, JSON.stringify(st.body));
    assert.deepStrictEqual([st.body.default, st.body.renditions_enabled, st.body.renditions.length], ['source', true, 1]);
    const est = st.body.renditions[0];
    assert.deepStrictEqual([est.rendition, est.approved, est.readiness, est.applicable, est.cpu_seconds, est.storage_bytes, est.source.seconds],
        ['720p', false, 'off', true, 9, 2040000, 6], JSON.stringify(est));
    assert.ok(/^[0-9a-f]{16}$/.test(est.estimate_id));
    const blind = await call('PUT', `/api/v1/live/admin/storage/renditions/${v}/720p`, { body: { approved_by: 'admin:1' } });
    assert.deepStrictEqual([blind.status, blind.body.code], [409, 'media.rendition.estimate_changed'], 'no approval without the estimate just read');
    const user = await call('PUT', `/api/v1/live/admin/storage/renditions/${v}/720p`, { body: { approved_by: 'creator', estimate_id: est.estimate_id }, headers: { 'X-OV-User-Id': '5' } });
    assert.strictEqual(user.status, 403, 'a call on behalf of a user (the creator) cannot approve');
    const foreign = await call('PUT', `/api/v1/other/admin/storage/renditions/${v}/720p`, { key: 'other-key-policy', body: { approved_by: 'x', estimate_id: est.estimate_id } });
    assert.strictEqual(foreign.status, 404, 'another tenant cannot name the object');
    assert.strictEqual((await call('PUT', `/api/v1/live/admin/storage/renditions/${v}/1080p`, { body: { approved_by: 'a', estimate_id: est.estimate_id } })).status, 404);
    assert.strictEqual((await db.all('SELECT * FROM media_rendition_grants')).length, 0, 'nothing approved yet');
    config.hls.renditions = false;
    const offPut = await call('PUT', `/api/v1/live/admin/storage/renditions/${v}/720p`, { body: { approved_by: 'admin:1', estimate_id: est.estimate_id } });
    assert.deepStrictEqual([offPut.status, offPut.body.code], [409, 'media.renditions.disabled'], 'no approval while the server switch is off');
    config.hls.renditions = true;
    console.log('✅ the CPU/storage estimate is shown first; approval needs its estimate_id, the app key and the switch on');

    // ── Two approvals at once: one row, one job ──
    const both = await Promise.all([1, 2].map(() => call('PUT', `/api/v1/live/admin/storage/renditions/${v}/720p`, { body: { approved_by: 'admin:1', estimate_id: est.estimate_id } })));
    assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 201], JSON.stringify(both.map((r) => r.body)));
    assert.strictEqual((await db.all('SELECT * FROM media_rendition_grants WHERE object_id = ?', [v])).length, 1);
    let jobs = await rendJobs(v);
    assert.strictEqual(jobs.length, 1, 'one job for the approval');
    assert.strictEqual(both[0].body.renditions[0].readiness, 'queued');
    assert.ok(!(await master(v)).text.includes('720p'), 'approved but not made yet: not listed');
    console.log('✅ two approvals at once make one approval and one job; not listed until it is made');

    // ── The job fails: the source keeps playing and the failure is shown ──
    await db.run("UPDATE media_jobs SET status = 'failed', error_code = 'ffmpeg_failed' WHERE id = ?", [jobs[0].id]);
    const mf = await master(v);
    assert.strictEqual(mf.status, 200);
    assert.ok(mf.text.includes('source/index.m3u8') && !mf.text.includes('720p'), mf.text);
    const sf = (await call('GET', `/api/v1/live/admin/storage/renditions/${v}`)).body.renditions[0];
    assert.deepStrictEqual([sf.readiness, sf.error_code, sf.approved, sf.approved_by], ['failed', 'ffmpeg_failed', true, 'admin:1']);
    console.log('✅ a failed rung leaves the source playing and only the source listed');

    // ── Made and approved: listed, with the actual bytes ──
    await rows(v, '720p', 3);
    const mr = await master(v);
    assert.ok(mr.text.includes('source/index.m3u8') && mr.text.includes('720p/index.m3u8'), mr.text);
    assert.strictEqual((await fetch(`${api}/o/${v}/720p/index.m3u8`)).status, 200);
    assert.deepStrictEqual(await segs(v), [200, 200], 'approved: its init and segments are served');
    assert.strictEqual(await (await fetch(`${api}/o/${v}/720p/000001.m4s`)).text(), `${v}/720p/000001.m4s`, 'with the stored bytes');
    const sr = (await call('GET', `/api/v1/live/admin/storage/renditions/${v}`)).body.renditions[0];
    assert.deepStrictEqual([sr.readiness, sr.actual.segments, sr.actual.storage_bytes], ['ready', 3, 300000]);
    console.log('✅ an approved rung that exists is listed and its segments served, with its actual storage');

    // ── Withdrawn: unlisted at once, rows and source kept; its queued job is refused when it runs ──
    const w = await call('DELETE', `/api/v1/live/admin/storage/renditions/${v}/720p`);
    assert.deepStrictEqual([w.status, w.body.withdrawn, w.body.renditions[0].readiness, w.body.renditions[0].stored_bytes], [200, true, 'off', 300000]);
    assert.ok(!(await master(v)).text.includes('720p'), 'withdrawn: not listed');
    assert.strictEqual((await fetch(`${api}/o/${v}/720p/index.m3u8`)).status, 404);
    assert.deepStrictEqual(await segs(v), [404, 404], 'withdrawn: its kept init and segments are no longer served');
    assert.strictEqual((await db.all("SELECT * FROM media_timeline WHERE object_id = ? AND rendition = '720p'", [v])).length, 4, 'the 720p rows are kept');
    assert.strictEqual((await db.all("SELECT * FROM media_timeline WHERE object_id = ? AND rendition = 'source'", [v])).length, 4, 'the source is untouched');

    const q = await video();
    const qe = (await call('GET', `/api/v1/live/admin/storage/renditions/${q}`)).body.renditions[0];
    assert.strictEqual((await call('PUT', `/api/v1/live/admin/storage/renditions/${q}/720p`, { body: { approved_by: 'admin:1', estimate_id: qe.estimate_id } })).status, 201);
    const queued = (await rendJobs(q))[0];
    assert.strictEqual((await call('DELETE', `/api/v1/live/admin/storage/renditions/${q}/720p`)).status, 200);
    const ran = await worker.runNow(queued.id);
    assert.deepStrictEqual([ran.status, ran.error_code], ['failed', 'media.rendition.not_approved'], 'a job queued before the withdrawal does not run');
    // Approved again: a new job, not the replay of the refused one.
    const qe2 = (await call('GET', `/api/v1/live/admin/storage/renditions/${q}`)).body.renditions[0];
    assert.strictEqual((await call('PUT', `/api/v1/live/admin/storage/renditions/${q}/720p`, { body: { approved_by: 'admin:2', estimate_id: qe2.estimate_id } })).status, 201);
    jobs = await rendJobs(q);
    assert.strictEqual(jobs.length, 2, 'the new approval queued a new job');
    assert.notStrictEqual(jobs[1].idempotency_key, jobs[0].idempotency_key);
    assert.strictEqual(jobs[1].status, 'queued');
    const wPack = await call('POST', '/api/v2/live/jobs', { body: { type: 'object.pack', object_id: v, params: { rendition: '720p' } } });
    assert.deepStrictEqual([wPack.status, wPack.body && wPack.body.code], [409, 'media.rendition.not_approved'], 'withdrawn: its kept rows are not packed either');

    console.log('✅ withdrawing unlists and stops serving its segments at once, keeps rows and source, stops the queued job; a new approval gets a new job');

    // ── The approval lookup fails while the job runs: the job is retried, not failed for good as "not approved" ──
    // (its idempotency key would otherwise answer every later play request with that failed job until re-approval)
    const flaky = await video();
    const fe = (await call('GET', `/api/v1/live/admin/storage/renditions/${flaky}`)).body.renditions[0];
    assert.strictEqual((await call('PUT', `/api/v1/live/admin/storage/renditions/${flaky}/720p`, { body: { approved_by: 'admin:1', estimate_id: fe.estimate_id } })).status, 201);
    const fj = (await rendJobs(flaky))[0];
    const realGet = db.get;
    db.get = async (sql, params) => (/media_rendition_grants/.test(sql) ? Promise.reject(new Error('lookup down')) : realGet(sql, params));
    let fr;
    try { fr = await worker.runNow(fj.id); } finally { db.get = realGet; }
    fr = await queue.get(fj.id);
    assert.notStrictEqual(fr.error_code, 'media.rendition.not_approved', 'an unreadable approval is not a withdrawn one');
    assert.strictEqual(fr.status, 'queued', `a failed approval lookup is retried (${fr.status} ${fr.error_code})`);
    assert.notStrictEqual((await call('GET', `/api/v1/live/admin/storage/renditions/${flaky}`)).body.renditions[0].readiness, 'failed');
    console.log('✅ an approval lookup that fails inside the job retries the job instead of refusing it for good');

    // ── An approval lookup that fails counts as none: source only, nothing queued ──
    const realAll = db.all;
    db.all = async (sql, params) => (/media_rendition_grants/.test(sql) ? Promise.reject(new Error('lookup down')) : realAll(sql, params));
    try {
        const broken = await video('720p');
        await db.run("INSERT INTO media_rendition_grants (app_id, object_id, rendition, grant_id, estimate, granted_by) VALUES ('live', ?, '720p', 'g', '{}', 'a')", [broken]);
        const mb = await master(broken);
        assert.deepStrictEqual([mb.status, mb.text.includes('source/index.m3u8'), mb.text.includes('720p')], [200, true, false], mb.text);
        const unmade = await video();
        await db.run("INSERT INTO media_rendition_grants (app_id, object_id, rendition, grant_id, estimate, granted_by) VALUES ('live', ?, '720p', 'g', '{}', 'a')", [unmade]);
        assert.strictEqual(await require('../server/objects/timeline-queue').queueRendition('live', unmade), null);
        assert.strictEqual((await rendJobs(unmade)).length, 0);
    } finally { db.all = realAll; }
    console.log('✅ an approval lookup that fails is read as "not approved": source only, nothing queued');
    // The single-row lookup of the playlist and segment routes fails: not approved, 404, while the source plays.
    {
        const granted = await video('720p');
        await db.run("INSERT INTO media_rendition_grants (app_id, object_id, rendition, grant_id, estimate, granted_by) VALUES ('live', ?, '720p', 'g', '{}', 'a')", [granted]);
        assert.deepStrictEqual(await segs(granted), [200, 200], 'approved: served');
        const realGet = db.get;
        db.get = async (sql, params) => (/media_rendition_grants/.test(sql) ? Promise.reject(new Error('lookup down')) : realGet(sql, params));
        try {
            assert.deepStrictEqual(await segs(granted), [404, 404], 'an unreadable approval serves no rung segment');
            assert.strictEqual((await fetch(`${api}/o/${granted}/720p/index.m3u8`)).status, 404, 'nor its playlist');
            assert.deepStrictEqual(await segs(granted, 'source'), [200, 200], 'the source still plays');
        } finally { db.get = realGet; }
    }
    console.log('✅ an approval lookup that fails serves no rung playlist or segment; the source plays');

    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('rendition policy: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
