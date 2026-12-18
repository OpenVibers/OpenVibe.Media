'use strict';

/**
 * On-demand frame evidence for completed Media video objects (plan-frames §3, docs/frames.md):
 *
 *   GET /v1/frames/:objectId?at_ms=N          media.frames-at-result@1, actual frame metadata
 *   GET /v1/frames/:objectId/image?at_ms=N    the WebP frame bytes
 *   GET /v1/frames/:objectId/assets/:leaf     a cached, same-object WebP asset
 *
 * A frame is rebuilt at the requested elapsed object millisecond from the object's current source (VOD, clip or
 * native video), encoded as WebP q72 at most 640 px, cached under OBJECTS_PATH/.frames by canonical object and
 * current source generation, and re-authorized on every metadata/image/asset read. Clips and recordings keep their
 * source policy. Active timeline recordings are deferred to the live timeline frame route when present.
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
const LEAF = /^f[a-f0-9]{12}-[a-f0-9]{32}\.webp$/;
const MAX_AT_MS = 9007199254740991;
const MAX_MEMORY = 64;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function frameError(status, code, detail) {
    return Object.assign(new Error(detail), { status, code });
}
const notFound = (detail = 'Frame not found') => frameError(404, 'resource.not_found', detail);
const notAvailable = (detail = 'No frame is available at that time') => frameError(404, 'frames.not_available', detail);
const vodGone = (detail = 'The source video is gone and no retained frame exists') => frameError(410, 'frames.vod_gone', detail);
const invalid = (detail = 'at_ms must be a nonnegative integer') => frameError(400, 'frames.invalid_request', detail);

const framesRoot = () => path.join(path.resolve(config.objects.path), '.frames');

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

function createFrameService({ database = db, objectAccess = access, deriveJobs = derive, config: cfg = config } = {}) {
    const root = () => path.join(path.resolve(cfg.objects.path), '.frames');
    const memory = new Map();   // object|at|generation -> { bytes, width, height, leaf }
    const inflight = new Map();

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
        if (!OBJECT.test(String(objectId || ''))) throw notFound();
        let obj;
        try { obj = await objectAccess.objectFor(objectId, principal); } catch { throw notFound(); }
        if (!obj || !isVideoObject(obj) || await database.isSandboxTenant?.(obj.app_id)) throw notFound();
        await sourcePolicy(obj, principal);
        return obj;
    }

    async function isActiveRecording(obj) {
        if (!obj) return false;
        const row = await database.get(`SELECT 1 AS active FROM media_recordings WHERE object_id = ? AND state = 'open'
            UNION ALL
            SELECT 1 AS active FROM media_recording_parts p JOIN media_recordings r ON r.object_id = p.recording_object_id
                JOIN vods v ON v.id = p.vod_id WHERE v.object_id = ? AND r.state = 'open' LIMIT 1`, [obj.id, obj.id]).catch(() => null);
        return !!row;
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

    function frameResult(obj, atMs, width, height, leaf) {
        return {
            object_id: obj.id,
            at_ms: atMs,
            frame: {
                id: leaf.replace(/\.webp$/, ''),
                at_ms: atMs,
                width,
                height,
                mime: 'image/webp',
                url: `/v1/frames/${obj.id}/assets/${leaf}`,
                score: null,
                reasons: ['rebuilt'],
                source: 'vod_rebuilt',
            },
        };
    }

    async function extract(obj, atMs, source, generation) {
        const dir = path.join(root(), '.work');
        await fs.mkdir(dir, { recursive: true });
        const tmp = path.join(dir, `frame-${crypto.randomUUID()}.png`);
        try {
            const r = await deriveJobs.ffmpeg(['-y', '-nostdin', '-v', 'error', ...deriveJobs.inputArgs(source),
                '-ss', (atMs / 1000).toFixed(3), '-i', source.input, '-frames:v', '1', '-an', '-sn', '-dn',
                '-vf', 'scale=640:640:force_original_aspect_ratio=decrease', '-f', 'image2', '-c:v', 'png', tmp,
            ], { timeoutMs: 30000 });
            if (!r.ok || !deriveJobs.existing(tmp)) {
                const noVideo = /matches no streams|0:v:0|Invalid data found/i.test(String(r.stderr || ''));
                throw noVideo ? notAvailable('The source has no decodable video picture') : frameError(503, 'frames.unavailable', 'Frame extraction failed');
            }
            const png = await fs.readFile(tmp);
            const meta = await sharp(png, { limitInputPixels: 640 * 640 }).metadata().catch(() => null);
            if (!meta || !meta.width || !meta.height) throw frameError(503, 'frames.unavailable', 'Frame encoding failed');
            const bytes = await sharp(png, { limitInputPixels: 640 * 640 }).webp({ quality: 72 }).toBuffer();
            const leaf = `f${generation.slice(0, 12)}-${sha256(bytes).slice(0, 32)}.webp`;
            const dest = framePath(obj.app_id, obj.id, leaf);
            if (!within(root(), dest)) throw frameError(503, 'frames.unavailable', 'Frame cache path is invalid');
            await fs.mkdir(path.dirname(dest), { recursive: true });
            if (!fsSync.existsSync(dest)) {
                const tmpDest = dest + '.' + crypto.randomUUID() + '.tmp';
                try {
                    await fs.writeFile(tmpDest, bytes, { mode: 0o640, flag: 'wx' });
                    try { await fs.rename(tmpDest, dest); }
                    catch { if (!fsSync.existsSync(dest)) throw frameError(503, 'frames.unavailable', 'Frame cache write failed'); }
                } finally { await fs.unlink(tmpDest).catch(() => {}); }
            }
            return { bytes, width: Number(meta.width), height: Number(meta.height), leaf };
        } finally {
            await fs.unlink(tmp).catch(() => {});
        }
    }

    async function resolveForRead(objectId, principal) {
        const obj = await authorize(objectId, principal);
        let source = null;
        try { source = await deriveJobs.resolveSource(obj); } catch { source = null; }
        const generation = source ? await sourceGeneration(obj, source) : null;
        return { obj, source, generation };
    }

    async function buildFrame(obj, atMs, source, generation) {
        let info;
        try { info = await deriveJobs.probeStreams(source, { timeoutMs: 30000 }); }
        catch { throw frameError(503, 'frames.unavailable', 'The source video could not be probed'); }
        if (!info || !info.video) throw notAvailable('The source has no video stream');
        const md = model.parseJson(obj.metadata, {});
        const duration = Number(info.duration) || Number(md.duration_seconds) || 0;
        if (!(duration > 0)) throw notAvailable('The source has no known duration');
        const maxMs = Math.round(duration * 1000);
        if (atMs >= maxMs) throw notAvailable('at_ms is outside the playable duration');
        const key = `${obj.id}|${atMs}|${generation}`;
        if (memory.has(key)) {
            const hit = memory.get(key);
            memory.delete(key); memory.set(key, hit);
            return hit;
        }
        if (inflight.has(key)) return await inflight.get(key);
        const work = (async () => {
            const got = await extract(obj, atMs, source, generation);
            while (memory.size >= MAX_MEMORY) memory.delete(memory.keys().next().value);
            memory.set(key, got);
            return got;
        })().finally(() => inflight.delete(key));
        inflight.set(key, work);
        return await work;
    }

    async function frameAt(objectId, atMs, principal) {
        if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs > MAX_AT_MS) throw invalid();
        const authorized = await authorize(objectId, principal);
        if (await isActiveRecording(authorized)) return { active: true };
        const source = await deriveJobs.resolveSource(authorized).catch(() => null);
        if (!source) throw vodGone();
        const generation = await sourceGeneration(authorized, source);
        const got = await buildFrame(authorized, atMs, source, generation);
        return frameResult(authorized, atMs, got.width, got.height, got.leaf);
    }

    async function frameImage(objectId, atMs, principal) {
        if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs > MAX_AT_MS) throw invalid();
        const authorized = await authorize(objectId, principal);
        if (await isActiveRecording(authorized)) return { active: true };
        const source = await deriveJobs.resolveSource(authorized).catch(() => null);
        if (!source) throw vodGone();
        const generation = await sourceGeneration(authorized, source);
        const got = await buildFrame(authorized, atMs, source, generation);
        return { bytes: got.bytes, mime: 'image/webp' };
    }

    async function frameAsset(objectId, leaf, principal) {
        if (!OBJECT.test(String(objectId || '')) || !LEAF.test(String(leaf || ''))) throw notFound();
        const obj = await authorize(objectId, principal);
        if (await isActiveRecording(obj)) return { active: true };
        const source = await deriveJobs.resolveSource(obj).catch(() => null);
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
        return { bytes, mime: 'image/webp' };
    }

    return { authorize, isActiveRecording, frameAt, frameImage, frameAsset };
}

module.exports = { createFrameService, LEAF, frameError };
