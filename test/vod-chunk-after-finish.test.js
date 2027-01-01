'use strict';
// POST /vods/:id/chunks on a VOD that is no longer being written (server/vod/routes.js). A browser retries a chunk whose
// answer it lost; when it lands after Stop, the recording may be finished and published already. Without a guard the
// retry took the "server restarted mid-upload" path, appended its bytes to the published file and overwrote
// duration_seconds with the wall-clock time since the row was made. It is refused now when:
//   1. the VOD is ready (same segment, a new segment, and one whose file is in B2, which made a new file and set
//      is_recording = 1 again);
//   2. a finalize of it is running (a chunk and Stop at once);
//   4. a finalize began while the route read the row, and ended before the read answered: the row it read still said
//      recording, and the chunk was appended to the published file.
// 5. A VOD deleted while the route read it answers 404, as a missing VOD does everywhere else (it was a 409).
// 6. A VOD deleted after the route's own read found it (no session: a resume) answers 404 too, and nothing is written:
//    the read said recording, so the chunk reopened a session, grew the file and updated no row (200 appended). The row
//    is locked through the write now and read again under the lock. The same held read with the row kept still appends.
// 7. same-ms-openers: two first chunks of a new VOD in the same millisecond both open it. They named the same new file;
//    the one that found the other's session deleted "its own" file, which was the other's, and appended its bytes to
//    nothing (20,000 bytes left of 40,000). Each opener has its own file name now and removes only a file it made.
// 8. A file already at the name an opener would take (a recorder of the same VOD in the same millisecond) is neither
//    overwritten by a first chunk nor deleted when the opener's transaction fails.
// 9. resume-rollback-with-waiter: a chunk B that came while a resuming chunk A had shown its session and not yet
//    committed appended to A's session; A's update failed and its undo cut the file back to before A, taking B's bytes
//    too, and B answered 200 with a length the file did not have (41,500 recorded, 40,000 on disk). Chunk writers of
//    a VOD take turns through their commit or undo now: B writes after A, as a resume (A undone) or onto A's
//    committed session.
// 10. stop-during-first-commit: Stop that came while a first chunk had shown its session and not yet committed took
//    that session, and its finalize read the row before the commit (PostgreSQL: another connection sees no file yet).
//    The chunk committed and answered 200; the finalize then deleted the row as empty (409) and left the file behind.
//    Stop takes its turn with the chunk writers now, so it reads the row after the commit: 200, the recording kept. A
//    VOD that never got a chunk is still discarded.
// 11. The same stale read in a finalize that is not Stop (the vod.finalize job, another process's writer): the row is
//    locked and read again before the empty-row delete. One that has a file now is finalized (or, with a session open
//    here, left to it); it is not deleted.
// 12. overlapping-stops: a second Stop while the first one's finalize ran waited for the first's turn (10), ran its own
//    finalize after the busy flag cleared and announced the recording ready twice (200/200; before 10 it was 409).
//    Stop reserves the VOD before it queues its turn now: another Stop until that turn ends is 409, one finalize.
// Still allowed: a resume after a restart (the row is recording), and a late chunk to a recording that waits for its
// finalize retry (test/vod-finalize-merge-keep.test.js, case 3).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-chunk-after-finish-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), THUMBNAILS_PATH: dir('thumbnails'), FILES_PATH: dir('files'),
        PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'), MEDIA_INVARIANT_SCAN_HOURS: '0',
    });

    const db = require('../server/db/database');
    const tools = require('../server/vod/media-tools');
    const decodeCheck = require('../server/vod/decode-check');
    const thumbService = require('../server/thumbnails/thumbnail-service');
    const routes = require('../server/vod/routes');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key-chunk-after-finish' });
    decodeCheck.scan = async () => ({ ok: true });
    thumbService.generateVodThumbnail = async () => null;
    // The measured length. finalize refuses one longer than 1.5 × the wall clock + 30 s once a second has passed
    // (media-tools chooseDuration), so a length over 30 s makes a slow run needs_review.
    const LEN = 20;
    tools.remuxForLiveSeeking = async () => null;
    let probeGate = null;   // a promise the measurement waits for (holds a finalize open)
    let probed = null;      // called when a measurement starts
    tools.remuxForSeekingDetailed = async () => ({ ok: true, seconds: LEN, error: null });
    tools.probeDuration = async () => { if (probed) probed(); if (probeGate) await probeGate; return { ok: true, seconds: LEN, format: {}, streams: [], error: null }; };

    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', routes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body) => {
        const headers = { authorization: 'Bearer live-key-chunk-after-finish' };
        if (body && !(body instanceof FormData)) headers['content-type'] = 'application/json';
        const r = await fetch(api + p, { method, headers, body: body && !(body instanceof FormData) ? JSON.stringify(body) : body });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    const chunk = (segmentId, byte, size = 20000) => {
        const f = new FormData();
        f.append('segmentId', String(segmentId));
        f.append('chunk', new Blob([Buffer.alloc(size, byte)], { type: 'video/webm' }), 'c.webm');
        return f;
    };
    const vod = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
    const record = async (title) => {
        const r = await call('POST', '/api/v1/live/vods', { title, user_id: 5, visibility: 'public' });
        assert.strictEqual(r.status, 201);
        const id = r.body.id;
        assert.strictEqual((await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 1))).body.status, 'created');
        assert.strictEqual((await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 2))).body.status, 'appended');
        return id;
    };
    const realNow = Date.now;
    try {
        // ── 1. A retried chunk after the recording is ready ──
        const id = await record('Ready');
        let r = await call('POST', `/api/v1/live/vods/${id}/complete`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const ready = await vod(id);
        assert.deepStrictEqual([ready.is_recording, ready.health_status, ready.duration_seconds], [0, 'ok', LEN]);
        const bytes = fs.readFileSync(ready.file_path);

        const t0 = realNow();
        Date.now = () => t0 + 2 * 3600 * 1000;   // the retry comes two hours on
        r = await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 9));
        assert.strictEqual(r.status, 409, `a chunk to a ready VOD is refused (${r.status} ${JSON.stringify(r.body)})`);
        r = await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(2, 8));
        assert.strictEqual(r.status, 409, `a new segment to a ready VOD is refused (${r.status} ${JSON.stringify(r.body)})`);
        Date.now = realNow;
        let after = await vod(id);
        assert.ok(fs.readFileSync(ready.file_path).equals(bytes), 'the published file is unchanged');
        assert.deepStrictEqual([after.is_recording, after.duration_seconds, Number(after.file_size), after.file_path],
            [0, LEN, Number(ready.file_size), ready.file_path], 'the row is unchanged');
        assert.strictEqual(tools.getPendingSegmentFiles(ready.file_path).length, 0, 'no segment file was made');
        assert.ok(!routes.activeChunkUploads.has(Number(id)), 'no chunk session was opened');
        assert.ok(!fs.readdirSync(process.env.VOD_PATH).some((f) => f.startsWith('chunk-')), 'the refused chunks were removed');

        // Its file offloaded to B2: the first-chunk path made a new file and marked the row recording again.
        fs.renameSync(ready.file_path, ready.file_path + '.moved');
        await db.run("UPDATE vods SET storage_provider = 'b2', storage_key = 'vods/x.webm' WHERE id = ?", [id]);
        r = await call('POST', `/api/v1/live/vods/${id}/chunks`, chunk(1, 7));
        assert.strictEqual(r.status, 409, `a chunk to a ready VOD in B2 is refused (${r.status} ${JSON.stringify(r.body)})`);
        after = await vod(id);
        assert.deepStrictEqual([after.is_recording, after.file_path, after.duration_seconds], [0, ready.file_path, LEN]);
        assert.ok(!fs.existsSync(ready.file_path), 'no new file was made');
        console.log('✅ a chunk after the recording is ready: refused, the file and its length unchanged');

        // ── 2. A chunk and Stop at once: the chunk that lands while the finalize runs is refused ──
        const id2 = await record('Finalizing');
        const file2 = (await vod(id2)).file_path;
        let release;
        probeGate = new Promise((res) => { release = res; });
        const measuring = new Promise((res) => { probed = res; });
        const completing = call('POST', `/api/v1/live/vods/${id2}/complete`);
        await measuring;
        probed = null;
        assert.ok(require('../server/vod/finalize').isFinalizing(id2), 'the finalize is running');
        const size2 = fs.statSync(file2).size;
        r = await call('POST', `/api/v1/live/vods/${id2}/chunks`, chunk(1, 6));
        assert.strictEqual(r.status, 409, `a chunk during the finalize is refused (${r.status} ${JSON.stringify(r.body)})`);
        assert.strictEqual(fs.statSync(file2).size, size2, 'nothing was added while it was measured');
        release();
        probeGate = null;
        r = await completing;
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([(await vod(id2)).health_status, (await vod(id2)).duration_seconds], ['ok', LEN]);
        console.log('✅ a chunk while the finalize runs: refused, the recording is measured as it was');

        // ── 3. Still allowed: a resume after a restart (no session in this process, the row is recording) ──
        const id3 = await record('Resume');
        routes.activeChunkUploads.delete(Number(id3));
        const size3 = fs.statSync((await vod(id3)).file_path).size;
        r = await call('POST', `/api/v1/live/vods/${id3}/chunks`, chunk(1, 5, 1000));
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.status, 'appended');
        assert.strictEqual(fs.statSync((await vod(id3)).file_path).size, size3 + 1000);
        console.log('✅ a recording resumed after a restart still takes its chunks');

        // The route's own read of the row, held: `hold(n)` stops the n-th db.getVodById from now on after it has read
        // the row, until `go()`. What it read is the row as it was then (a slow database answer).
        const realGet = db.getVodById;
        const hold = (n) => {
            let calls = 0, go, read;
            const gate = new Promise((res) => { go = res; });
            const readDone = new Promise((res) => { read = res; });
            db.getVodById = async (...a) => {
                const row = await realGet.apply(db, a);
                if (++calls === n) { db.getVodById = realGet; read(); await gate; }
                return row;
            };
            return { readDone, go };
        };

        // ── 4. A finalize that starts and ends while the route reads the row: the row it read says recording ──
        const id4 = await record('Finalized while read');
        routes.activeChunkUploads.delete(Number(id4));   // a restart: no session in this process
        const h4 = hold(2);                              // 1: the write check, 2: the route's read after the finalize check
        const late = call('POST', `/api/v1/live/vods/${id4}/chunks`, chunk(1, 4, 1000));
        await h4.readDone;
        r = await call('POST', `/api/v1/live/vods/${id4}/complete`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const done4 = await vod(id4);
        assert.deepStrictEqual([done4.is_recording, done4.health_status, done4.duration_seconds], [0, 'ok', LEN]);
        const bytes4 = fs.readFileSync(done4.file_path);
        h4.go();
        r = await late;
        assert.strictEqual(r.status, 409, `a chunk whose read saw the row before a finalize ended is refused (${r.status} ${JSON.stringify(r.body)})`);
        assert.strictEqual(r.body.code, 'media.vod.not_recording');
        after = await vod(id4);
        assert.ok(fs.readFileSync(done4.file_path).equals(bytes4), 'the published file is unchanged');
        assert.deepStrictEqual([after.is_recording, after.duration_seconds], [0, LEN], 'the length is unchanged');
        assert.ok(!routes.activeChunkUploads.has(Number(id4)), 'no chunk session was opened on the finished recording');
        assert.ok(!fs.readdirSync(process.env.VOD_PATH).some((f) => f.startsWith('chunk-')), 'the refused chunk was removed');
        console.log('✅ a finalize that ran while the chunk was checked: refused, the file and its length unchanged');

        // ── 5. The VOD deleted while the route reads it: answered as a missing VOD (404), as every other route does ──
        const id5 = await record('Deleted while read');
        routes.activeChunkUploads.delete(Number(id5));
        const h5 = hold(1);                              // after the write check found it, before the route's read
        const gone = call('POST', `/api/v1/live/vods/${id5}/chunks`, chunk(1, 3, 1000));
        await h5.readDone;
        await db.run('DELETE FROM vods WHERE id = ?', [id5]);
        h5.go();
        r = await gone;
        assert.strictEqual(r.status, 404, `a chunk to a VOD deleted meanwhile is 404 (${r.status} ${JSON.stringify(r.body)})`);
        assert.deepStrictEqual(r.body, { error: 'VOD not found' });
        assert.ok(!routes.activeChunkUploads.has(Number(id5)));
        assert.ok(!fs.readdirSync(process.env.VOD_PATH).some((f) => f.startsWith('chunk-')), 'the chunk was removed');
        console.log('✅ a VOD deleted while the chunk was checked: 404, nothing written');

        // ── 6. The VOD deleted after the route's own read found it (delete-during-resume-read) ──
        const id6 = await record('Deleted after the read');
        routes.activeChunkUploads.delete(Number(id6));   // a restart: no session in this process
        const file6 = (await vod(id6)).file_path;
        const bytes6 = fs.readFileSync(file6);
        const h6 = hold(2);                              // 1: the write check, 2: the route's read (it finds the row)
        const stale = call('POST', `/api/v1/live/vods/${id6}/chunks`, chunk(1, 2, 1000));
        await h6.readDone;
        await db.run('DELETE FROM vods WHERE id = ?', [id6]);
        h6.go();
        r = await stale;
        assert.strictEqual(r.status, 404, `a chunk whose read found the row before it was deleted is 404 (${r.status} ${JSON.stringify(r.body)})`);
        assert.deepStrictEqual(r.body, { error: 'VOD not found' });
        assert.ok(fs.readFileSync(file6).equals(bytes6), 'the file did not grow');
        assert.ok(!routes.activeChunkUploads.has(Number(id6)), 'no chunk session was opened');
        assert.ok(!fs.readdirSync(process.env.VOD_PATH).some((f) => f.startsWith('chunk-')), 'the chunk was removed');
        assert.strictEqual(fs.readdirSync(process.env.VOD_PATH).filter((f) => f.startsWith(`vod-live-${id6}-`)).length, 1, 'no new file was made');

        // The same held read with the row kept: the resume appends (200, +1000 bytes).
        const id7 = await record('Kept after the read');
        routes.activeChunkUploads.delete(Number(id7));
        const file7 = (await vod(id7)).file_path;
        const size7 = fs.statSync(file7).size;
        const h7 = hold(2);
        const kept = call('POST', `/api/v1/live/vods/${id7}/chunks`, chunk(1, 1, 1000));
        await h7.readDone;
        h7.go();
        r = await kept;
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.status, r.body.chunkIndex], ['appended', 1]);
        assert.strictEqual(fs.statSync(file7).size, size7 + 1000);
        assert.strictEqual(Number((await vod(id7)).file_size), size7 + 1000, 'the row has the new length');
        assert.ok(routes.activeChunkUploads.has(Number(id7)), 'the session is open again');
        r = await call('POST', `/api/v1/live/vods/${id7}/chunks`, chunk(1, 1, 500));
        assert.deepStrictEqual([r.status, r.body.status, r.body.chunkIndex], [200, 'appended', 2]);
        assert.strictEqual(fs.statSync(file7).size, size7 + 1500);
        console.log('✅ a VOD deleted after the chunk read it: 404, nothing written; kept, the resume appends');

        // ── 7. same-ms-openers: two first chunks of a new VOD, both past the read before either locks the row ──
        const made8 = await call('POST', '/api/v1/live/vods', { title: 'Same ms', user_id: 5, visibility: 'public' });
        const id8 = made8.body.id;
        const T8 = realNow() + 5 * 3600 * 1000;
        Date.now = () => T8;                             // both open in the same millisecond
        const hA = hold(2);                              // A: the write check, then the route's read (held)
        const a = call('POST', `/api/v1/live/vods/${id8}/chunks`, chunk(1, 0x0a));
        await hA.readDone;
        const hB = hold(2);                              // B: the same, while A waits
        const b = call('POST', `/api/v1/live/vods/${id8}/chunks`, chunk(1, 0x0b));
        await hB.readDone;
        hA.go(); hB.go();                                // neither has a session yet; A takes the row first
        const [ra, rb] = [await a, await b];
        Date.now = realNow;
        assert.deepStrictEqual([ra.status, rb.status], [200, 200], `${JSON.stringify(ra.body)} ${JSON.stringify(rb.body)}`);
        const first8 = ra.body.status === 'created' ? 0x0a : 0x0b;
        assert.deepStrictEqual([ra.body.status, rb.body.status].sort(), ['appended', 'created']);
        const row8 = await vod(id8);
        const bytes8 = fs.readFileSync(row8.file_path);
        assert.strictEqual(bytes8.length, 40000, `both chunks are in the file (${bytes8.length} bytes)`);
        assert.ok(bytes8.equals(Buffer.concat([Buffer.alloc(20000, first8), Buffer.alloc(20000, first8 === 0x0a ? 0x0b : 0x0a)])), 'the opener first, then the other');
        assert.strictEqual(Number(row8.file_size), 40000, 'the row has both');
        assert.strictEqual(routes.activeChunkUploads.get(Number(id8)).filePath, row8.file_path, 'one session, on the row\'s file');
        assert.strictEqual(fs.readdirSync(process.env.VOD_PATH).filter((f) => f.startsWith(`vod-live-${id8}-`)).length, 1, 'one file, no leftover');
        assert.ok(!fs.readdirSync(process.env.VOD_PATH).some((f) => f.startsWith('chunk-')), 'the uploads were removed');
        console.log('✅ two first chunks in the same millisecond: both kept, in order, one file');

        // ── 8. A file already at the opener's name: a failed opener leaves it, a first chunk does not overwrite it ──
        const made9 = await call('POST', '/api/v1/live/vods', { title: 'Name taken', user_id: 5, visibility: 'public' });
        const id9 = made9.body.id;
        const T9 = realNow() + 6 * 3600 * 1000;
        const taken = path.resolve(process.env.VOD_PATH, `vod-live-${id9}-${T9}.webm`);
        const other = Buffer.alloc(3000, 0x33);
        fs.writeFileSync(taken, other);
        Date.now = () => T9;
        const realDbGet = db.get;
        db.get = async (sql, ...rest) => {
            if (/FOR UPDATE/.test(sql)) throw new Error('database gone');
            return await realDbGet.call(db, sql, ...rest);
        };
        try { r = await call('POST', `/api/v1/live/vods/${id9}/chunks`, chunk(1, 0x44)); } finally { db.get = realDbGet; }
        assert.strictEqual(r.status, 500, JSON.stringify(r.body));
        assert.ok(fs.existsSync(taken) && fs.readFileSync(taken).equals(other), 'a failed opener did not delete a file it did not make');
        assert.ok(!routes.activeChunkUploads.has(Number(id9)), 'no session is left');
        r = await call('POST', `/api/v1/live/vods/${id9}/chunks`, chunk(1, 0x44));
        Date.now = realNow;
        assert.deepStrictEqual([r.status, r.body.status], [200, 'created'], JSON.stringify(r.body));
        const row9 = await vod(id9);
        assert.ok(fs.readFileSync(taken).equals(other), 'the first chunk did not overwrite a file it did not make');
        assert.notStrictEqual(row9.file_path, taken);
        assert.ok(/^vod-live-\d+-\d{13}\.webm$/.test(path.basename(row9.file_path)), `the name keeps its shape (${path.basename(row9.file_path)})`);
        assert.ok(fs.readFileSync(row9.file_path).equals(Buffer.alloc(20000, 0x44)));
        console.log('✅ a name already taken: kept on a failed opener, not overwritten by a first chunk');

        // ── 9. resume-rollback-with-waiter: B's chunk comes while A's resume is open and not committed ──
        const objects = require('../server/objects/model');
        const realRun = db.run, realWithObject = objects.withObject, realAppend = fs.appendFileSync;
        const waiter = async (fail) => {
            const vid = await record(fail ? 'Resume undone, one waiting' : 'Resume committed, one waiting');
            routes.activeChunkUploads.delete(Number(vid));   // a restart: no session in this process
            const file = (await vod(vid)).file_path;
            const base = fs.readFileSync(file);
            assert.strictEqual(base.length, 40000);
            const hB = hold(2);                              // B: the write check, then the route's read (held)
            const b = call('POST', `/api/v1/live/vods/${vid}/chunks`, chunk(1, 0x0b, 500));
            await hB.readDone;
            // A's resume: held in its row update, after it appended and showed its session; failed once when `fail`.
            let aHeld, aGo, aUpdates = 0;
            const aAtUpdate = new Promise((r) => { aHeld = r; });
            const aGate = new Promise((r) => { aGo = r; });
            db.run = async function (sql, ...rest) {
                if (/^UPDATE vods SET file_size = \?, duration_seconds = \? WHERE id = \?$/.test(sql) && ++aUpdates === 1) {
                    aHeld(); await aGate;
                    if (fail) throw new Error('database gone');
                }
                return await realRun.call(this, sql, ...rest);
            };
            // B's own row update (the append path), held until A has answered.
            let bGo, bAppended = 0;
            const bGate = new Promise((r) => { bGo = r; });
            objects.withObject = async function (kind, ids, ...rest) {
                if (kind === 'vod' && typeof ids !== 'function' && Number(ids) === Number(vid)) await bGate;
                return await realWithObject.call(this, kind, ids, ...rest);
            };
            fs.appendFileSync = function (target, data, ...rest) {
                if (target === file && data.length === 500 && aUpdates === 1) bAppended++;
                return realAppend.call(this, target, data, ...rest);
            };
            try {
                const a = call('POST', `/api/v1/live/vods/${vid}/chunks`, chunk(1, 0x0a, 1000));
                await aAtUpdate;
                assert.ok(routes.activeChunkUploads.has(Number(vid)), 'A shows its session before it commits');
                hB.go();
                await new Promise((r) => setImmediate(r));   // B runs to its next wait (no timer)
                assert.strictEqual(bAppended, 0, 'B did not write while A could still be undone');
                aGo();
                const ra = await a;
                assert.strictEqual(ra.status, fail ? 500 : 200, JSON.stringify(ra.body));
                bGo();
                const rb = await b;
                assert.deepStrictEqual([rb.status, rb.body && rb.body.status], [200, 'appended'], JSON.stringify(rb.body));
            } finally {
                db.run = realRun; objects.withObject = realWithObject; fs.appendFileSync = realAppend;
                aGo(); bGo();
            }
            const want = fail ? Buffer.concat([base, Buffer.alloc(500, 0x0b)])
                : Buffer.concat([base, Buffer.alloc(1000, 0x0a), Buffer.alloc(500, 0x0b)]);
            const got = fs.readFileSync(file);
            assert.strictEqual(got.length, want.length, `the file has ${got.length} bytes`);
            assert.ok(got.equals(want), fail ? 'B\'s chunk is kept after A\'s undo' : 'A\'s chunk, then B\'s');
            assert.strictEqual(Number((await vod(vid)).file_size), want.length, 'the row has the file\'s length');
            assert.strictEqual(routes.activeChunkUploads.get(Number(vid)).filePath, file, 'one session, on the row\'s file');
            assert.ok(!fs.readdirSync(process.env.VOD_PATH).some((f) => f.startsWith('chunk-')), 'the uploads were removed');
        };
        await waiter(true);
        await waiter(false);
        console.log('✅ a chunk while a resume is open: kept through the resume\'s undo (40,500) and after its commit (41,500)');

        // ── 10. stop-during-first-commit: Stop while a first chunk has shown its session and not yet committed ──
        // PGlite runs one transaction at a time, so a read during the chunk's transaction would wait for its commit.
        // PostgreSQL does not wait: another connection reads the row as it was before the chunk. Stop's reads while the
        // chunk is uncommitted are answered with that row here (and the legacy-protection read with nothing).
        {
            const made10 = await call('POST', '/api/v1/live/vods', { title: 'Stop during the first commit', user_id: 5, visibility: 'public' });
            const vid = made10.body.id;
            const before = await vod(vid);
            assert.strictEqual(before.file_path, null);
            const realDbGet = db.get;
            let stale = false, gets = 0, stopAt1, stopGo1, stopGo2, aHeld, aGo;
            const stopCall1 = new Promise((r) => { stopAt1 = r; });
            const stopGate1 = new Promise((r) => { stopGo1 = r; });
            const stopGate2 = new Promise((r) => { stopGo2 = r; });
            const aAtUpdate = new Promise((r) => { aHeld = r; });
            const aGate = new Promise((r) => { aGo = r; });
            let staleReads = 0;
            db.getVodById = async (...a) => {
                if (Number(a[0]) !== Number(vid)) return await realGet.apply(db, a);
                if (++gets === 1) { stopAt1(); await stopGate1; return { ...before }; }   // Stop's own read, held
                if (!stale) return await realGet.apply(db, a);
                if (++staleReads === 1) await stopGate2;                              // a finalize read of the old row
                return { ...before };
            };
            db.get = async (sql, ...rest) => {
                if (stale && /media_broadcast_parts/.test(sql)) return undefined;
                return await realDbGet.call(db, sql, ...rest);
            };
            db.run = async function (sql, ...rest) {
                if (/^UPDATE vods SET file_path = \?, file_size = \?, is_recording = 1 WHERE id = \?$/.test(sql) && Number(rest[0][2]) === Number(vid)) {
                    aHeld(); await aGate;
                }
                return await realRun.call(this, sql, ...rest);
            };
            objects.withObject = async function (kind, ids, ...rest) {
                try { return await realWithObject.call(this, kind, ids, ...rest); } finally {
                    if (kind === 'vod' && typeof ids === 'function') stale = false;       // the chunk's transaction ended
                }
            };
            let ra, rs;
            try {
                const stop = call('POST', `/api/v1/live/vods/${vid}/complete`);
                await stopCall1;                                                      // Stop is past its auth
                const a = call('POST', `/api/v1/live/vods/${vid}/chunks`, chunk(1, 0x0c));
                await aAtUpdate;                                                      // the session is shown, not committed
                assert.ok(routes.activeChunkUploads.has(Number(vid)), 'the first chunk shows its session before it commits');
                stale = true;
                stopGo1();
                await new Promise((r) => setImmediate(r));                            // Stop runs to its next wait (no timer)
                aGo();
                ra = await a;
                stopGo2();
                rs = await stop;
            } finally {
                db.getVodById = realGet; db.get = realDbGet; db.run = realRun; objects.withObject = realWithObject;
                stopGo1(); stopGo2(); aGo();
            }
            assert.deepStrictEqual([ra.status, ra.body && ra.body.status], [200, 'created'], JSON.stringify(ra.body));
            assert.strictEqual(rs.status, 200, `Stop just after the first commit finalizes the recording (${rs.status} ${JSON.stringify(rs.body)})`);
            const row = await vod(vid);
            assert.ok(row, 'the acknowledged recording is kept');
            assert.ok(row.file_path && fs.existsSync(row.file_path), 'its file is the row\'s');
            assert.ok(fs.readFileSync(row.file_path).equals(Buffer.alloc(20000, 0x0c)), 'the chunk is in it');
            assert.deepStrictEqual([row.is_recording, row.health_status], [0, 'ok']);
            assert.ok(!routes.activeChunkUploads.has(Number(vid)), 'the session was closed by Stop');

            // Genuinely empty: no chunk ever came. Stop discards it, as before.
            const empty = await call('POST', '/api/v1/live/vods', { title: 'Never a chunk', user_id: 5, visibility: 'public' });
            r = await call('POST', `/api/v1/live/vods/${empty.body.id}/complete`);
            assert.strictEqual(r.status, 409, JSON.stringify(r.body));
            assert.ok(!(await vod(empty.body.id)), 'the empty row is deleted');
        }
        console.log('✅ Stop during a first chunk\'s commit: the recording is kept and finalized; an empty VOD is discarded');

        // ── 11. A finalize's read older than a first chunk committed elsewhere: rechecked under the row lock ──
        {
            const finalize = require('../server/vod/finalize');
            const lateWriter = async (withSession) => {
                const made = await call('POST', '/api/v1/live/vods', { title: 'Written after the read', user_id: 5, visibility: 'public' });
                const vid = made.body.id;
                const before = await vod(vid);
                const file = path.resolve(process.env.VOD_PATH, `vod-live-${vid}-${realNow()}.webm`);
                let first = true;
                db.getVodById = async (...a) => {
                    if (Number(a[0]) !== Number(vid) || !first) return await realGet.apply(db, a);
                    first = false;
                    // The finalize read the row; then another writer committed the first chunk (no session here).
                    fs.writeFileSync(file, Buffer.alloc(20000, 0x0d));
                    await realRun.call(db, 'UPDATE vods SET file_path = ?, file_size = ?, is_recording = 1 WHERE id = ?', [file, 20000, vid]);
                    if (withSession) routes.activeChunkUploads.set(Number(vid), { filePath: file, startTime: realNow(), chunkCount: 1, currentSegmentId: 1, currentSegmentPath: file });
                    return { ...before };
                };
                let out;
                try { out = await finalize.finalizeVod(vid, { fromJob: true }); } finally { db.getVodById = realGet; }
                const row = await vod(vid);
                assert.ok(row, 'the row with a file is not deleted');
                assert.strictEqual(row.file_path, file);
                assert.ok(fs.existsSync(file), 'its file is kept');
                return { out, row, vid };
            };
            let w = await lateWriter(false);
            assert.ok(w.out, 'the finalize answers the recording');
            assert.deepStrictEqual([w.row.is_recording, w.row.health_status], [0, 'ok'], 'it is finalized from the file now there');
            w = await lateWriter(true);
            assert.strictEqual(w.row.is_recording, 1, 'a session open here is left to write it (its Stop finalizes)');
            routes.activeChunkUploads.delete(Number(w.vid));

            const empty = await call('POST', '/api/v1/live/vods', { title: 'Still empty', user_id: 5, visibility: 'public' });
            assert.strictEqual(await finalize.finalizeVod(empty.body.id, { fromJob: true }), null);
            assert.ok(!(await vod(empty.body.id)), 'an empty row is still deleted');
        }
        console.log('✅ a first chunk committed after a finalize read the row: rechecked under lock, kept');

        // ── 12. overlapping-stops: a second Stop while the first one's finalize runs or waits for its turn ──
        {
            const recorder = require('../server/vod/recorder');
            const indexnow = require('../server/indexnow-notify');
            const realIsRecording = recorder.isRecording, realPing = indexnow.pingWatch;
            let finalized = 0, watchId = null, reached = null;
            // One ready path = one pingWatch('vod') of the VOD (finalize.js, after vod.ready).
            indexnow.pingWatch = async (kind, row) => { if (kind === 'vod' && row && Number(row.id) === Number(watchId)) finalized++; };
            // The Stop handler asks the recorder just before it reserves its turn: a Stop has reached the handler.
            recorder.isRecording = (id) => { if (reached && Number(id) === Number(watchId)) { const r = reached; reached = null; r(); } return realIsRecording.call(recorder, id); };
            const toHandler = async (p) => {
                const at = new Promise((r) => { reached = r; });
                const answer = call('POST', p);
                await at;
                await new Promise((r) => setImmediate(r));   // it runs to its next wait (no timer)
                return { answer };   // not the answer itself: an async function's await would wait for it
            };
            try {
                // While the first Stop's finalize is held at the probe: 0, 1 or 2 more Stops.
                for (const extra of [0, 1, 2]) {
                    const vid = await record(`Stops + ${extra}`);
                    watchId = vid; finalized = 0;
                    let release;
                    probeGate = new Promise((res) => { release = res; });
                    const measuring = new Promise((res) => { probed = res; });
                    const first = call('POST', `/api/v1/live/vods/${vid}/complete`);
                    await measuring;
                    probed = null;
                    const dups = [];
                    try {
                        for (let i = 0; i < extra; i++) dups.push((await toHandler(`/api/v1/live/vods/${vid}/${i % 2 ? 'finalize' : 'complete'}`)).answer);
                    } finally { release(); probeGate = null; }
                    const r1 = await first;
                    assert.strictEqual(r1.status, 200, JSON.stringify(r1.body));
                    for (const d of await Promise.all(dups)) {
                        assert.strictEqual(d.status, 409, `a Stop during another Stop is refused (${d.status} ${JSON.stringify(d.body)})`);
                    }
                    assert.strictEqual(finalized, 1, `${extra} more Stop(s): one finalize, not ${finalized}`);
                    const row = await vod(vid);
                    assert.deepStrictEqual([row.is_recording, row.health_status, row.duration_seconds], [0, 'ok', LEN]);
                }

                // Stop behind a chunk still in its turn: it waits for the chunk and finalizes; a second Stop is refused.
                const vid = await record('Stop behind a chunk');
                watchId = vid; finalized = 0;
                let held, go;
                const atUpdate = new Promise((r) => { held = r; });
                const gate = new Promise((r) => { go = r; });
                // Held before its update's transaction opens (PGlite runs one at a time; Stop's reads must not wait on it).
                let hold = true;
                objects.withObject = async function (kind, ids, ...rest) {
                    if (hold && kind === 'vod' && Number(ids) === Number(vid)) { hold = false; held(); await gate; }
                    return await realWithObject.call(this, kind, ids, ...rest);
                };
                let rc, rs, rd;
                try {
                    const c = call('POST', `/api/v1/live/vods/${vid}/chunks`, chunk(1, 0x0e));
                    await atUpdate;                                                   // the chunk's turn is open
                    const stop = (await toHandler(`/api/v1/live/vods/${vid}/complete`)).answer;
                    const dup = (await toHandler(`/api/v1/live/vods/${vid}/complete`)).answer;
                    go();
                    [rc, rs, rd] = await Promise.all([c, stop, dup]);
                } finally { objects.withObject = realWithObject; go(); }
                assert.deepStrictEqual([rc.status, rc.body && rc.body.status], [200, 'appended'], JSON.stringify(rc.body));
                assert.strictEqual(rs.status, 200, `Stop behind a chunk finalizes (${rs.status} ${JSON.stringify(rs.body)})`);
                assert.strictEqual(rd.status, 409, `the second Stop is refused (${rd.status} ${JSON.stringify(rd.body)})`);
                assert.strictEqual(finalized, 1, `one finalize, not ${finalized}`);
                const row = await vod(vid);
                assert.strictEqual(fs.statSync(row.file_path).size, 60000, 'the chunk before Stop is in the recording');
                assert.deepStrictEqual([row.is_recording, row.health_status], [0, 'ok']);

                // The reservation ends with its Stop: a later Stop is not refused as overlapping.
                finalized = 0;
                const again = await call('POST', `/api/v1/live/vods/${vid}/complete`);
                assert.notStrictEqual(again.status, 409, `a Stop after the first ended is not refused as busy (${again.status})`);
            } finally {
                recorder.isRecording = realIsRecording; indexnow.pingWatch = realPing; probeGate = null; probed = null;
            }
        }
        console.log('✅ overlapping Stops: one finalize each (0/1/2 more refused 409); Stop behind a chunk still finalizes');
    } finally {
        Date.now = realNow;
        server.close();
    }

    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\n✅ All chunk-after-finish tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
