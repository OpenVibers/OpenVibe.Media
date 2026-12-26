'use strict';

// GET /v1/sounds/:objectId/peaks (media.sound-peaks@1, server/sounds/peaks.js). Off unless MEDIA_SOUND_PEAKS=1, and
// never in a restore drill. Only /v1 is mounted: /api/v1/sounds/... would be the tenant path of an app named "sounds".
const express = require('express');
const { http } = require('openvibe-contracts');
const access = require('../timelines/access');

const INT = /^(0|[1-9][0-9]{0,15})$/;
const LEVEL = /^[0-3]$/;

function createRoutes({ service, authenticate = access.authenticate, enabled = !require('../drill').enabled && process.env.MEDIA_SOUND_PEAKS === '1' } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    if (!service) throw new Error('sound peak routes need the peaks service');
    const router = express.Router();
    router.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    const bad = (detail) => Object.assign(new Error(detail), { status: 400, code: 'sounds.invalid_request' });
    const intOf = (req, key) => {
        const raw = req.query[key];
        if (raw === undefined) return null;
        if (typeof raw !== 'string' || !INT.test(raw) || !Number.isSafeInteger(Number(raw))) throw bad(`${key} must be a nonnegative integer`);
        return Number(raw);
    };
    const fail = (res, err) => {
        const s = err && err.status;
        if (s === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
        // Private looks like missing: a 403 is answered as 404.
        if (s === 403 || s === 404) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Sound not found' });
        if (s === 429 || s === 503) res.set('Retry-After', '5');
        if ([400, 409, 410, 422, 429, 503].includes(s)) return http.sendProblem(res, s, err.code || 'sounds.unavailable', { detail: err.message });
        return http.sendProblem(res, 503, 'sounds.unavailable', { detail: 'Peaks are unavailable' });
    };
    router.options('/:objectId/peaks', (req, res) => {
        res.set('Allow', 'OPTIONS, GET');
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Accept, Authorization, X-OpenVibe-Request-Id, traceparent');
        res.set('Access-Control-Max-Age', '600');
        res.status(204).end();
    });
    router.get('/:objectId/peaks', async (req, res, next) => {
        let actor = null;
        try {
            const raw = req.query.level;
            if (raw !== undefined && (typeof raw !== 'string' || !LEVEL.test(raw))) throw bad('level must be 0, 1, 2 or 3');
            const level = raw === undefined ? 1 : Number(raw);
            const fromMs = intOf(req, 'from_ms'), toMs = intOf(req, 'to_ms');
            if (fromMs != null && toMs != null && toMs <= fromMs) throw bad('to_ms must be greater than from_ms');
            actor = await authenticate(req, { allowDelegated: true });
            const out = await service.peaks(req.params.objectId, actor, { level, fromMs, toMs });
            if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            return res.json(out);
        } catch (err) {
            if (res.headersSent) return next(err);
            // Anonymous browser readers may see refusals and retry answers; a denial stays without CORS, like missing.
            if (actor && actor.type === 'anonymous' && err && [400, 409, 410, 422, 429, 503].includes(err.status)) res.set('Access-Control-Allow-Origin', '*');
            return fail(res, err);
        }
    });
    root.use('/v1/sounds', router);
    return root;
}

module.exports = { createRoutes };
