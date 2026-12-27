'use strict';

const { normalizeFormat, frameShape } = require('../frames/service');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_SAFE = 9007199254740991;
const MAX_STRIP_MS = 4 * 60 * 60 * 1000;
const MAX_SEARCH_MS = 24 * 60 * 60 * 1000;
const SEARCH_CURSOR = /^[A-Za-z0-9._~-]{8,512}$/;
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function invalid(message) {
    const err = new Error(message);
    err.status = 400;
    err.mcpMessage = 'Invalid tool arguments';
    return err;
}

// A pending answer (the frame service's 202 frames.pending: the rebuild goes on and a retry joins it) is not failed
// work; the caller is told to come back instead of being told the frame data is unavailable.
const PENDING_MESSAGE = 'The frame is still being built; try again shortly';
function isPending(err) {
    return Boolean(err) && !err.mcpMessage && (err.status === 202 || err.code === 'frames.pending');
}

function frameError(err) {
    if (isPending(err)) {
        const out = new Error(PENDING_MESSAGE);
        out.status = 503;
        out.mcpMessage = PENDING_MESSAGE;
        return out;
    }
    const raw = err && Number.isInteger(err.status) ? err.status : 503;
    const status = raw === 400 ? 400 : raw === 410 ? 410 : raw === 429 ? 429 : raw === 401 ? 401
        : raw === 403 || raw === 404 ? 404 : 503;
    const detail = err && typeof err.message === 'string' ? err.message : '';
    const message = status === 400 ? (/cursor is stale/i.test(detail) ? detail : 'Invalid tool arguments')
        : status === 401 ? 'A verified owner token is required'
        : status === 404 ? 'Frame not available'
        : status === 410 ? 'The source video is gone'
        : status === 429 ? 'Frame rebuild queue is busy; try again shortly'
        : (/too many markers|narrow from_ms/i.test(detail) ? detail : 'Frame data is unavailable');
    const out = new Error(message);
    out.status = status;
    out.mcpMessage = message;
    return out;
}

function activeError() {
    const out = new Error('Active recordings have no on-demand frames yet');
    out.status = 503;
    out.mcpMessage = 'Active recordings have no on-demand frames yet';
    return out;
}

function notFoundError() {
    const out = new Error('Broadcast not found'); out.status = 404; out.mcpMessage = out.message; return out;
}

// A frame tool caller must own the Media object. Ended broadcasts use the verified read service (including its
// revocation checks); a completed upload, VOD or clip that is not a broadcast falls back to the canonical object
// owner, never opening another person's media just because it has no media_broadcasts row.
async function requireObjectOwner(reads, objects, context, objectId) {
    if (!reads || typeof reads.get !== 'function') {
        const out = new Error('Verified broadcast data is unavailable'); out.status = 503; out.mcpMessage = out.message; throw out;
    }
    try {
        const snapshot = await reads.get(context.actor, objectId);
        if (!snapshot || !snapshot.lifecycle || snapshot.lifecycle.state !== 'ended') {
            const out = new Error('Broadcast has not ended yet'); out.status = 503; out.mcpMessage = out.message; throw out;
        }
        return snapshot;
    } catch (err) {
        if (err && err.status === 503) throw err;
        if (err && err.status === 400) {
            const out = new Error('Invalid tool arguments'); out.status = 400; out.mcpMessage = out.message; throw out;
        }
        if (!err || err.status !== 404) {
            const out = new Error('Verified broadcast data is unavailable'); out.status = 503; out.mcpMessage = out.message; throw out;
        }
    }
    // A 404 from the broadcast read can mean revoked or not owned, not merely absent. Only fall back to the canonical
    // object owner when the read service confirms this object has no media_broadcasts row at all; otherwise fail
    // closed, including on an unavailable confirmation or a database lookup failure.
    if (typeof reads.isBroadcast !== 'function') throw notFoundError();
    let broadcast;
    try { broadcast = await reads.isBroadcast(objectId); }
    catch {
        const out = new Error('Verified broadcast data is unavailable'); out.status = 503; out.mcpMessage = out.message; throw out;
    }
    if (broadcast) throw notFoundError();
    if (!objects || typeof objects.getObject !== 'function') throw notFoundError();
    let obj;
    try { obj = await objects.getObject(objectId); } catch { throw notFoundError(); }
    if (!obj || obj.owner_subject !== context.actor || obj.lifecycle_status !== 'ready'
        || ['pending', 'hidden', 'quarantined', 'rejected'].includes(obj.review_status)
        || ['minor_sexual', 'sex_acts'].includes(obj.review_category)) throw notFoundError();
    return { object_id: obj.id, lifecycle: { state: 'ready' } };
}

function objectIdOf(args) {
    if (typeof args.object_id !== 'string' || !OBJECT.test(args.object_id)) throw invalid('Expected a canonical media object ID');
    return args.object_id;
}

function formatOf(args) {
    if (args.format === undefined) return 'webp';
    if (typeof args.format !== 'string') throw invalid('format must be webp, jpeg or avif');
    let normalized;
    try { normalized = normalizeFormat(args.format); } catch { normalized = null; }
    if (!normalized) throw invalid('format must be webp, jpeg or avif');
    return normalized;
}

const fraction = { type: 'number', minimum: 0, maximum: 1 };
const cropSchema = {
    type: 'object', additionalProperties: false, required: ['x', 'y', 'w', 'h'],
    description: 'A part of the picture as fractions from 0 to 1 (at most 4 decimals): left, top, width, height.',
    properties: { x: fraction, y: fraction, w: fraction, h: fraction },
};

const atSchema = {
    type: 'object', additionalProperties: false, required: ['object_id', 'at_ms'],
    properties: {
        object_id: { type: 'string', pattern: OBJECT.source },
        at_ms: { type: 'integer', minimum: 0, maximum: MAX_SAFE },
        format: { type: 'string', pattern: '^(webp|jpe?g|avif)$' },
        crop: cropSchema,
        width: { type: 'integer', minimum: 160, maximum: 640 },
    },
};

const batchSchema = {
    type: 'object', additionalProperties: false, required: ['object_id', 'times_ms'],
    properties: {
        object_id: { type: 'string', pattern: OBJECT.source },
        times_ms: { type: 'array', minItems: 1, maxItems: 60, items: { type: 'integer', minimum: 0, maximum: MAX_SAFE } },
        format: { type: 'string', pattern: '^(webp|jpe?g|avif)$' },
        crop: cropSchema,
        width: { type: 'integer', minimum: 160, maximum: 1920 },
    },
};

function shapeOf(args, maxWidth) {
    if (args.width !== undefined && (!Number.isInteger(args.width) || args.width > maxWidth)) throw invalid(`width must be an integer from 160 to ${maxWidth}`);
    try { frameShape({ crop: args.crop, width: args.width }); } catch { throw invalid('crop or width is invalid'); }
    const shape = {};
    if (args.crop !== undefined) shape.crop = args.crop;
    if (args.width !== undefined) shape.width = args.width;
    return shape;
}

const stripSchema = {
    type: 'object', additionalProperties: false, required: ['object_id', 'from_ms', 'to_ms'],
    properties: {
        object_id: { type: 'string', pattern: OBJECT.source },
        from_ms: { type: 'integer', minimum: 0, maximum: MAX_SAFE },
        to_ms: { type: 'integer', minimum: 0, maximum: MAX_SAFE },
        limit: { type: 'integer', minimum: 1, maximum: 60 },
    },
};

const searchSchema = {
    type: 'object', additionalProperties: false, required: ['object_id', 'from_ms', 'to_ms', 'query'],
    properties: {
        object_id: { type: 'string', pattern: OBJECT.source },
        from_ms: { type: 'integer', minimum: 0, maximum: MAX_SAFE },
        to_ms: { type: 'integer', minimum: 0, maximum: MAX_SAFE },
        query: { type: 'string', minLength: 1, maxLength: 400 },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
        cursor: { type: 'string', pattern: SEARCH_CURSOR.source },
    },
};

function createFrameTools({ frames, reads, objects } = {}) {
    async function runAt(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        const objectId = objectIdOf(args);
        if (!Number.isSafeInteger(args.at_ms) || args.at_ms < 0) throw invalid('at_ms must be a nonnegative safe integer');
        const format = formatOf(args);
        const shape = shapeOf(args, 640);
        if (!frames || typeof frames.frameAt !== 'function') {
            const err = new Error('Frame data is unavailable'); err.status = 503; err.mcpMessage = err.message; throw err;
        }
        await requireObjectOwner(reads, objects, context, objectId);
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        let out;
        try {
            out = await frames.frameAt(objectId, args.at_ms, principal, { format, ...shape });
            if (out && out.active) throw activeError();
            await requireObjectOwner(reads, objects, context, objectId);
        } catch (err) {
            if (err && err.status && err.mcpMessage) throw err;
            // Access may have been withdrawn while the build ran: check ownership again before saying it is pending.
            if (isPending(err)) await requireObjectOwner(reads, objects, context, objectId);
            throw frameError(err);
        }
        return out;
    }

    async function runStrip(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        const objectId = objectIdOf(args);
        if (!Number.isSafeInteger(args.from_ms) || !Number.isSafeInteger(args.to_ms) || args.from_ms < 0 || args.to_ms < 0) {
            throw invalid('from_ms and to_ms must be nonnegative safe integers');
        }
        if (args.to_ms <= args.from_ms) throw invalid('to_ms must be after from_ms');
        if (args.to_ms - args.from_ms > MAX_STRIP_MS) throw invalid('strip window must be at most four hours');
        const limit = args.limit === undefined ? 30 : args.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > 60) throw invalid('limit must be an integer from 1 to 60');
        if (!frames || typeof frames.frameStrip !== 'function') {
            const err = new Error('Frame data is unavailable'); err.status = 503; err.mcpMessage = err.message; throw err;
        }
        await requireObjectOwner(reads, objects, context, objectId);
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        let out;
        try {
            out = await frames.frameStrip(objectId, args.from_ms, args.to_ms, principal, { limit });
            if (out && out.active) throw activeError();
            await requireObjectOwner(reads, objects, context, objectId);
        } catch (err) {
            if (out && typeof out.release === 'function') { try { out.release(); } catch { /* best effort */ } }
            if (err && err.status && err.mcpMessage) throw err;
            // Access may have been withdrawn while the build ran: check ownership again before saying it is pending.
            if (isPending(err)) await requireObjectOwner(reads, objects, context, objectId);
            throw frameError(err);
        }
        return out;
    }

    async function runSearch(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        const objectId = objectIdOf(args);
        if (!Number.isSafeInteger(args.from_ms) || !Number.isSafeInteger(args.to_ms) || args.from_ms < 0 || args.to_ms < 0) {
            throw invalid('from_ms and to_ms must be nonnegative safe integers');
        }
        if (args.to_ms <= args.from_ms) throw invalid('to_ms must be after from_ms');
        if (args.to_ms - args.from_ms > MAX_SEARCH_MS) throw invalid('search window must be at most 24 hours');
        if (typeof args.query !== 'string') throw invalid('query must be a string of 1 to 400 characters');
        const queryLength = Array.from(args.query).length;
        if (queryLength < 1 || queryLength > 400) throw invalid('query must be a string of 1 to 400 characters');
        const limit = args.limit === undefined ? 10 : args.limit;
        if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw invalid('limit must be an integer from 1 to 30');
        if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !SEARCH_CURSOR.test(args.cursor))) {
            throw invalid('cursor must be an opaque search cursor from a previous page');
        }
        if (!frames || typeof frames.frameSearch !== 'function') {
            const err = new Error('Frame data is unavailable'); err.status = 503; err.mcpMessage = err.message; throw err;
        }
        await requireObjectOwner(reads, objects, context, objectId);
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        const request = { from_ms: args.from_ms, to_ms: args.to_ms, query: args.query, limit };
        if (args.cursor !== undefined) request.cursor = args.cursor;
        let out;
        try {
            out = await frames.frameSearch(objectId, request, principal);
            if (out && out.active) throw activeError();
            await requireObjectOwner(reads, objects, context, objectId);
        } catch (err) {
            if (out && typeof out.release === 'function') { try { out.release(); } catch { /* best effort */ } }
            if (err && err.status && err.mcpMessage) throw err;
            // Access may have been withdrawn while the build ran: check ownership again before saying it is pending.
            if (isPending(err)) await requireObjectOwner(reads, objects, context, objectId);
            throw frameError(err);
        }
        return out;
    }

    async function runBatch(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        const objectId = objectIdOf(args);
        if (!Array.isArray(args.times_ms) || args.times_ms.length < 1 || args.times_ms.length > 60
            || !args.times_ms.every((t) => Number.isSafeInteger(t) && t >= 0)) throw invalid('times_ms must be 1 to 60 nonnegative safe integers');
        const format = formatOf(args);
        const shape = shapeOf(args, 1920);
        if (!frames || typeof frames.frameBatch !== 'function') {
            const err = new Error('Frame data is unavailable'); err.status = 503; err.mcpMessage = err.message; throw err;
        }
        await requireObjectOwner(reads, objects, context, objectId);
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        const request = { times_ms: args.times_ms, format, ...shape };
        let out;
        try {
            out = await frames.frameBatch(objectId, request, principal);
            if (out && out.active) throw activeError();
            await requireObjectOwner(reads, objects, context, objectId);
        } catch (err) {
            if (out && typeof out.release === 'function') { try { out.release(); } catch { /* best effort */ } }
            if (err && err.status && err.mcpMessage) throw err;
            throw frameError(err);
        }
        return out;
    }

    return [
        { name: 'media.frame.at',
            description: 'Rebuild the frame on screen in one of your completed broadcasts at one elapsed millisecond, optionally cropped and at most 640 px, with current access and source-generation checks.',
            inputSchema: atSchema, annotations, run: runAt },
        { name: 'media.frame.strip',
            description: 'Return a deterministic thinned strip of rebuilt frames for one elapsed window (at most four hours, 1–60 frames) of one of your completed broadcasts.',
            inputSchema: stripSchema, annotations, run: runStrip },
        { name: 'media.frame.search',
            description: 'Search the retained timeline-marker evidence of one of your completed broadcasts in an elapsed window and return rebuilt frames at matching markers, paged with a cursor.',
            inputSchema: searchSchema, annotations, run: runSearch },
        { name: 'media.frame.batch',
            description: 'Rebuild up to 60 frames at chosen elapsed milliseconds of one of your completed broadcasts, with one optional crop and width (up to 1920 px, never upscaled).',
            inputSchema: batchSchema, annotations, run: runBatch },
    ];
}

module.exports = { createFrameTools, atSchema, stripSchema, searchSchema, batchSchema };
