'use strict';

const crypto = require('node:crypto');
const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const KEY = /^[!-~]{8,200}$/;
const MAX_MS = 9007199254740991;
const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const inputSchema = { type: 'object', additionalProperties: false, required: ['object_id'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    from_ms: { type: 'integer', minimum: 0, maximum: MAX_MS },
    to_ms: { type: 'integer', minimum: 0, maximum: MAX_MS },
    from: { type: 'string', format: 'date-time', pattern: UTC.source },
    to: { type: 'string', format: 'date-time', pattern: UTC.source },
    idempotency_key: { type: 'string', pattern: KEY.source },
} };

function invalid(message = 'Invalid tool arguments') {
    const err = new Error(message);
    err.status = 400;
    err.mcpMessage = 'Invalid tool arguments';
    return err;
}

function parseUtc(text) {
    if (typeof text !== 'string' || !UTC.test(text)) return null;
    const ms = Date.parse(text);
    const [seconds, fraction = ''] = text.slice(0, -1).split('.');
    if (!Number.isSafeInteger(ms) || new Date(ms).toISOString() !== seconds + '.' + fraction.padEnd(3, '0') + 'Z') return null;
    return ms;
}

function ownerCheck(reads) {
    return async function requireOwner(context, objectId) {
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
            const out = new Error(status === 404 ? 'Broadcast not found' : 'Verified broadcast data is unavailable');
            out.status = status;
            out.mcpMessage = status === 404 ? 'Broadcast not found'
                : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable';
            throw out;
        }
    };
}

function createTimelineClipTool({ reads, clip, publishReady = true } = {}) {
    const requireOwner = ownerCheck(reads);

    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid();
        if (Object.keys(args).some((key) => !Object.prototype.hasOwnProperty.call(inputSchema.properties, key))) throw invalid();
        const objectId = String(args.object_id || '');
        if (!OBJECT.test(objectId)) throw invalid();
        const hasElapsed = args.from_ms !== undefined || args.to_ms !== undefined;
        const hasUtc = args.from !== undefined || args.to !== undefined;
        if (hasElapsed === hasUtc) throw invalid();
        let body;
        if (hasElapsed) {
            if (!Number.isSafeInteger(args.from_ms) || !Number.isSafeInteger(args.to_ms)
                || args.from_ms < 0 || args.to_ms > MAX_MS || args.from_ms >= args.to_ms) throw invalid();
            body = { object_id: objectId, from_ms: args.from_ms, to_ms: args.to_ms };
        } else {
            const fromMs = parseUtc(args.from), toMs = parseUtc(args.to);
            if (fromMs == null || toMs == null || fromMs >= toMs) throw invalid();
            body = { object_id: objectId, from: args.from, to: args.to };
        }
        if (publishReady === false) {
            const err = new Error('Timeline clip is unavailable');
            err.status = 503;
            err.mcpMessage = 'Timeline clip is unavailable';
            throw err;
        }
        let key;
        if (args.idempotency_key !== undefined) {
            if (typeof args.idempotency_key !== 'string' || !KEY.test(args.idempotency_key)) throw invalid();
            key = args.idempotency_key;
        } else {
            const digest = crypto.createHash('sha256').update(JSON.stringify([
                'mcp-clip', context.actor, objectId, hasElapsed ? 'elapsed' : 'utc',
                hasElapsed ? args.from_ms : args.from, hasElapsed ? args.to_ms : args.to,
            ])).digest('hex');
            key = 'mcp-clip-' + digest.slice(0, 48);
        }
        await requireOwner(context, objectId);
        if (!clip || typeof clip.create !== 'function') {
            const err = new Error('Timeline clip is unavailable');
            err.status = 503;
            err.mcpMessage = 'Timeline clip is unavailable';
            throw err;
        }
        const principal = { type: 'user', authority: 'user', requiresBroadcast: true, subject: context.actor, key: context.actor, staff: false };
        let accepted;
        try {
            accepted = await clip.create({ body, key, principal });
        } catch (err) {
            const status = err?.status;
            const message = status === 400 ? 'Invalid tool arguments'
                : status === 401 ? 'A verified owner token is required'
                    : status === 404 || status === 403 ? 'Broadcast not found'
                        : status === 409 ? 'Idempotency key conflicts with a different clip window'
                            : status === 422 ? 'The requested clip window is not available'
                                : status === 429 ? 'Too many clip jobs are pending'
                                    : 'Timeline clip is unavailable';
            const out = new Error(message);
            out.status = status || 503;
            out.mcpMessage = message;
            throw out;
        }
        await requireOwner(context, objectId);
        return accepted;
    }

    return { name: 'media.timeline.clip',
        description: 'Request a clip of one of your broadcasts in one verified elapsed or UTC wall-clock window.',
        inputSchema, annotations, run };
}

const statusInputSchema = { type: 'object', additionalProperties: false, required: ['clip_object_id'], properties: {
    clip_object_id: { type: 'string', pattern: OBJECT.source },
} };
const statusAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function createTimelineClipStatusTool({ reads, clip } = {}) {
    const requireOwner = ownerCheck(reads);
    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid();
        if (Object.keys(args).some((key) => key !== 'clip_object_id')) throw invalid();
        if (typeof args.clip_object_id !== 'string' || !OBJECT.test(args.clip_object_id)) throw invalid();
        const clipObjectId = args.clip_object_id;
        if (!clip || typeof clip.read !== 'function') {
            const err = new Error('Timeline clip is unavailable');
            err.status = 503;
            err.mcpMessage = 'Timeline clip is unavailable';
            throw err;
        }
        const principal = { type: 'user', authority: 'user', requiresBroadcast: true,
            subject: context.actor, key: context.actor, staff: false };
        try {
            const receipt = await clip.read({ clipObjectId, principal });
            // A revoked or transferred broadcast can still have a stored receipt: recheck current owner access
            // before returning it (same current-authority check as the clip request tool).
            await requireOwner(context, receipt.object_id);
            return receipt;
        } catch (err) {
            const status = err?.status;
            const message = status === 400 ? 'Invalid tool arguments'
                : status === 401 ? 'A verified owner token is required'
                    : status === 404 || status === 403 ? 'Clip not found'
                        : 'Timeline clip is unavailable';
            const out = new Error(message);
            out.status = status || 503;
            out.mcpMessage = message;
            throw out;
        }
    }
    return { name: 'media.timeline.clip.status',
        description: 'Read the publication status and verified bounds of one of your timeline clips.',
        inputSchema: statusInputSchema, annotations: statusAnnotations, run };
}

module.exports = { createTimelineClipTool, inputSchema, createTimelineClipStatusTool, statusInputSchema };
