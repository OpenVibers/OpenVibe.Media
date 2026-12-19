'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const test = require('node:test');

const scratch = mkdtempSync(path.join(tmpdir(), 'ov-media-utc-'));
process.env.OBJECTS_PATH = path.join(scratch, 'objects');
process.env.VOD_PATH = path.join(scratch, 'vods');
mkdirSync(process.env.VOD_PATH);
const raw = path.join(process.env.VOD_PATH, 'synthetic-source.webm');
writeFileSync(raw, Buffer.from('local source fixture'));
process.env.MEDIA_HLS_ENABLED = 'true';
process.env.MEDIA_PUBLIC_URL = 'https://media.test';
process.env.MEDIA_SIGNING_SECRET = 'local-test-signing-key';
process.env.EVENTS_PUBLISH = 'off';

const db = require('../server/db/database');
const model = require('../server/objects/model');
const hls = require('../server/objects/hls');
const timeline = require('../server/objects/timeline');
const queue = require('../server/jobs/queue');
const { createDefaultUtcClipService } = require('../server/clip/utc-routes');
const { JOB } = require('../server/clip/utc-service');
const { findClip } = require('../server/clip/utc-store');

test('canonical clip commits one receipt/job, rolls back stale/failed writes and serves only its own pinned exact refs', async () => {
    try {
        const tenant = 'archive-fixture';
        const namespace = 'archive-fixture/private-project';
        const principal = { key: 'fixture:owner', userId: 501, subject: 'usr_01K9WC28KB3AXPVD0C9W3E7Y6F', tenant };
        await db.upsertApp({ app_id: tenant, api_key: 'local-fixture-app-key' });
        const vod = await db.createVod({ app_id: tenant, stream_id: 227, user_id: principal.userId, visibility: 'private',
            duration_seconds: 30, file_path: raw, file_size: 20 });
        const src = await db.getVodById(vod.lastInsertRowid, tenant);
        assert.ok(src.object_id);
        await db.run('UPDATE media_objects SET namespace = ? WHERE id = ?', [namespace, src.object_id]);
        const source = { appId: tenant, objectId: src.object_id, revision: 1, format: 'static-v1',
            epochId: 'epoch-local-fixture', vodId: src.id, startMs: 4000, endMs: 8000 };
        const service = createDefaultUtcClipService({
            authorize: async ({ principal: p, objectId }) => p.userId === principal.userId && objectId === src.object_id
                ? { objectId, appId: tenant, namespace, ownerUserId: p.userId, visibility: 'private' } : null,
            resolveWindow: async () => source,
        });
        queue.register(JOB, service.jobSpec);
        assert.throws(() => service.jobSpec.validate({ params: { clip_id: 1 } }), { status: 400 });
        const refs = [[0, 0, 0], [1, 2000, 4000], [2, 4000, 6000], [3, 6000, 8000], [4, 8000, 10000]]
            .map(([seq, from, to]) => {
                const name = timeline.segmentName(seq);
                const bytes = Buffer.from('synthetic part ' + seq);
                const sha = createHash('sha256').update(bytes).digest('hex');
                const local = timeline.localPathFor({ id: src.object_id, app_id: src.app_id }, timeline.SOURCE, name, sha.slice(0, 12));
                mkdirSync(path.dirname(local), { recursive: true });
                writeFileSync(local, bytes);
                return { seq, name, start_ms: from, end_ms: to, keyframe_ms: seq ? from : null, sha256: sha,
                    local_path: local, key: timeline.keyFor(src.object_id, timeline.SOURCE, name, sha.slice(0, 12)), byte_length: bytes.length, durability: 'local' };
            });
        await timeline.replace(src.object_id, timeline.SOURCE, refs);
        const body = { object_id: src.object_id, from_ms: 4000, to_ms: 8000 };
        const create = (key, p = principal) => service.create({ body, key, principal: p });

        const seenChanges = [];
        const observe = (row) => { if (row.job_type === JOB) seenChanges.push(row.id); };
        queue.bus.on('change', observe);
        const run = db.run;
        try {
            db.run = function (sql, ...args) {
                if (/INSERT INTO media_utc_clips/.test(sql)) throw new Error('local rollback fixture');
                return run.call(this, sql, ...args);
            };
            await assert.rejects(create('will-roll-back'), /local rollback fixture/);
            assert.deepEqual(seenChanges, [], 'no worker notification escaped the rolled-back receipt');
            assert.equal(Number((await db.get('SELECT count(*) AS n FROM clips WHERE utc_clip')).n), 0);
            assert.equal(Number((await db.get("SELECT count(*) AS n FROM media_jobs WHERE job_type = 'clip.utc'")).n), 0);
        } finally { db.run = run; queue.bus.off('change', observe); }

        await assert.rejects(create('wrong-user-same-room', { key: 'fixture:other', userId: 502 }), { status: 404 });
        const receipts = await Promise.all([create('identical-clip-key'), create('identical-clip-key')]);
        assert.deepEqual(receipts[0], receipts[1]);
        const id = receipts[0].clip_object_id;
        const numericId = receipts[0].clip.id;
        assert.match(id, /^med_/);
        assert.notEqual(id, src.object_id);
        assert.equal(receipts[0].object_id, src.object_id);
        assert.equal(receipts[0].from, undefined);
        assert.equal(receipts[0].actual, null);
        assert.deepEqual(receipts[0].clip.visibility, 'private');
        assert.equal(Number((await db.get('SELECT count(*) AS n FROM media_utc_clips')).n), 1);
        const row = await findClip(id);
        assert.equal(row.clip_status, 'processing');
        assert.equal(row.vod_id, null, 'the legacy cutter cannot claim a UTC placeholder');
        const job = await queue.claim([JOB]);
        assert.equal(job.id, row.job_id);

        const runAs = (token) => service.jobSpec.run(queue.jobPublic(job), {
            signal: new AbortController().signal, attempt: 1,
            saveCheckpoint: (checkpoint, cb) => queue.saveCheckpoint(job.id, checkpoint, cb, { token }),
        });

        // Complete the update using an earlier fence (a locally simulated cancelled/expired worker).
        await assert.rejects(runAs('local-expired-lease'), { code: 'media.job.lease_lost' });
        assert.equal((await findClip(id)).actual_from_ms, null);
        const clipObj = (await db.getClipById(numericId, tenant)).object_id;
        assert.equal(clipObj, id);
        assert.deepEqual(await timeline.list(clipObj), []);

        assert.equal((await runAs(job.lease_token)).status, 'ready');
        const status = await service.read({ clipObjectId: id, principal });
        assert.equal(status.clip.status, 'ready');
        assert.equal(status.clip.is_public, false);
        assert.deepEqual(status.actual, { from_ms: 4000, to_ms: 8000 });
        const pinned = await timeline.list(clipObj);
        assert.deepEqual(pinned.map((r) => r.sha256), [refs[0].sha256, refs[2].sha256, refs[3].sha256]);
        assert.deepEqual(pinned.map((r) => [Number(r.start_ms), Number(r.end_ms)]), [[0, 0], [0, 2000], [2000, 4000]]);
        const obj = await model.getObject(clipObj);
        assert.equal(model.parseJson(obj.metadata, {}).utc_clip, true);
        assert.equal(obj.namespace, namespace, 'the clip stayed in the protected source project');
        assert.equal(obj.owner_subject, principal.subject);
        const relation = await db.get("SELECT to_object_id, metadata FROM media_relationships WHERE from_object_id = ? AND relation = 'clip_of'", [id]);
        assert.equal(relation.to_object_id, src.object_id);
        assert.deepEqual(model.parseJson(relation.metadata, {}), { verified_timeline: true }, 'old binaries cannot fall back to legacy offsets');
        assert.equal((await db.getClipById(numericId, tenant)).vod_id, null);
        assert.ok((await hls.discoveryForObject(obj)).hls_url, 'the pinned clip uses signed private HLS discovery');
        assert.equal((await runAs(job.lease_token)).status, 'ready', 'recovery after checkpoint is idempotent');
        assert.deepEqual(await create('identical-clip-key'), receipts[0], 'the early 202 is preserved after completion');

        await timeline.replace(clipObj, timeline.SOURCE, []);
        assert.deepEqual((await hls.timelineOf(obj)).rows, []);
        assert.equal(await hls.discoveryForObject(obj), null);
        assert.equal((await hls.discoveryMany([{ object_id: clipObj }])).has(clipObj), false);
        assert.equal((await timeline.list(src.object_id)).length, 5, 'no source timeline fallback');

        // A committed cut does not authorize a second job to publish after its own bytes disappear.
        const expired = await create('expired-source-fixture');
        const expiredRow = await findClip(expired.clip_object_id);
        const expiredJob = await queue.claim([JOB], { id: expiredRow.job_id });
        rmSync(refs[2].local_path);
        await assert.rejects(service.jobSpec.run(queue.jobPublic(expiredJob), {
            signal: new AbortController().signal, attempt: 4,
            saveCheckpoint: (cp, cb) => queue.saveCheckpoint(expiredJob.id, cp, cb, { token: expiredJob.lease_token }),
        }), { code: 'timeline.unavailable' });
        assert.equal((await service.read({ clipObjectId: expired.clip_object_id, principal })).actual, null);
        assert.equal((await service.read({ clipObjectId: expired.clip_object_id, principal })).clip.status, 'failed');
        assert.deepEqual(await create('expired-source-fixture'), expired);
        assert.deepEqual(await timeline.list(expired.clip_object_id), []);

        await db.run('DELETE FROM clips WHERE id = ?', [numericId]);
        assert.equal(await findClip(id), undefined);
        assert.deepEqual(await create('identical-clip-key'), receipts[0], 'a deleted receipt never creates another clip');
        await assert.rejects(service.read({ clipObjectId: id, principal }), { status: 404 });

        // Broadcast objects use the same owner + non-revocation rule at durable acceptance and at publication.
        const config = require('../server/config');
        const hlsWas = config.hls.enabled;
        try {
            config.hls.enabled = false;
            const hlsOffJobs = Number((await db.get("SELECT count(*) AS n FROM media_jobs WHERE job_type = 'clip.utc'")).n);
            await assert.rejects(create('hls-off-accept'), { status: 503 });
            assert.equal(Number((await db.get("SELECT count(*) AS n FROM media_jobs WHERE job_type = 'clip.utc'")).n), hlsOffJobs,
                'publication readiness is enforced at durable acceptance, before any clip job is queued');
        } finally { config.hls.enabled = hlsWas; }
        const now = new Date().toISOString();
        await db.run('UPDATE media_objects SET owner_subject = ?, owner_app = ? WHERE id = ?', [principal.subject, tenant, src.object_id]);
        const noBroadcastJobs = Number((await db.get("SELECT count(*) AS n FROM media_jobs WHERE job_type = 'clip.utc'")).n);
        await assert.rejects(create('mcp-without-broadcast', { ...principal, requiresBroadcast: true }), { status: 404 });
        assert.equal(Number((await db.get("SELECT count(*) AS n FROM media_jobs WHERE job_type = 'clip.utc'")).n), noBroadcastJobs,
            'an MCP clip requires its broadcast row at durable acceptance');
        await db.run(`INSERT INTO media_broadcasts (object_id, owner_subject, source_key, revision, state, generation, changed_at)
            VALUES (?, ?, ?, 1, 'live', 1, ?)`, [src.object_id, principal.subject, 'store-fixture-source', now]);
        try {
            const servicePrincipal = { key: `svc:${tenant}@${namespace}`, userId: principal.userId, tenant };
            const serviceClip = await create('service-owned-rest', servicePrincipal);
            assert.equal(serviceClip.clip.status, 'processing', 'service-owned REST clips carry service authority and remain valid');
            const jobsBefore = Number((await db.get("SELECT count(*) AS n FROM media_jobs WHERE job_type = 'clip.utc'")).n);
            await db.run('UPDATE media_broadcasts SET dedicated_revoked_at = ? WHERE object_id = ?', [now, src.object_id]);
            await assert.rejects(create('broadcast-revoked-create'), { status: 404 });
            assert.equal(Number((await db.get("SELECT count(*) AS n FROM media_jobs WHERE job_type = 'clip.utc'")).n), jobsBefore,
                'a revoked broadcast queues no durable clip job');
            await db.run('UPDATE media_broadcasts SET dedicated_revoked_at = NULL WHERE object_id = ?', [src.object_id]);
            const allowed = await create('broadcast-owner-ok');
            const admitted = await findClip(allowed.clip_object_id);
            assert.equal(admitted.clip_status, 'processing');
            await db.run('UPDATE media_broadcasts SET dedicated_revoked_at = ? WHERE object_id = ?', [now, src.object_id]);
            const publishJob = await queue.claim([JOB], { id: admitted.job_id });
            assert.ok(publishJob && publishJob.id === admitted.job_id);
            await assert.rejects(service.jobSpec.run(queue.jobPublic(publishJob), {
                signal: new AbortController().signal, attempt: 1,
                saveCheckpoint: (checkpoint, cb) => queue.saveCheckpoint(publishJob.id, checkpoint, cb, { token: publishJob.lease_token }),
            }), (err) => err && (err.status === 404 || err.status === 422 || err.code === 'timeline.window_unavailable'));
            assert.equal((await service.read({ clipObjectId: allowed.clip_object_id, principal })).clip.status, 'failed');
            assert.equal((await service.read({ clipObjectId: allowed.clip_object_id, principal })).actual, null);
            assert.deepEqual(await timeline.list(allowed.clip_object_id), [], 'revocation at publication leaves no publishable clip bytes');
            await db.run('UPDATE media_broadcasts SET dedicated_revoked_at = NULL WHERE object_id = ?', [src.object_id]);
            const held = await create('moderation-held', { ...principal, requiresBroadcast: true });
            const heldRow = await findClip(held.clip_object_id);
            await db.run("UPDATE media_objects SET review_status = 'hidden' WHERE id = ?", [src.object_id]);
            const heldJob = await queue.claim([JOB], { id: heldRow.job_id });
            await assert.rejects(service.jobSpec.run(queue.jobPublic(heldJob), {
                signal: new AbortController().signal, attempt: 1,
                saveCheckpoint: (checkpoint, cb) => queue.saveCheckpoint(heldJob.id, checkpoint, cb, { token: heldJob.lease_token }),
            }), (err) => Boolean(err));
            assert.equal((await service.read({ clipObjectId: held.clip_object_id, principal })).clip.status, 'failed');
            assert.equal((await service.read({ clipObjectId: held.clip_object_id, principal })).actual, null);
            assert.deepEqual(await timeline.list(held.clip_object_id), [], 'a hidden source is rechecked under the publication lock and leaves no clip bytes');
            await db.run('UPDATE media_objects SET review_status = NULL WHERE id = ?', [src.object_id]);
        } finally {
            await db.run('DELETE FROM media_broadcasts WHERE object_id = ?', [src.object_id]);
        }
    } finally {
        rmSync(scratch, { recursive: true, force: true });
        await globalThis.__ovMediaTestDbClose?.();
    }
});
