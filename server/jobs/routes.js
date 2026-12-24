/**
 * OpenVibe.Media — Jobs API v2 (mounted at /api/v2/:app/jobs; docs/object-model.md#jobs)
 *
 * GET    /                    cursor list, newest first (?status&type&object_id&limit&cursor)
 * POST   /                    { type, object_id?, params?, max_attempts? } + Idempotency-Key
 *                              -> 202 { job } new | 200 { job } + Idempotent-Replayed: true
 * GET    /:jobId              one job
 * POST   /:jobId/approve      a proposal (status proposed) -> queued
 * POST   /:jobId/cancel       cancel (also DELETE /:jobId): proposed/queued at once -> 200;
 *                              running -> 202 { job } with cancel_requested until it stops; finished -> 409
 *
 * Auth as the objects API: the app key, or a Network token holding the verb (server/auth.js VERBS):
 * list (GET /) and read (GET /:jobId) for the tenant's root namespace; transform (create, approve,
 * cancel: media.derivative.create, or media.object.upload as before) for the namespace of the job's
 * object (the root for a job with none); a developer project's app tokens on its own tenant. With
 * X-OV-User-Id (app key) the caller acts for one of the app's users: it sees and decides only jobs
 * it created or jobs on objects it owns, and creates jobs on its own objects only. A sound's render
 * job is seen by a caller acting for a person (X-OV-User-Id or X-OV-Subject) only when the sound is
 * theirs (docs/sounds.md). Errors are RFC 9457 problems.
 */
'use strict';

const express = require('express');
const { http } = require('openvibe-contracts');
const model = require('../objects/model');
const queue = require('./queue');
const db = require('../db/database');
const { tenantAuth, tenantCors, namespaceGrant } = require('../auth');
const { limits } = require('../actor-limits');

const transform = tenantAuth({ verb: 'transform', namespaced: true, project: true });
const read = tenantAuth({ verb: 'read', project: true });
const list = tenantAuth({ verb: 'list', project: true });
// Per-actor limits (server/actor-limits.js): reads take the defaults. A job runs sharp or ffmpeg on a
// worker with one or two slots, so a caller queues or approves at most one every six seconds.
const QUEUE = { minute: 10, hour: 200 };

function problem(res, status, code, detail, extra) {
    return http.sendProblem(res, status, code, { detail, extra });
}

function who(req) {
    if (req.principal) return req.principal.sub;
    return `app:${req.appId}${req.authType === 'user' ? `:user:${req.userId}` : ''}`;
}

async function ownsJob(req, job) {
    // A sound's render job carries the maker's draft (its sound id and every cut): a caller acting for a person, also
    // one named only in X-OV-Subject, sees it only when that sound is theirs (sounds/routes.js personOf).
    const person = require('../sounds/routes').personOf(req);
    if (person && job.job_type === 'sound.render') {
        if (!(await require('../sounds/schema').schema()).soundsTable) return false;   // a drill's pre-sounds copy
        const soundId = queue.parseJson(job.params, {}).sound_id;
        const sound = soundId ? await db.get('SELECT owner_subject, owner_user_id FROM media_sounds WHERE id = ? AND app_id = ?', [String(soundId), job.app_id]) : null;
        return !!sound && require('../sounds/routes').ownedBy(person, sound);
    }
    if (req.authType !== 'user') return true;
    if (job.owner_user_id != null && job.owner_user_id === req.userId) return true;
    const obj = job.object_id ? await model.getObject(job.object_id) : null;
    return !!(obj && obj.owner_user_id != null && obj.owner_user_id === req.userId);
}

async function load(req, res) {
    const job = await queue.getForApp(String(req.params.jobId || ''), req.appId);
    if (!job || !await ownsJob(req, job)) { problem(res, 404, 'media.job.not_found', 'No such job in this namespace'); return null; }
    return job;
}

/** Transform is granted per namespace: the job's object's, or the tenant's root for a job with none (else answered). */
async function mayTransform(req, res, obj) {
    const g = await namespaceGrant(req, 'transform', obj ? obj.namespace : db.rootNamespace(req.appRow));
    if (!g.allowed) { problem(res, 403, g.code, g.reason); return false; }
    return true;
}

function sendJobError(res, err) {
    if (err instanceof queue.JobError) {
        if (err.retryAfterS) res.set('Retry-After', String(err.retryAfterS));
        return problem(res, err.status || 400, err.code, err.message);
    }
    console.error('[Jobs] API error:', err.message);
    return problem(res, 500, 'media.job.failed_request', 'Job request failed');
}

const router = express.Router({ mergeParams: true });
router.use(tenantCors);

router.get('/', list, limits('media.job.list'), async (req, res) => {
    try {
        const q = req.query;
        if (q.cursor && !/^mjob_[0-9A-Za-z_]{1,40}$/.test(String(q.cursor))) return problem(res, 400, 'media.job.invalid', 'Bad cursor');
        if (q.status && !queue.STATUSES.includes(String(q.status))) return problem(res, 400, 'media.job.invalid', `status must be one of ${queue.STATUSES.join(', ')}`);
        const out = await queue.list(req.appId, {
            status: q.status, type: q.type, objectId: q.object_id, cursor: q.cursor, limit: q.limit,
            actingUserId: req.authType === 'user' ? req.userId : null,
            soundOwner: require('../sounds/routes').personOf(req),
        });
        res.json({ jobs: out.jobs.map(queue.jobPublic), next_cursor: out.next_cursor, limit: out.limit });
    } catch (err) { sendJobError(res, err); }
});

router.post('/', transform, limits('media.job.create', QUEUE), async (req, res) => {
    try {
        const b = req.body || {};
        const type = String(b.type || '');
        const spec = queue.typeSpec(type);
        if (!spec) return problem(res, 400, 'media.job.unknown_type', `type must be one of ${queue.typeNames().join(', ')}`);
        let obj = null;
        if (b.object_id != null && b.object_id !== '') {
            obj = await model.resolveObject(String(b.object_id), req.appId);
            if (!obj || (req.authType === 'user' && obj.visibility === 'private' && obj.owner_user_id !== req.userId)) {
                return problem(res, 404, 'media.object.not_found', 'No such object in this namespace');
            }
            if (req.authType === 'user' && obj.owner_user_id !== req.userId) return problem(res, 403, 'media.object.forbidden', 'Not your object');
        } else if (spec.needsObject) {
            return problem(res, 400, 'media.job.invalid', `${type} needs object_id`);
        }
        if (b.params != null && (typeof b.params !== 'object' || Array.isArray(b.params) || JSON.stringify(b.params).length > 16384)) {
            return problem(res, 400, 'media.job.invalid', 'params must be an object of at most 16 KB');
        }
        const params = spec.validate ? await spec.validate({ appId: req.appId, obj, params: b.params || {} }) : (b.params || {});
        let targetObj = obj;
        if (typeof spec.targetObject === 'function') {
            targetObj = await spec.targetObject({ appId: req.appId, params });
            if (obj && targetObj && obj.id !== targetObj.id) return problem(res, 400, 'media.job.invalid', 'object_id does not match the job target');
            if (req.authType === 'user' && !targetObj) return problem(res, 404, 'media.object.not_found', 'No such object in this namespace');
            if (req.authType === 'user' && (targetObj.owner_user_id == null || targetObj.owner_user_id !== req.userId)) {
                return problem(res, targetObj.visibility === 'private' ? 404 : 403,
                    targetObj.visibility === 'private' ? 'media.object.not_found' : 'media.object.forbidden',
                    targetObj.visibility === 'private' ? 'No such object in this namespace' : 'Not your object');
            }
        }
        if (!await mayTransform(req, res, targetObj || obj)) return;
        // A sound's render is handed out by the sounds API alone, which asks on every read whether it still may be: a job's
        // copy of it (a remux, a split part) would outlive a withdrawal or a source made private (server/sounds/routes.js).
        if ((targetObj || obj) && await require('../sounds/routes').renderLineage(targetObj || obj)) {
            return problem(res, 400, 'media.job.invalid', "A sound's render is downloaded through the sounds API, not copied by a job");
        }
        const key = req.headers['idempotency-key'] || b.idempotency_key || null;
        if (key != null && !/^[\x21-\x7e]{1,200}$/.test(String(key))) return problem(res, 400, 'media.job.invalid', 'Idempotency-Key must be 1-200 visible ASCII characters');
        const r = await queue.enqueue({
            appId: req.appId, type, objectId: targetObj ? targetObj.id : (obj ? obj.id : null), params, idempotencyKey: key,
            createdBy: who(req), ownerUserId: req.authType === 'user' ? req.userId : null, maxAttempts: b.max_attempts,
        });
        if (r.replayed) res.set('Idempotent-Replayed', 'true');
        else require('./worker').kick();
        res.status(r.created ? 202 : 200).json({ job: queue.jobPublic(r.job) });
    } catch (err) { sendJobError(res, err); }
});

router.get('/:jobId', read, limits('media.job.read'), async (req, res) => {
    try {
        const job = await load(req, res);
        if (job) res.json({ job: queue.jobPublic(job) });
    } catch (err) { sendJobError(res, err); }
});

router.post('/:jobId/approve', transform, limits('media.job.approve', QUEUE), async (req, res) => {
    try {
        const job = await load(req, res);
        if (!job || !await mayTransform(req, res, job.object_id ? await model.getObject(job.object_id) : null)) return;
        if (job.status !== 'proposed') return problem(res, 409, 'media.job.not_proposed', `The job is ${job.status}; only proposals are approved`);
        const out = await queue.approve(job.id, { by: who(req) });
        if (!out) return problem(res, 409, 'media.job.not_proposed', 'The job was decided meanwhile');
        require('./worker').kick();
        res.json({ job: queue.jobPublic(out) });
    } catch (err) { sendJobError(res, err); }
});

async function cancelHandler(req, res) {
    try {
        const job = await load(req, res);
        if (!job || !await mayTransform(req, res, job.object_id ? await model.getObject(job.object_id) : null)) return;
        const out = await queue.cancel(job.id, { by: who(req) });
        if (out.finished) return problem(res, 409, 'media.job.finished', `The job already ${out.job.status}`);
        res.status(out.pending ? 202 : 200).json({ job: queue.jobPublic(out.job) });
    } catch (err) { sendJobError(res, err); }
}
// A cancel only stops work, so it is looser than queueing; both spellings share one budget.
const cancelLimit = limits('media.job.cancel', { minute: 60, hour: 1200 });
router.post('/:jobId/cancel', transform, cancelLimit, cancelHandler);
router.delete('/:jobId', transform, cancelLimit, cancelHandler);

module.exports = router;
