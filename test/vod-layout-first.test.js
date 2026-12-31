'use strict';
// The rebuild for seeking (the health job's layout sweep) on 12-23, on a migrated database, a fake B2 spoken to by the
// real AWS SDK, and real MP4s ffmpeg makes (skipped without ffmpeg):
//   - a tier move rebuilds a fragmented local recording before it uploads it, so B2 gets the faststart file (five
//     recordings had gone up fragmented, come back, been rebuilt and gone up again: 29.6 GB each way);
//   - a rebuild that does not check out is remembered on the row for that file version: two tries across restarts,
//     then the recording is left as it is (not fetched, not rebuilt, moved as it is) and listed on /me/ops; a new file
//     version is asked again (7263 and 7260 were tried five times that day, 6436 four);
//   - the check measures the rebuilt file against its source, stream by stream: audio that ends 7 s before the picture
//     is kept, not refused ("141 s for 148 s"); a picture cut short is refused.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const r2Like = require('./helpers/r2-like');
const { execFileSync } = require('child_process');

const have = (bin) => { try { execFileSync(bin, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
if (!have('ffmpeg') || !have('ffprobe')) { console.log('vod layout first: skipped (needs ffmpeg and ffprobe)'); process.exit(0); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-layout-first-'));
const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
const src = dir('src');
// 20 s of picture, 13 s of sound, fragmented as the recorder left them.
const v = path.join(src, 'v.mp4'), a = path.join(src, 'a.m4a'), FRAG = path.join(src, 'frag.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=20:size=64x48:rate=10', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', v]);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=duration=13', '-c:a', 'aac', a]);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', v, '-i', a, '-map', '0:v', '-map', '1:a', '-c', 'copy', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', FRAG]);

const buckets = { 'b2-bucket': new Map(), 'r2-bucket': new Map() };
const bucket = buckets['b2-bucket'];
const s3 = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
        const [, name, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
        const key = rest.join('/');
        const store = buckets[name];
        if (!store) { res.writeHead(404); return res.end(); }
        const unchunk = (buf) => {
            if (!(req.headers['x-amz-decoded-content-length'] || /aws-chunked/.test(req.headers['content-encoding'] || ''))) return buf;
            const out = []; let i = 0;
            for (;;) {
                const nl = buf.indexOf('\r\n', i);
                const size = parseInt(buf.subarray(i, nl).toString().split(';')[0], 16);
                if (!size) break;
                out.push(buf.subarray(nl + 2, nl + 2 + size)); i = nl + 2 + size + 2;
            }
            return Buffer.concat(out);
        };
        if (r2Like.multipart(req, res, { url: new URL(req.url, 'http://x'), bucket: name, key, body: unchunk(Buffer.concat(chunks)) }, (k, v) => store.set(k, v))) return;
        if (!key && req.method === 'HEAD') { res.writeHead(200); return res.end(); }
        const obj = store.get(key);
        if (req.method === 'HEAD' || req.method === 'GET') {
            if (!obj) { res.writeHead(404, { 'Content-Type': 'application/xml' }); return res.end(req.method === 'GET' ? '<Error><Code>NoSuchKey</Code></Error>' : undefined); }
            res.writeHead(200, { 'Content-Length': obj.length, ETag: r2Like.etag(obj), 'Content-Type': 'video/mp4' });
            return res.end(req.method === 'GET' ? obj : undefined);
        }
        if (req.method === 'PUT') {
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
            store.set(key, body);
            res.writeHead(200, { ETag: r2Like.etag(body) });
            return res.end();
        }
        if (req.method === 'DELETE') { store.delete(key); res.writeHead(204); return res.end(); }
        res.writeHead(405); res.end();
    });
});

(async () => {
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'), THUMBNAILS_PATH: dir('thumbnails'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_B2_ENDPOINT: endpoint, MEDIA_B2_BUCKET: 'b2-bucket', MEDIA_B2_KEY_ID: 'k', MEDIA_B2_APP_KEY: 's', MEDIA_B2_REGION: 'us-west-004',
        MEDIA_R2_ENDPOINT: endpoint, MEDIA_R2_BUCKET: 'r2-bucket', MEDIA_R2_ACCESS_KEY_ID: 'k', MEDIA_R2_SECRET_ACCESS_KEY: 's',
        AWS_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED', AWS_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    });
    const said = console.log, warned = console.warn, erred = console.error;
    try {
        const db = require('../server/db/database');
        const model = require('../server/objects/model');
        const storage = require('../server/vod/vod-storage');
        const layout = require('../server/vod/mp4-layout');
        const tools = require('../server/vod/media-tools');
        const ops = require('../server/me/ops');
        await storage.tierConfig.init(storage.DEFAULTS);
        await require('../server/objects/tier-policy').init();
        await storage.setSettings({ hotDiskPressurePct: 100, criticalDiskPct: 100, minFreeGb: 0 }, { reason: 'test: no pressure drain' });
        await db.upsertApp({ app_id: 'live', api_key: 'live-key-layout-first' });
        // A test machine's /tmp may be smaller than the disk guard's floor; these files are a few hundred KB.
        tools.hasRoomFor = async () => true;
        // What ffprobe reads: the real answer, or (a stand-in) production's for the rebuilt copy.
        const probeReal = tools.probeDuration;
        let copyReads = null;        // (real probe) => the probe of a rebuilt copy
        let probes = [];
        tools.probeDuration = async (file, o) => {
            probes.push(String(file));
            const r = await probeReal(file, o);
            return copyReads && String(file).endsWith('.layout.mp4') ? copyReads(r, file) : r;
        };
        const job = () => require('../server/vod/health-job');
        const LAYOUT_TRIES_PLUS_ONE = job().LAYOUT_MAX_TRIES + 1;
        const restart = () => { delete require.cache[require.resolve('../server/vod/health-job')]; };
        const logs = [];
        console.log = (...x) => logs.push(x.join(' ')); console.warn = console.log; console.error = console.log;

        const addVod = async (id, { age = '-10 days' } = {}) => {
            const name = `vod-live-${id}-1798000000000.mp4`;
            const file = path.join(process.env.VOD_PATH, name);
            fs.copyFileSync(FRAG, file);
            await db.run(`INSERT INTO vods (id, app_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider, created_at) OVERRIDING SYSTEM VALUE
                    VALUES (?, 'live', 't', ?, ?, 1, 'public', 20, 'local', datetime('now', ?))`, [id, file, fs.statSync(file).size, age]);
            await model.sync('vod', id);
            return { file, key: `vods/${name}` };
        };
        const row = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
        const layoutOfBytes = async (buf) => { const f = path.join(tmp, 'peek.mp4'); fs.writeFileSync(f, buf); return await layout.layoutOf({ filePath: f }); };
        // Production's ffprobe on 7263's rebuilt copy: the container says 141 s while the picture runs 148 s (here: 13 of 20).
        const containerSaysAudio = (r) => ({ ...r, seconds: 13.0 });
        const pictureCutShort = (r) => ({ ...r, seconds: 13.0, streams: r.streams.map((st) => (st.codec_type === 'video' ? { ...st, duration: '13.0' } : st)) });

        // ── 1. The tier sweep rebuilds before it uploads: B2 gets the faststart file, once ──
        const one = await addVod(1);
        const sweep = await storage.runSweep();
        assert.ok(sweep.migrated >= 1, JSON.stringify(sweep));
        const r1 = await row(1);
        assert.strictEqual(r1.storage_provider, 'b2');
        assert.ok(r1.layout_checked_at, 'the check is recorded');
        const up = await layoutOfBytes(bucket.get(one.key));
        assert.deepStrictEqual([up.ok, up.fragmented, up.moovFirst], [true, false, true], `B2 got the rebuilt file: ${up.kinds}`);
        assert.strictEqual(Number(r1.file_size), bucket.get(one.key).length, 'the row has the rebuilt size');
        assert.ok(!fs.existsSync(one.file) && !fs.existsSync(one.file + '.layout.mp4'), 'nothing left on this disk');
        console.log = said; console.log('✅ a tier move rebuilds a fragmented recording before it uploads it'); console.log = (...x) => logs.push(x.join(' '));

        // ── 2. The check measures the copy against its source: short audio kept, a short picture refused ──
        const two = await addVod(2, { age: '-0 days' });
        const original = fs.readFileSync(two.file);
        copyReads = pictureCutShort;
        let out = (await job()._layoutSweep()).find((x) => x.id === 2);
        assert.deepStrictEqual([out.status, out.tries], ['remux_failed', 1], JSON.stringify(out));
        assert.ok(original.equals(fs.readFileSync(two.file)), 'the file is untouched');
        assert.ok(/video 13 s, audio 13 s for video 20 s, audio 13 s/.test((await row(2)).layout_error), (await row(2)).layout_error);
        const three = await addVod(3, { age: '-0 days' });
        copyReads = containerSaysAudio;
        out = await job()._checkLayout(await row(3));
        assert.strictEqual(out.status, 'remuxed', 'audio 7 s shorter than the picture, as in the source, checks out');
        assert.strictEqual((await layout.layoutOf({ filePath: three.file })).fragmented, false);
        console.log = said; console.log('✅ the rebuilt copy is measured against its source, stream by stream'); console.log = (...x) => logs.push(x.join(' '));

        // ── 3. Two tries a file version, across restarts; then left, listed, and moved as it is ──
        copyReads = pictureCutShort;
        restart();
        out = (await job()._layoutSweep()).find((x) => x.id === 2);
        assert.deepStrictEqual([out.status, out.tries], ['remux_failed', 2], 'tried again after a restart, once');
        assert.ok(logs.some((l) => /vod 2 stays as it is: .*tried 2 times, left for a person/.test(l)), 'said once it gives up');
        restart(); probes = [];
        out = await job()._layoutSweep();
        assert.ok(!out.some((x) => x.id === 2), `not asked a third time: ${JSON.stringify(out)}`);
        assert.ok(!probes.some((p) => p.includes('vod-live-2-')), 'nothing read or rebuilt');
        assert.strictEqual((await job()._checkLayout(await row(2))).status, 'left');
        const listed = (await ops.report({ appId: 'live' })).missing.layout_left;
        assert.strictEqual(listed.total, 1);
        assert.deepStrictEqual([listed.vods[0].id, listed.vods[0].tries], [2, 2]);
        assert.ok(/did not check out/.test(listed.vods[0].error));
        assert.strictEqual((await ops.report({ appId: 'games' })).missing.layout_left.total, 0, 'another tenant sees none of it');
        const moved = await storage.moveToCold(2);
        assert.ok(moved.ok, JSON.stringify(moved));
        assert.ok(original.equals(bucket.get(two.key)), 'moved as it is, not rebuilt');
        assert.ok(!probes.some((p) => p.includes('vod-live-2-')));
        console.log = said; console.log('✅ a rebuild that does not check out is tried twice, then left and listed for a person'); console.log = (...x) => logs.push(x.join(' '));

        // ── 4. A new file version is asked again; a row from before the tries were kept is asked like any other ──
        const four = await addVod(4, { age: '-0 days' });
        await db.run('UPDATE vods SET layout_tries = 2, layout_tried_size = ? WHERE id = 4', [fs.statSync(four.file).size + 1]);
        const five = await addVod(5, { age: '-0 days' });
        await db.run('UPDATE vods SET layout_tries = NULL, layout_tried_size = NULL WHERE id = 5');
        copyReads = null;
        restart();
        const seen = (await job()._layoutSweep()).map((x) => x.id);
        assert.ok(seen.includes(5) && !seen.includes(2), JSON.stringify(seen));
        const again = (await job()._layoutSweep()).map((x) => x.id);
        assert.ok(again.includes(4), `a new version: ${JSON.stringify(again)}`);
        assert.strictEqual((await layout.layoutOf({ filePath: four.file })).fragmented, false);
        console.log = said; console.log('✅ a new file version, and a row from before, are asked again');

        // ── 5. A move waits while the health job rebuilds the same file ──
        const six = await addVod(6, { age: '-0 days' });
        let release;
        const gate = new Promise((r) => { release = r; });
        copyReads = (r) => r;
        const realHasRoom = tools.hasRoomFor;
        tools.hasRoomFor = async () => { await gate; return true; };
        const checking = job()._checkLayout(await row(6));
        await new Promise((r) => setTimeout(r, 50));
        const during = await storage.moveToCold(6);
        assert.deepStrictEqual([during.ok, /rebuilt for seeking/.test(during.error)], [false, true], JSON.stringify(during));
        assert.ok(fs.existsSync(six.file) && !bucket.has(six.key), 'the file is still here, nothing uploaded');
        release();
        assert.strictEqual((await checking).status, 'remuxed');
        tools.hasRoomFor = realHasRoom;
        assert.ok((await storage.moveToCold(6)).ok, 'and moves after');
        console.log = said; console.log('✅ a tier move never uploads a file the health job is rebuilding'); console.log = (...x) => logs.push(x.join(' '));

        // ── 6. While something records: a move that can wait waits; one under pressure goes up as it is ──
        const seven = await addVod(7, { age: '-0 days' });
        const recorder = require('../server/vod/recorder');
        const activeReal = recorder.activeCount;
        recorder.activeCount = () => 1;
        probes = [];
        const waits = await storage.moveToCold(7, { waitForIdle: true });
        assert.deepStrictEqual([waits.ok, waits.deferred], [false, true], JSON.stringify(waits));
        assert.ok(fs.existsSync(seven.file) && !bucket.has(seven.key) && !(await row(7)).layout_checked_at, 'still here, not checked off');
        assert.ok(!probes.length, 'no rebuild while something records');
        const pressed = await storage.moveToCold(7);
        assert.ok(pressed.ok, JSON.stringify(pressed));
        assert.strictEqual((await layoutOfBytes(bucket.get(seven.key))).fragmented, true, 'under pressure it goes up as it is');
        assert.ok(!(await row(7)).layout_checked_at, 'left for the health job');
        recorder.activeCount = activeReal;
        console.log = said; console.log('✅ no rebuild while something records: the move waits, or under pressure goes as it is'); console.log = (...x) => logs.push(x.join(' '));

        // ── 7. The twin path: the sweep's R2 promotion of a local recording rebuilds it first; an admin's does not ──
        const eight = await addVod(8, { age: '-0 days' });
        const promoted = await storage.promoteToR2(8, { trigger: 'sweep', reason: 'test' });
        assert.ok(promoted.ok, JSON.stringify(promoted));
        for (const b of ['b2-bucket', 'r2-bucket']) {
            const got = await layoutOfBytes(buckets[b].get(eight.key));
            assert.deepStrictEqual([got.fragmented, got.moovFirst], [false, true], `${b} got the rebuilt file`);
        }
        const nine = await addVod(9, { age: '-0 days' });
        probes = [];
        assert.ok((await storage.promoteToR2(9, { trigger: 'admin', reason: 'test' })).ok);
        assert.strictEqual((await layoutOfBytes(buckets['r2-bucket'].get(nine.key))).fragmented, true, 'a request does not wait for a rebuild');
        assert.ok(!probes.length);
        console.log = said; console.log('✅ the sweep\'s R2 promotion of a local recording rebuilds it first');

        // ── 8. A rebuild that could not be measured is not a verdict: killed at its time budget (or by a restart), or its
        //       copy's probe timed out, it is tried again and never left for a person ──
        console.log = (...x) => logs.push(x.join(' '));
        const ten = await addVod(10, { age: '-0 days' });
        const budgetReal = tools.remuxBudgetMs;
        tools.remuxBudgetMs = () => 1;   // ffmpeg is SIGKILLed at once, as at the end of a real budget
        copyReads = null;
        for (let i = 0; i < LAYOUT_TRIES_PLUS_ONE; i++) {
            restart();
            out = await job()._checkLayout(await row(10));
            assert.notStrictEqual(out.status, 'left', `a killed rebuild is not a try: ${JSON.stringify(out)}`);
        }
        tools.remuxBudgetMs = budgetReal;
        assert.strictEqual((await row(10)).layout_tries, null, 'no try recorded for a killed rebuild');
        assert.ok(fs.existsSync(ten.file) && !fs.existsSync(ten.file + '.layout.mp4'), 'the file as it was, no copy left');
        restart();
        assert.strictEqual((await job()._checkLayout(await row(10))).status, 'remuxed', 'and rebuilt once it can run');
        const eleven = await addVod(11, { age: '-0 days' });
        copyReads = (r, file) => probeReal(file, { timeoutMs: 1 });   // the real ffprobe, timed out on the copy
        for (let i = 0; i < LAYOUT_TRIES_PLUS_ONE; i++) {
            restart();
            out = await job()._checkLayout(await row(11));
            assert.notStrictEqual(out.status, 'left', `a probe that timed out is not a try: ${JSON.stringify(out)}`);
        }
        assert.strictEqual((await row(11)).layout_tries, null, 'no try recorded for a copy that could not be measured');
        assert.strictEqual((await layout.layoutOf({ filePath: eleven.file })).fragmented, true, 'and the file is not replaced unmeasured');
        copyReads = null;
        console.log = said; console.log('✅ a rebuild killed or not measured is tried again, not counted against the file');

        // ── 9. A recording deleted while the move rebuilds it: the rebuilt copy does not bring its file back ──
        console.log = (...x) => logs.push(x.join(' '));
        const twelve = await addVod(12, { age: '-0 days' });
        copyReads = async (r) => {   // the owner deletes it while ffmpeg writes the copy (the real delete path)
            await storage.deleteVodObjects(await row(12));
            await db.run('DELETE FROM vods WHERE id = ?', [12]);
            return r;
        };
        const gone = await storage.moveToCold(12);
        copyReads = null;
        assert.strictEqual(gone.ok, false, JSON.stringify(gone));
        assert.ok(!fs.existsSync(twelve.file), 'the deleted recording\'s file is not recreated by the rebuild');
        assert.ok(!fs.existsSync(twelve.file + '.layout.mp4'), 'nor its copy left beside it');
        assert.ok(!bucket.has(twelve.key), 'nothing uploaded');
        console.log = said; console.log('✅ a recording deleted during its rebuild stays deleted');
    } catch (e) {
        console.log = said; console.warn = warned; console.error = erred;
        console.error(e);
        process.exitCode = 1;
    } finally {
        console.log = said; console.warn = warned; console.error = erred;
        s3.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        setTimeout(() => process.exit(process.exitCode || 0), 50).unref();
    }
})();
