'use strict';
// scripts/r2-eviction-drill.js against a fake S3 (B2 and R2 buckets on one local endpoint, spoken to by
// the real AWS SDK through vod-storage) and a local Media serving /v/:id: the dry run changes nothing;
// the drill refuses when the canonical copy looks wrong, when a hold freezes placement, or when there
// is no R2 copy; --execute evicts the R2 copy, proves /v/:id is served from B2 with the same bytes,
// re-warms R2 and proves it again; a failed re-warm leaves the VOD served from B2; the CLI writes the artifact.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const receipts = require('./helpers/fake-store-receipts');
(async () => {
    // In this process: the test database is here (PGlite), and the fake S3 answers while the script awaits it.
    const { runScript } = require('./helpers/run-script');
    const runCli = async (args) => { const r = await runScript(path.join(__dirname, '../scripts/r2-eviction-drill.js'), args); return { status: r.code, stdout: r.out, stderr: r.err }; };

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-r2drill-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };

    // ── Fake S3: path-style /<bucket>/<key>; HEAD, GET (Range), PUT, DELETE ──
    const buckets = { 'b2-bucket': new Map(), 'r2-bucket': new Map() };
    const s3log = [];
    let refusePutTo = null;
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
            const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
            const key = rest.join('/');
            const store = buckets[bucket];
            s3log.push([req.method, bucket, key]);
            if (!store) { res.writeHead(404); return res.end(); }
            const obj = store.get(key);
            if (req.method === 'HEAD' || req.method === 'GET') {
                if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
                const m = /bytes=(\d+)-(\d+)?/.exec(req.headers.range || '');
                if (m && req.method === 'GET') {
                    const start = Number(m[1]), end = Math.min(obj.length - 1, m[2] != null ? Number(m[2]) : obj.length - 1);
                    res.writeHead(206, { 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${obj.length}`, ETag: '"e"' });
                    return res.end(obj.subarray(start, end + 1));
                }
                res.writeHead(200, { 'Content-Length': obj.length, ETag: '"e"', 'Content-Type': 'video/webm', ...(req.method === 'HEAD' ? receipts.headers(obj) : {}) });
                return res.end(req.method === 'GET' ? obj : undefined);
            }
            if (req.method === 'PUT') {
                if (refusePutTo === bucket) { res.writeHead(500, { 'Content-Type': 'application/xml' }); return res.end('<Error><Code>InternalError</Code></Error>'); }
                let body = Buffer.concat(chunks);
                if (req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || '')) body = decodeAwsChunked(body);
                store.set(key, receipts.notePut(req, body));
                res.writeHead(200, { ETag: '"e"' });
                return res.end();
            }
            if (req.method === 'DELETE') { store.delete(key); res.writeHead(204); return res.end(); }
            res.writeHead(405); res.end();
        });
    });

    // B2 uploads go through B2's native API: here into the fake B2 bucket, refused like a PUT.
    receipts.fakeB2Native((key, body) => {
        if (refusePutTo === 'b2-bucket') throw new Error('B2 file upload returned HTTP 500');
        buckets['b2-bucket'].set(key, body);
    });

    (async () => {
        await new Promise((r) => s3.listen(0, '127.0.0.1', r));
        const endpoint = `http://127.0.0.1:${s3.address().port}`;
        Object.assign(process.env, {
            VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
            THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
            MEDIA_DATA_DIR: dir('data'),   // the B2 read counts' spool (server/placement/b2-reads.js spoolDir())
            MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
            MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
            AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
        });
        const db = require('../server/db/database');
        const model = require('../server/objects/model');
        const storage = require('../server/vod/vod-storage');
        // The revisioned tier policies load once the database is open (server/index.js does this at boot).
        await storage.tierConfig.init(storage.DEFAULTS);
        await require('../server/objects/tier-policy').init();
        const { runDrill, providerOfUrl } = require('../scripts/r2-eviction-drill');
        // Both buckets live on one local endpoint, so their measured latencies are noise: pin them equal so the
        // router ranks the copies by tier alone (a few ms of jitter could otherwise promote B2 over R2).
        const signals = require('../server/placement/signals');
        signals.latencyEWMA = () => 50;
        const conn = db.getDb();

        // Media serving /v/:id, as production does.
        const express = require('express');
        const app = express();
        app.use('/', require('../server/public/routes'));
        const media = http.createServer(app);
        await new Promise((r) => media.listen(0, '127.0.0.1', r));
        const baseUrl = `http://127.0.0.1:${media.address().port}`;

        const bytes = crypto.randomBytes(3 * 1024 * 1024 + 123);
        const addVod = async (id, { provider = 'r2', visibility = 'public', size = bytes.length } = {}) => {
            const key = `vods/drill-${id}.webm`;
            await conn.prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, storage_key) OVERRIDING SYSTEM VALUE
                          VALUES (?, 'live', 5, 'Drill', ?, ?, ?, ?, 60, ?, ?) RETURNING id`).run(id, `/gone/drill-${id}.webm`, size, visibility === 'private' ? 0 : 1, visibility, provider, key);
            // Copies as the current code leaves them: each store holds its SHA-256 receipt for the bytes.
            buckets['b2-bucket'].set(key, receipts.stored('b2', bytes));
            if (provider === 'r2') buckets['r2-bucket'].set(key, receipts.stored('r2', bytes));
            await model.sync('vod', id);
            return key;
        };
        const deps = { storage, db, model };
        const opts = (o) => ({ http: true, baseUrl, maxMb: 512, ...o });
        assert.strictEqual(providerOfUrl(`${endpoint}/r2-bucket/vods/x.webm?X-Amz-Signature=1`, storage), 'r2');
        assert.strictEqual(providerOfUrl('https://b2-bucket.s3.example/vods/x.webm', { bucketFor: (p) => `${p}-bucket`, endpointFor: () => 'https://s3.example' }), 'b2');

        // ── Dry run: checks only ──
        const key1 = await addVod(1);
        let art = await runDrill(opts({ vodId: 1 }), deps);
        assert.strictEqual(art.verdict, 'dry-run', art.reason);
        assert.deepStrictEqual(art.steps.map((s) => s.name), ['plan']);
        assert.ok(buckets['r2-bucket'].has(key1) && (await db.get('SELECT storage_provider FROM vods WHERE id = 1')).storage_provider === 'r2', 'nothing moved');
        assert.ok(!s3log.some(([m]) => m === 'PUT' || m === 'DELETE'), 'no writes to either bucket');
        assert.strictEqual(art.checks.first_mib.b2, art.checks.first_mib.r2);
        console.log('✅ dry run: preconditions and copy checks only, nothing changes');

        // ── Refusals ──
        const key2 = await addVod(2);
        buckets['b2-bucket'].set(key2, bytes.subarray(0, 100));
        assert.match((await runDrill(opts({ vodId: 2, execute: true }), deps)).reason, /differ in size/);
        buckets['b2-bucket'].set(key2, Buffer.concat([Buffer.from([bytes[0] ^ 0xff]), bytes.subarray(1)]));   // always differs (a fixed 'X' matched random bytes 1 run in 256)
        assert.match((await runDrill(opts({ vodId: 2, execute: true }), deps)).reason, /first MiB/);
        buckets['b2-bucket'].delete(key2);
        assert.match((await runDrill(opts({ vodId: 2, execute: true }), deps)).reason, /B2 canonical copy is missing/);
        assert.ok(buckets['r2-bucket'].has(key2), 'a refused drill deletes nothing');
        await addVod(3, { provider: 'b2' });
        assert.match((await runDrill(opts({ vodId: 3, execute: true }), deps)).reason, /not R2/);
        await addVod(4);
        const hold = await model.placeHold({ object_id: (await db.get('SELECT object_id FROM vods WHERE id = 4')).object_id, kind: 'evidence', reason: 'drill test' });
        assert.match((await runDrill(opts({ vodId: 4, execute: true }), deps)).reason, /retention hold/);
        await model.releaseHold(hold.id, 'test');
        await addVod(5, { visibility: 'private' });
        assert.match((await runDrill(opts({ vodId: 5, execute: true }), deps)).reason, /private/);
        assert.strictEqual((await runDrill(opts({ pick: true }), deps)).vod_id, 1, '--pick takes the smallest public R2 VOD that is not held');
        console.log('✅ refused: canonical copy wrong size / different bytes / missing, not on R2, held, private over HTTP');

        // ── Execute: evict, served from B2, re-warm, served from R2 ──
        s3log.length = 0;
        art = await runDrill(opts({ vodId: 1, execute: true }), deps);
        assert.strictEqual(art.verdict, 'pass', `${art.reason} ${JSON.stringify(art.steps, null, 1)}`);
        assert.deepStrictEqual(art.steps.map((s) => [s.name.split(':')[0], s.ok]), [['before', true], ['evict', true], ['from B2', true], ['re-warm', true], ['after', true]]);
        assert.deepStrictEqual([art.steps[0].provider, art.steps[2].provider, art.steps[4].provider], ['r2', 'b2', 'r2'], 'GET /v/1 went R2 -> B2 -> R2');
        assert.deepStrictEqual([art.steps[0].status, art.steps[2].range_status], [302, 206]);
        const sha = crypto.createHash('sha256').update(bytes.subarray(0, 1024 * 1024)).digest('hex');
        assert.ok(art.steps.filter((s) => s.first_mib_sha256).every((s) => s.first_mib_sha256 === sha), 'the same bytes every time');
        assert.ok(s3log.some(([m, b]) => m === 'DELETE' && b === 'r2-bucket') && s3log.some(([m, b]) => m === 'PUT' && b === 'r2-bucket'), 'the R2 copy was really deleted and written back');
        assert.ok(!s3log.some(([m, b]) => (m === 'DELETE' || m === 'PUT') && b === 'b2-bucket'), 'B2 was never written');
        assert.deepStrictEqual(buckets['r2-bucket'].get(key1), bytes, 'R2 holds the same bytes again');
        assert.strictEqual((await db.get('SELECT storage_provider FROM vods WHERE id = 1')).storage_provider, 'r2');
        assert.deepStrictEqual(art.locations.after_evict.map((l) => l.provider).sort(), ['b2']);
        assert.deepStrictEqual(art.locations.after.map((l) => [l.provider, l.state]).sort(), [['b2', 'present'], ['r2', 'present']]);
        console.log('✅ execute: R2 copy evicted, /v served from B2 with the same bytes, R2 re-warmed and serving again');

        // ── A failed re-warm leaves the VOD served from B2 ──
        await addVod(6);
        refusePutTo = 'r2-bucket';
        art = await runDrill(opts({ vodId: 6, execute: true, http: false }), deps);
        refusePutTo = null;
        assert.strictEqual(art.verdict, 'fail');
        assert.deepStrictEqual(art.steps.map((s) => s.ok), [true, true, true, false]);
        assert.strictEqual(art.steps[0].via, 'resolvePlayback', '--no-http decides in-process');
        assert.strictEqual((await db.get('SELECT storage_provider FROM vods WHERE id = 6')).storage_provider, 'b2');
        assert.strictEqual((await storage.resolvePlayback(await db.get('SELECT * FROM vods WHERE id = 6'))).provider, 'b2', 'still served, from B2');
        console.log('✅ a failed re-warm stops the drill with the VOD served from B2');

        // ── The CLI writes the artifact ──
        const out = path.join(tmp, 'artifact.json');
        const cli = await runCli(['--vod', '1', '--no-http', '--out', out]);
        assert.strictEqual(cli.status, 0, cli.stderr + cli.stdout);
        const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
        assert.deepStrictEqual([saved.drill, saved.mode, saved.verdict, saved.vod_id], ['r2-eviction', 'dry-run', 'dry-run', 1]);
        const refused = await runCli(['--vod', '3', '--out', path.join(tmp, 'r.json')]);
        assert.strictEqual(refused.status, 2, 'refused -> exit 2');
        console.log('✅ CLI: dry run by default, JSON artifact written, exit codes');

        // ── The CLI writes what it read from B2 before it exits (server/placement/b2-reads.js) ──
        // Its first-MiB checks of the B2 copy and the re-warm copy B2 -> R2 count against B2's daily cap; the counts are
        // in this process's memory, so an exit without a flush would drop them.
        const reads = require('../server/placement/b2-reads');
        reads._reset();
        await db.run('DELETE FROM media_b2_read_days');
        const exec = await runCli(['--vod', '1', '--execute', '--no-http', '--out', path.join(tmp, 'x.json')]);
        assert.strictEqual(exec.status, 0, exec.stderr + exec.stdout);
        const written = Object.fromEntries((await db.all('SELECT purpose, reads, bytes FROM media_b2_read_days')).map((r) => [r.purpose, [Number(r.reads), Number(r.bytes)]]));
        assert.deepStrictEqual(written, { drill: [2, 2 * 1024 * 1024], move: [1, bytes.length] },
            'the before check and the from-B2 check (1 MiB each) and the re-warm copy, written before the exit');
        console.log('✅ CLI: what the drill read from B2 is written before it exits');

        // ── Both copy checks finish before the CLI writes its counts: R2 answers 503 while B2 is still sending ──
        // B2's body comes only once R2's 503 has been answered and everything that followed it at once has run: a drill
        // that gave up on R2 first and flushed would write one read of 0 bytes, and the 4,096 bytes come after the flush.
        reads._reset();
        await db.run('DELETE FROM media_b2_read_days');
        const realFetch = globalThis.fetch;
        let release;
        const gate = new Promise((r) => { release = r; });
        globalThis.fetch = async (url, init) => {
            const u = String(url);
            if (u.includes('/r2-bucket/')) { setImmediate(release); return new Response('unavailable', { status: 503 }); }
            if (u.includes('/b2-bucket/')) {
                return new Response(new ReadableStream({ async start(c) { await gate; c.enqueue(new Uint8Array(4096)); c.close(); } }), { status: 206 });
            }
            return realFetch(url, init);
        };
        let probe;
        try { probe = await runCli(['--vod', '1', '--no-http', '--out', path.join(tmp, 'probe.json')]); } finally { globalThis.fetch = realFetch; }
        assert.strictEqual(probe.status, 1, 'R2 failing its check fails the drill');
        assert.match(probe.stderr, /HTTP 503/);
        const probed = Object.fromEntries((await db.all('SELECT purpose, reads, bytes FROM media_b2_read_days')).map((r) => [r.purpose, [Number(r.reads), Number(r.bytes)]]));
        assert.deepStrictEqual(probed, { drill: [1, 4096] }, 'the B2 check finished, and all 4,096 bytes were written, before the exit');
        assert.deepStrictEqual(reads.held(), [], 'nothing came after the flush');
        console.log('✅ CLI: a failed R2 check waits for the B2 check before the counts are written');

        // ── A failed last write is kept on disk and added once by the service; lost only if that fails too ──
        const realRun = db.run;
        const refuseCounts = () => { db.run = async (sql, params) => { if (/media_b2_read_days/.test(sql)) throw new Error('database unavailable'); return realRun(sql, params); }; };
        const spoolDir = reads.spoolDir();
        assert.strictEqual(spoolDir, path.join(process.env.MEDIA_DATA_DIR, 'b2-reads'));
        const allCounts = async () => Object.fromEntries((await db.all('SELECT day, purpose, reads, bytes FROM media_b2_read_days')).map((r) => [`${r.day}|${r.purpose}`, [Number(r.reads), Number(r.bytes)]]));
        const day = reads.dayOf(Date.now());
        const drillCounts = { [`${day}|drill`]: [2, 2 * 1024 * 1024], [`${day}|move`]: [1, bytes.length] };

        // Neither the database nor the disk: a passing drill still exits 1 and says what was lost.
        reads._reset();
        await db.run('DELETE FROM media_b2_read_days');
        fs.writeFileSync(spoolDir, 'not a directory');
        refuseCounts();
        let lost;
        try { lost = await runCli(['--vod', '1', '--execute', '--no-http', '--out', path.join(tmp, 'lost.json')]); } finally { db.run = realRun; fs.unlinkSync(spoolDir); }
        assert.strictEqual(lost.status, 1, 'counts that could not be kept anywhere fail the run whatever the verdict');
        assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'lost.json'), 'utf8')).verdict, 'pass');
        assert.match(lost.stderr, /could not be kept on disk.*"purpose":"drill".*"bytes":2097152/);

        // The database refuses the last write: the counts go to the spool and the exit stays the verdict's.
        reads._reset();
        await db.run('DELETE FROM media_b2_read_days');
        refuseCounts();
        let kept;
        try { kept = await runCli(['--vod', '1', '--execute', '--no-http', '--out', path.join(tmp, 'kept.json')]); } finally { db.run = realRun; }
        assert.strictEqual(kept.status, 0, kept.stderr + kept.stdout);
        assert.match(kept.stderr, /database unavailable.*kept in/);
        const keptArt = JSON.parse(fs.readFileSync(path.join(tmp, 'kept.json'), 'utf8'));
        assert.deepStrictEqual([keptArt.b2_reads.written, keptArt.b2_reads.lost, path.dirname(keptArt.b2_reads.spooled)], [false, false, spoolDir]);
        const spoolFile = keptArt.b2_reads.spooled;
        const spooled = fs.readFileSync(spoolFile, 'utf8');
        reads._reset();   // the script's process is gone: only the file holds the counts
        assert.deepStrictEqual(await allCounts(), {}, 'nothing written yet');
        assert.strictEqual(await reads.flush(), 0, 'the stop flush leaves the spool alone');
        assert.ok(fs.existsSync(spoolFile));
        // The service's flush fails once: the file stays for the next.
        refuseCounts();
        await assert.rejects(reads.flush({ spooled: true }), /database unavailable/);
        db.run = realRun;
        assert.ok(fs.existsSync(spoolFile), 'a failed flush keeps the spool file');
        assert.strictEqual(await reads.flush({ spooled: true }), 2);
        assert.deepStrictEqual(await allCounts(), drillCounts, 'added under their own UTC day');
        assert.ok(!fs.existsSync(spoolFile), 'and the file removed');
        // A file that outlived its commit (a crash before the removal) is not added twice.
        fs.writeFileSync(spoolFile, spooled);
        await reads.flush({ spooled: true });
        assert.deepStrictEqual(await allCounts(), drillCounts, 'once only');
        assert.ok(!fs.existsSync(spoolFile));
        console.log('✅ CLI: a failed last write is kept on disk and added once by the service; lost only with exit 1');

        // ── The spool file is written whole before it is named and the counts cleared ──
        // The disk takes at most 16 bytes per write (a short write, as a full or slow disk can): the rest is written
        // too, and the service's flush adds every count. A write that makes no progress is a failure: lost, exit 1,
        // no file left behind.
        const realWriteSync = fs.writeSync; const realOpenSync = fs.openSync;
        const limitSpoolWrites = (max) => {
            const spoolFds = new Set();
            fs.openSync = (file, ...rest) => { const fd = realOpenSync(file, ...rest); if (String(file).startsWith(spoolDir + path.sep)) spoolFds.add(fd); return fd; };
            fs.writeSync = (fd, data, a, b, c) => {
                if (!spoolFds.has(fd)) return realWriteSync(fd, data, a, b, c);
                let buf = data; let off = a || 0; let len = b; let pos = c;
                if (typeof data === 'string') { buf = Buffer.from(data, 'utf8'); off = 0; len = buf.length; pos = typeof a === 'number' ? a : null; }
                if (len === undefined) len = buf.length - off;
                return max ? realWriteSync(fd, buf, off, Math.min(len, max), pos) : 0;
            };
        };
        const restoreWrites = () => { fs.writeSync = realWriteSync; fs.openSync = realOpenSync; };
        const spoolFiles = () => fs.readdirSync(spoolDir).sort();
        reads._reset();
        await db.run('DELETE FROM media_b2_read_days');
        refuseCounts(); limitSpoolWrites(16);
        let short;
        try { short = await runCli(['--vod', '1', '--execute', '--no-http', '--out', path.join(tmp, 'short.json')]); } finally { db.run = realRun; restoreWrites(); }
        assert.strictEqual(short.status, 0, short.stderr + short.stdout);
        const shortArt = JSON.parse(fs.readFileSync(path.join(tmp, 'short.json'), 'utf8'));
        assert.strictEqual(shortArt.b2_reads.lost, false);
        assert.ok(fs.statSync(shortArt.b2_reads.spooled).size > 16, 'more than the first short write');
        JSON.parse(fs.readFileSync(shortArt.b2_reads.spooled, 'utf8'));
        reads._reset();
        assert.strictEqual(await reads.flush({ spooled: true }), 2);
        assert.deepStrictEqual(await allCounts(), drillCounts, 'a spool written in short pieces is recovered whole');
        assert.deepStrictEqual(spoolFiles(), [], 'and removed, nothing set aside');

        reads._reset();
        await db.run('DELETE FROM media_b2_read_days');
        refuseCounts(); limitSpoolWrites(0);
        let stuck;
        try { stuck = await runCli(['--vod', '1', '--execute', '--no-http', '--out', path.join(tmp, 'stuck.json')]); } finally { db.run = realRun; restoreWrites(); }
        assert.strictEqual(stuck.status, 1, 'a spool write that makes no progress loses the counts: exit 1');
        assert.match(stuck.stderr, /could not be kept on disk \(short write: 0 of \d+ bytes\).*"purpose":"drill"/);
        assert.deepStrictEqual(spoolFiles(), [], 'no partial file, named or not');
        assert.strictEqual(reads.held().reduce((t, b) => t + b.bytes, 0), 2 * 1024 * 1024 + bytes.length, 'the counts stay in memory');
        console.log('✅ CLI: a short disk write is completed before the spool is named; no progress is a loss, said with exit 1');

        // ── A filesystem error reading a spool keeps it for the next flush; only malformed content is set aside ──
        reads._reset();
        await db.run('DELETE FROM media_b2_read_days');
        refuseCounts();
        try { kept = await runCli(['--vod', '1', '--execute', '--no-http', '--out', path.join(tmp, 'kept2.json')]); } finally { db.run = realRun; }
        const keptFile = JSON.parse(fs.readFileSync(path.join(tmp, 'kept2.json'), 'utf8')).b2_reads.spooled;
        reads._reset();
        const realReadFileSync = fs.readFileSync;
        fs.readFileSync = (file, ...rest) => {
            if (String(file) === keptFile) throw Object.assign(new Error(`EIO: i/o error, read '${file}'`), { code: 'EIO', errno: -5 });
            return realReadFileSync(file, ...rest);
        };
        try { await reads.flush({ spooled: true }); } finally { fs.readFileSync = realReadFileSync; }
        assert.deepStrictEqual(await allCounts(), {}, 'nothing added while the file cannot be read');
        assert.deepStrictEqual(spoolFiles(), [path.basename(keptFile)], 'a read error leaves the spool where it is, not .bad');
        assert.strictEqual(await reads.flush({ spooled: true }), 2, 'the next flush, I/O back, adds it');
        assert.deepStrictEqual(await allCounts(), drillCounts);
        assert.deepStrictEqual(spoolFiles(), []);
        const junk = `${day}-1-aaaaaaaaaaaa.json`; const noBatch = `${day}-1-bbbbbbbbbbbb.json`;
        fs.writeFileSync(path.join(spoolDir, junk), '{"version":1,"ba');
        fs.writeFileSync(path.join(spoolDir, noBatch), '{"version":1}');
        await reads.flush({ spooled: true });
        assert.deepStrictEqual(spoolFiles(), [`${junk}.bad`, `${noBatch}.bad`], 'malformed content is set aside, never deleted');
        assert.deepStrictEqual(await allCounts(), drillCounts, 'and never counted');
        fs.unlinkSync(path.join(spoolDir, `${junk}.bad`)); fs.unlinkSync(path.join(spoolDir, `${noBatch}.bad`));
        console.log('✅ flush: a spool it cannot read now is retried; only malformed content goes to .bad');

        media.close();
        s3.close();
        console.log('\nr2 eviction drill: all checks passed');
        process.exit(0);
    })().catch((err) => { console.error(err); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
