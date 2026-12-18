'use strict';
// A remote VOD whose row names R2 but whose verified fallback copy lives on B2 under a different key:
// the worker and the backfill sweep must resolve and fingerprint the same selected copy (its provider and
// its own key), so a permanent failure on that copy keeps its skip instead of being requeued forever.
// Background source lookups are derive reads and never count as viewer demand.
//   node --import ./test/helpers/pg-preload.mjs test/thumbnail-fallback-source.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-thumb-fallback-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0', MEDIA_JOBS_ENABLED: '0',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const queue = require('../server/jobs/queue');
    const worker = require('../server/jobs/worker');
    const jobs = require('../server/jobs/thumbnail');
    const thumbs = require('../server/thumbnails/thumbnail-service');
    const storage = require('../server/vod/vod-storage');
    const providers = require('../server/placement/providers');
    const signals = require('../server/placement/signals');
    const router = require('../server/placement/router');
    const demand = require('../server/placement/demand');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-thumb-fallback' });

    const oldIso = new Date(Date.now() - 3600 * 1000).toISOString();
    const r2Key = 'vods/remote-fallback-r2.mp4';
    const b2Key = 'b2/vods/remote-fallback-fallback.mp4';
    const fallbackVod = await db.createVod({ app_id: 'live', title: 'remote fallback', duration_seconds: 10, visibility: 'public', user_id: 7 });
    const fallbackId = Number(fallbackVod.lastInsertRowid);
    const fallbackObj = await model.getObjectByLegacyRef(`legacy:live:vod:${fallbackId}`);
    assert.ok(fallbackObj && fallbackObj.id, 'the VOD has an object for its cloud copies');
    await db.run(`UPDATE vods SET file_path = ?, file_size = 4096, thumbnail_url = NULL, health_status = 'needs_review', created_at = ?, storage_provider = 'r2', storage_key = ? WHERE id = ?`,
        [path.join(process.env.VOD_PATH, 'remote-fallback.mp4'), oldIso, r2Key, fallbackId]);
    await db.run('DELETE FROM media_locations WHERE object_id = ?', [fallbackObj.id]);
    await db.run(`INSERT INTO media_locations (object_id, provider, state, key, size_bytes, verified_at) VALUES
        (?, 'b2', 'present', ?, 4096, ov_now()), (?, 'r2', 'present', ?, 4096, ov_now())`, [fallbackObj.id, b2Key, fallbackObj.id, r2Key]);
    await db.run("UPDATE media_objects SET canonical_provider = 'b2', canonical_key = ? WHERE id = ?", [b2Key, fallbackObj.id]);

    const realIsConfigured = providers.isConfigured, realPresign = storage.presignGet;
    const realHead = storage.headObject, realHas = thumbs.hasVideoStream, realGen = thumbs.generateVodThumbnail;
    try {
        signals.reset(); router.reset(); providers.reset(); demand._reset();
        providers.isConfigured = (name) => name === 'local' || name === 'b2' || name === 'r2';
        const caps = { passed: true, capabilities: { range: true, range_206: true, etag: true, if_range: true, cache_range: true, token_auth: true, purge: true }, lastChecked: Date.now(), lastError: null };
        providers._setCapabilities('b2', { provider: 'b2', ...caps });
        providers._setCapabilities('r2', { provider: 'r2', ...caps });
        storage.presignGet = async (provider, key) => {
            if (provider === 'r2') throw new Error('R2 signing is down');
            return `https://${provider}.example/${key}?sig=1`;
        };
        const headCalls = [];
        storage.headObject = async (provider, key) => {
            headCalls.push([provider, key]);
            return provider === 'b2' && key === b2Key ? { size: 4096, etag: '"b2-v1"' } : null;
        };
        thumbs.hasVideoStream = async () => true;
        thumbs.generateVodThumbnail = async () => null;

        const enq = await queue.enqueue({ appId: 'live', type: 'thumbnail.regenerate', params: { kind: 'vod', id: fallbackId }, maxAttempts: 1, createdBy: 'test' });
        await worker.runNow(enq.job.id);
        const job = await queue.get(enq.job.id);
        const result = queue.parseJson(job.result, {});
        assert.strictEqual(result.reason, 'media_unavailable', 'a frame could not be drawn from the remote fallback copy');
        const source = await jobs.checkSource('live', 'vod', fallbackId);
        assert.strictEqual(source.ok, true);
        assert.strictEqual(result.source_id, fallbackId);
        assert.strictEqual(result.source_sig, source.sourceSig, 'worker and sweeper fingerprint the selected B2 fallback through the real router');
        const escaped = b2Key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.match(String(result.source_sig), new RegExp(`^${fallbackId}:url:b2:${escaped}:"b2-v1":4096$`), 'the fallback copy uses the B2 key, not the row\'s R2 primary key');
        assert.ok(headCalls.some(([p, k]) => p === 'b2' && k === b2Key), 'B2 is probed with the selected B2 key');
        assert.ok(!headCalls.some(([p, k]) => p === 'b2' && k === r2Key), 'B2 is never probed with the R2 row key');
        assert.strictEqual(jobs.dueAt(job, source.sourceId, source.sourceSig), Infinity, 'the fallback copy keeps its permanent skip');

        const queuedFor = async () => (await db.all("SELECT COUNT(*) AS n FROM media_jobs WHERE params = ? AND status = 'queued'", [JSON.stringify({ kind: 'vod', id: fallbackId })]))[0].n;
        assert.strictEqual(await queuedFor(), 0);
        await jobs.sweepMissing({ appId: 'live', now: Date.now() + 10 * 60 * 1000, limit: 10 });
        assert.strictEqual(await queuedFor(), 0, 'the actual sweep keeps the router on the same verified B2 fallback (no requeue)');
        assert.ok(headCalls.some(([p, k]) => p === 'b2' && k === b2Key), 'the sweep probes the same B2 key');
        assert.strictEqual((await demand.hotness({ objectIds: [fallbackObj.id] })).get(String(fallbackObj.id)), 0,
            'background worker/sweep source resolution never counts as viewer demand');
        console.log('thumbnail-fallback-source: selected B2 provider/key shared, no requeue, no viewer demand');
    } finally {
        providers.isConfigured = realIsConfigured;
        storage.presignGet = realPresign;
        storage.headObject = realHead;
        thumbs.hasVideoStream = realHas;
        thumbs.generateVodThumbnail = realGen;
        providers.reset(); router.reset(); signals.reset(); demand._reset();
    }
})().catch((e) => { console.error(e); process.exit(1); });
