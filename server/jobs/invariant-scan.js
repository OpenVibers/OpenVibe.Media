/**
 * OpenVibe.Media — job type invariant.scan: the size-invariant validator (light lane)
 *
 * Scans one tenant's public playback objects (server/objects/invariant.js: ready vods/clips that are
 * public or unlisted), records media_invariant_violations, and PROPOSES one job per object above the
 * max (MEDIA_PUBLIC_OBJECT_MAX_MB, 500 MB):
 *
 *   object.split  when the duration is known: stream-copy parts of about the target size
 *                 (MEDIA_PUBLIC_OBJECT_TARGET_MB), each a new private object derived from the source
 *   object.remux  when it is not: a stream-copy remux writes the index and duration, so a split can be
 *                 planned from the remuxed copy
 *
 * Proposals wait in status `proposed` for the owner (approve -> queued, cancel -> cancelled): nothing
 * is split, remuxed, re-encoded or made private automatically. Idempotency key
 * invariant:<object id>:<type>, so a later scan never proposes the same thing twice and an owner's
 * "no" (cancelled) stands. An object with the same work open or done from someone else (a person, or
 * ./oversize-scan.js's proposal for promotion) gets none (has_work), checked again under the tenant's enqueue
 * lock so the two scans at once never both propose. A proposal whose object stopped violating (made private,
 * deleted, shrunk) is withdrawn (cancelled by system:invariant.scan) while it still waits: one the owner approved
 * meanwhile stands.
 *
 *   result { thresholds, counts, violations, proposed, already_proposed, has_work, withdrawn, by_type }
 */
'use strict';

const db = require('../db/database');
const invariant = require('../objects/invariant');
const model = require('../objects/model');
const queue = require('./queue');

const MAX_PARTS = 1000;
const SYSTEM = 'system:invariant.scan';
/** The longest length a declaration is believed for: a year. Longer is no media file, and sizing by it overflows. */
const MAX_DECLARED_SECONDS = 366 * 86400;

/**
 * The length an object's metadata declares, in seconds, or 0 when it is unknown. Metadata is the uploader's JSON, so
 * only a number or a numeric string counts: an object, array or boolean is unknown (Number() of an object whose
 * valueOf and toString are not functions throws, and Number([600]) is 600). A length is known only when it is a
 * finite positive number: a declared "Infinity" (or "1e400") plans no parts a split can write, so it is unknown too,
 * and the remux measures it. So is one over MAX_DECLARED_SECONDS ("1e300"): no recording is that long, and sizing parts
 * by it overflows (size times segment is Infinity) or plans a segment too large for a decrement to change.
 */
function declaredDuration(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return 0;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 && n <= MAX_DECLARED_SECONDS ? n : 0;
}

/** What to propose for one violating object: { type, params }. */
function planFor(obj, t = invariant.thresholds()) {
    const md = model.parseJson(obj.metadata, {});
    const size = Number(obj.size_bytes) || 0;
    const duration = declaredDuration(md.duration_seconds);
    const target = Math.max(1, t.targetBytes);
    const parts = Math.min(MAX_PARTS, Math.max(2, Math.ceil(size / target)));
    const base = { source_size_bytes: size, target_bytes: t.targetBytes, max_bytes: t.maxBytes, reason: 'public_object_too_large' };
    if (duration > 0) {
        return { type: 'object.split', params: { ...base, parts, segment_seconds: Math.max(1, Math.ceil(duration / parts)), source_duration_seconds: duration } };
    }
    return { type: 'object.remux', params: { ...base, note: 'duration unknown: a stream-copy remux writes it (and the seek index), then a split can be planned' } };
}

function proposalKey(objectId, type) {
    return `invariant:${objectId}:${type}`;
}

/**
 * The validator. `dryRun` writes nothing (no violation rows, no proposals) and returns what it would
 * propose. Used by the job below and by scripts/media-jobs.js scan.
 */
async function scanTenant(appId, { dryRun = false, scanJobId = null } = {}) {
    const report = await invariant.scan({ record: !dryRun, appId });
    const t = report.thresholds;
    const out = {
        thresholds: t, counts: report.counts, violations: 0, proposed: 0, already_proposed: 0, has_work: 0, withdrawn: 0,
        by_type: {}, dry_run: dryRun, proposals: [],
    };
    const violating = new Set();
    for (const v of report.objects) {
        if (v.level !== 'violation') continue;
        out.violations++;
        violating.add(v.object_id);
        const obj = await model.getObject(v.object_id);
        if (!obj) continue;
        const plan = planFor(obj, t);
        out.by_type[plan.type] = (out.by_type[plan.type] || 0) + 1;
        const key = proposalKey(obj.id, plan.type);
        // The same work, open or done, from someone else (a person, or the oversize scan's promotion proposal): not twice.
        const otherWork = async () => {
            const w = await require('./oversize-scan').existingWork(appId, obj.id, plan.type, { statuses: ['proposed', 'queued', 'running', 'succeeded'] });
            return w && !String(w.created_by || '').startsWith(SYSTEM) ? w : null;
        };
        if (await otherWork()) { out.has_work++; continue; }
        if (dryRun) {
            const prior = await db.get('SELECT id, status FROM media_jobs WHERE app_id = ? AND idempotency_key = ?', [appId, key]);
            if (prior) out.already_proposed++; else out.proposed++;
            out.proposals.push({ object_id: obj.id, legacy_ref: obj.legacy_ref, size_bytes: obj.size_bytes, type: plan.type, params: plan.params, existing: prior || null });
            continue;
        }
        try {
            const r = await queue.enqueue({
                appId, type: plan.type, objectId: obj.id, params: plan.params, status: 'proposed',
                idempotencyKey: key, createdBy: scanJobId ? `${SYSTEM}:${scanJobId}` : SYSTEM,
                unless: otherWork,           // again under the tenant's enqueue lock: the oversize scan may be proposing it right now
            });
            if (r.created) out.proposed++; else if (r.blocked) out.has_work++; else out.already_proposed++;
        } catch (err) {
            if (err.code !== 'media.job.idempotency_conflict') throw err;
            out.already_proposed++;             // proposed before with other numbers: the earlier proposal (and any decision on it) stands
        }
    }
    // Withdraw open proposals whose object no longer breaks the policy.
    const open = await db.all(`SELECT id, object_id FROM media_jobs WHERE app_id = ? AND status = 'proposed' AND created_by ILIKE ?`, [appId, `${SYSTEM}%`]);
    for (const p of open) {
        if (violating.has(p.object_id)) continue;
        if (dryRun) { out.withdrawn++; continue; }
        // Only while it is still a proposal: an owner who approved it meanwhile keeps the work.
        const w = await queue.withdraw(p.id, { by: SYSTEM, reason: 'the object no longer breaks the public size policy' });
        if (w && w.status === 'cancelled') out.withdrawn++;
    }
    if (!dryRun) delete out.proposals;
    return out;
}

async function run(job) {
    return await scanTenant(job.app_id, { scanJobId: job.id });
}

function validate({ obj }) {
    if (obj) throw new queue.JobError('media.job.invalid', 'invariant.scan covers the whole tenant: leave object_id out', { permanent: true });
    return {};
}

module.exports = {
    spec: { lane: 'light', maxAttempts: 2, timeoutMs: 10 * 60 * 1000, needsObject: false, validate, run },
    planFor, declaredDuration, scanTenant, proposalKey, MAX_DECLARED_SECONDS,
};
