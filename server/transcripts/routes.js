'use strict';

const express = require('express');
const { http } = require('openvibe-contracts');
const access = require('../timelines/access');
const { createTranscriptService } = require('./service');

const OBJECT_EXT = /^(med_[0-9A-HJKMNP-TV-Z]{26})(?:\.(vtt|srt))?$/;
const OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUBJECT_RE = /^(usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_ACCESS_ITEMS = 200;

/** Default caller for the side-effect-free object-access decision (a source app's service token, or a person). */
async function defaultAccessPrincipal(req) {
    const h = req.get('Authorization');
    if (!h) return { type: 'anonymous' };
    const token = /^Bearer ([^ ,]+)$/i.exec(h)?.[1];
    if (!token) throw Object.assign(new Error('A verified caller is required'), { status: 401 });
    const mediaAuth = require('../auth');
    const service = await mediaAuth.verifyServiceToken(token);
    if (service) {
        const { capabilities } = require('openvibe-contracts');
        const hasTimeline = capabilities.grants(service.cap, access.READ);
        if (!hasTimeline && !capabilities.grants(service.cap, 'media.object.read')) {
            throw Object.assign(new Error('Not allowed'), { status: 403 });
        }
        const capability = hasTimeline ? access.READ : 'media.object.read';
        // A service may ask as a person only with the explicit viewer-delegation header, and the returned principal
        // keeps both scopes: the service token's namespace/capability and the delegated viewer.
        const raw = String(req.get('X-OV-Viewer-Subject') || '').trim();
        if (raw) {
            const id = raw.replace(/^user:/, '');
            if (!SUBJECT_RE.test(id)) throw Object.assign(new Error('X-OV-Viewer-Subject must be a person subject'), { status: 400 });
            return { type: 'service', service, capability, forwarded: null,
                viewer: { type: 'user', subject: id, key: id, staff: false } };
        }
        return { type: 'service', service, capability, forwarded: null };
    }
    const claims = await require('../sharing').viewerClaims(req);
    if (!claims) {
        const delegated = await require('../auth').verifyDelegatedToken(token);
        if (delegated) {
            const subject = String(delegated.subject_id || delegated.sub || '');
            if (!SUBJECT_RE.test(subject)) throw Object.assign(new Error('A verified caller is required'), { status: 401 });
            return { type: 'user', subject, key: subject, staff: false };
        }
        throw Object.assign(new Error('A verified caller is required'), { status: 401 });
    }
    if (claims.aud) {
        const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        if (!aud.includes('openvibe.media')) throw Object.assign(new Error('A verified caller is required'), { status: 401 });
    }
    const subject = String(claims.subject_id || claims.sub || '');
    if (!SUBJECT_RE.test(subject)) throw Object.assign(new Error('A verified caller is required'), { status: 401 });
    const { staff } = require('openvibe-contracts');
    return { type: 'user', subject, key: subject, staff: staff.can(claims, 'staff.moderation.chat') || staff.effectiveRole(claims) === 'owner' };
}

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

const noStore = (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); };

/**
 * A side-effect-free current Media object-access decision (never a transcript fetch and never a view or Community
 * write): a source app asks as a viewer (its service token plus the explicit X-OV-Viewer-Subject delegation, or a
 * forwarded person token). Responses are private, no-store and denied/missing objects answer alike. This generic
 * /objects/access router is mounted independently of the transcript API, so disabling transcripts never breaks
 * generic Media reads (screenshots, frames, audio) on native uploads or legacy objects.
 */
function createAccessHandler({ service = createTranscriptService(), accessPrincipal = defaultAccessPrincipal } = {}) {
    return (req, res, next) => {
        Promise.resolve().then(async () => {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const objects = Array.isArray(body.objects) ? body.objects : null;
            if (!objects || !objects.length || objects.length > MAX_ACCESS_ITEMS
                || objects.some((o) => !o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).some((k) => k !== 'object_id' && k !== 'legacy_ref'))) {
                return http.sendProblem(res, 400, 'input.invalid', { detail: `objects must be 1..${MAX_ACCESS_ITEMS} { object_id } or { legacy_ref } items` });
            }
            const principal = await accessPrincipal(req);
            const results = [];
            for (const item of objects) {
                const q = typeof item.object_id === 'string' ? { object_id: item.object_id }
                    : typeof item.legacy_ref === 'string' ? { legacy_ref: item.legacy_ref } : null;
                const found = q ? await service.checkObjectAccess(q, principal) : null;
                results.push(found ? { ...found, allowed: true } : { allowed: false });
            }
            return res.json({ results });
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err && err.status === 400) return http.sendProblem(res, 400, 'input.invalid', { detail: 'Invalid access query' });
            if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            if (err && err.status === 403) return http.sendProblem(res, 403, 'capability.denied', { detail: 'Not allowed' });
            return http.sendProblem(res, 503, 'transcript.unavailable', { detail: 'Access check unavailable' });
        });
    };
}

function createAccessRoutes({ service = createTranscriptService(), accessPrincipal = defaultAccessPrincipal,
    enabled = !require('../drill').enabled } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    const objectAccess = express.Router();
    objectAccess.use(noStore);
    objectAccess.post('/access', createAccessHandler({ service, accessPrincipal }));
    root.use('/v1/objects', objectAccess);
    root.use('/api/v1/objects', objectAccess);
    return root;
}

function createRoutes({ service = createTranscriptService(), authenticate = access.authenticate,
    accessPrincipal = defaultAccessPrincipal, enabled = !require('../drill').enabled,
    indexTranscript = null, retractTranscript = null } = {}) {
    const root = express.Router();
    if (!enabled) return root;
    const router = express.Router();
    router.use(noStore);
    // Browser SDK transcript, caption, translation and audio-event reads send tracing headers, so they answer the
    // same GET preflight as the frame reads. OPTIONS never authenticates or reads a transcript; a path that is not a
    // canonical Media ID (such as POST /access) falls through to its own handling.
    const preflight = (idPattern) => (req, res, next) => {
        if (!idPattern.test(String(req.params.objectId || ''))) return next();
        res.set('Allow', 'OPTIONS, GET');
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Accept, Authorization, Content-Type, Idempotency-Key, X-OpenVibe-Request-Id, traceparent');
        res.set('Access-Control-Max-Age', '600');
        return res.status(204).end();
    };
    router.options('/:objectId', preflight(OBJECT_EXT));
    router.options('/:objectId/translations/:lang', preflight(OBJECT_ID));
    router.post('/access', createAccessHandler({ service, accessPrincipal }));
    // Both representations read the same verified document: a service token keeps its namespace/capability scope and
    // may read a private object as a verified owner only with the explicit viewer delegation as /access.
    async function readerFor(req, res) {
        let actor = await authenticate(req, { capability: access.READ });
        let viewer = null;
        if (actor && actor.type === 'service') {
            const raw = String(req.get('X-OV-Viewer-Subject') || '').trim();
            if (raw) {
                const id = raw.replace(/^user:/, '');
                if (!SUBJECT_RE.test(id)) {
                    http.sendProblem(res, 400, 'input.invalid', { detail: 'X-OV-Viewer-Subject must be a person subject' });
                    return null;
                }
                viewer = { type: 'user', subject: id, key: id, staff: false };
                actor = { ...actor, viewer };
            }
        }
        return { actor, viewer };
    }
    // The current anonymous decision for one transcript (service.indexAudience), asked again right before each send.
    const recheckFor = (objectId) => (typeof service.indexAudience === 'function' ? () => service.indexAudience(objectId) : null);
    // The words an anonymous reader gets now, read again under the push row's lock when they differ from what Search
    // holds (a read that began before a correction must not send the older words as a newer revision).
    const currentFor = (objectId) => () => service.get(objectId, { type: 'anonymous' }, { authorization: null, viewer: null });
    router.get('/:objectId', (req, res, next) => {
        let anonymousRead = null;
        Promise.resolve().then(async () => {
            const match = OBJECT_EXT.exec(String(req.params.objectId || ''));
            if (!match) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Transcript not found' });
            const [, objectId, ext] = match;
            const asked = ext || (['vtt', 'srt'].includes(String(req.query.format || '')) ? String(req.query.format) : 'json');
            const reading = await readerFor(req, res);
            if (!reading) return;
            const { actor, viewer } = reading;
            anonymousRead = actor.type === 'anonymous' ? objectId : null;
            const doc = await service.get(objectId, actor, { authorization: req.get('Authorization') || null, viewer: viewer ? viewer.subject : null });
            if (actor.type === 'anonymous') {
                res.set('Access-Control-Allow-Origin', '*');
                // Durable transcript indexing (item 169): an anonymous read of a transcript shared with Everyone
                // (doc.audience, every part) goes to Search through media.index_document; a link-only one never does
                // and one Search held is tombstoned. Rechecked under the push row's lock. Never breaks the read, but a
                // refusal that recheck confirmed (made private, people, hidden or deleted while it waited) is answered
                // like a missing transcript: the words captured before it are not sent.
                let denied = false;
                try {
                    const indexer = indexTranscript || require('./index-document').indexTranscript;
                    if (typeof indexer === 'function') {
                        const out = await indexer({ objectId, doc, actor, recheck: recheckFor(objectId), current: currentFor(objectId), now: Date.now() });
                        denied = !!(out && out.denied);
                    }
                } catch (err) { denied = !!(err && err.denied); /* otherwise the transcript read still answers */ }
                // Independently of what indexing did (sent, unchanged, off, nothing held to retract, failed): the
                // current anonymous decision is asked once more right before the words go out. A confirmed refusal
                // ('none', 'people') is a 404; the conservative 'private' classification of an intentional link share
                // is not; a failed lookup is neither a refusal nor a permission (503, no words).
                if (!denied && typeof service.indexAudience === 'function') {
                    let now;
                    try { now = await service.indexAudience(objectId); } catch {
                        res.removeHeader('Access-Control-Allow-Origin');
                        return http.sendProblem(res, 503, 'transcript.unavailable', { detail: 'The transcript source is unavailable' });
                    }
                    denied = require('./index-document').refusesAnonymous(now);
                    if (denied) {
                        // A document Search still holds for it is tombstoned (rechecked under the row's lock).
                        try {
                            const retract = retractTranscript || require('./index-document').retractTranscript;
                            if (typeof retract === 'function') await retract({ objectId, recheck: recheckFor(objectId), now: Date.now() });
                        } catch { /* the answer is still 404 */ }
                    }
                }
                if (denied) {
                    res.removeHeader('Access-Control-Allow-Origin');   // the same answer as a missing transcript
                    return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Transcript not found' });
                }
            }
            if (asked === 'vtt') return res.type('text/vtt; charset=utf-8').set('X-Content-Type-Options', 'nosniff').send(formatVtt(doc));
            if (asked === 'srt') return res.type('application/x-subrip; charset=utf-8').set('X-Content-Type-Options', 'nosniff').send(formatSrt(doc));
            return res.json(doc);
        }).catch(async (err) => {
            if (res.headersSent) return next(err);
            if (err && [403, 404].includes(err.status)) {
                // Refused to an anonymous reader (made private, people, hidden, deleted): a document Search still holds
                // for it is tombstoned once the service confirms it. A 503 is not "gone" and retracts nothing.
                if (anonymousRead) {
                    try {
                        const retract = retractTranscript || require('./index-document').retractTranscript;
                        if (typeof retract === 'function') await retract({ objectId: anonymousRead, recheck: recheckFor(anonymousRead), now: Date.now() });
                    } catch { /* the answer is still 404 */ }
                }
                return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Transcript not found' });
            }
            if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            return http.sendProblem(res, 503, 'transcript.unavailable', { detail: 'The transcript source is unavailable' });
        });
    });
    // Translated captions (plan-media-brain §3): one stored target-language track for this canonical object, under the
    // same access, sharing, source-plan and post-await revalidation rules as the transcript document. JSON is the
    // normalised transcript shape in the target language; `.vtt` / `?format=vtt` and `.srt` return captions.
    router.get('/:objectId/translations/:lang', (req, res, next) => {
        Promise.resolve().then(async () => {
            const objectId = String(req.params.objectId || '');
            if (!OBJECT_ID.test(objectId)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Translation not found' });
            let raw = String(req.params.lang || '');
            let ext = null;
            const m = /^(.+)\.(vtt|srt)$/i.exec(raw);
            if (m) { raw = m[1]; ext = m[2].toLowerCase(); }
            const asked = ext || (['vtt', 'srt'].includes(String(req.query.format || '')) ? String(req.query.format) : 'json');
            const reading = await readerFor(req, res);
            if (!reading) return;
            const { actor, viewer } = reading;
            const doc = await service.translation(objectId, raw, actor, {
                authorization: req.get('Authorization') || null, viewer: viewer ? viewer.subject : null,
            });
            if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            if (asked === 'vtt') return res.type('text/vtt; charset=utf-8').set('X-Content-Type-Options', 'nosniff').send(formatVtt(doc));
            if (asked === 'srt') return res.type('application/x-subrip; charset=utf-8').set('X-Content-Type-Options', 'nosniff').send(formatSrt(doc));
            return res.json(doc);
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err && err.status === 400) return http.sendProblem(res, 400, err.code || 'input.invalid', { detail: err.message || 'Invalid request' });
            if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            if (err && [403, 404].includes(err.status)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Translation not found' });
            return http.sendProblem(res, 503, 'transcript.unavailable', { detail: 'The translation source is unavailable' });
        });
    });
    // Sound descriptions alone (plan-media-brain §3): the same access rules, source rechecks and clip/recording
    // windows as the transcript document, without speech segments/text.
    const audio = express.Router();
    audio.use(noStore);
    audio.options('/:objectId', preflight(OBJECT_ID));
    audio.get('/:objectId', (req, res, next) => {
        Promise.resolve().then(async () => {
            const objectId = String(req.params.objectId || '');
            if (!OBJECT_ID.test(objectId)) {
                return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Audio events not found' });
            }
            const reading = await readerFor(req, res);
            if (!reading) return;
            const { actor, viewer } = reading;
            const doc = await service.get(objectId, actor, { authorization: req.get('Authorization') || null, viewer: viewer ? viewer.subject : null });
            if (actor.type === 'anonymous') res.set('Access-Control-Allow-Origin', '*');
            return res.json({ object_id: doc.object_id, app_id: doc.app_id, kind: doc.kind, duration_ms: doc.duration_ms,
                language: doc.language, sound_events: doc.sound_events });
        }).catch((err) => {
            if (res.headersSent) return next(err);
            if (err && [403, 404].includes(err.status)) return http.sendProblem(res, 404, 'resource.not_found', { detail: 'Audio events not found' });
            if (err && err.status === 401) return http.sendProblem(res, 401, 'token.invalid', { detail: 'A verified caller is required' });
            return http.sendProblem(res, 503, 'transcript.unavailable', { detail: 'The audio events source is unavailable' });
        });
    });
    root.use('/v1/transcripts', router);
    root.use('/api/v1/transcripts', router);
    root.use('/v1/audio-events', audio);
    root.use('/api/v1/audio-events', audio);
    return root;
}

module.exports = { createRoutes, createAccessRoutes, defaultAccessPrincipal, formatVtt, formatSrt, captionCues };
