'use strict';

/*
 * POST /v1/frames/:objectId/search (contracts media.frames-search-request@1 / result@1).
 *
 * The local D6 CLIP index is not mounted by default: without a configured provider this answers
 * coverage "none" and no matches, which is not proof that no frame matches. A future provider can
 * supply model, revision, coverage, matches and cursor; its answer is validated and fails closed.
 */
const { validate } = require('openvibe-contracts');
const { frameError, LEAF } = require('./service');

const MAX_WINDOW_MS = 24 * 3600 * 1000;
const MAX_MS = 9007199254740991;
const CURSOR = /^[A-Za-z0-9._~-]{8,512}$/;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const FRAME_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const COVERAGE = new Set(['complete', 'partial', 'none']);
const MIME = new Set(['image/webp', 'image/avif', 'image/jpeg']);
const REASONS = new Set(['base', 'scene', 'chat_activity', 'audio_activity', 'viewer_activity', 'static', 'marker', 'clip', 'thumbnail', 'retention', 'rebuilt']);
const SOURCES = new Set(['sampled', 'vod_rebuilt']);
const FIELDS = new Set(['from_ms', 'to_ms', 'query', 'limit', 'cursor']);
const EXT_MIME = { webp: 'image/webp', jpg: 'image/jpeg', avif: 'image/avif' };
const IDENTITY = ['id', 'app_id', 'kind', 'namespace', 'owner_user_id', 'owner_subject', 'visibility', 'lifecycle_status', 'review_status', 'review_category', 'content_hash', 'updated_at', 'generation'];

function record(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function bad(detail) {
    return frameError(400, 'frames.invalid_request', detail);
}

function unavailable(detail) {
    return frameError(503, 'frames.unavailable', detail);
}

function parseRequest(body) {
    if (!record(body)) throw bad('body must be a JSON object');
    for (const key of Object.keys(body)) if (!FIELDS.has(key)) throw bad(`unexpected field "${key}"`);
    const from = body.from_ms;
    const to = body.to_ms;
    if (!Number.isSafeInteger(from) || from < 0 || from > MAX_MS || !Number.isSafeInteger(to) || to < 0 || to > MAX_MS) {
        throw bad('from_ms and to_ms must be nonnegative safe integers');
    }
    if (to <= from) throw bad('to_ms must be greater than from_ms');
    if (to - from > MAX_WINDOW_MS) throw bad('search window must be at most 24 hours');
    const query = body.query;
    if (typeof query !== 'string' || query.length < 1 || query.length > 400 || !query.trim()) {
        throw bad('query must contain 1 to 400 characters');
    }
    let limit = 10;
    if (body.limit !== undefined) {
        if (!Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > 30) throw bad('limit must be an integer from 1 to 30');
        limit = body.limit;
    }
    let cursor = null;
    if (body.cursor !== undefined) {
        if (typeof body.cursor !== 'string' || !CURSOR.test(body.cursor)) throw bad('cursor must be 8 to 512 URL-safe characters');
        cursor = body.cursor;
    }
    return { from_ms: from, to_ms: to, query, limit, cursor };
}

function leafOf(frame, objectId) {
    if (!record(frame) || typeof frame.url !== 'string') return null;
    const prefix = `/v1/frames/${objectId}/assets/`;
    if (!frame.url.startsWith(prefix)) return null;
    const leaf = frame.url.slice(prefix.length);
    return LEAF.test(leaf) ? leaf : null;
}

function validFrame(frame, objectId, request) {
    if (!record(frame)) return null;
    if (typeof frame.id !== 'string' || !FRAME_ID.test(frame.id)) return null;
    if (!Number.isSafeInteger(frame.at_ms) || frame.at_ms < 0 || frame.at_ms > MAX_MS) return null;
    if (request && (frame.at_ms < request.from_ms || frame.at_ms >= request.to_ms)) return null;
    if (!Number.isSafeInteger(frame.width) || frame.width < 1 || frame.width > 640) return null;
    if (!Number.isSafeInteger(frame.height) || frame.height < 1 || frame.height > 640) return null;
    if (!MIME.has(frame.mime)) return null;
    const leaf = leafOf(frame, objectId);
    if (!leaf) return null;
    const ext = leaf.slice(leaf.lastIndexOf('.') + 1);
    if (EXT_MIME[ext] !== frame.mime) return null;
    if (frame.id !== leaf.slice(0, -(ext.length + 1))) return null;
    if (frame.score !== null && !(typeof frame.score === 'number' && Number.isFinite(frame.score) && frame.score >= 0 && frame.score <= 1)) return null;
    if (!Array.isArray(frame.reasons) || frame.reasons.length < 1 || frame.reasons.length > 11) return null;
    if (!frame.reasons.every((r) => REASONS.has(r)) || new Set(frame.reasons).size !== frame.reasons.length) return null;
    if (!SOURCES.has(frame.source)) return null;
    return leaf;
}

function identityOf(obj) {
    const out = {};
    for (const key of IDENTITY) out[key] = obj && obj[key] !== undefined ? obj[key] : null;
    return JSON.stringify(out);
}

function validateResult(result) {
    let verdict;
    try { verdict = validate('media.frames-search-result@1', result); }
    catch { throw unavailable('The frame search response is invalid'); }
    if (!verdict || !verdict.valid) throw unavailable('The frame search response is invalid');
    return result;
}

function frameResult(objectId, request, model, revision, coverage, matches, cursor) {
    return validateResult({ object_id: objectId, from_ms: request.from_ms, to_ms: request.to_ms,
        index_model: model, index_revision: revision, coverage, matches, next_cursor: cursor });
}

function indexedAnswer(answer, objectId, provider, request) {
    if (!record(answer)) throw unavailable('The vision index returned no answer');
    if (answer.object_id !== undefined && answer.object_id !== objectId) throw unavailable('The vision index answered another object');
    if (answer.from_ms !== undefined && answer.from_ms !== request.from_ms) throw unavailable('The vision index answered another window');
    if (answer.to_ms !== undefined && answer.to_ms !== request.to_ms) throw unavailable('The vision index answered another window');
    const indexModel = provider.model || answer.index_model;
    const indexRevision = provider.revision || answer.index_revision;
    if (typeof indexModel !== 'string' || !indexModel.length || indexModel.length > 128) throw unavailable('The vision index did not name its model');
    if (typeof indexRevision !== 'string' || !REVISION.test(indexRevision)) throw unavailable('The vision index did not name its revision');
    if (!COVERAGE.has(answer.coverage)) throw unavailable('The vision index returned invalid coverage');
    if (!Array.isArray(answer.matches) || answer.matches.length > 30) throw unavailable('The vision index returned invalid matches');
    if (answer.matches.length > request.limit) throw unavailable('The vision index returned more matches than requested');
    const matches = answer.matches.map((match) => {
        if (!record(match) || Object.keys(match).some((k) => k !== 'frame' && k !== 'similarity')) throw unavailable('The vision index returned an invalid match');
        const leaf = validFrame(match.frame, objectId, request);
        if (!leaf) throw unavailable('The vision index returned an invalid frame');
        if (typeof match.similarity !== 'number' || !Number.isFinite(match.similarity) || match.similarity < -1 || match.similarity > 1) throw unavailable('The vision index returned an invalid similarity');
        return { frame: match.frame, similarity: match.similarity, leaf };
    });
    matches.sort((a, b) => b.similarity - a.similarity
        || a.frame.at_ms - b.frame.at_ms
        || (a.frame.id < b.frame.id ? -1 : a.frame.id > b.frame.id ? 1 : 0));
    const next = answer.next_cursor === undefined ? null : answer.next_cursor;
    if (next !== null && (typeof next !== 'string' || !CURSOR.test(next))) throw unavailable('The vision index returned an invalid cursor');
    return { index_model: indexModel, index_revision: indexRevision, coverage: answer.coverage, matches: matches.map(({ frame, similarity }) => ({ frame, similarity })), leaves: matches.map((m) => m.leaf), next_cursor: next };
}

async function searchFrames({ service, searchIndex = null }, objectId, body, actor) {
    const request = parseRequest(body);
    const current = await service.authorize(objectId, actor);
    if (!current) throw frameError(404, 'frames.not_available', 'Frame search is not available');
    if (await service.isActiveRecording(current)) throw frameError(404, 'frames.not_available', 'Frame search is not available for active recordings');
    if (!searchIndex || typeof searchIndex.search !== 'function') {
        if (request.cursor) throw frameError(409, 'frames.cursor_stale', 'The vision index has no cursor to resume');
        return frameResult(current.id, request, 'local-clip', 'none', 'none', [], null);
    }
    let stampBefore = null;
    if (typeof service.sourceStamp === 'function') {
        try { stampBefore = await service.sourceStamp(current); }
        catch { throw unavailable('The source identity could not be verified'); }
    }
    let answer;
    try {
        answer = await searchIndex.search({ object: current, actor, request });
    } catch (err) {
        if (err && err.status) throw err;
        throw unavailable('Vision index search failed');
    }
    let after;
    try { after = await service.authorize(objectId, actor); }
    catch (err) { if (err && err.status === 503) throw err; throw frameError(404, 'frames.not_available', 'Frame search is not available'); }
    if (!after) throw frameError(404, 'frames.not_available', 'Frame search is not available');
    if (await service.isActiveRecording(after)) throw frameError(404, 'frames.not_available', 'Frame search is not available for active recordings');
    if (identityOf(after) !== identityOf(current)) throw frameError(409, 'frames.cursor_stale', 'The frame source changed during the search');
    if (typeof service.sourceStamp === 'function') {
        let stampAfter = null;
        try { stampAfter = await service.sourceStamp(after); }
        catch { throw unavailable('The source identity could not be verified'); }
        if (stampAfter !== stampBefore) throw frameError(409, 'frames.cursor_stale', 'The frame source changed during the search');
    }
    const indexed = indexedAnswer(answer, current.id, searchIndex, request);
    const prefix = typeof stampBefore === 'string' ? `f${stampBefore.slice(0, 12)}-` : null;
    for (let i = 0; i < indexed.leaves.length; i += 1) {
        const leaf = indexed.leaves[i];
        if (prefix && !leaf.startsWith(prefix)) throw unavailable('The vision index returned a frame from another source');
        if (typeof service.assetPresent === 'function') {
            let present = false;
            try { present = await service.assetPresent(after, leaf); }
            catch { throw unavailable('The indexed frame could not be verified'); }
            if (!present) throw unavailable('The vision index returned a frame that cannot be served');
        }
    }
    return frameResult(current.id, request, indexed.index_model, indexed.index_revision, indexed.coverage, indexed.matches, indexed.next_cursor);
}

module.exports = { searchFrames, parseRequest, indexedAnswer, validFrame };
