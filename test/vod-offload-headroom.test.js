'use strict';
// Plan card 75 (OPS-02): the VOD sweep's offloads to B2 follow the host's headroom answer (server/jobs/headroom.js,
// off unless MEDIA_HEADROOM_CMD). Storage 'offload' moves a finished recording to B2 after criticalMinAgeHours instead
// of a day, whatever its views; batch 'defer' holds routine offloads (counted) but never Media's disk-pressure drain.
// Gate off, the policy is exactly as before. A fake S3 (the B2 bucket) is spoken to by the real AWS SDK.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-offload-headroom-'));
const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
const b2 = new Map();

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
        if (bucket !== 'b2-bucket') { res.writeHead(404); return res.end(); }
        if (!key && req.method === 'HEAD') { res.writeHead(200); return res.end(); }
        const obj = b2.get(key);
        if (req.method === 'HEAD' || req.method === 'GET') {
            if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
            res.writeHead(200, { 'Content-Length': obj.length, ETag: '"e"', 'Content-Type': 'video/webm' });
            return res.end(req.method === 'GET' ? obj : undefined);
        }
        if (req.method === 'PUT') {
            let body = Buffer.concat(chunks);
            if (req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '')) body = decodeAwsChunked(body);
            b2.set(key, body);
            res.writeHead(200, { ETag: '"e"' });
            return res.end();
        }
        if (req.method === 'DELETE') { b2.delete(key); res.writeHead(204); return res.end(); }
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
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
        MEDIA_JOBS_ENABLED: 'false',
    });
    delete process.env.MEDIA_HEADROOM_CMD;
    delete process.env.MEDIA_R2_ENDPOINT;

    const config = require('../server/config');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const headroom = require('../server/jobs/headroom');
    const storage = require('../server/vod/vod-storage');
    await storage.tierConfig.init(storage.DEFAULTS);
    await require('../server/objects/tier-policy').init();
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-offload-headroom' });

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
    await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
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
    console.log('✅ defer: the routine offload waits (deferredOffloads 1), nothing is uploaded');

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

    s3.close();
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
