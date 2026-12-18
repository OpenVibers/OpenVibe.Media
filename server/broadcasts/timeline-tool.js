'use strict';

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_MS = 9007199254740991;
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const inputSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'at'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    at: { anyOf: [
        { type: 'string', format: 'date-time', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:[0-5]\\d(?:\\.\\d{1,3})?(?:Z|[+-]\\d{2}:\\d{2})$' },
        { type: 'integer', minimum: 0, maximum: MAX_MS },
    ] },
} };

function invalid(message) {
    const err = new Error(message);
    err.status = 400;
    err.mcpMessage = 'Invalid tool arguments';
    return err;
}

function parseAt(value) {
    if (Number.isSafeInteger(value) && value >= 0 && value <= MAX_MS) return value;
    if (typeof value !== 'string' || !(new RegExp(inputSchema.properties.at.anyOf[0].pattern)).test(value)) {
        throw invalid('Expected at as an RFC 3339 instant or epoch milliseconds');
    }
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_MS) throw invalid('Expected a valid instant');
    return ms;
}

function createTimelineAtTool({ timeline, transcript } = {}) {
    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        const objectId = String(args.object_id || '');
        if (!OBJECT.test(objectId)) throw invalid('Expected a canonical media object ID');
        const atMs = parseAt(args.at);
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        let snap;
        try {
            snap = await timeline.snapshot(objectId, principal);
        } catch (err) {
            const out = new Error('Media object not found');
            out.status = err?.status || 404;
            out.mcpMessage = 'Media object not found';
            throw out;
        }
        const ranges = Array.isArray(snap.ranges) ? snap.ranges : [];
        let range = null;
        for (const r of ranges) {
            if (!r || typeof r.from !== 'string' || typeof r.to !== 'string') continue;
            const a = Date.parse(r.from), b = Date.parse(r.to);
            if (Number.isFinite(a) && Number.isFinite(b) && atMs >= a && atMs < b) { range = r; break; }
        }
        if (!range) {
            const minuteStart = Math.floor(atMs / 60000) * 60000;
            return { object_id: snap.object_id || objectId, revision: snap.revision, snapshot_at: snap.snapshot_at,
                at: new Date(atMs).toISOString(), elapsed_ms: null, range: null, in_gap: true,
                minute: { from: new Date(minuteStart).toISOString(), to: new Date(minuteStart + 60000).toISOString(), from_ms: null, to_ms: null },
                markers: [], transcript: null };
        }
        const rangeFromWall = Date.parse(range.from);
        const elapsed = Number(range.from_ms) + (atMs - rangeFromWall);
        const minuteStart = Math.floor(atMs / 60000) * 60000;
        const minuteEnd = minuteStart + 60000;
        const winFrom = Math.max(Number(range.from_ms), Number(range.from_ms) + (minuteStart - rangeFromWall));
        const winTo = Math.min(Number(range.to_ms), Number(range.from_ms) + (minuteEnd - rangeFromWall));
        const markers = (Array.isArray(snap.markers) ? snap.markers : [])
            .filter((m) => m && Number.isSafeInteger(Number(m.at_ms)) && Number(m.at_ms) >= winFrom && Number(m.at_ms) < winTo)
            .map((m) => ({ id: m.id, kind: m.kind, at_ms: Number(m.at_ms),
                at: new Date(rangeFromWall + (Number(m.at_ms) - Number(range.from_ms))).toISOString() }));
        let transcriptDoc = null;
        let transcriptUnavailable = false;
        if (transcript && typeof transcript.get === 'function') {
            try {
                const doc = await transcript.get(objectId, principal, { authorization: context.authorization || null, viewer: null });
                const segments = (Array.isArray(doc?.segments) ? doc.segments : [])
                    .filter((s) => s && Number.isFinite(Number(s.start_ms)) && Number.isFinite(Number(s.end_ms))
                        && Number(s.end_ms) >= winFrom && Number(s.start_ms) < winTo)
                    .slice(0, 200)
                    .map((s) => ({ start_ms: Number(s.start_ms), end_ms: Number(s.end_ms), text: String(s.text ?? ''),
                        ...(s.speaker != null ? { speaker: s.speaker } : {}) }));
                transcriptDoc = { language: doc?.language ?? null, segments };
            } catch { transcriptUnavailable = true; }
        } else transcriptUnavailable = true;
        return { object_id: snap.object_id || objectId, revision: snap.revision, snapshot_at: snap.snapshot_at,
            at: new Date(atMs).toISOString(), elapsed_ms: elapsed, range: {
                from: range.from, to: range.to, from_ms: Number(range.from_ms), to_ms: Number(range.to_ms),
            }, in_gap: false,
            minute: { from: new Date(minuteStart).toISOString(), to: new Date(minuteEnd).toISOString(), from_ms: winFrom, to_ms: winTo },
            markers, transcript: transcriptDoc, ...(transcriptUnavailable ? { transcript_unavailable: true } : {}) };
    }
    return { name: 'media.timeline.at', description: 'What happened in one minute of a media object you own: markers and transcript around a wall-clock time.',
        inputSchema, annotations, run };
}

module.exports = { createTimelineAtTool, inputSchema };
