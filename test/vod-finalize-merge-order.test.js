'use strict';
// A browser-chunk recording whose segments merge late (server/vod/media-tools.js mergePendingSegments, the chunk route's
// segment switch in server/vod/routes.js, server/vod/finalize.js and its vod.finalize retry):
//   1. a segment that did not merge is never overtaken: a later segment is not appended past it, at the next segment
//      switch, at finalize or on the retry, so once everything merges the recording is in the order it was recorded;
//   2. a segment directory that cannot be read is not "nothing waiting": the retry keeps the recording needs_review
//      and hidden instead of publishing the part that merged;
//   3. a recording waiting for that retry stays on this disk: the storage drain, a move to B2 by id and the R2
//      promotion leave its file here, where its segments are (both moves delete the local file once the copy is up);
//   4. two merge passes of one recording at once (a chunk's segment switch and a finalize) run one after the other,
//      so no segment is merged twice and the order holds.
// The merge itself (ffmpeg's concat) is replaced by a byte append; every other step is the real code.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-merge-order-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_INVARIANT_SCAN_HOURS: '0',
    });

    const db = require('../server/db/database');
    await db.initDb();
    const worker = require('../server/jobs/worker');
    require('../server/jobs/vod-finalize');
    const tools = require('../server/vod/media-tools');
    const vodStorage = require('../server/vod/vod-storage');
    await vodStorage.tierConfig.init(vodStorage.DEFAULTS);
    require('../server/vod/decode-check').scan = async () => ({ ok: true });
    require('../server/thumbnails/thumbnail-service').generateVodThumbnail = async () => null;
    // 20 s: under the wall-clock bound (1.5x + 30 s) however fast this test runs (a 60 s stub was refused as inflated).
    tools.remuxForSeekingDetailed = async () => ({ ok: true, seconds: 20, error: null });
    tools.probeDuration = async () => ({ ok: true, seconds: 20, format: {}, streams: [], error: null });

    // The merge: appends the segment's bytes and removes it, or fails for a segment number in `broken`.
    const broken = new Set();
    tools.concatWebmFiles = async (base, seg) => {
        if (!seg || !fs.existsSync(seg)) return true;
        if ([...broken].some((n) => path.basename(seg).includes(`.seg-${n}-`))) return false;
        fs.appendFileSync(base, fs.readFileSync(seg));
        fs.unlinkSync(seg);
        return true;
    };

    await db.upsertApp({ app_id: 'live', api_key: 'live-key-merge-order' });
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/live`;
    const call = async (method, p, body) => {
        const headers = { authorization: 'Bearer live-key-merge-order' };
        if (body && !(body instanceof FormData)) headers['content-type'] = 'application/json';
        const r = await fetch(base + p, { method, headers, body: body && !(body instanceof FormData) ? JSON.stringify(body) : body });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    // One MediaRecorder slice of segment `seg`, every byte the letter that names it.
    const chunk = async (id, seg, letter) => {
        const f = new FormData();
        f.append('segmentId', String(seg));
        f.append('chunk', new Blob([Buffer.alloc(4000, letter.charCodeAt(0))], { type: 'video/webm' }), 'c.webm');
        const r = await call('POST', `/vods/${id}/chunks`, f);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    };
    const vod = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
    // The recording's content as the letters of its slices, in file order.
    const order = (file) => {
        const b = fs.readFileSync(file);
        let s = '';
        for (let i = 0; i < b.length; i += 4000) s += String.fromCharCode(b[i]);
        return s;
    };
    const issues = (v) => JSON.parse(v.health_issues_json || '[]');
    const retryOf = async (id) => (await db.all("SELECT * FROM media_jobs WHERE job_type = 'vod.finalize' AND json_extract(params, '$.vod_id') = ? ORDER BY id", [id])).pop();
    const segmentsOf = (file) => tools.getPendingSegmentFiles(file).map((f) => /\.seg-(\d+)-/.exec(f)[1]);
    const recording = async () => (await call('POST', '/vods', { title: 'rec', user_id: 1, visibility: 'public' })).body.id;

    try {
        let r, v, job;
        // ── 1. The segment switch never appends a segment past one that is still waiting ──
        const a = await recording();
        await chunk(a, 1, 'A');
        await chunk(a, 2, 'B');
        broken.add(2);
        await chunk(a, 3, 'C');                 // switch 2 → 3: segment 2 does not merge
        await chunk(a, 4, 'D');                 // switch 3 → 4: segment 3 must wait behind 2
        const fileA = (await vod(a)).file_path;
        assert.strictEqual(order(fileA), 'A', 'segment 3 was not appended past segment 2');
        assert.deepStrictEqual(segmentsOf(fileA), ['2', '3', '4']);
        broken.delete(2);
        await chunk(a, 5, 'E');                 // switch 4 → 5: 2, 3 and 4 merge, in that order
        assert.strictEqual(order(fileA), 'ABCD');
        r = await call('POST', `/vods/${a}/complete`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        v = await vod(a);
        assert.deepStrictEqual([order(fileA), v.health_status, v.is_public], ['ABCDE', 'ok', 1]);
        console.log('✅ the segment switch merges waiting segments in recording order, never one past another');

        // ── 2. Finalize and its retry keep the order: the merge that failed comes first once it works ──
        const b = await recording();
        await chunk(b, 1, 'A');
        await chunk(b, 2, 'B');
        broken.add(2);
        await chunk(b, 3, 'C');                 // segment 2 waits; 3 is the segment being written
        r = await call('POST', `/vods/${b}/complete`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const fileB = (await vod(b)).file_path;
        v = await vod(b);
        assert.deepStrictEqual([v.health_status, v.is_public], ['needs_review', 0], 'not ready while segment 2 waits');
        assert.ok(issues(v).includes('merge_failed'), v.health_issues_json);
        assert.strictEqual(order(fileB), 'A', 'the trailing segment 3 was not appended past segment 2');
        assert.deepStrictEqual(segmentsOf(fileB), ['2', '3']);
        broken.delete(2);
        job = await worker.runNow((await retryOf(b)).id);
        assert.strictEqual(job.status, 'succeeded', job.last_error || '');
        v = await vod(b);
        assert.deepStrictEqual([order(fileB), v.health_status, v.is_public, v.quarantined_at], ['ABC', 'ok', 1, null]);
        console.log('✅ finalize does not append the last segment past one that failed; the retry merges both in order');

        // ── 3. A segment directory that cannot be read is not "nothing waiting" ──
        const c = await recording();
        await chunk(c, 1, 'A');
        await chunk(c, 2, 'B');
        broken.add(2);
        r = await call('POST', `/vods/${c}/complete`);
        const fileC = (await vod(c)).file_path;
        assert.strictEqual((await vod(c)).health_status, 'needs_review');
        broken.delete(2);
        const readdir = fs.readdirSync;
        fs.readdirSync = function (d, ...rest) {
            if (path.resolve(String(d)) === path.resolve(process.env.VOD_PATH)) { const e = new Error('EMFILE: too many open files'); e.code = 'EMFILE'; throw e; }
            return readdir.call(this, d, ...rest);
        };
        try { job = await worker.runNow((await retryOf(c)).id); } finally { fs.readdirSync = readdir; }
        v = await vod(c);
        assert.deepStrictEqual([v.health_status, v.is_public, order(fileC)], ['needs_review', 0, 'A'], 'not published from the part that merged');
        assert.ok(v.quarantined_at && issues(v).includes('merge_failed'), v.health_issues_json);
        assert.deepStrictEqual([job.status, job.error_code], ['queued', 'merge_failed'], 'retried again');
        job = await worker.runNow(job.id);       // the directory reads again: the segment merges
        v = await vod(c);
        assert.deepStrictEqual([job.status, order(fileC), v.health_status, v.is_public], ['succeeded', 'AB', 'ok', 1]);
        console.log('✅ an unreadable segment directory keeps the recording waiting, it is not read as nothing to merge');

        // ── 4. A recording waiting for its merge retry stays on this disk ──
        const d = await recording();
        await chunk(d, 1, 'A');
        await chunk(d, 2, 'B');
        broken.add(2);
        await call('POST', `/vods/${d}/complete`);
        await db.run("UPDATE vods SET created_at = datetime('now', '-3 days') WHERE id IN (?, ?)", [d, a]);
        const offloadable = (await db.all(`SELECT id FROM vods WHERE ${vodStorage.OFFLOADABLE_WHERE} AND id IN (?, ?) ORDER BY id`, [a, d])).map((x) => Number(x.id));
        assert.deepStrictEqual(offloadable, [Number(a)], 'the drain does not pick the recording whose segment waits (the finished one it may)');
        const moved = await vodStorage.moveToCold(d);
        assert.strictEqual(moved.ok, false);
        assert.match(String(moved.error), /merge/, moved.error);
        const promoted = await vodStorage.promoteToR2(d);
        assert.strictEqual(promoted.ok, false);
        assert.match(String(promoted.error), /merge/, promoted.error);
        assert.ok(fs.existsSync((await vod(d)).file_path), 'its file stays here, beside its segment');
        console.log('✅ the drain, moveToCold and the R2 promotion leave a recording waiting for its merge retry on this disk');

        // ── 5. Two merge passes at once: one after the other, each segment once, in order ──
        const e = await recording();
        await chunk(e, 1, 'A');
        await chunk(e, 2, 'B');
        broken.add(2);
        await chunk(e, 3, 'C');                 // segments 2 and 3 wait
        broken.delete(2);
        const fileE = (await vod(e)).file_path;
        const append = tools.concatWebmFiles;
        let active = 0;
        let most = 0;
        tools.concatWebmFiles = async (base, seg) => {
            active++;
            most = Math.max(most, active);
            try {
                await new Promise((res) => setTimeout(res, 30));   // ffmpeg's copy pass takes a while
                if (!fs.existsSync(seg)) return true;
                fs.appendFileSync(base, fs.readFileSync(seg));
                fs.unlinkSync(seg);
                return true;
            } finally { active--; }
        };
        let both;
        try { both = await Promise.all([tools.mergePendingSegments(fileE), tools.mergePendingSegments(fileE)]); } finally { tools.concatWebmFiles = append; }
        assert.deepStrictEqual([most, both, order(fileE)], [1, [0, 0], 'ABC'], 'one pass at a time, each segment merged once');
        console.log('✅ two merge passes of one recording at once run one after the other');
    } finally {
        server.close();
    }

    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\n✅ All merge-order tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
