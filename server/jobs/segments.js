/**
 * OpenVibe.Media — publishing a produced rendition's segments into the timeline (docs/media-fabric.md §3, F3.1/F4).
 *
 * Shared by the jobs that cut one rendition of a media object — object.cmaf's stream copy (server/jobs/cmaf.js) and
 * rendition.create's transcode (server/jobs/rendition.js). Both run ffmpeg into an HLS fMP4 directory; this module
 * turns that output into media_timeline rows and publishes them:
 *
 *   parsePlaylist    ffmpeg's index.m3u8 → [{ name, seconds }], in order.
 *   producedFiles    those plus the init segment(s) → [{ seq, name, file, start_ms, end_ms, keyframe_ms, init_name }],
 *                    times on the object's own axis (cumulative EXTINF, so each segment ends where the next starts). A
 *                    video cut in shape periods (jobs/shapes.js) has one init per period: the later ones are rows with
 *                    negative seq that their segments name in init_name.
 *   publishRendition hash each file, place it content-addressed on this node (timeline.localPathFor/keyFor, versioned
 *                    by the sha prefix) and — through the placement router's durable provider (timeline.durableProvider,
 *                    purpose `durable`) — on B2/R2, then commit every row of the rendition in ONE transaction
 *                    (timeline.replace). Only then are the bytes a previous cut named and this one does not deleted, and
 *                    a location any row of any object still names is kept (F3.4; timeline.deleteBytes). A source re-cut
 *                    also drops every other rendition's rows in that same transaction (their bytes are deleted after it),
 *                    so a stale rendition never plays against the new source. The init segment's width/height/codecs are
 *                    parsed (objects/mp4-codecs.js) and stored in the object's metadata under renditions.<name> for the
 *                    master playlist. Finally object.pack is queued for the rendition so packing follows the cut by itself.
 *
 * Idempotent: a rerun makes the same bytes (bitexact), reuses a row whose sha256 matches and its location as it is, keeps
 * a packed row whose chunk holds the same bytes, and uploads only what is not durable yet. Two-phase: the rows commit
 * before the old bytes go, so playback never reads bytes that disagree with the playlist; a run that aborts or fails
 * before the commit removes the files and keys it staged (content-addressed: never one another run already committed). A
 * durable delete that fails leaves an orphan the storage report names, never bytes a live row still points at.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const timeline = require('../objects/timeline');
const config = require('../config');
const derive = require('./derive');
const { JobError } = require('./queue');

/** The segments ffmpeg wrote, in order: [{ name, seconds }] from its playlist (#EXTINF before each URI). */
function parsePlaylist(text) {
    const out = [];
    let dur = null;
    for (const line of String(text).split(/\r?\n/)) {
        const inf = /^#EXTINF:([\d.]+)/.exec(line);
        if (inf) { dur = Number(inf[1]); continue; }
        if (line && !line.startsWith('#') && dur != null) { out.push({ name: line.trim(), seconds: dur }); dur = null; }
    }
    return out;
}

/**
 * The produced files as timeline rows in the making: the init segment (seq 0), the init of each later shape period
 * (a list entry's `init`, jobs/shapes.js: negative seq, named in its segments' init_name), then each media segment, in
 * order.
 */
function producedFiles(list) {
    const files = [{ seq: 0, name: timeline.INIT_NAME, start_ms: 0, end_ms: 0, keyframe_ms: null }];
    const media = [];
    let cum = 0;
    list.forEach((s, i) => {
        const start = Math.round(cum * 1000);
        cum += s.seconds;
        const init = s.init && s.init !== timeline.INIT_NAME ? s.init : null;
        if (init && !files.some((f) => f.name === init)) {
            const seq = timeline.shapeInitSeq(init);
            if (seq == null) throw new JobError('ffmpeg_failed', `${init} is not a shape period's init`);
            files.push({ seq, name: init, start_ms: 0, end_ms: 0, keyframe_ms: null });
        }
        media.push({ seq: i + 1, name: timeline.segmentName(i + 1), file: s.name, start_ms: start, end_ms: Math.round(cum * 1000), keyframe_ms: start, init_name: init });
    });
    return files.concat(media);
}

async function checkDisk(needBytes) {
    const reserve = require('../config').objects.uploadMinFreeMb * 1024 * 1024;
    // The bytes of a work directory still under removal (derive.cleanupWork) count once it is gone: waited for when short.
    const free = await require('./derive').freeAfterRemovals(needBytes + reserve);
    if (free < needBytes + reserve) {
        throw new JobError('insufficient_disk', `Not enough free disk: need ${Math.ceil((needBytes + reserve) / 1048576)} MB, ${Math.floor(free / 1048576)} MB free`, { retryAfterS: 1800 });
    }
}

const aborted = (ctx) => { if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted'); };

/**
 * Store what the cut's init segment says (width/height/codecs) under the object's metadata.renditions.<name>, in one
 * UPDATE: the source cut and a rendition job may finish together, and a read-modify-write would drop one of them.
 */
async function storeRenditionMeta(objectId, rendition, meta) {
    const value = JSON.stringify({ width: meta.width, height: meta.height, codecs: meta.codecs });
    // The expression reads the row's own column, so a concurrent writer's committed metadata is what it builds on.
    const doc = `COALESCE(NULLIF(metadata, ''), '{}')::jsonb`;
    await require('../db/database').run(`UPDATE media_objects SET metadata = jsonb_set(${doc}, '{renditions}',
            COALESCE(${doc}->'renditions', '{}'::jsonb) || jsonb_build_object(?::text, ?::jsonb))::text, updated_at = ov_now()
        WHERE id = ?`, [rendition, value, objectId]);
}

/**
 * Publish `files` (producedFiles) of `rendition` for `src` from the work directory `out`. Returns the row counts and
 * the totals the job result is built from. Throws JobError: the timeline changed under a pack, or a segment that is not
 * durable yet. `label` names the job in warnings (e.g. 'Cmaf'). `check` is passed to timeline.replace: it runs in the
 * commit's transaction and throws to publish nothing (the staged bytes are removed as for any failure before the commit).
 */
async function publishRendition({ job, ctx, src, rendition, out, list, label = 'Segments', check = null }) {
    const files = producedFiles(list);
    // Read the init segment while it is still in the work directory (the loop below moves it to its content-addressed
    // location): its codecs/resolution go into the object's metadata for the master playlist.
    let meta = null;
    try { meta = require('../objects/mp4-codecs').parseInit(fs.readFileSync(path.join(out, timeline.INIT_NAME))); } catch { /* no attributes */ }
    const prev = new Map((await timeline.list(src.id, rendition)).map((x) => [Number(x.seq), x]));
    const vodStorage = require('../vod/vod-storage');
    const target = await timeline.durableProvider(src);
    // B2/R2 configured but none healthy (breakers open) is "not durable yet", retried later, never a quiet success.
    const remoteConfigured = vodStorage.REMOTE_PROVIDERS.some((p) => vodStorage.providerConfigured(p));
    const cache = require('../objects/timeline-cache');
    // One tree scan per cut. Only this heavy job adds timeline files; charge every retained file against this
    // snapshot and recheck free space for each file, instead of walking the growing tree for every segment.
    let localRemaining = Math.max(0, config.hls.localMaxBytes - cache.status().bytes);
    const rows = [];
    let uploaded = 0;
    const failed = [];
    // Bytes written before the new rows commit are staged: an abort or a failure before the commit removes them
    // again, so a cancelled run leaves neither untracked keys nor files.
    const stagedRemote = [];
    const stagedLocal = [];
    const dropLocal = [];
    let committed = false;
    try {
        for (const f of files) {
            aborted(ctx);
            const tmp = path.join(out, f.file || f.name);
            if (!derive.existing(tmp)) throw new JobError('ffmpeg_failed', `ffmpeg listed ${f.file || f.name} but did not write it`);
            const size = fs.statSync(tmp).size;
            const sha = await derive.sha256File(tmp);
            const old = prev.get(f.seq);
            const match = !!old && old.sha256 === sha;
            if (match && old.packed_object_id) {
                // Already packed into a chunk (object.pack): the same bytes, so the row and its chunk stay as they are.
                rows.push(Object.fromEntries(['seq', ...timeline.FIELDS].map((k) => [k, k === 'seq' ? f.seq : k === 'init_name' ? f.init_name || null : old[k]])));
                continue;
            }
            // Content-addressed: the same bytes always land at the same versioned location, so a rerun rewrites
            // nothing and a re-cut writes beside the old segment until the new rows are published.
            const version = sha.slice(0, 12);
            const dest = timeline.localPathFor(src, rendition, f.name, version);
            const key = timeline.keyFor(src.id, rendition, f.name, version);
            let localPath = dest;
            let durable = match && old.durability === 'durable' ? old.durable_provider : null;
            if (match && old.local_path && derive.existing(old.local_path)) {
                localPath = old.local_path;   // the previous copy is exactly these bytes: keep it and its location
            } else {
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.renameSync(tmp, dest);
                stagedLocal.push(dest);
            }
            if (!durable && !target && remoteConfigured) failed.push(`${f.name}: no healthy durable provider`);
            if (!durable && target) {
                try {
                    if (!vodStorage.providerAvailable(target)) throw new Error(`${target} is unavailable`);
                    await require('../placement/b2-reads').requireRoom(target, 'verify');
                    await vodStorage.uploadFile(target, key, localPath, f.seq <= 0 ? 'video/mp4' : 'video/iso.segment', { signal: ctx.signal });
                    stagedRemote.push({ provider: target, key });
                    const back = await vodStorage.sha256Object(target, key);
                    if (!back || back.sha256 !== sha || Number(back.size) !== size) throw new Error(`${target}:${key} failed size/sha256 readback`);
                    durable = target;
                    uploaded++;
                } catch (err) {
                    if (require('../placement/b2-reads').isDeferred(err)) throw err;
                    if (ctx.signal.aborted) throw ctx.signal.reason || err;   // a cancelled upload is not "not durable yet"
                    failed.push(`${f.name}: ${err.message}`);
                }
            }
            if (durable && (localRemaining < size || cache.freeBytes() < config.hls.localMinFreeBytes)) {
                dropLocal.push(localPath);
                localPath = null;
            } else if (localPath) localRemaining = Math.max(0, localRemaining - size);
            rows.push({
                seq: f.seq, name: f.name, start_ms: f.start_ms, end_ms: f.end_ms, keyframe_ms: f.keyframe_ms, key, local_path: localPath,
                durable_provider: durable, packed_object_id: null, byte_offset: null, byte_length: size, sha256: sha,
                durability: durable ? 'durable' : 'local', init_name: f.init_name || null,
            });
        }
        aborted(ctx);
        let written;
        try {
            // A source re-cut (object.cmaf) drops every other rendition's rows here, in this same transaction: the
            // rendition was cut against the old source and would otherwise play beside the new one.
            written = await timeline.replace(src.id, rendition, rows, { jobId: job.id, expect: prev, dropOtherRenditions: rendition === timeline.SOURCE, check });
        } catch (err) {
            // An object.pack committed after `prev` was read: these rows would name the segment keys it deleted.
            if (err instanceof timeline.TimelineChanged) throw new JobError('media.timeline.changed', 'The timeline changed while cutting (a pack); a retry cuts against the new rows', { retryAfterS: 60 });
            throw err;
        }
        committed = true;
        // A published durable row now resolves through the router. Remove the staged local copy only after commit;
        // another row may share this content-addressed path, in which case it remains its cache until a sweep.
        for (const p of dropLocal) {
            if (!await timeline.isNamed({ localPath: p })) { try { fs.unlinkSync(p); } catch { /* sweep reports orphan */ } }
        }
        // The master playlist reads these without touching bytes; a failure here leaves the timeline correct and only
        // the variant's RESOLUTION/CODECS absent, so it never fails the cut.
        if (meta) {
            try { await storeRenditionMeta(src.id, rendition, meta); }
            catch (err) { console.warn(`[${label}] ${job.id}: rendition metadata store failed: ${err.message}`); }
        }
        // Phase two, only once the new rows are published: the bytes a previous cut named that this one does not, and
        // — after a source re-cut — the bytes every dropped rendition row named.
        // A deletion that fails leaves an orphan the storage report names, never bytes a live row still points at.
        const named = new Set(rows.map((r) => `${r.key}\n${r.local_path || ''}`));
        const stale = [...prev.values()].filter((old) => !named.has(`${old.key}\n${old.local_path || ''}`)).concat(written.dropped || []);
        // A location any row still names — another object's, or the source's own (another rendition/seq, or a
        // different local_path with the same key) — is kept: the old cut's rows go, the shared bytes stay, and the
        // last naming object's removal deletes them. `isNamed` counts every object, no exception.
        const { failed: stuck, kept } = await timeline.deleteBytes(stale);
        if (stuck.length) console.warn(`[${label}] ${job.id}: ${stuck.length} old segment(s) left behind (the storage orphan report names them), first ${stuck[0].provider}:${stuck[0].key}`);
        if (kept.length) console.warn(`[${label}] ${job.id}: ${kept.length} old segment location(s) kept — another object's rows name them`);
        if ((written.dropped || []).length) console.log(`[${label}] ${job.id}: dropped ${written.dropped.length} row(s) of an earlier rendition (the source was re-cut)`);
        if (failed.length) {
            throw new JobError('upload_failed', `${failed.length} segment(s) not durable yet (${failed[0].slice(0, 200)}); a retry uploads only those`, { retryAfterS: 600 });
        }
        const segs = rows.filter((x) => x.seq > 0);
        // Packing follows the cut by itself (F3): once the rows and their bytes are committed, object.pack is queued
        // for this rendition (dedupeActive joins an active pack; a later cut queues a new one, objects/timeline-queue.js).
        // A queue error never fails the cut (the timeline is already published); a run whose upload failed is left to
        // its retry.
        try { await require('../objects/timeline-queue').queuePack(job.app_id, src.id, { rendition }); }
        catch (err) { console.warn(`[${label}] ${job.id}: pack queue failed: ${err.message}`); }
        try { await require('./startup-tier').queueOnce(src, { changed: true }); }
        catch (err) { console.warn(`[${label}] ${job.id}: startup queue failed: ${err.message}`); }
        return {
            rows: written, uploaded,
            durable: rows.filter((x) => x.durability === 'durable').length,
            local_only: rows.filter((x) => x.durability === 'local').length,
            segments: segs.length, bytes: rows.reduce((a, x) => a + x.byte_length, 0),
            duration_ms: segs.length ? Number(segs[segs.length - 1].end_ms) : 0,
        };
    } catch (err) {
        if (!committed) {
            // Content-addressed: another run may have committed these very keys and files, so only unnamed ones go.
            for (const k of stagedRemote) {
                if (!await timeline.isNamed({ provider: k.provider, key: k.key }).catch(() => true)) await vodStorage.deleteObject(k.provider, k.key).catch(() => { /* best effort */ });
            }
            for (const p of stagedLocal) {
                if (await timeline.isNamed({ localPath: p }).catch(() => true)) continue;
                try { fs.unlinkSync(p); } catch { /* already gone */ }
            }
        }
        throw err;
    }
}

module.exports = { parsePlaylist, producedFiles, checkDisk, aborted, publishRendition };
