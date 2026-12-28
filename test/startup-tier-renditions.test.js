'use strict';
// The startup tier (server/jobs/startup-tier.js) copies the first minutes of an object to R2 when it is played. It
// spends on an optional rung (720p) only while an administrator's approval of that rung stands for the object
// (server/objects/rendition-grants.js), as the playlist and the segment routes do: rows made before approvals were
// needed are never copied, a failed approval lookup plans only the source (and is retried inside the job), and an
// approval withdrawn during the copy moves nothing. No network: the providers are in-memory stubs.
const assert = require('assert');
const crypto = require('crypto');
process.env.MEDIA_HLS_ENABLED = '1';
process.env.MEDIA_HLS_STARTUP_SECONDS = '180';
(async () => {
    const db = require('../server/db/database');
    const timeline = require('../server/objects/timeline');
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    const startup = require('../server/jobs/startup-tier');
    const grants = require('../server/objects/rendition-grants');
    const queue = require('../server/jobs/queue');
    queue.register('storage.startup.cleanup', startup.cleanup);
    const objects = new Map();
    const original = { get: model.getObject, held: model.isHeld, enqueue: queue.enqueue, grantsOf: grants.grantsOf, grantNow: grants.grantNow };
    model.getObject = async (id) => objects.get(id) || null;
    model.isHeld = async () => false;
    const blobs = new Map();
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    // Source: init and first segment already on R2, the tail on B2 (nothing of the source needs moving).
    // 720p: everything on B2, so its head is what the startup tier would copy.
    const row = (id, rendition, seq, start, provider) => {
        const bytes = Buffer.from(`${id}-${rendition}-${seq}`);
        const key = `startup-renditions/${id}/${rendition}/${seq}`;
        blobs.set(`${provider}:${key}`, bytes);
        return { seq, name: seq ? `${seq}.m4s` : 'init.mp4', start_ms: start, end_ms: seq ? start + 4000 : 0, keyframe_ms: seq ? start : null,
            key, local_path: null, durable_provider: provider, packed_object_id: null, byte_offset: null, byte_length: bytes.length,
            sha256: sha(bytes), durability: 'durable', init_name: null };
    };
    const video = async (id) => {
        objects.set(id, { id, app_id: 'live', kind: 'vod', lifecycle_status: 'ready' });
        await timeline.replace(id, 'source', [row(id, 'source', 0, 0, 'r2'), row(id, 'source', 1, 0, 'r2'), row(id, 'source', 2, 200000, 'b2')]);
        await timeline.replace(id, '720p', [row(id, '720p', 0, 0, 'b2'), row(id, '720p', 1, 0, 'b2'), row(id, '720p', 2, 200000, 'b2')]);
        return objects.get(id);
    };
    const approve = (id) => db.run(`INSERT INTO media_rendition_grants (app_id, object_id, rendition, grant_id, estimate, granted_by)
        VALUES ('live', ?, '720p', ?, '{}', 'test admin')`, [id, crypto.randomBytes(8).toString('hex')]);
    const where = async (id, rendition) => (await timeline.list(id, rendition)).map((r) => r.durable_provider);
    const native = {};
    for (const k of ['providerAvailable', 'providerConfigured', 'headObject', 'copyBetweenProviders', 'sha256Object', 'deleteObject']) native[k] = storage[k];
    storage.providerAvailable = storage.providerConfigured = () => true;
    storage.headObject = async (p, k) => (blobs.has(`${p}:${k}`) ? { size: blobs.get(`${p}:${k}`).length } : null);
    const copy = async (a, b, k) => { blobs.set(`${b}:${k}`, blobs.get(`${a}:${k}`)); return true; };
    storage.copyBetweenProviders = copy;
    storage.sha256Object = async (p, k) => { const b = blobs.get(`${p}:${k}`); return b ? { size: b.length, sha256: sha(b) } : null; };
    storage.deleteObject = async (p, k) => { blobs.delete(`${p}:${k}`); return true; };
    let queued = [];
    queue.enqueue = async (request) => { queued.push(request); return request; };
    const ctx = { signal: new AbortController().signal };
    const ids = [];
    try {
        // ── Born before: 720p rows nobody approved are not copied, by a play request or by a job ──
        const old = await video('startup-rend-old'); ids.push(old.id);
        assert.strictEqual(await startup.queueOnce(old), null, 'a play request queues no copy of an unapproved rung');
        assert.strictEqual(queued.length, 0);
        queue.enqueue = original.enqueue;
        const r0 = await startup.spec.run({ id: 'startup-rend-old-job', app_id: 'live', object_id: old.id }, ctx);
        assert.strictEqual(r0.moved, 0, 'a job (posted, or queued before the approval went) copies no unapproved rung');
        assert.deepStrictEqual(await where(old.id, '720p'), ['b2', 'b2', 'b2']);
        assert.ok(![...blobs.keys()].some((k) => k.startsWith(`r2:startup-rend`) && k.includes('/720p/')), 'no 720p byte reached R2');
        console.log('✅ unapproved rung: no startup copy queued or made');

        // ── A failed approval lookup: queueing plans the source only; the job throws and is retried ──
        const broken = await video('startup-rend-broken'); ids.push(broken.id);
        await approve(broken.id);
        grants.grantsOf = async () => { throw new Error('approvals unreadable'); };
        queue.enqueue = async (request) => { queued.push(request); return request; };
        assert.strictEqual(await startup.queueOnce(broken), null, 'a failed lookup counts as no approval when queueing');
        assert.strictEqual(queued.length, 0);
        queue.enqueue = original.enqueue;
        const failed = await startup.spec.run({ id: 'startup-rend-broken-job', app_id: 'live', object_id: broken.id }, ctx).then(() => null, (e) => e);
        assert.ok(failed && /approvals unreadable/.test(failed.message) && !failed.permanent, 'inside the job a failed lookup throws (retried), it does not pass as done');
        assert.deepStrictEqual(await where(broken.id, '720p'), ['b2', 'b2', 'b2']);
        grants.grantsOf = original.grantsOf;
        console.log('✅ unreadable approvals: nothing copied, the job is retried');

        // ── Approved: the rung's head is copied ──
        const ok = await video('startup-rend-ok'); ids.push(ok.id);
        await approve(ok.id);
        queue.enqueue = async (request) => { queued.push(request); return request; };
        await startup.queueOnce(ok);
        assert.strictEqual(queued.length, 1, 'an approved rung is planned');
        assert.strictEqual(queued[0].objectId, ok.id);
        queue.enqueue = original.enqueue;
        const r1 = await startup.spec.run({ id: 'startup-rend-ok-job', app_id: 'live', object_id: ok.id }, ctx);
        assert.strictEqual(r1.moved, 2, 'the 720p init and first segment move to R2');
        assert.deepStrictEqual(await where(ok.id, '720p'), ['r2', 'r2', 'b2']);
        console.log('✅ approved rung: its startup head is copied');

        // ── Withdrawn during the copy: nothing moves, the staged R2 copies are removed, the retry skips it ──
        const late = await video('startup-rend-late'); ids.push(late.id);
        await approve(late.id);
        let withdrawn = false;
        storage.copyBetweenProviders = async (a, b, k) => {
            await copy(a, b, k);
            if (!withdrawn) { withdrawn = true; assert.ok(await grants.withdraw(late.id, '720p')); }
        };
        const refused = await startup.spec.run({ id: 'startup-rend-late-job', app_id: 'live', object_id: late.id }, ctx).then(() => null, (e) => e);
        assert.ok(refused && refused.code === 'media.rendition.not_approved' && !refused.permanent, refused && refused.message);
        assert.deepStrictEqual(await where(late.id, '720p'), ['b2', 'b2', 'b2'], 'a withdrawal during the copy publishes no move');
        assert.ok(![...blobs.keys()].some((k) => k.startsWith('r2:startup-renditions/startup-rend-late/720p/')), 'the staged copies are removed');
        assert.strictEqual(await db.get("SELECT 1 AS x FROM media_jobs WHERE idempotency_key = 'startup-cleanup:startup-rend-late-job'"), undefined, 'no cleanup queued for a refused commit');
        storage.copyBetweenProviders = copy;
        const retry = await startup.spec.run({ id: 'startup-rend-late-job', app_id: 'live', object_id: late.id }, ctx);
        assert.strictEqual(retry.moved, 0, 'the retry plans without the withdrawn rung');
        console.log('✅ withdrawn during the copy: nothing moved, staged copies removed');
    } finally {
        Object.assign(storage, native);
        Object.assign(grants, { grantsOf: original.grantsOf, grantNow: original.grantNow });
        model.getObject = original.get; model.isHeld = original.held; queue.enqueue = original.enqueue;
        for (const id of ids) {
            await db.run('DELETE FROM media_timeline WHERE object_id = ?', [id]);
            await db.run('DELETE FROM media_rendition_grants WHERE object_id = ?', [id]);
        }
        await db.close();
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
