'use strict';

/**
 * On-demand frame evidence for completed Media video objects (plan-frames §3, docs/frames.md):
 *
 *   GET /v1/frames/:objectId?at_ms=N          media.frames-at-result@1, actual frame metadata
 *   GET /v1/frames/:objectId/image?at_ms=N[&format=webp|jpeg|avif]   the frame bytes
 *   GET /v1/frames/:objectId/assets/:leaf     a cached, same-object image asset
 *
 * A frame is rebuilt at the requested elapsed object millisecond from the object's current source (VOD, clip or
 * native video), encoded as WebP q72 at most 640 px, cached under OBJECTS_PATH/.frames by canonical object and
 * current source generation, and re-authorized on every metadata/image/asset read. Eligible raster still images
 * share the same pipeline with one sample at elapsed zero (no fabricated duration). WebP is the default; JPEG and
 * AVIF are encoded and cached as separate format variants of the same authorized frame. Clips and recordings keep
 * their source policy. Concurrent requests for the same frame share one probe/extract; global work, memory and disk
 * cache bounds keep the on-demand path predictable. Active timeline recordings are deferred to the live timeline
 * frame route.
 */
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('../db/database');
const model = require('../objects/model');
const access = require('../timelines/access');
const derive = require('../jobs/derive');
const config = require('../config');
const sharp = require('sharp');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const LEAF = /^f[a-f0-9]{12}-[a-f0-9]{32}\.(?:webp|jpg|avif)$/;
const INDEX_FILE = '.frames-index.json';
const INDEX_VERSION = 1;
const MAX_INDEX_ENTRIES = 4096;
const STILL_MIME = /^image\/(?:png|jpe?g|webp|avif|gif|bmp|tiff?)$/;
const MAX_AT_MS = 9007199254740991;
const MAX_STRIP_WINDOW_MS = 4 * 3600 * 1000;
const STRIP_BASELINE_MS = 5000;
const STRIP_DEFAULT_LIMIT = 30;
const STRIP_MAX_LIMIT = 60;
const STRIP_BUDGET_MS = 15000;
// With strip pending on, cold rebuilds stop this long (at most a quarter of the budget) before the deadline so the
// finished frames can be rechecked and answered as pending instead of being thrown away.
const STRIP_FINISH_RESERVE_MS = 2000;
const STRIP_RETRY_AFTER_S = 2;
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 30;
const SEARCH_MAX_ATTEMPTS = 60;
// Bound the marker window a search may inspect/load/sort: the query is index-ordered with LIMIT max+1, so SQL work
// is O(max) and deep pages never OFFSET/sort the full marker window; more markers than this fail closed with 503.
const SEARCH_MAX_MARKERS = 1000;
const SEARCH_BUDGET_MS = 15000;
const SEARCH_MAX_WINDOW_MS = 24 * 3600 * 1000;
const SEARCH_CURSOR = /^fs2\.([0-9a-z]{1,12})\.([0-9]{1,40})\.([a-f0-9]{16})$/;
const SEARCH_FIELDS = new Set(['from_ms', 'to_ms', 'query', 'limit', 'cursor']);
const BATCH_FIELDS = new Set(['times_ms', 'crop', 'width', 'format']);
const KEEP_FIELDS = new Set(['at_ms', 'crop', 'width']);
const MAX_PREVIEW_DISTANCE_MS = 30000;
const MAX_MEMORY_ENTRIES = 64;
const MAX_MEMORY_BYTES = 32 * 1024 * 1024;
const MAX_PROBE_ENTRIES = 128;
const MAX_WORKERS = 2;
// One frame is decoded and scaled on one thread. Left to itself ffmpeg starts a decoder thread per CPU it can see (up to
// 16) plus a filter thread per CPU, and frame threading decodes pictures past the one asked for. Where a CPU quota is
// smaller than the CPUs the machine shows (a systemd scope or container), those threads fight over the quota and one
// frame takes about twice as long. The work stays bounded by MAX_WORKERS ffmpeg processes of one thread each.
const SINGLE_FRAME_THREADS = Object.freeze(['-threads', '1', '-filter_threads', '1']);
const MAX_QUEUE = 32;
const MAX_DISK_BYTES = 256 * 1024 * 1024;
const MAX_DISK_ENTRIES = 4096;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Lower-cased Unicode letter/number tokens used by the local marker-evidence index. */
function searchTokens(value) {
    return [...new Set(String(value || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
}
function searchDigest(objectId, fromMs, toMs, query, revision) {
    return sha256([String(objectId), String(fromMs), String(toMs), String(query), String(revision)].join('\n')).slice(0, 16);
}

function normalizeFormat(raw) {
    if (raw == null) return 'webp';
    if (typeof raw !== 'string') return null;
    const f = raw.trim().toLowerCase();
    if (f === 'webp') return 'webp';
    if (f === 'jpeg' || f === 'jpg') return 'jpeg';
    if (f === 'avif') return 'avif';
    return null;
}
// A frame's shape: the default (the whole picture inside 640 px, as before) or a crop of fractions x,y,w,h (at most 4
// decimals) and/or a longest edge of 160..1920 px. A shaped frame is never upscaled: the width is the smaller of the
// one asked for and the crop's real pixels. The shape key is part of every cache key and of the asset leaf hash.
const FRACTION = /^(?:0(?:\.[0-9]{1,4})?|1(?:\.0{1,4})?|0?\.[0-9]{1,4})$/;
const DEFAULT_SHAPE = Object.freeze({ crop: null, width: 640, key: '' });
function frameShape({ crop, width } = {}) {
    let c = null, w = 640;
    if (crop !== undefined && crop !== null) {
        const parts = typeof crop === 'string' ? crop.split(',')
            : typeof crop === 'object' && !Array.isArray(crop) && Object.keys(crop).every((k) => 'xywh'.includes(k) && k.length === 1)
                ? ['x', 'y', 'w', 'h'].map((k) => (typeof crop[k] === 'number' ? String(crop[k]) : null)) : [];
        const n = parts.length === 4 && parts.every((v) => typeof v === 'string' && FRACTION.test(v)) ? parts.map((v) => Math.round(Number(v) * 1e4)) : null;
        if (!n || n[2] < 1 || n[3] < 1 || n[0] + n[2] > 1e4 || n[1] + n[3] > 1e4) {
            throw invalid('crop must be x,y,w,h fractions from 0 to 1 (at most 4 decimals) with w and h above 0, inside the picture');
        }
        if (n.join() !== '0,0,10000,10000') c = n;
    }
    if (width !== undefined && width !== null) {
        const v = typeof width === 'string' && /^[0-9]{1,4}$/.test(width) ? Number(width) : width;
        if (!Number.isInteger(v) || v < 160 || v > 1920) throw invalid('width must be an integer from 160 to 1920');
        w = v;
    }
    return c || w !== 640 ? { crop: c, width: w, key: `c${c ? c.join('.') : 'full'}w${w}` } : DEFAULT_SHAPE;
}
function shapeFilter(shape) {
    if (!shape.key) return 'scale=640:640:force_original_aspect_ratio=decrease';
    const f = (n) => (n / 1e4).toFixed(4), c = shape.crop, b = shape.width;
    const crop = c ? `crop='max(1,trunc(iw*${f(c[2])}))':'max(1,trunc(ih*${f(c[3])}))':'trunc(iw*${f(c[0])})':'trunc(ih*${f(c[1])})',` : '';
    return `${crop}scale='min(${b},iw)':'min(${b},ih)':force_original_aspect_ratio=decrease`;
}
const shapedKey = (format, shape) => (shape && shape.key ? `${format}|${shape.key}` : format);
const MIME_OF = { webp: 'image/webp', jpeg: 'image/jpeg', avif: 'image/avif' };
const EXT_OF = { webp: 'webp', jpeg: 'jpg', avif: 'avif' };

function frameError(status, code, detail) {
    return Object.assign(new Error(detail), { status, code });
}
const notFound = (detail = 'Frame not found') => frameError(404, 'resource.not_found', detail);
const notAvailable = (detail = 'No frame is available at that time') => frameError(404, 'frames.not_available', detail);
const vodGone = (detail = 'The source video is gone and no retained frame exists') => frameError(410, 'frames.vod_gone', detail);
const invalid = (detail = 'at_ms must be a nonnegative integer') => frameError(400, 'frames.invalid_request', detail);
const busy = (detail = 'The frame rebuild queue is busy; retry shortly') => frameError(429, 'frames.busy', detail);
// Not an error to the caller: an authorized rebuild still running after the answer wait (pendingAfterMs) keeps going in
// the background, and the route answers 202 frames.pending with Retry-After so a client can tell it from failed work.
const pending = (retryAfterS) => Object.assign(frameError(202, 'frames.pending', 'The frame is still being built; retry shortly'),
    { retryAfterS });

function within(root, candidate) {
    const a = path.resolve(root), b = path.resolve(candidate);
    const rel = path.relative(a, b);
    return !!rel && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) && rel !== '..';
}

function isVideoObject(obj) {
    if (!obj || obj.lifecycle_status !== 'ready') return false;
    if (['vod', 'clip', 'video'].includes(obj.kind)) return true;
    return String(obj.mime_type || '').toLowerCase().startsWith('video/');
}

function isStillImage(obj) {
    return !!obj && obj.lifecycle_status === 'ready' && STILL_MIME.test(String(obj.mime_type || '').toLowerCase());
}

function isFrameObject(obj) {
    return isVideoObject(obj) || isStillImage(obj);
}

// What may have sound peaks: a frame object, or a ready audio object (an uploaded file, attachment or asset).
function isSoundObject(obj) {
    return isFrameObject(obj) || (!!obj && obj.lifecycle_status === 'ready' && /^audio\//.test(String(obj.mime_type || '').toLowerCase()));
}

const removeTreeDefault = (dir) => fs.rm(dir, { recursive: true, force: true });

function createFrameService({ database = db, objectAccess = access, deriveJobs = derive, config: cfg = config, maxDiskBytes = MAX_DISK_BYTES, maxDiskEntries = MAX_DISK_ENTRIES, stripBudgetMs = STRIP_BUDGET_MS, stripPending, searchBudgetMs = SEARCH_BUDGET_MS, searchMaxMarkers = SEARCH_MAX_MARKERS, removeTree = removeTreeDefault, pendingAfterMs = (cfg.frames && cfg.frames.pendingAfterMs) || 0 } = {}) {
    const pendingMs = Number.isFinite(pendingAfterMs) && pendingAfterMs > 0 ? Math.floor(pendingAfterMs) : 0;
    const building = new Map();   // flight -> { promise, abandoned }: a queued-or-running build a pending read joined
    // flight -> { err, until }: a build that failed after a reader was answered 202 keeps its error for the next read
    // (once, within the work deadline), so a client that follows Retry-After learns of the failure instead of starting
    // another build and being told "pending" again for as long as the source keeps failing.
    const failedBuilds = new Map();
    const root = () => path.join(path.resolve(cfg.objects.path), '.frames');
    const stripPendingOn = stripPending === undefined ? !!(cfg.frames && cfg.frames.stripPending === true) : stripPending === true;
    // Removal fence (sweepRemoved): an object's epoch is raised, under the disk lock, when its frames are erased
    // because it is deleted or has no row. Every authorized object carries the epoch read before its row was read; a
    // cache write (asset, retained index, memory) whose epoch is no longer current is a retired result and is refused,
    // so work that was pending at removal can never recreate the cache of a removed object.
    const fences = new Map();        // object id -> removal epoch
    const fencedAt = new WeakMap();  // authorized object row -> the epoch read before that row was read
    const pendingWriters = new Map();   // object id -> { app, n }: frame work in flight (swept even with no folder yet)
    const epochOf = (obj) => (fencedAt.has(obj) ? fencedAt.get(obj) : (fences.get(String(obj.id)) || 0));
    const retired = (obj, epoch) => (fences.get(String(obj.id)) || 0) !== epoch;
    const pinnedDisk = new Map();   // batch-emitted strip frames kept from later prune writes before the response
    const memory = new Map();   // object|at|generation -> { bytes, width, height, leaf }
    let memoryBytes = 0;
    const inflight = new Map();
    const probes = new Map();   // object|generation -> Promise<{ maxMs }>
    const queue = [];
    let active = 0;
    let diskState = null;
    let diskLock = Promise.resolve();

    function pump() {
        while (active < MAX_WORKERS && queue.length) {
            const job = queue.shift();
            if (job.timer) { clearTimeout(job.timer); job.timer = 0; }
            if (job.cancelled) continue;
            if (job.deadline && Date.now() >= job.deadline) {
                job.cancelled = true;
                job.reject(Object.assign(frameError(503, 'frames.unavailable', 'Frame work did not start within its deadline'), { notStarted: true }));
                continue;
            }
            job.started = true;
            active++;
            Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => { active--; pump(); });
        }
    }
    function limited(fn, { timeoutMs = 0, deadline = 0 } = {}) {
        return new Promise((resolve, reject) => {
            if (queue.length >= MAX_QUEUE) return reject(busy());
            const job = { fn, resolve, reject, timer: 0, started: false, cancelled: false,
                deadline: Number.isFinite(deadline) && deadline > 0 ? deadline : 0 };
            if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
                job.timer = setTimeout(() => {
                    job.timer = 0;
                    if (job.started || job.cancelled) return;
                    job.cancelled = true;
                    const at = queue.indexOf(job);
                    if (at >= 0) queue.splice(at, 1);
                    reject(Object.assign(frameError(503, 'frames.unavailable', 'Frame work did not start within its deadline'), { notStarted: true }));
                }, timeoutMs);
                if (job.timer.unref) job.timer.unref();
            }
            queue.push(job);
            pump();
        });
    }
    /** Bound a shared wait (a coalesced rebuild or probe) by this caller's deadline. */
    function timedWait(promise, timeoutMs, detail) {
        const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;
        return new Promise((resolve, reject) => {
            let done = false;
            const timer = setTimeout(() => {
                if (done) return;
                done = true;
                reject(frameError(503, 'frames.unavailable', detail || 'Frame work timed out'));
            }, ms);
            if (timer.unref) timer.unref();
            Promise.resolve(promise).then((value) => {
                if (done) return;
                done = true; clearTimeout(timer); resolve(value);
            }, (err) => {
                if (done) return;
                done = true; clearTimeout(timer); reject(err);
            });
        });
    }

    async function scanDisk() {
        const out = [];
        const walk = async (dir) => {
            let entries;
            try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
            for (const entry of entries) {
                if (entry.name === '.work') continue;
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) await walk(full);
                else if (entry.isFile() && LEAF.test(entry.name)) {
                    try { const st = await fs.stat(full); out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs }); } catch { /* gone */ }
                }
            }
        };
        await walk(root());
        return { files: out, bytes: out.reduce((n, f) => n + f.size, 0) };
    }
    function withDiskLock(fn) {
        const prev = diskLock;
        let release;
        diskLock = new Promise((resolve) => { release = resolve; });
        return prev.then(fn).finally(release);
    }
    async function pruneDiskLocked(keepPath = null) {
        const current = await scanDisk();
        if (current.bytes <= maxDiskBytes && current.files.length <= maxDiskEntries) { diskState = { bytes: current.bytes, entries: current.files.length }; return; }
        const list = current.files.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        let bytes = current.bytes, entries = current.files.length;
        for (const file of list) {
            if (bytes <= maxDiskBytes && entries <= maxDiskEntries) break;
            if (keepPath && file.path === keepPath) continue;
            if ((pinnedDisk.get(file.path) || 0) > 0) continue;
            try { await fs.unlink(file.path); bytes -= file.size; entries--; } catch { /* raced */ }
        }
        diskState = { bytes, entries };
    }
    async function noteDiskFileLocked(file, size) {
        if (!diskState) {
            const current = await scanDisk();
            await pruneDiskLocked(file);
            if (!diskState) diskState = { bytes: current.bytes, entries: current.files.length };
            return;
        }
        diskState.bytes += size;
        diskState.entries += 1;
        if (diskState.bytes > maxDiskBytes || diskState.entries > maxDiskEntries) await pruneDiskLocked(file);
    }
    function pinDisk(files) {
        for (const file of files) pinnedDisk.set(file, (pinnedDisk.get(file) || 0) + 1);
    }
    function unpinDisk(files) {
        for (const file of files) {
            const n = (pinnedDisk.get(file) || 0) - 1;
            if (n > 0) pinnedDisk.set(file, n); else pinnedDisk.delete(file);
        }
    }

    function remember(key, got) {
        if (memory.has(key)) { memoryBytes -= memory.get(key).bytes.length; memory.delete(key); }
        if (got.bytes.length > MAX_MEMORY_BYTES) return;
        while (memory.size >= MAX_MEMORY_ENTRIES || (memory.size && memoryBytes + got.bytes.length > MAX_MEMORY_BYTES)) {
            const old = memory.keys().next().value;
            memoryBytes -= memory.get(old).bytes.length;
            memory.delete(old);
        }
        memory.set(key, got);
        memoryBytes += got.bytes.length;
    }
    function memoryHit(key) {
        if (!memory.has(key)) return null;
        const hit = memory.get(key);
        memory.delete(key); memory.set(key, hit);
        return hit;
    }
    function dropMemory(key) {
        if (!memory.has(key)) return;
        memoryBytes -= memory.get(key).bytes.length;
        memory.delete(key);
    }
    function assetPresent(obj, leaf) {
        const file = framePath(obj.app_id, obj.id, leaf);
        return within(root(), file) && fsSync.existsSync(file);
    }

    // Durable per-object index of the frames already built: elapsed time + format -> the retained asset's leaf and
    // dimensions. It keeps an exact cached frame addressable (metadata and image routes) after its source disappears
    // or the process restarts; a source that is present always wins and rebuilds under its current generation.
    function indexPath(obj) {
        const file = path.join(root(), String(obj.app_id), String(obj.id), INDEX_FILE);
        return within(root(), file) ? file : null;
    }
    async function readIndex(obj) {
        const file = indexPath(obj);
        if (!file) return {};
        try {
            const data = JSON.parse(await fs.readFile(file, 'utf8'));
            if (!data || data.version !== INDEX_VERSION || !data.frames || typeof data.frames !== 'object' || Array.isArray(data.frames)) return {};
            return { ...data.frames };
        } catch { return {}; }
    }
    async function writeIndex(obj, frames) {
        const file = indexPath(obj);
        if (!file) return;
        const tmp = file + '.' + crypto.randomUUID() + '.tmp';
        try {
            await fs.writeFile(tmp, JSON.stringify({ version: INDEX_VERSION, frames }), { mode: 0o600, flag: 'wx' });
            await fs.rename(tmp, file);
        } finally {
            await fs.unlink(tmp).catch(() => {});
        }
    }
    async function recordRetained(obj, atMs, format, got, epoch = epochOf(obj), shape = DEFAULT_SHAPE) {
        const file = indexPath(obj);
        if (!file) return;
        try {
            await withDiskLock(async () => {
                if (retired(obj, epoch)) return;   // removed meanwhile: a retired result recreates nothing
                await fs.mkdir(path.dirname(file), { recursive: true });
                const frames = await readIndex(obj);
                frames[`${atMs}|${shapedKey(format, shape)}`] = { leaf: got.leaf, width: got.width, height: got.height };
                const keys = Object.keys(frames);
                if (keys.length > MAX_INDEX_ENTRIES) {
                    for (const k of keys.slice(0, keys.length - MAX_INDEX_ENTRIES)) delete frames[k];
                }
                await writeIndex(obj, frames);
            });
        } catch { /* retained index is a convenience; the frame itself was already served and written */ }
    }
    async function retainedFrame(obj, atMs, format, shape = DEFAULT_SHAPE) {
        const entry = (await readIndex(obj))[`${atMs}|${shapedKey(format, shape)}`];
        if (!entry || typeof entry !== 'object') return null;
        const leaf = String(entry.leaf || '');
        const width = Number(entry.width), height = Number(entry.height);
        if (!LEAF.test(leaf) || mimeOfLeaf(leaf) !== MIME_OF[format]
            || !Number.isInteger(width) || width < 1 || width > shape.width
            || !Number.isInteger(height) || height < 1 || height > shape.width) return null;
        if (!assetPresent(obj, leaf)) return null;
        return { leaf, width, height };
    }

    async function sourcePolicy(object, principal, visited = new Set()) {
        if (!object || visited.size >= 4 || visited.has(object.id)) throw notFound();
        const seen = new Set(visited).add(object.id);
        const sources = [];
        if (require('../vod/recordings').isRecording(object)) {
            const parts = await database.all('SELECT v.object_id, v.visibility FROM media_recording_parts p LEFT JOIN vods v ON v.id = p.vod_id AND v.app_id = ? WHERE p.recording_object_id = ? ORDER BY p.seq',
                [object.app_id, object.id]);
            if (!parts.length || parts.length > 200) throw notFound();
            sources.push(...parts);
        }
        if (object.kind === 'clip') {
            const ancestry = await database.all("SELECT to_object_id AS object_id FROM media_relationships WHERE from_object_id = ? AND relation = 'clip_of' LIMIT 2", [object.id]);
            if (ancestry.length > 1 || (model.parseJson(object.metadata, {}).utc_clip === true && !ancestry.length)) throw notFound();
            sources.push(...ancestry);
        }
        for (const p of sources) {
            const src = await model.getObject(p.object_id);
            if (!src || (p.visibility === 'private' && !objectAccess.owns(src, principal)) ||
                !await objectAccess.allow({ object: src, principal, role: 'source', forObject: object })) throw notFound();
            await sourcePolicy(src, principal, seen);
        }
    }

    async function authorize(objectId, principal) {
        return authorizeAs(objectId, principal, isFrameObject, false);
    }

    // The frame rules for a sound (server/sounds/peaks.js): a ready audio object qualifies too, and a lookup that
    // fails is unknown state (503), never "missing", so a waveform reader retries instead of dropping the sound.
    async function authorizeSound(objectId, principal) {
        return authorizeAs(objectId, principal, isSoundObject, true);
    }

    async function authorizeAs(objectId, principal, eligible, failedLookupUnavailable) {
        if (!OBJECT.test(String(objectId || ''))) throw notFound();
        const epoch = fences.get(String(objectId)) || 0;   // read before the row: a later removal retires this result
        let obj;
        try { obj = await objectAccess.objectFor(objectId, principal); } catch (err) {
            if (failedLookupUnavailable && !(err && err.status === 404)) throw frameError(503, 'sounds.unavailable', 'The sound could not be checked');
            throw notFound();
        }
        if (!obj || !eligible(obj) || await database.isSandboxTenant?.(obj.app_id)) throw notFound();
        await sourcePolicy(obj, principal);
        // A row instance shared by two requests keeps the older (stricter) epoch.
        if (obj && typeof obj === 'object') fencedAt.set(obj, fencedAt.has(obj) ? Math.min(fencedAt.get(obj), epoch) : epoch);
        return obj;
    }

    async function isActiveRecordingId(objectId) {
        const id = String(objectId || '');
        if (!OBJECT.test(id)) return false;
        let row;
        try {
            row = await database.get(`SELECT 1 AS active FROM media_recordings WHERE object_id = ? AND state = 'open'
                UNION ALL
                SELECT 1 AS active FROM media_recording_parts p JOIN media_recordings r ON r.object_id = p.recording_object_id
                    JOIN vods v ON v.id = p.vod_id WHERE v.object_id = ? AND r.state = 'open' LIMIT 1`, [id, id]);
        } catch {
            // A failed active-state lookup is unknown, not closed: withhold cold output rather than risk dead URLs.
            throw frameError(503, 'frames.unavailable', 'Recording state could not be verified');
        }
        return !!row;
    }
    async function isActiveRecording(obj) {
        return !!obj && await isActiveRecordingId(obj.id);
    }

    async function sourceGeneration(obj, source) {
        let stamp = '';
        if (source && !source.remote) {
            try { const st = await fs.stat(source.input); stamp = `${st.size}:${Math.round(st.mtimeMs)}`; } catch { /* resolved below */ }
        }
        let version = null;
        try { version = deriveJobs.fileVersion ? await deriveJobs.fileVersion(obj) : null; } catch { /* */ }
        const identity = source ? (source.remote ? String(source.input).replace(/[?#].*$/, '') : String(source.input)) : '';
        return sha256([obj.id, obj.app_id, obj.content_hash || '', version || '', identity, stamp].join('|'));
    }

    function framePath(appId, objectId, leaf) {
        return path.join(root(), String(appId), String(objectId), leaf);
    }

    function mimeOfLeaf(leaf) {
        if (leaf.endsWith('.jpg')) return MIME_OF.jpeg;
        if (leaf.endsWith('.avif')) return MIME_OF.avif;
        return MIME_OF.webp;
    }

    function frameResult(obj, atMs, width, height, leaf) {
        const still = isStillImage(obj);
        return {
            object_id: obj.id,
            at_ms: atMs,
            frame: {
                id: leaf.replace(/\.[^.]+$/, ''),
                at_ms: atMs,
                width,
                height,
                mime: mimeOfLeaf(leaf),
                url: `/v1/frames/${obj.id}/assets/${leaf}`,
                score: null,
                reasons: still ? ['base'] : ['rebuilt'],
                source: still ? 'sampled' : 'vod_rebuilt',
            },
        };
    }

    async function probeOnce(obj, source, generation, timeoutMs = 30000) {
        const key = `${obj.id}|${generation}`;
        if (probes.has(key)) {
            const hit = probes.get(key);
            probes.delete(key); probes.set(key, hit);
            return await timedWait(hit, timeoutMs, 'The source video could not be probed within the deadline');
        }
        const work = (async () => {
            let info;
            try { info = await deriveJobs.probeStreams(source, { timeoutMs }); }
            catch { throw frameError(503, 'frames.unavailable', 'The source video could not be probed'); }
            if (!info || !info.video) throw notAvailable('The source has no video stream');
            const md = model.parseJson(obj.metadata, {});
            // Use the video stream's own duration: the container/audio track may run longer than any picture.
            const videoDuration = Number(info.video && info.video.duration);
            const duration = videoDuration > 0 ? videoDuration : (Number(info.duration) || Number(md.duration_seconds) || 0);
            if (!(duration > 0)) throw notAvailable('The source has no known duration');
            return { maxMs: Math.round(duration * 1000) };
        })();
        probes.set(key, work);
        work.catch(() => { if (probes.get(key) === work) probes.delete(key); });
        while (probes.size > MAX_PROBE_ENTRIES) {
            const oldest = probes.keys().next().value;
            if (oldest === key) break;
            probes.delete(oldest);
        }
        return await work;   // own probe work: the worker slot stays held until it really stops
    }

    async function extract(obj, atMs, source, generation, format = 'webp', timeoutMs = 30000, epoch = epochOf(obj), shape = DEFAULT_SHAPE) {
        const dir = path.join(root(), '.work');
        await fs.mkdir(dir, { recursive: true });
        const tmp = path.join(dir, `frame-${crypto.randomUUID()}.png`);
        const still = isStillImage(obj);
        try {
            const r = await deriveJobs.ffmpeg(['-y', '-nostdin', '-v', 'error', ...SINGLE_FRAME_THREADS, ...deriveJobs.inputArgs(source),
                ...(still ? [] : ['-ss', (atMs / 1000).toFixed(3)]), '-i', source.input, '-frames:v', '1', '-an', '-sn', '-dn',
                '-vf', shapeFilter(shape), '-f', 'image2', '-c:v', 'png', tmp,
            ], { timeoutMs });
            const made = r.ok ? deriveJobs.existing(tmp) : null;
            const madeSize = made ? fsSync.statSync(tmp).size : 0;
            if (!r.ok || !made || madeSize <= 0) {
                // A successful seek past the last video picture (for example a longer audio track, or a file with no
                // stream duration tag) writes no image: that is no frame at this time, not a decode failure. Keep the
                // strip's earlier prefix; genuine decoder/ffmpeg failures stay 503 frames.unavailable.
                if (r.ok) throw notAvailable('The source has no video picture at that time');
                const noVideo = /matches no streams|0:v:0|Invalid data found/i.test(String(r.stderr || ''));
                // A run killed by its deadline is marked, so a strip sharing it can tell cut-short work from failed work.
                throw noVideo ? notAvailable('The source has no decodable video picture')
                    : Object.assign(frameError(503, 'frames.unavailable', 'Frame extraction failed'), { timedOut: /\[timed out\]/.test(String(r.stderr || '')) });
            }
            const png = await fs.readFile(tmp);
            const meta = await sharp(png, { limitInputPixels: shape.width * shape.width }).metadata().catch(() => null);
            if (!meta || !meta.width || !meta.height) throw frameError(503, 'frames.unavailable', 'Frame encoding failed');
            const image = sharp(png, { limitInputPixels: shape.width * shape.width });
            const bytes = format === 'jpeg' ? await image.jpeg({ quality: 82, progressive: true }).toBuffer()
                : format === 'avif' ? await image.avif({ quality: 50, effort: 4 }).toBuffer()
                    : await image.webp({ quality: 72 }).toBuffer();
            const digest = shape.key ? sha256(Buffer.concat([Buffer.from(`${shape.key}\n`), bytes])) : sha256(bytes);
            const leaf = `f${generation.slice(0, 12)}-${digest.slice(0, 32)}.${EXT_OF[format] || 'webp'}`;
            const dest = framePath(obj.app_id, obj.id, leaf);
            if (!within(root(), dest)) throw frameError(503, 'frames.unavailable', 'Frame cache path is invalid');
            if (!fsSync.existsSync(dest)) {
                // Staged in .work, then linked into the object's folder under the disk lock, only while this result's
                // removal epoch is current: a removal sweep and this write are ordered, never interleaved.
                const tmpDest = path.join(dir, `asset-${crypto.randomUUID()}.tmp`);
                try {
                    await fs.writeFile(tmpDest, bytes, { mode: 0o640, flag: 'wx' });
                    await withDiskLock(async () => {
                        if (retired(obj, epoch)) throw notFound();
                        await fs.mkdir(path.dirname(dest), { recursive: true });
                        if (fsSync.existsSync(dest)) return;
                        try { await fs.rename(tmpDest, dest); }
                        catch { if (!fsSync.existsSync(dest)) throw frameError(503, 'frames.unavailable', 'Frame cache write failed'); }
                        await noteDiskFileLocked(dest, bytes.length);
                    });
                } finally { await fs.unlink(tmpDest).catch(() => {}); }
            }
            return { bytes, width: Number(meta.width), height: Number(meta.height), leaf };
        } finally {
            await fs.unlink(tmp).catch(() => {});
        }
    }

    function memoryLookup(obj, atMs, generation, format = 'webp', shape = DEFAULT_SHAPE) {
        const key = `${obj.id}|${atMs}|${generation}|${shapedKey(format, shape)}`;
        const hit = memoryHit(key);
        if (!hit) return null;
        // A disk-cache prune may have removed the asset while the in-memory copy was still present: only reuse it
        // when the exact cached file still exists, otherwise rebuild and re-link it.
        if (assetPresent(obj, hit.leaf)) return hit;
        dropMemory(key);
        return null;
    }

    async function frameNow(obj, atMs, source, generation, format = 'webp', { timeoutMs = 30000, deadline: hardDeadline = 0, shape = DEFAULT_SHAPE } = {}) {
        const key = `${obj.id}|${atMs}|${generation}|${shapedKey(format, shape)}`;
        const hit = memoryLookup(obj, atMs, generation, format, shape);
        if (hit) return hit;
        const epoch = epochOf(obj);
        if (retired(obj, epoch)) throw notFound();
        const flight = `${key}|${epoch}`;   // work from before a removal is never shared with work after it
        if (inflight.has(flight)) return await timedWait(inflight.get(flight), timeoutMs, 'Frame rebuild did not finish within the work deadline');
        const deadline = Number.isFinite(hardDeadline) && hardDeadline > 0 ? hardDeadline : Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000);
        const left = () => Math.max(1, deadline - Date.now());
        const work = (async () => {
            if (hardDeadline && Date.now() >= hardDeadline) throw frameError(503, 'frames.unavailable', 'Frame work did not start within its deadline');
            // Probe and extraction share one deadline and happen once per coalesced miss; the cache is consulted before
            // any probe. Own work is awaited directly so the worker slot stays occupied until it really stops.
            if (!isStillImage(obj)) {
                const { maxMs } = await probeOnce(obj, source, generation, left());
                if (atMs >= maxMs) throw notAvailable('at_ms is outside the playable duration');
            }
            const got = await extract(obj, atMs, source, generation, format, left(), epoch, shape);
            if (retired(obj, epoch)) throw notFound();
            remember(key, got);
            await recordRetained(obj, atMs, format, got, epoch, shape);
            if (retired(obj, epoch)) throw notFound();
            return got;
        })();
        const id = String(obj.id);
        const writer = pendingWriters.get(id) || { app: String(obj.app_id), n: 0 };
        writer.n++;
        pendingWriters.set(id, writer);
        inflight.set(flight, work);
        work.finally(() => {
            if (inflight.get(flight) === work) inflight.delete(flight);
            if (--writer.n <= 0 && pendingWriters.get(id) === writer) pendingWriters.delete(id);
        }).catch(() => {});
        return await work;
    }

    async function buildFrame(obj, atMs, source, generation, format = 'webp', timeoutMs = 30000, deadline = 0, shape = DEFAULT_SHAPE, answerPending = false) {
        // A warm frame is served before taking a worker slot; only a miss waits in the bounded rebuild queue.
        const hit = memoryLookup(obj, atMs, generation, format, shape);
        if (hit) return hit;
        const flight = `${obj.id}|${atMs}|${generation}|${shapedKey(format, shape)}|${epochOf(obj)}`;
        // Pending mode, only for a caller that can answer 202 (the single-frame HTTP routes; search and the MCP tools
        // keep waiting, and strips have their own budget and MEDIA_FRAMES_STRIP_PENDING): the caller waits at most
        // pendingMs (shorter than the work deadline); the build keeps its own deadline and slot, and a retry joins the
        // same queued or running build instead of queueing another.
        if (answerPending && pendingMs && pendingMs < timeoutMs) {
            const failed = failedBuilds.get(flight);
            if (failed) {
                failedBuilds.delete(flight);
                if (Date.now() < failed.until) throw failed.err;
            }
            let entry = building.get(flight);
            if (!entry) {
                const promise = inflight.get(flight)
                    || limited(() => frameNow(obj, atMs, source, generation, format, { timeoutMs, deadline, shape }), { timeoutMs, deadline });
                const own = { promise, abandoned: false };
                entry = own;
                building.set(flight, own);
                promise.then(() => {}, (err) => {
                    if (!own.abandoned) return;
                    failedBuilds.delete(flight);
                    failedBuilds.set(flight, { err, until: Date.now() + timeoutMs });
                    while (failedBuilds.size > MAX_PROBE_ENTRIES) failedBuilds.delete(failedBuilds.keys().next().value);
                }).finally(() => { if (building.get(flight) === own) building.delete(flight); });
            }
            return await answerOrPending(entry, pendingMs);
        }
        if (inflight.has(flight)) return await timedWait(inflight.get(flight), timeoutMs, 'Frame rebuild did not finish within the work deadline');
        return await limited(() => frameNow(obj, atMs, source, generation, format, { timeoutMs, deadline, shape }), { timeoutMs, deadline });
    }

    function answerOrPending(entry, waitMs) {
        return new Promise((resolve, reject) => {
            let done = false;
            const timer = setTimeout(() => {
                if (done) return;
                done = true;
                entry.abandoned = true;   // its outcome now belongs to the next read
                reject(pending(Math.max(1, Math.ceil(waitMs / 1000))));
            }, waitMs);
            if (timer.unref) timer.unref();
            entry.promise.then((value) => { if (!done) { done = true; clearTimeout(timer); resolve(value); } },
                (err) => { if (!done) { done = true; clearTimeout(timer); reject(err); } });
        });
    }

    // resolveSource returns null only when the source is confirmed absent; a rejection (database, placement or
    // storage-provider failure) is unknown state, not absence, and must stay a retryable 503 rather than activating
    // the retained-frame fallback and serving stale bytes.
    async function resolveSourceForFrame(obj) {
        try {
            return await deriveJobs.resolveSource(obj);
        } catch {
            throw frameError(503, 'frames.unavailable', 'The frame source could not be verified');
        }
    }

    async function recheckAfterBuild(objectId, principal, generation) {
        const obj = await authorize(objectId, principal);
        const source = await resolveSourceForFrame(obj);
        if (!source) throw vodGone();
        const currentGeneration = await sourceGeneration(obj, source);
        if (currentGeneration !== generation) throw notAvailable('The source changed while the frame was being built');
        // Recheck open state after the final awaited reads: a recording reopened in that window must not get URLs.
        if (await isActiveRecordingId(objectId)) return null;
        return obj;
    }

    // A pending answer is sent after the answer wait, so the object may have been made private, deleted or reopened as
    // a recording meanwhile: check access and open state again right before it, as a finished build is rechecked
    // before its URL or bytes. Missing/denied stay 404 and an open recording goes to the live handler. Other errors
    // pass through unchanged.
    async function recheckBeforePending(objectId, principal, err) {
        if (!err || err.status !== 202) throw err;
        await authorize(objectId, principal);
        if (await isActiveRecordingId(objectId)) return { active: true };
        throw err;
    }

    async function frameAt(objectId, atMs, principal, { format, crop, width, pending: answerPending = false } = {}) {
        if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs > MAX_AT_MS) throw invalid();
        const fmt = normalizeFormat(format);
        if (!fmt) throw invalid('format must be webp, jpeg or avif');
        // media.frames-at-result@1 describes frames of at most 640 px; larger shapes are served by /image and /batch.
        const shape = frameShape({ crop, width });
        if (shape.width > 640) throw invalid('width above 640 is served by the image and batch routes');
        // Authorize first; active state is never disclosed before access is confirmed. Active recordings stay with the
        // live timeline/DVR frame handler: the cold path must not advertise leaves the live handler cannot serve.
        let authorized = await authorize(objectId, principal);
        if (isStillImage(authorized) && atMs !== 0) throw notAvailable('A still image has one frame at elapsed 0');
        if (await isActiveRecordingId(objectId)) return { active: true };
        let source = await resolveSourceForFrame(authorized);
        if (!source) {
            const retained = await retainedFrame(authorized, atMs, fmt, shape);
            if (!retained) throw vodGone();
            const current = await authorize(objectId, principal);
            if (await isActiveRecordingId(current.id)) return { active: true };
            // A source restored while the retained index/asset was read must win: rebuild instead of returning stale
            // retained metadata under the old address.
            source = await resolveSourceForFrame(current);
            if (!source) return frameResult(current, atMs, retained.width, retained.height, retained.leaf);
            authorized = current;
        }
        const generation = await sourceGeneration(authorized, source);
        let got;
        try { got = await buildFrame(authorized, atMs, source, generation, fmt, 30000, 0, shape, answerPending === true); }
        catch (err) { return await recheckBeforePending(objectId, principal, err); }
        const current = await recheckAfterBuild(objectId, principal, generation);
        if (!current) return { active: true };
        return frameResult(current, atMs, got.width, got.height, got.leaf);
    }

    async function frameImage(objectId, atMs, principal, { format, crop, width, pending: answerPending = false } = {}) {
        if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs > MAX_AT_MS) throw invalid();
        const fmt = normalizeFormat(format);
        if (!fmt) throw invalid('format must be webp, jpeg or avif');
        const shape = frameShape({ crop, width });
        let authorized = await authorize(objectId, principal);
        if (isStillImage(authorized) && atMs !== 0) throw notAvailable('A still image has one frame at elapsed 0');
        if (await isActiveRecordingId(objectId)) return { active: true };   // live image handler serves this route
        let source = await resolveSourceForFrame(authorized);
        if (!source) {
            const retained = await retainedFrame(authorized, atMs, fmt, shape);
            if (!retained) throw vodGone();
            let bytes;
            try { bytes = await fs.readFile(framePath(authorized.app_id, authorized.id, retained.leaf)); }
            catch { throw vodGone(); }
            const current = await authorize(objectId, principal);
            if (await isActiveRecordingId(current.id)) return { active: true };
            // The source may have come back while the retained bytes were read; a present source wins and rebuilds.
            source = await resolveSourceForFrame(current);
            if (!source) return { bytes, mime: mimeOfLeaf(retained.leaf) };
            authorized = current;
        }
        const generation = await sourceGeneration(authorized, source);
        let got;
        try { got = await buildFrame(authorized, atMs, source, generation, fmt, 30000, 0, shape, answerPending === true); }
        catch (err) { return await recheckBeforePending(objectId, principal, err); }
        if (!await recheckAfterBuild(objectId, principal, generation)) return { active: true };
        return { bytes: got.bytes, mime: mimeOfLeaf(got.leaf) };
    }

    async function frameAsset(objectId, leaf, principal) {
        if (!OBJECT.test(String(objectId || ''))) throw notFound();
        if (!LEAF.test(String(leaf || ''))) throw notFound();
        const obj = await authorize(objectId, principal);
        if (await isActiveRecordingId(objectId)) return { active: true };   // live asset handler serves this route
        const source = await resolveSourceForFrame(obj);
        if (source) {
            const generation = await sourceGeneration(obj, source);
            if (!leaf.startsWith(`f${generation.slice(0, 12)}-`)) throw notFound();
        }
        const file = framePath(obj.app_id, obj.id, leaf);
        if (!within(root(), file)) throw notFound();
        let bytes;
        try { bytes = await fs.readFile(file); }
        catch {
            if (!source) throw vodGone();
            throw notFound();
        }
        // A slow retained read still rechecks current access and the source generation before returning bytes.
        const current = await authorize(objectId, principal);
        const sourceNow = await resolveSourceForFrame(current);
        if (sourceNow) {
            const generationNow = await sourceGeneration(current, sourceNow);
            if (!leaf.startsWith(`f${generationNow.slice(0, 12)}-`)) throw notFound();
        }
        // Final awaited read: if the recording reopened meanwhile, let the live handler own the request.
        if (await isActiveRecording(current)) return { active: true };
        return { bytes, mime: mimeOfLeaf(leaf) };
    }

    /**
     * Deterministic thinned frames in the half-open elapsed window [fromMs, toMs), returned as the same
     * media.frames-preview@1 metadata as a timeline snapshot: frames rebuilt on demand (or reused from the frame
     * cache) at a bounded 5 s-baseline cadence, never more than limit frames. The window is at most four hours and
     * never reaches across the object's verified playable duration; missing windows stay 404 frames.not_available.
     */
    function makePinBatch() {
        const files = [];
        let released = false;
        let handedOff = false;
        const batch = {
            pin(file) { pinDisk([file]); files.push(file); },
            get handedOff() { return handedOff; },
            release() {
                if (released) return;
                released = true;
                unpinDisk(files);
            },
            releaseIfNotHandedOff() { if (!handedOff) batch.release(); },
            handoff(result) {
                Object.defineProperty(result, 'release', { value: () => batch.release(), enumerable: false });
                handedOff = true;
            },
        };
        return batch;
    }

    /**
     * A strip that runs out of its work budget is pending, not failed, when the caller asks for it (the HTTP route)
     * and MEDIA_FRAMES_STRIP_PENDING is on: the answer then carries the frames it finished as a ready subwindow
     * [from_ms, first unbuilt sample), or a status-only pending strip when none finished, marked with a
     * non-enumerable `pending` retry hint. Off, or for other callers (MCP tools), it stays 503 frames.unavailable.
     */
    async function frameStrip(objectId, fromMs, toMs, principal, { limit = STRIP_DEFAULT_LIMIT, pending = false } = {}) {
        const pendingMode = stripPendingOn && pending === true;
        try {
            return await buildStrip(objectId, fromMs, toMs, principal, limit, pendingMode);
        } catch (err) {
            if (pendingMode && err && typeof err.stripPending === 'function') return await err.stripPending();
            throw err;
        }
    }

    function markPending(result) {
        Object.defineProperty(result, 'pending', { value: { retry_after_s: STRIP_RETRY_AFTER_S }, enumerable: false });
        return result;
    }

    async function buildStrip(objectId, fromMs, toMs, principal, limit, pendingMode) {
        if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs > MAX_AT_MS || toMs <= fromMs) {
            throw invalid('from_ms and to_ms must be increasing nonnegative safe integers');
        }
        if (toMs - fromMs > MAX_STRIP_WINDOW_MS) throw invalid('strip window must be at most four hours');
        if (!Number.isInteger(limit) || limit < 1 || limit > STRIP_MAX_LIMIT) throw invalid(`limit must be 1..${STRIP_MAX_LIMIT}`);
        // One deadline covers the whole strip request from entry: preflight, warm path and cold rebuilds.
        const deadline = Date.now() + stripBudgetMs;
        const left = () => Math.max(1, deadline - Date.now());
        // Pending mode stops cold rebuilds early enough to recheck and answer the finished frames before the deadline.
        const buildBy = pendingMode ? deadline - Math.min(STRIP_FINISH_RESERVE_MS, Math.floor(stripBudgetMs / 4)) : deadline;
        const buildLeft = () => Math.max(1, buildBy - Date.now());
        const outOfTime = () => Date.now() + 25 >= buildBy;
        let authorized = null;
        const budgetFailure = () => frameError(503, 'frames.unavailable', 'Frame strip could not be rebuilt within the work budget');
        // A status-only pending strip has no URL, but it names the object: access is checked again right before it is
        // answered (withdrawn or deleted while the strip waited: 404 like a missing id), and it is never answered for an
        // object removed meanwhile. A recheck that fails or does not answer within the budget is unknown, not pending.
        const pendingOnly = async () => {
            let current;
            try {
                current = await timedWait(authorize(objectId, principal), left(), 'Frame strip could not be verified within the work budget');
            } catch (err) {
                if (err && (err.status === 403 || err.status === 404)) throw err;
                throw budgetFailure();
            }
            if (retired(authorized, epochOf(authorized))) throw notFound();
            return markPending({ object_id: current.id, from_ms: fromMs, to_ms: toMs, frames: { status: 'pending' } });
        };
        // A budget error is only made after authorization; in pending mode frameStrip turns it into pendingOnly().
        const budgetError = () => Object.assign(budgetFailure(), pendingMode ? { stripPending: pendingOnly } : {});
        // Authorize before any active-state decision. Active recordings stay unavailable on the cold path until the
        // live frame handler can serve the exact URLs this route would emit.
        authorized = await timedWait(authorize(objectId, principal), left(), 'Frame strip could not be verified within the work budget');
        const still = isStillImage(authorized);
        if (still && fromMs > 0) throw notAvailable('The strip window has no frame inside the playable duration');
        if (await timedWait(isActiveRecordingId(objectId), left(), 'Frame strip could not verify recording state within the work budget')) return { active: true };
        const source = await timedWait(resolveSourceForFrame(authorized), left(), 'Frame strip could not resolve its source within the work budget');
        if (!source) throw vodGone();
        const generation = await timedWait(sourceGeneration(authorized, source), left(), 'Frame strip could not verify its source within the work budget');
        const step = Math.max(STRIP_BASELINE_MS, Math.ceil((toMs - fromMs) / limit));
        const timesFor = (maxMs) => {
            if (still) return fromMs === 0 ? [0] : [];
            const out = [];
            for (let at = fromMs; at < toMs && out.length < limit; at += step) if (at < maxMs) out.push(at);
            return out;
        };

        async function finishStrip(batch, emitted, cutAt = null) {
            // Confirm every advertised asset still exists while pinned; never advertise a dead URL.
            for (const item of emitted) {
                if (!assetPresent(authorized, item.leaf)) throw frameError(503, 'frames.unavailable', 'An emitted frame is no longer available');
            }
            const current = await recheckAfterBuild(objectId, principal, generation);
            if (!current) return { active: true };
            if (Date.now() >= deadline) throw budgetError();
            const result = {
                object_id: current.id,
                from_ms: fromMs,
                // A pending strip names only the subwindow its finished frames cover: up to the first unbuilt sample.
                to_ms: cutAt == null ? toMs : cutAt,
                frames: {
                    status: 'ready',
                    max_distance_ms: Math.min(MAX_PREVIEW_DISTANCE_MS, Math.max(1000, step)),
                    sheets: [],
                    recent: emitted.map((x) => ({ at_ms: x.at_ms, url: `/v1/frames/${current.id}/assets/${x.leaf}` })),
                    frame_url_template: `/v1/frames/${current.id}/image?at_ms={at_ms}`,
                },
            };
            // Keep this attempt's emitted batch pinned until the real asset route has written the response.
            batch.handoff(result);
            return cutAt == null ? result : markPending(result);
        }

        // An all-warm strip is served without entering the cold rebuild queue. The probe must already be cached for the
        // cadence to be known without doing cold worker work; a cold probe still runs inside the worker slot below.
        const probeKey = `${authorized.id}|${generation}`;
        if (still || probes.has(probeKey)) {
            const warmBatch = makePinBatch();
            let warmAbandoned = false;
            let warmWork = null;
            try {
                const maxMs = still ? Infinity : (await probeOnce(authorized, source, generation, left())).maxMs;
                const times = timesFor(maxMs);
                const hits = [];
                let warm = times.length > 0;
                for (const at of times) {
                    const got = memoryLookup(authorized, at, generation, 'webp');
                    if (!got) { warm = false; break; }
                    const file = framePath(authorized.app_id, authorized.id, got.leaf);
                    warmBatch.pin(file);
                    hits.push({ at_ms: at, leaf: got.leaf, url: `/v1/frames/${authorized.id}/assets/${got.leaf}` });
                }
                if (warm && hits.length === times.length) {
                    warmWork = finishStrip(warmBatch, hits);
                    const result = await new Promise((resolve, reject) => {
                        let settled = false;
                        const timer = setTimeout(() => {
                            if (settled) return;
                            settled = true;
                            warmAbandoned = true;
                            reject(budgetError());
                        }, Math.max(1, deadline - Date.now()));
                        if (timer.unref) timer.unref();
                        Promise.resolve(warmWork).then((value) => {
                            if (settled) return;
                            settled = true; clearTimeout(timer); resolve(value);
                        }, (err) => {
                            if (settled) return;
                            settled = true; clearTimeout(timer); reject(err);
                        });
                    });
                    return result;
                }
            } catch (err) {
                // A definitive denial (revoked access, gone source or changed generation) from the warm recheck is
                // final; never send it through the cold rebuild queue.
                if (err && (err.status === 403 || err.status === 404 || err.status === 410)) throw err;
                if (warmAbandoned || Date.now() >= deadline || (err && err.code === 'frames.unavailable' && /work budget/.test(String(err.message || '')))) throw budgetError();
                /* cold work below decides the answer within the same deadline */
            } finally {
                if (warmAbandoned && warmWork) {
                    warmWork.then(() => warmBatch.release(), () => warmBatch.release());
                } else {
                    warmBatch.releaseIfNotHandedOff();
                }
            }
        }
        if (Date.now() >= deadline) throw budgetError();

        // Each cold attempt owns its pins. The limited slot stays occupied until the real work settles, while the
        // caller is answered within the deadline; if it abandons, the batch releases when the work eventually stops.
        const batch = makePinBatch();
        const work = limited(async () => {
            // In pending mode a cold probe also stops at the build deadline, so a probe that outran it leaves time for the
            // access recheck of the status-only pending answer (off, buildLeft() is the whole budget as before).
            let probed = null;
            if (!still) {
                try { probed = await probeOnce(authorized, source, generation, buildLeft()); } catch (err) {
                    if (pendingMode && err && err.status === 503 && outOfTime()) throw budgetError();
                    throw err;
                }
            }
            const times = still ? [0] : timesFor(probed.maxMs);
            if (!times.length) throw notAvailable('The strip window has no frame inside the playable duration');
            const emitted = [];
            let cutAt = null;
            for (const at of times) {
                if (Date.now() >= buildBy) {
                    if (pendingMode && emitted.length) { cutAt = at; break; }
                    throw budgetError();
                }
                try {
                    const got = await frameNow(authorized, at, source, generation, 'webp', { timeoutMs: buildLeft() });
                    const file = framePath(authorized.app_id, authorized.id, got.leaf);
                    batch.pin(file);
                    emitted.push({ at_ms: at, leaf: got.leaf, url: `/v1/frames/${authorized.id}/assets/${got.leaf}` });
                } catch (err) {
                    // Only a later timestamp with no decodable picture (for example a longer audio track) keeps the
                    // already valid prefix; timeouts and failed work are reported instead of calling it ready.
                    if (err && err.code === 'frames.not_available' && emitted.length) break;
                    // In pending mode a rebuild cut short by this strip's build deadline, or a shared rebuild killed by
                    // its owner's deadline, keeps the finished frames as pending; other failed work stays 503.
                    if (pendingMode && err && err.status === 503 && (err.timedOut === true || outOfTime())) {
                        if (!emitted.length) throw budgetError();
                        cutAt = at;
                        break;
                    }
                    throw err;
                }
            }
            if (!emitted.length) throw budgetError();
            return await finishStrip(batch, emitted, cutAt);
        }, { timeoutMs: Math.max(1, buildBy - Date.now()) })
            // A strip still queued when its build time ran out is pending (in pending mode), not failed.
            .catch((err) => { throw pendingMode && err && err.notStarted ? budgetError() : err; });

        let callerAbandoned = false;
        const caller = new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                callerAbandoned = true;
                reject(budgetError());
            }, Math.max(1, deadline - Date.now()));
            if (timer.unref) timer.unref();
            Promise.resolve(work).then((value) => {
                if (settled) return;
                settled = true; clearTimeout(timer); resolve(value);
            }, (err) => {
                if (settled) return;
                settled = true; clearTimeout(timer); reject(err);
            });
        });
        work.then(() => { if (callerAbandoned) batch.release(); }, () => { if (callerAbandoned) batch.release(); });
        try {
            return await caller;
        } finally {
            if (!callerAbandoned) batch.releaseIfNotHandedOff();
        }
    }

    /**
     * Search the retained timeline-marker evidence of one completed object in a half-open elapsed window against
     * the local marker index (index_model timeline-markers@1). The index covers stored markers only, so coverage is
     * partial; each verified match carries the rebuilt frame metadata at that marker's elapsed time. Matches are
     * bounded to 30 per page with an access-bound cursor tied to the object, window and query.
     */
    async function frameSearch(objectId, request, principal) {
        const deadline = Date.now() + (Number.isFinite(searchBudgetMs) && searchBudgetMs > 0 ? searchBudgetMs : SEARCH_BUDGET_MS);
        const left = () => Math.max(1, deadline - Date.now());
        const budgetError = () => frameError(503, 'frames.unavailable', 'Frame search could not be completed within the work budget');
        if (!request || typeof request !== 'object' || Array.isArray(request)) throw invalid('search needs a JSON object body');
        if (Object.keys(request).some((k) => !SEARCH_FIELDS.has(k))) throw invalid('search body has an unexpected field');
        const fromMs = request.from_ms, toMs = request.to_ms;
        if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs > MAX_AT_MS || toMs <= fromMs) {
            throw invalid('from_ms and to_ms must be increasing nonnegative safe integers');
        }
        if (toMs - fromMs > SEARCH_MAX_WINDOW_MS) throw invalid('search window must be at most 24 hours');
        if (typeof request.query !== 'string') throw invalid('query must be a string of 1 to 400 characters');
        const query = request.query;
        const queryLength = Array.from(query).length;
        if (queryLength < 1 || queryLength > 400) throw invalid('query must be a string of 1 to 400 characters');
        let limit = SEARCH_DEFAULT_LIMIT;
        if (request.limit !== undefined) {
            if (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > SEARCH_MAX_LIMIT) {
                throw invalid(`limit must be an integer from 1 to ${SEARCH_MAX_LIMIT}`);
            }
            limit = request.limit;
        }
        let cursorOffset = null, cursorRevision = null, cursorDigest = null;
        if (request.cursor !== undefined) {
            if (typeof request.cursor !== 'string' || request.cursor.length < 8 || request.cursor.length > 512 || !/^[A-Za-z0-9._~-]+$/.test(request.cursor)) {
                throw invalid('cursor must be an opaque search cursor from a previous page');
            }
            const m = SEARCH_CURSOR.exec(request.cursor);
            if (!m) throw invalid('cursor must be an opaque search cursor from a previous page');
            cursorOffset = parseInt(m[1], 36);
            cursorRevision = m[2];
            cursorDigest = m[3];
            if (!Number.isSafeInteger(cursorOffset) || cursorOffset < 0 || !/^[0-9]+$/.test(cursorRevision)) {
                throw invalid('cursor does not belong to this search');
            }
        }
        const maxMarkers = Number.isInteger(searchMaxMarkers) && searchMaxMarkers > 0 ? searchMaxMarkers : SEARCH_MAX_MARKERS;
        const readSnapshot = async () => {
            const raw = typeof database.getDb === 'function' ? database.getDb() : null;
            const read = async () => {
                // The head row lock (FOR SHARE) keeps marker writes from committing between the revision read and
                // the marker rows read, so a page and its index revision describe one consistent snapshot. Validate a
                // cursor against that revision before any marker query runs.
                const head = await database.get('SELECT revision FROM media_utc_timelines WHERE object_id = ? FOR SHARE', [objectId]);
                const revKey = head ? String(head.revision) : '0';
                if (cursorOffset !== null) {
                    const expectedDigest = searchDigest(objectId, fromMs, toMs, query, revKey);
                    if (cursorRevision !== revKey || cursorDigest !== expectedDigest) {
                        throw invalid('cursor is stale; start the search again after the marker index changed');
                    }
                }
                if (!head) return { head: null, rows: [] };
                // Index-ordered bounded page: at most maxMarkers rows (+1 probe) are read/sorted, with no OFFSET over
                // the window. Over-cap marker windows fail closed instead of loading/sorting an unbounded set.
                const rows = await database.all(
                    'SELECT marker_id, at_ms, kind FROM media_timeline_markers WHERE object_id = ? AND at_ms >= ? AND at_ms < ? ORDER BY at_ms, marker_id LIMIT ?',
                    [objectId, fromMs, toMs, maxMarkers + 1]);
                if (rows.length > maxMarkers) {
                    throw frameError(503, 'frames.unavailable', 'The marker window has too many markers to search; narrow from_ms/to_ms');
                }
                return { head, rows };
            };
            if (raw && typeof raw.tx === 'function') return await raw.tx(read);
            return await read();
        };
        // Authorize first; active recordings stay with the live timeline handler and are never disclosed before access.
        const authorized = await timedWait(authorize(objectId, principal), left(), budgetError().message);
        if (await timedWait(isActiveRecordingId(objectId), left(), budgetError().message)) return { active: true };
        const snapshot = await timedWait(readSnapshot(), left(), budgetError().message);
        const head = snapshot.head;
        if (!head) {
            const current = await timedWait(authorize(objectId, principal), left(), budgetError().message);
            if (await timedWait(isActiveRecordingId(current.id), left(), budgetError().message)) return { active: true };
            return {
                object_id: current.id, from_ms: fromMs, to_ms: toMs,
                index_model: 'timeline-markers@1', index_revision: 'tl_0', coverage: 'none',
                matches: [], next_cursor: null,
            };
        }
        const revKey = String(head.revision);
        const digest = searchDigest(objectId, fromMs, toMs, query, revKey);
        // Preserve the original explicit case folding (searchTokens) and JS ID tie order (UTF-16 code-unit `<`/`>`),
        // independent of the database's LOWER/COLLATE behaviour; the bounded marker set is small enough to sort here.
        const qTokens = searchTokens(query);
        const candidates = [];
        if (qTokens.length) {
            for (const row of snapshot.rows) {
                const atMs = Number(row.at_ms);
                if (!Number.isSafeInteger(atMs) || atMs < fromMs || atMs >= toMs) continue;
                const markerTokens = searchTokens(`${row.marker_id} ${row.kind}`);
                if (!markerTokens.length) continue;
                let matched = 0;
                for (const qt of qTokens) if (markerTokens.some((mt) => mt === qt || mt.includes(qt))) matched++;
                if (!matched) continue;
                candidates.push({
                    id: String(row.marker_id), at_ms: atMs,
                    similarity: Math.round((matched / qTokens.length) * 1000) / 1000,
                });
            }
        }
        candidates.sort((a, b) => b.similarity - a.similarity || a.at_ms - b.at_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const source = await timedWait(resolveSourceForFrame(authorized), left(), budgetError().message);
        if (!source) throw vodGone();
        const generation = await timedWait(sourceGeneration(authorized, source), left(), budgetError().message);
        const batch = makePinBatch();
        try {
            const matches = [];
            let index = cursorOffset === null ? 0 : cursorOffset;
            let attempts = 0;
            while (index < candidates.length && matches.length < limit && attempts < SEARCH_MAX_ATTEMPTS) {
                if (Date.now() >= deadline) throw budgetError();
                const c = candidates[index++];
                attempts++;
                // A still image has exactly one sample at elapsed zero; a later marker has no frame to return.
                if (isStillImage(authorized) && c.at_ms !== 0) continue;
                let got;
                try {
                    got = await timedWait(buildFrame(authorized, c.at_ms, source, generation, 'webp', left(), deadline), left(), budgetError().message);
                } catch (err) {
                    if (err && err.status === 404 && (err.code === 'frames.not_available' || err.code === 'frames.vod_gone')) continue;
                    throw err;
                }
                const leaf = got.leaf;
                const file = framePath(authorized.app_id, authorized.id, leaf);
                batch.pin(file);
                matches.push({ frame: frameResult(authorized, c.at_ms, got.width, got.height, leaf).frame, similarity: c.similarity });
            }
            // Confirm every advertised asset still exists while pinned; never return a dead or mixed-generation URL.
            for (const match of matches) {
                const leaf = String(match.frame.url || '').split('/').pop();
                if (!assetPresent(authorized, leaf)) throw frameError(503, 'frames.unavailable', 'An emitted frame is no longer available');
            }
            const current = await timedWait(recheckAfterBuild(objectId, principal, generation), left(), budgetError().message);
            if (!current) return { active: true };
            const nextCursor = index < candidates.length ? `fs2.${index.toString(36)}.${revKey}.${digest}` : null;
            const result = {
                object_id: current.id, from_ms: fromMs, to_ms: toMs,
                index_model: 'timeline-markers@1', index_revision: `tl_${Number(head.revision) || 0}`,
                coverage: 'partial', matches, next_cursor: nextCursor,
            };
            batch.handoff(result);
            return result;
        } finally {
            if (!batch.handedOff) batch.release();
        }
    }

    /**
     * Frames at up to 60 chosen elapsed times with one shape (crop/width) and format, from the same cache and inside
     * the strip's work budget (15 s). Times with no picture are listed in missing_ms; the answer keeps its assets
     * pinned until the response is written, and access and the source generation are rechecked at the end.
     */
    async function frameBatch(objectId, request, principal) {
        if (!request || typeof request !== 'object' || Array.isArray(request)) throw invalid('batch needs a JSON object body');
        if (Object.keys(request).some((k) => !BATCH_FIELDS.has(k))) throw invalid('batch body has an unexpected field');
        const times = request.times_ms;
        if (!Array.isArray(times) || times.length < 1 || times.length > STRIP_MAX_LIMIT
            || !times.every((t) => Number.isSafeInteger(t) && t >= 0)) throw invalid(`times_ms must be 1 to ${STRIP_MAX_LIMIT} nonnegative integers`);
        const fmt = normalizeFormat(request.format);
        if (!fmt) throw invalid('format must be webp, jpeg or avif');
        const shape = frameShape({ crop: request.crop, width: request.width });
        const started = Date.now(), deadline = started + stripBudgetMs;
        const left = () => Math.max(1, deadline - Date.now());
        const budget = 'Frame batch could not be rebuilt within the work budget';
        const authorized = await timedWait(authorize(objectId, principal), left(), budget);
        if (await timedWait(isActiveRecordingId(objectId), left(), budget)) return { active: true };
        const source = await timedWait(resolveSourceForFrame(authorized), left(), budget);
        if (!source) throw vodGone();
        const generation = await timedWait(sourceGeneration(authorized, source), left(), budget);
        const batch = makePinBatch();
        try {
            const frames = [], missing = [];
            for (const at of [...new Set(times)].sort((a, b) => a - b)) {
                if (Date.now() >= deadline) throw frameError(503, 'frames.unavailable', budget);
                if (isStillImage(authorized) && at !== 0) { missing.push(at); continue; }
                const cached = !!memoryLookup(authorized, at, generation, fmt, shape);
                let got;
                try { got = await timedWait(buildFrame(authorized, at, source, generation, fmt, left(), deadline, shape), left(), budget); }
                catch (err) { if (err && err.code === 'frames.not_available') { missing.push(at); continue; } throw err; }
                batch.pin(framePath(authorized.app_id, authorized.id, got.leaf));
                frames.push({ at_ms: at, actual_ms: at, width: got.width, height: got.height, mime: mimeOfLeaf(got.leaf), cached,
                    url: `/v1/frames/${authorized.id}/assets/${got.leaf}` });
            }
            if (!frames.length) throw notAvailable('None of the times has a picture inside the playable duration');
            for (const f of frames) if (!assetPresent(authorized, f.url.split('/').pop())) throw frameError(503, 'frames.unavailable', 'An emitted frame is no longer available');
            const current = await timedWait(recheckAfterBuild(objectId, principal, generation), left(), budget);
            if (!current) return { active: true };
            const result = { schema: 'media.frames-batch-result@1', object_id: current.id, frames, missing_ms: missing, budget_ms_used: Date.now() - started };
            batch.handoff(result);
            return result;
        } finally {
            if (!batch.handedOff) batch.release();
        }
    }

    /**
     * Keep one frame (optionally a crop and width) as a real image: a private JPEG `asset` owned like its source, with a
     * derived_from relationship and a variant row, so it is deleted with the source (migration 0013) and can be placed
     * in a figure block. Only the source's owner may keep; anyone else gets the missing answer. Keeping the same frame
     * and shape again returns the object already kept.
     */
    async function frameKeep(objectId, request, principal) {
        if (!request || typeof request !== 'object' || Array.isArray(request)) throw invalid('keep needs a JSON object body');
        if (Object.keys(request).some((k) => !KEEP_FIELDS.has(k))) throw invalid('keep body has an unexpected field');
        const atMs = request.at_ms;
        if (!Number.isSafeInteger(atMs) || atMs < 0) throw invalid();
        const shape = frameShape({ crop: request.crop, width: request.width });
        const obj = await authorize(objectId, principal);
        if (!objectAccess.owns(obj, principal)) throw notFound();
        if (isStillImage(obj) && atMs !== 0) throw notAvailable('A still image has one frame at elapsed 0');
        if (await isActiveRecordingId(objectId)) throw notAvailable('A recording in progress has no frames to keep yet');
        const source = await resolveSourceForFrame(obj);
        if (!source) throw vodGone();
        const generation = await sourceGeneration(obj, source);
        const recipe = `frames.keep@1 at_ms=${atMs} shape=${shape.key || 'default'}`;
        const answer = (id, created, got) => ({ schema: 'media.frame-kept@1', object_id: id, source_id: obj.id, at_ms: atMs,
            width: got.width, height: got.height, mime: 'image/jpeg', created });
        const got = await buildFrame(obj, atMs, source, generation, 'jpeg', 30000, 0, shape);
        const current = await recheckAfterBuild(objectId, principal, generation);
        if (!current || !objectAccess.owns(current, principal)) throw notFound();
        const keptNow = () => database.get(`SELECT o.id FROM media_variants v JOIN media_objects o ON o.id = v.derived_object_id
            WHERE v.object_id = ? AND v.recipe = ? AND o.lifecycle_status = 'ready' LIMIT 1`, [current.id, recipe]);
        const kept = await keptNow();
        if (kept) return answer(kept.id, false, got);
        try { await deriveJobs.checkRoom(current, got.bytes.length); }
        catch (err) {
            if (err && err.code === 'quota_exceeded') throw frameError(413, 'media.quota.exceeded', 'The storage quota would be exceeded');
            throw frameError(503, 'frames.unavailable', 'There is no room to keep this frame now');
        }
        const dir = path.join(root(), '.work');
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, `keep-${crypto.randomUUID()}.jpg`);
        await fs.writeFile(file, got.bytes, { mode: 0o640, flag: 'wx' });
        try {
            const made = await deriveJobs.adopt({
                src: current, file, ext: '.jpg', job: { id: 'frames.keep', type: 'frames.keep' }, kind: 'asset', suffix: `frame-${atMs}`,
                relation: { method: 'frame', at_ms: atMs, crop: shape.crop, width: shape.width },
                metadata: { frame: { at_ms: atMs, crop: shape.crop && shape.crop.map((n) => n / 1e4), width: got.width, height: got.height } },
                checkpointFor: (id, size) => ({ object_id: id, size }),
                // One transaction under the tenant's quota lock (held to commit): the quota is checked with the row it
                // admits, and a keep of the same frame and shape that committed meanwhile is answered instead of a second
                // object, so two keeps at once (a double click, a retry after a timeout) neither duplicate nor overrun.
                // The variant row makes the kept frame follow its source's deletion (0013); one row per kept object.
                saveCheckpoint: (cp, inTx) => database.getDb().tx(async () => {
                    const app = await database.getApp(current.app_id);
                    if (!app) throw frameError(503, 'frames.unavailable', 'There is no room to keep this frame now');
                    const over = await require('../objects/namespaces').checkQuota(app, current.namespace || database.rootNamespace(app), { bytes: cp.size, objects: 1 });
                    // The source again, under its row lock (after the quota lock, the order uploads use): a delete, a
                    // moderation decision or an ownership change that committed while this keep waited gets no kept
                    // frame. The deletion trigger (0013) only follows deletes that come after the kept row exists, and
                    // the row is written with the owner and namespace read before the wait.
                    const row = await database.get('SELECT * FROM media_objects WHERE id = ? FOR UPDATE', [current.id]);
                    if (!row || row.app_id !== current.app_id || row.namespace !== current.namespace
                        || row.owner_subject !== current.owner_subject || row.owner_app !== current.owner_app
                        || String(row.owner_user_id ?? '') !== String(current.owner_user_id ?? '')
                        || !objectAccess.owns(row, principal) || !await objectAccess.allow({ object: row, principal })) throw notFound();
                    if (over) throw frameError(413, 'media.quota.exceeded', 'The storage quota would be exceeded');
                    const already = await keptNow();
                    if (already) throw Object.assign(new Error('Already kept'), { keptId: already.id });
                    await inTx();
                    await model.setVariant(current.id, `frame-${cp.object_id}`, cp.object_id, recipe);
                }),
            });
            return answer(made.id, true, got);
        } catch (err) {
            if (err && typeof err.keptId === 'string') return answer(err.keptId, false, got);
            throw err;
        } finally { await fs.unlink(file).catch(() => {}); }
    }

    /** The object's current row, read inside a transaction that holds its row lock while fn runs (a restore or
     *  re-delete waits for it), or a plain read when the database offers no transactions. */
    async function withCurrentRow(id, fn) {
        const sql = 'SELECT id, app_id, lifecycle_status FROM media_objects WHERE id = ?';
        const handle = typeof database.getDb === 'function' ? database.getDb() : null;
        if (handle && typeof handle.tx === 'function') {
            return await handle.tx(async (t) => fn(await t.prepare(`${sql} FOR UPDATE`).get(id)));
        }
        return await fn(await database.get(sql, [id]));
    }
    const removable = (row, app) => !row || row.lifecycle_status === 'deleted' || String(row.app_id) !== app;

    /**
     * Erase the cached frames of removed objects. Reads already stop at authorization once an object is deleted, but
     * its rebuilt frames, format variants and retained index stayed on disk until the size bound pruned them. This
     * walks OBJECTS_PATH/.frames/<app>/<object>/ (and every object with frame work in flight) and removes each folder
     * whose object row is gone, deleted, or names another tenant, then drops that object's memory and probe entries.
     *
     * - A ready object keeps its frames, including frames retained after its source went away. The decision is taken
     *   again on the current row, under its row lock, right before erasing: a restore that wins against a pending sweep
     *   keeps the object's last usable frames.
     * - A removal raises the object's fence under the disk lock, so a writer that was pending at removal cannot
     *   recreate the cache afterwards (it is refused as missing); work started after a restore is not affected.
     * - A failed lookup removes nothing. One object whose recheck or removal fails is counted in `failed` and does not
     *   stop the others; its folder stays on disk, so the next sweep (or the next boot's) retries it.
     */
    let sweeping = null;
    function sweepRemoved() {
        if (!sweeping) sweeping = sweepOnce().finally(() => { sweeping = null; });
        return sweeping;
    }
    async function sweepOnce() {
        const seen = new Set();
        const candidates = [];
        const add = (app, id) => {
            const k = `${app}/${id}`;
            if (!seen.has(k)) { seen.add(k); candidates.push({ app, id }); }
        };
        let apps = [];
        try { apps = await fs.readdir(root(), { withFileTypes: true }); } catch { /* no cache yet */ }
        for (const app of apps) {
            if (!app.isDirectory() || app.name.startsWith('.')) continue;
            let objects;
            try { objects = await fs.readdir(path.join(root(), app.name), { withFileTypes: true }); } catch { continue; }
            for (const obj of objects) if (obj.isDirectory() && OBJECT.test(obj.name)) add(app.name, obj.name);
        }
        for (const [id, w] of pendingWriters) if (OBJECT.test(id)) add(w.app, id);
        candidates.sort((x, y) => (x.app < y.app ? -1 : x.app > y.app ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0));

        // Every lookup first: a failed lookup removes nothing at all.
        const rowsById = new Map();
        const ids = [...new Set(candidates.map((d) => d.id))];
        for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const rows = await database.all(`SELECT id, app_id, lifecycle_status FROM media_objects WHERE id IN (${chunk.map(() => '?').join(', ')})`, chunk);
            for (const r of rows) rowsById.set(String(r.id), r);
        }

        let removed = 0, failed = 0;
        for (const d of candidates) {
            if (!removable(rowsById.get(d.id), d.app)) continue;
            const dir = path.join(root(), d.app, d.id);
            if (!within(root(), dir)) continue;
            try {
                const erased = await withCurrentRow(d.id, async (row) => {
                    if (!removable(row, d.app)) return false;   // restored (or recreated) since the lookup: keep
                    // Only a removed object is fenced; a stray folder under another tenant is not where its writers write.
                    const gone = !row || row.lifecycle_status === 'deleted';
                    await withDiskLock(async () => {
                        if (gone) {
                            fences.set(d.id, (fences.get(d.id) || 0) + 1);
                            for (const key of [...memory.keys()]) if (key.split('|')[0] === d.id) dropMemory(key);
                            for (const key of [...probes.keys()]) if (key.split('|')[0] === d.id) probes.delete(key);
                        }
                        diskState = null;   // the next write rescans the real total
                        await removeTree(dir);
                    });
                    return true;
                });
                if (erased && fsSync.existsSync(dir)) throw new Error('the frame folder is still present');
                if (erased) removed++;
            } catch (err) {
                failed++;
                console.warn(`[Frames] removal sweep: ${d.app}/${d.id} kept for the next sweep: ${err && err.message}`);
            }
        }
        return { checked: candidates.length, removed, failed };
    }

    return { authorize, authorizeSound, isActiveRecording, isActiveRecordingId, frameAt, frameImage, frameAsset, frameStrip, frameSearch, frameBatch, frameKeep, sweepRemoved };
}

module.exports = { createFrameService, normalizeFormat, frameShape, LEAF, frameError, limits: { MAX_WORKERS, MAX_QUEUE, MAX_MEMORY_BYTES, MAX_DISK_BYTES, MAX_DISK_ENTRIES, STRIP_BUDGET_MS, SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT, SEARCH_MAX_ATTEMPTS, SEARCH_MAX_MARKERS, SEARCH_BUDGET_MS } };
