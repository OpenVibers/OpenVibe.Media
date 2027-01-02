/**
 * OpenVibe.Media — what leaves B2 (the paid store) each UTC day, by purpose, held against its daily download cap.
 *
 * On 12-23 B2's daily cap was reached and nobody could say from what: only reads through the shield were logged. This
 * counts the reads Media makes itself, by the bytes that actually came through their stream: moves between stores and
 * restores to the disk, fetches to cut a clip, rebuilds (seeking, repair), copy checks, the shield's cache refresh, S3
 * reads and copies Media fetches to pass on, packed playback read through Media, a clip download's own remux reads,
 * packing, previews and drills.
 *
 *   add(provider, purpose, bytes, { reads, now })   count bytes read from a provider (only B2 is counted); the day is
 *                                                   the UTC day of `now`, so a flush after midnight keeps it there
 *   estimateJobRead(provider, purpose, size)    count a known source size for a processing job handed a remote source;
 *                                                   estimated, not measured ffmpeg range bytes.
 *   meter(provider, purpose, body)                  the same stream, counting each chunk as it passes (one read)
 *   await readResponse(provider, purpose, res)      a fetch Response's body as a Buffer, each chunk counted as it
 *                                                   arrives (one read): a body cut halfway throws, what came counted
 *   await flush({ spooled })                        add the counts kept in memory to media_b2_read_days (every 30 s and
 *                                                   at stop); on failure they are put back and the error is thrown.
 *                                                   The 30 s flush (spooled) also adds what scripts left in spoolDir()
 *   spool()                                         a script whose last flush failed keeps its counts on disk
 *   held()                                          the counts in memory, not written yet
 *   await report({ now, days })                     today against the cap, by purpose, and the last `days` days
 *
 * The cap is the storage_tier setting b2DailyReadCapGb (200 GB, decimal like B2's own). Not counted yet: viewers
 * through the shield (nginx fetches those slices), other presigned reads, and the small reads
 * listed in `not_counted_yet`. A script that reads B2 flushes before it exits and spools what it could not write
 * (scripts/r2-eviction-drill.js).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform, pipeline } = require('stream');
const db = require('../db/database');

const PURPOSES = {
    move: 'Moves between stores',
    clip: 'Fetched to cut a clip',
    rebuild: 'Rebuild for seeking or repair',
    verify: 'Copy checks',
    cache_refresh: 'Cache refresh',
    s3: 'S3 reads and copies',
    playback: 'Packed playback through Media',
    download: 'Clip downloads remuxed through Media',
    pack: 'Packing segments',
    thumbnail: 'Thumbnails (estimated source bytes)',
    preview: 'Previews and sprites',
    drill: 'Drills',
    other: 'Other',
};
const NOT_COUNTED_YET = ['Viewers through the shield (cache hit or miss)', 'Crawlers', 'Other presigned ffmpeg reads (cuts, unmetered probes); actual range bytes on estimated job reads',
    'Presigned links handed to viewers', 'Image orientation backfill and SVG art reads', 'Provider health probes', 'The H15 repair script'];
const GB = 1e9;
const DAY_MS = 86400000;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
let pending = new Map();   // day|purpose → { day, purpose, reads, bytes }
const BACKGROUND = new Set(['move', 'verify', 'pack', 'preview', 'rebuild', 'drill']);
let refusedDay = null;
let countsQueue = Promise.resolve();
const serialCounts = (fn) => {
    const work = countsQueue.then(fn);
    countsQueue = work.catch(() => {});
    return work;
};
function resetsAt(now = Date.now()) { return Date.parse(dayOf(now) + 'T00:00:00.000Z') + DAY_MS; }
function retrySeconds(now = Date.now()) { return Math.max(1, Math.ceil((resetsAt(now) - now) / 1000)); }
function waitError(now = Date.now()) {
    return Object.assign(new Error('Recording storage is resting until the next allowance window'), {
        code: 'media.storage_resting', deferred: true, retryAfterS: retrySeconds(now), retryAt: new Date(resetsAt(now)).toISOString(),
    });
}
function isDeferred(err) { return !!err && err.code === 'media.storage_resting' && err.deferred === true; }

/** Only a real refusal for today's allowance, not every 403 or failed request. Persist immediately for restarts. */
async function noteRefusal(provider, err, { now = Date.now() } = {}) {
    const status = Number(err?.$metadata?.httpStatusCode || err?.status || err?.statusCode);
    if (String(provider).toLowerCase() !== 'b2' || status !== 403 || !/cap[ _-]+exceeded/i.test(String(err?.message || err?.Message || ''))) return false;
    const day = dayOf(now);
    refusedDay = day;
    try { await db.run('INSERT INTO media_b2_read_refusals (day) VALUES (?) ON CONFLICT (day) DO NOTHING', [day]); }
    catch (err) { console.warn('[B2] could not persist daily read refusal:', err.message); }
    return true;
}

/** Read the error, not the object bytes, only on an explicit 403 from this provider. */
async function noteResponse(provider, res, opts = {}) {
    if (String(provider).toLowerCase() !== 'b2' || res?.status !== 403) return false;
    let message = '';
    try { message = typeof res.text === 'function' ? await res.text() : ''; } catch { /* no confirmed reason */ }
    return noteRefusal(provider, { status: 403, message }, opts);
}
async function capRefused({ now = Date.now() } = {}) {
    const day = dayOf(now);
    if (refusedDay === day) return true;
    const row = await db.get('SELECT day FROM media_b2_read_refusals WHERE day = ?', [day]);
    if (row) refusedDay = day;
    return !!row;
}
/** Foreground is never blocked by the reserved share. A failed count read cannot authorize background spending. */
async function room(purpose, { now = Date.now() } = {}) {
    if (!BACKGROUND.has(purpose)) return true;
    return serialCounts(async () => {
        try {
            if (await capRefused({ now })) return false;
            const cap = capBytes();
            if (!cap.bytes) return true;
            const day = dayOf(now);
            const row = await db.get('SELECT COALESCE(SUM(bytes), 0) AS bytes FROM media_b2_read_days WHERE day = ?', [day]);
            let bytes = Number(row?.bytes || 0);
            for (const b of pending.values()) if (b.day === day) bytes += b.bytes;
            return bytes < cap.bytes * cap.backgroundShare;
        } catch { return false; }
    });
}
async function requireRoom(provider, purpose, opts = {}) {
    if (String(provider).toLowerCase() === 'b2' && !await room(purpose, opts)) throw waitError(opts.now);
}
async function sendResting(res, { now = Date.now() } = {}) {
    const retry = retrySeconds(now), at = new Date(resetsAt(now)).toISOString();
    res.set({ 'Retry-After': String(retry), 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    return res.status(503).json({ error: 'This older recording is resting', code: 'media.storage_resting', retry_at: at, retry_after_seconds: retry });
}

function add(provider, purpose, bytes, { reads = 1, now = Date.now() } = {}) {
    if (String(provider || '').toLowerCase() !== 'b2') return;
    const p = Object.prototype.hasOwnProperty.call(PURPOSES, purpose) ? purpose : 'other';
    const day = dayOf(now);
    const k = `${day}|${p}`;
    const b = pending.get(k) || { day, purpose: p, reads: 0, bytes: 0 };
    b.reads += Math.max(0, Math.round(Number(reads) || 0));
    b.bytes += Math.max(0, Math.round(Number(bytes) || 0));
    pending.set(k, b);
}

/** A conservative source-size estimate, counted once per job run, not each ffmpeg range or probe. Callers book it
 * immediately before ffmpeg/ffprobe first reads the source, after the checks that can still refuse the run (disk room,
 * quota: jobs/derive.js bookRead), so a refused or deferred attempt adds nothing to the day.
 * An unknown size is not evidence of bytes read. Ordinary resolutions and other stores remain uncounted.
 */
function estimateJobRead(provider, purpose, size) {
    if (!['thumbnail', 'preview', 'rebuild'].includes(purpose)) return;
    const bytes = Number(size);
    if (Number.isSafeInteger(bytes) && bytes > 0) add(provider, purpose, bytes);
}

/** A pass-through of `body` that counts what it reads; errors and destroy() reach the source (pipeline). */
function meter(provider, purpose, body) {
    if (String(provider || '').toLowerCase() !== 'b2' || !body || typeof body.pipe !== 'function') return body;
    add(provider, purpose, 0);
    const counter = new Transform({
        transform(chunk, _enc, cb) { add(provider, purpose, chunk.length, { reads: 0 }); cb(null, chunk); },
    });
    pipeline(body, counter, () => { /* the consumer sees the error on `counter` */ });
    return counter;
}

/**
 * Read a fetch Response's body whole, counting each chunk from B2 as it arrives: a body cut halfway (the provider
 * dropped it, a timeout, the viewer left) throws, and the bytes that came before are already counted. One read.
 */
async function readResponse(provider, purpose, res) {
    const counted = String(provider || '').toLowerCase() === 'b2';
    if (counted) add(provider, purpose, 0);
    const parts = [];
    let n = 0;
    if (!res) return Buffer.alloc(0);
    if (!res.body || typeof res.body[Symbol.asyncIterator] !== 'function') {
        // No stream to read (an empty answer, or a Response-like with only arrayBuffer()): counted once it is whole.
        const whole = typeof res.arrayBuffer === 'function' ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
        if (counted) add(provider, purpose, whole.length, { reads: 0 });
        return whole;
    }
    for await (const chunk of res.body) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        parts.push(b);
        n += b.length;
        if (counted) add(provider, purpose, b.length, { reads: 0 });
    }
    return Buffer.concat(parts, n);
}

const upsert = (b) => db.run(`INSERT INTO media_b2_read_days (day, purpose, reads, bytes, updated_at) VALUES (?, ?, ?, ?, now())
    ON CONFLICT (day, purpose) DO UPDATE SET reads = media_b2_read_days.reads + excluded.reads,
    bytes = media_b2_read_days.bytes + excluded.bytes, updated_at = now()`, [b.day, b.purpose, b.reads, b.bytes]);

/**
 * Write the counts kept in memory; with { spooled: true } (the service's timer) also the files scripts left in
 * spoolDir(), each under its own UTC days and named in media_b2_read_spools in the same transaction (added once).
 */
function flush(opts = {}) { return serialCounts(() => flushCounts(opts)); }
async function flushCounts({ spooled = false } = {}) {
    const files = spooled ? readSpool() : [];
    if (!pending.size && !files.length) return 0;
    const batch = [...pending.values()];
    pending = new Map();
    let n = batch.length;
    try {
        await db.getDb().tx(async () => {
            for (const b of batch) await upsert(b);
            for (const f of files) {
                const claimed = await db.get('INSERT INTO media_b2_read_spools (name) VALUES (?) ON CONFLICT (name) DO NOTHING RETURNING name', [f.name]);
                if (!claimed) continue;   // added before (the file outlived its commit)
                for (const b of f.batch) await upsert(b);
                n += f.batch.length;
            }
        });
    } catch (err) {
        for (const b of batch) {
            const k = `${b.day}|${b.purpose}`;
            const t = pending.get(k) || { day: b.day, purpose: b.purpose, reads: 0, bytes: 0 };
            t.reads += b.reads; t.bytes += b.bytes;
            pending.set(k, t);
        }
        throw err;   // the spool files stay for the next try
    }
    for (const f of files) {
        try { fs.unlinkSync(f.file); } catch (err) { if (err.code !== 'ENOENT') console.warn(`[B2] read counts spool ${f.name}: ${err.message}`); }
    }
    return n;
}

function spoolDir() { return path.join(require('../config').dataDir, 'b2-reads'); }
const SPOOL_NAME = /^\d{4}-\d{2}-\d{2}-\d+-[0-9a-f]{12}\.json$/;
const count = (v) => (Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null);

/**
 * Keep the counts in memory on disk, for a script about to exit whose write failed: the service's next flush adds
 * them under their own days. Returns the file (null when there was nothing). The whole file is written and synced
 * before it gets its name and the counts are cleared: a short write is continued, a write that makes no progress
 * throws, and any failure removes the partial file and keeps the counts in memory.
 */
function spool() {
    if (!pending.size) return null;
    const batch = [...pending.values()];
    const dir = spoolDir();
    fs.mkdirSync(dir, { recursive: true });
    const name = `${dayOf(Date.now())}-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`;
    const tmp = path.join(dir, `.${name}.tmp`);
    const buf = Buffer.from(JSON.stringify({ version: 1, batch }), 'utf8');
    try {
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
            for (let off = 0; off < buf.length;) {
                const n = fs.writeSync(fd, buf, off, buf.length - off, off);
                if (!(n > 0)) throw new Error(`short write: ${off} of ${buf.length} bytes`);
                off += n;
            }
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, path.join(dir, name));
    } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* not there, or left for a person: a dot file the flush never reads */ }
        throw err;
    }
    pending = new Map();
    return path.join(dir, name);
}

/**
 * The spool files with their valid rows. A file that cannot be read now (a filesystem error) stays where it is for
 * the next flush; only content that is not a spool (not JSON, or no batch list) is set aside as .bad, said, never
 * counted.
 */
function readSpool() {
    const dir = spoolDir();
    let names;
    try { names = fs.readdirSync(dir); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
    const out = [];
    for (const name of names.filter((x) => SPOOL_NAME.test(x)).sort()) {
        const file = path.join(dir, name);
        let text;
        try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
            if (err.code !== 'ENOENT') console.warn(`[B2] read counts spool ${name} could not be read, kept for the next flush: ${err.message}`);
            continue;
        }
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = null; }
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.batch)) {
            console.warn(`[B2] read counts spool ${name} is not a spool file, set aside`);
            try { fs.renameSync(file, `${file}.bad`); } catch { /* left for a person */ }
            continue;
        }
        const batch = [];
        for (const b of parsed.batch) {
            const reads = count(b && b.reads); const bytes = count(b && b.bytes);
            if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.day)) || reads === null || bytes === null) continue;
            batch.push({ day: String(b.day), purpose: Object.prototype.hasOwnProperty.call(PURPOSES, b.purpose) ? b.purpose : 'other', reads, bytes });
        }
        out.push({ name, file, batch });
    }
    return out;
}

function capBytes() {
    const vs = require('../vod/vod-storage');
    const settings = vs.getSettings(), gb = Number(settings.b2DailyReadCapGb);
    const share = Number(settings.b2BackgroundShare);
    return { bytes: gb > 0 ? Math.round(gb * GB) : null, source: vs.settingSource('b2DailyReadCapGb'),
        backgroundShare: Number.isFinite(share) && share >= 0 && share <= 1 ? share : 0.4 };
}

/** Today against the cap and the last `days` UTC days (newest first, empty days as 0). A failed query throws. */
function report(opts = {}) { return serialCounts(() => reportCounts(opts)); }
async function reportCounts({ now = Date.now(), days = 14 } = {}) {
    const n = Math.min(Math.max(parseInt(days, 10) || 14, 1), 60);
    const list = Array.from({ length: n }, (_, i) => dayOf(now - i * DAY_MS));
    const exists = await db.get("SELECT 1 AS x FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'media_b2_read_days'");
    const cap = capBytes();
    if (!exists) return { available: false, cap_bytes: cap.bytes, cap_source: cap.source, note: 'Not counted on this database yet.' };
    const rows = await db.all('SELECT day, purpose, reads, bytes FROM media_b2_read_days WHERE day >= ? AND day <= ?', [list[n - 1], list[0]]);
    // What this process counted and has not written yet belongs in the answer too.
    for (const b of pending.values()) if (b.day >= list[n - 1] && b.day <= list[0]) rows.push(b);
    const byDay = new Map(list.map((d) => [d, { day: d, reads: 0, bytes: 0, by_purpose: {} }]));
    for (const r of rows) {
        const d = byDay.get(String(r.day));
        if (!d) continue;
        const p = d.by_purpose[r.purpose] || (d.by_purpose[r.purpose] = { reads: 0, bytes: 0 });
        p.reads += Number(r.reads); p.bytes += Number(r.bytes);
        d.reads += Number(r.reads); d.bytes += Number(r.bytes);
    }
    const today = byDay.get(list[0]);
    const midnight = resetsAt(now);
    const refused = await capRefused({ now });
    return {
        available: true,
        provider: 'b2',
        cap_bytes: cap.bytes,
        cap_source: cap.source,
        background_share: cap.backgroundShare,
        cap_refused: refused,
        background_paused: refused || !!cap.bytes && today.bytes >= cap.bytes * cap.backgroundShare,
        today: {
            day: today.day, reads: today.reads, bytes: today.bytes,
            share: cap.bytes ? today.bytes / cap.bytes : null,
            resets_at: new Date(midnight).toISOString(),
            by_purpose: Object.entries(today.by_purpose).map(([purpose, v]) => ({ purpose, label: PURPOSES[purpose] || purpose, ...v }))
                .sort((a, b) => b.bytes - a.bytes || a.purpose.localeCompare(b.purpose)),
        },
        days: [...byDay.values()],
        purposes: PURPOSES,
        not_counted_yet: NOT_COUNTED_YET,
        note: 'Service-wide: B2\'s cap is the account\'s, not one tenant\'s. Stream reads count bytes received; thumbnail, preview and rebuild job estimates use the known source size instead of measured ffmpeg ranges.',
    };
}

/** The counts kept in memory, not written yet (copies). */
function held() { return [...pending.values()].map((b) => ({ ...b })); }

function _reset() { pending = new Map(); refusedDay = null; }

module.exports = { BACKGROUND, add, estimateJobRead, meter, readResponse, flush, spool, spoolDir, held, report, dayOf, PURPOSES, NOT_COUNTED_YET, room, requireRoom, noteRefusal, noteResponse, capRefused, waitError, isDeferred, sendResting, resetsAt, retrySeconds, _reset };
