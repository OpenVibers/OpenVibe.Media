'use strict';

const express = require('express');
const { http } = require('openvibe-contracts');
const access = require('../timelines/access');
const { createTranscriptService } = require('./service');

const OBJECT_EXT = /^(med_[0-9A-HJKMNP-TV-Z]{26})(?:\.(vtt|srt))?$/;

function clock(ms, sep) {
    const v = Math.max(0, Math.round(Number(ms) || 0));
    const h = Math.floor(v / 3600000), m = Math.floor((v % 3600000) / 60000), s = Math.floor((v % 60000) / 1000), f = v % 1000;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(f).padStart(3, '0')}`;
}
const cueText = (text) => String(text || '').replace(/-->/g, '→').replace(/\r?\n/g, ' ').trim();

/** Speech cues plus sound descriptions, in time order, for WebVTT / SRT. */
function captionCues(doc) {
    const speech = (doc.segments || []).map((s) => ({ start: s.start_ms, end: s.end_ms, text: cueText(s.text) })).filter((c) => c.text);
    const sounds = (doc.sound_events || []).map((e) => ({ start: e.start_ms, end: e.end_ms, text: `[${cueText(e.label)}]` })).filter((c) => c.text && c.text !== '[]');
    return [...speech, ...sounds].sort((a, b) => a.start - b.start || a.end - b.end);
}

function formatVtt(doc) {
    const lines = ['WEBVTT'];
    for (const c of captionCues(doc)) lines.push('', `${clock(c.start, '.')} --> ${clock(c.end, '.')}`, c.text);
    return lines.join('\n') + '\n';
}

function formatSrt(doc) {
    const lines = [];
    captionCues(doc).forEach((c, i) => {
        if (i) lines.push('');
        lines.push(String(i + 1), `${clock(c.start, ',')} --> ${clock(c.end, ',')}`, c.text);
    });
    return lines.join('\n') + (lines.length ? '\n' : '');
}

function createRoutes({ service = createTranscriptService(), authenticate = access.authenticate,
    enabled = !require('../drill').enabled } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    const router = express.Router();
    router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    router.get('/:objectId', (req, res, next) => {
        Promise.resolve().then(async () => {
            const match = OBJECT_EXT.exec(String(req.params.objectId || ''));
            if (!match) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Transcript not found' });
            const [, objectId, ext] = match;
            const asked = ext || (['vtt', 'srt'].includes(String(req.query.format || '')) ? String(req.query.format) : 'json');
            const actor = await authenticate(req, { capability: access.READ });
            const doc = await service.get(objectId, actor, { authorization: req.get('Authorization') || null });
            if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            if (asked === 'vtt') return res.type('text/vtt; charset=utf-8').set('X-Content-Type-Options', 'nosniff').send(formatVtt(doc));
            if (asked === 'srt') return res.type('application/x-subrip; charset=utf-8').set('X-Content-Type-Options', 'nosniff').send(formatSrt(doc));
            return res.json(doc);
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err && [403, 404].includes(err.status)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Transcript not found' });
            if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            return http.sendProblem(res, 503, 'transcript.unavailable', { detail: 'The transcript source is unavailable' });
        });
    });
    root.use('/v1/transcripts', router);
    root.use('/api/v1/transcripts', router);
    return root;
}

module.exports = { createRoutes, formatVtt, formatSrt, captionCues };
