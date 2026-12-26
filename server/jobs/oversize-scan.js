/**
 * OpenVibe.Media — job type tiering.oversize.scan: split/remux proposals for objects in demand but too big to promote
 * (plan new 118, light lane)
 *
 * The R2 promoter never takes an object above promoteMaxSizeMb (server/objects/tier-policy.js), however watched it
 * is. This scan finds one tenant's native objects with the demand to promote, read exactly as the promoter reads it
 * (tiering.promotionCandidates on the daily counts: unique viewers in 7 days, recency, viewed days; never one hour
 * of reads alone), that are over that bound, and PROPOSES the work that would bring them under it:
 *
 *   object.split  when the length is known: whole-second segments sized so a part at the object's average rate
 *                 stays under min(MEDIA_PUBLIC_OBJECT_TARGET_MB, promoteMaxSizeMb), at most 1000 parts
 *   object.remux  when it is not: the remux writes the length, and a later scan can plan the split
 *
 * Like the invariant scan's, the proposals wait in status `proposed` for the owner (approve -> queued, cancel ->
 * cancelled): nothing is split, remuxed or promoted automatically, and a part is a new private object; the source
 * and its canonical copy stay as they are. Idempotency key oversize:<object id>:<type>, so a later scan never
 * proposes it twice and an owner's "no" stands (after a withdrawal, demand that comes back proposes it again, under
 * oversize:<object id>:<type>:<withdrawals>). An object with a split on record (proposed, queued, running, done,
 * failed or refused by the owner, from either scan or a person) gets none, nor a remux while one is on record; a
 * proposal the system withdrew does not count, and a remux done does not stop a split. The check is made again under
 * the tenant's enqueue lock (queue.enqueue `unless`), so this scan and the invariant scan running at once never both
 * propose. An open proposal of this scan whose object no longer qualifies (demand gone, shrunk, deleted, promoted),
 * or a remux whose object now has a known length (the split replaces it), is withdrawn, unless the candidate list
 * was cut at the limit (MAX_PROPOSALS). A withdrawal takes back only a proposal still waiting: one the owner
 * approved meanwhile stands (queue.withdraw).
 *
 * Not scheduled: an operator queues it (POST /api/v2/:app/jobs, or scripts/media-jobs.js oversize).
 *
 *   result { bound_bytes, candidates, proposed, already_proposed, has_work, cannot_split, withdrawn, by_type, truncated }
 */
'use strict';

const db = require('../db/database');
const invariant = require('../objects/invariant');
const model = require('../objects/model');
const policy = require('../objects/tier-policy');
const queue = require('./queue');

const MB = 1024 * 1024;
const MAX_PARTS = 1000;
const MAX_PROPOSALS = 1000;          // candidates one scan reads; a longer list is cut and withdraws nothing
const SYSTEM = 'system:oversize.scan';
const WORK_TYPES = ['object.split', 'object.remux'];

/**
 * A declared length in seconds, or 0 (unknown): the invariant scan's rule (./invariant-scan.js declaredDuration), so
 * both scans believe the same lengths. A number or numeric string, finite, positive and at most MAX_DECLARED_SECONDS
 * (a year); a longer one ("1e300") would size parts that overflow, so the object gets a remux that measures it.
 */
function declaredDuration(value) {
    return require('./invariant-scan').declaredDuration(value);
}

/**
 * The work for one object over boundBytes: { type, params } or { type: null, reason } when no split under the bound
 * exists (not video or audio, or more than 1000 parts). `demand` is recorded in the params as the evidence.
 */
function planFor(obj, boundBytes, demand = {}, targetBytes = invariant.thresholds().targetBytes) {
    if (!require('./derive').isMediaObject(obj)) return { type: null, reason: 'not_media' };
    const size = Number(obj.size_bytes) || 0;
    const target = Math.max(1, Math.min(targetBytes, boundBytes));
    const base = { source_size_bytes: size, target_bytes: target, max_bytes: boundBytes, reason: 'promotion_size_bound', demand };
    const duration = declaredDuration(model.parseJson(obj.metadata, {}).duration_seconds);
    if (!duration) return { type: 'object.remux', params: { ...base, note: 'length unknown: a stream-copy remux writes it, then a split can be planned' } };
    // object.split cuts whole segments of segment_seconds from the start: the longest that keeps a part under the target.
    const seg = Math.floor(target * duration / size);
    const parts = seg >= 1 ? Math.ceil(duration / seg) : Infinity;
    if (parts > MAX_PARTS) return { type: null, reason: 'too_many_parts' };
    return { type: 'object.split', params: { ...base, parts, segment_seconds: seg, source_duration_seconds: duration } };
}

/**
 * Work already on record for the object that makes a `type` proposal pointless: any split (it answers a remux too),
 * or for a remux any remux; a proposal the system withdrew does not count. A remux done does not stop a split.
 * `statuses` narrows it (the invariant scan asks only for work open or done).
 */
async function existingWork(appId, objectId, type, { statuses = null } = {}) {
    const types = type === 'object.split' ? ['object.split'] : WORK_TYPES;
    const only = statuses ? ` AND status IN (${statuses.map(() => '?').join(', ')})` : '';
    return await db.get(`SELECT id, job_type, status, created_by FROM media_jobs WHERE app_id = ? AND object_id = ? AND job_type IN (${types.map(() => '?').join(', ')})
                           AND NOT (status = 'cancelled' AND COALESCE(decided_by, '') LIKE 'system:%')${only}
                         ORDER BY created_at DESC, id DESC LIMIT 1`, [appId, objectId, ...types, ...(statuses || [])]);
}

async function scanTenant(appId, { dryRun = false, scanJobId = null, now = Date.now(), limit = MAX_PROPOSALS } = {}) {
    const tiering = require('../objects/tiering');
    // The stored policy, or no scan: settings() falls back to the defaults when the store is not loaded, and a
    // proposal sized on bounds nobody set is worse than none (get() throws instead).
    const s = { ...policy.DEFAULTS, ...policy.get().get() };
    const bound = Math.floor(s.promoteMaxSizeMb * MB);
    // The promoter's own demand query, with the size bounds moved to "over promoteMaxSizeMb" (MB is a power of two: exact).
    const rows = await tiering.promotionCandidates({ ...s, promoteMinSizeMb: (bound + 1) / MB, promoteMaxSizeMb: Number.MAX_SAFE_INTEGER / MB },
        { now, appId, limit, excludeSandbox: true });
    const out = { bound_bytes: bound, candidates: rows.length, proposed: 0, already_proposed: 0, has_work: 0, cannot_split: 0, withdrawn: 0,
        by_type: {}, truncated: rows.length >= limit, dry_run: dryRun, proposals: [] };
    const qualifying = new Map();          // object id -> the type planned for it now (null: no split under the bound)
    for (const r of rows) {
        const plan = planFor(r, bound, { unique_viewers_7d: Number(r.unique_viewers_7d) || 0, days_viewed_7d: r.days_viewed_7d, last_viewed_day: r.last_viewed_day });
        qualifying.set(r.id, plan.type);
        if (!plan.type) { out.cannot_split++; continue; }
        out.by_type[plan.type] = (out.by_type[plan.type] || 0) + 1;
        const mine = (prior) => prior.status === 'proposed' && String(prior.created_by || '').startsWith(SYSTEM);
        const prior = await existingWork(appId, r.id, plan.type);
        if (prior) {
            if (mine(prior)) out.already_proposed++; else out.has_work++;
            continue;
        }
        // A proposal this scan withdrew keeps its key: demand that comes back gets a new one (oversize:<id>:<type>:<n>).
        const gone = Number((await db.get(`SELECT COUNT(*) AS n FROM media_jobs WHERE app_id = ? AND object_id = ? AND job_type = ? AND status = 'cancelled'
                                             AND created_by LIKE ? AND decided_by = ?`, [appId, r.id, plan.type, `${SYSTEM}%`, SYSTEM])).n) || 0;
        const key = `oversize:${r.id}:${plan.type}${gone ? `:${gone}` : ''}`;
        if (dryRun) {
            out.proposed++;
            out.proposals.push({ object_id: r.id, size_bytes: Number(r.size_bytes) || 0, type: plan.type, params: plan.params });
            continue;
        }
        try {
            // Checked again under the tenant's enqueue lock: work another scan or a person put on record since the check above.
            const q = await queue.enqueue({ appId, type: plan.type, objectId: r.id, params: plan.params, status: 'proposed',
                idempotencyKey: key, createdBy: scanJobId ? `${SYSTEM}:${scanJobId}` : SYSTEM,
                unless: async () => await existingWork(appId, r.id, plan.type) });
            if (q.created) out.proposed++;
            else if (q.blocked && !mine(q.job)) out.has_work++;
            else out.already_proposed++;
        } catch (err) {
            if (err.code !== 'media.job.idempotency_conflict') throw err;
            out.already_proposed++;            // proposed before with other numbers: that proposal (and the owner's decision on it) stands
        }
    }
    if (!out.truncated) {
        const open = await db.all(`SELECT id, object_id, job_type FROM media_jobs WHERE app_id = ? AND status = 'proposed' AND created_by LIKE ?`, [appId, `${SYSTEM}%`]);
        for (const p of open) {
            const planned = qualifying.has(p.object_id) ? qualifying.get(p.object_id) : undefined;
            // Kept: the object still qualifies and the plan is the same (or none can be made now).
            const replaced = p.job_type === 'object.remux' && planned === 'object.split';
            if (planned !== undefined && !replaced) continue;
            if (dryRun) { out.withdrawn++; continue; }
            // Only while it is still a proposal: an owner who approved it meanwhile keeps the work.
            const w = await queue.withdraw(p.id, { by: SYSTEM, reason: replaced ? 'the length is known now: a split is proposed instead'
                : 'the object is no longer in demand over promoteMaxSizeMb' });
            if (w && w.status === 'cancelled') out.withdrawn++;
        }
    }
    if (!dryRun) delete out.proposals;
    return out;
}

function validate({ obj }) {
    if (obj) throw new queue.JobError('media.job.invalid', 'tiering.oversize.scan covers the whole tenant: leave object_id out', { permanent: true });
    return {};
}

module.exports = {
    spec: { lane: 'light', maxAttempts: 2, timeoutMs: 10 * 60 * 1000, needsObject: false, validate, run: async (job) => await scanTenant(job.app_id, { scanJobId: job.id }) },
    planFor, scanTenant, existingWork, declaredDuration, SYSTEM,
};
