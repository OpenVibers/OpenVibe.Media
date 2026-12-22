'use strict';

/**
 * POST /internal/views/chat-ownership   (OpenVibe.Chat only)
 *
 * Binds (or clears) a chat ref's trusted owner in content_view_chat_owners, and lets Chat #942 activate the staged
 * reader switch after its complete backfill. Browser beacons never carry trusted ownership: Media only accepts it
 * from Chat's own service principal, on loopback, with a valid Network service token for audience openvibe.media.
 * Body: { refs: [{ kind: 'server'|'channel'|'room', id, owner|null }], activate?: true } (max MAX_REFS refs).
 *
 * A lifecycle change (transfer, withdrawal, archive, deletion) names a whole server: its rooms and channels can be
 * far more than one backfill page, so one request takes them all and applies them in transactions of CHUNK refs
 * (each holding the ownership lock briefly). Applying is idempotent, so a caller retries a failed request whole.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const auth = require('../auth');
const views = require('./unified');

const PRINCIPAL = 'svc:chat';
const KINDS = new Set(['server', 'channel', 'room']);
const OWNER_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_REFS = 10000;
const CHUNK = 200;
const router = express.Router();

const viaProxy = (req) => !!(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']);
const isLocal = (req) => /^(::1|::ffff:127\.|127\.)/.test(String(req.socket.remoteAddress || ''));
const problem = (res, status, code, detail) => http.sendProblem(res, status, code, { detail });

router.post('/', async (req, res, next) => {
    try {
        if (viaProxy(req) || !isLocal(req)) return res.status(404).json({ error: 'Not found' });
        const bearer = String(req.headers.authorization || '');
        if (!bearer.startsWith('Bearer ')) return problem(res, 401, 'token.missing', 'a service token is required');
        const verified = await auth.verifyServiceTokenResult(bearer.slice(7).trim());
        if (!verified.ok) return problem(res, 401, verified.code || 'token.invalid', verified.reason || 'invalid service token');
        const claims = verified.claims || {};
        if (claims.actor_type !== 'service' || String(claims.sub || '') !== PRINCIPAL) {
            return problem(res, 403, 'capability.denied', `${PRINCIPAL} only`);
        }
        const activate = !!(req.body && req.body.activate === true);
        const refs = req.body && Array.isArray(req.body.refs) ? req.body.refs : (activate ? [] : null);
        if (!refs || refs.length > MAX_REFS) return problem(res, 400, 'chat_ownership.invalid', `refs must be an array of at most ${MAX_REFS} refs`);
        const valid = [];
        for (const raw of refs) {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return problem(res, 400, 'chat_ownership.invalid', 'each ref must be an object');
            const kind = String(raw.kind || ''), id = raw.id == null ? '' : String(raw.id);
            if (!KINDS.has(kind) || !id || id.length > 200) return problem(res, 400, 'chat_ownership.invalid', 'kind must be server, channel or room and id 1-200 characters');
            const owner = raw.owner == null || raw.owner === '' ? null : String(raw.owner);
            if (owner != null && !OWNER_RE.test(owner)) return problem(res, 400, 'chat_ownership.invalid', 'owner must be a usr_ subject or null');
            valid.push({ kind, id, owner });
        }
        for (let i = 0; i < valid.length; i += CHUNK) await views.setChatOwners(valid.slice(i, i + CHUNK));
        if (activate) await views.activateChatOwnerReads();
        return res.json({ ok: true, updated: valid.length, ...(activate ? { reads_active: await views.chatOwnerReadsActive() } : {}) });
    } catch (err) { next(err); }
});

module.exports = router;
module.exports.MAX_REFS = MAX_REFS;
