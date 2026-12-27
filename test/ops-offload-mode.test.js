'use strict';
// /me/ops shows the VOD sweep's offload mode and the uploads its last pass left waiting (plan card 75, OPS-02), next to
// "VODs eligible to offload". On a migrated database, the real sweep and a fake B2 spoken to by the real AWS SDK:
//   - before the first pass of the process the page says so, never "0 waiting";
//   - a usual pass: one upload fails, one VOD's file is being rebuilt for seeking (the health job holds it): 1 waiting;
//   - a pressure pass: the failed one is in retry back-off, the held one still waits: "Draining", 2 waiting;
//   - the disk nearly full: "Draining, disk critical";
//   - a pass that did not record a count (the release that runs now has no rebuild count) shows it as not known, not 0,
//     and the total as not known (partial), never the sum of the counts it did record;
//     the host's headroom answer (offloadMode, deferredOffloads) shows when the sweep records one;
//   - B2 not answering (the sweep skips every pass): "Paused", what waits not known (never "None");
//   - a pass that threw after one that finished: "Last pass failed", what waits not known, until a pass finishes;
//   - offload off: "Off", nothing waiting.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ops-offload-'));
const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };

const receipts = require('./helpers/fake-store-receipts');
const bucket = new Map();
const refuse = new Set();   // keys whose upload B2 answers 400
let bucketDown = false;     // the bucket check (HeadBucket) answers 403
const s3 = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
        const [, name, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
        const key = rest.join('/');
        if (name !== 'b2-bucket') { res.writeHead(404); return res.end(); }
        if (!key && req.method === 'HEAD') { res.writeHead(bucketDown ? 403 : 200); return res.end(); }
        const obj = bucket.get(key);
        if (req.method === 'HEAD' || req.method === 'GET') {
            if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
            res.writeHead(200, { 'Content-Length': obj.length, ETag: '"e"', 'Content-Type': 'video/webm', ...(req.method === 'HEAD' ? receipts.headers(obj) : {}) });
            return res.end(req.method === 'GET' ? obj : undefined);
        }
        if (req.method === 'PUT') {
            if (refuse.has(key)) { res.writeHead(400, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>InvalidRequest</Code><Message>refused</Message></Error>'); }
            let body = Buffer.concat(chunks);
            if (req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '')) {
                const out = []; let i = 0;
                for (;;) {
                    const nl = body.indexOf('\r\n', i);
                    const size = parseInt(body.subarray(i, nl).toString().split(';')[0], 16);
                    if (!size) break;
                    out.push(body.subarray(nl + 2, nl + 2 + size)); i = nl + 2 + size + 2;
                }
                body = Buffer.concat(out);
            }
            bucket.set(key, receipts.notePut(req, body));
            res.writeHead(200, { ETag: '"e"' });
            return res.end();
        }
        if (req.method === 'DELETE') { bucket.delete(key); res.writeHead(204); return res.end(); }
        res.writeHead(405); res.end();
    });
});

// B2 uploads go through B2's native API: here into the fake bucket, refused for the same keys as a PUT.
receipts.fakeB2Native((key, body) => {
    if (refuse.has(key)) throw new Error('B2 file upload returned HTTP 400');
    bucket.set(key, body);
});

(async () => {
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    });
    const said = console.log;
    const ok = (m) => { console.log = said; console.log(`✅ ${m}`); quiet(); };
    const quiet = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
    try {
        const db = require('../server/db/database');
        const model = require('../server/objects/model');
        const storage = require('../server/vod/vod-storage');
        const health = require('../server/vod/health-job');
        const ops = require('../server/me/ops');
        const pages = require('../server/me/pages');
        await storage.tierConfig.init(storage.DEFAULTS);
        await require('../server/objects/tier-policy').init();
        await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
        await db.upsertApp({ app_id: 'live', api_key: 'live-key-ops-offload' });
        quiet();

        const addVod = async (id) => {
            const name = `vod-live-${id}-1798000000000.webm`;
            const file = path.join(process.env.VOD_PATH, name);
            fs.writeFileSync(file, Buffer.alloc(4096, id));
            await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, created_at) OVERRIDING SYSTEM VALUE
                    VALUES (?, 'live', 't', ?, 4096, 1, 'public', 20, 'local', datetime('now', '-10 days'))`, [id, file]);
            await model.sync('vod', id);
            return `vods/${name}`;
        };
        const person = { subject: 'usr_01J8Z3Q4X5Y6Z7A8B9C0D1E2F3' };
        const page = async () => {
            const report = await ops.report({});
            return { o: report.tiering.offload, html: pages.renderOps({ person, report, canRecompute: false }) };
        };
        const cards = (html) => html.slice(html.indexOf('<div class="cols">'), html.indexOf('</div>\n\n'));

        // ── 1. No pass yet in this process: said so, not "0 waiting" ──
        let p = await page();
        assert.strictEqual(p.o, null);
        assert.ok(cards(p.html).includes('<b>No pass yet</b><span>offload mode</span>'), cards(p.html));
        assert.ok(cards(p.html).includes('<b>Not known</b><span>uploads waiting</span>'));
        assert.ok(p.html.includes('<b>0</b><span>VODs eligible to offload</span>'), 'the two cards stand next to "VODs eligible to offload"');
        ok('before the first pass the page says no pass yet, never 0 waiting');

        // ── 2. A usual pass: one moves, one upload fails, one waits for its rebuild for seeking ──
        await addVod(1);
        refuse.add(await addVod(2));
        await addVod(3);
        let release = health.claimLayout(3);   // the health job is rebuilding VOD 3's file
        const first = await storage.runSweep();
        assert.deepStrictEqual([first.migrated, (first.errors || []).length, first.skippedWaiting], [1, 1, 1], JSON.stringify(first));
        // The host's headroom gate is off (MEDIA_HEADROOM_CMD empty, the default): the pass still writes deferredOffloads 0
        // (#818) and no headroom; that is no wait, so the page shows no host count rather than "0 for the host's headroom".
        assert.deepStrictEqual([first.deferredOffloads, first.headroom], [0, undefined], JSON.stringify(first));
        p = await page();
        assert.deepStrictEqual(p.o.waiting, { total: 1, partial: false, missing: [], back_off: 0, rebuild: 1, host: null }, JSON.stringify(p.o));
        assert.deepStrictEqual([p.o.mode, p.o.host], ['usual', null]);
        assert.ok(cards(p.html).includes('<b>Usual</b><span>offload mode</span>') && cards(p.html).includes('<b>1</b><span>uploads waiting</span>'), cards(p.html));
        assert.ok(p.html.includes('<dt>Uploads waiting</dt><dd>1: 0 after a failed upload · 1 to be rebuilt for seeking first</dd>'), p.html);
        assert.ok(!p.html.includes("for the host's headroom"), 'a count the pass did not record is not shown as 0');
        ok('a usual pass: the upload waiting for its rebuild for seeking is counted');

        // ── 3. Under pressure: the failed one in retry back-off, the held one still waiting ──
        await storage.setSettings({ minFreeGb: 1e9, targetFreeGb: 1e9 }, { reason: 'test: pressure' });
        const second = await storage.runSweep();
        assert.deepStrictEqual([second.underPressure, second.skippedBackoff, second.skippedWaiting], [true, 1, 1], JSON.stringify(second));
        p = await page();
        assert.deepStrictEqual([p.o.mode, p.o.waiting.total, p.o.waiting.back_off], ['pressure', 2, 1], JSON.stringify(p.o));
        assert.ok(cards(p.html).includes('<b>Draining</b><span>offload mode</span>') && cards(p.html).includes('<b>2</b><span>uploads waiting</span>'));
        assert.ok(p.html.includes('<dt>Offload mode</dt><dd>Draining: the disk is over its limit · last pass '), p.html);
        assert.ok(p.html.includes('<dd>2: 1 after a failed upload · 1 to be rebuilt for seeking first</dd>'));
        ok('under disk pressure: "Draining", the failed upload in back-off and the rebuild both waiting');

        // ── 4. The disk nearly full (skipped where this disk is under 2 % used) ──
        if (storage.diskUsage(process.env.VOD_PATH).usePct >= 2) {
            await storage.setSettings({ localLowWaterPct: 1, hotDiskPressurePct: 2, criticalDiskPct: 2 }, { reason: 'test: critical' });
            const third = await storage.runSweep();
            assert.ok(third.critical, JSON.stringify(third));
            p = await page();
            assert.strictEqual(p.o.mode, 'critical');
            assert.ok(cards(p.html).includes('<b>Draining, disk critical</b><span>offload mode</span>'));
            ok('the disk nearly full: "Draining, disk critical"');
        }
        release();

        // ── 5. A count the pass did not record stays not known; the host's answer shows when the sweep records one ──
        const real = storage.sweepInfo;
        const last = real().lastResult;
        // missing-rebuild-count-zero-is-partial: an older pass recorded skippedBackoff 0 and no skippedWaiting. The known
        // 0 is not the whole: the total is not known and the view says it is partial, never "0 uploads waiting".
        const older = { ...last, skippedBackoff: 0 }; delete older.skippedWaiting;
        storage.sweepInfo = () => ({ ...real(), lastResult: older });
        p = await page();
        assert.deepStrictEqual(p.o.waiting, { total: null, partial: true, missing: ['rebuild'], back_off: 0, rebuild: null, host: null }, JSON.stringify(p.o));
        assert.ok(cards(p.html).includes('<b>Not known</b><span>uploads waiting</span>'), cards(p.html));
        assert.ok(!cards(p.html).includes('<b>0</b><span>uploads waiting</span>'), 'a known subset is not shown as the total');
        assert.ok(p.html.includes('<dt>Uploads waiting</dt><dd>Not known (the last pass did not record every count): 0 after a failed upload · to be rebuilt for seeking first: not recorded</dd>'), p.html);
        assert.ok(!p.html.includes('0 to be rebuilt for seeking first'), 'no "0 to be rebuilt" for a pass that did not count them');
        // The host's headroom gate on, its count not recorded: partial too.
        storage.sweepInfo = () => ({ ...real(), lastResult: { ...last, skippedBackoff: 2, skippedWaiting: 1, deferredOffloads: undefined, headroom: { batch: 'ok', storage: 'ok', reasons: [] } } });
        p = await page();
        assert.deepStrictEqual([p.o.waiting.total, p.o.waiting.partial, p.o.waiting.missing], [null, true, ['host']], JSON.stringify(p.o));
        assert.ok(p.html.includes("2 after a failed upload · 1 to be rebuilt for seeking first · for the host&#39;s headroom: not recorded</dd>")
            || p.html.includes("2 after a failed upload · 1 to be rebuilt for seeking first · for the host's headroom: not recorded</dd>"), p.html);
        storage.sweepInfo = () => ({ ...real(), lastResult: { ...last, underPressure: false, critical: false, offloadMode: 'wait', deferredOffloads: 4, headroom: { batch: 'defer', storage: 'ok', reasons: ['load high'] }, skippedBackoff: 0, skippedWaiting: 0 } });
        p = await page();
        assert.deepStrictEqual([p.o.mode, p.o.host, p.o.waiting.total, p.o.waiting.host, p.o.waiting.partial], ['usual', 'wait', 4, 4, false]);
        assert.ok(cards(p.html).includes('<b>Usual (the host asks to wait)</b><span>offload mode</span>'), cards(p.html));
        assert.ok(p.html.includes("4: 0 after a failed upload · 0 to be rebuilt for seeking first · 4 for the host&#39;s headroom")
            || p.html.includes("4: 0 after a failed upload · 0 to be rebuilt for seeking first · 4 for the host's headroom"), p.html);
        storage.sweepInfo = real;
        ok("a count the pass did not record is not known, the total too (partial), and the host's wait is shown with its uploads");

        // ── 6. B2 not answering: every pass is skipped, so the last pass's counts are not shown as today's ──
        bucketDown = true;
        await assert.rejects(storage.probeProvider('b2'));
        assert.strictEqual((await storage.runSweep()).reason, 'B2 unhealthy');
        p = await page();
        assert.deepStrictEqual([p.o.mode, p.o.waiting], ['paused', null]);
        assert.ok(cards(p.html).includes('<b>Paused</b><span>offload mode</span>') && cards(p.html).includes('<b>Not known</b><span>uploads waiting</span>'), cards(p.html));
        assert.ok(p.html.includes('<dd>Paused: B2 is not answering, so the sweep skips each pass</dd>'), p.html);
        bucketDown = false;
        await storage.probeProvider('b2');
        assert.notStrictEqual((await page()).o.mode, 'paused', 'back once B2 answers');
        ok('B2 not answering: "Paused", what waits not known');

        // ── 6b. A pass that fails after one that finished: the older pass's mode and counts are not shown as today's ──
        const good = await storage.runSweep();
        assert.ok(!good.error && !good.skipped, JSON.stringify(good));
        assert.notStrictEqual((await page()).o.mode, 'failed');
        const realAll = db.all;
        db.all = async (sql, ...rest) => {
            if (/SELECT id, file_path, file_size FROM vods/.test(sql)) throw new Error('connection terminated');
            return realAll.call(db, sql, ...rest);
        };
        let failed;
        try { failed = await storage.runSweep(); } finally { db.all = realAll; }
        assert.strictEqual(failed.error, 'connection terminated', JSON.stringify(failed));
        p = await page();
        assert.deepStrictEqual([p.o.mode, p.o.waiting, typeof p.o.at], ['failed', null, 'string'], JSON.stringify(p.o));
        assert.ok(!JSON.stringify(p.o).includes('connection terminated'), 'the error text stays in the journal');
        assert.ok(cards(p.html).includes('<b>Last pass failed</b><span>offload mode</span>') && cards(p.html).includes('<b>Not known</b><span>uploads waiting</span>'), cards(p.html));
        assert.ok(p.html.includes("<dd>Last pass failed: the sweep&#39;s latest pass stopped with an error, so what waits is not known · ")
            || p.html.includes("<dd>Last pass failed: the sweep's latest pass stopped with an error, so what waits is not known · "), p.html);
        const recovered = await storage.runSweep();
        assert.ok(!recovered.error, JSON.stringify(recovered));
        p = await page();
        assert.ok(p.o.mode !== 'failed' && p.o.waiting && p.o.waiting.total !== null, JSON.stringify(p.o));
        ok('a pass that failed: "Last pass failed", what waits not known, until a pass finishes again');

        // ── 7. Offload off: "Off", nothing waiting, whatever the last pass said ──
        await storage.setSettings({ enabled: false }, { reason: 'test: off' });
        p = await page();
        assert.deepStrictEqual([p.o.mode, p.o.waiting], ['off', null]);
        assert.ok(cards(p.html).includes('<b>Off</b><span>offload mode</span>') && cards(p.html).includes('<b>None</b><span>uploads waiting</span>'));
        ok('offload off: "Off", nothing waiting');

        console.log = said;
        console.log('ops offload mode: all passed');
        s3.close();
        process.exit(0);
    } catch (err) {
        console.log = said; console.error = said;
        console.error(err);
        s3.close();
        process.exit(1);
    }
})();
