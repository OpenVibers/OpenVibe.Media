'use strict';
// A chunk segment that will not merge at finalize (server/vod/finalize.js): the recording is not published as ready
// while part of it is still a separate file. It keeps the duration measured from what did merge (never the recorder's
// wall clock), waits hidden in needs_review with the segment kept on the disk, and a vod.finalize retry is queued
// (server/jobs/vod-finalize.js). The retry merges again; once it works the recording is ready at its full measured
// length and the quarantine is lifted. A merge failure with nothing measurable stores 0 / unknown, never the wall clock.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-finalize-merge-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.FILES_PATH = dir('files');
    process.env.PASTES_PATH = dir('pastes');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.MEDIA_INVARIANT_SCAN_HOURS = '0';

    const db = require('../server/db/database');
    const worker = require('../server/jobs/worker');
    require('../server/jobs/vod-finalize');
    const tools = require('../server/vod/media-tools');
    const decodeCheck = require('../server/vod/decode-check');
    const finalize = require('../server/vod/finalize');

    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    decodeCheck.scan = async () => ({ ok: true });

    const measurable = (s) => {
        tools.remuxForSeekingDetailed = async () => ({ ok: true, seconds: s, error: null });
        tools.probeDuration = async () => ({ ok: true, seconds: s, format: {}, streams: [], error: null });
    };
    const unmeasurable = () => {
        tools.remuxForSeekingDetailed = async () => ({ ok: false, seconds: 0, error: 'ffmpeg remux exited 1' });
        tools.probeDuration = async () => ({ ok: false, seconds: 0, format: null, streams: [], error: 'unreadable' });
        tools.streamCopyDuration = async () => ({ ok: false, seconds: 0, error: 'no packets' });
    };
    // The merge itself is ffmpeg's (media-tools.concatWebmFiles); here it is stubbed, and the pending-segment pass
    // goes through the stub too.
    tools.mergePendingSegments = async (file) => {
        let failed = 0;
        for (const seg of tools.getPendingSegmentFiles(file)) if (!(await tools.concatWebmFiles(file, seg))) failed++;
        return failed;
    };
    const mergeFails = () => { tools.concatWebmFiles = async () => false; };
    const mergeWorks = () => {
        tools.concatWebmFiles = async (base, seg) => {
            if (!fs.existsSync(seg)) return true;
            fs.appendFileSync(base, fs.readFileSync(seg));
            fs.unlinkSync(seg);
            return true;
        };
    };

    // A browser-chunk recording: the base file, one trailing segment, and the live wall-clock estimate in the row.
    async function chunked(name, { baseBytes = 30000, wallEstimate = 3600 } = {}) {
        const file = path.join(process.env.VOD_PATH, `${name}.webm`);
        fs.writeFileSync(file, Buffer.alloc(baseBytes, 9));
        const segment = tools.makeSegmentPath(file, 2);
        fs.writeFileSync(segment, Buffer.alloc(20000, 5));
        const r = await db.run(`INSERT INTO vods (app_id, user_id, title, file_path, is_recording, duration_seconds, is_public, visibility)
                          VALUES ('live', 1, 'rec', ?, 1, ?, 1, 'public') RETURNING id`, [file, wallEstimate]);
        return { id: Number(r.lastInsertRowid), file, segment };
    }
    const vod = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
    const issues = (v) => JSON.parse(v.health_issues_json || '[]');
    const jobsFor = async (id) => await db.all("SELECT * FROM media_jobs WHERE job_type = 'vod.finalize' AND json_extract(params, '$.vod_id') = ? ORDER BY id", [id]);
    const hourAgo = () => Date.now() - 3600 * 1000;

    // ── 1. The segment does not merge: measured part kept, hidden, needs_review, segment kept, retry queued ──
    const a = await chunked('merge-a');
    mergeFails();
    measurable(600.4);
    await finalize.finalizeVod(a.id, { startTimeMs: hourAgo(), segmentPath: a.segment });
    let v = await vod(a.id);
    assert.deepStrictEqual([v.is_recording, v.duration_seconds, v.duration_source, v.health_status, v.is_public],
        [0, 600, 'probe', 'needs_review', 0], 'measured from what merged, not ready, hidden');
    assert.notStrictEqual(v.duration_seconds, 3600, 'not the wall-clock estimate');
    assert.ok(issues(v).includes('merge_failed'), `issues: ${v.health_issues_json}`);
    assert.ok(v.quarantined_at, 'quarantined until a retry merges it');
    assert.ok(fs.existsSync(a.segment), 'the segment stays on the disk for the retry');
    let js = await jobsFor(a.id);
    assert.deepStrictEqual(js.map(j => j.created_by), ['system:vod.finalize:merge_failed']);
    const due = (await db.get("SELECT (julianday(run_after) - julianday('now')) * 86400 AS s FROM media_jobs WHERE id = ?", [js[0].id])).s;
    assert.ok(due > 250 && due <= 301, `first retry in ~5 minutes (${due})`);
    console.log('✅ a segment that does not merge: measured duration kept, needs_review, hidden, segment kept, retry queued');

    // ── 2. The retry still cannot merge: back in the queue with merge_failed, no extra jobs ──
    let r = await worker.runNow(js[0].id);
    assert.deepStrictEqual([r.status, r.error_code, r.attempts], ['queued', 'merge_failed', 1]);
    assert.strictEqual((await jobsFor(a.id)).length, 1, 'the job does not queue more of itself');
    assert.ok(fs.existsSync(a.segment));
    console.log('✅ a retry that still cannot merge goes back in the queue (merge_failed)');

    // ── 3. The merge works on a later attempt: ready at the full measured length, quarantine lifted ──
    mergeWorks();
    measurable(900.2);
    r = await worker.runNow(r.id);
    assert.strictEqual(r.status, 'succeeded');
    const res = JSON.parse(r.result);
    assert.deepStrictEqual([res.outcome, res.duration_seconds, res.duration_source], ['ready', 900, 'probe']);
    v = await vod(a.id);
    assert.deepStrictEqual([v.duration_seconds, v.health_status, v.is_public, v.quarantined_at], [900, 'ok', 1, null]);
    assert.ok(!issues(v).includes('merge_failed'));
    assert.ok(!fs.existsSync(a.segment), 'the segment is in the recording now');
    console.log('✅ once the merge works the retry makes it ready at its measured length and lifts the quarantine');

    // ── 4. Merge failure and nothing measurable: 0 / unknown, never the wall clock; still retried ──
    const b = await chunked('merge-b', { wallEstimate: 3600 });
    mergeFails();
    unmeasurable();
    await finalize.finalizeVod(b.id, { startTimeMs: hourAgo(), segmentPath: b.segment });
    v = await vod(b.id);
    assert.deepStrictEqual([v.is_recording, v.duration_seconds, v.duration_source, v.health_status, v.is_public],
        [0, 0, 'unknown', 'needs_review', 0], 'no measurement stores 0, not the hour the recorder ran');
    assert.ok(issues(v).includes('merge_failed') && issues(v).includes('probe_failed'), `issues: ${v.health_issues_json}`);
    assert.ok(fs.existsSync(b.segment));
    js = await jobsFor(b.id);
    assert.strictEqual(js.length, 1, 'one retry queued');
    r = await worker.runNow(js[0].id);
    assert.deepStrictEqual([r.status, r.error_code], ['queued', 'merge_failed']);
    assert.strictEqual((await vod(b.id)).duration_seconds, 0, 'the retry does not invent a duration either');
    console.log('✅ merge failure with no measurement: 0 and unknown (never the wall clock), retried');

    // ── 5. A segment that fails once but merges on the second try is not a merge failure ──
    const c = await chunked('merge-c');
    let calls = 0;
    mergeWorks();
    const works = tools.concatWebmFiles;
    tools.concatWebmFiles = async (base, seg) => (++calls === 1 ? false : works(base, seg));
    measurable(300);
    await finalize.finalizeVod(c.id, { startTimeMs: hourAgo(), segmentPath: c.segment });
    v = await vod(c.id);
    assert.deepStrictEqual([v.health_status, v.duration_seconds, v.is_public], ['ok', 300, 1]);
    assert.ok(!issues(v).includes('merge_failed'));
    assert.strictEqual((await jobsFor(c.id)).length, 0);
    console.log('✅ a segment merged on the second try is ready, with no merge_failed and no retry');

    // ── 6. An empty base file with an unmerged segment is not deleted as a zero-byte recording ──
    const d = await chunked('merge-d', { baseBytes: 0 });
    mergeFails();
    unmeasurable();
    await finalize.finalizeVod(d.id, { startTimeMs: hourAgo(), segmentPath: d.segment });
    v = await vod(d.id);
    assert.ok(v, 'the row stays');
    assert.strictEqual(v.health_status, 'needs_review');
    assert.ok(fs.existsSync(d.segment) && fs.existsSync(d.file), 'its media stays');
    console.log('✅ an empty base with a segment still to merge is kept for the retry, not deleted');

    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\n✅ All finalize merge-retry tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
