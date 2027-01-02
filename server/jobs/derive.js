/**
 * OpenVibe.Media — job types object.split and object.remux (heavy lane)
 *
 * Both make NEW objects from a ready vod/clip (or a native video/audio object) with a stream copy
 * (ffmpeg -c copy: no re-encode). They never touch the source: its bytes, locations, visibility and
 * lifecycle stay as they are. Each output is a native object in the same tenant with the source's
 * owner, visibility `private` (the owner decides what becomes public), a verified local copy, and a
 * `derived_from` relationship to the source ({ job_id, method, part, parts, start_seconds, … }).
 *
 *   object.split  params { parts | segment_seconds, … }   one object per part, cut at keyframes (a part
 *                 can start up to one keyframe interval early, so neighbours may overlap slightly).
 *                 Progress is checkpointed per part: a retry resumes after the last finished part.
 *                 result { source_id, parts: [{ part, object_id, start_seconds, duration_seconds, size_bytes }],
 *                          oversized_parts, method: 'split' }
 *   object.remux  params {}                                one object: the whole source remuxed (seek index,
 *                 duration; MP4 +faststart). Also the source's `remux` variant.
 *                 result { source_id, object_id, size_bytes, duration_seconds, method: 'remux' }
 *
 * Refused before any work: a source that is not ready (permanent), a tenant quota the output would
 * exceed (permanent), less free disk than the source size plus MEDIA_UPLOAD_MIN_FREE_MB (retried later).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const config = require('../config');
const db = require('../db/database');
const model = require('../objects/model');
const { JobError } = require('./queue');

const MB = 1024 * 1024;
const MAX_PARTS = 1000;
const MEDIA_KINDS = ['vod', 'clip'];

/**
 * A sound's render (jobs/sound-render.js, docs/sounds.md). It is no media object for anything derived here: its other
 * formats come from the sounds API, which checks every source again first, so no copy, timeline or sound made from it
 * outlives that check. A render is marked by its render_of_sound column, which only the render job writes: metadata is
 * the uploader's, so an ordinary asset whose metadata names a sound_id and a render_key is no render. A row read
 * without that column (a restore drill over a copy from before 0058) is judged by the render marks that copy holds
 * (sounds/schema.js renderIds): a copy from before sounds has none. Only when that answer was never asked (or the row
 * was built in memory) is it judged by the render's metadata marks, so it is never taken for an ordinary object.
 */
function isSoundRender(obj) {
    if (!obj || obj.kind !== 'asset') return false;
    if (obj.render_of_sound !== undefined) return !!obj.render_of_sound;
    const known = require('../sounds/schema').peek();
    if (known && known.renderIds) return known.renderIds.has(obj.id);
    const md = obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : model.parseJson(obj.metadata, {});
    return !!(md && md.sound_id && md.render_key);
}

function isMediaObject(obj) {
    return !!obj && !isSoundRender(obj) && (MEDIA_KINDS.includes(obj.kind) || /^(video|audio)\//.test(String(obj.mime_type || '')));
}

function extFor(obj, sourcePath) {
    const fromPath = path.extname(String(sourcePath || obj.canonical_key || '')).toLowerCase();
    if (['.webm', '.mp4', '.mkv', '.mov', '.m4a', '.ogg', '.mp3'].includes(fromPath)) return fromPath === '.mov' ? '.mp4' : fromPath;
    const m = String(obj.mime_type || '');
    if (m === 'video/mp4' || m === 'audio/mp4') return '.mp4';
    if (m === 'video/x-matroska') return '.mkv';
    if (m === 'audio/mpeg') return '.mp3';
    if (m === 'audio/ogg' || m === 'video/ogg') return '.ogg';
    return '.webm';
}

function mimeFor(ext, obj) {
    return { '.webm': 'video/webm', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.m4a': 'audio/mp4', '.ogg': 'video/ogg', '.mp3': 'audio/mpeg', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' }[ext]
        || obj.mime_type || 'application/octet-stream';
}

function existing(p) {
    try { return p && fs.statSync(p).isFile() ? p : null; } catch { return null; }
}

/**
 * Something ffmpeg can read for this object: a local path, or a presigned R2/B2 URL.
 * Projected vods/clips resolve the way playback does; native objects through their locations.
 *
 * All provider choice is the placement router (server/placement/router.js); no hard-coded order.
 * `localOnly` (stand-in.js: this server reads nothing remote): only a file that is there on this disk, else null.
 */
async function resolveSource(obj, { localOnly = false, readPurpose = null, deferRead = false } = {}) {
    const source = await selectSource(obj, { localOnly });
    if (source && source.remote && readPurpose) {
        source.readPurpose = readPurpose;
        // `deferRead`: the caller still has checks that can refuse the job (disk room, quota); it books with
        // bookRead(source) immediately before its first probe or read, so a refused attempt counts nothing.
        if (!deferRead) bookRead(source);
    }
    return source;
}

/** Count a job's selected remote source once (b2-reads.js estimateJobRead), just before ffmpeg/ffprobe first reads it. */
function bookRead(source) {
    if (!source || !source.remote || !source.readPurpose || source.readBooked) return;
    source.readBooked = true;
    require('../placement/b2-reads').estimateJobRead(source.provider, source.readPurpose, source.readSize);
}

async function selectSource(obj, { localOnly = false } = {}) {
    const vodStorage = require('../vod/vod-storage');
    const router = require('../placement/router');
    const ref = model.parseLegacyRef(obj.legacy_ref);
    if (ref && (ref.kind === 'vod' || ref.kind === 'clip')) {
        const row = await db.get(`SELECT * FROM ${ref.kind === 'vod' ? 'vods' : 'clips'} WHERE id = ?`, [Number(ref.id)]);
        if (!row || !row.file_path) return null;
        const local = ref.kind === 'vod'
            ? existing(vodStorage.localPathForVod(row)) || existing(row.file_path)
            : existing(row.file_path) || existing(path.join(path.resolve(config.vod.clipsPath), path.basename(row.file_path)));
        if (local) return { input: local, name: row.file_path };
        if (localOnly) return null;
        const src = await vodStorage.resolveMediaSource(row, { deferResting: true });
        return src ? { input: src.value, name: row.file_path, remote: src.kind === 'url', ...(src.kind === 'url' ? { provider: src.provider, readSize: row.file_size } : {}) } : null;
    }
    const locs = await model.listLocations(obj.id);
    if (localOnly) {
        // No provider to choose: the local rows as the router takes them (present, with a key), and only a file that is there.
        for (const loc of locs) if (loc && loc.provider === 'local' && loc.state === 'present' && existing(loc.key)) return { input: loc.key, name: obj.canonical_key || loc.key };
        return null;
    }
    const decision = await router.route({ locations: locs, purpose: 'derive', expiresIn: 6 * 3600 });
    // The router ranks the copies (local first, then R2/B2) and presigns the chosen remote one;
    // walk its chain so a stale local row or a failed presign still finds a readable source.
    for (const loc of decision.candidates || []) {
        const provider = loc.provider;
        if (provider === 'local') {
            if (existing(loc.key)) return { input: loc.key, name: obj.canonical_key || loc.key };
            continue;
        }
        const url = await vodStorage.presignGet(provider, loc.key, 6 * 3600).catch(() => null);
        if (url) return { input: url, name: loc.key, remote: true, provider, readSize: obj.size_bytes };
    }
    // A known B2 copy is still there. Only after trying the other candidates do we wait for
    // the next UTC allowance; the worker refunds this claim rather than failing permanently.
    if (decision.resting) throw require('../placement/b2-reads').waitError();
    return null;
}

/**
 * Which file a clip object is cut from now: the first 12 hex of sha256 over its row's file_path ('none' without one), or
 * null for any other object (a VOD or native object keeps its bytes). A trim or re-cut writes a new file in place under
 * the same object, so object.cmaf is keyed on this (objects/timeline-queue.js) and commits only while it is unchanged
 * (cmaf.js). `lock` reads the row FOR SHARE, inside the caller's transaction: a re-cut's row update waits for it.
 */
async function fileVersion(obj, { lock = false } = {}) {
    const ref = obj && model.parseLegacyRef(obj.legacy_ref);
    if (!ref || ref.kind !== 'clip') return null;
    const row = await db.get(`SELECT file_path FROM clips WHERE id = ?${lock ? ' FOR SHARE' : ''}`, [Number(ref.id)]);
    const file = row && row.file_path ? String(row.file_path) : '';
    return file ? crypto.createHash('sha256').update(file).digest('hex').slice(0, 12) : 'none';
}

function freeBytes(dir) {
    try { const st = fs.statfsSync(dir); return Number(st.bavail) * Number(st.bsize); } catch { return Infinity; }
}

function sha256File(p) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        const s = fs.createReadStream(p);
        s.on('data', (c) => h.update(c));
        s.on('error', reject);
        s.on('end', () => resolve(h.digest('hex')));
    });
}

/** ffmpeg with a deadline and the job's abort signal. Resolves { ok, code, stderr }. */
/** `niceness` (0-19) lowers the process's CPU priority, for a re-encode that may still be running when a stream starts:
 *  the heavy lane only waits for recordings before it starts a job. `idleIo`: the idle disk class (ionice -c 3, where
 *  there is one), so its reads wait for every other reader (stand-in.js). */
function ffmpeg(args, { signal, timeoutMs, niceness = 0, captureStdout = false, idleIo = false } = {}) {
    return new Promise((resolve) => {
        let proc;
        // idleIo: `ionice -c 3 nice -n N ffmpeg …`, so the priorities hold from ffmpeg's first thread on.
        const chain = idleIo ? [...(bin('ionice') ? [bin('ionice'), '-c', '3'] : []), ...(niceness > 0 && bin('nice') ? [bin('nice'), '-n', String(niceness)] : [])] : [];
        const argv = [...chain, 'ffmpeg', ...args];
        try { proc = spawn(argv[0], argv.slice(1), { stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'] }); } catch (err) { return resolve({ ok: false, code: -1, stderr: err.message }); }
        if (niceness > 0 && proc.pid) { try { require('os').setPriority(proc.pid, niceness); } catch { /* best effort */ } }
        let stderr = '';
        let stdout = '';
        if (proc.stdout) proc.stdout.on('data', (d) => { stdout = (stdout + d).slice(-200000); });
        let done = false;
        const finish = (r) => { if (done) return; done = true; clearTimeout(t); if (signal) signal.removeEventListener('abort', onAbort); resolve(r); };
        const kill = () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } };
        const onAbort = () => kill();
        const t = setTimeout(() => { stderr += '\n[timed out]'; kill(); }, timeoutMs);
        if (signal) { if (signal.aborted) kill(); else signal.addEventListener('abort', onAbort, { once: true }); }
        proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
        proc.on('error', (err) => finish({ ok: false, code: -1, stderr: err.message, ...(captureStdout ? { stdout } : {}) }));
        proc.on('close', (code) => finish({ ok: code === 0, code, stderr, ...(captureStdout ? { stdout } : {}) }));
    });
}

const bins = new Map();
/** Where a program (ionice, nice) is on PATH, looked up once, or null. */
function bin(name) {
    if (bins.has(name)) return bins.get(name);
    let found = null;
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
        if (!dir) continue;
        try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); found = path.join(dir, name); break; } catch { /* not here */ }
    }
    bins.set(name, found);
    return found;
}

function inputArgs(src) {
    return src.remote ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '10'] : [];
}

/** The first streams and measured duration of the exact input ffmpeg will read. */
function probeStreams(source, { signal, timeoutMs = 60000 } = {}) {
    return new Promise((resolve, reject) => {
        const args = ['-v', 'error', ...inputArgs(source), '-show_entries', 'format=duration:stream=codec_type,codec_name,duration', '-of', 'json', source.input];
        let proc;
        try { proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) { return reject(err); }
        let stdout = '';
        let stderr = '';
        let done = false;
        const kill = () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } };
        const timer = setTimeout(kill, timeoutMs);
        const finish = (err, value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', kill);
            if (err) reject(err); else resolve(value);
        };
        if (signal) { if (signal.aborted) kill(); else signal.addEventListener('abort', kill, { once: true }); }
        proc.stdout.on('data', (d) => { stdout = (stdout + d).slice(-200000); });
        proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
        proc.on('error', (err) => finish(err));
        proc.on('close', (code) => {
            if (code !== 0) return finish(new Error(`ffprobe exited ${code}: ${stderr.trim()}`));
            try {
                const info = JSON.parse(stdout);
                const streams = info.streams || [];
                const duration = Number(info.format && info.format.duration) || Math.max(0, ...streams.map((s) => Number(s.duration) || 0));
                finish(null, { video: streams.find((s) => s.codec_type === 'video') || null,
                    audio: streams.find((s) => s.codec_type === 'audio') || null, duration });
            } catch (err) { finish(err); }
        });
    });
}

/** Budget for one stream copy of `bytes`: ~45 s per GB, at least 3 min, at most 2 h. */
function budgetMs(bytes) {
    return Math.min(2 * 3600 * 1000, Math.max(180000, Math.round((Number(bytes) || 0) / 1e9 * 45000) + 60000));
}

function probeDuration(p) {
    return require('../vod/media-tools').probeVodInfo(p).then(i => i.duration || 0).catch(() => 0);
}

async function loadSource(job) {
    const obj = await model.getObject(job.object_id);
    if (!obj || obj.app_id !== job.app_id) throw new JobError('not_found', 'The source object no longer exists', { permanent: true });
    if (obj.lifecycle_status !== 'ready') throw new JobError('not_ready', `The source object is ${obj.lifecycle_status}`, { permanent: true });
    if (!isMediaObject(obj)) throw new JobError('media.job.invalid', 'Only vod/clip objects (or video/audio objects) can be split or remuxed', { permanent: true });
    return obj;
}

async function checkRoom(obj, needBytes) {
    const reserve = config.objects.uploadMinFreeMb * MB;
    const free = await freeAfterRemovals(needBytes + reserve);
    if (free < needBytes + reserve) {
        throw new JobError('insufficient_disk', `Not enough free disk: need ${Math.ceil((needBytes + reserve) / MB)} MB, ${Math.floor(free / MB)} MB free`, { retryAfterS: 1800 });
    }
    // Outputs go to the source's namespace: every quota from there up to the tenant must have the room.
    const app = await db.getApp(obj.app_id);
    const q = app ? await require('../objects/namespaces').checkQuota(app, obj.namespace || db.rootNamespace(app), { bytes: needBytes, objects: 1 }) : null;
    if (q) throw new JobError('quota_exceeded', `The storage quota would be exceeded (${q.detail})`, { permanent: true });
}

function workDir(jobId) {
    const d = path.join(config.objects.path, '.jobs', jobId);
    fs.mkdirSync(d, { recursive: true });
    return d;
}

// A job's work directory can hold a whole recording: the cut of a 20-hour stream is tens of thousands of segments, 28.7 GB.
// rmSync freed it on the event loop, and Media stood still for seconds (2026-12-30, as unlinkSync of a DVR remux had on
// 10-13). The directory is moved aside at once (one rename: the job's path is free for a retry, .jobs is clean) into
// OBJECTS_PATH/.jobs-gone and removed there off the loop; a removal a restart cut short is finished by sweepWork.
const goneRoot = () => path.join(config.objects.path, '.jobs-gone');
const removing = new Map();   // dir → the promise of its removal
const SETTLE_MS = 60 * 1000;   // how long a room check waits for removals under way (a frame request waits too)
const SLICE = 64;   // entries removed at a time: fs.promises.rm starts every entry's call in one turn (~150 ms for 36,000)

/** Remove a tree a slice of entries at a time, off the event loop. → the bytes removed (counted only with `count`). */
async function removeTree(dir, { count = false } = {}) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { await fs.promises.rm(dir, { force: true }).catch(() => {}); return 0; }
    let bytes = 0;
    for (let i = 0; i < entries.length; i += SLICE) {
        const sizes = await Promise.all(entries.slice(i, i + SLICE).map(async (e) => {
            const f = path.join(dir, e.name);
            if (e.isDirectory()) return removeTree(f, { count });
            const size = count ? await fs.promises.stat(f).then((st) => st.size, () => 0) : 0;
            await fs.promises.unlink(f).catch(() => {});
            return size;
        }));
        for (const n of sizes) bytes += n;
    }
    await fs.promises.rmdir(dir).catch(() => {});
    return bytes;
}

function removeAside(dir) {
    const p = removeTree(dir).catch(() => 0).finally(() => { if (removing.get(dir) === p) removing.delete(dir); });
    removing.set(dir, p);
    return p;
}

/**
 * The free bytes on OBJECTS_PATH for a job that needs `wantBytes`. rmSync gave a finished job's bytes back before the
 * next job started; a removal off the loop is still under way when the worker claims the next one at once. So when the
 * room is short and removals are under way, they are waited for (at most SETTLE_MS) and the disk is measured again.
 */
async function freeAfterRemovals(wantBytes) {
    const free = freeBytes(config.objects.path);
    if (free >= wantBytes || !removing.size) return free;
    let timer;
    await Promise.race([
        Promise.all([...removing.values()]),
        new Promise((resolve) => { timer = setTimeout(resolve, SETTLE_MS); if (timer.unref) timer.unref(); }),
    ]);
    clearTimeout(timer);
    return freeBytes(config.objects.path);
}

/** Remove a job's work directory without holding the event loop. → a promise of the removal; never throws. */
function cleanupWork(jobId) {
    const dir = path.join(config.objects.path, '.jobs', jobId);
    const aside = path.join(goneRoot(), `${jobId}-${crypto.randomBytes(4).toString('hex')}`);
    try {
        fs.mkdirSync(goneRoot(), { recursive: true });
        fs.renameSync(dir, aside);
    } catch (err) { return err.code === 'ENOENT' ? Promise.resolve() : removeAside(dir); }   // none; or it cannot move: removed in place
    return removeAside(aside);
}

/**
 * Remove the work directories (OBJECTS_PATH/.jobs/<job id>) that no job will use again: their job finished (succeeded,
 * failed, cancelled) or no longer exists, and nothing has written to them for `minAgeMs`. A handler cleans up in its
 * own `finally`, but a process killed mid-job (a restart, a deploy, the out-of-memory killer) never gets there: on
 * 2026-10-15 four such directories held 12.8 GB of a 96 GB disk. A queued or running job's directory is kept (a retry
 * may resume in it). → { removed: [ids], bytes }
 */
async function sweepWork({ minAgeMs = 3600 * 1000, now = Date.now() } = {}) {
    const root = path.join(config.objects.path, '.jobs');
    // Moved aside by cleanupWork and not removed yet when the process stopped: nothing uses these.
    for (const name of await fs.promises.readdir(goneRoot()).catch(() => [])) {
        const dir = path.join(goneRoot(), name);
        if (removing.has(dir)) continue;
        await removeAside(dir);
        // Its files are a finished job's and nothing uses them: one that is still here could not be removed.
        if (await fs.promises.access(dir).then(() => true, () => false)) console.warn(`[Jobs] could not remove ${dir} (a finished job's work files); the storage orphan report lists it`);
    }
    let names = [];
    try { names = await fs.promises.readdir(root); } catch { return { removed: [], bytes: 0 }; }
    const removed = [];
    let bytes = 0;
    for (const name of names) {
        if (!/^mjob_[0-9A-HJKMNP-TV-Z]{26}$/.test(name)) continue;
        const dir = path.join(root, name);
        let st;
        try { st = await fs.promises.stat(dir); } catch { continue; }
        if (!st.isDirectory() || now - st.mtimeMs < minAgeMs) continue;
        const job = await db.get('SELECT status FROM media_jobs WHERE id = ?', [name]);
        if (job && !['succeeded', 'failed', 'cancelled'].includes(job.status)) continue;
        const size = await removeTree(dir, { count: true });
        if (await fs.promises.access(dir).then(() => true, () => false)) continue;   // not removed (written to meanwhile)
        removed.push(name);
        bytes += size;
    }
    return { removed, bytes };
}

/**
 * Register one finished output file as a private native object derived from `src`: create the row,
 * move the bytes under OBJECTS_PATH/<app>/<id>, verified local location, relationship; `alsoInTx`
 * (the job checkpoint) commits with it. Returns the new object id.
 */
// kind/suffix: a derived image (waveform, sprite) is an `asset` named <source>-<suffix>.<ext>; parts and remuxes keep the source's kind.
async function adopt({ src, file, ext, job, relation, metadata, variant, saveCheckpoint, checkpointFor, kind = null, suffix = null }) {
    const size = fs.statSync(file).size;
    const hash = await sha256File(file);
    const md = model.parseJson(src.metadata, {});
    const id = require('openvibe-contracts').ids.newId('media');
    const dest = path.join(config.objects.path, src.app_id, id);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(file, dest);
    try {
        await saveCheckpoint(checkpointFor(id, size), async () => {
            await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, owner_app, owner_user_id, visibility, lifecycle_status,
                        mime_type, size_bytes, content_hash, canonical_provider, canonical_key, legacy_ref, metadata)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'private', 'ready', ?, ?, ?, 'local', ?, NULL, ?)`,
            [id, src.app_id, src.namespace || db.rootNamespace(await db.getApp(src.app_id) || { app_id: src.app_id }), kind || src.kind, src.owner_subject || null, src.owner_app || src.app_id, src.owner_user_id ?? null,
                mimeFor(ext, src), size, hash, dest,
                JSON.stringify({ title: md.title || null, derived_from: src.id, job_id: job.id, filename: `${src.id}${suffix ? `-${suffix}` : metadata.part ? `-part${metadata.part}` : '-remux'}${ext}`, ...metadata })]);
            await model.upsertLocation(id, { provider: 'local', key: dest, state: 'present', size_bytes: size, checksum: hash, verified: true });
            await model.setRelationship(id, 'derived_from', src.id, { job_id: job.id, ...relation });
            if (variant) await model.setVariant(src.id, variant, id, `${job.type}@1`);
        });
    } catch (err) {
        try { fs.unlinkSync(dest); } catch { /* not moved */ }
        throw err;
    }
    return { id, size };
}

// ── object.split ─────────────────────────────────────────────

function validateSplit({ obj, params }) {
    if (!obj) throw new JobError('media.job.invalid', 'object.split needs object_id', { permanent: true });
    if (!isMediaObject(obj)) throw new JobError('media.job.invalid', 'Only vod/clip objects (or video/audio objects) can be split', { permanent: true });
    const p = { ...(params || {}) };
    const parts = p.parts != null ? Number(p.parts) : null;
    const seg = p.segment_seconds != null ? Number(p.segment_seconds) : null;
    if (parts == null && seg == null) throw new JobError('media.job.invalid', 'object.split needs params.parts (2-1000) or params.segment_seconds', { permanent: true });
    if (parts != null && (!Number.isInteger(parts) || parts < 2 || parts > MAX_PARTS)) throw new JobError('media.job.invalid', 'params.parts must be an integer from 2 to 1000', { permanent: true });
    if (seg != null && (!Number.isFinite(seg) || seg < 1)) throw new JobError('media.job.invalid', 'params.segment_seconds must be at least 1', { permanent: true });
    return p;
}

async function runSplit(job, ctx) {
    const src = await loadSource(job);
    const source = await resolveSource(src, { readPurpose: 'rebuild', deferRead: true });
    if (!source) throw new JobError('media_unavailable', 'The source bytes are unavailable (no local file and no cloud copy)', { permanent: true });
    const md = model.parseJson(src.metadata, {});
    let duration = Number(md.duration_seconds);
    if (!duration) { bookRead(source); duration = await probeDuration(source.input); }     // the probe is the first read
    if (!(duration > 0)) throw new JobError('duration_unknown', 'The source duration is unknown: remux it first (object.remux)', { permanent: true });
    const parts = job.params.segment_seconds
        ? Math.min(MAX_PARTS, Math.ceil(duration / Number(job.params.segment_seconds)))
        : Math.min(MAX_PARTS, Number(job.params.parts));
    const seg = job.params.segment_seconds ? Number(job.params.segment_seconds) : Math.ceil(duration / parts);
    const cp = ctx.checkpoint && Array.isArray(ctx.checkpoint.parts) ? ctx.checkpoint : { parts: [] };
    const doneParts = new Set(cp.parts.map(p => p.part));
    const remaining = Math.max(0, (Number(src.size_bytes) || 0) - cp.parts.reduce((a, p) => a + p.size_bytes, 0));
    await checkRoom(src, remaining);
    const ext = extFor(src, source.name);
    const dir = workDir(job.id);
    const maxBytes = Number(job.params.max_bytes) || require('../objects/invariant').thresholds().maxBytes;

    for (let i = 0; i < parts; i++) {
        const part = i + 1;
        const start = i * seg;
        if (start >= duration) break;
        if (doneParts.has(part)) continue;
        if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted');
        const len = Math.min(seg, duration - start);
        const out = path.join(dir, `part-${part}${ext}`);
        // A cloud source is presigned again for every part: a long split outlives one presigned URL.
        const src2 = part === 1 || !source.remote ? source : (await resolveSource(src)) || source;
        bookRead(source);      // once per run, after the room check: a refused or finished run read nothing
        const r = await ffmpeg(['-y', '-nostdin', '-v', 'error', ...inputArgs(src2), '-ss', String(start), '-i', src2.input, '-t', String(len),
            '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-avoid_negative_ts', 'make_zero', ...(ext === '.mp4' ? ['-movflags', '+faststart'] : []), out],
        { signal: ctx.signal, timeoutMs: budgetMs((Number(src.size_bytes) || 0) / parts * 2) });
        if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted');
        if (!r.ok || !existing(out) || fs.statSync(out).size === 0) {
            try { fs.unlinkSync(out); } catch { /* none */ }
            throw new JobError('ffmpeg_failed', `part ${part}: ffmpeg exited ${r.code}: ${String(r.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
        }
        await adopt({
            src, file: out, ext, job, variant: null,
            relation: { method: 'split', part, parts, start_seconds: start, duration_seconds: len },
            metadata: { part, parts, start_seconds: start, duration_seconds: len },
            saveCheckpoint: ctx.saveCheckpoint,
            checkpointFor: (id, size) => ({ parts: [...cp.parts, { part, object_id: id, start_seconds: start, duration_seconds: len, size_bytes: size }] }),
        });
        cp.parts = ctx.checkpoint.parts;
    }
    cleanupWork(job.id);
    const list = [...cp.parts].sort((a, b) => a.part - b.part);
    return {
        source_id: src.id, method: 'split', parts: list,
        oversized_parts: list.filter(p => p.size_bytes > maxBytes).map(p => p.part),
        source_unchanged: true,
        note: 'The parts are private objects. The source is unchanged: it stays as it is until its owner changes it.',
    };
}

// ── object.remux ─────────────────────────────────────────────

function validateRemux({ obj }) {
    if (!obj) throw new JobError('media.job.invalid', 'object.remux needs object_id', { permanent: true });
    if (!isMediaObject(obj)) throw new JobError('media.job.invalid', 'Only vod/clip objects (or video/audio objects) can be remuxed', { permanent: true });
    return {};
}

async function runRemux(job, ctx) {
    const src = await loadSource(job);
    if (ctx.checkpoint && ctx.checkpoint.object_id) {      // finished before an interruption
        cleanupWork(job.id);
        return { source_id: src.id, method: 'remux', ...ctx.checkpoint, source_unchanged: true };
    }
    const source = await resolveSource(src, { readPurpose: 'rebuild', deferRead: true });
    if (!source) throw new JobError('media_unavailable', 'The source bytes are unavailable (no local file and no cloud copy)', { permanent: true });
    await checkRoom(src, Number(src.size_bytes) || 0);
    bookRead(source);          // after the room check: an attempt refused for disk or quota read nothing
    const ext = extFor(src, source.name);
    const out = path.join(workDir(job.id), `remux${ext}`);
    const r = await ffmpeg(['-y', '-nostdin', '-v', 'error', ...inputArgs(source), '-i', source.input, '-map', '0:v?', '-map', '0:a?', '-c', 'copy',
        '-fflags', '+genpts', ...(ext === '.mp4' ? ['-movflags', '+faststart'] : []), out], { signal: ctx.signal, timeoutMs: budgetMs(src.size_bytes) });
    if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted');
    if (!r.ok || !existing(out) || fs.statSync(out).size === 0) {
        cleanupWork(job.id);
        throw new JobError('ffmpeg_failed', `ffmpeg exited ${r.code}: ${String(r.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
    }
    const duration = await probeDuration(out);
    const made = await adopt({
        src, file: out, ext, job, variant: 'remux',
        relation: { method: 'remux', duration_seconds: duration },
        metadata: { duration_seconds: duration },
        saveCheckpoint: ctx.saveCheckpoint,
        checkpointFor: (id, size) => ({ object_id: id, size_bytes: size, duration_seconds: duration }),
    });
    cleanupWork(job.id);
    return { source_id: src.id, method: 'remux', object_id: made.id, size_bytes: made.size, duration_seconds: duration, source_unchanged: true };
}

module.exports = {
    split: { lane: 'heavy', maxAttempts: 3, timeoutMs: 6 * 3600 * 1000, needsObject: true, validate: validateSplit, run: runSplit },
    remux: { lane: 'heavy', maxAttempts: 3, timeoutMs: 3 * 3600 * 1000, needsObject: true, validate: validateRemux, run: runRemux },
    resolveSource, bookRead, fileVersion, isMediaObject, isSoundRender, extFor, MAX_PARTS,
    // for the preview jobs (previews.js)
    loadSource, adopt, ffmpeg, inputArgs, probeDuration, workDir, cleanupWork, sweepWork, existing, checkRoom, freeAfterRemovals,
    // and object.cmaf (cmaf.js)
    budgetMs, probeStreams, sha256File,
};
