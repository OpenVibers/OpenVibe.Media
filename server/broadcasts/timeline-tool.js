'use strict';

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):([0-5]\d)(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/;
const MAX_DATE_MS = 8640000000000000;
const MINUTE_MS = 60000;
const MAX_AT_MS = MAX_DATE_MS - MINUTE_MS;
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const inputSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'at'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    at: { anyOf: [
        { type: 'string', format: 'date-time', pattern: RFC3339.source },
        { type: 'integer', minimum: 0, maximum: MAX_AT_MS },
    ] },
} };

function invalid(message) {
    const err = new Error(message);
    err.status = 400;
    err.mcpMessage = 'Invalid tool arguments';
    return err;
}

function daysInMonth(year, month) {
    if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function parseInstant(value, { min = 0, max = MAX_DATE_MS } = {}) {
    if (typeof value !== 'string') return null;
    const m = RFC3339.exec(value);
    if (!m) return null;
    const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    const hour = Number(m[4]), minute = Number(m[5]);
    const offH = m[9] !== undefined ? Number(m[9]) : 0;
    const offM = m[10] !== undefined ? Number(m[10]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)
        || hour > 23 || minute > 59 || offH > 23 || offM > 59) return null;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms < min || ms > max) return null;
    return ms;
}

function parseAt(value) {
    if (Number.isSafeInteger(value) && value >= 0 && value <= MAX_AT_MS) return value;
    if (typeof value === 'string') {
        const ms = parseInstant(value, { min: 0, max: MAX_AT_MS });
        if (ms != null) return ms;
    }
    throw invalid('Expected at as an RFC 3339 instant or epoch milliseconds');
}

function iso(ms) {
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return null;
    return new Date(ms).toISOString();
}

function parseRange(r) {
    if (!r || typeof r !== 'object' || typeof r.from !== 'string' || typeof r.to !== 'string') return null;
    const wf = parseInstant(r.from, { min: -MAX_DATE_MS, max: MAX_DATE_MS });
    const wt = parseInstant(r.to, { min: -MAX_DATE_MS, max: MAX_DATE_MS });
    const ef = r.from_ms == null || r.from_ms === '' ? NaN : Number(r.from_ms);
    const et = r.to_ms == null || r.to_ms === '' ? NaN : Number(r.to_ms);
    if (wf == null || wt == null || wt <= wf || !Number.isSafeInteger(ef) || !Number.isSafeInteger(et)
        || ef < 0 || et <= ef) return null;
    const sources = Array.isArray(r.sources) ? r.sources.filter((v) => typeof v === 'string').slice().sort() : [];
    return { ref: { from: r.from, to: r.to, from_ms: ef, to_ms: et }, sources, wf, wt, ef, et };
}

function rangePieces(snapshot, fromMs, toMs) {
    const pieces = [];
    for (const raw of Array.isArray(snapshot?.ranges) ? snapshot.ranges : []) {
        const p = parseRange(raw);
        if (!p) continue;
        const wallFrom = Math.max(p.wf, fromMs), wallTo = Math.min(p.wt, toMs);
        if (wallTo <= wallFrom) continue;
        const deltaFrom = wallFrom - p.wf, deltaTo = wallTo - p.wf;
        if (!Number.isSafeInteger(deltaFrom) || !Number.isSafeInteger(deltaTo)) continue;
        const rawFrom = p.ef + deltaFrom, rawTo = p.ef + deltaTo;
        if (!Number.isFinite(rawFrom) || !Number.isFinite(rawTo)) continue;
        const elapsedFrom = Math.min(p.et, Math.max(p.ef, rawFrom));
        const elapsedTo = Math.min(p.et, Math.max(p.ef, rawTo));
        if (!Number.isSafeInteger(elapsedFrom) || !Number.isSafeInteger(elapsedTo) || elapsedTo <= elapsedFrom) continue;
        pieces.push({ ref: p.ref, sources: p.sources, wf: p.wf, ef: p.ef,
            from_ms: elapsedFrom, to_ms: elapsedTo, wall_from: wallFrom, wall_to: wallTo });
    }
    pieces.sort((a, b) => a.wall_from - b.wall_from || a.from_ms - b.from_ms);
    return pieces;
}

function selectedSpanKey(piece) {
    return { from_ms: piece.from_ms, to_ms: piece.to_ms,
        from: iso(piece.wall_from), to: iso(piece.wall_to), sources: piece.sources };
}

function snapshotToolError(err) {
    const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
    const out = new Error(status === 404 ? 'Media object not found' : 'Verified broadcast data is unavailable');
    out.status = status;
    out.mcpMessage = status === 404 ? 'Media object not found'
        : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
    return out;
}

function createTimelineAtTool({ timeline, transcript, reads } = {}) {
    async function requireOwner(context, objectId) {
        if (!reads || typeof reads.get !== 'function') {
            const err = new Error('Verified broadcast data is unavailable');
            err.status = 503;
            err.mcpMessage = 'Verified broadcast data is unavailable';
            throw err;
        }
        try {
            await reads.get(context.actor, objectId);
        } catch (err) {
            const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
            const out = new Error(status === 404 ? 'Media object not found' : 'Verified broadcast data is unavailable');
            out.status = status;
            out.mcpMessage = status === 404 ? 'Media object not found'
                : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
            throw out;
        }
    }

    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        const objectId = String(args.object_id || '');
        if (!OBJECT.test(objectId)) throw invalid('Expected a canonical media object ID');
        const atMs = parseAt(args.at);
        await requireOwner(context, objectId);
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        let snap;
        try {
            if (!timeline || typeof timeline.snapshotReadOnly !== 'function') {
                const err = new Error('Verified timeline data is unavailable');
                err.status = 503;
                throw err;
            }
            snap = await timeline.snapshotReadOnly(objectId, principal);
        } catch (err) {
            const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
            const out = new Error(status === 404 ? 'Media object not found' : 'Verified broadcast data is unavailable');
            out.status = status;
            out.mcpMessage = status === 404 ? 'Media object not found'
                : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
            throw out;
        }
        const minuteStart = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
        const minuteEnd = minuteStart + MINUTE_MS;
        const ranges = Array.isArray(snap.ranges) ? snap.ranges : [];
        const parsed = [];
        for (const r of ranges) {
            const p = parseRange(r);
            if (p) parsed.push(p);
        }
        let atElapsed = null;
        let atRange = null;
        for (const p of parsed) {
            if (atMs < p.wf || atMs >= p.wt) continue;
            const rawElapsed = p.ef + (atMs - p.wf);
            if (!Number.isFinite(rawElapsed)) continue;
            const elapsed = Math.min(p.et, Math.max(p.ef, rawElapsed));
            if (!Number.isSafeInteger(elapsed)) continue;
            atElapsed = elapsed;
            atRange = p.ref;
            break;
        }
        const overlaps = [];
        for (const p of parsed) {
            const ws = Math.max(p.wf, minuteStart);
            const we = Math.min(p.wt, minuteEnd);
            if (we <= ws) continue;
            const dFrom = ws - p.wf, dTo = we - p.wf;
            if (!Number.isSafeInteger(dFrom) || !Number.isSafeInteger(dTo)) continue;
            const rawFrom = p.ef + dFrom, rawTo = p.ef + dTo;
            if (!Number.isFinite(rawFrom) || !Number.isFinite(rawTo)) continue;
            const fromMs = Math.min(p.et, Math.max(p.ef, rawFrom));
            const toMs = Math.min(p.et, Math.max(p.ef, rawTo));
            if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || toMs <= fromMs) continue;
            overlaps.push({ ref: p.ref, wf: p.wf, ef: p.ef, from_ms: fromMs, to_ms: toMs, wall_from: ws, wall_to: we });
        }
        overlaps.sort((a, b) => a.wall_from - b.wall_from || a.from_ms - b.from_ms);
        const primary = atElapsed == null ? null
            : overlaps.find((o) => atMs >= o.wall_from && atMs < o.wall_to) || null;
        const markerMap = new Map();
        for (const raw of Array.isArray(snap.markers) ? snap.markers : []) {
            if (!raw || typeof raw !== 'object') continue;
            const at = Number(raw.at_ms);
            if (!Number.isSafeInteger(at)) continue;
            const piece = overlaps.find((o) => at >= o.from_ms && at < o.to_ms);
            if (!piece) continue;
            const wallMs = piece.wf + (at - piece.ef);
            if (!Number.isSafeInteger(wallMs) || Math.abs(wallMs) > MAX_DATE_MS) continue;
            const atIso = iso(wallMs);
            if (!atIso) continue;
            const key = raw.id != null ? 'id:' + String(raw.id) : `at:${at}:${String(raw.kind || '')}`;
            if (markerMap.has(key)) continue;
            markerMap.set(key, { id: raw.id, kind: raw.kind, at_ms: at, at: atIso });
        }
        const markers = [...markerMap.values()].sort((a, b) => a.at_ms - b.at_ms
            || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
        let transcriptDoc = null;
        let transcriptUnavailable = false;
        if (overlaps.length) {
            if (transcript && typeof transcript.get === 'function') {
                try {
                    const doc = await transcript.get(objectId, principal, {
                        authorization: context.authorization || null, viewer: null,
                    });
                    const seen = new Set();
                    const segments = [];
                    for (const s of Array.isArray(doc?.segments) ? doc.segments : []) {
                        if (!s || typeof s !== 'object') continue;
                        const start = Number(s.start_ms), end = Number(s.end_ms);
                        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
                        if (!overlaps.some((o) => overlapsPiece(start, end, o))) continue;
                        const text = String(s.text ?? '');
                        const key = `${start}:${end}:${s.speaker ?? ''}:${text}`;
                        if (seen.has(key)) continue;
                        seen.add(key);
                        segments.push({ start_ms: start, end_ms: end, text,
                            ...(s.speaker != null ? { speaker: s.speaker } : {}) });
                    }
                    segments.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
                    transcriptDoc = { language: doc?.language ?? null, segments: segments.slice(0, 200) };
                } catch { transcriptUnavailable = true; }
                // As in media.timeline.range: broadcast ownership is not access to the source recording, and a
                // transcript denial may be the first sign it was hidden or withdrawn. Read timeline access again after
                // the transcript attempt; a failed fresh read withholds the markers and ranges read before it, and a
                // changed minute mapping withholds the captions.
                let confirm;
                try {
                    confirm = await timeline.snapshotReadOnly(objectId, principal);
                } catch (err) {
                    throw snapshotToolError(err);
                }
                const sameMapping = !!confirm
                    && String(confirm.object_id || objectId) === String(snap.object_id || objectId)
                    && JSON.stringify(rangePieces(confirm, minuteStart, minuteEnd).map(selectedSpanKey))
                        === JSON.stringify(rangePieces(snap, minuteStart, minuteEnd).map(selectedSpanKey));
                if (transcriptDoc && !sameMapping) { transcriptDoc = null; transcriptUnavailable = true; }
            } else transcriptUnavailable = true;
        }
        await requireOwner(context, objectId);
        const overlapsOut = overlaps.map((o) => ({
            range: o.ref, from_ms: o.from_ms, to_ms: o.to_ms,
            from: iso(o.wall_from), to: iso(o.wall_to),
        }));
        return { object_id: snap.object_id || objectId, revision: snap.revision, snapshot_at: snap.snapshot_at,
            at: iso(atMs), elapsed_ms: atElapsed, range: atRange, in_gap: atElapsed == null,
            minute: { from: iso(minuteStart), to: iso(minuteEnd),
                from_ms: primary ? primary.from_ms : null, to_ms: primary ? primary.to_ms : null,
                overlaps: overlapsOut },
            markers, transcript: transcriptDoc, ...(transcriptUnavailable ? { transcript_unavailable: true } : {}) };
    }
    return { name: 'media.timeline.at', description: 'What happened in one minute of one of your broadcasts: verified markers and transcript around a wall-clock time, across every overlapping verified range without crossing gaps.',
        inputSchema, annotations, run };
}


const RANGE_MAX_MS = 24 * 60 * 60 * 1000;
const rangeInputSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'from', 'to'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    from: { anyOf: [
        { type: 'string', format: 'date-time', pattern: RFC3339.source },
        { type: 'integer', minimum: 0, maximum: MAX_DATE_MS },
    ] },
    to: { anyOf: [
        { type: 'string', format: 'date-time', pattern: RFC3339.source },
        { type: 'integer', minimum: 0, maximum: MAX_DATE_MS },
    ] },
} };

function parseBound(value, label) {
    if (Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS) return value;
    if (typeof value === 'string') {
        const ms = parseInstant(value, { min: 0, max: MAX_DATE_MS });
        if (ms != null) return ms;
    }
    throw invalid(`Expected ${label} as an RFC 3339 instant or epoch milliseconds`);
}

function overlapsPiece(start, end, piece) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return false;
    if (end === start) return start >= piece.from_ms && start < piece.to_ms;
    return end > piece.from_ms && start < piece.to_ms;
}

async function assertBroadcastOwner(reads, context, objectId) {
    if (!reads || typeof reads.get !== 'function') {
        const err = new Error('Verified broadcast data is unavailable');
        err.status = 503;
        err.mcpMessage = 'Verified broadcast data is unavailable';
        throw err;
    }
    try {
        await reads.get(context.actor, objectId);
    } catch (err) {
        const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
        const out = new Error(status === 404 ? 'Media object not found' : 'Verified broadcast data is unavailable');
        out.status = status;
        out.mcpMessage = status === 404 ? 'Media object not found'
            : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
        throw out;
    }
}

function createTimelineRangeTool({ timeline, transcript, reads } = {}) {
    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        const objectId = String(args.object_id || '');
        if (!OBJECT.test(objectId)) throw invalid('Expected a canonical media object ID');
        const fromMs = parseBound(args.from, 'from');
        const toMs = parseBound(args.to, 'to');
        if (toMs <= fromMs) throw invalid('to must be after from');
        if (toMs - fromMs > RANGE_MAX_MS) throw invalid('The range must be at most 24 hours');
        await assertBroadcastOwner(reads, context, objectId);
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        let snap;
        try {
            if (!timeline || typeof timeline.snapshotReadOnly !== 'function') {
                const err = new Error('Verified timeline data is unavailable');
                err.status = 503;
                throw err;
            }
            snap = await timeline.snapshotReadOnly(objectId, principal);
        } catch (err) {
            const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
            const out = new Error(status === 404 ? 'Media object not found' : 'Verified broadcast data is unavailable');
            out.status = status;
            out.mcpMessage = status === 404 ? 'Media object not found'
                : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
            throw out;
        }
        const overlaps = rangePieces(snap, fromMs, toMs);
        const markerMap = new Map();
        for (const raw of Array.isArray(snap.markers) ? snap.markers : []) {
            if (!raw || typeof raw !== 'object') continue;
            const at = Number(raw.at_ms);
            if (!Number.isSafeInteger(at)) continue;
            const piece = overlaps.find((o) => at >= o.from_ms && at < o.to_ms);
            if (!piece) continue;
            const wallMs = piece.wf + (at - piece.ef);
            if (!Number.isSafeInteger(wallMs) || Math.abs(wallMs) > MAX_DATE_MS) continue;
            const atIso = iso(wallMs);
            if (!atIso) continue;
            const key = raw.id != null ? 'id:' + String(raw.id) : `at:${at}:${String(raw.kind || '')}`;
            if (markerMap.has(key)) continue;
            markerMap.set(key, { id: raw.id, kind: raw.kind, at_ms: at, at: atIso });
        }
        const markers = [...markerMap.values()].sort((a, b) => a.at_ms - b.at_ms
            || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
        let transcriptDoc = null;
        let transcriptUnavailable = false;
        if (overlaps.length) {
            if (transcript && typeof transcript.get === 'function') {
                let fetched = false;
                try {
                    const doc = await transcript.get(objectId, principal, {
                        authorization: context.authorization || null, viewer: null,
                    });
                    const seen = new Set();
                    const segments = [];
                    for (const seg of Array.isArray(doc?.segments) ? doc.segments : []) {
                        if (!seg || typeof seg !== 'object') continue;
                        const start = Number(seg.start_ms), end = Number(seg.end_ms);
                        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
                        if (!overlaps.some((o) => overlapsPiece(start, end, o))) continue;
                        const text = String(seg.text ?? '');
                        const key = `${start}:${end}:${seg.speaker ?? ''}:${text}`;
                        if (seen.has(key)) continue;
                        seen.add(key);
                        segments.push({ start_ms: start, end_ms: end, text,
                            ...(seg.speaker != null ? { speaker: seg.speaker } : {}) });
                    }
                    segments.sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
                    transcriptDoc = { language: doc?.language ?? null, segments: segments.slice(0, 500) };
                    fetched = true;
                } catch { transcriptUnavailable = true; }
                // Parent ownership is not access to the source recording, and a transcript denial may be the first
                // sign of it. Recheck timeline access after every transcript attempt; a failed fresh read withholds
                // every earlier result, while a successful fresh read only withholds captions on mapping mismatch.
                let confirm;
                try {
                    confirm = await timeline.snapshotReadOnly(objectId, principal);
                } catch (err) {
                    throw snapshotToolError(err);
                }
                const sameMapping = !!confirm
                    && String(confirm.object_id || objectId) === String(snap.object_id || objectId)
                    && JSON.stringify(rangePieces(confirm, fromMs, toMs).map(selectedSpanKey))
                        === JSON.stringify(overlaps.map(selectedSpanKey));
                if (fetched && transcriptDoc && !sameMapping) { transcriptDoc = null; transcriptUnavailable = true; }
            } else transcriptUnavailable = true;
        }
        await assertBroadcastOwner(reads, context, objectId);
        return { object_id: snap.object_id || objectId, revision: snap.revision, snapshot_at: snap.snapshot_at,
            from: iso(fromMs), to: iso(toMs),
            overlaps: overlaps.map((o) => ({ range: o.ref, from_ms: o.from_ms, to_ms: o.to_ms,
                from: iso(o.wall_from), to: iso(o.wall_to) })),
            markers, transcript: transcriptDoc, ...(transcriptUnavailable ? { transcript_unavailable: true } : {}) };
    }
    return { name: 'media.timeline.range', description: 'What happened in one of your broadcasts between two wall-clock times: verified markers and transcript across every overlapping verified range without crossing gaps (at most 24 hours).',
        inputSchema: rangeInputSchema, annotations, run };
}


const MARKER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const markerIdSchema = { type: 'string', pattern: MARKER_ID.source };
const markerSetSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'marker_id', 'at_ms', 'kind'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    marker_id: markerIdSchema,
    at_ms: { type: 'integer', minimum: 0, maximum: MAX_AT_MS },
    kind: { enum: ['highlight', 'chapter', 'restart'] },
} };
const markerRemoveSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'marker_id'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    marker_id: markerIdSchema,
} };

function markerToolError(err) {
    const raw = err?.status;
    const status = raw === 400 ? 400 : raw === 401 ? 401 : raw === 403 || raw === 404 ? 404 : 503;
    const message = status === 400 ? 'Invalid tool arguments'
        : status === 401 ? 'A verified owner token is required'
            : status === 404 ? 'Media object not found' : 'Verified timeline data is unavailable';
    const out = new Error(message);
    out.status = status;
    out.mcpMessage = message;
    return out;
}

function createTimelineMarkerTools({ timeline } = {}) {
    function validArgs(args, keys) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        if (Object.keys(args).some((key) => !keys.includes(key))) throw invalid('Invalid tool arguments');
        if (typeof args.object_id !== 'string' || !OBJECT.test(args.object_id)) throw invalid('Expected a canonical media object ID');
        if (typeof args.marker_id !== 'string' || !MARKER_ID.test(args.marker_id)) throw invalid('marker_id must match [A-Za-z0-9][A-Za-z0-9_-]{0,127}');
    }
    async function runSet(args, context = {}) {
        validArgs(args, ['object_id', 'marker_id', 'at_ms', 'kind']);
        if (!Number.isSafeInteger(args.at_ms) || args.at_ms < 0 || args.at_ms > MAX_AT_MS) throw invalid('at_ms must be a nonnegative safe integer');
        if (!['highlight', 'chapter', 'restart'].includes(args.kind)) throw invalid('kind must be highlight, chapter or restart');
        if (!timeline || typeof timeline.setMarker !== 'function') {
            const err = new Error('Verified timeline data is unavailable'); err.status = 503; err.mcpMessage = err.message; throw err;
        }
        const actor = { type: 'user', subject: context.actor, key: context.actor };
        try {
            return await timeline.setMarker(args.object_id, args.marker_id, { at_ms: args.at_ms, kind: args.kind }, actor);
        } catch (err) { throw markerToolError(err); }
    }
    async function runRemove(args, context = {}) {
        validArgs(args, ['object_id', 'marker_id']);
        if (!timeline || typeof timeline.removeMarker !== 'function') {
            const err = new Error('Verified timeline data is unavailable'); err.status = 503; err.mcpMessage = err.message; throw err;
        }
        const actor = { type: 'user', subject: context.actor, key: context.actor };
        try {
            return await timeline.removeMarker(args.object_id, args.marker_id, actor);
        } catch (err) { throw markerToolError(err); }
    }
    return [
        { name: 'media.timeline.marker.set',
            description: 'Create or replace one of your own timeline markers (highlight, chapter or restart) at an elapsed millisecond of one of your media objects.',
            inputSchema: markerSetSchema,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
            run: runSet },
        { name: 'media.timeline.marker.remove',
            description: 'Remove one of your own timeline markers from one of your media objects.',
            inputSchema: markerRemoveSchema,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
            run: runRemove },
    ];
}

const snapshotInputSchema = { type: 'object', additionalProperties: false, required: ['object_id'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
} };

function createTimelineSnapshotTool({ timeline, reads } = {}) {
    async function requireOwner(context, objectId) {
        if (!reads || typeof reads.get !== 'function') {
            const err = new Error('Verified broadcast data is unavailable');
            err.status = 503;
            err.mcpMessage = 'Verified broadcast data is unavailable';
            throw err;
        }
        try {
            await reads.get(context.actor, objectId);
        } catch (err) {
            const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
            const out = new Error(status === 404 ? 'Media object not found' : 'Verified broadcast data is unavailable');
            out.status = status;
            out.mcpMessage = status === 404 ? 'Media object not found'
                : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
            throw out;
        }
    }

    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        if (Object.keys(args).some((key) => key !== 'object_id')) throw invalid('Invalid tool arguments');
        const objectId = String(args.object_id || '');
        if (!OBJECT.test(objectId)) throw invalid('Expected a canonical media object ID');
        await requireOwner(context, objectId);
        if (!timeline || typeof timeline.snapshotReadOnly !== 'function') {
            const err = new Error('Verified timeline data is unavailable');
            err.status = 503;
            err.mcpMessage = 'Verified timeline data is unavailable';
            throw err;
        }
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        let snap;
        try {
            snap = await timeline.snapshotReadOnly(objectId, principal, { withPreview: true });
        } catch (err) {
            throw snapshotToolError(err);
        }
        await requireOwner(context, objectId);
        return snap;
    }
    return { name: 'media.timeline.snapshot',
        description: 'Read the current verified timeline snapshot (ranges, gaps, markers, live edge and preview links) of one of your broadcasts without writing rows or events.',
        inputSchema: snapshotInputSchema, annotations, run };
}



const FIND_KINDS = ['speech', 'sound', 'markers'];
// Bound the scan and the retained matches so a huge transcript or marker list cannot make find
// unbounded work or memory: scan at most this many entries per signal and keep only the earliest
// `limit` matches (stable by signal), reporting `truncated: true` when either bound dropped data.
const FIND_SCAN_MAX = 2000;
const findInputSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'q'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    q: { type: 'string', minLength: 1, maxLength: 120 },
    kinds: { type: 'array', items: { type: 'string', enum: FIND_KINDS }, maxItems: 3 },
    from_ms: { type: 'integer', minimum: 0, maximum: MAX_DATE_MS },
    to_ms: { type: 'integer', minimum: 0, maximum: MAX_DATE_MS },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
} };

const FIND_TERMS_MAX = 12;
// Every distinct term must match; a query with more than FIND_TERMS_MAX distinct terms is rejected rather than
// silently matching on a prefix of it.
function findTerms(q) {
    return [...new Set(String(q).toLowerCase().split(/\s+/).filter(Boolean))];
}
function findSnippet(text, max = 200) {
    const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

/**
 * media.timeline.find (plan item 126): one owner path that finds a named moment — "when does the robot
 * appear?" — across every text signal the verified reads expose: spoken words (transcript segments),
 * sound labels (transcript events) and marker kinds. Every signal reports its own availability
 * (ok | missing | unavailable | disabled) so a silent signal is named, never read as "no match".
 * Hits are elapsed-timeline instants; the frame tool (`media.frame.at`) is how a caller then looks.
 * Marker kinds carry no prose, so a marker matches when every query term appears in its kind.
 */
function createTimelineFindTool({ timeline, transcript, reads } = {}) {
    async function requireOwner(context, objectId) {
        if (!reads || typeof reads.get !== 'function') {
            const err = new Error('Verified broadcast data is unavailable');
            err.status = 503;
            err.mcpMessage = 'Verified broadcast data is unavailable';
            throw err;
        }
        try {
            await reads.get(context.actor, objectId);
        } catch (err) {
            const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
            const out = new Error(status === 404 ? 'Media object not found' : 'Verified broadcast data is unavailable');
            out.status = status;
            out.mcpMessage = status === 404 ? 'Media object not found'
                : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
            throw out;
        }
    }

    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        const objectId = String(args.object_id || '');
        if (!OBJECT.test(objectId)) throw invalid('Expected a canonical media object ID');
        const q = String(args.q == null ? '' : args.q).trim();
        if (!q || q.length > 120) throw invalid('Expected q of 1..120 characters');
        const terms = findTerms(q);
        if (!terms.length) throw invalid('Expected q of 1..120 characters');
        if (terms.length > FIND_TERMS_MAX) throw invalid(`Expected at most ${FIND_TERMS_MAX} distinct words in q`);
        let kinds = FIND_KINDS;
        if (args.kinds != null) {
            if (!Array.isArray(args.kinds) || !args.kinds.length || args.kinds.some((k) => !FIND_KINDS.includes(k))) {
                throw invalid('Expected kinds to be a subset of speech, sound, markers');
            }
            kinds = [...new Set(args.kinds)];
        }
        const fromMs = args.from_ms == null ? 0 : args.from_ms;
        const toMs = args.to_ms == null ? MAX_DATE_MS : args.to_ms;
        if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs < fromMs) {
            throw invalid('Expected 0 <= from_ms <= to_ms');
        }
        const limit = args.limit == null ? 20 : args.limit;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw invalid('Expected limit between 1 and 50');
        await requireOwner(context, objectId);
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        let snap;
        try {
            if (!timeline || typeof timeline.snapshotReadOnly !== 'function') {
                const err = new Error('Verified broadcast data is unavailable');
                err.status = 503;
                throw err;
            }
            snap = await timeline.snapshotReadOnly(objectId, principal);
        } catch (err) {
            const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
            const out = new Error(status === 404 ? 'Media object not found' : 'Verified broadcast data is unavailable');
            out.status = status;
            out.mcpMessage = status === 404 ? 'Media object not found'
                : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
            throw out;
        }
        const matchesAll = (text) => {
            const h = String(text || '').toLowerCase();
            return terms.every((t) => h.includes(t));
        };
        const compareHits = (a, b) => ((a.start_ms ?? a.at_ms) - (b.start_ms ?? b.at_ms))
            || String(a.signal).localeCompare(String(b.signal));
        const hits = [];
        let matched = 0;
        let scanTruncated = false;
        // Keep only the earliest `limit` hits in a bounded sorted array; memory never exceeds limit.
        const addHit = (hit) => {
            matched++;
            if (hits.length < limit) {
                hits.push(hit);
                hits.sort(compareHits);
            } else if (compareHits(hit, hits[hits.length - 1]) < 0) {
                hits[hits.length - 1] = hit;
                hits.sort(compareHits);
            }
        };
        const boundedList = (value) => {
            const list = Array.isArray(value) ? value : [];
            if (list.length > FIND_SCAN_MAX) {
                scanTruncated = true;
                return list.slice(0, FIND_SCAN_MAX);
            }
            return list;
        };
        const inRange = (at) => at >= fromMs && at < toMs;
        // Transcript hits are held aside until timeline access is confirmed again: a recording part made private
        // during the transcript read must withhold everything read before it (parent ownership is not access to the
        // source recording, and a 404 from the transcript may be the first sign of it).
        const transcriptHits = [];
        let signals;
        let finalSnap = snap;
        if (kinds.includes('speech') || kinds.includes('sound')) {
            if (!transcript || typeof transcript.get !== 'function') {
                signals = { speech: 'disabled', sound: 'disabled' };
            } else {
                try {
                    const doc = await transcript.get(objectId, principal, { authorization: context.authorization || null, viewer: null });
                    if (kinds.includes('speech')) {
                        for (const seg of boundedList(doc?.segments)) {
                            const start = Number(seg?.start_ms), end = Number(seg?.end_ms);
                            if (!Number.isFinite(start) || !Number.isFinite(end) || !inRange(start)) continue;
                            const text = String(seg?.text ?? '');
                            if (matchesAll(text)) transcriptHits.push({ signal: 'speech', start_ms: start, end_ms: end, text: findSnippet(text) });
                        }
                    }
                    if (kinds.includes('sound')) {
                        // The transcript service names its sound labels `sound_events`.
                        for (const ev of boundedList(doc?.sound_events)) {
                            const start = Number(ev?.start_ms), end = Number(ev?.end_ms);
                            if (!Number.isFinite(start) || !Number.isFinite(end) || !inRange(start)) continue;
                            const label = String(ev?.label ?? '');
                            if (matchesAll(label)) transcriptHits.push({ signal: 'sound', start_ms: start, end_ms: end, label: findSnippet(label) });
                        }
                    }
                    signals = { speech: kinds.includes('speech') ? 'ok' : 'disabled', sound: kinds.includes('sound') ? 'ok' : 'disabled' };
                } catch (err) {
                    transcriptHits.length = 0;
                    const state = err && err.status === 404 ? 'missing' : 'unavailable';
                    signals = { speech: kinds.includes('speech') ? state : 'disabled', sound: kinds.includes('sound') ? state : 'disabled' };
                }
                // Recheck timeline access after the transcript attempt; a failed fresh read withholds every result.
                try {
                    finalSnap = await timeline.snapshotReadOnly(objectId, principal);
                } catch (err) {
                    throw snapshotToolError(err);
                }
                if (!finalSnap || String(finalSnap.object_id || objectId) !== String(snap.object_id || objectId)) {
                    throw snapshotToolError({ status: 503 });
                }
            }
        } else {
            signals = { speech: 'disabled', sound: 'disabled' };
        }
        for (const hit of transcriptHits) addHit(hit);
        if (kinds.includes('markers')) {
            for (const raw of boundedList(finalSnap.markers)) {
                const at = Number(raw && raw.at_ms);
                if (!Number.isSafeInteger(at) || !inRange(at)) continue;
                if (matchesAll(raw.kind)) addHit({ signal: 'markers', at_ms: at, kind: String(raw.kind || '') });
            }
        }
        await requireOwner(context, objectId);
        return {
            object_id: snap.object_id || objectId,
            query: q,
            hits,
            truncated: scanTruncated || matched > hits.length,
            // An unrequested signal is named disabled, never ok: markers are only searched when asked for.
            signals: { speech: signals.speech, sound: signals.sound, markers: kinds.includes('markers') ? 'ok' : 'disabled' },
        };
    }
    return { name: 'media.timeline.find',
        description: 'Find a named moment in one of your broadcasts across every text signal at once: spoken words, sound labels and marker kinds. Returns elapsed-timeline instants with the signal each hit came from; use the frame tool to look at one.',
        inputSchema: findInputSchema, annotations, run };
}

module.exports = { createTimelineAtTool, inputSchema, createTimelineRangeTool, rangeInputSchema, createTimelineMarkerTools, markerSetSchema, markerRemoveSchema, createTimelineSnapshotTool, snapshotInputSchema , createTimelineFindTool, findInputSchema };
