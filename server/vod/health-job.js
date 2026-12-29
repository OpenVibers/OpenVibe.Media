/**
 * OpenVibe.Media — health-job: keep the VOD library healthy in the background.
 *
 * Two responsibilities, both throttled and concurrency-safe:
 *   1. SCAN finished VODs that were never health-checked (or not checked in a
 *      while) for corruption / zero-byte / bad-duration. On a problem it first
 *      tries to REPAIR from the lossless .master.mkv archive (and repairs a
 *      missing duration); only genuinely unrecoverable files are quarantined
 *      (hidden, is_public=0) — never silently deleted.
 *   2. CLEAN UP VODs quarantined as unrecoverably-broken for a grace period:
 *      one last recovery attempt, else delete the dead files + row.
 *
 * Design: a single serialized worker, at most one ffmpeg pass at a time, small
 * batches. Backs off to lighter (probe-only) work while any INGEST recording
 * is active so it never competes with live ffmpeg (the predecessor keyed this
 * off live streams; here active recordings are the equivalent signal).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../db/database');
const config = require('../config');
const scanner = require('./health-scanner');
const repair = require('./vod-repair');
const cleanup = require('./recording-cleanup');

const TICK_MS = 5 * 60 * 1000;      // scan pass every 5 minutes
const SCAN_STALE_DAYS = 45;         // re-scan a healthy VOD at most this often
const SCAN_BATCH_IDLE = 3;          // VODs per pass when nothing is recording
const SCAN_BATCH_LIVE = 1;          // ...and while recording (probe-only, cheap)
const QUARANTINE_GRACE_DAYS = 21;   // clean up unrecoverable quarantined VODs after this
const CLEANUP_BATCH = 3;

let _running = false;
let _timer = null;
let _busy = false;

// A repair that failed is not tried again on every idle pass (11-28: vod 6666 failed "Error muxing a packet" 72 times in
// six hours, one full re-encode every five minutes). Each failure doubles the wait, from ten minutes to a day; a
// success, or a restart, clears it. The row stays needs_repair and hidden meanwhile, as before.
const REPAIR_BACKOFF_FIRST_MS = 10 * 60 * 1000;
const REPAIR_BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
const _repairBackoff = new Map();   // vod id → { fails, nextAt }
function _repairWaiting(id, now = Date.now()) {
    const b = _repairBackoff.get(String(id));
    return Boolean(b && now < b.nextAt);
}
function _repairFailed(id, now = Date.now()) {
    const prev = _repairBackoff.get(String(id));
    const fails = (prev ? prev.fails : 0) + 1;
    const wait = Math.min(REPAIR_BACKOFF_MAX_MS, REPAIR_BACKOFF_FIRST_MS * 2 ** (fails - 1));
    _repairBackoff.set(String(id), { fails, nextAt: now + wait });
    return { fails, wait };
}

function _anyRecording() {
    try { return require('./recorder').activeCount() > 0; }
    catch { return false; }
}

// Scan (and, if needed, repair) a single VOD. The routine scan is PROBE-based
// (fast, non-destructive); the expensive full decode + re-encode only runs to
// REPAIR a file that already looks broken, and only while idle (`deep`).
async function _scanOne(vod, { deep }) {
    if (vod.storage_provider === 'b2' && !await require('../placement/b2-reads').room('rebuild')) return { id: vod.id, status: 'deferred' };

    // A recording the finalize decode check marked needs_repair (or an earlier repair failed): re-encode it, verify it,
    // lift its quarantine and re-cut its timeline. Only while idle, like the other heavy recovery work.
    if (vod.health_status === 'needs_repair') {
        if (!deep) return { id: vod.id, status: 'deferred' };
        if (_repairWaiting(vod.id)) return { id: vod.id, status: 'needs_repair', waiting: true };
        try {
            const opts = { apply: true, recut: true, announceReady: true };
            let r = await repair.repairVod(vod, opts);
            // 11-18: a recording that needs repair but whose file lives only on B2/R2 was asked again every idle pass
            // ("not_local", 21 times in 45 minutes) and stayed hidden for good. Bring it back to this host first, then
            // repair it; one with no copy in remote storage either is marked missing_file instead of retried forever.
            if (!r.ok && r.skipped === 'not_local') {
                const storage = require('./vod-storage');
                const back = await storage.moveToHot(vod.id, { trigger: 'health', reason: 'needs repair', copies: 1 });
                if (back && back.ok) {
                    r = await repair.repairVod((await db.get('SELECT * FROM vods WHERE id = ?', [vod.id])) || vod, opts);
                    if (!r.ok) await storage.moveToCold(vod.id, { layout: false }).catch(() => null);   // as it was; the next try brings it here again
                } else if (back?.deferred) { return { id: vod.id, status: 'deferred' };
                } else if (back && back.noRoom) {
                    r = { ok: false, error: back.error };
                } else if (back && /missing from remote storage/i.test(String(back.error || ''))) {
                    await storage.quarantineMissing(vod.id, 'needs_repair, and no copy on this host or in remote storage');
                    console.warn(`[VOD-Health] vod ${vod.id} needs repair but has no copy anywhere: marked missing_file`);
                    return { id: vod.id, status: 'missing_file' };
                }
            }
            if (r.ok) {
                _repairBackoff.delete(String(vod.id));
                console.log(`[VOD-Health] Repaired vod ${vod.id} (${r.skipped || `${r.duration}s`})${r.recut ? `, re-cut queued ${r.recut}` : ''}`);
                return { id: vod.id, status: 'repaired' };
            }
            const b = _repairFailed(vod.id);
            console.warn(`[VOD-Health] Repair failed for vod ${vod.id}: ${r.error || r.skipped} (try ${b.fails}; next in ${Math.round(b.wait / 60000)} min)`);
        } catch (e) {
            const b = _repairFailed(vod.id);
            console.warn(`[VOD-Health] Repair error for vod ${vod.id} (try ${b.fails}; next in ${Math.round(b.wait / 60000)} min):`, e.message);
        }
        // Never probe a failed repair into 'ok': the row stays needs_repair and hidden, and the next idle pass retries.
        return { id: vod.id, status: 'needs_repair' };
    }

    let scan = await scanner.scanVod(vod, { decode: false, repairDuration: true, quarantineBad: false });

    const broken = ['corrupt', 'zero_byte', 'missing_file', 'needs_review'].includes(scan.status)
        || (scan.issues || []).some(i => /decode_failed|probe_failed|invalid_duration/.test(i));

    // A deep scan found a decode fault on a recording that predates the finalize check (or whose row was rated ok
    // before): repair it here instead of quarantining it as corrupt. The same re-encode the needs_repair path uses.
    if (deep && vod.file_path && (scan.issues || []).includes('decode_failed')) {
        try {
            const r = await repair.repairVod(vod, { apply: true, recut: true, announceReady: true });
            if (r.ok) {
                console.log(`[VOD-Health] Repaired vod ${vod.id} after a deep decode scan (${r.skipped || `${r.duration}s`})${r.recut ? `, re-cut queued ${r.recut}` : ''}`);
                return { id: vod.id, status: 'repaired' };
            }
            console.warn(`[VOD-Health] Repair after a decode scan failed for vod ${vod.id}: ${r.error || r.skipped}`);
        } catch (e) {
            console.warn(`[VOD-Health] Repair after a decode scan errored for vod ${vod.id}:`, e.message);
        }
    }

    if (!broken) {
        // Healthy (or duration just repaired) — record the clean scan.
        try { await db.updateVodHealth(vod.id, { status: 'ok', issues: scan.issues || [] }); } catch { /* */ }
        // The lossless .master.mkv is the crash-repair copy. This VOD probed healthy and is finished: reclaim a
        // lingering master only when the served file is as long as the measured master, decodes, and no hold applies
        // (server/vod/master-retention.js). A failed lookup, probe or decode check keeps it for the next scan.
        try {
            // Only WebM recordings have a separate .master.mkv. Guard the extension:
            // for an MP4 the regex wouldn't match and `master` would resolve to the
            // VOD file itself — deleting the recording.
            const master = vod.master_file_path
                || (vod.file_path && vod.file_path.endsWith('.webm') ? vod.file_path.replace(/\.webm$/, '.master.mkv') : null);
            if (master && fs.existsSync(master)) {
                const mi = await scanner.probeMediaInfo(master).catch(() => null);
                // An offloaded VOD is not probed here: its length is the one finalize measured on this host.
                const served = scan.probe && scan.probe.ok ? scan.probe.duration : (Number(vod.probe_duration_seconds) || 0);
                const retention = require('./master-retention');
                const ask = async (decodeOk) => await retention.verdict((await db.getVodById(vod.id)) || vod,
                    { masterPath: master, masterSeconds: mi && mi.ok ? mi.duration : 0, servedSeconds: served, decodeOk });
                let v = await ask(true);
                if (v.remove && v.reason === 'verified') {
                    // This scan only probes, and finalize keeps a master whose decode check could not run or did not
                    // pass: decode the served file's opening seconds before the master goes. A file that is not on this
                    // host (offloaded) cannot be decoded here, so its master stays. Asked again after the decode, so a
                    // hold placed meanwhile still keeps it.
                    let decodeOk = false;
                    if (vod.file_path && vod.file_path !== master && fs.existsSync(vod.file_path)) {
                        try { decodeOk = !!(await require('./decode-check').scan(vod.file_path)).ok; }
                        catch (e) { console.warn(`[VOD-Health] vod ${vod.id}: decode check could not run (${e.message})`); }
                    }
                    v = await ask(decodeOk);
                }
                if (v.remove) {
                    const freedMb = (fs.statSync(master).size / 1024 / 1024).toFixed(0);
                    fs.unlinkSync(master);
                    if (vod.master_file_path) { try { await db.run('UPDATE vods SET master_file_path = NULL WHERE id = ?', [vod.id]); } catch { /* */ } }   // not projected
                    console.log(`[VOD-Health] Reclaimed master for vod ${vod.id} (${freedMb}MB, ${v.reason})`);
                } else {
                    console.log(`[VOD-Health] Keeping the master of vod ${vod.id}: ${v.reason}`);
                }
            }
        } catch (e) { console.warn(`[VOD-Health] master of vod ${vod.id} kept: ${e.message}`); }
        return { id: vod.id, status: 'ok' };
    }

    // Broken but recordings are active → defer the heavy recovery/quarantine to
    // the next idle pass. Don't stamp last_health_scan_at, so it stays first in
    // the queue and is handled promptly once idle.
    if (!deep) return { id: vod.id, status: 'deferred' };

    // Broken → try to rebuild from the lossless master before quarantining.
    let recovered = false;
    if (scan.status !== 'missing_file') {
        try {
            const r = await scanner.recoverFromMaster(vod);
            if (r.recovered) {
                // Re-scan the rebuilt file to confirm it's actually good now.
                const fresh = await db.getVodById(vod.id) || vod;
                const rescan = await scanner.scanVod(fresh, { decode: deep, repairDuration: true, quarantineBad: false });
                recovered = !['corrupt', 'zero_byte', 'missing_file'].includes(rescan.status)
                    && !(rescan.issues || []).some(i => /decode_failed|probe_failed/.test(i));
                if (recovered) {
                    console.log(`[VOD-Health] Recovered vod ${vod.id} from master (${Math.round(r.duration)}s)`);
                    return { id: vod.id, status: 'recovered' };
                }
            }
        } catch (e) { console.warn(`[VOD-Health] master recovery error for vod ${vod.id}:`, e.message); }
    }

    // Still broken → quarantine (hide, keep the file for possible manual recovery).
    // 'needs_review' (e.g. very short) is flagged but NOT hidden — it may be watchable.
    const terminal = ['corrupt', 'zero_byte', 'missing_file'].includes(scan.status);
    try {
        await db.updateVodHealth(vod.id, {
            status: scan.status,
            issues: scan.issues || [],
            probeDuration: scan.probe ? scan.probe.duration : undefined,
            probeFormat: scan.probe ? scan.probe.format : undefined,
            quarantine: terminal,           // only hide genuinely-broken files
            keepPublic: !terminal,
        });
    } catch { /* */ }
    if (terminal) console.warn(`[VOD-Health] Quarantined vod ${vod.id} — ${scan.status} (${(scan.issues || []).slice(0, 3).join(', ')})`);
    return { id: vod.id, status: scan.status };
}

async function _scanPass(deep) {
    const limit = deep ? SCAN_BATCH_IDLE : SCAN_BATCH_LIVE;
    let vods = [];
    try { vods = await db.getVodsNeedingHealthScan({ staleDays: SCAN_STALE_DAYS, limit }); } catch { return; }
    for (const vod of vods) {
        try { await _scanOne(vod, { deep }); }
        catch (e) { console.warn(`[VOD-Health] scan error for vod ${vod.id}:`, e.message); }
    }
}

// Delete a VOD's files everywhere + its DB row. Mirrors the manual delete route.
async function _hardDeleteVod(vod) {
    try {
        if (await require('../objects/model').isHeldRow(await db.get('SELECT object_id FROM vods WHERE id = ?', [vod.id]))) {
            console.log(`[VOD-Health] vod ${vod.id} is under a retention hold — not deleting`);
            return false;
        }
        if (vod.file_path) {
            try { require('./vod-storage').deleteVodObjects(vod).catch(() => {}); } catch { /* */ }
            // Local file + sidecars (.seekable.webm / .seekable.mp4, .master.mkv).
            for (const p of [vod.file_path, vod.file_path.replace(/\.webm$/, '.seekable.webm'), vod.file_path.replace(/\.mp4$/, '.seekable.mp4'), vod.file_path.replace(/\.webm$/, '.master.mkv'), vod.master_file_path].filter(Boolean)) {
                try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* */ }
            }
        }
        await db.run('DELETE FROM vods WHERE id = ?', [vod.id]);   // its object is marked deleted by the row-delete trigger
        return true;
    } catch (e) {
        console.warn(`[VOD-Health] cleanup delete failed for vod ${vod.id}:`, e.message);
        return false;
    }
}

async function _cleanupPass(deep) {
    let vods = [];
    try { vods = await db.getQuarantinedVodsForCleanup({ graceDays: QUARANTINE_GRACE_DAYS, limit: CLEANUP_BATCH }); } catch { return; }
    for (const vod of vods) {
        // One last recovery attempt before deleting — the master may have survived
        // even if the served file didn't. If it recovers, un-quarantine and keep it.
        if (deep && vod.file_path && vod.health_status !== 'missing_file') {
            try {
                const r = await scanner.recoverFromMaster(vod);
                if (r.recovered) {
                    const fresh = await db.getVodById(vod.id) || vod;
                    const rescan = await scanner.scanVod(fresh, { decode: true, repairDuration: true, quarantineBad: false });
                    if (!['corrupt', 'zero_byte', 'missing_file'].includes(rescan.status)) {
                        // Row and object together; a failed write keeps the recovered VOD (never falls through to the delete).
                        try {
                            await require('../objects/model').withObject('vod', vod.id, async () => await db.run("UPDATE vods SET quarantined_at = NULL, health_status = 'ok' WHERE id = ?", [vod.id]));
                            console.log(`[VOD-Health] Cleanup recovered vod ${vod.id} from master — un-quarantined`);
                        } catch (e) { console.warn(`[VOD-Health] vod ${vod.id} recovered from master but not un-quarantined (next pass retries):`, e.message); }
                        continue;
                    }
                }
            } catch { /* fall through to delete */ }
        }
        if (await _hardDeleteVod(vod)) {
            console.log(`[VOD-Health] Cleaned up unrecoverable vod ${vod.id} (quarantined ${vod.health_status}, ${vod.quarantined_at})`);
        }
    }
}

// Filesystem sweep for orphaned .master.mkv files: reclaim masters whose VOD is
// gone. A master an existing VOD row names is that VOD's crash-repair copy: only
// the clean scan above decides it (server/vod/master-retention.js). The master of a
// removed VOD that is still held stays, and so does everything when the rows or a
// hold cannot be read. A 30-min mtime grace means a just-finished finalize is never raced.
async function _masterSweep() {
    let dir, files;
    try {
        dir = path.resolve(config.vod.path);
        files = fs.readdirSync(dir).filter(f => f.endsWith('.master.mkv'));
    } catch { return; }
    if (!files.length) return;

    const protectedNames = new Set();
    try {
        const rows = await db.all('SELECT file_path, master_file_path FROM vods');
        for (const v of rows) {
            if (v.master_file_path) protectedNames.add(path.basename(v.master_file_path));
            if (v.file_path) protectedNames.add(path.basename(v.file_path.replace(/\.webm$/, '.master.mkv')));
        }
    } catch (e) { console.warn(`[VOD-Health] Master sweep skipped: the VOD rows could not be read (${e.message})`); return; }
    // Belt-and-suspenders: never touch a master an active recording holds right now.
    try {
        const rec = require('./recorder');
        for (const [, r] of (rec.activeRecordings || new Map())) if (r && r.masterFilePath) protectedNames.add(path.basename(r.masterFilePath));
    } catch { /* */ }

    const now = Date.now();
    let n = 0, freed = 0;
    for (const f of files) {
        if (protectedNames.has(f)) continue;
        const fp = path.join(dir, f);
        try {
            const st = fs.statSync(fp);
            if (now - st.mtimeMs < 30 * 60 * 1000) continue;   // too fresh — finalize may still need it
            const id = cleanup.vodIdOf(f);
            if (id == null || await cleanup.heldVod(id)) continue;   // unknown owner or still held: kept (a failed lookup throws: kept)
            fs.unlinkSync(fp);
            freed += st.size; n++;
            if (n >= 25) break;                                 // cap per sweep
        } catch { /* */ }
    }
    if (n) console.log(`[VOD-Health] Master sweep: removed ${n} orphaned master(s), freed ${(freed / 1024 / 1024).toFixed(0)}MB`);
}

// ── The layout sweep (2026-11-20) ──
// A finished MP4 left fragmented (a small moov, then thousands of moof+mdat with no index) plays from a URL only after
// the browser walked the whole file: openvibe.video's player waited 40 s on a 370 MB recording, minutes on several GB.
// 54 public recordings of 11-14 to 11-17 were served that way from B2/R2 (the edge copy was the recording as written).
// Each idle pass checks a few finished MP4s' first box headers (newest first, once each: vods.layout_checked_at); a
// fragmented one is brought to this host, remuxed (stream copy, +faststart) into a new file that must check out (the
// moov first, no moof, the same length to 2%) before it replaces the local copy. B2's canonical copy is untouched until
// the storage tier moves the VOD out again, with the remuxed file. At most one remux a pass.
// 12-23: the tier move asks first (layoutBeforeOffload), so a recording is rebuilt before it goes to B2, not fetched
// back for it; a rebuild that does not check out is kept on the row and tried at most twice a file version.
const LAYOUT_BATCH = 25;   // checks a pass: each is three 16-byte range reads (4 took 11 h for production's 521 recordings); still one remux a pass
const LAYOUT_ROOM_WAIT_MS = 60 * 60000;   // one there was no room for is asked again after this
const _layoutWaiting = new Map();   // id -> when, for those
const _layoutSkip = new Set();   // ids this process could not read, fetch or fix (after a restart: again, but a failed rebuild only up to LAYOUT_MAX_TRIES)
const _layoutBusy = new Set();   // ids being checked or rebuilt now (the sweep and a tier move never work on one file at once)
const LAYOUT_MAX_TRIES = 2;   // rebuilds of one file version that did not check out; then it is left for a person (/me/ops)
const _objects = () => require('../objects/model');

/** Left for a person: two rebuilds of this file version (its size) did not check out. */
const _layoutLeft = (vod) => Number(vod.layout_tries) >= LAYOUT_MAX_TRIES && Number(vod.layout_tried_size) === Number(vod.file_size);

/** A rebuild that did not check out, kept on the row (12-23: kept in memory, every restart fetched and tried it again). */
async function _layoutTried(vod, error) {
    const size = Number(vod.file_size) || 0;
    try {
        const row = await db.get(`UPDATE vods SET layout_tries = CASE WHEN layout_tried_size = ? THEN COALESCE(layout_tries, 0) + 1 ELSE 1 END,
            layout_tried_size = ?, layout_error = ? WHERE id = ? RETURNING layout_tries`, [size, size, String(error).slice(0, 300), vod.id]);
        return Number(row && row.layout_tries) || 0;
    } catch (e) { console.warn(`[VOD-Health] layout: vod ${vod.id}'s try not recorded: ${e.message}`); return 0; }
}

/** The longest end (start + duration) of each audio and video stream a probe saw, and of all of them. */
function _lengths(probe) {
    const byType = {};
    for (const st of (probe && probe.streams) || []) {
        const d = parseFloat(st.duration), start = parseFloat(st.start_time) || 0;
        if ((st.codec_type === 'video' || st.codec_type === 'audio') && Number.isFinite(d) && d > 0) byType[st.codec_type] = Math.max(byType[st.codec_type] || 0, start + d);
    }
    return { byType, longest: Math.max(Number(probe && probe.seconds) || 0, ...Object.values(byType)) };
}
const _say = (l) => Object.entries(l.byType).map(([t, s]) => `${t} ${Math.round(s)} s`).join(', ') || `${Math.round(l.longest)} s`;

/**
 * The rebuilt file keeps what its source has: each stream as long as the source's, to 3 s or 2%. 12-23: 7263, 7260 and
 * 6436 were refused every time as "141 s for 148 s": one number (the container's) against the row's length, while their
 * audio ends 5 to 7 s before the picture. The source is the measure; the row's length only when the source cannot be read.
 */
function _lengthsKept(source, remux, expectSeconds) {
    const near = (got, want) => Math.abs(got - want) <= Math.max(3, want * 0.02);
    const a = _lengths(source), b = _lengths(remux);
    if (!(a.longest > 0)) return { ok: expectSeconds > 0 ? near(b.longest, expectSeconds) : b.longest > 0, said: `${_say(b)} for ${Math.round(expectSeconds)} s` };
    const ok = near(b.longest, a.longest) && Object.entries(a.byType).every(([t, s]) => b.byType[t] > 0 && near(b.byType[t], s));
    return { ok, said: `${_say(b)} for ${_say(a)}` };
}

/** Remux an MP4 into a faststart one beside it; it replaces the file only when it checks out. */
async function _remuxVerified(filePath, expectSeconds) {
    const { spawn } = require('child_process');
    const tools = require('./media-tools');
    const layout = require('./mp4-layout');
    const bytes = (await fs.promises.stat(filePath)).size;
    if (!(await tools.hasRoomFor(path.dirname(filePath), bytes))) return { ok: false, noRoom: true, error: 'no room for the remux copy' };
    const tmp = filePath + '.layout.mp4';
    // unmeasured: a run that says nothing about the file (killed at its budget or by a restart, ffmpeg/ffprobe did not
    // start, a probe timed out) is not one of its tries (_layoutTried); it is asked again, as before 12-23.
    const source = await tools.probeDuration(filePath, { timeoutMs: 30000 });
    if (source && !source.ok && source.transient) return { ok: false, unmeasured: true, error: `the source could not be measured (${source.error})` };
    const code = await new Promise((resolve) => {
        let p;
        try { p = spawn('ffmpeg', ['-v', 'error', '-y', '-i', filePath, '-c', 'copy', '-movflags', '+faststart', '-fflags', '+genpts', tmp], { stdio: 'ignore' }); } catch { return resolve(-1); }
        const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } }, tools.remuxBudgetMs(bytes));
        p.on('error', () => { clearTimeout(timer); resolve(-1); });
        p.on('close', (c) => { clearTimeout(timer); resolve(c); });
    });
    // null: SIGKILLed at its budget; -1: did not start; 255: stopped by a signal (a restart) — ffmpeg's own exit for that.
    if (code === null || code === -1 || code === 255) { await tools.removeFile(tmp); return { ok: false, unmeasured: true, error: `ffmpeg was stopped (${code})` }; }
    if (code !== 0) { await tools.removeFile(tmp); return { ok: false, error: `ffmpeg exited ${code}` }; }
    const after = await layout.layoutOf({ filePath: tmp });
    const probe = await tools.probeDuration(tmp, { timeoutMs: 30000 });
    if (probe && !probe.ok && probe.transient) { await tools.removeFile(tmp); return { ok: false, unmeasured: true, error: `the remuxed copy could not be measured (${probe.error})` }; }
    const seconds = Number(probe && probe.seconds) || 0;
    const kept = _lengthsKept(source && source.ok ? source : null, probe && probe.ok ? probe : null, expectSeconds);
    if (!after.ok || after.fragmented || !after.moovFirst || !kept.ok) {
        await tools.removeFile(tmp);
        return { ok: false, error: `the remuxed copy did not check out (${(after.kinds || []).join(',') || after.error}, ${kept.said})` };
    }
    // Deleted while it was rebuilt (its file removed by the delete paths): the copy must not bring the recording back.
    if (!fs.existsSync(filePath)) { await tools.removeFile(tmp); return { ok: false, gone: true, error: 'the recording was removed during its rebuild' }; }
    await fs.promises.rename(tmp, filePath);
    return { ok: true, bytes: (await fs.promises.stat(filePath)).size, seconds };
}

/** Check one finished MP4's layout; remux it when fragmented. → { id, status } */
/**
 * A repaired file must be what viewers get (2026-11-20: VOD 6554 was remuxed here, but its master copy on B2 kept the
 * fragmented bytes and the edge served those). When B2 holds a copy of another size, the repaired file replaces it
 * (uploadFile refreshes the edge's cached slices): `offload` (the recording was brought here for the repair) puts it
 * back where it was and frees this host (moveToCold); otherwise only the B2 copy is replaced.
 * → 'published' | 'local' (no B2 copy: this file is the copy) | 'same' | 'failed'
 */
/**
 * 11-20: a recording served from R2 (storage_provider 'r2', the fast copy in front of B2) kept its fragmented R2 copy
 * after the repair: only B2 was put back, and the edge served R2's (VOD 6554 stayed fragmented). The copy that serves
 * it is put back first: → 'published' | 'same' | null (no copy there) | 'failed'.
 */
async function _putBackServing(vod, local) {
    const storage = require('./vod-storage');
    // The provider the row says serves it (R2 today), other than B2, which _publishRepaired handles below.
    const serving = vod.storage_provider && vod.storage_provider !== 'local' && vod.storage_provider !== 'b2' ? vod.storage_provider : null;
    if (!serving || !storage.providerConfigured(serving)) return null;
    const key = vod.storage_key || storage.keyForVod(vod);
    const head = await storage.headObject(serving, key).catch(() => null);
    if (!head) return null;
    if (head.size === fs.statSync(local).size) return 'same';
    try { await storage.uploadFile(serving, key, local, 'video/mp4'); return 'published'; }
    catch (e) { console.warn(`[VOD-Health] layout: vod ${vod.id} repaired but not put back on ${serving}: ${e.message}`); return 'failed'; }
}

/** Put the repaired file back (_publishRepairedBytes), its audio-only fact set aside first (_replaceBytes): the remux
 *  and the same-key uploads change what the recording's path and key hold. */
async function _publishRepaired(vodId, opts = {}) {
    const storage = require('./vod-storage');
    const vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    if (!vod) return 'failed';
    const local = storage.localPathForVod(vod);
    const hasVideo = local && fs.existsSync(local) ? await require('../thumbnails/thumbnail-service').hasVideoStream(local) : null;
    return await _replaceBytes(vodId, hasVideo, () => _publishRepairedBytes(vodId, opts));
}

// Recordings whose bytes this process is replacing now: the settle pass leaves their mark alone.
const _replacing = new Set();

/**
 * Replace a recording's bytes (replace() → 'published' | … | 'failed') with its audio-only fact kept true. Unless
 * FFprobe says the new bytes have no video stream either, the fact is cleared and the replacement marked first, in one
 * transaction (beginByteReplacement); when that cannot be written the bytes are not replaced ('failed', the republish
 * pass asks again). The mark is cleared after; when that write fails (the database unavailable just then) it stays, the
 * fact stays cleared (unknown until a thumbnail job proves the new bytes), and the next pass clears it
 * (_settleByteReplacements). A proof of the new revision made after that is the winner and is never undone here.
 */
async function _replaceBytes(vodId, hasVideo, replace) {
    if (hasVideo === false) return await replace();   // still audio: the proof holds for the new bytes as well
    const thumbs = require('../thumbnails/thumbnail-service');
    _replacing.add(vodId);
    try {
        try { await thumbs.beginByteReplacement(vodId); } catch (e) {
            console.warn(`[VOD-Health] layout: vod ${vodId} not put back: its audio-only fact could not be set aside first (${e.message})`);
            return 'failed';
        }
        try { return await replace(); } finally {
            try { await thumbs.endByteReplacement(vodId); } catch (e) {
                console.warn(`[VOD-Health] layout: vod ${vodId}'s replacement mark stays for the next pass: ${e.message}`);
            }
        }
    } finally { _replacing.delete(vodId); }
}

/** Clear the replacement marks a replacement could not clear itself (a failed write, a restart in between). Their
 *  audio-only fact was cleared with the mark, so nothing else is written. → the number cleared. */
async function _settleByteReplacements() {
    let rows;
    try { rows = await db.all('SELECT id FROM vods WHERE bytes_replacing_since IS NOT NULL ORDER BY id LIMIT 200'); } catch { return 0; }
    const thumbs = require('../thumbnails/thumbnail-service');
    let n = 0;
    for (const { id } of rows) {
        if (_replacing.has(Number(id))) continue;
        try { if (await thumbs.endByteReplacement(Number(id))) n++; } catch (e) { console.warn(`[VOD-Health] vod ${id}'s replacement mark not cleared: ${e.message}`); }
    }
    if (n) console.log(`[VOD-Health] cleared ${n} replacement mark(s) left by an earlier pass`);
    return n;
}

async function _publishRepairedBytes(vodId, { offload = true } = {}) {
    const storage = require('./vod-storage');
    const vod = await db.get('SELECT * FROM vods WHERE id = ?', [vodId]);
    if (!vod) return 'failed';
    const local = storage.localPathForVod(vod);
    if (!local || !fs.existsSync(local)) return 'failed';
    const served = await _putBackServing(vod, local);
    const withServed = (r) => (served === 'published' && (r === 'local' || r === 'same') ? 'published' : served === 'failed' && r !== 'published' ? 'failed' : r);
    if (!storage.providerConfigured('b2')) return withServed('local');
    const key = storage.keyForVod(vod);
    const head = await storage.headObject('b2', key).catch(() => null);
    if (!head) return withServed('local');
    if (head.size === fs.statSync(local).size) return withServed('same');
    try {
        if (offload) {
            const r = await storage.moveToCold(vodId, { layout: false, rebuilding: true });
            return r && r.ok ? 'published' : 'failed';
        }
        await storage.uploadFile('b2', key, local, 'video/mp4');
        return 'published';
    } catch (e) {
        console.warn(`[VOD-Health] layout: vod ${vodId} repaired but not published to B2: ${e.message}`);
        return 'failed';
    }
}

function _layoutNoRoom(id, error) {
    _layoutWaiting.set(id, Date.now() + LAYOUT_ROOM_WAIT_MS);
    console.warn(`[VOD-Health] layout: vod ${id} waits: ${error}`);
    return { id, status: 'no_room' };
}

/** opts.remux false: a fragmented one is not rebuilt now ('deferred'); opts.claimed: the caller holds this VOD (claimLayout). */
async function _checkLayout(vod, opts = {}) {
    if (_layoutLeft(vod)) return { id: vod.id, status: 'left' };
    if (opts.claimed) return await _checkLayoutNow(vod, opts);
    const release = claimLayout(vod.id);
    if (!release) return { id: vod.id, status: 'busy' };
    try { return await _checkLayoutNow(vod, opts); } finally { release(); }
}

/** Hold one VOD's file: the layout check and a tier move never work on it at once. → a release function, or null. */
function claimLayout(id) {
    if (_layoutBusy.has(id)) return null;
    _layoutBusy.add(id);
    return () => _layoutBusy.delete(id);
}

async function _checkLayoutNow(vod, { remux = true } = {}) {
    const storage = require('./vod-storage');
    const layout = require('./mp4-layout');
    const now = () => new Date().toISOString();
    const mark = async () => { try { await db.run('UPDATE vods SET layout_checked_at = ? WHERE id = ?', [now(), vod.id]); } catch { /* the next pass */ } };
    const localOf = (v) => [storage.localPathForVod(v), v.file_path].find((p) => p && String(p).endsWith('.mp4') && fs.existsSync(p)) || null;
    let local = localOf(vod);
    let src = local ? { filePath: local } : null;
    if (!src && vod.storage_provider && vod.storage_provider !== 'local' && vod.storage_key) {
        // Only the remote probe reads B2. A retained local copy is safe to check or remux now.
        if (vod.storage_provider === 'b2' && !await require('../placement/b2-reads').room('rebuild')) return { id: vod.id, status: 'deferred' };
        const url = await Promise.resolve(storage.presignGet(vod.storage_provider, vod.storage_key, 300)).catch(() => null);
        if (url) src = { url };
    }
    if (!src) { _layoutSkip.add(vod.id); return { id: vod.id, status: 'unreadable' }; }
    const l = await layout.layoutOf(src);
    if (!l.ok) {
        if (l.error === 'not an MP4') { await mark(); return { id: vod.id, status: 'not_mp4' }; }
        _layoutSkip.add(vod.id);
        return { id: vod.id, status: 'unreadable' };
    }
    if (!l.fragmented && l.moovFirst) { await mark(); return { id: vod.id, status: 'ok' }; }
    if (!remux) return { id: vod.id, status: 'deferred' };
    const fetched = !local;
    if (!local) {
        const back = await storage.moveToHot(vod.id, { trigger: 'health', reason: 'fragmented MP4: remux for playback', copies: 1 });
        if (back?.deferred) return { id: vod.id, status: 'deferred' };
        if (back && back.noRoom) return _layoutNoRoom(vod.id, back.error);
        if (!back || !back.ok) {
            _layoutSkip.add(vod.id);
            console.warn(`[VOD-Health] layout: vod ${vod.id} is fragmented but could not be brought here: ${(back && back.error) || 'no answer'}`);
            return { id: vod.id, status: 'fetch_failed' };
        }
        const fresh = (await db.get('SELECT * FROM vods WHERE id = ?', [vod.id])) || vod;
        local = localOf(fresh);
        if (!local) { _layoutSkip.add(vod.id); return { id: vod.id, status: 'fetch_failed' }; }
    }
    const r = await _remuxVerified(local, Number(vod.duration_seconds) || 0);
    if (!r.ok) {
        // Brought here for nothing: back where it was, its bytes untouched.
        if (fetched) await storage.moveToCold(vod.id, { layout: false, rebuilding: true }).catch((e) => console.warn(`[VOD-Health] layout: vod ${vod.id} not put back: ${e.message}`));
        if (r.noRoom) return _layoutNoRoom(vod.id, r.error);
        _layoutSkip.add(vod.id);
        if (r.gone) return { id: vod.id, status: 'gone' };
        if (r.unmeasured) {
            console.warn(`[VOD-Health] layout: vod ${vod.id} not rebuilt now, asked again after a restart: ${r.error}`);
            return { id: vod.id, status: 'remux_stopped' };
        }
        const tries = await _layoutTried(vod, r.error);
        console.warn(`[VOD-Health] layout: vod ${vod.id} stays as it is: ${r.error}${tries >= LAYOUT_MAX_TRIES ? `; tried ${tries} times, left for a person (/me/ops)` : ''}`);
        return { id: vod.id, status: 'remux_failed', tries };
    }
    try {
        await _objects().withObject('vod', vod.id, async () => await db.run('UPDATE vods SET file_size = ?, layout_checked_at = ? WHERE id = ?', [r.bytes, now(), vod.id]));
    } catch { await mark(); }
    const published = await _publishRepaired(vod.id, { offload: fetched });
    console.log(`[VOD-Health] layout: vod ${vod.id} was ${l.fragmented ? 'fragmented' : 'indexed at its end'}; remuxed to a faststart MP4 (${(r.bytes / 1e9).toFixed(2)} GB; ${published})`);
    return { id: vod.id, status: 'remuxed', published };
}

// Repaired before 11-20's publish step: local (or served from R2 with the file here too), checked, and the copy people
// get still fragmented: B2's for a local one, R2's for one R2 serves (read from its first box headers). One put back a
// pass; one that is fine or cannot be read is not asked again this process.
const _publishSkip = new Set();

/**
 * 11-20, VOD 6554: a recording repaired here and then moved to R2 by the tiering (no local file left) still had its
 * fragmented original on B2, the canonical copy the edge shields and the player is sent to. When R2's copy is the
 * repaired one (moov first, not fragmented) and B2's is fragmented, about the same size, R2's is copied over B2's
 * (copyBetweenProviders refreshes the shield). → { id, status: 'republished', published } or null.
 */
async function _republishFromR2(vod) {
    const storage = require('./vod-storage');
    const layout = require('./mp4-layout');
    if (!storage.providerConfigured('r2') || !storage.providerConfigured('b2')) return null;
    const key = storage.keyForVod(vod);
    const head = (p) => storage.headObject(p, key).catch(() => null);
    const urlOf = (p) => Promise.resolve(storage.presignGet(p, key, 300)).catch(() => null);
    const [r2, b2] = await Promise.all([head('r2'), head('b2')]);
    if (!r2 || !b2 || r2.size === b2.size || Math.abs(r2.size - b2.size) > b2.size * 0.05) return null;
    const [r2Url, b2Url] = await Promise.all([urlOf('r2'), urlOf('b2')]);
    if (!r2Url || !b2Url) return null;
    const [mine, canonical] = await Promise.all([layout.layoutOf({ url: r2Url }), layout.layoutOf({ url: b2Url })]);
    if (!mine.ok || mine.fragmented || !mine.moovFirst || !canonical.ok || !canonical.fragmented) return null;
    const hasVideo = await require('../thumbnails/thumbnail-service').hasVideoStream(r2Url);
    const published = await _replaceBytes(vod.id, hasVideo, async () => {
        try { await storage.copyBetweenProviders('r2', 'b2', key); return 'published'; }
        catch (e) { console.warn(`[VOD-Health] layout: vod ${vod.id}'s R2 copy not copied to B2: ${e.message}`); return 'failed'; }
    });
    console.log(`[VOD-Health] layout: vod ${vod.id}'s B2 copy was still fragmented; R2's repaired copy put over it (${published})`);
    return { id: vod.id, status: 'republished', published };
}

async function _republishPass() {
    const storage = require('./vod-storage');
    const layout = require('./mp4-layout');
    if (!storage.providerConfigured('b2') && !storage.providerConfigured('r2')) return null;
    let rows = [];
    try {
        rows = await db.all(`SELECT * FROM vods WHERE layout_checked_at IS NOT NULL AND storage_provider IN ('local', 'r2') AND COALESCE(is_recording, 0) = 0
            AND (file_path LIKE '%.mp4' OR storage_key LIKE '%.mp4') ORDER BY id DESC LIMIT ?`, [40 + _publishSkip.size]);
    } catch { return null; }
    let asked = 0;
    for (const vod of rows) {
        if (_publishSkip.has(vod.id) || asked >= 40) continue;
        asked++;
        const local = storage.localPathForVod(vod);
        if (!local || !fs.existsSync(local)) {
            const r = vod.storage_provider === 'r2' ? await _republishFromR2(vod) : null;
            _publishSkip.add(vod.id);
            if (r) return r;
            continue;
        }
        // The copy people get: the row's provider when it is not local, else B2 (the canonical copy).
        const where = vod.storage_provider && vod.storage_provider !== 'local' ? vod.storage_provider : 'b2';
        if (!storage.providerConfigured(where)) { _publishSkip.add(vod.id); continue; }
        const key = where !== 'b2' ? (vod.storage_key || storage.keyForVod(vod)) : storage.keyForVod(vod);
        const head = await storage.headObject(where, key).catch(() => null);
        if (!head || head.size === fs.statSync(local).size) { _publishSkip.add(vod.id); continue; }
        const url = await Promise.resolve(storage.presignGet(where, key, 300)).catch(() => null);
        const remote = url ? await layout.layoutOf({ url }) : { ok: false };
        if (!remote.ok || !remote.fragmented) { _publishSkip.add(vod.id); continue; }
        const mine = await layout.layoutOf({ filePath: local });
        if (!mine.ok || mine.fragmented || !mine.moovFirst) { _publishSkip.add(vod.id); continue; }
        const published = await _publishRepaired(vod.id, { offload: where === 'b2' });
        _publishSkip.add(vod.id);
        console.log(`[VOD-Health] layout: vod ${vod.id}'s ${where.toUpperCase()} copy was still fragmented; the repaired file put back (${published})`);
        return { id: vod.id, status: 'republished', published };
    }
    return null;
}

async function _layoutSweep() {
    // A repaired recording whose B2 copy is stale is put back first: that is the one viewers still wait on.
    try { const r = await _republishPass(); if (r) return [r]; } catch (e) { console.warn('[VOD-Health] layout republish error:', e.message); }
    let vods = [];
    try {
        vods = await db.all(`SELECT * FROM vods WHERE COALESCE(is_recording, 0) = 0 AND layout_checked_at IS NULL AND COALESCE(file_size, 0) > 0
            AND (file_path LIKE '%.mp4' OR storage_key LIKE '%.mp4') AND NOT (COALESCE(layout_tries, 0) >= ? AND layout_tried_size = file_size)
            ORDER BY id DESC LIMIT ?`, [LAYOUT_MAX_TRIES, LAYOUT_BATCH + _layoutSkip.size + _layoutWaiting.size]);
    } catch { return []; }
    for (const [id, until] of _layoutWaiting) if (until <= Date.now()) _layoutWaiting.delete(id);
    const out = [];
    for (const vod of vods) {
        if (_layoutSkip.has(vod.id) || _layoutWaiting.has(vod.id) || out.length >= LAYOUT_BATCH) continue;
        let r;
        try { r = await _checkLayout(vod); } catch (e) { _layoutSkip.add(vod.id); r = { id: vod.id, status: 'error' }; console.warn(`[VOD-Health] layout check error for vod ${vod.id}:`, e.message); }
        out.push(r);
        if (r.status === 'remuxed') break;   // one heavy job a pass
    }
    return out;
}

/**
 * Before a tier move uploads a local MP4 (vod-storage moveToCold). 12-23: five recordings went to B2 fragmented, then
 * came back, were rebuilt and went up again, 29.6 GB each way. One not checked yet is checked here, on the file the move
 * is about to upload, and rebuilt when it is fragmented, nothing records (like every heavy job here) and there is room;
 * the move then uploads what is there. While something records a fragmented one 'wait's when the move can wait
 * (opts.waitForIdle: no disk pressure), else goes up as it is ('deferred'). No room, a rebuild that does not check out,
 * or an error leaves the file as it was. opts.remux false (the host's headroom says defer, vod-storage runSweep): no
 * rebuild now either, as while something records. The caller holds the VOD (claimLayout). → the check's status, or 'skipped'.
 */
async function layoutBeforeOffload(vod, { waitForIdle = false, remux = true } = {}) {
    if (!vod || vod.layout_checked_at || _layoutSkip.has(vod.id) || _layoutWaiting.has(vod.id) || _layoutLeft(vod)) return 'skipped';
    const local = require('./vod-storage').localPathForVod(vod);   // only the file here: a move never fetches one
    if (!local || !String(local).endsWith('.mp4') || !fs.existsSync(local)) return 'skipped';
    try {
        const r = await _checkLayout(vod, { claimed: true, remux: remux !== false && !_anyRecording() });
        return r.status === 'deferred' && waitForIdle ? 'wait' : r.status;
    } catch (e) { _layoutSkip.add(vod.id); console.warn(`[VOD-Health] layout: vod ${vod.id} not checked before its move: ${e.message}`); return 'error'; }
}

async function _tick() {
    if (_busy) return;
    _busy = true;
    try {
        const deep = !_anyRecording();     // full decode + recovery only while idle
        await _settleByteReplacements();
        await _scanPass(deep);
        if (deep) { await _cleanupPass(deep); await _masterSweep(); await _layoutSweep(); }
    } catch (e) {
        console.warn('[VOD-Health] tick error:', e.message);
    } finally {
        _busy = false;
    }
}

// One boot-time sweep for 0:00 ghost VODs that older failure paths marked
// ready+public (finalize crash fallbacks, killed processes). Rows with no
// media at all are deleted; short-but-nonempty ones are quarantined.
async function sweepJunkVods() {
    try {
        const fs = require('fs');
        const rows = await db.all(`SELECT id, file_path, file_size, duration_seconds FROM vods
            WHERE is_recording = 0 AND is_public = 1
              AND COALESCE(duration_seconds, 0) < 3
              AND COALESCE(file_size, 0) < 10000000
              AND (storage_provider IS NULL OR storage_provider = 'local')
              AND COALESCE(health_status, 'unknown') IN ('unknown', '')`);
        let deleted = 0, quarantined = 0, held = 0;
        const objects = require('../objects/model');
        for (const v of rows) {
            const hasFile = v.file_path && fs.existsSync(v.file_path) && (() => { try { return fs.statSync(v.file_path).size > 0; } catch { return false; } })();
            // A held row is never deleted (and its file never unlinked): it is left for its hold's owner.
            if (!hasFile && await objects.isHeldRow(await db.get('SELECT object_id FROM vods WHERE id = ?', [v.id]))) {
                console.log(`[VOD-Health] Junk sweep: vod ${v.id} has no media but is under a retention hold — not deleting`);
                held++;
                continue;
            }
            if (!hasFile) {
                try { if (v.file_path && fs.existsSync(v.file_path)) fs.unlinkSync(v.file_path); } catch { /* */ }
                await db.run('DELETE FROM vods WHERE id = ?', [v.id]);
                deleted++;
            } else {
                await objects.withObject('vod', v.id, async () => await db.run(`UPDATE vods SET health_status = 'needs_review', health_issues_json = ?, quarantined_at = datetime('now'), is_public = 0 WHERE id = ?`,
                    [JSON.stringify(['short_duration']), v.id]));
                quarantined++;
            }
        }
        if (deleted || quarantined || held) console.log(`[VOD-Health] Junk sweep: deleted ${deleted} empty VODs, quarantined ${quarantined} short ones${held ? `, kept ${held} under a retention hold` : ''}`);
    } catch (e) { console.warn('[VOD-Health] junk sweep error:', e.message); }
}

async function start() {
    if (_running) return;
    _running = true;
    await sweepJunkVods();
    // First pass shortly after boot (idle window), then on the interval.
    const first = setTimeout(() => { _tick().catch(() => {}); }, 90 * 1000);
    if (first.unref) first.unref();
    _timer = setInterval(() => { _tick().catch(() => {}); }, TICK_MS);
    if (_timer.unref) _timer.unref();
    console.log('[VOD] Health job started (scan + master-recovery + quarantine cleanup)');
}

function stop() {
    _running = false;
    if (_timer) { clearInterval(_timer); _timer = null; }
}

module.exports = { start, stop, layoutBeforeOffload, claimLayout, LAYOUT_MAX_TRIES, _tick, _scanOne, _masterSweep, _repairBackoff, _repairWaiting, _repairFailed, _layoutSweep, _checkLayout, _remuxVerified, _publishRepaired, _republishPass, _republishFromR2, _settleByteReplacements };
