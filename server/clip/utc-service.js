'use strict';

const { createHash } = require('node:crypto');

const JOB = 'clip.utc';
const ATTEMPTS = 4;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const KEY = /^[!-~]{8,200}$/;
const PRINTABLE = /^[!-~]{1,256}$/;
const MAX_SAFE_ID = /^(?:[1-9][0-9]{0,15})$/;
const OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

class ClipProblem extends Error {
    constructor(status, code, detail) { super(detail); this.status = status; this.code = code; }
}
const missing = () => new ClipProblem(404, 'resource.not_found', 'Clip or media object not found');
const unavailable = () => new ClipProblem(503, 'timeline.unavailable', 'Verified timeline media is temporarily unavailable');
const uncovered = () => new ClipProblem(422, 'timeline.window_unavailable', 'The requested window is not covered by one verified source');
const invalid = () => new ClipProblem(400, 'timeline.invalid_window', 'Specify one Media object and one increasing UTC or elapsed window');
const conflict = () => new ClipProblem(409, 'idempotency.conflict', 'This Idempotency-Key was used for a different clip window');
const digest = (input) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const iso = (ms) => new Date(ms).toISOString();
const isObjectId = (id) => typeof id === 'string' && OBJECT_ID.test(id);
const elapsed = (ms) => Number.isSafeInteger(ms) && ms >= 0;
const windowOf = (axis, fromMs, toMs) => axis === 'utc' ? { from: iso(fromMs), to: iso(toMs) } : { from_ms: fromMs, to_ms: toMs };

function parseUtc(text) {
    if (typeof text !== 'string' || !UTC.test(text)) throw invalid();
    const ms = Date.parse(text);
    const [seconds, fraction = ''] = text.slice(0, -1).split('.');
    // Date.parse normalizes some impossible calendar days instead of rejecting them.
    if (!Number.isSafeInteger(ms) || iso(ms) !== seconds + '.' + fraction.padEnd(3, '0') + 'Z') throw invalid();
    return ms;
}

function parseId(value) {
    const text = String(value);
    if (!MAX_SAFE_ID.test(text)) return null;
    const id = Number(text);
    return Number.isSafeInteger(id) ? id : null;
}

function principalOf(value) {
    if (!value || typeof value.key !== 'string' || !PRINTABLE.test(value.key)) {
        throw new ClipProblem(401, 'token.missing', 'A verified caller is required');
    }
    const userId = value.userId == null ? null : parseId(value.userId);
    if ((value.userId != null && userId === null) || (value.subject != null && (typeof value.subject !== 'string' || !SUBJECT.test(value.subject)))
        || (value.tenant != null && (typeof value.tenant !== 'string' || !PRINTABLE.test(value.tenant)))) throw missing();
    const authority = value.authority == null ? (value.subject != null ? 'user' : 'service') : value.authority;
    if (authority !== 'user' && authority !== 'service') throw missing();
    if (value.requiresBroadcast != null && typeof value.requiresBroadcast !== 'boolean') throw missing();
    return { key: value.key, userId, subject: value.subject ?? null, tenant: value.tenant ?? null,
        authority, requiresBroadcast: value.requiresBroadcast === true };
}

function parseRequest(body, key, principal) {
    if (typeof key !== 'string' || !KEY.test(key)) {
        throw new ClipProblem(400, 'idempotency.invalid_key', 'Idempotency-Key must be 8–200 printable, non-space ASCII characters');
    }
    if (!body || Array.isArray(body) || typeof body !== 'object' || !isObjectId(body.object_id)) throw invalid();
    const keys = Object.keys(body).sort().join(',');
    const axis = keys === 'from,object_id,to' ? 'utc' : keys === 'from_ms,object_id,to_ms' ? 'elapsed' : null;
    if (!axis) throw invalid();
    const fromMs = axis === 'utc' ? parseUtc(body.from) : body.from_ms;
    const toMs = axis === 'utc' ? parseUtc(body.to) : body.to_ms;
    if ((axis === 'elapsed' && (!elapsed(fromMs) || !elapsed(toMs))) || fromMs >= toMs) throw invalid();
    return { objectId: body.object_id, axis, fromMs, toMs, principal: principalOf(principal), key,
        requestHash: digest([axis, fromMs, toMs]) };
}

function resourceOf(value, request) {
    if (!value || value.objectId !== request.objectId || typeof value.appId !== 'string' || !PRINTABLE.test(value.appId)
        || (request.appId && value.appId !== request.appId)
        || (request.principal.tenant && value.appId !== request.principal.tenant)
        || !['public', 'unlisted', 'private'].includes(value.visibility)) throw missing();
    const ownerUserId = value.ownerUserId == null ? null : parseId(value.ownerUserId);
    const namespace = value.namespace ?? value.namespaceId ?? null;
    if ((value.ownerUserId != null && ownerUserId === null) || (namespace != null && typeof namespace !== 'string')) throw missing();
    return { objectId: value.objectId, appId: value.appId, visibility: value.visibility, ownerUserId, namespace };
}

function sameResource(a, b) {
    return ['objectId', 'appId', 'visibility', 'ownerUserId', 'namespace'].every((key) => a[key] === b[key]);
}

/** A verified source witness, regardless of source product or elapsed/UTC request axis. */
function sourceOf(win, request) {
    if (!win) throw uncovered();
    const { startMs, endMs, revision, epochId } = win;
    const pinObjectId = win.pinObjectId ?? win.objectId;
    const vodId = win.vodId == null ? null : parseId(win.vodId);
    if (win.objectId !== request.objectId || win.appId !== request.appId || !isObjectId(pinObjectId)
        || !['utc-v1', 'static-v1'].includes(win.format) || (win.vodId != null && vodId === null)
        || !Number.isSafeInteger(revision) || revision < 1 || typeof epochId !== 'string' || !PRINTABLE.test(epochId)
        || !elapsed(startMs) || !elapsed(endMs) || endMs - startMs !== request.toMs - request.fromMs) throw uncovered();
    return { objectId: win.objectId, appId: win.appId, pinObjectId, vodId, format: win.format, revision, epochId,
        startMs, endMs, audioOnly: win.audioOnly === true, resource: request.resource };
}

function sameSource(before, now) {
    return now.revision >= before.revision && sameResource(before.resource, now.resource)
        && ['objectId', 'appId', 'pinObjectId', 'vodId', 'format', 'epochId', 'startMs', 'endMs', 'audioOnly'].every((k) => before[k] === now[k]);
}

function samePrincipal(a, b) { return a.key === b.key && a.userId === b.userId && a.subject === b.subject; }

function createUtcClipService({ store, authorize, resolveWindow, jobError }) {
    if (!store || typeof authorize !== 'function' || typeof resolveWindow !== 'function' || typeof jobError !== 'function') {
        throw new TypeError('Timeline clips need a store, current-authority check, verified resolver and job errors');
    }
    async function check(request, action, clipObjectId = null) {
        const { objectId, principal } = request;
        return resourceOf(await authorize({ objectId, principal, action, ...(clipObjectId ? { clipObjectId } : {}) }), request);
    }
    async function verified(request) {
        const { objectId, principal, axis, fromMs, toMs, resource } = request;
        return sourceOf(await resolveWindow({ objectId, principal, axis, fromMs, toMs, resource }), request);
    }
    function replay(row, request) {
        if (row.request_hash !== request.requestHash) throw conflict();
        return row.accepted;
    }

    async function create({ body, key, principal }) {
        const request = parseRequest(body, key, principal);
        // Resolve real, current object access before revealing whether this key has been used.
        request.resource = await check(request, 'create');
        request.appId = request.resource.appId;
        request.principal.tenant = request.appId;
        const actor = request.principal;
        request.scopeKey = digest(['media.timeline.clip.create', request.appId, actor.key, actor.subject, actor.userId, request.objectId, request.key]);
        delete request.key;
        const prior = await store.find(request.scopeKey, request.appId);
        if (prior) return replay(prior, request);
        const limit = await store.durationLimitMs();
        const duration = request.toMs - request.fromMs;
        if (duration > limit) {
            throw new ClipProblem(422, 'timeline.window_unavailable', 'The clip duration is outside Media’s limits');
        }
        let source;
        try { source = await verified(request); }
        catch (err) {
            // An identical request may have committed while the source aged out during this lookup.
            const now = await store.find(request.scopeKey, request.appId);
            if (!now || err.status === 404 || err.status === 403) throw err;
            await check(request, 'create');
            return replay(now, request);
        }
        if (!sameResource(request.resource, await check(request, 'create'))) throw missing();
        const saved = await store.accept(request, source);
        return saved.replayed ? replay(saved.row, request) : saved.row.accepted;
    }

    async function read({ clipObjectId, principal }) {
        if (!isObjectId(clipObjectId)) throw missing();
        const actor = principalOf(principal);
        const row = await store.findClip(clipObjectId);
        if (!row || !samePrincipal(row.principal, actor) || (actor.tenant && row.app_id !== actor.tenant)) throw missing();
        await check({ objectId: row.object_id, appId: row.app_id, principal: actor }, 'read', clipObjectId);
        return store.result(row);
    }

    const jobSpec = {
        lane: 'clips', maxAttempts: ATTEMPTS, timeoutMs: 45_000, needsObject: false,
        validate() {
            // The generic jobs API cannot create a detached timeline job without an authorized receipt.
            throw jobError('media.job.invalid', 'Create timeline clips through /v1/clips', { status: 400, permanent: true });
        },
        async run(job, ctx) {
            const id = job.params?.clip_object_id;
            if (!isObjectId(id) || job.object_id !== id) throw jobError('not_found', 'The timeline clip was removed', { permanent: true });
            const row = await store.findClip(id);
            if (!row || row.app_id !== job.app_id || row.job_id !== job.id) throw jobError('not_found', 'The timeline clip was removed', { permanent: true });
            // Recovery after a crash between the fenced checkpoint and the job's success update.
            if (row.actual_from_ms != null && row.actual_to_ms != null && row.clip_status === 'ready') {
                return { clip_object_id: id, status: 'ready' };
            }
            const request = {
                objectId: row.object_id, appId: row.app_id, principal: row.principal, axis: row.axis,
                fromMs: Number(row.from_ms), toMs: Number(row.to_ms),
            };
            try {
                ctx.signal.throwIfAborted();
                request.resource = await check(request, 'publish', id);
                const current = await verified(request);
                if (!sameSource(row.source, current)) throw uncovered();
                ctx.signal.throwIfAborted();
                await ctx.saveCheckpoint({ clip_object_id: id, verified: true }, () => store.publish({ id, jobId: job.id, request, source: current }));
                store.wake();
                return { clip_object_id: id, status: 'ready' };
            } catch (err) {
                if (ctx.signal.aborted || err.code === 'media.job.lease_lost') throw err;
                const permanent = [400, 403, 404, 422].includes(err?.status);
                if (permanent || ctx.attempt >= ATTEMPTS) {
                    await ctx.saveCheckpoint({ clip_object_id: id, verified: false }, () => store.fail({ id, appId: row.app_id, jobId: job.id }));
                    store.wake();
                }
                throw jobError(permanent ? 'timeline.window_unavailable' : 'timeline.unavailable',
                    permanent ? 'The requested media could not be verified' : 'Timeline clip processing could not complete', { permanent });
            }
        },
    };
    return { create, read, jobSpec };
}

module.exports = {
    JOB, ClipProblem, missing, unavailable, uncovered, conflict, isObjectId, parseUtc, parseId, parseRequest, windowOf,
    sourceOf, sameSource, createUtcClipService, iso,
};
