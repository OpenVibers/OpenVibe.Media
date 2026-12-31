'use strict';
// Plan card 75 (OPS-02): the VOD sweep's offloads to B2 follow the host's headroom answer (server/jobs/headroom.js,
// off unless MEDIA_HEADROOM_CMD). Storage 'offload' moves a finished recording to B2 after criticalMinAgeHours instead
// of a day, whatever its views; batch 'defer' holds routine offloads (counted) but never Media's disk-pressure drain.
// Gate off, the policy is exactly as before. A fake S3 (the B2 and R2 buckets) is spoken to by the real AWS SDK.
// The answer is asked again before each move and promotion: a defer that comes while a pass uploads holds the rest, and
// a pass chosen on 'offload' stops when the host no longer says it. The sweep's R2 promotions wait on defer, and so does
// the rebuild for seeking before a move (heavy work, as while something records). Each VOD a defer holds back is on
// /metrics once per defer run: media_headroom_held_total{work="vod_offload"|"vod_r2_promotion"}.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const r2Like = require('./helpers/r2-like');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-offload-headroom-'));
const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
const b2 = new Map();
const r2 = new Map();
const buckets = { 'b2-bucket': b2, 'r2-bucket': r2 };
let onPut = null;   // (bucket, key) after a PUT is stored: a test changes the host's answer while a pass uploads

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
        const [, bucket, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
        const key = rest.join('/');
        const store = buckets[bucket];
        if (!store) { res.writeHead(404); return res.end(); }
        const raw = Buffer.concat(chunks);
        if (r2Like.multipart(req, res, { url: new URL(req.url, 'http://x'), bucket, key, body: req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '') ? decodeAwsChunked(raw) : raw }, (k, v) => store.set(k, v))) return;
        if (!key && req.method === 'HEAD') { res.writeHead(200); return res.end(); }
        const obj = store.get(key);
        if (req.method === 'HEAD' || req.method === 'GET') {
            if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
            res.writeHead(200, { 'Content-Length': obj.length, ETag: r2Like.etag(obj), 'Content-Type': 'video/webm' });
            return res.end(req.method === 'GET' ? obj : undefined);
        }
        if (req.method === 'PUT') {
            let body = Buffer.concat(chunks);
            if (req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '')) body = decodeAwsChunked(body);
            store.set(key, body);
            if (onPut) onPut(bucket, key);
            res.writeHead(200, { ETag: r2Like.etag(body) });
            return res.end();
        }
        if (req.method === 'DELETE') { store.delete(key); res.writeHead(204); return res.end(); }
        res.writeHead(405); res.end();
    });
});

const host = (batch, storage, reasons = []) => async () => ({ code: batch === 'run' ? 0 : 1, stdout: JSON.stringify({ ok: true,
    decision: { batch: { action: batch, reasons }, interactive: { action: 'serve' }, storage: { action: storage } } }) });

(async () => {
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
        MEDIA_JOBS_ENABLED: 'false',
    });
    delete process.env.MEDIA_HEADROOM_CMD;

    const config = require('../server/config');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const headroom = require('../server/jobs/headroom');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-offload-headroom' });
    const registry = require('openvibe-shared/metrics').createRegistry();
    require('../server/observability').domainMetrics(registry, { db, recorder: { activeCount: () => 0 }, events: { status: async () => ({ enabled: false }) } });
    const heldN = async (work) => {
        const series = `media_headroom_held_total{work="${work}"}`;
        const line = (await registry.metricsAsync()).split('\n').find((l) => l.startsWith(`${series} `));
        return line === undefined ? undefined : Number(line.slice(series.length + 1));
    };
    assert.deepStrictEqual([await heldN('vod_offload'), await heldN('vod_r2_promotion')], [0, 0], 'both series are there from the start');

    // ── 1. The plan (pure): gate off changes nothing; offload is sooner; defer waits, except under disk pressure ──
    const on = (batch, s) => ({ gate: 'on', batch, storage: s, reasons: [] });
    assert.deepStrictEqual(storage.hostOffloadPlan({ gate: 'off', batch: 'run', storage: 'unknown' }, false), { mode: null, sooner: false, wait: false });
    assert.deepStrictEqual(storage.hostOffloadPlan(on('run', 'offload'), false), { mode: 'sooner', sooner: true, wait: false });
    assert.deepStrictEqual(storage.hostOffloadPlan(on('defer', 'offload'), false), { mode: 'sooner', sooner: true, wait: false });
    assert.deepStrictEqual(storage.hostOffloadPlan(on('defer', 'keep'), false), { mode: 'wait', sooner: false, wait: true });
    assert.deepStrictEqual(storage.hostOffloadPlan(on('defer', 'unknown'), true), { mode: null, sooner: false, wait: false });
    assert.deepStrictEqual(storage.hostOffloadPlan(on('run', 'keep'), false), { mode: null, sooner: false, wait: false });
    console.log('✅ plan: gate off = as before; offload = sooner; defer = wait, but never the pressure drain');

    // Keep the disk-pressure drain out of this test, whatever this machine's disk looks like.
    // R2 promotions stay off until section 7, so sections 2 to 6 see the B2 offloads alone.
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0, r2Enabled: false }, { reason: 'test: no pressure drain' });
    const bytes = crypto.randomBytes(100000);
    const addVod = async (id, { age, views = 0, accessed = null }) => {
        const name = `vod-live-${id}-1726900000000.webm`;
        const file = path.join(process.env.VOD_PATH, name);
        fs.writeFileSync(file, bytes);
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, view_count, last_accessed_at, created_at) OVERRIDING SYSTEM VALUE
                VALUES (?, 'live', 't', ?, ?, 1, 'public', 60, 'local', ?, ${accessed ? `datetime('now', '${accessed}')` : 'NULL'}, datetime('now', '${age}'))`,
        [id, file, bytes.length, views]);
        await model.sync('vod', id);
        return { file, key: `vods/${name}` };
    };
    const where = async (id) => (await db.get('SELECT storage_provider FROM vods WHERE id = ?', [id])).storage_provider;
    const fresh = await addVod(1, { age: '-3 hours', views: 50, accessed: '-10 minutes' });   // finished 3 h ago, watched now
    const old = await addVod(2, { age: '-2 days' });                                         // the routine policy's pick

    // ── 2. Defer: the routine offload waits and is counted ──
    config.jobs.headroomCmd = 'ovhost headroom --json';
    headroom._setRunner(host('defer', 'keep', ['CPU 91.0% busy over 15 minutes, above 80.0%']));
    let s = await storage.runSweep();
    assert.deepStrictEqual([s.migrated, s.deferredOffloads, s.offloadMode, s.headroom.batch], [0, 1, 'wait', 'defer'], JSON.stringify(s));
    assert.ok(fs.existsSync(old.file) && (await where(2)) === 'local' && !b2.size, 'nothing uploaded while the host says defer');
    assert.strictEqual(await heldN('vod_offload'), 1, 'the held offload is on /metrics');
    s = await storage.runSweep();   // the same defer run: the same VOD is held again and counts once
    assert.deepStrictEqual([s.deferredOffloads, await heldN('vod_offload')], [1, 1], JSON.stringify(s));
    console.log('✅ defer: the routine offload waits (deferredOffloads 1), nothing is uploaded, held_total counts it once');

    // ── 3. Gate off: the policy as before (a day old moves; three hours old stays) ──
    config.jobs.headroomCmd = '';
    headroom._setRunner(null);
    s = await storage.runSweep();
    assert.deepStrictEqual([s.migrated, s.deferredOffloads, s.offloadMode, s.headroom], [1, 0, null, undefined], JSON.stringify(s));
    assert.ok(!fs.existsSync(old.file) && (await where(2)) === 'b2' && b2.has(old.key));
    assert.ok(fs.existsSync(fresh.file) && (await where(1)) === 'local', 'a recording finished 3 h ago stays local by default');
    console.log('✅ gate off: the day-old VOD moves to B2, the 3-hour-old one stays');

    // ── 4. Offload: the 3-hour-old, watched recording moves to B2 now (even while batch says defer) ──
    config.jobs.headroomCmd = 'ovhost headroom --json';
    headroom._setRunner(host('defer', 'offload', ['disk free 12.0% is below 15.0%']));
    s = await storage.runSweep();
    assert.deepStrictEqual([s.migrated, s.deferredOffloads, s.offloadMode, s.headroom.storage], [1, 0, 'sooner', 'offload'], JSON.stringify(s));
    assert.ok(!fs.existsSync(fresh.file) && (await where(1)) === 'b2' && b2.get(fresh.key).equals(bytes), 'uploaded whole, local copy removed');
    console.log('✅ offload: a recording finished 3 h ago moves to B2 whatever its views');

    // ── 5. Under criticalMinAgeHours nothing moves, even on offload ──
    const young = await addVod(3, { age: '-30 minutes' });
    headroom._setRunner(host('run', 'offload'));
    s = await storage.runSweep();
    assert.deepStrictEqual([s.migrated, s.offloadMode], [0, 'sooner'], JSON.stringify(s));
    assert.ok(fs.existsSync(young.file) && (await where(3)) === 'local');
    console.log('✅ offload keeps a recording finished 30 minutes ago local');

    // ── 6. Changed while it uploads: asked again before each move ──
    // A routine pass chosen while the host said run: a defer that comes after the first upload holds the second (counted).
    const four = await addVod(4, { age: '-2 days' });
    const five = await addVod(5, { age: '-2 days' });
    headroom._setRunner(host('run', 'keep'));
    onPut = (bucket) => { if (bucket === 'b2-bucket') { onPut = null; headroom._setRunner(host('defer', 'keep', ['CPU 91.0% busy over 15 minutes, above 80.0%'])); } };
    s = await storage.runSweep();
    assert.deepStrictEqual([s.migrated, s.deferredOffloads, s.offloadMode], [1, 1, 'wait'], JSON.stringify(s));
    assert.deepStrictEqual([await where(4), await where(5)].sort(), ['b2', 'local'], 'one moved before the defer, one waits');
    assert.strictEqual(await heldN('vod_offload'), 2, 'the offload held in the middle of a pass is counted too');
    headroom._setRunner(host('run', 'keep'));
    s = await storage.runSweep();
    assert.deepStrictEqual([s.migrated, s.offloadMode, await where(4), await where(5)], [1, null, 'b2', 'b2'], JSON.stringify(s));
    assert.ok(!fs.existsSync(four.file) && !fs.existsSync(five.file));
    // A pass chosen on 'offload': when the host says keep after the first upload, the second (3 h old, the usual policy
    // keeps it a day) stays.
    await addVod(10, { age: '-3 hours' });
    await addVod(11, { age: '-3 hours' });
    headroom._setRunner(host('run', 'offload'));
    onPut = (bucket) => { if (bucket === 'b2-bucket') { onPut = null; headroom._setRunner(host('run', 'keep')); } };
    s = await storage.runSweep();
    assert.deepStrictEqual([s.migrated, s.deferredOffloads, s.offloadMode], [1, 0, null], JSON.stringify(s));
    assert.deepStrictEqual([await where(10), await where(11)].sort(), ['b2', 'local'], 'the second stays once the host says keep');
    console.log('✅ asked again before each move: a defer holds the rest of the pass, keep ends an offload pass');

    // ── 7. The sweep's own R2 promotions wait while the host says defer (a local one would go to B2 and R2) ──
    await storage.setSettings({ r2Enabled: true }, { reason: 'test: R2 promotions' });
    const popular = await addVod(12, { age: '-3 hours', views: 30, accessed: '-10 minutes' });
    headroom._setRunner(host('defer', 'keep', ['CPU 91.0% busy over 15 minutes, above 80.0%']));
    s = await storage.runSweep();
    assert.deepStrictEqual([s.promoted, s.deferredPromotions > 0], [0, true], JSON.stringify(s));
    assert.ok(fs.existsSync(popular.file) && (await where(12)) === 'local' && !b2.has(popular.key) && !r2.size, 'nothing uploaded to B2 or R2 while the host says defer');
    const heldPromotions = s.deferredPromotions;
    assert.strictEqual(await heldN('vod_r2_promotion'), heldPromotions, 'each held promotion is on /metrics');
    s = await storage.runSweep();   // the same defer run: counted once
    assert.strictEqual(await heldN('vod_r2_promotion'), heldPromotions, JSON.stringify(s));
    headroom._setRunner(host('run', 'keep'));
    s = await storage.runSweep();
    assert.ok(s.promoted >= 1 && s.deferredPromotions === 0, JSON.stringify(s));
    assert.strictEqual(await heldN('vod_r2_promotion'), heldPromotions, 'nothing is counted while the host says run');
    assert.ok((await where(12)) === 'r2' && r2.has(popular.key) && b2.has(popular.key), 'promoted once the host says run');
    await storage.setSettings({ r2Enabled: false }, { reason: 'test: R2 promotions off again' });
    console.log('✅ the VOD sweep\'s R2 promotions wait while the host says defer (each counted once on /metrics), and run after');

    // ── 8. No rebuild for seeking while the host says defer: without pressure the move waits, under pressure it goes as it is ──
    const have = (bin) => { try { execFileSync(bin, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
    if (!have('ffmpeg') || !have('ffprobe')) {
        console.log('rebuild under defer: skipped (needs ffmpeg and ffprobe)');
    } else {
        const tools = require('../server/vod/media-tools');
        const layout = require('../server/vod/mp4-layout');
        tools.hasRoomFor = async () => true;   // a test machine's /tmp may be under the disk guard's floor
        const src = dir('src');
        const v = path.join(src, 'v.mp4'), FRAG = path.join(src, 'frag.mp4');
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=64x48:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', v]);
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', v, '-c', 'copy', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', FRAG]);
        const name = 'vod-live-13-1798000000000.mp4';
        const file = path.join(process.env.VOD_PATH, name);
        fs.copyFileSync(FRAG, file);
        await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, view_count, created_at) OVERRIDING SYSTEM VALUE
                VALUES (13, 'live', 't', ?, ?, 1, 'public', 6, 'local', 0, datetime('now', '-3 hours'))`, [file, fs.statSync(file).size]);
        await model.sync('vod', 13);
        const key = `vods/${name}`;
        const layoutOfBytes = async (buf) => { const f = path.join(tmp, 'peek.mp4'); fs.writeFileSync(f, buf); return await layout.layoutOf({ filePath: f }); };
        const row = async () => await db.get('SELECT storage_provider, layout_checked_at FROM vods WHERE id = 13');

        const heldOffloads = await heldN('vod_offload');
        headroom._setRunner(host('defer', 'offload', ['disk free 12.0% is below 15.0%']));
        s = await storage.runSweep();
        assert.strictEqual(s.offloadMode, 'sooner', JSON.stringify(s));   // (section 6's VOD 11 moves now; VOD 13 must not)
        assert.ok(fs.existsSync(file) && !b2.has(key), 'without pressure the fragmented recording waits, nothing uploaded');
        assert.deepStrictEqual([(await row()).storage_provider, (await row()).layout_checked_at], ['local', null], 'not rebuilt while the host says defer');
        assert.strictEqual((await layout.layoutOf({ filePath: file })).fragmented, true, 'the file is as it was');
        assert.strictEqual(await heldN('vod_offload') - heldOffloads, 1, 'the offload its rebuild holds for headroom is on /metrics');
        s = await storage.runSweep();
        assert.ok(fs.existsSync(file) && !b2.has(key) && s.migrated === 0 && s.offloadMode === 'sooner', JSON.stringify(s));
        assert.strictEqual(await heldN('vod_offload') - heldOffloads, 1, 'a second deferred sweep holds the same VOD: still one');

        // Media's own disk pressure (free space under its floor): the drain never waits, and uploads the file as it is.
        await storage.setSettings({ minFreeGb: 1000000, targetFreeGb: 1000000 }, { reason: 'test: pressure' });
        s = await storage.runSweep();
        assert.ok(s.underPressure && !s.critical && s.migrated === 1, JSON.stringify(s));
        assert.strictEqual((await row()).storage_provider, 'b2');
        assert.strictEqual((await layoutOfBytes(b2.get(key))).fragmented, true, 'under pressure while the host defers it goes up as it is');
        await storage.setSettings({ minFreeGb: 0, targetFreeGb: 40 }, { reason: 'test: no pressure' });
        console.log('✅ no rebuild for seeking while the host says defer: the move waits, or under pressure goes as it is');
    }

    s3.close();
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
