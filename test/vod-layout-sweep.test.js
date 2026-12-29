'use strict';
// The health job's layout sweep (2026-11-20; vod/mp4-layout.js): a finished MP4 left fragmented plays from a URL only
// after the browser walked the whole file (openvibe.video waited 40 s on a 370 MB recording). Checked here, on real
// MP4s ffmpeg makes (skipped without ffmpeg, like the other ffmpeg tests):
//   - layoutOf reads the first box headers from a file or over https (ranges): fragmented vs faststart; not an MP4;
//   - a fragmented local recording is remuxed into a faststart one that replaces it only after it checks out (the
//     moov first, no moof, its length); a remote one is brought here first (moveToHot); a faststart one is only marked;
//   - a remux that does not check out leaves the recording exactly as it was;
//   - a pass remuxes at most one recording.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');

const have = (bin) => { try { execFileSync(bin, [bin === 'openssl' ? 'version' : '-version'], { stdio: 'ignore' }); return true; } catch { return false; } };
if (!have('ffmpeg') || !have('ffprobe') || !have('openssl')) { console.log('vod layout sweep: skipped (needs ffmpeg, ffprobe and openssl)'); process.exit(0); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-layout-'));
const make = (name, flags) => {
    const out = path.join(dir, name);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=64x48:rate=10', '-f', 'lavfi', '-i', 'sine=duration=6',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-c:a', 'aac', '-shortest', '-movflags', flags, out]);
    return out;
};
const FRAG = make('frag.mp4', '+frag_keyframe+empty_moov+default_base_moof');
const FAST = make('fast.mp4', '+faststart');

// Stand-ins: the database, the objects view and the storage tier.
const stub = (rel, exports) => {
    const file = require.resolve(path.join(__dirname, '..', rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const runs = [];
let rows = [];
let fresh = null;
let dailyRefused = false;
const byId = {};          // rows db.get answers by id (the publish step re-reads its row)
stub('server/db/database', {
    run: async (sql, params) => { runs.push([sql.replace(/\s+/g, ' ').trim(), params]); return { changes: 1 }; },
    get: async (sql, params) => {
        if (/media_b2_read_refusals/.test(sql)) return dailyRefused ? { day: params[0] } : null;
        if (/media_b2_read_days/.test(sql)) return { bytes: 0 };
        return (params && byId[params[0]]) || fresh;
    },
    all: async () => rows,
    // As in database.js: a write and its object projection in one transaction (objects/model, stood in for below).
    // The publish step sets the recording's audio-only fact aside through it before it replaces the bytes.
    withObject: async (kind, ids, write) => await require('../server/objects/model').withObject(kind, ids, write),
});
stub('server/objects/model', { withObject: async (kind, id, fn) => await fn() });
const storageCalls = [];
let presigned = null;
let hotFile = null;
let hotNoRoom = false;
let b2on = false;          // B2 configured (the publish step)
let r2on = false;          // R2 configured (11-20: the copy that serves an 'r2' recording)
const uploads = [];        // [provider, key] of every upload
const heads = {};         // B2 object key -> { size }
const urls = {};          // B2 object key -> a presigned URL
stub('server/vod/vod-storage', {
    getSettings: () => ({ b2DailyReadCapGb: 200, b2BackgroundShare: 0.4 }),
    settingSource: () => 'default',
    providerConfigured: (p) => (p === 'b2' && b2on) || (p === 'r2' && r2on),
    keyForVod: (v) => `vods/${v.id}.mp4`,
    headObject: async (p, key) => heads[`${p}:${key}`] || heads[key] || null,   // 'r2:key' for one provider's copy
    copyBetweenProviders: async (from, to, key) => { storageCalls.push(['copy', from, to, key]); return { size: 1 }; },
    moveToCold: async (id) => { storageCalls.push(['moveToCold', id]); return { ok: true }; },
    uploadFile: async (p, key, file, type) => { storageCalls.push(['uploadFile', key, type]); uploads.push([p, key]); return { size: 1 }; },
    localPathForVod: (v) => v.local || null,
    presignGet: async (provider, key) => (key && (urls[`${provider}:${key}`] || urls[key])) || presigned,
    moveToHot: async (id, ctx = {}) => { storageCalls.push(['moveToHot', id, ctx.copies]); if (hotNoRoom) return { ok: false, noRoom: true, error: 'no room on this disk' }; if (!hotFile) return { ok: false, error: 'download stalled' }; fresh = { id, local: hotFile }; return { ok: true }; },
});
const layout = require('../server/vod/mp4-layout');
const job = require('../server/vod/health-job');
// The free-disk guard keeps 5 GB or a tenth of the disk free; a test machine's /tmp (a tmpfs on our CI) may have less.
// The sweep reads it at call time, so a room-enough stand-in covers these few-KB files.
require('../server/vod/media-tools').hasRoomFor = async () => true;
// A remux that loses a stream's end: its copy is measured short (a real ffmpeg copy keeps every stream).
const tools = require('../server/vod/media-tools');
const probeReal = tools.probeDuration;
let cutShort = false;
tools.probeDuration = async (src, o) => {
    const r = await probeReal(src, o);
    if (!cutShort || !String(src).endsWith('.layout.mp4')) return r;
    return { ...r, seconds: 2, streams: r.streams.map((st) => ({ ...st, duration: '2.0' })) };
};
const said = console.log; const warned = console.warn;
console.log = () => {}; console.warn = () => {};
const copy = (from, name) => { const to = path.join(dir, name); fs.copyFileSync(from, to); return to; };

/** A one-file https server with Range support (a stand-in for B2/R2's presigned URL). */
function serve(file) {
    const key = path.join(dir, 'k.pem'), crt = path.join(dir, 'c.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, (req, res) => {
        const size = fs.statSync(file).size;
        const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
        if (!m) { res.writeHead(200, { 'content-length': size }); return fs.createReadStream(file).pipe(res); }
        const start = Number(m[1]), end = Math.min(Number(m[2]), size - 1);
        if (start >= size) { res.writeHead(416); return res.end(); }
        res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
        fs.createReadStream(file, { start, end }).pipe(res);
    });
    return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

(async () => {
    try {
        // The layouts, from a file.
        const frag = await layout.layoutOf({ filePath: FRAG });
        assert.deepStrictEqual([frag.ok, frag.fragmented, frag.kinds.slice(0, 3)], [true, true, ['ftyp', 'moov', 'moof']]);
        const fast = await layout.layoutOf({ filePath: FAST });
        assert.deepStrictEqual([fast.ok, fast.fragmented, fast.moovFirst], [true, false, true]);
        const text = path.join(dir, 'not.mp4'); fs.writeFileSync(text, '\x1aE\xdf\xa3 not an mp4 at all, a WebM header');
        assert.deepStrictEqual([(await layout.layoutOf({ filePath: text })).ok, (await layout.layoutOf({ filePath: text })).error], [false, 'not an MP4']);

        // Over https with ranges (a presigned URL).
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        const server = await serve(FRAG);
        const url = `https://127.0.0.1:${server.address().port}/v/1`;
        const remote = await layout.layoutOf({ url });
        assert.deepStrictEqual([remote.ok, remote.fragmented], [true, true], JSON.stringify(remote));

        // A fragmented local recording: remuxed, checked, in place; the row records its size and the check.
        const local = copy(FRAG, 'local.mp4');
        let out = await job._checkLayout({ id: 11, local, file_path: local, duration_seconds: 6 });
        assert.strictEqual(out.status, 'remuxed');
        const after = await layout.layoutOf({ filePath: local });
        assert.deepStrictEqual([after.fragmented, after.moovFirst], [false, true]);
        assert.ok(!fs.existsSync(local + '.layout.mp4'), 'no copy left beside it');
        assert.ok(runs.some(([sql, p]) => /SET file_size = \?, layout_checked_at = \?/.test(sql) && p[0] === fs.statSync(local).size && p[2] === 11));

        // A faststart one is only marked.
        runs.length = 0;
        const okFile = copy(FAST, 'ok.mp4');
        out = await job._checkLayout({ id: 12, local: okFile, file_path: okFile, duration_seconds: 6 });
        assert.strictEqual(out.status, 'ok');
        assert.ok(runs.length === 1 && /SET layout_checked_at = \?/.test(runs[0][0]));

        // A remote fragmented one: read through its presigned URL, brought here, remuxed.
        presigned = url; hotFile = copy(FRAG, 'hot.mp4');
        out = await job._checkLayout({ id: 13, storage_provider: 'b2', storage_key: 'vods/13.mp4', duration_seconds: 6 });
        assert.strictEqual(out.status, 'remuxed');
        assert.deepStrictEqual(storageCalls, [['moveToHot', 13, 1]]);
        assert.strictEqual((await layout.layoutOf({ filePath: hotFile })).fragmented, false);

        // A real refusal pauses only a remote read. Even a row that still says B2 can have its bytes on disk.
        dailyRefused = true;
        const paid = require('../server/placement/b2-reads');
        const remoteOnly = await job._checkLayout({ id: 130, storage_provider: 'b2', storage_key: 'vods/130.mp4', duration_seconds: 6 });
        assert.strictEqual(remoteOnly.status, 'deferred');
        const retained = copy(FRAG, 'retained.mp4');
        byId[131] = { id: 131, local: retained, file_path: retained };
        const localAfterRefusal = await job._checkLayout({ ...byId[131], storage_provider: 'b2', storage_key: 'vods/131.mp4', duration_seconds: 6 });
        assert.strictEqual(localAfterRefusal.status, 'remuxed', 'a retained local file needs no B2 read');
        assert.strictEqual((await layout.layoutOf({ filePath: retained })).fragmented, false);
        dailyRefused = false;
        paid._reset();


        // A remux that does not check out (its copy measures 2 s, the file 6 s): the recording stays exactly as it was.
        const keep = copy(FRAG, 'keep.mp4');
        const before = fs.readFileSync(keep);
        cutShort = true;
        out = await job._checkLayout({ id: 14, local: keep, file_path: keep, duration_seconds: 6 });
        cutShort = false;
        assert.strictEqual(out.status, 'remux_failed');
        assert.ok(before.equals(fs.readFileSync(keep)), 'the original bytes are untouched');
        assert.ok(!fs.existsSync(keep + '.layout.mp4'));

        // A pass: the faststart ones are marked, and only one recording is remuxed.
        const a = copy(FAST, 'a.mp4'), b = copy(FRAG, 'b.mp4'), c = copy(FRAG, 'c.mp4');
        rows = [{ id: 23, local: a, file_path: a, duration_seconds: 6 }, { id: 22, local: b, file_path: b, duration_seconds: 6 }, { id: 21, local: c, file_path: c, duration_seconds: 6 }];
        const pass = await job._layoutSweep();
        assert.deepStrictEqual(pass.map((x) => x.status), ['ok', 'remuxed'], JSON.stringify(pass));
        assert.strictEqual((await layout.layoutOf({ filePath: c })).fragmented, true, 'the next pass takes the next one');

        // 2026-12-23: too little room is found out before anything is downloaded, asked again later rather than every pass,
        // and a recording brought here for a remux that fails goes back out.
        storageCalls.length = 0;
        const hot = hotFile;
        hotFile = null; hotNoRoom = true;
        const cloud = (id) => ({ id, storage_provider: 'b2', storage_key: `vods/${id}.mp4`, duration_seconds: 6 });
        rows = [cloud(29), cloud(28)];
        assert.deepStrictEqual((await job._layoutSweep()).map((x) => x.status), ['no_room', 'no_room']);
        assert.deepStrictEqual(storageCalls, [['moveToHot', 29, 1], ['moveToHot', 28, 1]], 'asked for its own bytes and the copy beside it');
        storageCalls.length = 0;
        assert.deepStrictEqual(await job._layoutSweep(), [], 'neither is asked again by the next pass');
        const later = Date.now; Date.now = () => later() + 61 * 60000;
        try { assert.strictEqual((await job._layoutSweep()).length, 2, 'an hour later they are'); } finally { Date.now = later; }
        hotNoRoom = false; storageCalls.length = 0;
        hotFile = copy(FRAG, 'back.mp4');
        cutShort = true;
        out = await job._checkLayout(cloud(27));
        cutShort = false;
        assert.deepStrictEqual([out.status, storageCalls], ['remux_failed', [['moveToHot', 27, 1], ['moveToCold', 27]]], 'put back where it was');
        storageCalls.length = 0; hotFile = hot;

        // Publishing (11-20): a repaired file replaces a stale B2 copy, or viewers keep getting the fragmented one from the
        // edge. A recording brought here goes back out (moveToCold); one that was here only has its B2 copy replaced, as
        // video/mp4; with no B2 copy the local file is the copy.
        b2on = true;
        storageCalls.length = 0;
        hotFile = copy(FRAG, 'hot2.mp4');
        fresh = { id: 31, local: hotFile };
        byId[31] = fresh;
        heads['vods/31.mp4'] = { size: fs.statSync(FRAG).size };
        runs.length = 0;
        out = await job._checkLayout({ id: 31, storage_provider: 'b2', storage_key: 'vods/31.mp4', duration_seconds: 6 });
        assert.deepStrictEqual([out.status, out.published], ['remuxed', 'published']);
        // The video bytes replace the old ones only after the audio-only fact was set aside and the replacement marked;
        // the mark is cleared after them.
        const marks = runs.map(([sql]) => sql).filter((sql) => /bytes_replacing_since/.test(sql));
        assert.deepStrictEqual(marks, ['UPDATE vods SET audio_only = FALSE, bytes_replacing_since = ? WHERE id = ?',
            'UPDATE vods SET bytes_replacing_since = NULL WHERE id = ? AND bytes_replacing_since IS NOT NULL'], JSON.stringify(runs));
        assert.deepStrictEqual(storageCalls, [['moveToHot', 31, 1], ['moveToCold', 31]], 'brought here, repaired, put back');
        storageCalls.length = 0;
        const here = copy(FRAG, 'here.mp4');
        byId[32] = { id: 32, local: here };
        heads['vods/32.mp4'] = { size: 123 };
        out = await job._checkLayout({ id: 32, local: here, file_path: here, duration_seconds: 6 });
        assert.deepStrictEqual(storageCalls, [['uploadFile', 'vods/32.mp4', 'video/mp4']], 'a local recording: only its B2 copy replaced');
        const alone = copy(FRAG, 'alone.mp4');
        byId[33] = { id: 33, local: alone };
        out = await job._checkLayout({ id: 33, local: alone, file_path: alone, duration_seconds: 6 });
        assert.strictEqual(out.published, 'local', 'no B2 copy: the local file is the copy');

        // Repaired before the publish step: a checked local row whose B2 copy is still fragmented is put back (one a
        // pass, before any new check); one whose B2 copy is fine is left and not asked again.
        storageCalls.length = 0;
        const fixed = copy(FAST, 'fixed.mp4'), fine = copy(FAST, 'fine.mp4');
        const fastServer = await serve(FAST);
        urls['vods/41.mp4'] = `https://127.0.0.1:${server.address().port}/v/41`;            // serves FRAG
        urls['vods/42.mp4'] = `https://127.0.0.1:${fastServer.address().port}/v/42`;        // serves FAST
        heads['vods/41.mp4'] = { size: fs.statSync(FRAG).size };
        heads['vods/42.mp4'] = { size: fs.statSync(FAST).size + 1 };
        byId[41] = { id: 41, local: fixed };
        byId[42] = { id: 42, local: fine };
        rows = [{ id: 42, local: fine, storage_provider: 'local', layout_checked_at: 'x' }, { id: 41, local: fixed, storage_provider: 'local', layout_checked_at: 'x' }];
        const again = await job._layoutSweep();
        assert.deepStrictEqual(again.map((x) => [x.id, x.status, x.published]), [[41, 'republished', 'published']], JSON.stringify(again));
        assert.deepStrictEqual(storageCalls, [['moveToCold', 41]]);
        storageCalls.length = 0;
        assert.strictEqual(await job._republishPass(), null, 'each asked once a process');
        assert.deepStrictEqual(storageCalls, []);
        fastServer.close();

        // 11-20, VOD 6554: a recording served from R2 kept its fragmented R2 copy (only B2 was put back). The pass
        // reads the R2 copy of an 'r2' recording and puts the repaired file back there; a new repair writes R2 too.
        r2on = true; uploads.length = 0; storageCalls.length = 0;
        const r2fixed = copy(FAST, 'r2fixed.mp4');
        urls['r2/vods/51.mp4'] = `https://127.0.0.1:${server.address().port}/v/51`;   // serves FRAG
        heads['r2/vods/51.mp4'] = { size: fs.statSync(FRAG).size };
        byId[51] = { id: 51, local: r2fixed, storage_provider: 'r2', storage_key: 'r2/vods/51.mp4' };
        rows = [{ id: 51, local: r2fixed, storage_provider: 'r2', storage_key: 'r2/vods/51.mp4', layout_checked_at: 'x' }];
        const r2pass = await job._republishPass();
        assert.deepStrictEqual([r2pass.id, r2pass.status, r2pass.published], [51, 'republished', 'published'], JSON.stringify(r2pass));
        assert.deepStrictEqual(uploads, [['r2', 'r2/vods/51.mp4']], 'the R2 copy that serves it is put back');
        uploads.length = 0;
        const r2frag = copy(FRAG, 'r2frag.mp4');
        heads['r2/vods/52.mp4'] = { size: 123 };
        byId[52] = { id: 52, local: r2frag, storage_provider: 'r2', storage_key: 'r2/vods/52.mp4' };
        out = await job._checkLayout({ id: 52, local: r2frag, file_path: r2frag, storage_provider: 'r2', storage_key: 'r2/vods/52.mp4', duration_seconds: 6 });
        assert.deepStrictEqual([out.status, out.published], ['remuxed', 'published']);
        assert.deepStrictEqual(uploads, [['r2', 'r2/vods/52.mp4']], 'a new repair of an R2 recording writes R2');

        // 11-20, VOD 6554 again: repaired, then moved to R2 by the tiering (no local file), its fragmented original
        // still on B2, the copy the edge shields and players get. R2's repaired copy is copied over B2's; nothing is
        // copied when R2's is fragmented too (62) or the two sizes are far apart (63, not the same recording).
        b2on = true; storageCalls.length = 0; uploads.length = 0;
        const fastAgain = await serve(FAST);
        const fragAt = `https://127.0.0.1:${server.address().port}/v/frag`, fastAt = `https://127.0.0.1:${fastAgain.address().port}/v/fast`;
        for (const [id, r2Size, r2Url] of [[61, 1004, fastAt], [62, 1004, fragAt], [63, 600, fastAt]]) {
            heads[`r2:vods/${id}.mp4`] = { size: r2Size };
            heads[`b2:vods/${id}.mp4`] = { size: 1000 };
            urls[`r2:vods/${id}.mp4`] = r2Url;
            urls[`b2:vods/${id}.mp4`] = fragAt;
        }
        rows = [63, 62, 61].map((id) => ({ id, storage_provider: 'r2', storage_key: `vods/${id}.mp4`, layout_checked_at: 'x' }));
        const fromR2 = await job._republishPass();
        assert.deepStrictEqual([fromR2.id, fromR2.status, fromR2.published], [61, 'republished', 'published'], JSON.stringify(fromR2));
        assert.deepStrictEqual(storageCalls, [['copy', 'r2', 'b2', 'vods/61.mp4']], 'R2\'s repaired copy over B2\'s, nothing else');
        assert.deepStrictEqual(uploads, [], 'no local file is uploaded');
        storageCalls.length = 0;
        assert.strictEqual(await job._republishPass(), null, 'each asked once a process');
        assert.deepStrictEqual(storageCalls, []);
        fastAgain.close();

        server.close();
        console.log = said;
        console.log('vod layout sweep: fragmented recordings are remuxed to faststart, checked before they replace anything; one a pass');
    } catch (e) { console.log = said; console.warn = warned; console.error(e); process.exit(1); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();
