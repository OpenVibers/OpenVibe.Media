'use strict';

const express = require('express');
const mcp = require('openvibe-sdk/mcp');
const { http } = require('openvibe-contracts');
const { createReadService, SUBJECT, OBJECT } = require('./read');

const serverInfo = { name: 'OpenVibe.Media broadcasts', version: '1.0.0' };
const listSchema = { type: 'object', additionalProperties: false, properties: {
    limit: { type: 'integer', minimum: 1, maximum: 50 }, before: { type: 'string', pattern: OBJECT.source },
} };
const idSchema = { type: 'object', additionalProperties: false, required: ['object_id'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
} };
const positionSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'at_ms'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    at_ms: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
} };
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const eventsSchema = { type: 'object', additionalProperties: false, required: ['object_id'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
    cursor: { type: 'string', pattern: '^[A-Za-z0-9._~-]{8,512}$' },
} };
const mergeDryRunSchema = { type: 'object', additionalProperties: false, properties: {
    days: { type: 'integer', minimum: 1, maximum: 90 },
    gap_minutes: { type: 'integer', minimum: 1, maximum: 120 },
} };
const baseTools = [
    ['list', 'List your canonical broadcasts, newest object ID first.', listSchema],
    ['get', 'Read one of your canonical broadcast snapshots.', idSchema],
    ['parts', 'Read sealed parts and verified gaps of one of your broadcasts.', idSchema],
    ['health', 'Read interruption count, length and causes for one of your broadcasts.', idSchema],
    ['position', 'Find which sealed part or gap an elapsed moment of one of your broadcasts falls in, and where playback resumes.', positionSchema],
    ['merge_dry_run', 'Preview which of your recent broadcasts would merge inside the continuity gap window, without changing anything.', mergeDryRunSchema],
];
const eventsTool = ['events', 'Read the verified part-boundary and gap event page of one of your broadcasts.', eventsSchema];
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const obj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const enabledBy = (env) => env.MEDIA_TIMELINE_ENABLED === '1' && env.MEDIA_BROADCAST_READ_ENABLED === '1';

function eventQuery(q = {}) {
    const out = {};
    if (Object.prototype.hasOwnProperty.call(q, 'limit')) {
        out.limit = typeof q.limit === 'string' && /^\d{1,3}$/.test(q.limit) ? Number(q.limit) : NaN;
    }
    if (Object.prototype.hasOwnProperty.call(q, 'cursor')) out.cursor = typeof q.cursor === 'string' ? q.cursor : '';
    return out;
}

function mergeQuery(q = {}) {
    const out = {};
    for (const key of ['days', 'gap_minutes']) if (own(q, key)) {
        out[key] = typeof q[key] === 'string' && /^\d{1,3}$/.test(q[key]) ? Number(q[key]) : NaN;
    }
    return out;
}

function createRoutes({ verify, delegatedVerify = null, service, origin, enabled = false, eventSecret = null, now, extraTools = [] } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    const eventsReady = typeof eventSecret === 'string' && Buffer.byteLength(eventSecret) >= 32;
    const reads = service || createReadService({ eventSecret, now });
    const extras = (Array.isArray(extraTools) ? extraTools : []).filter((tool) => tool && obj(tool.inputSchema));
    const extraRuns = new Map(extras.map((tool) => [tool.name, tool.run]));
    const tools = [...baseTools, ...(eventsReady ? [eventsTool] : [])]
        .map(([op, description, inputSchema]) => ({ name: 'media.broadcast.' + op, description, inputSchema, annotations }))
        .concat(extras.map((tool) => ({ name: tool.name, description: tool.description,
            inputSchema: tool.inputSchema, annotations: tool.annotations || annotations })));
    const routes = express.Router();
    root.use(['/v1/broadcasts', '/api/v1/broadcasts'], routes);
    const owner = async (req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        // Streamable HTTP Origin checks are separate from OAuth; reject web
        // pages at another origin even if a token were supplied.
        if (req.get('Origin') && req.get('Origin') !== origin) return res.status(403).end();
        const token = /^Bearer ([^ ,]+)$/i.exec(req.get('Authorization') || '')?.[1];
        const claims = token && await verify(token);
        const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
        const subject = claims?.subject_id || claims?.sub;
        const principal = /^(svc|app|mod|link):/.test(String(claims?.sub || ''))
            || ['service', 'app', 'mod', 'link'].includes(claims?.actor_type);
        if (principal || claims?.typ !== undefined || claims?.purpose !== undefined
            || !audiences.includes('openvibe.media') || typeof subject !== 'string' || !SUBJECT.test(subject)) {
            res.set('WWW-Authenticate', 'Bearer');
            return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified owner token is required' });
        }
        req.broadcastOwner = subject;
        return next();
    };
    const mcpOwner = async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const token = /^Bearer ([^ ,]+)$/i.exec(req.get('Authorization') || '')?.[1];
        if (!token) {
            res.set('WWW-Authenticate', 'Bearer');
            http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified owner token is required' });
            return null;
        }
        let claims = await verify(token);
        let delegated = false;
        if (!claims && typeof delegatedVerify === 'function') {
            claims = await delegatedVerify(token);
            delegated = Boolean(claims && claims.typ === 'delegated');
        }
        req.mcpDelegated = false;
        req.mcpScope = null;
        const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
        const subject = claims?.subject_id || claims?.sub;
        if (delegated) {
            const acts = claims && claims.act && typeof claims.act.sub === 'string' && claims.act.sub.length > 0;
            const scopeOk = claims && (claims.scope === 'read' || claims.scope === 'write');
            if (!audiences.includes('openvibe.media') || !subject || typeof subject !== 'string' || !SUBJECT.test(subject) || !acts || !scopeOk
                || !Array.isArray(claims.svc) || !claims.svc.includes('media')) {
                res.set('WWW-Authenticate', 'Bearer');
                http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified owner token is required' });
                return null;
            }
            req.mcpDelegated = true;
            req.mcpScope = claims.scope;
            return subject;
        }
        const principal = /^(svc|app|mod|link):/.test(String(claims?.sub || ''))
            || ['service', 'app', 'mod', 'link'].includes(claims?.actor_type);
        if (principal || claims?.typ !== undefined || claims?.purpose !== undefined
            || !audiences.includes('openvibe.media') || typeof subject !== 'string' || !SUBJECT.test(subject)) {
            res.set('WWW-Authenticate', 'Bearer');
            http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified owner token is required' });
            return null;
        }
        return subject;
    };
    const operation = (fn, badDetail = 'Invalid page') => async (req, res) => {
        try {
            res.json(await fn(req, req.broadcastOwner));
        } catch (err) {
            if (err?.status === 404) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Broadcast not found' });
            if (err?.status === 400) return http.sendProblem(res, 400, 'invalid.request', {
                detail: err.message === 'Invalid position' ? 'Invalid position' : badDetail });
            return http.sendProblem(res, 503, 'broadcast.unavailable', { detail: 'Verified broadcast data is unavailable' });
        }
    };
    routes.get('/', owner, operation((req, actor) => reads.list(actor, {
        limit: req.query.limit === undefined ? undefined : (
            typeof req.query.limit === 'string' && /^\d{1,2}$/.test(req.query.limit) ? Number(req.query.limit) : NaN),
        before: req.query.before,
    })));
    routes.get('/merge-dry-run', owner, operation((req, actor) => reads.mergeDryRun(actor, mergeQuery(req.query)), 'Invalid merge dry-run query'));
    routes.get('/:objectId', owner, operation((req, actor) => reads.get(actor, req.params.objectId)));
    routes.get('/:objectId/parts', owner, operation((req, actor) => reads.parts(actor, req.params.objectId)));
    routes.get('/:objectId/health', owner, operation((req, actor) => reads.health(actor, req.params.objectId)));
    routes.get('/:objectId/position', owner, operation((req, actor) => reads.position(actor, req.params.objectId,
        typeof req.query.at_ms === 'string' && /^\d{1,15}$/.test(req.query.at_ms) ? Number(req.query.at_ms) : NaN)));
    routes.get('/:objectId/events', owner, operation((req, actor) => reads.events(actor, req.params.objectId, eventQuery(req.query))));
    // The timeline event twin from the same contract (docs/broadcast-owner-reads.md): a timeline object that is a
    // broadcast answers the same verified events, with the same owner token and cursor. The timeline router has no
    // /events leaf, so these fall through to this read service.
    root.get(['/v1/timelines/:objectId/events', '/api/v1/timelines/:objectId/events'], owner, operation((req, actor) => reads.events(actor, req.params.objectId, eventQuery(req.query))));

    root.get('/mcp/broadcasts', (_req, res) => res.set({ Allow: 'POST', 'Cache-Control': 'private, no-store' }).status(405).end());
    root.post('/mcp/broadcasts', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        if (req.get('Origin') && req.get('Origin') !== origin) return res.status(403).end();
        const { id = null, jsonrpc, method, params = {} } = req.body || {};
        const validId = id === null || typeof id === 'string' || Number.isSafeInteger(id);
        const send = (result) => res.json({ jsonrpc: '2.0', id, result });
        const error = (status, code, message) => res.status(status).json({
            jsonrpc: '2.0', id: validId ? id : null, error: { code, message },
        });
        if (jsonrpc !== '2.0' || typeof method !== 'string' || !validId || !obj(params)) {
            return error(400, -32600, 'Invalid Request');
        }
        const modern = Boolean(req.get('MCP-Protocol-Version') && mcp.requestVersion(params));
        if (modern || mcp.requestVersion(params) || req.get('Mcp-Method')) {
            const mismatch = mcp.checkRequest({ header: (key) => req.get(key), method, params });
            if (mismatch) return error(mismatch.status, mismatch.error.code, 'Invalid MCP protocol headers');
        }
        if (!own(req.body, 'id')) {
            if (method === 'notifications/initialized' || method === 'notifications/cancelled') return res.status(202).end();
            return error(400, -32600, 'Request ID required');
        }
        if (method === 'server/discover' && modern) return send({
            ...mcp.discoverResult({ serverInfo, capabilities: { tools: {} }, ttlMs: 0 }), cacheScope: 'private',
        });
        if (method === 'initialize' && !modern) return send({
            protocolVersion: mcp.legacyVersion(params.protocolVersion), capabilities: { tools: {} }, serverInfo,
        });
        const wrap = (value) => modern ? mcp.complete(value) : value;
        if (method === 'ping') return send(wrap({}));
        if (method === 'tools/list') {
            if (params.cursor !== undefined) return error(400, -32602, 'Invalid cursor');
            return send(modern ? mcp.listResult('tools', tools, { ttlMs: 0 }) : { tools });
        }
        if (method !== 'tools/call') return error(404, -32601, 'Method not found');
        const actor = await mcpOwner(req, res);
        if (!actor) return;
        const name = params.name;
        const selected = tools.find((tool) => tool.name === name);
        if (!selected) return error(400, -32602, 'Unknown tool');
        if (req.mcpDelegated && selected.annotations && selected.annotations.readOnlyHint === false && req.mcpScope !== 'write') {
            return error(403, -32003, 'This tool requires a write-scoped delegated token');
        }
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!obj(args) || Object.keys(args).some((k) => !own(selected.inputSchema.properties, k))
            || (Array.isArray(selected.inputSchema.required) && selected.inputSchema.required.some((k) => !own(args, k)))) {
            return error(400, -32602, 'Invalid tool arguments');
        }
        try {
            const query = {};
            if (args.limit !== undefined) query.limit = args.limit;
            if (args.cursor !== undefined) query.cursor = args.cursor;
            const extra = extraRuns.get(name);
            const result = extra ? await extra(args, { actor, authorization: req.get('Authorization') || null,
                delegated: req.mcpDelegated, scope: req.mcpScope, req })
                : name === 'media.broadcast.list' ? await reads.list(actor, args)
                    : name === 'media.broadcast.get' ? await reads.get(actor, args.object_id)
                        : name === 'media.broadcast.events' ? await reads.events(actor, args.object_id, query)
                            : name === 'media.broadcast.health' ? await reads.health(actor, args.object_id)
                                : name === 'media.broadcast.position' ? await reads.position(actor, args.object_id, args.at_ms)
                                    : name === 'media.broadcast.merge_dry_run' ? await reads.mergeDryRun(actor, args)
                                        : await reads.parts(actor, args.object_id);
            const cleanup = result && typeof result.release === 'function' ? result.release.bind(result) : null;
            let cleaned = false;
            const finish = () => { if (cleaned) return; cleaned = true; try { cleanup(); } catch { /* best effort */ } };
            if (cleanup) {
                const socketGone = res.socket && res.socket.destroyed === true;
                if (res.writableEnded || res.writableFinished || res.destroyed || res.closed === true || socketGone || req.aborted === true) finish();
                else {
                    res.once('finish', finish); res.once('close', finish); res.once('error', finish); req.once('aborted', finish);
                }
            }
            try {
                return send(wrap({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }));
            } catch (err) { finish(); throw err; }
        } catch (err) {
            const message = err?.mcpMessage || (err?.status === 404 ? 'Broadcast not found'
                : err?.status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable');
            return send(wrap({ isError: true, content: [{ type: 'text', text: message }] }));
        }
    });
    return root;
}

module.exports = { createRoutes, enabledBy };
