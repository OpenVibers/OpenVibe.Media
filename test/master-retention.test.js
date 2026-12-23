'use strict';
// A WebM recording's lossless .master.mkv is its crash-repair copy (server/vod/master-retention.js). Finalize, the
// health job's clean scan and its master sweep remove it only on positive evidence: the master was measured, the
// served file is as long, it decoded, finalize noted nothing and no hold applies. A failed probe, a check that could
// not run, a hold or an unreadable row keeps it. The codec tools are stand-ins here: no ffmpeg, no real media.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-master-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        OBJECTS_PATH: dir('objects'), THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'),
        MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_JOBS_ENABLED: '0', MEDIA_HLS_ENABLED: '0',
    });
    for (const k of Object.keys(process.env)) if (/^MEDIA_(B2|R2)_/.test(k)) delete process.env[k];

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const tools = require('../server/vod/media-tools');
    const decodeCheck = require('../server/vod/decode-check');
    const scanner = require('../server/vod/health-scanner');
    const finalize = require('../server/vod/finalize');
    const health = require('../server/vod/health-job');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });

    // ── Stand-ins for ffmpeg/ffprobe: lengths by file name, a decode check that passes unless told otherwise ──
    const lengths = new Map();            // path → seconds; missing = the probe fails
    const probe = (p) => lengths.has(p)
        ? { ok: true, seconds: lengths.get(p), format: { duration: String(lengths.get(p)) }, streams: [{ codec_type: 'video' }, { codec_type: 'audio' }], error: null }
        : { ok: false, seconds: 0, format: null, streams: [], error: 'ffprobe could not read the source' };
    tools.probeDuration = async (p) => probe(p);
    tools.remuxForSeekingDetailed = async (p) => (lengths.has(p) ? { ok: true, seconds: lengths.get(p) } : { ok: false, error: 'remux failed' });
    tools.streamCopyDuration = async () => ({ seconds: 0 });
    tools.cleanupSeekableFile = async () => {};
    let mergeFails = false;
    tools.mergePendingSegments = async () => mergeFails;
    let decodeThrows = false;
    decodeCheck.scan = async () => { if (decodeThrows) throw new Error('ffmpeg not found'); return { ok: true, fault: false, seconds: 30, errors: [] }; };
    scanner.probeMediaInfo = async (p) => { const r = probe(p); return { ok: r.ok, duration: r.seconds, format: r.format, streams: r.streams }; };
    require('../server/thumbnails/thumbnail-service').generateVodThumbnail = async () => null;

    const raw = () => db.getDb();
    const write = (p, bytes) => { fs.writeFileSync(p, Buffer.alloc(bytes, 7)); return p; };
    const files = (id) => {
        const webm = path.join(process.env.VOD_PATH, `vod-live-${id}-1700000000000.webm`);
        return { webm, master: webm.replace(/\.webm$/, '.master.mkv') };
    };
    /** A recording just stopped: a 60 s webm and a 60 s master (masterBytes, masterSeconds may say otherwise). */
    const recording = async (id, { masterSeconds = 60, masterBytes = 4096, recordingNow = 1, health = null } = {}) => {
        const f = files(id);
        write(f.webm, 4096); write(f.master, masterBytes);
        lengths.set(f.webm, 60);
        if (masterSeconds) lengths.set(f.master, masterSeconds); else lengths.delete(f.master);
        await raw().prepare(`INSERT INTO vods (id, app_id, title, file_path, master_file_path, file_size, is_public, visibility, duration_seconds,
                probe_duration_seconds, is_recording, storage_provider, health_status) OVERRIDING SYSTEM VALUE
             VALUES (?, 'live', ?, ?, ?, 4096, 1, 'public', ?, ?, ?, 'local', ?) RETURNING id`)
            .run(id, `vod ${id}`, f.webm, f.master, recordingNow ? 0 : 60, recordingNow ? 0 : 60, recordingNow, health);
        await model.sync('vod', id);
        return f;
    };
    const vod = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
    const hold = async (id) => await model.placeHold({ object_id: (await vod(id)).object_id, kind: 'moderation', reason: 'report under review', created_by: 'staff:mod' });

    // ── Finalize ──
    let f = await recording(1);
    await finalize.finalizeVod(1);
    assert.strictEqual((await vod(1)).health_status, 'ok');
    assert.ok(!fs.existsSync(f.master), 'a verified master goes');
    assert.strictEqual((await vod(1)).master_file_path, null, 'and the row stops naming it');
    console.log('✅ finalize: a master matched by a measured, decoded, equally long webm is removed');

    f = await recording(2, { masterSeconds: 0 });
    await finalize.finalizeVod(2);
    assert.strictEqual((await vod(2)).health_status, 'ok', 'the recording itself is fine');
    assert.ok(fs.existsSync(f.master), 'a master whose length could not be measured stays (a failed probe is not "complete")');
    assert.strictEqual((await vod(2)).master_file_path, f.master);
    console.log('✅ finalize: an unmeasurable master is kept');

    f = await recording(3);
    await hold(3);
    await finalize.finalizeVod(3);
    assert.ok(fs.existsSync(f.master), 'a held recording keeps its repair copy');
    console.log('✅ finalize: a held recording keeps its master');

    f = await recording(4);
    decodeThrows = true;
    await finalize.finalizeVod(4);
    decodeThrows = false;
    assert.ok(fs.existsSync(f.master), 'a decode check that could not run proves nothing: the master stays');
    f = await recording(5);
    mergeFails = true;
    await finalize.finalizeVod(5);
    mergeFails = false;
    assert.ok(fs.existsSync(f.master), 'a failed merge keeps the master');
    f = await recording(6, { masterSeconds: 70 });
    await finalize.finalizeVod(6);
    assert.ok(fs.existsSync(f.master), 'a webm 10 s shorter than its master keeps the master');
    console.log('✅ finalize: an unverified decode, a failed merge and a short webm keep the master');

    f = await recording(7, { masterSeconds: 0, masterBytes: 200 });
    await finalize.finalizeVod(7);
    assert.ok(!fs.existsSync(f.master), 'a master of a header at most has nothing to repair from');
    console.log('✅ finalize: an empty master goes');

    // ── The health job's clean scan ──
    // An offloaded VOD (no local file) is not probed: the real scan answers 'offloaded' and the length finalize measured counts.
    scanner.scanVod = async (v) => (fs.existsSync(v.file_path)
        ? { vodId: v.id, filePath: v.file_path, status: 'ok', issues: [], probe: { ok: true, duration: 60 } }
        : { vodId: v.id, filePath: v.file_path, status: 'offloaded', issues: [], probe: null });
    f = await recording(11, { recordingNow: 0, health: 'ok' });
    await health._scanOne(await vod(11), { deep: false });
    assert.ok(!fs.existsSync(f.master), 'a finished, healthy VOD with a matching master: reclaimed');
    f = await recording(12, { recordingNow: 0, health: 'ok', masterSeconds: 0 });
    await health._scanOne(await vod(12), { deep: false });
    assert.ok(fs.existsSync(f.master), 'an unmeasurable master stays for the next scan');
    f = await recording(13, { recordingNow: 0, health: 'ok' });
    await hold(13);
    await health._scanOne(await vod(13), { deep: false });
    assert.ok(fs.existsSync(f.master), 'a held VOD keeps its master');
    f = await recording(14, { recordingNow: 0, health: 'ok', masterSeconds: 90 });
    await health._scanOne(await vod(14), { deep: false });
    assert.ok(fs.existsSync(f.master), 'a served file shorter than its master keeps the master');
    console.log('✅ health scan: only a measured, matching, unheld master is reclaimed');

    // The routine scan only probes. A master finalize kept because its decode check could not run is not reclaimed by
    // the next scan on the same evidence: the scan decodes the served file first.
    f = await recording(15);
    decodeThrows = true;
    await finalize.finalizeVod(15);
    assert.ok(fs.existsSync(f.master), 'finalize kept it: the decode check could not run');
    await health._scanOne(await vod(15), { deep: false });
    decodeThrows = false;
    assert.ok(fs.existsSync(f.master), 'the next scan cannot decode either: the master stays');
    const realScan = decodeCheck.scan;
    decodeCheck.scan = async () => ({ ok: false, fault: false, timedOut: true, seconds: 10, errors: [] });
    await health._scanOne(await vod(15), { deep: false });
    assert.ok(fs.existsSync(f.master), 'a decode that timed out proves nothing: the master stays');
    decodeCheck.scan = async () => ({ ok: false, fault: true, code: 183, seconds: 10, errors: ['error while decoding MB 3 4'] });
    await health._scanOne(await vod(15), { deep: false });
    assert.ok(fs.existsSync(f.master), 'a served file that does not decode keeps its repair copy');
    decodeCheck.scan = async () => { await hold(15); return { ok: true, fault: false, seconds: 10, errors: [] }; };
    await health._scanOne(await vod(15), { deep: false });
    assert.ok(fs.existsSync(f.master), 'a hold placed while the decode ran keeps the master');
    decodeCheck.scan = realScan;
    f = await recording(16, { recordingNow: 0, health: 'ok' });
    fs.unlinkSync(f.webm);                                             // offloaded: the served file is not on this host
    await health._scanOne(await vod(16), { deep: false });
    assert.ok(fs.existsSync(f.master), 'a served file this host cannot decode keeps its master');
    f = await recording(17);
    decodeThrows = true;
    await finalize.finalizeVod(17);
    decodeThrows = false;
    await health._scanOne(await vod(17), { deep: false });
    assert.ok(!fs.existsSync(f.master), 'once the served file decodes, the kept master is reclaimed');
    console.log('✅ health scan: a master is reclaimed only after the served file decodes, and a hold placed meanwhile keeps it');

    // ── The master sweep ──
    const old = (p) => { const t = new Date(Date.now() - 2 * 3600 * 1000); fs.utimesSync(p, t, t); return p; };
    f = await recording(21, { recordingNow: 0, health: 'ok', masterSeconds: 0 });
    old(f.master);
    const gone = old(write(files(22).master, 4096));                  // its VOD row is gone
    await recording(23, { recordingNow: 0, health: 'ok' });            // removed below, while held
    await raw().prepare('DELETE FROM vods WHERE id = 23').run();      // not held yet: the row goes, its object stays
    const objectId = (await db.get("SELECT id FROM media_objects WHERE legacy_ref LIKE 'legacy:%:vod:23'")).id;
    await db.run("INSERT INTO media_holds (object_id, kind, reason, created_by) VALUES (?, 'evidence', 'kept for a report', 'staff:mod')", [objectId]);
    const heldGone = old(files(23).master);

    const realAll = db.all;
    db.all = async () => { throw new Error('connection reset'); };
    await health._masterSweep();
    db.all = realAll;
    assert.ok(fs.existsSync(gone) && fs.existsSync(f.master), 'rows that cannot be read are not "no VOD": nothing is removed');

    await health._masterSweep();
    assert.ok(fs.existsSync(f.master), 'a master an existing VOD names is left to that VOD\'s scan');
    assert.ok(fs.existsSync(heldGone), 'the master of a removed but held VOD stays');
    assert.ok(!fs.existsSync(gone), 'the master of a removed, unheld VOD is reclaimed');
    console.log('✅ master sweep: an unreadable row or a hold keeps a master; only an unheld orphan is reclaimed');

    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
