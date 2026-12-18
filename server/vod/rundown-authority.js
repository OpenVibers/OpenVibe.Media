'use strict';

const db = require('../db/database');
const { tenantAuth } = require('../auth');

const READ_CAP = 'media.object.read';
const authenticate = tenantAuth({ verb: 'read' });
const notFound = (res) => res.status(404).json({ error: 'Not found' });
const unavailable = (res) => res.status(503).json({ error: 'Recording authority unavailable' });

function exactId(value) {
    return typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))
        ? Number(value) : null;
}

// One primary-store statement for the exact Live VOD and stream. No object projection
// (which can lag), detail serialization, repair, probe, watch ID, reads of bytes or views.
// A contradictory public share cannot widen a restricted legacy row. The usual 'people'
// share mirrors to private in the legacy column, but is still reported as people here.
const recordingSql = `WITH recording AS (
    SELECT v.id, CASE
        WHEN COALESCE(v.visibility, 'public') = 'public' AND v.is_public = 1 THEN 'public'
        WHEN v.visibility = 'unlisted' THEN 'link'
        ELSE 'private' END AS legacy_audience
    FROM vods v
    WHERE v.app_id = 'live' AND v.id = ? AND v.stream_id = ?
      AND COALESCE(v.is_recording, 0) = 0 AND COALESCE(v.clips_only, 0) = 0
      AND v.quarantined_at IS NULL AND COALESCE(v.health_status, '') NOT IN ('corrupt', 'zero_byte', 'missing_file')
      AND NULLIF(v.file_path, '') IS NOT NULL
      AND (COALESCE(v.duration_seconds, v.probe_duration_seconds, 0) > 0 OR v.file_size > 0)
)
SELECT CASE
    WHEN s.audience = 'public' AND recording.legacy_audience <> 'public' THEN recording.legacy_audience
    WHEN s.audience IS NOT NULL THEN s.audience
    ELSE recording.legacy_audience
END AS visibility
FROM recording LEFT JOIN shares s ON s.service = 'media' AND s.kind = 'vod'
    AND s.resource_id = CAST(recording.id AS TEXT)`;

async function authenticateLive(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (req.params.app !== 'live' || req.get('x-ov-user-id') !== undefined) return notFound(res);
    try { return await authenticate(req, res, next); }
    catch { return unavailable(res); }
}

async function recordingAuthority(req, res) {
    if (req.authType !== 'app' || req.appId !== 'live' || req.principal?.sub !== 'svc:live'
        || req.grant?.actor_type !== 'service' || req.grant.on_behalf_of != null
        || !req.principal.cap.includes(READ_CAP)) return notFound(res);
    const id = exactId(req.params.id);
    const streamId = exactId(req.query.stream_id);
    if (id == null || streamId == null) return notFound(res);

    try {
        const row = await db.get(recordingSql, [id, streamId]);
        if (row && !['public', 'link', 'people', 'private'].includes(row.visibility)) return unavailable(res);
        res.set('x-ov-fresh-read', '1');
        return res.json({ exists: Boolean(row), visibility: row?.visibility ?? null });
    } catch { return unavailable(res); }
}

module.exports = [authenticateLive, recordingAuthority];
