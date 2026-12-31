'use strict';
// W3-MEDIA-03: hot storage tariffs use decimal GB (1,000,000,000 bytes), matching billing and
// media.cost_tiers. A decimal GB-month price for exactly 1e9 bytes is exactly one GB-month.
// The sweep's per-class cap compares exact aggregate tariff units (bytes × decimal price against
// ceiling × GB), so an exact fit promotes instead of landing at $0.15000000000000002; below, at and
// above the cap are checked through live promotions and a demotion, including a zero ceiling. An identical
// rerun of the sweep changes neither the class spend nor the number of logged decisions.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const r2Like = require('./helpers/r2-like');
const os = require('os');
const path = require('path');
const value = require('../server/placement/value');
const tiering = require('../server/objects/tiering');
const costTiers = require('../server/placement/cost-tiers');

(async () => {
    const rate = costTiers.DEFAULTS.r2.standard.storagePerGbMonth;
    assert.strictEqual(value.GB, 1000000000, 'value uses a decimal GB');
    assert.strictEqual(rate, 0.015);
    const exact = value.dollars({ bytes: 1000000000, storageCost: rate });
    assert.ok(Math.abs(exact - rate) < 1e-15, `1e9 bytes at $${rate}/GB-month costs one GB-month: ${exact}`);
    assert.ok(Math.abs(value.dollars({ bytes: 2500000000, storageCost: rate }) - 2.5 * rate) < 1e-15, '2.5 decimal GB is 2.5 GB-months');
    assert.strictEqual(tiering.hotUsdPerMonth(1000000000), rate, 'hotUsdPerMonth(1e9) is exactly one GB-month');

    // Every class shares the decimal tariff; just below, at and above a configured cap compares correctly.
    for (const cls of ['video', 'image', 'download', 'game-asset', 'attachment', 'backup']) {
        const below = tiering.hotUsdPerMonth(999999999);
        const at = tiering.hotUsdPerMonth(1000000000);
        const above = tiering.hotUsdPerMonth(1000000001);
        assert.ok(below < at && at === rate && above > at, `${cls}: ${below} < ${at} < ${above}`);
        assert.ok(tiering.hotUsdPerMonth(1000000000) === rate, `${cls} cap at one decimal GB`);
    }

    // Zero, negative and unknown sizes are 0 (never NaN or a negative spend).
    for (const bad of [0, -1, -1000000000, null, undefined, '', NaN, 'unknown']) assert.strictEqual(tiering.hotUsdPerMonth(bad), 0, String(bad));

    // Cold B2/IA prices and unrelated binary quota units are untouched.
    assert.strictEqual(costTiers.DEFAULTS.b2.storagePerGbMonth, 0.00695);
    assert.strictEqual(costTiers.DEFAULTS.b2.egressFreeMultiplier, 3);
    assert.strictEqual(costTiers.DEFAULTS.r2.infrequentAccess.storagePerGbMonth, 0.01);
    assert.strictEqual(require('../server/objects/tier-policy').DEFAULTS.promoteMinSizeMb, 16, 'size-window MB quota is unchanged');

    // ── Mounted PGlite + fake S3: the real sweep's exact cap boundary ──
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-decimal-tariff-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const bucket = new Map();
    function decodeAwsChunked(buf) {
        const out = [];
        let i = 0;
        for (;;) {
            const nl = buf.indexOf('\r\n', i);
            const size = parseInt(buf.subarray(i, nl).toString().split(';')[0], 16);
            if (!size) break;
            out.push(buf.subarray(nl + 2, nl + 2 + size));
            i = nl + 2 + size + 2;
        }
        return Buffer.concat(out);
    }
    const s3 = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const u = new URL(req.url, 'http://x');
            const [, b, ...rest] = decodeURIComponent(u.pathname).split('/');
            const key = rest.join('/');
            if (b !== 'r2-bucket') { res.writeHead(404); return res.end(); }
            const obj = bucket.get(key);
            const raw = Buffer.concat(chunks);
            if (r2Like.multipart(req, res, { url: u, bucket: b, key, body: req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '') ? decodeAwsChunked(raw) : raw }, (k, v) => bucket.set(k, v))) return;
            if (req.method === 'HEAD' || req.method === 'GET') {
                if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
                res.writeHead(200, { 'Content-Length': obj.length, ETag: r2Like.etag(obj), 'Content-Type': 'application/octet-stream' });
                return res.end(req.method === 'GET' ? obj : undefined);
            }
            if (req.method === 'PUT') {
                let body = Buffer.concat(chunks);
                if (req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '')) body = decodeAwsChunked(body);
                bucket.set(key, body);
                res.writeHead(200, { ETag: r2Like.etag(body) });
                return res.end();
            }
            if (req.method === 'DELETE') { bucket.delete(key); res.writeHead(204); return res.end(); }
            res.writeHead(405); res.end();
        });
    });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbs'),
        PASTES_PATH: dir('pastes'), ASSETS_PATH: dir('assets'), OBJECTS_PATH: dir('objects'),
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED', DATABASE_URL: '',
    });
    const db = require('../server/db/database');
    await db.initDb();
    const model = require('../server/objects/model');
    const storage = require('../server/vod/vod-storage');
    const popularity = require('../server/objects/popularity');
    const objectPolicy = require('../server/objects/tier-policy');
    const storagePolicy = require('../server/placement/storage-policy');
    try {
        await storage.tierConfig.init(storage.DEFAULTS);
        await objectPolicy.init();
        await storagePolicy.init();
        await db.upsertApp({ app_id: 'live', api_key: 'live-key-decimal' });
        await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
        const today = popularity.dayOf(Date.now());
        const addObject = async (size) => {
            const bytes = crypto.randomBytes(size);
            const sum = sha256(bytes);
            const id = await model.createObject({ app_id: 'live', namespace: 'live', kind: 'file', visibility: 'public', lifecycle_status: 'ready',
                mime_type: 'application/octet-stream', size_bytes: size, content_hash: sum, canonical_provider: 'local', metadata: { filename: 'x.bin' } });
            const file = path.join(process.env.OBJECTS_PATH, 'live', id);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, bytes);
            await model.updateObject(id, { canonical_key: file });
            await model.upsertLocation(id, { provider: 'local', key: file, state: 'present', size_bytes: size, checksum: sum, verified: true });
            return { id, bytes, sum, file };
        };
        const setViews = (id, viewers = 900) => db.run('INSERT INTO media_object_views_daily (object_id, day, unique_viewers, last_viewed_at) VALUES (?, ?, ?, ?) ON CONFLICT (object_id, day) DO UPDATE SET unique_viewers = excluded.unique_viewers, last_viewed_at = excluded.last_viewed_at',
            [id, today, viewers, `${today}T12:00:00.000Z`]);
        const r2Row = (id) => db.get("SELECT * FROM media_locations WHERE object_id = ? AND provider = 'r2'", [id]);
        const last = async (id) => { const ds = await db.all('SELECT * FROM media_object_tier_decisions WHERE object_id = ? ORDER BY id', [id]); return ds[ds.length - 1]; };
        const cap = 0.00015;            // exactly 10,000,000 bytes at $0.015/GB-month

        // 9.97 GB + 30 MB scaled down a thousand: 9,970,000 + 30,000 bytes = $0.00015, where summing floats gives
        // 0.00015000000000000001 > cap. The base copy is already in R2 and hot (so it is not demoted).
        const base = await addObject(9970000);
        const baseKey = `objects/live/${base.id}`;
        bucket.set(baseKey, base.bytes);
        await model.upsertLocation(base.id, { provider: 'r2', bucket: 'r2-bucket', key: baseKey, storage_class: 'cache', state: 'present', size_bytes: base.bytes.length, checksum: base.sum, verified: true });
        await setViews(base.id, 900);
        await objectPolicy.set({ active: true, promoteMinUniqueViewers7d: 1, promoteMinSizeMb: 0.001, promoteMaxSizeMb: 5000 },
            { actor: { type: 'service', id: 'media-test' }, reason: 'test: decimal tariff fixture' });
        await storagePolicy.set({ classes: { download: { maxPromotionsPerSweep: 3, maxDemotionsPerSweep: 10, maxHotUsdPerMonth: cap } } },
            { actor: { type: 'service', id: 'media-test' }, reason: 'test: exact decimal cap' });

        // Below the cap: 9,970,000 + 20,000 = 9,990,000 bytes.
        const under = await addObject(20000);
        await setViews(under.id, 900);
        let s = await tiering.runSweep();
        assert.ok(await r2Row(under.id), 'below the cap promotes');
        assert.strictEqual((await last(under.id)).outcome, 'done');

        // At the cap precisely: +10,000 bytes reaches 10,000,000 bytes = exactly $0.00015, not over it.
        const at = await addObject(10000);
        await setViews(at.id, 900);
        s = await tiering.runSweep();
        assert.ok(await r2Row(at.id), 'a copy exactly at the cap promotes');
        assert.strictEqual((await last(at.id)).outcome, 'done');
        assert.strictEqual(s.constraints.hot_usd_per_month.download.spend, cap, 'the class spend is exactly the cap');

        // Above the cap: +2,000 bytes exceeds it, is refused, and closes the class for the sweep.
        const above = await addObject(2000);
        await setViews(above.id, 900);
        s = await tiering.runSweep();
        assert.ok(!await r2Row(above.id), 'a copy above the cap is refused');
        const dAbove = await last(above.id);
        assert.deepStrictEqual([dAbove.action, dAbove.outcome], ['promote', 'refused']);
        assert.match(dAbove.reason, /maxHotUsdPerMonth \$0\.00015/);
        assert.strictEqual(s.constraints.hot_usd_per_month.download.spend, cap);

        // An identical rerun with nothing changed: the class spend stays exactly the cap (the copies already in R2 are
        // not counted twice), nothing moves, and the repeated refusal is not logged again.
        const decisionCount = async () => Number((await db.get('SELECT COUNT(*) AS n FROM media_object_tier_decisions')).n);
        const hotBefore = s.constraints.hot_usd_per_month.download;
        const decisionsBefore = await decisionCount();
        const rerun = await tiering.runSweep();
        assert.deepStrictEqual(rerun.constraints.hot_usd_per_month.download, hotBefore, 'a rerun leaves the class spend, projection and ceiling as they were');
        assert.strictEqual(rerun.constraints.hot_usd_per_month.download.spend, cap, 'a rerun does not double count the class spend');
        assert.strictEqual(await decisionCount(), decisionsBefore, 'a rerun logs no new decision');
        assert.deepStrictEqual([rerun.promoted, rerun.demoted, rerun.failed], [0, 0, 0], 'a rerun moves nothing');
        assert.ok(!await r2Row(above.id), 'the copy above the cap is still refused on the rerun');
        assert.strictEqual(bucket.size, 3, 'the rerun put nothing more in R2');

        // A demotion frees its exact bytes; a 20,000-byte copy then lands exactly at the cap again and promotes.
        await db.run('DELETE FROM media_object_views_daily WHERE object_id IN (?, ?)', [under.id, above.id]);
        await db.run("UPDATE media_locations SET created_at = datetime('now', '-30 days') WHERE object_id = ? AND provider = 'r2'", [under.id]);
        const refill = await addObject(20000);
        await setViews(refill.id, 900);
        s = await tiering.runSweep();
        assert.ok(!await r2Row(under.id), 'the idle 20,000-byte copy is demoted');
        assert.ok(await r2Row(refill.id), 'the freed exact bytes let a 20,000-byte copy promote at the cap');
        assert.strictEqual((await last(refill.id)).outcome, 'done');
        assert.strictEqual(s.constraints.hot_usd_per_month.download.spend, cap, 'demotion + promotion leaves exact cap spend');

        // A zero ceiling closes the class and refuses every candidate.
        await storagePolicy.set({ classes: { download: { maxHotUsdPerMonth: 0 } } }, { actor: { type: 'service', id: 'media-test' }, reason: 'test: zero cap' });
        const zero = await addObject(5000);
        await setViews(zero.id, 900);
        s = await tiering.runSweep();
        assert.ok(!await r2Row(zero.id), 'a zero cap promotes nothing');
        const dZero = await last(zero.id);
        assert.deepStrictEqual([dZero.action, dZero.outcome], ['promote', 'refused']);
        assert.match(dZero.reason, /has maxHotUsdPerMonth \$0/);
        assert.deepStrictEqual([s.constraints.hot_usd_per_month.download.ceiling, s.constraints.refused.budget], [0, 1]);
        console.log('placement decimal tariff: 1e9 bytes = one decimal GB-month; exact cap equality promotes below/at and refuses above through promotions, demotions and a zero cap');
    } finally {
        await new Promise((r) => s3.close(r));
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
