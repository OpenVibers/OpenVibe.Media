'use strict';
// Media job system (server/jobs): the schema-only media_jobs table is rebuilt; every state change
// commits with its media.job.* outbox row (and rolls back with it), whose payload is the event
// projection (ids, state, counters, ISO times, has_result; never params, result, error text, the
// idempotency key or who created/decided it); idempotency keys; retries with
// backoff, permanent failures, checkpoints; cancellation by the owner (queued at once, running through
// the abort signal) and not by anyone else; interrupted jobs are requeued at start; the v1 thumbnail
// route runs as a thumbnail.regenerate job and answers as before.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-jobs-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.PASTES_PATH = dir('pastes');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.MEDIA_JOBS_POLL_MS = '50';
    process.env.MEDIA_JOBS_LEASE_S = '30';
    process.env.MEDIA_INVARIANT_SCAN_HOURS = '0';


    const stub = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
            res.statusCode = 404; res.end('{}');
        });
    });

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms = 5000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) { if (await fn()) return true; await sleep(20); }
        return false;
    };

    (async () => {
        await new Promise((r) => stub.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${stub.address().port}`;
        const db = require('../server/db/database');
        const raw = db.getDb();


        await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
        await db.upsertApp({ app_id: 'games', api_key: 'games-key' });
        const events = require('../server/events');
        const relay = events.init({ eventsUrl: base, clientSecret: 's', networkUrl: base, intervalMs: 60000 });
        assert.ok(relay);
        const conn = db.getDb();
        const outbox = async () => (await conn.prepare('SELECT envelope FROM event_outbox ORDER BY id').all()).map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));
        const jobEvents = async (id) => (await outbox()).filter((e) => e.subject.type === 'job' && e.subject.id === id).map((e) => e.event_type);
        const jobPayloads = async (id) => (await outbox()).filter((e) => e.subject.type === 'job' && e.subject.id === id).map((e) => e.payload);
        // The media.job.* payload: exactly these fields. The rest stays behind the tenant-scoped jobs API.
        const EVENT_KEYS = ['app_id', 'attempts', 'cancel_requested', 'created_at', 'decided_at', 'error_code', 'finished_at', 'has_result',
            'id', 'max_attempts', 'object_id', 'run_after', 'started_at', 'status', 'type', 'updated_at'];
        const LEFT_OUT = ['params', 'idempotency_key', 'error', 'result', 'created_by', 'decided_by', 'owner_user_id'];
        const TIMES = ['run_after', 'decided_at', 'created_at', 'updated_at', 'started_at', 'finished_at'];
        const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
        const TRANSITION_STATUS = { proposed: 'proposed', queued: 'queued', started: 'running', retrying: 'queued', succeeded: 'succeeded', failed: 'failed', cancelled: 'cancelled' };
        const assertJobEvent = (env) => {
            const p = env.payload, what = `${env.event_type} ${p.id}`;
            assert.deepStrictEqual(Object.keys(p).sort(), EVENT_KEYS, `${what}: exactly the event projection`);
            for (const k of LEFT_OUT) assert.ok(!(k in p), `${what}: no ${k}`);
            for (const k of TIMES) assert.ok(p[k] === null || ISO.test(p[k]), `${what}: ${k} is ISO 8601 UTC or null (${p[k]})`);
            assert.ok(ISO.test(p.created_at) && ISO.test(p.updated_at), `${what}: created_at and updated_at are always set`);
            assert.strictEqual(typeof p.has_result, 'boolean');
            assert.strictEqual(p.status, TRANSITION_STATUS[env.event_type.slice('media.job.'.length)], `${what}: status`);
        };
        // The outbox insert fails inside the job's transaction (as a full disk or a constraint would).
        const realEnqueue = relay.enqueue;
        const failOutbox = (on) => { relay.enqueue = on ? async () => { throw new Error('outbox insert failed'); } : realEnqueue; };

        const queue = require('../server/jobs/queue');
        const worker = require('../server/jobs/worker');

        // Test job types.
        let flakyCalls = 0;
        queue.register('test.flaky', {
            lane: 'light', maxAttempts: 3, backoffS: () => 0,
            run: async (job, ctx) => {
                flakyCalls++;
                if (!ctx.checkpoint) { await ctx.saveCheckpoint({ step: 1 }); throw new Error('transient'); }
                return { resumed_from: ctx.checkpoint.step };
            },
        });
        queue.register('test.permanent', { lane: 'light', run: async () => { throw new queue.JobError('bad_input', 'will never work', { permanent: true }); } });
        queue.register('test.always', { lane: 'light', maxAttempts: 2, backoffS: () => 0, run: async () => { throw new Error('nope'); } });
        let release = null;
        queue.register('test.slow', {
            lane: 'heavy',
            run: (job, ctx) => new Promise((resolve, reject) => {
                release = resolve;
                ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
            }),
        });

        // ── 2. A state change and its event commit together ──
        const a = await queue.enqueue({ appId: 'live', type: 'test.flaky', params: { x: 1 }, createdBy: 'test' });
        assert.ok(a.created && /^mjob_[0-9A-HJKMNP-TV-Z]{26}$/.test(a.job.id));
        assert.deepStrictEqual(await jobEvents(a.job.id), ['media.job.queued']);
        const env = (await outbox()).find((e) => e.subject.id === a.job.id);
        assert.deepStrictEqual([env.source, env.priority, env.visibility, env.payload.type, env.payload.status, env.payload.app_id], ['media', 'low', 'internal', 'test.flaky', 'queued', 'live']);
        assertJobEvent(env);
        const aRow = await queue.get(a.job.id);
        assert.deepStrictEqual([env.payload.created_at, env.payload.updated_at], [aRow.created_at, aRow.updated_at].map((t) => new Date(`${t.replace(' ', 'T')}Z`).toISOString()), 'times are the row\'s, in ISO 8601 UTC');
        assert.deepStrictEqual([env.payload.attempts, env.payload.max_attempts, env.payload.error_code, env.payload.cancel_requested, env.payload.has_result, env.payload.object_id, env.payload.run_after, env.payload.started_at, env.payload.finished_at, env.payload.decided_at],
            [0, 3, null, false, false, null, null, null, null, null]);
        const q2 = await queue.enqueue({ appId: 'live', type: 'test.permanent' });
        failOutbox(true);
        await assert.rejects(async () => await queue.enqueue({ appId: 'live', type: 'test.flaky', params: { x: 2 } }), /outbox insert failed/);
        assert.strictEqual((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE params = '{\"x\":2}'")).n, 0, 'no job without its event');
        await assert.rejects(async () => await queue.cancel(q2.job.id, { by: 'x' }), /outbox insert failed/);
        failOutbox(false);
        assert.strictEqual((await queue.get(q2.job.id)).status, 'queued', 'a cancel whose event cannot be written changes nothing');
        console.log('✅ job state changes commit with their media.job.* outbox row, or not at all');

        // ── 3. Idempotency keys ──
        const k1 = await queue.enqueue({ appId: 'live', type: 'test.permanent', params: { n: 1 }, idempotencyKey: 'key-1' });
        const k2 = await queue.enqueue({ appId: 'live', type: 'test.permanent', params: { n: 1 }, idempotencyKey: 'key-1' });
        assert.ok(k1.created && k2.replayed && k1.job.id === k2.job.id);
        assert.ok(!JSON.stringify(await jobPayloads(k1.job.id)).includes('key-1'), 'the idempotency key stays out of the event');
        await assert.rejects(async () => await queue.enqueue({ appId: 'live', type: 'test.permanent', params: { n: 2 }, idempotencyKey: 'key-1' }), (e) => e.code === 'media.job.idempotency_conflict' && e.status === 409);
        assert.ok((await queue.enqueue({ appId: 'games', type: 'test.permanent', params: { n: 1 }, idempotencyKey: 'key-1' })).created, 'keys are per tenant');
        const d1 = await queue.enqueue({ appId: 'live', type: 'test.permanent', params: { same: true }, dedupeActive: true });
        const d2 = await queue.enqueue({ appId: 'live', type: 'test.permanent', params: { same: true }, dedupeActive: true });
        assert.ok(d2.deduped && d2.job.id === d1.job.id, 'dedupeActive joins an identical queued job');
        for (const id of [q2.job.id, k1.job.id, d1.job.id]) await queue.cancel(id, { by: 'test' });
        await db.run("UPDATE media_jobs SET status = 'cancelled' WHERE app_id = 'games'");
        console.log('✅ idempotency keys: replay, per-tenant, conflict on a different request; active-job dedupe');

        // ── 4. Worker: retry with backoff + checkpoint resume, permanent failure, attempts exhausted ──
        assert.ok(await worker.start());
        const perm = await queue.enqueue({ appId: 'live', type: 'test.permanent' });
        const always = await queue.enqueue({ appId: 'live', type: 'test.always' });
        worker.kick();
        assert.ok(await waitFor(async () => (await queue.get(a.job.id)).status === 'succeeded'), 'the flaky job succeeds on its retry');
        assert.strictEqual(flakyCalls, 2);
        assert.deepStrictEqual(queue.jobPublic(await queue.get(a.job.id)).result, { resumed_from: 1 }, 'the retry resumed from the checkpoint');
        assert.deepStrictEqual(await jobEvents(a.job.id), ['media.job.queued', 'media.job.started', 'media.job.retrying', 'media.job.started', 'media.job.succeeded']);
        assert.ok(await waitFor(async () => (await queue.get(perm.job.id)).status === 'failed'));
        assert.deepStrictEqual([(await queue.get(perm.job.id)).attempts, (await queue.get(perm.job.id)).error_code], [1, 'bad_input'], 'a permanent failure is not retried');
        assert.ok(await waitFor(async () => (await queue.get(always.job.id)).status === 'failed'));
        assert.strictEqual((await queue.get(always.job.id)).attempts, 2, 'retried until max_attempts');
        assert.deepStrictEqual(await jobEvents(always.job.id), ['media.job.queued', 'media.job.started', 'media.job.retrying', 'media.job.started', 'media.job.failed']);
        const failedEv = (await outbox()).filter((e) => e.subject.id === always.job.id).pop();
        assert.deepStrictEqual([failedEv.priority, failedEv.payload.error_code, failedEv.payload.has_result, failedEv.payload.attempts], ['important', null, false, 2]);
        assert.ok(!JSON.stringify(failedEv.payload).includes('nope'), 'the free-text error stays out of the event');
        assert.strictEqual(queue.jobPublic(await queue.get(always.job.id)).error, 'nope', 'GET the job for it');
        const permEv = (await outbox()).filter((e) => e.subject.id === perm.job.id).pop();
        assert.deepStrictEqual([permEv.event_type, permEv.payload.error_code, permEv.payload.attempts], ['media.job.failed', 'bad_input', 1], 'the stable code is in the event');
        assert.ok(!JSON.stringify(permEv.payload).includes('will never work'));
        const [aQueued, aStarted, aRetrying, aStarted2, aSucceeded] = await jobPayloads(a.job.id);
        assert.deepStrictEqual([aQueued.status, aStarted.status, aRetrying.status, aStarted2.status, aSucceeded.status], ['queued', 'running', 'queued', 'running', 'succeeded']);
        assert.ok(ISO.test(aRetrying.run_after) && ISO.test(aStarted.started_at) && aRetrying.finished_at === null, 'retrying: a backoff time, started, not finished');
        assert.deepStrictEqual([aStarted.attempts, aStarted2.attempts, aStarted2.started_at], [1, 2, aStarted.started_at], 'started_at stays the first attempt\'s start');
        assert.deepStrictEqual([aSucceeded.has_result, ISO.test(aSucceeded.finished_at), aSucceeded.error_code], [true, true, null]);
        assert.ok(!JSON.stringify(aSucceeded).includes('resumed_from') && !JSON.stringify(await jobPayloads(a.job.id)).includes('"x"'), 'neither the result nor the params are in the events');
        console.log('✅ worker: retries with backoff resume from the checkpoint; permanent failures stop; attempts are capped');

        // ── 5. Cancellation by the owner ──
        const slow = await queue.enqueue({ appId: 'live', type: 'test.slow', createdBy: 'app:live:user:7', ownerUserId: 7 });
        worker.kick();
        assert.ok(await waitFor(async () => (await queue.get(slow.job.id)).status === 'running'));
        const express = require('express');
        const app = express();
        app.use(express.json());
        app.use('/api/v2/:app/jobs', require('../server/jobs/routes'));
        app.use('/api/v1/:app/thumbnails', require('../server/thumbnails/routes'));
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const api = `http://127.0.0.1:${server.address().port}`;
        const call = async (method, p, { key = 'live-key', body, headers = {} } = {}) => {
            const h = { authorization: `Bearer ${key}`, ...headers };
            if (body !== undefined) h['content-type'] = 'application/json';
            const res = await fetch(api + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
            const text = await res.text();
            let json = null; try { json = JSON.parse(text); } catch { /* */ }
            return { status: res.status, body: json, headers: res.headers };
        };
        let r = await call('POST', `/api/v2/live/jobs/${slow.job.id}/cancel`, { headers: { 'x-ov-user-id': '8' } });
        assert.strictEqual(r.status, 404, 'another user cannot see or cancel it');
        r = await call('POST', `/api/v2/games/jobs/${slow.job.id}/cancel`, { key: 'games-key' });
        assert.strictEqual(r.status, 404, 'another tenant cannot either');
        r = await call('POST', `/api/v2/live/jobs/${slow.job.id}/cancel`, { headers: { 'x-ov-user-id': '7' } });
        assert.deepStrictEqual([r.status, r.body.job.cancel_requested], [202, true], 'a running job stops at its next check');
        assert.ok(await waitFor(async () => (await queue.get(slow.job.id)).status === 'cancelled'), 'the abort signal stopped it');
        assert.deepStrictEqual(await jobEvents(slow.job.id), ['media.job.queued', 'media.job.started', 'media.job.cancelled']);
        const slowCancelled = (await jobPayloads(slow.job.id)).pop();
        assert.deepStrictEqual([slowCancelled.cancel_requested, slowCancelled.error_code, ISO.test(slowCancelled.finished_at)], [true, 'cancelled', true]);
        assert.ok(!/user:7|"owner_user_id"|"created_by"|"decided_by"/.test(JSON.stringify(await jobPayloads(slow.job.id))), 'who created or cancelled it (tenant-local user ids) stays out of the events');
        assert.deepStrictEqual([queue.jobPublic(await queue.get(slow.job.id)).created_by, queue.jobPublic(await queue.get(slow.job.id)).owner_user_id], ['app:live:user:7', 7], 'the jobs API still has them');
        r = await call('DELETE', `/api/v2/live/jobs/${slow.job.id}`);
        assert.deepStrictEqual([r.status, r.body.code], [409, 'media.job.finished']);
        const waiting = await queue.enqueue({ appId: 'live', type: 'test.permanent', runAfterS: 3600 });
        r = await call('DELETE', `/api/v2/live/jobs/${waiting.job.id}`);
        assert.deepStrictEqual([r.status, r.body.job.status], [200, 'cancelled'], 'a queued job is cancelled at once');
        console.log('✅ cancellation: owner only; queued at once, running through the abort signal; finished = 409');

        // ── 6. Interrupted jobs are requeued at start ──
        worker.stop();
        const orphan = await queue.enqueue({ appId: 'live', type: 'test.permanent', params: { orphan: true } });
        await db.run("UPDATE media_jobs SET status = 'running', attempts = 1, lease_until = datetime('now', '+1 hour') WHERE id = ?", [orphan.job.id]);
        assert.strictEqual(await queue.recoverInterrupted({ all: true }), 1);
        const back = await queue.get(orphan.job.id);
        assert.deepStrictEqual([back.status, back.error_code], ['queued', 'interrupted']);
        assert.deepStrictEqual((await jobEvents(orphan.job.id)).slice(-1), ['media.job.retrying']);
        const orphanRetry = (await jobPayloads(orphan.job.id)).pop();
        assert.deepStrictEqual([orphanRetry.status, orphanRetry.error_code, ISO.test(orphanRetry.run_after)], ['queued', 'interrupted', true]);
        await queue.cancel(orphan.job.id, { by: 'test' });
        console.log('✅ a job left running by a dead process is requeued (or failed when out of attempts)');

        // ── 7. The jobs API ──
        r = await call('POST', '/api/v2/live/jobs', { body: { type: 'nope' } });
        assert.deepStrictEqual([r.status, r.body.code], [400, 'media.job.unknown_type']);
        r = await call('POST', '/api/v2/live/jobs', { body: { type: 'object.split' } });
        assert.deepStrictEqual([r.status, r.body.code], [400, 'media.job.invalid'], 'object.split needs an object');
        r = await call('POST', '/api/v2/live/jobs', { body: { type: 'invariant.scan' }, headers: { 'idempotency-key': 'scan-1' } });
        assert.strictEqual(r.status, 202);
        const scanId = r.body.job.id;
        r = await call('POST', '/api/v2/live/jobs', { body: { type: 'invariant.scan' }, headers: { 'idempotency-key': 'scan-1' } });
        assert.deepStrictEqual([r.status, r.body.job.id, r.headers.get('idempotent-replayed')], [200, scanId, 'true']);
        r = await call('POST', `/api/v2/live/jobs/${scanId}/approve`);
        assert.deepStrictEqual([r.status, r.body.code], [409, 'media.job.not_proposed']);
        r = await call('GET', `/api/v2/live/jobs?type=invariant.scan`);
        assert.deepStrictEqual(r.body.jobs.map((j) => j.id), [scanId]);
        r = await call('GET', `/api/v2/live/jobs/${scanId}`);
        assert.deepStrictEqual([r.status, r.body.job.idempotency_key, r.body.job.params, r.body.job.created_by, r.body.job.created_at.includes('T')], [200, 'scan-1', {}, 'app:live', false],
            "GET the job answers as before (queue.jobPublic: params, idempotency key, creator, the store's `YYYY-MM-DD HH:MM:SS` UTC text timestamps)");
        r = await call('GET', `/api/v2/games/jobs/${scanId}`, { key: 'games-key' });
        assert.strictEqual(r.status, 404, 'tenants are isolated');
        r = await call('GET', `/api/v2/live/jobs?status=bogus`);
        assert.strictEqual(r.status, 400);
        await queue.cancel(scanId, { by: 'test' });
        // preview.make's selected VOD's canonical object is authorized before queueing (not just an optional body object_id).
        const model = require('../server/objects/model');
        const unlistedObj = await model.createObject({ app_id: 'live', kind: 'asset', visibility: 'unlisted', lifecycle_status: 'ready',
            mime_type: 'video/mp4', size_bytes: 4096, content_hash: 'c'.repeat(64), canonical_provider: 'local', canonical_key: '/tmp/preview-auth.mp4', owner_user_id: 8 });
        const unlistedVod = Number((await db.run("INSERT INTO vods (app_id, user_id, title, visibility, is_public, duration_seconds, object_id) VALUES ('live', 8, 'unlisted preview', 'unlisted', 0, 8, ?) RETURNING id", [unlistedObj])).lastInsertRowid);
        const beforePreview = Number((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE app_id = 'live' AND job_type = 'preview.make' AND params::jsonb ->> 'id' = ?", [String(unlistedVod)])).n);
        r = await call('POST', '/api/v2/live/jobs', { body: { type: 'preview.make', params: { kind: 'vod', id: unlistedVod } }, headers: { 'x-ov-user-id': '7' } });
        assert.deepStrictEqual([r.status, r.body.code], [403, 'media.object.forbidden'], 'a user cannot queue preview of another user unlisted recording');
        assert.strictEqual(Number((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE app_id = 'live' AND job_type = 'preview.make' AND params::jsonb ->> 'id' = ?", [String(unlistedVod)])).n), beforePreview, 'no job created');
        r = await call('POST', '/api/v2/live/jobs', { body: { type: 'preview.make', params: { kind: 'vod', id: unlistedVod } }, headers: { 'x-ov-user-id': '8' } });
        assert.strictEqual(r.status, 202, 'the owner may queue it');
        await queue.cancel(r.body.job.id, { by: 'test' });
        console.log('✅ jobs API: create (Idempotency-Key replay), get, list, approve only proposals, tenant isolation');

        // ── 8. The v1 thumbnail route runs as a thumbnail.regenerate job ──
        const thumbs = require('../server/thumbnails/thumbnail-service');
        let gens = 0;
        thumbs.generateVodThumbnail = async (id) => { gens++; await sleep(150); await db.run('UPDATE vods SET thumbnail_url = ? WHERE id = ?', [`/t/vod-${id}-1.jpg`, id]); return `/t/vod-${id}-1.jpg`; };
        // A stand-in recording of a real size: under 1 KB a file has no picture to take and the job fails for good.
        fs.writeFileSync(path.join(process.env.VOD_PATH, 'rec-1.webm'), Buffer.alloc(4096, 'not really a video '));
        await conn.prepare("INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, duration_seconds) OVERRIDING SYSTEM VALUE VALUES (1, 'live', 5, 'A', ?, 1, 60) RETURNING id").run(path.join(process.env.VOD_PATH, 'rec-1.webm'));
        await conn.prepare("INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, duration_seconds) OVERRIDING SYSTEM VALUE VALUES (2, 'live', 5, 'B', ?, 1, 60) RETURNING id").run(path.join(process.env.VOD_PATH, 'gone.webm'));
        await require('../server/objects/model').sync('vod', 1);
        const [t1, t2] = await Promise.all([call('POST', '/api/v1/live/thumbnails/vod/1'), call('POST', '/api/v1/live/thumbnails/vod/1')]);
        assert.deepStrictEqual([t1.status, t1.body.url, t2.status, t2.body.url], [200, '/t/vod-1-1.jpg', 200, '/t/vod-1-1.jpg'], 'the answer keeps its { url } shape');
        assert.strictEqual(t1.body.job_id, t2.body.job_id, 'two concurrent requests share one job');
        assert.strictEqual(gens, 1, 'one generation for both');
        const tj = await queue.get(t1.body.job_id);
        assert.deepStrictEqual([tj.job_type, tj.status, tj.object_id], ['thumbnail.regenerate', 'succeeded', (await db.get('SELECT object_id FROM vods WHERE id = 1')).object_id]);
        assert.deepStrictEqual(await jobEvents(tj.id), ['media.job.queued', 'media.job.started', 'media.job.succeeded']);
        const thumbDone = (await jobPayloads(tj.id)).pop();
        assert.deepStrictEqual([thumbDone.has_result, thumbDone.object_id], [true, tj.object_id]);
        assert.ok(!JSON.stringify(await jobPayloads(tj.id)).includes('/t/vod-1'), 'a thumbnail URL (of a VOD that may be private) stays out of the event');
        r = await call('POST', '/api/v1/live/thumbnails/vod/2');
        assert.deepStrictEqual([r.status, r.body.error, r.body.code], [404, 'Media file unavailable', 'media.unavailable'], 'no media is still a 404');
        assert.strictEqual(r.body.job_id, undefined, 'the missing source is refused before queuing: no job is made');
        // A legacy no_video failure does not block the new avatar card (R4): the route asks again and makes one.
        await conn.prepare("INSERT INTO vods (id, app_id, user_id, title, file_path, is_public, duration_seconds) OVERRIDING SYSTEM VALUE VALUES (3, 'live', 5, 'C', ?, 1, 60) RETURNING id").run(path.join(process.env.VOD_PATH, 'rec-1.webm'));
        await require('../server/objects/model').sync('vod', 3);
        const audioObj = (await db.get('SELECT object_id FROM vods WHERE id = 3')).object_id;
        const failed = await queue.enqueue({ appId: 'live', type: 'thumbnail.regenerate', objectId: audioObj, params: { kind: 'vod', id: 3 }, maxAttempts: 1, createdBy: 'app:live' });
        await db.run("UPDATE media_jobs SET status = 'failed', error_code = 'no_video', error = 'The recording has no video (audio only)' WHERE id = ?", [failed.job.id]);
        const jobsBefore = (await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE object_id = ?", [audioObj])).n;
        r = await call('POST', '/api/v1/live/thumbnails/vod/3');
        assert.deepStrictEqual([r.status, r.body.url], [200, '/t/vod-3-1.jpg'], 'the card is made despite the old no_video job');
        assert.strictEqual((await db.get("SELECT COUNT(*) AS n FROM media_jobs WHERE object_id = ?", [audioObj])).n, jobsBefore + 1, 'one new job');
        r = await call('POST', '/api/v1/live/thumbnails/vod/1?async=1');
        assert.strictEqual(r.status, 202);
        assert.ok(await waitFor(() => false, 50) || true);
        await worker.start();
        // ffprobe then ffmpeg (the audio-only check, Media#93) under a parallel suite: give the real job 15 s.
        assert.ok(await waitFor(async () => (await queue.get(r.body.job.id)).status === 'succeeded', 15000), '?async=1 queues it for the worker');
        r = await call('POST', '/api/v2/live/jobs', { body: { type: 'thumbnail.regenerate', object_id: `legacy:live:vod:1` } });
        assert.deepStrictEqual([r.status, r.body.job.params], [202, { kind: 'vod', id: 1 }], 'the v2 API takes the object and finds the row');
        assert.ok(await waitFor(async () => (await queue.get(r.body.job.id)).status === 'succeeded'));
        console.log('✅ the v1 thumbnail route runs a thumbnail.regenerate job and answers { url } as before (404 without media)');

        // Every job event this run queued has the projection's shape and its transition's status.
        const all = (await outbox()).filter((e) => e.event_type.startsWith('media.job.'));
        assert.ok(all.length > 30);
        for (const e of all) assertJobEvent(e);
        assert.deepStrictEqual([...new Set(all.map((e) => e.event_type))].sort(), Object.keys(TRANSITION_STATUS).filter((t) => t !== 'proposed').map((t) => `media.job.${t}`).sort());
        console.log(`✅ ${all.length} media.job.* events: the projection only (no params, result, error text, idempotency key, creator/decider or owner user id), ISO 8601 UTC times`);

        worker.stop();
        events._reset();
        server.close();
        stub.close();
        console.log('\njobs: all checks passed');
        process.exit(0);
    })().catch((err) => { console.error(err); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
