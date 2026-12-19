'use strict';

/*
 * POST /v1/frames/:objectId/search (contracts media.frames-search-request@1 / result@1).
 *
 * The local D6 CLIP index is not mounted by default: without a configured provider this answers
 * coverage "none" and no matches, which is not proof that no frame matches. A future provider can
 * supply model, revision, coverage, matches and cursor; its answer is validated and fails closed.
 */
const { frameError } = require('./service');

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

function validFrame(frame, objectId) {
    if (!record(frame)) return false;
    if (typeof frame.id !== 'string' || !FRAME_ID.test(frame.id)) return false;
    if (!Number.isSafeInteger(frame.at_ms) || frame.at_ms < 0 || frame.at_ms > MAX_MS) return false;
    if (!Number.isSafeInteger(frame.width) || frame.width < 1 || frame.width > 640) return false;
    if (!Number.isSafeInteger(frame.height) || frame.height < 1 || frame.height > 640) return false;
    if (!MIME.has(frame.mime)) return false;
    if (typeof frame.url !== 'string' || !frame.url.startsWith(`/v1/frames/${objectId}/assets/`) || !/\.(?:jpg|jpeg|webp|avif)$/.test(frame.url)) return false;
    if (frame.score !== null && !(typeof frame.score === 'number' && Number.isFinite(frame.score) && frame.score >= 0 && frame.score <= 1)) return false;
    if (!Array.isArray(frame.reasons) || frame.reasons.length < 1 || frame.reasons.length > 11) return false;
    if (!frame.reasons.every((r) => REASONS.has(r)) || new Set(frame.reasons).size !== frame.reasons.length) return false;
    if (!SOURCES.has(frame.source)) return false;
    return true;
}

function indexedAnswer(answer, objectId, provider) {
    if (!record(answer)) throw unavailable('The vision index returned no answer');
    const indexModel = provider.model || answer.index_model;
    const indexRevision = provider.revision || answer.index_revision;
    if (typeof indexModel !== 'string' || !indexModel.length || indexModel.length > 128) throw unavailable('The vision index did not name its model');
    if (typeof indexRevision !== 'string' || !REVISION.test(indexRevision)) throw unavailable('The vision index did not name its revision');
    if (!COVERAGE.has(answer.coverage)) throw unavailable('The vision index returned invalid coverage');
    if (!Array.isArray(answer.matches) || answer.matches.length > 30) throw unavailable('The vision index returned invalid matches');
    const matches = answer.matches.map((match) => {
        if (!record(match) || Object.keys(match).some((k) => k !== 'frame' && k !== 'similarity')) throw unavailable('The vision index returned an invalid match');
        if (!validFrame(match.frame, objectId)) throw unavailable('The vision index returned an invalid frame');
        if (typeof match.similarity !== 'number' || !Number.isFinite(match.similarity) || match.similarity < -1 || match.similarity > 1) throw unavailable('The vision index returned an invalid similarity');
        return { frame: match.frame, similarity: match.similarity };
    });
    const next = answer.next_cursor === undefined ? null : answer.next_cursor;
    if (next !== null && (typeof next !== 'string' || !CURSOR.test(next))) throw unavailable('The vision index returned an invalid cursor');
    return { index_model: indexModel, index_revision: indexRevision, coverage: answer.coverage, matches, next_cursor: next };
}

async function searchFrames({ service, searchIndex = null }, objectId, body, actor) {
    const request = parseRequest(body);
    const current = await service.authorize(objectId, actor);
    if (!current) throw frameError(404, 'frames.not_available', 'Frame search is not available');
    if (await service.isActiveRecording(current)) return { active: true };
    if (!searchIndex || typeof searchIndex.search !== 'function') {
        if (request.cursor) throw frameError(409, 'frames.cursor_stale', 'The vision index has no cursor to resume');
        return {
            object_id: current.id,
            from_ms: request.from_ms,
            to_ms: request.to_ms,
            index_model: 'local-clip',
            index_revision: 'none',
            coverage: 'none',
            matches: [],
            next_cursor: null,
        };
    }
    let answer;
    try {
        answer = await searchIndex.search({ object: current, actor, request });
    } catch (err) {
        if (err && err.status) throw err;
        throw unavailable('Vision index search failed');
    }
    const indexed = indexedAnswer(answer, current.id, searchIndex);
    return {
        object_id: current.id,
        from_ms: request.from_ms,
        to_ms: request.to_ms,
        index_model: indexed.index_model,
        index_revision: indexed.index_revision,
        coverage: indexed.coverage,
        matches: indexed.matches,
        next_cursor: indexed.next_cursor,
    };
}

module.exports = { searchFrames, parseRequest, indexedAnswer };
