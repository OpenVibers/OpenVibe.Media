/**
 * OpenVibe.Media — who may spend on an optional rendition (docs/media-fabric.md §5, F4)
 *
 * Source-quality playback is the default. A lower rung (rendition.create, '720p') is made for one object only after an
 * administrator approved it for that object, through the app's own key (admin/routes.js /renditions), having first read
 * its CPU and storage estimate: the approval must name the estimate_id it read, and a changed estimate (a re-cut source)
 * is refused. Without an approval row (media_rendition_grants) the rung is off for that object everywhere:
 *   - timeline-queue.queueRendition (the lazy path of /o/:id/master.m3u8 and download?format=json) queues no job,
 *   - jobs/rendition.js refuses the job when it is posted, when it runs, and in the transaction that publishes its rows,
 *   - objects/hls.js renditionsFor leaves it out of the master playlist, and /o/:id/<rung>/index.m3u8 and its init and
 *     segments (/o/:id/<rung>/<name>) are 404.
 *   - jobs/pack.js refuses object.pack of the rung when it is posted, when it runs and before each chunk upload.
 * A lookup that fails counts as "not approved" for listing and queueing; inside the job it throws (grantNow), so the job
 * is retried rather than refused for good. Withdrawing an approval keeps the stored rows (cleanup is a separate
 * decision) and never touches the source. Analytics or a play request never approve anything.
 * The estimate's storage is capped at the source's size, and jobs/rendition.js holds the encode to that cap: a rung that
 * comes out larger than its source is refused before anything is stored (media.rendition.over_source).
 */
'use strict';

const crypto = require('crypto');
const db = require('../db/database');

// The basis of the estimate, shown with it: libx264 veryfast CRF 21 + AAC 128k, measured roughly on this host class.
const CPU_SECONDS_PER_MEDIA_SECOND = 1.5;
const BYTES_PER_MEDIA_SECOND = { '720p': 340000 };   // about 2.7 Mbit/s
const BASIS = 'libx264 veryfast CRF 21 with 128k AAC: about 1.5 CPU seconds and 340 kB of storage per second of video, never more storage than the source (an encode larger than the source is not stored)';

function rungs() { return require('../jobs/rendition').RENDITIONS; }

/** The approvals of one object: Map(rendition → row). Throws when the lookup fails; callers treat that as none. */
async function grantsOf(objectId) {
    const rows = await db.all('SELECT * FROM media_rendition_grants WHERE object_id = ?', [String(objectId)]);
    return new Map(rows.map((r) => [r.rendition, r]));
}

/** The approval row of one object and rung, or null. A failed lookup answers null (not approved), logged. */
async function grantOf(objectId, rendition) {
    try {
        return await db.get('SELECT * FROM media_rendition_grants WHERE object_id = ? AND rendition = ?', [String(objectId), String(rendition)]) || null;
    } catch (err) {
        console.warn(`[Renditions] Approval lookup failed for ${objectId}/${rendition}:`, err.message);
        return null;
    }
}

/**
 * The approval row of one object and rung for a job, or null. Unlike grantOf a failed lookup throws, so the job is
 * retried instead of failing for good as "not approved" while the approval stands. With `lock` (inside the caller's
 * transaction) the row is held FOR SHARE until it commits: a withdrawal waits for that commit, or wins before it.
 */
async function grantNow(objectId, rendition, { lock = false } = {}) {
    return await db.get(`SELECT * FROM media_rendition_grants WHERE object_id = ? AND rendition = ?${lock ? ' FOR SHARE' : ''}`,
        [String(objectId), String(rendition)]) || null;
}

/** What making one rung of an object would cost, from its source timeline; estimate_id names this exact answer. */
async function estimate(obj, rendition) {
    const timeline = require('./timeline');
    const target = rungs()[rendition];
    const rows = await timeline.list(obj.id, timeline.SOURCE);
    const segs = rows.filter((r) => Number(r.seq) > 0);
    const md = require('./model').parseJson(obj.metadata, {});
    const seconds = segs.length ? Number(segs[segs.length - 1].end_ms) / 1000 : 0;
    const sourceBytes = Number(obj.size_bytes) || 0;
    const sourceHeight = Number(md.renditions && md.renditions.source && md.renditions.source.height) || null;
    let reason = null;
    if (obj.lifecycle_status !== 'ready' || !require('../jobs/derive').isMediaObject(obj)) reason = 'not a ready video';
    else if (require('./timeline-queue').isVirtualClip(obj)) reason = 'it plays from another video, which has its own renditions';
    else if (!segs.length) reason = 'no source timeline yet';
    else if (sourceHeight && sourceHeight <= target) reason = `the source is ${sourceHeight}p, not above ${rendition}`;
    const bytes = Math.ceil(seconds * BYTES_PER_MEDIA_SECOND[rendition]);
    const out = {
        rendition, target_height: target, applicable: !reason, reason,
        source: { seconds, bytes: sourceBytes, height: sourceHeight },
        cpu_seconds: Math.ceil(seconds * CPU_SECONDS_PER_MEDIA_SECOND),
        storage_bytes: sourceBytes ? Math.min(bytes, sourceBytes) : bytes,
        basis: BASIS,
    };
    const version = require('./timeline-queue').sourceVersion(rows);
    out.estimate_id = crypto.createHash('sha256').update(JSON.stringify([obj.id, version, out])).digest('hex').slice(0, 16);
    return out;
}

/** The idempotency-key suffix of an approval: a job queued for an earlier approval is never replayed for this one. */
function keySuffix(grant) { return grant ? `:${grant.grant_id}` : ''; }

/**
 * The job an approval is waiting on, from the rung's rendition.create jobs (newest first): the one queued under its own
 * key, else the one queueRendition joined instead (dedupeActive: a job of an earlier approval still queued or running
 * when this one was made runs under this approval, since the job checks the approval standing now), queued or running,
 * or finished since this approval was made. Without either, null (waiting: the next play request queues it).
 */
function jobOf(grant, rungJobs) {
    return rungJobs.find((j) => String(j.idempotency_key).endsWith(keySuffix(grant)))
        || rungJobs.find((j) => j.status === 'queued' || j.status === 'running')
        || rungJobs.find((j) => j.finished_at && String(j.finished_at) >= String(grant.granted_at))
        || null;
}

/**
 * Each rung of an object, with its estimate, its approval, and how far it got: off (no approval), waiting (approved,
 * no job yet), queued/running/failed (the job of this approval), skipped (the job found nothing to make) or ready
 * (rows exist, so the master playlist lists it), with the actual bytes and encode time once ready.
 */
async function status(obj) {
    const timeline = require('./timeline');
    const grants = await grantsOf(obj.id);
    const jobs = await db.all("SELECT * FROM media_jobs WHERE object_id = ? AND job_type = 'rendition.create' ORDER BY created_at DESC, id DESC", [obj.id]);
    const out = [];
    for (const name of Object.keys(rungs())) {
        const g = grants.get(name) || null;
        const rows = await timeline.segments(obj.id, name);
        const stored = rows.reduce((a, r) => a + Number(r.byte_length), 0);
        const job = g && jobOf(g, jobs.filter((j) => String(j.idempotency_key || '').startsWith(`rendition.create:${obj.id}:${name}:`)));
        let readiness = 'off';
        if (g && rows.length) readiness = 'ready';
        else if (g && job) readiness = job.status === 'succeeded' ? (require('./model').parseJson(job.result, {}).skipped ? 'skipped' : 'waiting') : job.status;
        else if (g) readiness = 'waiting';
        const secs = job && job.started_at && job.finished_at ? Math.max(0, Math.round((Date.parse(`${job.finished_at}Z`) - Date.parse(`${job.started_at}Z`)) / 1000)) : null;
        out.push({
            ...await estimate(obj, name),
            approved: !!g, approved_by: g ? g.granted_by : null, approved_at: g ? g.granted_at : null,
            approved_estimate: g ? require('./model').parseJson(g.estimate, null) : null,
            readiness, error_code: job && job.status === 'failed' ? job.error_code : null,
            actual: readiness === 'ready' ? { segments: rows.length, storage_bytes: stored, encode_seconds: secs } : null,
            stored_bytes: stored,
        });
    }
    return out;
}

/**
 * Approve one rung for one object, given the estimate_id the approver read. → { grant, created } or { error, estimate }.
 * Two approvals at once make one row: the second answers the first's.
 */
async function approve(obj, rendition, { estimateId, by }) {
    const est = await estimate(obj, rendition);
    if (!est.applicable) return { error: 'media.rendition.not_applicable', estimate: est };
    if (String(estimateId || '') !== est.estimate_id) return { error: 'media.rendition.estimate_changed', estimate: est };
    const r = await db.run(`INSERT INTO media_rendition_grants (app_id, object_id, rendition, grant_id, estimate, granted_by)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (object_id, rendition) DO NOTHING`,
    [obj.app_id, obj.id, rendition, crypto.randomBytes(8).toString('hex'), JSON.stringify(est), String(by)]);
    return { grant: await grantOf(obj.id, rendition), created: !!(r && r.changes) };
}

/** Withdraw an approval. The rung's stored rows stay (and stay unlisted); the source is never touched. → whether one existed. */
async function withdraw(objectId, rendition) {
    const r = await db.run('DELETE FROM media_rendition_grants WHERE object_id = ? AND rendition = ?', [String(objectId), String(rendition)]);
    return !!(r && r.changes);
}

module.exports = { grantsOf, grantOf, grantNow, estimate, status, approve, withdraw, keySuffix };
