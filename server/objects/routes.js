/**
 * OpenVibe.Media — Object API v2 (mounted at /api/v2/:app/objects; docs/object-model.md)
 *
 * POST   /                    init upload → { id, object, upload: { method, url, token, expires_at, max_bytes, … } }
 *                              (objects over MEDIA_OBJECT_MAX_MB, or { multipart: true }: a multipart session)
 * POST   /:id/upload-url      a fresh presigned single-PUT URL (scoped to tenant, object and size; ?ttl)
 * PUT    /:id/content         the bytes (single part; sha256 computed; size + quota + content type checked)
 * POST   /:id/complete        verify (expected hash, invariant, quota, content bytes) → lifecycle ready
 * POST   /:id/multipart                         start a multipart session { part_size } → upload_id, token
 * GET    /:id/multipart/:uploadId               session: parts received (sha256), `missing` (resume)
 * PUT    /:id/multipart/:uploadId/parts/:n      one part (exact size; X-Content-SHA256 optional)
 * POST   /:id/multipart/:uploadId/complete      assemble + the same checks as complete → ready
 * DELETE /:id/multipart/:uploadId               abort (parts deleted; the object stays uploading)
 * GET    /:id                 metadata (id = med_… or legacy:<app>:<kind>:<id>)
 * GET    /                    cursor list (?namespace&kind&visibility&status&owner&user_id&include_deleted&limit&cursor)
 * DELETE /:id                 soft delete (bytes kept MEDIA_DELETE_RETENTION_DAYS); 409 when held
 * POST   /:id/restore         undo a soft delete inside the retention period
 * PUT    /:id/visibility      { visibility }: open or close a native object (only the service it belongs to; a review's
 *                              closing stands; an image opened is reviewed first; closed: purged from Cloudflare's cache)
 * POST   /:id/rotate          turn a ready JPEG/PNG/WebP picture 90/180/270 degrees (owner only; audited;
 *                              Idempotency-Key or If-Match: turn_tag makes a retry answer once)
 * GET    /:id/download        302 to the public location, or a signed short-lived URL for private objects
 * GET    /:id/holds           retention holds (?all=1 includes released), and the holds a clip inherits from its VOD
 * POST   /:id/holds           place a hold  { kind, reason, note, placed_by | created_by }   (app key only)
 * DELETE /:id/holds/:holdId   release it                                                      (app key only)
 *                              Staff place and release holds by vod/clip id at /api/v1/:app/admin/storage/holds.
 *
 * Auth: the app's API key, or a Network token holding the route's verb for the object's namespace
 * (server/auth.js VERBS): write (init, content, complete, multipart) media.object.upload; read
 * (metadata, download, holds) media.object.read; list media.object.list; delete and restore
 * media.object.delete. The older ids keep granting the newer verbs (read lists, upload deletes).
 * Init takes `namespace` (the tenant's root by default, or a name below it; objects/namespaces.js),
 * reserves its declared size against every quota from there up to the tenant, and complete settles
 * the reservation against the bytes received. Developer-project tenants
 * (:app = prj_<ULID>) take their project's app tokens only (server/auth.js); their sandbox
 * objects are served only through signed URLs, whatever their visibility. X-OV-Subject names the
 * owner (usr_…); X-OV-User-Id (app key only) acts as one of the app's users. The
 * content PUT and complete also accept the upload token handed out at init (a presigned
 * URL), and the multipart routes the session token, so a browser can send the bytes directly.
 *
 * Public bytes: GET /o/:id (publicRouter) — public/unlisted objects openly,
 * private ones only with a valid ?exp&sig from /download. With MEDIA_HLS_ENABLED, the object's timeline as HLS
 * under the same check: /o/:id/master.m3u8, /o/:id/source/index.m3u8,
 * /o/:id/source/{init.mp4,init-head.mp4,init-tail.mp4,NNNNNN.m4s}.
 */
'use strict';

const express = require('express');
const fs = require('fs');
const { pipeFile } = require('./pipe-file');
const { parseRangeHeader, matchesUpstreamRange } = require('../range-cap');
const path = require('path');
const crypto = require('crypto');
const { ids, http } = require('openvibe-contracts');
const cache = require('openvibe-shared/cache-policy');
const db = require('../db/database');
const config = require('../config');
const model = require('./model');
const invariant = require('./invariant');
const signing = require('./signing');
const hls = require('./hls');
const ctypes = require('./content-type');
const multipart = require('./multipart');
const namespaces = require('./namespaces');
const uploadSessions = require('./upload-sessions');
const { contentDisposition } = require('./disposition');
const { tenantAuth, tenantCors, tenantPath, namespaceGrant } = require('../auth');
const { announce } = require('../announce');
const { limits } = require('../actor-limits');
const review = require('./review');
const aiTraining = require('../ai-training');

const MB = 1024 * 1024;
// Each route checks its verb for the namespace it works in (the object's, or the one init names).
const upload = tenantAuth({ verb: 'write', namespaced: true, project: true });
const read = tenantAuth({ verb: 'read', namespaced: true, project: true });
const list = tenantAuth({ verb: 'list', namespaced: true, project: true });
const remove = tenantAuth({ verb: 'delete', namespaced: true, project: true });
const appOnly = tenantAuth();
const reviewView = tenantAuth({ capability: 'media.object.review.view', namespaced: true, project: true });
const reviewDecide = tenantAuth({ capability: 'media.object.review.decide', namespaced: true, project: true });
// Per-actor limits (server/actor-limits.js), after the credential and before the work. Reads take the
// defaults (MEDIA_LIMITS_MINUTE / _HOUR). An init reserves quota and makes a row, and each upload step
// writes or hashes bytes, so the upload routes allow a steady app a new object every two seconds at most.
const UPLOAD = { minute: 30, hour: 600 };
// A first-party service that stores whole sites (12-11: Space's SPACE_OBJECT_STORE=media wrote a 144-file backfill and got
// 429 after 54; a deploy may hold thousands of files, Space's own quota allows 50,000 a project): its own, higher
// numbers. Space limits its people itself; this is the network's hosting writing on their behalf.
const BULK_SERVICES = new Set(['svc:space', 'svc:host', 'svc:media-hub']);
const BULK_UPLOAD = { minute: 1200, hour: 40000 };
const BULK_LIST = { minute: 1200, hour: 40000 };
const isBulk = (req) => !!(req.principal && BULK_SERVICES.has(req.principal.sub));
/** The upload limit for this caller: a bulk-hosting service's own numbers, else `numbers`. */
function uploadLimits(name, numbers) {
    const normal = limits(name, numbers);
    const bulk = limits(`${name}.bulk`, BULK_UPLOAD);
    return (req, res, next) => (isBulk(req) ? bulk : normal)(req, res, next);
}

function problem(res, status, code, detail, extra) {
    return http.sendProblem(res, status, code, { detail, extra });
}

/** Owner subject from X-OV-Subject: 'usr_…' or 'user:usr_…'. undefined = malformed. */
function subjectFrom(req) {
    const raw = req.headers['x-ov-subject'];
    if (raw == null || raw === '') return null;
    const s = String(raw).trim();
    const parsed = ids.parseSubject(s);
    if (parsed && parsed.type === 'user') return parsed.id;
    return ids.isSubjectId('user', s) ? s : undefined;
}

// An app acting for one of its users (X-OV-User-Id) sees public/unlisted objects
// plus that user's own; the app itself and service principals see the namespace.
// A sound's render holds its maker's private draft (title, sound id, cuts): a caller acting for a person, also one
// named only in X-OV-Subject, sees it only when the sound is theirs, as the sounds API asks (sounds/routes.js personOf).
function canSee(req, obj) {
    if (require('../jobs/derive').isSoundRender(obj)) {
        const person = require('../sounds/routes').personOf(req);
        if (person && !require('../sounds/routes').ownedBy(person, obj)) return false;
    }
    return req.authType !== 'user' || obj.visibility !== 'private' || (obj.owner_user_id != null && obj.owner_user_id === req.userId);
}
function canWrite(req, obj) {
    return req.authType !== 'user' || (obj.owner_user_id != null && obj.owner_user_id === req.userId);
}

/** The object named in the URL, in this tenant and visible to the caller, if the caller may `verb` in its namespace (else answered). */
async function load(req, res, verb = 'read') {
    const obj = await model.resolveObject(String(req.params.id || ''), req.appId);
    if (!obj || !canSee(req, obj)) { problem(res, 404, 'media.object.not_found', 'No such object in this namespace'); return null; }
    const g = await namespaceGrant(req, verb, obj.namespace);
    if (!g.allowed) { problem(res, 403, g.code, g.reason); return null; }
    // A sound's render is read only while its maker may still quote every source (server/sounds/routes.js).
    if (verb === 'read' && await require('../sounds/routes').renderRefused(req, obj)) { problem(res, 404, 'media.object.not_found', 'No such object in this namespace'); return null; }
    return obj;
}

/** The token-bearing request's object and tenant; the URL must address that tenant. */
async function tokenTenant(req, res, obj) {
    // A developer-project tenant is addressed by its project id, whichever of its production/sandbox rows holds the object.
    const app = obj ? await db.getApp(obj.app_id) : null;
    if (!app || tenantPath(app) !== String(req.params.app || '')) { res.status(404).json({ error: 'Unknown app' }); return false; }
    req.appId = app.app_id;
    req.appPath = tenantPath(app);
    req.appRow = app;
    req.authType = 'upload_token';
    return true;
}

/** Upload token (a presigned URL from init or /upload-url) or the usual tenant credential with media.object.upload. */
async function contentAuth(req, res, next) {
    const token = req.query.token || req.headers['x-upload-token'];
    if (!token) return upload(req, res, next);
    const id = String(req.params.id || '');
    const obj = await model.getObject(id);
    // Scoped to tenant + object + size: a token for another object, tenant or size never verifies.
    const size = obj && Number(obj.size_bytes) > 0 ? Number(obj.size_bytes) : 0;
    if (!obj || !signing.verifyUploadToken(id, token, { tenant: obj.app_id, size })) return problem(res, 401, 'media.upload_token.invalid', 'Upload token is invalid or expired');
    if (await tokenTenant(req, res, obj)) next();
}

/** Multipart session token (from POST /:id/multipart) or the usual tenant credential with `verb`. */
function multipartAuth(verb) {
    const fallback = tenantAuth({ verb, namespaced: true, project: true });
    return async (req, res, next) => {
        const token = req.query.token || req.headers['x-upload-token'];
        if (!token) return fallback(req, res, next);
        const obj = await model.getObject(String(req.params.id || ''));
        const session = await multipart.getSession(String(req.params.uploadId || ''));
        const ok = obj && session && session.object_id === obj.id && signing.verifyMultipartToken(token, {
            tenant: obj.app_id, objectId: obj.id, uploadId: session.id, totalSize: session.total_size,
        });
        if (!ok) return problem(res, 401, 'media.upload_token.invalid', 'Upload token is invalid or expired');
        if (await tokenTenant(req, res, obj)) next();
    };
}

function apiBase(req) {
    return `${config.publicUrl}/api/v2/${encodeURIComponent(req.appPath || req.appId)}/objects`;
}

/** A presigned single-PUT URL for this object: { method, url, token, expires_at, max_bytes, content_type }. */
function presignedPut(req, obj, ttlS) {
    const size = Number(obj.size_bytes) > 0 ? Number(obj.size_bytes) : 0;
    const tok = signing.uploadToken(obj.id, ttlS, { tenant: obj.app_id, size });
    return {
        method: 'PUT',
        url: `${apiBase(req)}/${obj.id}/content?token=${encodeURIComponent(tok.token)}`,
        token: tok.token,
        expires_at: tok.expires_at,
        max_bytes: size || config.objects.maxUploadMb * MB,
        content_type: obj.mime_type || null,
    };
}

/** Public shape of a multipart session plus what a client needs to send it (URLs carry the session token). */
async function multipartPublic(req, obj, session, { parts = true } = {}) {
    const tok = signing.multipartToken({ tenant: obj.app_id, objectId: obj.id, uploadId: session.id, totalSize: session.total_size, expiresAt: Date.parse(String(session.expires_at).replace(' ', 'T') + 'Z') });
    const u = `${apiBase(req)}/${obj.id}/multipart/${session.id}`;
    const q = `token=${encodeURIComponent(tok.token)}`;
    return {
        ...await multipart.sessionPublic(session, { parts }),
        token: tok.token,
        part_url_template: `${u}/parts/{part_number}?${q}`,
        status_url: `${u}?${q}`,
        complete_url: `${u}/complete?${q}`,
        abort_url: `${u}?${q}`,
    };
}

function sanitizeFilename(name) {
    if (name == null || name === '') return null;
    return path.basename(String(name)).replace(/[^\w.\- ]/g, '_').slice(0, 200) || null;
}

/**
 * Room for `bytes` (and `objects` new objects) in `namespace`: every quota from there up to the
 * tenant, and the policy's max_object_bytes (objects/namespaces.checkQuota). Answers 413 when not.
 */
async function quotaCheck(req, res, namespace, opts) {
    return await withQuota(req, res, namespace, opts) !== undefined;
}

/**
 * The quota check and the write it admits in one transaction, under the tenant's quota lock (namespaces.checkQuota):
 * a racing upload or restore of the same tenant checks after this one commits. `opts` may be an async function, read
 * inside the transaction. Answers 413 and returns undefined when there is no room; else what `write` returned.
 */
async function withQuota(req, res, namespace, opts, write = async () => true) {
    const out = await db.getDb().tx(async () => {
        const q = await namespaces.checkQuota(req.appRow, namespace, typeof opts === 'function' ? await opts() : opts);
        return q ? { q } : { value: await write() };
    });
    if (out.q) { problem(res, out.q.status, out.q.code, out.q.detail, out.q.extra); return undefined; }
    return out.value;
}

/** An upload step that has no reservation (it was released at abort) takes one again, checked like init. */
async function reserveAgain(req, res, obj, bytes) {
    return await withQuota(req, res, obj.namespace, async () => ({ bytes, objects: await namespaces.reservation(obj.id) ? 0 : 1, excludeId: obj.id }),
        async () => { await namespaces.reserve(obj, bytes); return true; }) === true;
}

// ── Content upload (mounted ahead of the JSON body parser — see index.js) ──

/** Stream the request body to `tmp`, hashing as it goes; stop past `cap` bytes. */
function receive(req, tmp, cap, onProgress) {
    return new Promise((resolve) => {
        const hash = crypto.createHash('sha256');
        const out = fs.createWriteStream(tmp);
        let n = 0, done = false;
        const finish = (r) => { if (!done) { done = true; resolve(r); } };
        // Failures settle once the file handle is closed, so the caller's unlink cannot race the open.
        const fail = (r) => { if (done) return; if (out.closed) return finish(r); out.once('close', () => finish(r)); out.destroy(); };
        req.on('data', (chunk) => {
            if (done) return;
            n += chunk.length;
            if (n > cap) { req.unpipe(out); req.resume(); return fail({ error: 'too_large' }); }
            hash.update(chunk);
            if (onProgress) onProgress();   // the bytes are moving: the upload is a protected session
        });
        req.on('aborted', () => fail({ error: 'aborted' }));
        req.on('error', () => fail({ error: 'aborted' }));
        out.on('error', (e) => fail({ error: 'write', message: e.message }));
        out.on('finish', () => finish({ bytes: n, sha256: hash.digest('hex') }));
        req.pipe(out);
    });
}

async function putContent(req, res) {
    const obj = await load(req, res, 'write');
    if (!obj) { req.resume(); return; }
    if (!canWrite(req, obj)) { req.resume(); return problem(res, 403, 'media.object.forbidden', 'Not your object'); }
    if (obj.legacy_ref) { req.resume(); return problem(res, 409, 'media.object.legacy_managed', 'This object is written through the v1 API'); }
    if (obj.lifecycle_status !== 'uploading') { req.resume(); return problem(res, 409, 'media.object.not_uploading', `Object is ${obj.lifecycle_status}`); }

    const declared = Number(obj.size_bytes) > 0 ? Number(obj.size_bytes) : null;
    const single = config.objects.maxUploadMb * MB;
    if (declared && declared > single) {
        res.set('Connection', 'close'); req.resume();
        return problem(res, 413, 'media.object.too_large', `Objects over ${single} bytes are uploaded in parts: POST /${obj.id}/multipart`);
    }
    if (await multipart.activeFor(obj.id)) { req.resume(); return problem(res, 409, 'media.upload.multipart_active', 'A multipart upload is open for this object: complete or abort it first'); }
    const cap = declared || single;
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > cap) {
        res.set('Connection', 'close'); req.resume();
        return problem(res, 413, 'media.object.too_large', `At most ${cap} bytes`);
    }
    // No type declared at init: the request's Content-Type becomes it, and must suit the kind.
    const headerType = ctypes.normalize(req.headers['content-type']);
    const effectiveType = obj.mime_type || headerType || 'application/octet-stream';
    const typeProblem = ctypes.kindProblem(obj.kind, obj.mime_type || headerType);
    if (typeProblem) { req.resume(); return problem(res, 415, 'media.object.unsupported_type', typeProblem); }

    const tmpDir = path.join(config.objects.path, '.tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `${obj.id}-${crypto.randomBytes(4).toString('hex')}`);
    await namespaces.touch(obj.id);   // the upload is active: its reservation does not expire under it
    // The bytes are moving: a restart of Media would cut this upload (server/protected-sessions.js).
    uploadSessions.begin(obj.id, 'object');
    let got;
    try {
        got = await receive(req, tmp, cap, () => uploadSessions.touch(obj.id));
    } finally {
        uploadSessions.end(obj.id);
    }
    const drop = () => { try { fs.unlinkSync(tmp); } catch { /* not written */ } };
    if (got.error) {
        drop();
        if (got.error === 'too_large') { res.set('Connection', 'close'); return problem(res, 413, 'media.object.too_large', `At most ${cap} bytes`); }
        return problem(res, 400, 'media.object.upload_interrupted', got.message || 'Upload did not complete');
    }
    if (declared && got.bytes !== declared) { drop(); return problem(res, 400, 'media.object.size_mismatch', `Declared ${declared} bytes, received ${got.bytes}`); }
    if (!got.bytes) { drop(); return problem(res, 400, 'media.object.empty', 'No bytes received'); }
    // The object may have been completed, deleted or expired while the bytes streamed in.
    const current = await model.getObject(obj.id);
    if (!current || current.lifecycle_status !== 'uploading') { drop(); return problem(res, 409, 'media.object.not_uploading', `Object is ${current ? current.lifecycle_status : 'gone'}`); }
    // The real size replaces the declared one in this upload's reservation.
    try {
        const dest = model.objectFilePath(obj);
        const stored = await withQuota(req, res, obj.namespace, async () => ({ bytes: got.bytes, objects: await namespaces.reservation(obj.id) ? 0 : 1, excludeId: obj.id }), async () => {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.renameSync(tmp, dest);
            await model.updateObject(obj.id, {
                size_bytes: got.bytes, content_hash: got.sha256, mime_type: effectiveType,
                canonical_provider: 'local', canonical_key: dest,
            });
            await model.upsertLocation(obj.id, { provider: 'local', key: dest, state: 'present', size_bytes: got.bytes, checksum: got.sha256, verified: true });
            await namespaces.reserve(current, got.bytes);
            return true;
        });
        if (!stored) { drop(); return; }
        res.json({ id: obj.id, size_bytes: got.bytes, content_hash: got.sha256 });
    } catch (err) {
        drop();
        console.error('[Objects] content store error:', err.message);
        problem(res, 500, 'media.object.store_failed', 'Failed to store content');
    }
}

// ── API router ───────────────────────────────────────────────

// Every handler may be async: a step that fails (a database read, a check, a quota transaction) reaches `failed` below
// as a 500 problem, instead of leaving the request without an answer (Express 4 does not catch a rejected promise).
const { asyncRouter, wrapHandler } = require('openvibe-sdk/site');
const router = asyncRouter(express.Router({ mergeParams: true }));
router.use(tenantCors);

// Image clients that remove EXIF must first bake its orientation into pixels. Keep this operation in Media so
// uploads from other first-party services use the exact same decoder limits and orientation behavior.
router.post('/normalize-image', upload, limits('media.object.upload', UPLOAD),
    express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '8mb' }), async (req, res) => {
        try {
            if (!Buffer.isBuffer(req.body) || req.body.length === 0) return problem(res, 400, 'media.image.invalid', 'Image bytes are required');
            const normalized = await require('../images/orientation').normalizeImage(req.body, req.get('content-type'));
            return res.status(200).type(req.get('content-type')).set('Cache-Control', 'no-store').send(normalized);
        } catch (err) {
            return problem(res, 415, 'media.image.invalid', err.message || 'Image could not be normalized');
        }
    });

router.post('/', upload, uploadLimits('media.object.upload', UPLOAD), async (req, res) => {
    try {
        const b = req.body || {};
        const kind = String(b.kind || 'file');
        if (!model.KINDS.includes(kind)) return problem(res, 400, 'media.object.invalid', `kind must be one of ${model.KINDS.join(', ')}`);
        const visibility = String(b.visibility || 'private');
        if (req.appId === 'locker' && (kind !== 'file' || visibility !== 'private' || b.mime_type !== 'application/octet-stream')) {
            return problem(res, 422, 'media.locker.opaque', 'Locker stores private opaque files only');
        }
        if (!model.VISIBILITIES.includes(visibility)) return problem(res, 400, 'media.object.invalid', 'visibility must be public, unlisted or private');
        // The namespace: the tenant's root unless the body names one below it; the caller must hold write there.
        const named = namespaces.resolveName(req.appRow, b.namespace);
        if (named.error) return problem(res, 400, 'media.namespace.invalid', named.error);
        const namespace = named.namespace;
        const g = await namespaceGrant(req, 'write', namespace);
        if (!g.allowed) return problem(res, 403, g.code, g.reason);
        // A named zone (ADR-031 amendment): it must exist and be active, and it holds private objects only.
        const zone = named.zone ? await require('../s3/zones').byId(named.zone) : null;
        if (named.zone && (!zone || zone.state !== 'active' || zone.namespace !== namespace)) return problem(res, 404, 'media.zone.unknown', `no active zone ${named.zone} in this environment`);
        if (zone && visibility !== 'private') return problem(res, 422, 'media.zone.private', 'a named zone holds private objects only');
        const policy = await namespaces.effectivePolicy(req.appId, namespace);
        if (Array.isArray(policy.kinds) && !policy.kinds.includes(kind)) return problem(res, 422, 'media.namespace.policy_denied', `${namespace} takes kinds ${policy.kinds.join(', ') || '(none)'}`);
        if (Array.isArray(policy.visibilities) && !policy.visibilities.includes(visibility)) return problem(res, 422, 'media.namespace.policy_denied', `${namespace} takes visibilities ${policy.visibilities.join(', ') || '(none)'}`);
        let size = 0;
        if (b.size_bytes != null) {
            size = Number(b.size_bytes);
            if (!Number.isInteger(size) || size < 1) return problem(res, 400, 'media.object.invalid', 'size_bytes must be a positive integer');
        }
        const max = config.objects.maxUploadMb * MB;
        const wantParts = b.multipart === true || b.multipart === 'true';
        if (wantParts && !size) return problem(res, 400, 'media.object.invalid', 'A multipart upload needs size_bytes');
        if (!wantParts && size > max) return problem(res, 413, 'media.object.too_large', `Single-part uploads are limited to ${max} bytes; send multipart: true for larger objects`);
        if (wantParts && size > config.objects.multipartMaxMb * MB) return problem(res, 413, 'media.object.too_large', `Objects are limited to ${config.objects.multipartMaxMb * MB} bytes`);
        if (size && invariant.wouldViolate({ kind, visibility, size_bytes: size })) {
            return problem(res, 422, 'media.invariant.public_object_too_large', `Public playback objects are limited to ${config.objects.publicMaxMb} MB`);
        }
        if (b.content_hash != null && !/^[a-f0-9]{64}$/i.test(String(b.content_hash))) return problem(res, 400, 'media.object.invalid', 'content_hash must be a sha256 hex digest');
        if (b.metadata != null && (typeof b.metadata !== 'object' || Array.isArray(b.metadata) || JSON.stringify(b.metadata).length > 16384)) {
            return problem(res, 400, 'media.object.invalid', 'metadata must be an object of at most 16 KB');
        }
        const subject = subjectFrom(req);
        if (subject === undefined) return problem(res, 400, 'media.object.invalid', 'X-OV-Subject must be a user subject (usr_…)');

        const declared = b.mime_type && /^[\w.+-]+\/[\w.+-]+$/.test(String(b.mime_type)) ? String(b.mime_type).toLowerCase() : null;
        // A file sent without a type, or as a generic blob, takes the type its name says (a font, an icon …).
        const mime = declared && declared !== 'application/octet-stream' ? declared : (ctypes.typeFromName(b.filename) || declared);
        if (mime) {
            const why = ctypes.kindProblem(kind, mime);
            if (why) return problem(res, 415, 'media.object.unsupported_type', why);
        }
        if (b.upload_ttl != null && !(Number(b.upload_ttl) >= 60 && Number(b.upload_ttl) <= 86400)) return problem(res, 400, 'media.object.invalid', 'upload_ttl must be 60-86400 seconds');
        const userId = req.authType === 'user' ? req.userId : (Number.isInteger(Number(b.user_id)) && Number(b.user_id) > 0 ? Number(b.user_id) : null);
        if (b.content_hash && !['1', 'true'].includes(String(b.keep_both || '').toLowerCase()) && (subject || userId)) {
            const ownerWhere = [], ownerParams = [];
            if (subject) { ownerWhere.push('owner_subject = ?'); ownerParams.push(subject); }
            if (userId) { ownerWhere.push('owner_user_id = ?'); ownerParams.push(userId); }
            // A sound's render is never an upload's duplicate: it is no upload, and the answer would hand out its maker's
            // draft (title, sound id, cuts) to whoever names the maker's user id in the body and the render's hash, also
            // an app acting for another person (X-OV-Subject).
            const sounds = require('../sounds/schema');
            const existing = await db.get(`SELECT * FROM media_objects WHERE app_id = ? AND content_hash = ? AND lifecycle_status = 'ready'
                AND (${ownerWhere.join(' OR ')}) AND ${sounds.notRenderSql(await sounds.schema())} ORDER BY created_at DESC LIMIT 1`,
            [req.appId, String(b.content_hash).toLowerCase(), ...ownerParams]);
            if (existing) {
                const meta = model.parseJson(existing.metadata, {});
                const address = `${config.publicUrl}/me/objects/${encodeURIComponent(existing.id)}`;
                return res.json({ duplicate: true, id: existing.id, object: await model.objectPublic(existing), name: meta.filename || meta.title || existing.id,
                    date: existing.created_at, address, url: address });
            }
        }
        const metadata = { ...(b.metadata || {}) };
        const filename = sanitizeFilename(b.filename);
        if (filename) metadata.filename = filename;
        if (b.content_hash) metadata.expected_sha256 = String(b.content_hash).toLowerCase();
        if (req.principal) metadata.created_by = req.principal.sub;

        // The namespace row, the quota check, the object and its reservation commit together, so two
        // inits racing for the last of a quota cannot both get it.
        const made = await db.getDb().tx(async () => {
            const row = await namespaces.ensure(req.appRow, namespace);
            if (row.error) return { problem: { status: row.status, code: row.code, detail: row.error } };
            const q = await namespaces.checkQuota(req.appRow, namespace, { bytes: size, objects: 1 });
            if (q) return { problem: q };
            const newId = await model.createObject({
                app_id: req.appId, namespace, kind, owner_subject: subject, owner_app: req.appId, owner_user_id: userId,
                visibility, lifecycle_status: 'uploading', mime_type: mime, size_bytes: size, metadata,
            });
            // In a named zone the object lists over S3 under its id until a key is given (only S3 writes give one).
            if (zone) await db.run('UPDATE media_objects SET zone_id = ?, object_key = ? WHERE id = ?', [zone.id, newId, newId]);
            await namespaces.reserve(await model.getObject(newId), size);
            return { id: newId };
        });
        if (made.problem) return problem(res, made.problem.status, made.problem.code, made.problem.detail, made.problem.extra);
        const id = made.id;
        const obj = await model.getObject(id);
        // A visible upload is pending until Vision reviews it (objects/review.js). Private objects are not
        // reviewed and keep serving to their owner as before.
        if (visibility !== 'private' && review.enabled()) {
            await db.run("UPDATE media_objects SET review_status = 'pending' WHERE id = ?", [id]);
            obj.review_status = 'pending';
        }
        let session = null;
        if (wantParts) {
            session = await multipart.initiate(obj, { partSize: b.part_size });
            if (session.error) {
                await namespaces.settle(id);
                await db.run('DELETE FROM media_objects WHERE id = ?', [id]);         // nothing was stored for it
                return problem(res, session.status, session.code, session.error);
            }
        }
        const single = !wantParts ? presignedPut(req, obj, b.upload_ttl) : null;
        res.status(201).json({
            id,
            object: await model.objectPublic(obj),
            upload: {
                ...(single || { method: 'multipart', url: null, token: null, expires_at: null, max_bytes: size, content_type: mime }),
                complete_url: `${apiBase(req)}/${id}/complete`,
                multipart_url: `${apiBase(req)}/${id}/multipart`,
                ...(session ? { multipart: await multipartPublic(req, obj, session, { parts: false }) } : {}),
            },
        });
    } catch (err) {
        console.error('[Objects] init error:', err.message);
        problem(res, 500, 'media.object.init_failed', 'Failed to create object');
    }
});

/**
 * The checks every upload ends with (single PUT and multipart): expected sha256, the public-size
 * invariant, the quota, and whether the bytes are what their type says; then the ready transition,
 * its invariant row and the media.object.uploaded event commit together.
 */
async function completeUpload(req, res, obj, { expectedHash = null } = {}) {
    const loc = (await model.listLocations(obj.id)).find(l => l.provider === 'local' && l.state === 'present');
    if (!loc || !fs.existsSync(loc.key)) return problem(res, 409, 'media.object.no_content', 'PUT the content first');
    const md = model.parseJson(obj.metadata, {});
    const expected = String(expectedHash || md.expected_sha256 || '').toLowerCase();
    if (expected && expected !== obj.content_hash) {
        return problem(res, 422, 'media.object.hash_mismatch', 'Content hash does not match', { expected, actual: obj.content_hash });
    }
    if (invariant.wouldViolate(obj)) {
        return problem(res, 422, 'media.invariant.public_object_too_large', `Public playback objects are limited to ${config.objects.publicMaxMb} MB`);
    }
    // Reconciled against the bytes actually stored: the object's real size, everything else as it is now.
    if (!await quotaCheck(req, res, obj.namespace, { bytes: Number(obj.size_bytes) || 0, objects: await namespaces.reservation(obj.id) ? 0 : 1, excludeId: obj.id })) return;
    const typeWhy = ctypes.kindProblem(obj.kind, obj.mime_type) || ctypes.contentProblem(obj.kind, obj.mime_type, ctypes.readHead(loc.key));
    if (typeWhy) return problem(res, 415, 'media.object.content_mismatch', typeWhy);
    const { data: body } = await announce(req.appId, 'media.object.uploaded', {
        change: async () => {
            await model.updateObject(obj.id, { lifecycle_status: 'ready' });
            await namespaces.settle(obj.id);          // the ready object counts from now on
            await invariant.record(await model.getObject(obj.id));
        },
        payload: async () => await model.objectPublic(await model.getObject(obj.id)),
    });
    await namespaces.reconcileChain(req.appRow, obj.namespace);
    const current = await model.getObject(obj.id);
    // A new picture whose EXIF did not settle its orientation is offered to the owner's detector (pictures, part 3).
    // It is a network call to OpenVibe.AI, so it never holds the upload's answer; the detector itself records
    // "orientation unknown" even when the owner has it off, so a later batch finds the picture.
    if (config.orientation.enabled && current && current.kind === 'file' && /^image\/(jpeg|png|webp)$/i.test(current.mime_type || '')) {
        setImmediate(() => {
            require('../images/ai-orientation').createDetector({ config, db }).detect(current).catch((err) => {
                console.warn(`[Orientation] upload ${current.id}: ${String((err && err.message) || err).slice(0, 200)}`);
            });
        });
    }
    // A ready video's enrichment (the seek sprite) is queued now, after its review, not on the timed run
    // (MEDIA_ENRICH_ON_READY). It is read again there: one still under review, hidden or quarantined is not queued.
    const enrichNow = () => require('../jobs/enrich-backfill').queueReady(current.id)
        .catch(err => { if (!require('../jobs/queue').isFull(err)) console.warn(`[Objects] ${current.id}: queueing its enrichment failed: ${err.message}`); });
    if (current.review_status === 'pending') {
        const reviewed = await review.reviewObject(current);
        await enrichNow();
        return res.json(await model.objectPublic(reviewed));
    }
    await enrichNow();
    return res.json(body);
}

/** The object named in the URL, writable by this caller, native and still uploading (else answered). */
async function loadUploading(req, res) {
    const obj = await load(req, res, 'write');
    if (!obj) return null;
    if (!canWrite(req, obj)) { problem(res, 403, 'media.object.forbidden', 'Not your object'); return null; }
    if (obj.legacy_ref) { problem(res, 409, 'media.object.legacy_managed', 'This object is written through the v1 API'); return null; }
    if (obj.lifecycle_status !== 'uploading') { problem(res, 409, 'media.object.not_uploading', `Object is ${obj.lifecycle_status}`); return null; }
    return obj;
}

// Complete re-reads the stored bytes (type sniff, hash); twice the init rate leaves room for retries.
router.post('/:id/complete', contentAuth, tenantCors, limits('media.object.complete', { minute: 60, hour: 1200 }), async (req, res) => {
    try {
        const obj = await load(req, res, 'write');
        if (!obj) return;
        if (!canWrite(req, obj)) return problem(res, 403, 'media.object.forbidden', 'Not your object');
        if (obj.lifecycle_status === 'ready' && !obj.legacy_ref) return res.json(await model.objectPublic(obj));
        if (obj.legacy_ref || obj.lifecycle_status !== 'uploading') return problem(res, 409, 'media.object.not_uploading', `Object is ${obj.lifecycle_status}`);
        await completeUpload(req, res, obj, { expectedHash: req.body && req.body.content_hash });
    } catch (err) {
        console.error('[Objects] complete error:', err.message);
        problem(res, 500, 'media.object.complete_failed', 'Failed to complete upload');
    }
});

// ── Presigned single-PUT URL ─────────────────────────────────

router.post('/:id/upload-url', upload, limits('media.object.upload_url', UPLOAD), async (req, res) => {
    const obj = await loadUploading(req, res);
    if (!obj) return;
    const ttl = req.body && req.body.ttl != null ? Number(req.body.ttl) : (req.query.ttl != null ? Number(req.query.ttl) : undefined);
    if (ttl !== undefined && !(ttl >= 60 && ttl <= 86400)) return problem(res, 400, 'media.object.invalid', 'ttl must be 60-86400 seconds');
    if (Number(obj.size_bytes) > config.objects.maxUploadMb * MB) return problem(res, 413, 'media.object.too_large', 'This object is uploaded in parts: POST /multipart');
    // A fresh URL is a fresh attempt: the upload holds its declared size again (after an abort released it).
    const stored = Number((await db.get("SELECT size_bytes FROM media_locations WHERE object_id = ? AND provider = 'local' AND state = 'present'", [obj.id]) || {}).size_bytes) || 0;
    if (!await reserveAgain(req, res, obj, Math.max(Number(obj.size_bytes) || 0, stored))) return;
    res.json(presignedPut(req, obj, ttl));
});

// ── Multipart uploads ────────────────────────────────────────

const mpRead = multipartAuth('read');
const mpWrite = multipartAuth('write');

/** The session named in the URL, belonging to the object, still open (else answered). */
async function loadSession(req, res, obj, { open = true } = {}) {
    const session = await multipart.getSession(String(req.params.uploadId || ''));
    if (!session || session.object_id !== obj.id) { problem(res, 404, 'media.upload.not_found', 'No such upload for this object'); return null; }
    if (open && session.status === 'active' && multipart.isExpired(session)) await multipart.abort(session.id, 'expired');   // releases its reservation
    const now = await multipart.getSession(session.id);
    if (open && now.status !== 'active') { problem(res, 409, 'media.upload.not_active', `The upload is ${now.status}`); return null; }
    return now;
}

router.post('/:id/multipart', upload, limits('media.object.multipart', UPLOAD), async (req, res) => {
    try {
        const obj = await loadUploading(req, res);
        if (!obj) return;
        const b = req.body || {};
        let current = obj;
        if (!(Number(obj.size_bytes) > 0)) {
            // Created without a size: declare it now (the same checks init makes).
            const size = Number(b.size_bytes);
            if (!Number.isInteger(size) || size < 1) return problem(res, 400, 'media.object.invalid', 'size_bytes (a positive integer) is required');
            if (size > config.objects.multipartMaxMb * MB) return problem(res, 413, 'media.object.too_large', `Objects are limited to ${config.objects.multipartMaxMb * MB} bytes`);
            if (invariant.wouldViolate({ kind: obj.kind, visibility: obj.visibility, size_bytes: size })) {
                return problem(res, 422, 'media.invariant.public_object_too_large', `Public playback objects are limited to ${config.objects.publicMaxMb} MB`);
            }
            if (!await reserveAgain(req, res, obj, size)) return;
            await model.updateObject(obj.id, { size_bytes: size });
            current = await model.getObject(obj.id);
        } else if (b.size_bytes != null && Number(b.size_bytes) !== Number(obj.size_bytes)) {
            return problem(res, 400, 'media.object.size_mismatch', `The object declares ${obj.size_bytes} bytes`);
        } else if (!await reserveAgain(req, res, obj, Number(obj.size_bytes))) {
            return;       // a session after an abort holds the declared size again
        }
        const session = await multipart.initiate(current, { partSize: b.part_size });
        if (session.error) return problem(res, session.status, session.code, session.error);
        res.status(201).json(await multipartPublic(req, current, session, { parts: false }));
    } catch (err) {
        console.error('[Objects] multipart init error:', err.message);
        problem(res, 500, 'media.upload.init_failed', 'Failed to start the upload');
    }
});

router.get('/:id/multipart/:uploadId', mpRead, limits('media.object.multipart_read'), async (req, res) => {
    const obj = await load(req, res, 'read');
    if (!obj) return;
    const session = await loadSession(req, res, obj, { open: false });
    if (!session) return;
    if (session.status === 'active' && multipart.isExpired(session)) await multipart.abort(session.id, 'expired');
    res.json(await multipart.sessionPublic(await multipart.getSession(session.id)));
});

// Assembling concatenates and hashes every part of an object up to MEDIA_MULTIPART_MAX_MB.
router.post('/:id/multipart/:uploadId/complete', mpWrite, tenantCors, limits('media.object.multipart_complete', UPLOAD), async (req, res) => {
    let session = null;
    try {
        // A repeat of a complete that already succeeded (its answer was lost on the way): the object as it is.
        const already = await model.resolveObject(String(req.params.id || ''), req.appId);
        const prior = already && await multipart.getSession(String(req.params.uploadId || ''));
        if (prior && prior.object_id === already.id && prior.status === 'completed' && already.lifecycle_status === 'ready' && canSee(req, already)) {
            return res.json(await model.objectPublic(already));
        }
        const obj = await loadUploading(req, res);
        if (!obj) return;
        session = await loadSession(req, res, obj);
        if (!session) return;
        if (!await multipart.beginComplete(session)) return problem(res, 409, 'media.upload.not_active', 'The upload is being completed already');
        const b = req.body || {};
        const dest = model.objectFilePath(obj);
        // The assembly is a long copy: a restart of Media would cut it (server/protected-sessions.js).
        uploadSessions.begin(`${session.id}:complete`, 'complete', { idleMs: uploadSessions.ASSEMBLY_IDLE_MS });
        let got;
        try {
            got = await multipart.assemble(session, dest, Array.isArray(b.parts) ? b.parts : null);
        } finally {
            uploadSessions.end(`${session.id}:complete`);
        }
        if (got.error) {
            await multipart.reopen(session);
            return problem(res, got.status, got.code, got.error, got.missing ? { missing: got.missing } : undefined);
        }
        await db.getDb().tx(async () => {
            await model.updateObject(obj.id, {
                size_bytes: got.bytes, content_hash: got.sha256, mime_type: obj.mime_type || 'application/octet-stream',
                canonical_provider: 'local', canonical_key: dest,
            });
            await model.upsertLocation(obj.id, { provider: 'local', key: dest, state: 'present', size_bytes: got.bytes, checksum: got.sha256, verified: true });
        });
        await multipart.finish(session);
        await completeUpload(req, res, await model.getObject(obj.id), { expectedHash: b.content_hash });
    } catch (err) {
        if (session) await multipart.reopen(session);
        console.error('[Objects] multipart complete error:', err.message);
        if (!res.headersSent) problem(res, 500, 'media.object.complete_failed', 'Failed to complete upload');
    }
});

// An abort deletes the parts and frees the reservation: a write, cheaper than an upload.
router.delete('/:id/multipart/:uploadId', mpWrite, limits('media.object.multipart_abort', { minute: 60, hour: 1200 }), async (req, res) => {
    const obj = await load(req, res, 'write');
    if (!obj) return;
    if (!canWrite(req, obj)) return problem(res, 403, 'media.object.forbidden', 'Not your object');
    const session = await loadSession(req, res, obj, { open: false });
    if (!session) return;
    if (session.status === 'completed') return problem(res, 409, 'media.upload.not_active', 'The upload is completed');
    await multipart.abort(session.id);          // parts deleted; the quota it held is released
    res.json(await multipart.sessionPublic(await multipart.getSession(session.id), { parts: false }));
});

// An operator re-run, and the direct category a caller already decided (the same three Vision stores). This is
// also how a consumer can enforce a label it got from Vision: the action is Media's, not the caller's.
// Re-run Vision on an object (no category body). A category decision is the operator route below, never
// an owner's write: releasing an evidence hold must not be something the object's owner can do.
router.post('/:id/review', upload, limits('media.object.review', { minute: 60, hour: 1200 }), async (req, res) => {
    try {
        const obj = await load(req, res, 'write');
        if (!obj) return;
        if (!canWrite(req, obj)) return problem(res, 403, 'media.object.forbidden', 'Not your object');
        if (req.body && req.body.category != null) return problem(res, 403, 'capability.denied', 'a category is an operator decision; use POST /review-decision');
        const out = await review.reviewObject(obj);
        return res.json(await model.objectPublic(out));
    } catch (err) {
        console.error('[Objects] review error:', err.message);
        return problem(res, 500, 'media.object.review_failed', 'The review could not be applied');
    }
});

// An operator's overruling category (fine or sex_acts releases the evidence hold; minor_sexual places it).
// Service principal only: the capability is Vision's, and an app key never sets req.principal.
router.post('/:id/review-decision', reviewDecide, async (req, res) => {
    try {
        if (!req.principal || !req.principal.sub) return problem(res, 403, 'capability.denied', 'an operator service token is required');
        const obj = await model.getObject(String(req.params.id || ''));
        if (!obj || obj.app_id !== req.appId) return problem(res, 404, 'media.object.not_found', 'No such object in this namespace');
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const category = String(b.category || '');
        if (!['fine', 'sex_acts', 'minor_sexual'].includes(category)) return problem(res, 400, 'media.object.invalid', 'category must be fine, sex_acts or minor_sexual');
        const reportId = b.report_id == null ? null : String(b.report_id);
        if (reportId && !/^vor_[0-9A-HJKMNP-TV-Z]{26}$/.test(reportId)) return problem(res, 400, 'media.object.invalid', 'report_id must be an operator report id');
        const decidedBy = b.decided_by == null ? req.principal.sub : String(b.decided_by).slice(0, 200);
        const out = await review.applyCategory(obj, category, reportId, { by: decidedBy });
        if (category === 'minor_sexual') console.error(`[Objects] ${obj.id} quarantined by ${decidedBy}; report ${reportId || '(none)'}`);
        return res.json(await model.objectPublic(out));
    } catch (err) {
        console.error('[Objects] review decision error:', err.message);
        return problem(res, 500, 'media.object.review_failed', 'The decision could not be applied');
    }
});

// A 60-second operator evidence view of a hidden or quarantined object. Only Vision's service token holds
// media.object.review.view; the view is logged (media_review_views plus a moderation event) before the URL
// is answered, and the URL's purpose is separate from every normal download signature.
router.post('/:id/operator-view', reviewView, async (req, res) => {
    try {
        if (!req.principal || !req.principal.sub) return problem(res, 403, 'capability.denied', 'an operator service token is required');
        const obj = await model.getObject(String(req.params.id || ''));
        if (!obj || obj.app_id !== req.appId) return problem(res, 404, 'media.object.not_found', 'No such object in this namespace');
        if (!['sex_acts', 'minor_sexual'].includes(obj.review_category) && !['hidden', 'quarantined'].includes(obj.review_status)) {
            return problem(res, 409, 'media.object.not_reviewed', 'only a hidden or quarantined object has an operator view');
        }
        const signed = signing.signedOperatorUrl(obj.id, 60);
        await review.logOperatorView({ obj, viewerSub: req.principal.sub, expiresAt: signed.expires_at });
        return res.json({ object_id: obj.id, review_category: obj.review_category, review_status: obj.review_status, expires_at: signed.expires_at, url: signed.url });
    } catch (err) {
        console.error('[Objects] operator view error:', err.message);
        return problem(res, 500, 'media.object.review_view_failed', 'The operator view could not be made');
    }
});

// A person (or their own service acting for them) can only ask about their own objects in this tenant.
router.get('/duplicates', read, limits('media.object.duplicates', { minute: 60, hour: 1200 }), async (req, res) => {
    const hash = String(req.query.sha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return problem(res, 400, 'media.object.invalid', 'sha256 must be a SHA-256 digest');
    if (req.authType !== 'user' || !Number.isSafeInteger(Number(req.userId)) || Number(req.userId) < 1) {
        return problem(res, 401, 'media.object.sign_in_required', 'Sign in to check your own uploads');
    }
    try {
        const obj = await db.get(`SELECT * FROM media_objects WHERE app_id = ? AND owner_user_id = ? AND content_hash = ?
            AND lifecycle_status = 'ready' ORDER BY created_at DESC LIMIT 1`, [req.appId, Number(req.userId), hash]);
        if (!obj) return res.json({ duplicate: false });
        const metadata = (() => { try { return JSON.parse(obj.metadata || '{}'); } catch { return {}; } })();
        return res.json({ duplicate: true, object: { id: obj.id, name: metadata.filename || metadata.title || obj.id,
            date: obj.created_at, address: `${config.publicUrl}/me/objects/${encodeURIComponent(obj.id)}`, url: `${config.publicUrl}/me/objects/${encodeURIComponent(obj.id)}` } });
    } catch (err) {
        console.error('[Objects] duplicate lookup error:', err.message);
        return problem(res, 500, 'media.object.duplicates_failed', 'Could not check your uploads');
    }
});

router.get('/', list, (() => { const normal = limits('media.object.list'); const bulk = limits('media.object.list.bulk', BULK_LIST); return (req, res, next) => (isBulk(req) ? bulk : normal)(req, res, next); })(), async (req, res) => {
    try {
        const q = req.query;
        const limit = Math.min(Math.max(parseInt(q.limit || '50', 10) || 50, 1), 200);
        const conds = ['app_id = ?'], params = [req.appId];
        // ?namespace= narrows the list to one namespace and those below it.
        if (q.namespace != null && q.namespace !== '') {
            const named = namespaces.resolveName(req.appRow, q.namespace);
            if (named.error) return problem(res, 400, 'media.namespace.invalid', named.error);
            const g = await namespaceGrant(req, 'list', named.namespace);
            if (!g.allowed) return problem(res, 403, g.code, g.reason);
            conds.push('(namespace = ? OR substr(namespace, 1, ?) = ?)');
            params.push(named.namespace, named.namespace.length + 1, `${named.namespace}.`);
        }
        // A Network token lists only the namespaces it may list here.
        if (req.grant) {
            const rows = await namespaces.listForTenant(req.appId);
            const listable = [];
            for (const r of rows) if ((await namespaceGrant(req, 'list', r.namespace)).allowed) listable.push(r.namespace);
            if (!listable.length) {
                // Nothing listable: refused when the verb itself is (a strict namespace), else an empty page.
                const g = await namespaceGrant(req, 'list', db.rootNamespace(req.appRow));
                if (!g.allowed && g.code === 'capability.denied') return problem(res, 403, g.code, g.reason);
                conds.push('FALSE');
            } else if (listable.length < rows.length) {
                conds.push(`namespace IN (${listable.map(() => '?').join(', ')})`);
                params.push(...listable);
            }
        }
        if (q.cursor) {
            if (!/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(q.cursor))) return problem(res, 400, 'media.object.invalid', 'Bad cursor');
            conds.push('id < ?'); params.push(String(q.cursor));
        }
        if (q.kind) { conds.push('kind = ?'); params.push(String(q.kind)); }
        if (q.visibility) { conds.push('visibility = ?'); params.push(String(q.visibility)); }
        if (q.status) { conds.push('lifecycle_status = ?'); params.push(String(q.status)); }
        else if (!['1', 'true'].includes(String(q.include_deleted || ''))) conds.push("lifecycle_status != 'deleted'");
        if (q.owner) { conds.push('owner_subject = ?'); params.push(String(q.owner).replace(/^user:/, '')); }
        if (q.user_id != null) { conds.push('owner_user_id = ?'); params.push(Number(q.user_id)); }
        if (req.authType === 'user') { conds.push("(visibility != 'private' OR owner_user_id = ?)"); params.push(req.userId); }
        // A sound's renders are listed to a person only when the sound is theirs (canSee).
        const person = require('../sounds/routes').personOf(req);
        // A restore drill over a backup from before sounds has no render_of_sound column (sounds/schema.js).
        if (person) {
            conds.push(`(${require('../sounds/schema').notRenderSql(await require('../sounds/schema').schema())} OR owner_subject = ? OR owner_user_id = ?)`);
            params.push(person.subject, person.userId == null ? null : Number(person.userId));
        }
        const rows = await db.all(`SELECT * FROM media_objects WHERE ${conds.join(' AND ')} ORDER BY id DESC LIMIT ?`, [...params, limit + 1]);
        const page = rows.slice(0, limit);
        res.json({ objects: (await Promise.all(page.map(async o => await model.objectPublic(o, { locations: false })))), next_cursor: rows.length > limit ? page[page.length - 1].id : null, limit });
    } catch (err) {
        console.error('[Objects] list error:', err.message);
        problem(res, 500, 'media.object.list_failed', 'Failed to list objects');
    }
});

router.get('/:id', read, limits('media.object.read'), async (req, res) => {
    const obj = await load(req, res, 'read');
    if (obj) res.json(await model.objectPublic(obj));
});

// Deletes and restores change lifecycle, quota usage and events: writes, tighter than reads.
router.delete('/:id', remove, limits('media.object.delete', { minute: 60, hour: 1200 }), async (req, res) => {
    try {
        const obj = await load(req, res, 'delete');
        if (!obj) return;
        if (!canWrite(req, obj)) return problem(res, 403, 'media.object.forbidden', 'Not your object');
        if (obj.legacy_ref) return problem(res, 409, 'media.object.legacy_managed', 'Delete vods, clips and files through their v1 routes; legacy screenshots and avatars are deleted through account deletion');
        if (await model.isHeld(obj.id)) return problem(res, 409, 'media.object.held', 'Object is under a retention hold');
        if (req.query.purge === '1') {
            if (req.appId !== 'locker' || req.principal?.sub !== 'svc:locker') return problem(res, 403, 'media.locker.forbidden', 'Immediate Locker erasure requires its own service principal');
            // Sends have no restore window. Retry until every encrypted copy is gone; holds still win.
            let gone = obj.lifecycle_status === 'deleted' ? obj : await model.softDelete(obj, { by: 'svc:locker' });
            const md = model.parseJson(gone.metadata, {});
            if (md.purged_at) return res.json(await model.objectPublic(gone));
            md.no_restore = true;
            await model.updateObject(obj.id, { metadata: JSON.stringify(md) });
            const active = await db.all("SELECT id FROM media_uploads WHERE object_id = ? AND status = 'active'", [obj.id]);
            for (const session of active) await multipart.abort(session.id);
            gone = await model.getObject(obj.id);
            if (!await model.purgeOne(gone)) return problem(res, 409, 'media.locker.purge_pending', 'Encrypted copies still need erasure; retry');
            await namespaces.reconcileChain(req.appRow, obj.namespace);
            return res.json(await model.objectPublic(await model.getObject(obj.id)));
        }
        if (obj.lifecycle_status === 'deleted') return res.json(await model.objectPublic(obj));
        const gone = await model.softDelete(obj, { by: req.principal ? req.principal.sub : `app:${req.appId}` });
        await namespaces.reconcileChain(req.appRow, obj.namespace);
        res.json(await model.objectPublic(gone));
    } catch (err) {
        if (err.code === 'media.object.held' || /retention hold/.test(err.message)) return problem(res, 409, 'media.object.held', 'Object is under a retention hold');
        if (err.code === 'media.object.avatar_in_use') {
            return problem(res, 409, 'media.object.avatar_in_use',
                `This avatar is still a profile picture (${err.ref.product} ${err.ref.ref}); the profile releases it first`,
                { product: err.ref.product, ref: err.ref.ref });
        }
        console.error('[Objects] delete error:', err.message);
        problem(res, 500, 'media.object.delete_failed', 'Failed to delete object');
    }
});

router.post('/:id/restore', remove, limits('media.object.restore', { minute: 60, hour: 1200 }), async (req, res) => {
    const obj = await load(req, res, 'delete');
    if (!obj) return;
    if (!canWrite(req, obj)) return problem(res, 403, 'media.object.forbidden', 'Not your object');
    if (obj.lifecycle_status !== 'deleted' || obj.legacy_ref) return problem(res, 409, 'media.object.not_deleted', 'Only soft-deleted native objects can be restored');
    // A sound's render (or a job's copy of one) comes back only while it could be read: never after its sound was deleted or
    // taken back, nor while a source is gone, hidden or no longer the caller's to quote (server/sounds/routes.js).
    if (await require('../sounds/routes').renderRefused(req, obj, { restoring: true })) return problem(res, 404, 'media.object.not_found', 'No such object in this namespace');
    // A restored object counts again: it needs the room (in a developer project it never stopped counting).
    const md = model.parseJson(obj.metadata, {});
    const back = md.pre_delete_status !== 'uploading' && !md.purged_at
        ? await withQuota(req, res, obj.namespace, { bytes: Number(obj.size_bytes) || 0, objects: 1, excludeId: obj.id }, async () => await model.restore(obj))
        : await model.restore(obj);
    if (back === undefined) return;
    if (!back) return problem(res, 410, 'media.object.purged', 'The retention period has passed and the bytes are gone');
    await namespaces.reconcileChain(req.appRow, obj.namespace);
    res.json(await model.objectPublic(back));
});

/**
 * Only the service an object belongs to may say who sees it: the tenant's own API key, its developer project's own app
 * token (server/auth.js checked the project), or the first-party service named after the tenant (svc:blog for blog's
 * objects). A grant that lets another service write into the namespace does not reach this. Acting for one of the
 * app's users (X-OV-User-Id), only that user's own objects, as a delete.
 */
function ownService(req, obj) {
    const p = req.principal;
    if (p && p.sub && !p.project_id && p.sub !== `svc:${obj.app_id}`) return false;
    return canWrite(req, obj);
}

// Open or close a native object (2027-01-02, Blog's files: a draft's file opens when its post is published and closes
// again when the post is taken back). Opening meets every rule an upload of that visibility meets; the same visibility
// again is answered as it is, without an event, so a service's job can send it again after a timeout.
router.put('/:id/visibility', upload, limits('media.object.visibility', { minute: 120, hour: 3000 }), async (req, res) => {
    try {
        const obj = await load(req, res, 'write');
        if (!obj) return;
        if (!ownService(req, obj)) return problem(res, 403, 'media.object.forbidden', 'Only the service this object belongs to can change who sees it');
        const visibility = String((req.body && req.body.visibility) || '');
        if (!model.VISIBILITIES.includes(visibility)) return problem(res, 400, 'media.object.invalid', 'visibility must be public, unlisted or private');
        if (obj.legacy_ref) return problem(res, 409, 'media.object.legacy_managed', 'Videos, clips and files of the v1 API change who sees them through their v1 routes');
        if (obj.lifecycle_status === 'deleted') return problem(res, 410, 'media.object.deleted', 'Object was deleted');
        if (require('../jobs/derive').isSoundRender(obj)) return problem(res, 409, 'media.object.sound_managed', 'A sound\'s render follows its sound');
        if (visibility === obj.visibility) return res.json(await model.objectPublic(obj));
        if (visibility !== 'private') {
            if (['sex_acts', 'minor_sexual'].includes(obj.review_category) || ['hidden', 'quarantined'].includes(obj.review_status)) {
                return problem(res, 409, 'media.object.review_closed', 'The review closed this object; it stays private');
            }
            if (req.appId === 'locker') return problem(res, 422, 'media.locker.opaque', 'Locker stores private opaque files only');
            if (obj.zone_id) return problem(res, 422, 'media.zone.private', 'a named zone holds private objects only');
            const policy = await namespaces.effectivePolicy(req.appId, obj.namespace);
            if (Array.isArray(policy.visibilities) && !policy.visibilities.includes(visibility)) return problem(res, 422, 'media.namespace.policy_denied', `${obj.namespace} takes visibilities ${policy.visibilities.join(', ') || '(none)'}`);
            if (invariant.wouldViolate({ ...obj, visibility })) return problem(res, 422, 'media.invariant.public_object_too_large', `Public playback objects are limited to ${config.objects.publicMaxMb} MB`);
        }
        // A picture that was never cleared is pending (unserved) from the moment it opens until Vision answers.
        const pending = visibility !== 'private' && obj.review_status !== 'clear' && review.reviewRequired({ ...obj, visibility });
        const events = require('../events');
        // The row decides, not what was read above: a review that closed it, or a delete, in the meantime wins.
        const OPENABLE = "lifecycle_status != 'deleted' AND COALESCE(review_category, '') NOT IN ('sex_acts', 'minor_sexual') AND COALESCE(review_status, '') NOT IN ('hidden', 'quarantined')";
        const done = await db.getDb().tx(async () => {
            const row = await db.get(`UPDATE media_objects SET visibility = ?, updated_at = ov_now() WHERE id = ?
                AND ${visibility === 'private' ? "lifecycle_status != 'deleted'" : OPENABLE} RETURNING id`, [visibility, obj.id]);
            if (!row) return false;
            if (pending) await db.run("UPDATE media_objects SET review_status = 'pending' WHERE id = ?", [obj.id]);
            await invariant.record(await model.getObject(obj.id));
            await events.recordObjectChanges();       // media.object.visibility_changed commits with the change
            return true;
        });
        if (!done) return problem(res, 409, 'media.object.changed', 'The object was closed or deleted meanwhile; read it again');
        events.kick();
        // Closed: a public copy at the edge is the leak, so it is purged before the answer (written down first).
        if (visibility === 'private') await require('../thumbnails/private-pictures').closeObject(obj.id);
        let current = await model.getObject(obj.id);
        // Only an opened one: a closed picture keeps its pending mark (reviewObject would clear a private one unreviewed).
        if (visibility !== 'private' && current.review_status === 'pending') current = await review.reviewObject(current);
        return res.json(await model.objectPublic(current));
    } catch (err) {
        console.error('[Objects] visibility error:', err.message);
        return problem(res, 500, 'media.object.visibility_failed', 'Failed to change who sees the object');
    }
});

// A quarter turn by hand (pictures, 2026-11-11 part 4): the owner of the picture, or a first-party service acting for
// them with X-OV-Subject. The stored file is turned and the original is kept beside it; every size follows because
// the variants are made from the same file. The who and when stay in the object's metadata.
router.post('/:id/rotate', upload, limits('media.object.rotate', { minute: 60, hour: 1200 }), async (req, res) => {
    try {
        const obj = await load(req, res, 'write');
        if (!obj) return;
        const subject = subjectFrom(req);
        if (subject === undefined) return problem(res, 400, 'media.rotate.invalid', 'X-OV-Subject must be a user subject');
        const owner = (req.authType === 'user' && obj.owner_user_id != null && obj.owner_user_id === req.userId)
            || (Boolean(subject) && Boolean(obj.owner_subject) && subject === obj.owner_subject);
        if (!owner) return problem(res, 403, 'media.rotate.forbidden', 'Only the picture\'s owner can turn it');
        const { rotateObject, degreesOf, clickOf } = require('../images/rotate');
        const degrees = degreesOf(req.body);
        // The picture this click was made on (If-Match or expected_content_hash: the object's turn_tag, or its bare
        // content_hash). It tells a retry of the same click from a new click without an Idempotency-Key
        // (images/rotate.js).
        const click = clickOf(req.get('If-Match') || (req.body && req.body.expected_content_hash));
        const by = subject ? `user:${subject}` : `user_id:${req.userId}`;
        const headerKey = req.get('Idempotency-Key');
        const bodyKey = req.body && (req.body.operation_id != null ? req.body.operation_id : req.body.operationId);
        const rawKey = headerKey != null ? headerKey : bodyKey;
        let operationId = null;
        if (rawKey != null) {
            operationId = String(rawKey);
            if (!/^[\x21-\x7e]{1,200}$/.test(operationId)) return problem(res, 400, 'media.rotate.invalid', 'operation id must be 1-200 visible ASCII characters');
        }
        const updated = await rotateObject(obj, degrees, { by, ...(operationId ? { operationId } : {}), ...(click ? { fromHash: click.hash, fromGeneration: click.generation } : {}) });
        await namespaces.reconcileChain(req.appRow, obj.namespace);
        const out = await model.objectPublic(updated);
        return res.json({ ...out, rotation: Number(model.parseJson(updated.metadata, {}).rotation) || 0 });
    } catch (err) {
        if (err && err.code && err.status) return problem(res, err.status, err.code, err.message);
        console.error('[Objects] rotate error:', err.message);
        return problem(res, 500, 'media.object.rotate_failed', 'Failed to turn the picture');
    }
});

router.get('/:id/download', read, limits('media.object.download'), async (req, res) => {
    const obj = await load(req, res, 'read');
    if (!obj) return;
    if (obj.lifecycle_status === 'deleted') return problem(res, 410, 'media.object.deleted', 'Object was deleted');
    if (obj.lifecycle_status !== 'ready') return problem(res, 409, 'media.object.not_ready', `Object is ${obj.lifecycle_status}`);
    if (obj.review_status === 'pending' || obj.review_category === 'minor_sexual') return problem(res, 404, 'media.object.not_found', 'No such object');
    res.set('Cache-Control', cache.htmlHeaders({ private: true }));
    if (req.query.format === 'mp4') return await downloadMp4(req, res, obj);
    const json = req.query.format === 'json';
    // Developer-project sandbox objects are never public, whatever their visibility: always signed.
    // With segment-native video on (MEDIA_HLS_ENABLED) and a timeline made, the JSON answer also names the HLS master
    // playlist: open for a public object, signed as a playlist (purpose 'hls', MEDIA_HLS_PLAYLIST_TTL_S) for a private
    // one. A media object without a timeline yet (a VOD older than F3.1) gets object.cmaf queued, and hls_url once it ran.
    // A clip without its own timeline plays its window of the source's (F3.5) and is never cut a CMAF timeline here.
    // The same answer shapes the v1 VOD and clip (objects/hls.js discovery; vodPublic/clipPublic).
    const hlsInfo = json ? await hls.discoveryForObject(obj) : null;
    if (obj.review_category !== 'sex_acts' && obj.visibility !== 'private' && !await db.isSandboxTenant(obj.app_id)) {
        const url = model.legacyPublicUrl(obj) || `${config.publicUrl}/o/${obj.id}`;
        return json ? res.json({ url, expires_at: null, public: true, ...(hlsInfo || {}) }) : res.redirect(302, url);
    }
    const signed = signing.signedDownloadUrl(obj.id, req.query.ttl);
    if (['1', 'true'].includes(String(req.query.redirect || ''))) return res.redirect(302, signed.url);
    res.json({ url: signed.url, expires_at: signed.expires_at, public: false, ...(hlsInfo || {}) });
});

/**
 * GET …/download?format=mp4: the object's faststart MP4 (its `remux` variant, object.remux) as a signed URL (JSON, or a
 * 302 with ?redirect=1). Without the variant yet: object.remux is queued (joining one already queued or running) and
 * the answer is 202 { job_id }; ask again once the job succeeded.
 */
async function downloadMp4(req, res, obj) {
    if (!require('../jobs/derive').isMediaObject(obj)) return problem(res, 400, 'media.object.not_media', 'Only video and audio objects have an MP4 download');
    // A timeline-only clip (a virtual one, or a materialized clip whose bytes are its persisted media_timeline rows)
    // has no file for a remux to read: answer its HLS playlist instead of queueing a job that cannot read its input
    // (docs/materialized-clips.md §Downloads, the interim rule until object.remux gains a timeline input branch).
    const md = model.parseJson(obj.metadata, {});
    if (obj.kind === 'clip' && md.virtual === true) {
        const info = await hls.discoveryForObject(obj);
        if (info && info.hls_url) {
            if (['1', 'true'].includes(String(req.query.redirect || ''))) return res.redirect(302, info.hls_url);
            return res.json({ ...info, url: info.hls_url, expires_at: info.hls_expires_at || null, public: !info.hls_expires_at });
        }
    }
    const variant = await model.getVariant(obj.id, 'remux');
    const mp4 = variant && await model.getObject(variant.derived_object_id);
    if (mp4 && mp4.lifecycle_status === 'ready') {
        const signed = signing.signedDownloadUrl(mp4.id, req.query.ttl);
        if (['1', 'true'].includes(String(req.query.redirect || ''))) return res.redirect(302, signed.url);
        return res.json({ url: signed.url, expires_at: signed.expires_at, public: false, object_id: mp4.id });
    }
    const queue = require('../jobs/queue');
    try {
        const r = await queue.enqueue({
            appId: obj.app_id, type: 'object.remux', objectId: obj.id, params: {}, dedupeActive: true,
            createdBy: 'system:download', ownerUserId: req.authType === 'user' ? req.userId : null,
        });
        if (r.created) require('../jobs/worker').kick();
        res.status(202).json({ job_id: r.job.id });
    } catch (err) {
        if (!(err instanceof queue.JobError)) {
            console.error('[Objects] MP4 remux queue error:', err.message);
            return problem(res, 500, 'media.job.failed_request', 'Could not queue the MP4');
        }
        if (err.retryAfterS) res.set('Retry-After', String(err.retryAfterS));
        problem(res, err.status || 400, err.code, err.message);
    }
}

// ── Retention holds ──────────────────────────────────────────

router.get('/:id/holds', read, limits('media.object.holds'), async (req, res) => {
    const obj = await load(req, res, 'read');
    if (!obj) return;
    res.json({
        object_id: obj.id,
        holds: (await model.listHolds(obj.id, { includeReleased: ['1', 'true'].includes(String(req.query.all || '')) })).map(model.holdPublic),
        // A clip is held while its source VOD is (released holds are the VOD's to list).
        inherited_holds: (await model.inheritedHolds(obj.id)).map(model.holdPublic),
        held: await model.isHeld(obj.id),
    });
});

/** Placing and releasing holds is the app's own staff action (docs: app key only), never a call acting for one of its users. */
function holdsByApp(req, res) {
    if (req.authType === 'app') return true;
    problem(res, 403, 'media.hold.forbidden', 'Retention holds are staff actions: call with the app key, not on behalf of a user');
    return false;
}

router.post('/:id/holds', appOnly, async (req, res) => {
    if (!holdsByApp(req, res)) return;
    const obj = await load(req, res);
    if (!obj) return;
    const b = req.body || {};
    if (!model.HOLD_KINDS.includes(b.kind)) return problem(res, 400, 'media.hold.invalid', `kind must be one of ${model.HOLD_KINDS.join(', ')}`);
    const named = b.placed_by || b.created_by;
    const by = named ? String(named).slice(0, 200) : `app:${req.appId}${req.userId != null ? `:user:${req.userId}` : ''}`;
    const hold = await model.placeHold({ object_id: obj.id, kind: b.kind, reason: b.reason || '', created_by: by, note: b.note });
    console.log(`[Objects] Retention hold ${hold.id} placed on ${obj.id} (${obj.legacy_ref || obj.kind}) by ${by} (${req.appId}): ${hold.kind}`);
    res.status(201).json(model.holdPublic(hold));
});

router.delete('/:id/holds/:holdId', appOnly, async (req, res) => {
    if (!holdsByApp(req, res)) return;
    const obj = await load(req, res);
    if (!obj) return;
    const hold = await db.get('SELECT * FROM media_holds WHERE id = ? AND object_id = ?', [parseInt(req.params.holdId, 10), obj.id]);
    if (!hold) return problem(res, 404, 'media.hold.not_found', 'No such hold on this object');
    const by = (req.body && req.body.released_by) ? String(req.body.released_by).slice(0, 200) : `app:${req.appId}`;
    const out = await model.releaseHold(hold.id, by);
    if (!hold.released_at) console.log(`[Objects] Retention hold ${hold.id} on ${obj.id} released by ${by} (${req.appId})`);
    res.json(model.holdPublic(out));
});

// ── Public bytes: GET /o/:id ─────────────────────────────────

// What a browser shows in place instead of downloading. SVG too, since 2026-11-16 (the owner: "Media should support svg
// and all other file formats"): an SVG is shown under SANDBOX_CSP, so a script inside it never runs, even opened on its
// own. Everything else still downloads with nosniff, whatever its type.
const INLINE = /^(image\/|video\/|audio\/|application\/pdf$|text\/plain$)/;
const isSvg = (type) => /^image\/svg/i.test(String(type || ''));
/** An SVG's policy: no script, no fetch of anything, its own opaque origin; its own styles and data: pictures only. */
const SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox";

const publicRouter = express.Router();
// Images a variant can be made of (sharp decodes them; a GIF's first frame).
// An SVG has variants too (2026-11-16): a list, a card or a share preview gets pixels, never the drawing's own markup.
const VARIANT_MIME = /^image\/(jpeg|png|webp|avif|gif|svg\+xml|tiff)$/i;   // 2026-11-16: a TIFF, which no browser but Safari shows, is drawn to WebP
let _objectVariants = null;
const objectVariants = () => _objectVariants || (_objectVariants = require('../thumbnails/variants').createVariants({
    dir: config.thumbnails.variants.objectsPath, maxBytes: config.thumbnails.variants.maxBytes, concurrency: config.thumbnails.variants.concurrency,
}));

// ── Segment-native video (docs/media-fabric.md §3, F3.1; MEDIA_HLS_ENABLED) ──
// GET /o/:id/master.m3u8, /o/:id/source/index.m3u8, /o/:id/source/{init.mp4,NNNNNN.m4s} and — for a produced
// rendition (F4) — /o/:id/<rendition>/index.m3u8 and /o/:id/<rendition>/<name>: the playlists are written from the
// object's media_timeline rows (objects/timeline.js), never read from files. Every one passes the same check as
// GET /o/:id: public and unlisted objects openly, private and sandbox ones only with the object's valid ?exp&sig
// (a playlist token from /download's hls_url, or a download signature), which a signed playlist carries onto each URI;
// deleted 410, not ready 404. Off, these paths 404. The master playlist lists a rendition only once its rows exist and
// an administrator approved it for the object, and queues the approved missing ones on demand (objects/hls.js,
// MEDIA_RENDITIONS, objects/rendition-grants.js).
// Like GET /o/:id, a private or sandbox answer carries no Access-Control-Allow-Origin; a public one may be read cross-origin.
// A segment's copy is the placement router's choice; a packed one (F3.3) is a ranged read of its ~60 s chunk.
const HLS_TYPE = 'application/vnd.apple.mpegurl';
// A rendition's seq 0 init plus the two edge inits of a materialized clip's source rendition (negative seq,
// docs/materialized-clips.md F3.6) and the init of each shape period after the first (init-<n>.mp4, jobs/shapes.js);
// every init row (seq <= 0) is served as video/mp4, a media segment as iso.segment.
// A recording's joined rows (docs/recordings.md) name part k's segments and inits `p<k>-<name>`.
const SEGMENT_NAME = /^(p\d{1,4}-)?(init\.mp4|init-head\.mp4|init-tail\.mp4|init-\d{1,4}\.mp4|\d{6,9}\.m4s)$/;
const RENDITION_NAME = /^[a-z0-9_-]{1,32}$/;
// An optional rung (rendition-grants.js) is served only while its approval stands, checked on each request: its
// playlist, its segments and a master listing it are never kept by a browser or CDN (a withdrawal would otherwise go on
// playing from a cache), and its remote bytes are passed on through Media, never a presigned URL that outlives the check.
const RUNG_CACHE = 'public, no-cache';
const SLICE_FETCH_MS = 15000;   // a ranged read of one packed segment from B2/R2
const STORAGE_RETRY_S = 30;     // Retry-After of a read whose stored copies could not be served just now

/**
 * The answer to a read that was allowed and whose bytes are stored, but no copy could be served just now (every
 * provider holding one is down, refused the read, or has not passed its probe yet): 503 + Retry-After, so a site's
 * proxy and a browser try again instead of drawing a missing picture. Reached only after the signature, review and
 * lifecycle checks, so it says nothing a 404 hides. A read with no stored copy at all is still the 404.
 */
async function storageBusy(res, decision, missing) {
    if (!(decision && decision.stored > 0)) return res.status(404).json({ error: missing });
    const reads = require('../placement/b2-reads');
    if (decision.resting || decision.candidates?.some(c => c.provider === 'b2') && await reads.capRefused().catch(() => false)) return reads.sendResting(res);
    res.set({ 'Retry-After': String(STORAGE_RETRY_S), 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    return res.status(503).json({ error: 'Media storage is unavailable right now: try again shortly', code: 'media.storage_unavailable', retry_after_seconds: STORAGE_RETRY_S });
}
// clipWindow/timelineOf (a clip's window over its source, and the rows its playlists are written from) live in
// objects/hls.js, shared with the v1 VOD/clip discovery.

/** The object of an HLS request, or null when answered (or passed on to the 404 while the flag is off). */
async function hlsObject(req, res, next) {
    if (!config.hls.enabled) { next(); return null; }
    if (require('../drill').refuseBytes(res)) return null;
    const obj = await model.getObject(String(req.params.id || ''));
    if (!obj) { res.status(404).json({ error: 'Not found' }); return null; }
    // A playlist token (purpose 'hls', from /download's hls_url) or, as before, the object's download signature.
    const signed = !!req.query.sig && (signing.verifyPlaylist(obj.id, req.query.exp, req.query.sig) || signing.verifyDownload(obj.id, req.query.exp, req.query.sig));
    if (review.publicBlocked(obj, signed)) { res.status(404).json({ error: 'Not found' }); return null; }
    const closed = obj.visibility === 'private' || obj.review_category === 'sex_acts' || obj.review_category === 'minor_sexual'
        || obj.review_status === 'pending' || await db.isSandboxTenant(obj.app_id);
    if (closed && !signed) { res.status(404).json({ error: 'Not found' }); return null; }
    if (obj.lifecycle_status === 'deleted') { res.status(410).json({ error: 'Gone' }); return null; }
    if (obj.lifecycle_status !== 'ready') { res.status(404).json({ error: 'Not found' }); return null; }
    if (await require('../sounds/routes').renderWithheld(obj)) { res.status(404).json({ error: 'Not found' }); return null; }   // as GET /o/:id
    // The object's owner and, for a clip, its source's (server/ai-training.js); the kept answer only, as GET /o/:id.
    const train = await aiTraining.mayTrain(await aiTraining.ownersOfObject(obj.id), { wait: false });
    res.set({
        'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': aiTraining.robots('noindex', train),
        'Cache-Control': closed ? 'private, no-store' : 'public, max-age=300',
        ...(!closed && { 'Access-Control-Allow-Origin': '*' }),
    });
    return { obj, closed, query: signed ? `exp=${encodeURIComponent(req.query.exp)}&sig=${encodeURIComponent(req.query.sig)}` : '' };
}

const hlsRoute = (fn) => async (req, res, next) => {
    // A clip download's own remux stops when one of its reads here is not answered whole (public/routes.js).
    require('../public/routes').watchRemuxRead(req, res);
    try {
        const h = await hlsObject(req, res, next);
        if (h) await fn(req, res, h);
    } catch (err) {
        console.error('[Objects] HLS error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to serve the playlist' });
    }
};

publicRouter.get('/:id/master.m3u8', hlsRoute(async (req, res, { obj, closed, query }) => {
    const timeline = require('./timeline');
    const { rows } = await hls.timelineOf(obj);
    if (!rows.some((r) => Number(r.seq) > 0)) return res.status(404).json({ error: 'No timeline' });
    // A missing rendition (F4) is queued lazily; only the ones whose rows exist are listed, so a client never follows
    // a variant that is not there yet.
    await hls.queueRenditionsOnce(obj);
    // Existing recordings are warmed in the bounded worker queue; playlist delivery never waits for a copy.
    require('../jobs/startup-tier').queueOnce(obj).catch(err => console.warn('[HLS] startup queue:', err.message));
    const variants = await hls.renditionsFor(obj, rows);
    // A master that lists an approved rung is asked again on every play (RUNG_CACHE), so a withdrawal unlists it at once.
    if (variants.length > 1 && !closed) res.set('Cache-Control', RUNG_CACHE);
    res.type(HLS_TYPE).send(timeline.masterPlaylist(variants, { query }));
}));

publicRouter.get('/:id/source/index.m3u8', hlsRoute(async (req, res, { obj, query }) => {
    const timeline = require('./timeline');
    const { rows } = await hls.timelineOf(obj);
    if (!rows.some((r) => Number(r.seq) > 0)) return res.status(404).json({ error: 'No timeline' });
    res.type(HLS_TYPE).send(timeline.mediaPlaylist(rows, { query }));
}));

/**
 * A packed segment: bytes [offset, offset + length) of its chunk, from a local file or a ranged GET of a presigned URL,
 * answered as if the segment were its own file (Range over the segment, 206/416, Content-Length).
 */
async function sendSlice(req, res, { file, url, provider = null, purpose = 'playback', offset, length, packed = false, headers }) {
    const sliceEnd = offset + length;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length)
        || length <= 0 || !Number.isSafeInteger(sliceEnd)) return false;
    const r = parseRangeHeader(req.headers.range, length);
    if (r === false) { res.writeHead(416, { 'Content-Range': `bytes */${length}`, ...headers }); return res.end(); }
    const { start, end } = r || { start: 0, end: length - 1 };
    const head = { ...headers, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, ...(r && { 'Content-Range': `bytes ${start}-${end}/${length}` }) };
    if (file) {
        const stat = await fs.promises.stat(file).catch(() => null);
        if (!stat || !stat.isFile() || stat.size < sliceEnd) return false;
        if (res.destroyed) return;
        require('./timeline-cache').served(file);
        res.writeHead(r ? 206 : 200, head);
        // Closed however the response ends: a seek aborts this slice, and an open descriptor would keep an offloaded
        // VOD's deleted bytes on disk (pipe-file.js).
        return pipeFile(res, file, { start: offset + start, end: offset + end });
    }
    // Bounded in time and dropped when the viewer goes away; any failure, mid-body too, moves on to the next copy.
    const ac = new AbortController();
    const gone = () => ac.abort();
    req.on('close', gone);
    let body = null;
    try {
        const up = await fetch(url, { headers: { range: `bytes=${offset + start}-${offset + end}` }, signal: AbortSignal.any([ac.signal, AbortSignal.timeout(SLICE_FETCH_MS)]) });
        // Verify the upstream answered the exact window before its bytes are relabeled as this
        // segment's slice below: a shifted or whole-object answer of the right length is still
        // the wrong bytes, and must fail over to the next copy instead.
        const limits = { minimumLength: sliceEnd, ...(packed ? {} : { exactLength: sliceEnd }) };
        if (up.status === 206 && matchesUpstreamRange(up.headers.get('content-range'), offset + start, offset + end, limits)) {
            // Media reads these bytes itself to pass them on: counted against B2's daily cap as they arrive, so a slice
            // cut halfway (the viewer seeked away, a timeout) still counts what came.
            body = await require('../placement/b2-reads').readResponse(provider, purpose, up);
        } else {
            await require('../placement/b2-reads').noteResponse(provider, up);
            // Release a failed copy before trying the next one.
            await up.body?.cancel();
        }
    } catch {
        body = null;
    } finally {
        req.off('close', gone);
    }
    if (res.destroyed) return undefined;   // the viewer left: nothing more to try for them
    if (!body || body.length !== end - start + 1) return false;
    res.writeHead(r ? 206 : 200, head);
    return res.end(body);
}

/**
 * A remote copy's bytes passed on through Media, the viewer's byte range forwarded, for an object whose every read is
 * checked again (a sound's render): a redirect would hand out a storage address that outlives that check. Counted
 * against B2's daily cap as the bytes pass. → false when the copy did not answer (try the next one).
 */
async function streamThrough(req, res, { url, provider, headers }) {
    const range = /^bytes=\d*-\d*$/.test(String(req.headers.range || '')) ? String(req.headers.range) : null;
    const ac = new AbortController();
    const gone = () => ac.abort();
    res.on('close', gone);
    const slow = setTimeout(gone, SLICE_FETCH_MS);   // until the copy answers; the body itself runs as long as it takes
    let up = null;
    try {
        up = await fetch(url, { headers: range ? { range } : {}, signal: ac.signal });
    } catch {
        up = null;
    } finally {
        clearTimeout(slow);
    }
    if (!up || ![200, 206, 416].includes(up.status) || (up.status !== 416 && !up.body)) {
        await require('../placement/b2-reads').noteResponse(provider, up);
        await up?.body?.cancel().catch(() => {});
        res.off('close', gone);
        return res.destroyed ? undefined : false;
    }
    if (res.destroyed) { await up.body?.cancel().catch(() => {}); return undefined; }
    const head = { ...headers, 'Accept-Ranges': 'bytes' };
    if (up.headers.get('content-length')) head['Content-Length'] = up.headers.get('content-length');
    if (up.headers.get('content-range')) head['Content-Range'] = up.headers.get('content-range');
    res.writeHead(up.status, head);
    if (up.status === 416) { await up.body?.cancel().catch(() => {}); return res.end(); }
    const { Readable } = require('stream');
    const body = require('../placement/b2-reads').meter(provider, 'playback', Readable.fromWeb(up.body));
    await require('stream/promises').pipeline(body, res).catch(() => res.destroy());
    return undefined;
}

/**
 * Send one timeline row's bytes: this node's file streamed, a remote unpacked segment 302'd to a short presigned URL,
 * a remote packed one read as a byte range of its chunk here (a redirect cannot carry the range). `rendition` keys the
 * router's sticky session and names the prefix the row's bytes live under.
 */
async function sendSegmentRow(req, res, { obj, closed }, row, rendition) {
    const timeline = require('./timeline');
    const mime = Number(row.seq) <= 0 ? 'video/mp4' : 'video/iso.segment';
    const rung = rendition !== timeline.SOURCE;   // an optional rung: its approval is checked on every read (RUNG_CACHE)
    const headers = { 'Content-Type': mime, 'Cache-Control': closed ? 'private, no-store' : rung ? RUNG_CACHE : 'public, max-age=3600' };
    const packed = !!row.packed_object_id;
    const slice = { offset: Number(row.byte_offset), length: Number(row.byte_length), packed, headers };
    // The router ranks this node's copy and the durable one, and the served read counts as demand for the object and
    // its segment (the timeline's own bucket): a hot beginning is visible apart from a cold middle. A local file is
    // streamed; a remote unpacked segment is a redirect to a short presigned URL; a remote packed one is read as a byte
    // range of its chunk here, since a redirect cannot carry the segment's range.
    const router = require('../placement/router');
    const decision = await router.route({ locations: timeline.locationsOf(row), objectId: obj.id, segment: row.name,
        purpose: 'playback', session: router.sessionFor(req, `${obj.id}/${rendition}`),
        contentType: mime, expiresIn: 300, presign: !packed,
        preferredProvider: require('../jobs/startup-tier').playbackPreference(row) });
    // A clip download's own remux (public/routes.js): its B2 bytes count against the daily cap as a download's, not as
    // playback (placement/b2-reads.js).
    const remuxRead = require('../public/routes').isRemuxRead(req);
    const purpose = remuxRead ? 'download' : 'playback';
    for (const loc of decision.candidates || []) {
        headers['X-OV-Media-Provider'] = loc.provider;
        if (loc.provider === 'local') {
            if (packed) {
                if (await sendSlice(req, res, { file: loc.key, ...slice }) !== false) return;
                continue;
            }
            if (!fs.existsSync(loc.key)) continue;
            require('./timeline-cache').served(loc.key);
            return require('../public/routes').streamFileWithRange(req, res, loc.key, headers, { completeOpenEnded: false });
        }
        const url = (!packed && loc.provider === decision.provider && decision.url)
            || await require('../vod/vod-storage').presignGet(loc.provider, loc.key, 300, packed ? {} : { contentType: mime }).catch(() => null);
        if (!url) continue;
        if (packed) {
            if (await sendSlice(req, res, { url, provider: loc.provider, purpose, ...slice }) !== false) return;
            continue;
        }
        // R2 answers without Access-Control-Allow-Origin, so a browser in CORS mode (native HLS and hls.js both)
        // cannot read a cross-origin redirect to it; an init segment would fail and the page falls back to the file.
        // Stream an unpacked opening row through Media like a packed slice, which carries Media's CORS headers.
        // A clip download's own remux (public/routes.js) reads every cloud copy this way too: a copy that breaks off
        // mid-answer then fails over or is a 404 the remux stops on, where a redirect gave ffmpeg a short segment.
        // An optional rung's copy too: a redirect's presigned URL would keep playing for its five minutes after a withdrawal.
        if (loc.provider === 'r2' || remuxRead || rung) {
            const size = Number(row.byte_length)
                || Number((await require('../vod/vod-storage').headObject(loc.provider, loc.key).catch(() => null) || {}).size);
            if (!(size > 0)) continue;
            if (await sendSlice(req, res, { url, provider: loc.provider, purpose, offset: 0, length: size, headers }) !== false) return;
            continue;
        }
        res.set('Cache-Control', 'private, max-age=0');
        res.set('X-OV-Media-Provider', loc.provider);
        return res.redirect(302, url);
    }
    return storageBusy(res, decision, 'Segment bytes unavailable');
}

publicRouter.get('/:id/source/:name', hlsRoute(async (req, res, h) => {
    const timeline = require('./timeline');
    const name = String(req.params.name || '');
    let row = SEGMENT_NAME.test(name) ? await timeline.byName(h.obj.id, timeline.SOURCE, name) : null;
    // A virtual clip serves only the source segments inside its window (timelineOf): any other name is a 404, whatever
    // the signature, so a clip's token never reaches the rest of its source.
    // A recording serves its parts' segments the same way, through its joined rows (and a clip over it, its window).
    if (!row && SEGMENT_NAME.test(name) && (h.obj.kind === 'clip' || require('../vod/recordings').isRecording(h.obj))) {
        row = (await hls.timelineOf(h.obj)).rows.find((r) => r.name === name) || null;
    }
    if (!row) return res.status(404).json({ error: 'Not found' });
    return sendSegmentRow(req, res, h, row, timeline.SOURCE);
}));

// A produced rendition (F4, rendition.create): its own media playlist and segments, under /o/:id/<rendition>/…. The
// master playlist's variant URI is `<rendition>/index.m3u8`; a rendition with no rows answers 404 (nothing to play).
publicRouter.get('/:id/:rendition/index.m3u8', hlsRoute(async (req, res, { obj, closed, query }) => {
    const timeline = require('./timeline');
    const rendition = String(req.params.rendition || '');
    if (!RENDITION_NAME.test(rendition) || rendition === timeline.SOURCE) return res.status(404).json({ error: 'Not found' });
    // Not approved for this object (now): not offered, as the master playlist does not list it (objects/rendition-grants.js).
    if (!await require('./rendition-grants').grantOf(obj.id, rendition)) return res.status(404).json({ error: 'Not found' });
    const rows = await timeline.list(obj.id, rendition);
    if (!rows.some((r) => Number(r.seq) > 0)) return res.status(404).json({ error: 'No timeline' });
    if (!closed) res.set('Cache-Control', RUNG_CACHE);
    res.type(HLS_TYPE).send(timeline.mediaPlaylist(rows, { query }));
}));

publicRouter.get('/:id/:rendition/:name', hlsRoute(async (req, res, h) => {
    const timeline = require('./timeline');
    const rendition = String(req.params.rendition || '');
    const name = String(req.params.name || '');
    if (!RENDITION_NAME.test(rendition) || rendition === timeline.SOURCE) return res.status(404).json({ error: 'Not found' });
    // As its playlist: an unapproved or withdrawn rung's stored init/segments are not served by their predictable names.
    if (!await require('./rendition-grants').grantOf(h.obj.id, rendition)) return res.status(404).json({ error: 'Not found' });
    const row = SEGMENT_NAME.test(name) ? await timeline.byName(h.obj.id, rendition, name) : null;
    if (!row) return res.status(404).json({ error: 'Not found' });
    return sendSegmentRow(req, res, h, row, rendition);
}));
publicRouter.get('/:id', async (req, res) => {
    // A restore drill (MEDIA_DRILL) serves no stored bytes, local or by a B2/R2 redirect.
    if (require('../drill').refuseBytes(res)) return;
    try {
        const obj = await model.getObject(String(req.params.id || ''));
        if (!obj) return res.status(404).json({ error: 'Not found' });
        // A listener's link to a sound's render (/s/:snd/audio, purpose 'hear') opens that render and nothing else, for
        // the sound it names (signed with it): the render cache answers several sounds of one maker with one render.
        const hearOf = require('../jobs/derive').isSoundRender(obj) && !!req.query.sig && typeof req.query.snd === 'string'
            && signing.verifyHear(obj.id, req.query.snd, req.query.exp, req.query.sig) ? req.query.snd : null;
        const listener = !!hearOf;
        const signed = (!!req.query.sig && signing.verifyDownload(obj.id, req.query.exp, req.query.sig)) || listener;
        const operator = !!req.query.sig && signing.verifyOperator(obj.id, req.query.exp, req.query.sig);
        // A pending review, a quarantine and a hidden sex-act object are indistinguishable from missing,
        // exactly like a private object. A signed read opens a sex-act object for its owner; a separate,
        // 60-second operator signature opens either hidden category for the review page (and is logged).
        if (review.publicBlocked(obj, signed && !listener, operator)) return res.status(404).json({ error: 'Not found' });
        // Private objects (and every developer-project sandbox object) are indistinguishable from
        // missing ones without a valid signature — checked before the lifecycle answers, or a 410
        // for a deleted private object would still say it existed.
        const sandbox = await db.isSandboxTenant(obj.app_id);
        if ((obj.visibility === 'private' || sandbox) && !signed && !operator) return res.status(404).json({ error: 'Not found' });
        if (obj.lifecycle_status === 'deleted') return res.status(410).json({ error: 'Gone' });
        if (obj.lifecycle_status !== 'ready') return res.status(404).json({ error: 'Not found' });
        // A sound's render, or a copy of one, asked again on every read: an address signed before its sound was taken back
        // or a source went private or hidden stops now, not at its expiry (server/sounds/routes.js).
        if (await require('../sounds/routes').renderWithheld(obj)) return res.status(404).json({ error: 'Not found' });
        // A listener's link is checked as a listener of the sound it names: it stops once that sound or a source is
        // private, also by the maker, and plays only a render that sound plays (sounds/routes.js renderServable).
        if (listener && !await require('../sounds/routes').renderServable(obj, { listener, soundId: hearOf })) return res.status(404).json({ error: 'Not found' });
        // Such a render is never a redirect to its remote copy either: a presigned storage address would keep serving the
        // recording for its five minutes after the sound is taken back. Its bytes pass through here (streamThrough).
        const soundRender = !!(await require('../sounds/routes').renderLineage(obj));

        // The uploader (or, for a clip, the owner of its source) turned off "Use my public posts for AI training": noai,
        // noimageai, from the answer already kept (server/ai-training.js), never a Network call of this request's own.
        const robots = aiTraining.robots('noindex', await aiTraining.mayTrain(await aiTraining.ownersOfObject(obj.id), { wait: false }));
        const mime = obj.mime_type || 'application/octet-stream';
        const md = model.parseJson(obj.metadata, {});
        // A listener's link names the sound they asked for (hearOf); the render may be another sound's of the same maker
        // (the render cache), a private draft whose id and version its own filename carries: never sent to them.
        const filename = hearOf ? `${hearOf}${path.extname(String(md.filename || '')).replace(/[^.a-z0-9]/gi, '')}` : (md.filename || obj.id);
        const headers = {
            'Content-Type': mime,
            'X-Content-Type-Options': 'nosniff',
            'X-Robots-Tag': robots,
            'Cache-Control': obj.visibility === 'private' || sandbox ? 'private, no-store' : 'public, max-age=3600',
            'Content-Disposition': contentDisposition(filename, { inline: INLINE.test(mime) }),
            ...(isSvg(mime) ? { 'Content-Security-Policy': SANDBOX_CSP } : {}),
            // A public object is for any site (2026-11-16): a font in another site's @font-face, a picture a page draws
            // into a canvas. A private or sandbox object never says so.
            ...(obj.visibility !== 'private' && !sandbox ? { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' } : {}),
        };
        // ?w=&fmt= on an image asks for a variant (Media Fabric F4, thumbnails/variants.js): resized from its local copy
        // and cached (an avatar of 18 KB is under 1 KB at 96 px). Inventory's public SVG art can also be rasterized
        // from its verified remote copy. Otherwise, without a copy or a usable derivative, the original answers. A private or sandbox image takes one only with a valid
        // signature (the drive's previews, MediaHub), served with the same private, no-store headers as the original.
        const variants = require('../thumbnails/variants');
        const spec = VARIANT_MIME.test(mime) && (signed || (obj.visibility !== 'private' && !sandbox)) ? variants.parse(req.query) : null;
        if (spec && !spec.error && isSvg(mime)) spec.svg = true;   // drawn to pixels from its bytes (thumbnails/variants.js)
        if (spec && spec.error) return res.status(400).json({ error: spec.error });
        // A viewer of a native object, counted once a day without being identified (objects/popularity.js); the
        // object tiering reads these counts. Sandbox objects are never tiered, so they are not counted.
        if (!obj.legacy_ref && !sandbox) await require('./popularity').record(obj, req);
        // Placement router (server/placement/router.js) is the only function that picks a provider.
        // The router ignores locations not in state='present', skips open breakers and unprobed
        // providers, and ranks by preference tier with the measured 5-minute EWMA latency and the
        // design's ±15 % tie band: a verified R2 copy (the hot cache) for playback, then local, R2, B2.
        const router = require('../placement/router');
        // The shield could not fetch this read (nginx handed it back): another copy, and no shield for this one.
        const shieldFailed = require('../placement/shield').failedOf(req);
        const decision = await router.route({
            object: obj, purpose: 'playback', session: router.sessionFor(req, obj.id),
            contentType: mime, contentDisposition: headers['Content-Disposition'], expiresIn: 300,
            exclude: shieldFailed ? [shieldFailed] : [],
        });
        // A read a copy other than R2 serves is a hot-cache miss (objects/origin-reads.js: per object and hour, no
        // reader data); the tiering's origin-cost rule reads these. Native, non-sandbox GETs only, as the viewers above.
        const originReads = require('./origin-reads');
        const missed = (provider, bytes) => {
            if (!obj.legacy_ref && !sandbox && req.method === 'GET') originReads.record({ objectId: obj.id, provider, bytes });
        };
        const asked = () => originReads.bytesAsked(req.headers.range, obj.size_bytes);
        // Walk the router's ranked copies: stream a local one, redirect to a presigned remote one.
        // A stale `present` local row whose file is gone falls through to the next copy.
        // The router's candidates carry their keys: a copy it resolved without a media_locations row (the object's
        // own canonical copy) is served too.
        if (spec) {
            const local = (decision.candidates || []).find((loc) => loc.provider === 'local' && fs.existsSync(loc.key));
            let v = null;
            try {
                if (local) v = await objectVariants().get(local.key, spec);
                else if (spec.svg && !sandbox && obj.app_id === 'inventory' && obj.kind === 'asset' && obj.visibility === 'public') {
                    v = await require('./inventory-art').remoteInventoryVariant(obj, spec, decision, objectVariants());
                }
            } catch { v = null; }
            if (v) {
                // An image variant is a read too, and no R2 copy served it: a miss, or image demand is undercounted. Drawn
                // from a remote copy just now (v.origin, set only for the read that fetched it): that provider and the
                // bytes it sent; otherwise Media's own disk sent the variant's bytes ('local', $0).
                if (v.origin) missed(v.origin.provider, v.origin.bytes);
                else missed('local', v.size);
                res.writeHead(200, { ...headers, 'Content-Type': v.type, 'Content-Length': v.size, 'Content-Disposition': contentDisposition(filename, { inline: true }) });
                return pipeFile(res, v.file);
            }
        }
        for (const loc of decision.candidates || []) {
            const provider = loc.provider;
            if (provider === 'local') {
                if (fs.existsSync(loc.key)) { missed('local', asked()); return require('../public/routes').streamFileWithRange(req, res, loc.key, headers); }
                continue;
            }
            if (soundRender) {
                const url = (provider === decision.provider && decision.url)
                    || await require('../vod/vod-storage').presignGet(provider, loc.key, 300, { contentType: mime }).catch(() => null);
                // Its bytes come from `provider` through Media: from B2 a miss like a redirect to it (record() skips R2).
                if (url && await streamThrough(req, res, { url, provider, headers }) !== false) { missed(provider, asked()); return; }
                if (res.headersSent) return;
                continue;
            }
            // The origin shield (placement/shield.js): a public copy on a shielded provider is served by nginx through its
            // slice cache, with a long internal presign that never reaches the viewer (only on the DNS-only edge host).
            const shield = require('../placement/shield');
            const shielded = shield.enabled(provider) && provider !== shieldFailed;
            if (shielded && !sandbox && obj.visibility !== 'private' && !shield.onEdge(req)) {
                const edge = shield.toEdge(req, provider);
                if (edge) { res.set('Cache-Control', 'private, max-age=0'); res.set('X-Robots-Tag', robots); return res.redirect(302, edge); }
            }
            if (shielded && shield.onEdge(req) && !sandbox && obj.visibility !== 'private') {
                const inner = await require('../vod/vod-storage').presignGet(provider, loc.key, shield.SHIELD_TTL_SECONDS, { contentType: mime, contentDisposition: headers['Content-Disposition'] }).catch(() => null);
                const t = inner && shield.target({ provider, url: inner, visibility: obj.visibility, sandbox, edge: shield.edgeOf(req) });
                // nginx's slice cache serves repeats, and Node cannot see which slices it fetched: a miss, 0 origin bytes.
                if (t) { missed(provider, 0); return shield.send(res, t, headers); }
            }
            // The router already signed its first choice; a fallback copy is signed here.
            const url = (provider === decision.provider && decision.url) || await require('../vod/vod-storage').presignGet(provider, loc.key, 300, { contentType: mime, contentDisposition: headers['Content-Disposition'] }).catch(() => null);
            if (url) { missed(provider, asked()); res.set('Cache-Control', 'private, max-age=0'); res.set('X-Robots-Tag', robots); return res.redirect(302, url); }
        }
        return storageBusy(res, decision, 'Object bytes unavailable');
    } catch (err) {
        console.error('[Objects] /o error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to serve object' });
    }
});

/** PUT /:id/multipart/:uploadId/parts/:n (raw body; mounted ahead of the JSON body parser). */
async function putPart(req, res) {
    const obj = await load(req, res, 'write');
    if (!obj) { req.resume(); return; }
    if (!canWrite(req, obj)) { req.resume(); return problem(res, 403, 'media.object.forbidden', 'Not your object'); }
    if (obj.lifecycle_status !== 'uploading') { req.resume(); return problem(res, 409, 'media.object.not_uploading', `Object is ${obj.lifecycle_status}`); }
    const session = await loadSession(req, res, obj);
    if (!session) { req.resume(); return; }
    const n = Number(req.params.n);
    if (!Number.isInteger(n) || n < 1 || n > session.parts_expected) {
        req.resume();
        return problem(res, 400, 'media.upload.invalid_part', `part_number must be 1-${session.parts_expected}`);
    }
    const want = multipart.partSize(session, n);
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len !== want) {
        res.set('Connection', 'close'); req.resume();
        return problem(res, len > want ? 413 : 400, len > want ? 'media.upload.part_too_large' : 'media.upload.part_size_mismatch', `Part ${n} must be ${want} bytes`);
    }
    const expect = req.headers['x-content-sha256'];
    if (expect != null && !/^[a-f0-9]{64}$/i.test(String(expect))) { req.resume(); return problem(res, 400, 'media.upload.invalid_part', 'X-Content-SHA256 must be a sha256 hex digest'); }
    const got = await multipart.receivePart(req, session, n, { expectSha256: expect || null });
    if (got.error) {
        if (got.status === 413) res.set('Connection', 'close');
        return problem(res, got.status, got.code, got.error);
    }
    res.json(got);
}

/**
 * An object request whose work failed unexpectedly: logged, and answered 500 media.object.request_failed (the
 * error's own text stays in the log). A refused body (too large, malformed: a 4xx from a body parser) keeps the
 * app's answer; an answer already under way is cut off, so the client sees it is incomplete.
 */
// eslint-disable-next-line no-unused-vars
function failed(err, req, res, next) {
    const status = Number(err && err.status);
    if (status >= 400 && status < 500) return next(err);
    console.error(`[Objects] ${req.method} ${req.baseUrl}${req.route ? req.route.path : ''} error:`, err && err.message);
    if (res.headersSent) { if (!res.writableEnded) res.destroy(); return; }
    return problem(res, 500, 'media.object.request_failed', 'The request could not be completed; try again');
}
router.use(failed);

module.exports = router;
// The bytes of one object: sent once, retried after a failure.
module.exports.contentHandlers = [...[contentAuth, tenantCors, limits('media.object.content', { minute: 60, hour: 1200 }), putContent].map(wrapHandler), failed];
// A multipart upload sends its parts in a row (at least MEDIA_MULTIPART_MIN_PART_MB each, 5 MB: 600 a
// minute is 50 MB/s) and its session already bounds them; this stops only a runaway loop.
module.exports.partHandlers = [...[mpWrite, tenantCors, limits('media.object.part', { minute: 600, hour: 20000 }), putPart].map(wrapHandler), failed];
module.exports.publicRouter = publicRouter;
module.exports.storageBusy = storageBusy;      // the same "try again" answer on the v1 VOD/clip route
module.exports.sendSegmentRow = sendSegmentRow; // socket-free verification of durable ranged fallback
module.exports.INLINE = INLINE;
module.exports.isSvg = isSvg;
module.exports.SANDBOX_CSP = SANDBOX_CSP;
