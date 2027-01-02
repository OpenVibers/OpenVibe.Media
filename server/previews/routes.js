/**
 * OpenVibe.Media — previews of files (file-view@1, docs/files-previews.md)
 *
 * GET  /api/v1/previews/:id     the model of a med_… object or an att_… attachment
 * POST /api/v1/previews         { ids: [...] } at most 50 -> { previews: [model, …] } in the order asked
 *
 * Who sees what is Media's own rule for the bytes: a public or unlisted object that is ready, not in review and not in a
 * sandbox tenant is for everyone (GET /o/:id); an attachment is for whoever holds its id (GET /a/:id/:name). A private
 * or sandbox object is for its owner only. Anything else is the same 404 as a missing id, and POST leaves it out.
 * Findings (e-mail addresses, keys … counted, never a value) are for the file's owner only and left out of every other
 * answer. A public answer has an ETag, CORS for every origin and may be cached; an answer with a credential's own view
 * (the owner's, a private file) is `private, no-store`.
 *
 * Credentials are optional: a Network user JWT, or a first-party service token holding media.object.read with the
 * person named in X-OV-Subject (a site's server asking for its reader). The named person is the service's word only:
 * it makes them the owner of an object only in a namespace the token was granted (media.object.read there), and of
 * an attachment only one this service brought in itself. Anywhere else the service reads as an anon.
 */
'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { capabilities, http } = require('openvibe-contracts');
const db = require('../db/database');
const config = require('../config');
const auth = require('../auth');
const model = require('../objects/model');
const review = require('../objects/review');
const attachments = require('../attachments/routes');
const { openVibeOrigins } = require('../attachments/origins');
const { limits } = require('../actor-limits');
const service = require('./service');

const MED = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const ATT = /^att_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_IDS = 50;
const router = express.Router();
const problem = (res, status, code, detail) => http.sendProblem(res, status, code, { detail });

router.use((req, res, next) => {
    const origin = req.headers.origin;
    res.set('Vary', 'Origin, Authorization, X-OV-Subject');
    if (origin && openVibeOrigins().has(origin)) {
        res.set('Access-Control-Allow-Origin', origin);
        res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-OV-Subject, If-None-Match');
        res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.set('Access-Control-Max-Age', '600');
    } else res.set('Access-Control-Allow-Origin', '*');   // a public answer only: no other origin may send a credential
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
});

/** Who asks: { subject, principal, grant } or nobody (an anon); grant is a service token's claims. A credential that is not one answers 401. */
async function who(req, res, next) {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Bearer ')) { req.person = { subject: null, principal: null, grant: null }; return next(); }
    const token = h.slice(7).trim();
    const svc = await auth.verifyServiceTokenResult(token);
    if (svc.ok && String(svc.claims.sub || '').startsWith('svc:')) {
        if (!capabilities.check(svc.claims, 'media.object.read').allowed) return problem(res, 403, 'capability.denied', 'media.object.read is not granted');
        req.person = { subject: attachments.namedSubject(req), principal: svc.claims.sub, grant: svc.claims };
        return next();
    }
    const user = await attachments.verifyUser(token);
    if (!user) return problem(res, 401, 'token.invalid', 'the token is not a valid Network person or media service token');
    req.person = { subject: user.subject, principal: user.subject, grant: null };
    next();
}

/**
 * Is this person the object's owner? A person's own JWT: their subject. A service naming a person: only where its token
 * may read the object's namespace, as everywhere else in Media (auth.verbAllowed); the subject alone is not proof.
 */
async function ownsObject(obj, person) {
    if (!person.subject || obj.owner_subject !== person.subject) return false;
    if (!person.grant) return true;
    if (!obj.namespace) return false;
    const strict = await require('../objects/namespaces').isStrict(obj.app_id, obj.namespace);
    return auth.verbAllowed(person.grant, 'read', obj.namespace, { strict }).allowed;
}

/** Is this person the attachment's owner? A person: their subject. A service: only one it brought in itself. */
function ownsAttachment(row, person) {
    if (person.grant) return !!(person.principal && row.principal === person.principal);
    return !!(person.subject && (row.subject === person.subject || row.principal === person.subject));
}

/** What an object's preview needs and who may see it, or null when this person may not open it. */
async function sourceOf(id, person) {
    if (MED.test(id)) {
        const obj = await model.getObject(id);
        if (!obj || obj.lifecycle_status !== 'ready') return null;
        const owner = await ownsObject(obj, person);
        const open = obj.visibility !== 'private' && !await db.isSandboxTenant(obj.app_id) && !review.publicBlocked(obj, false, false);
        if (!open && !(owner && !review.publicBlocked(obj, true, false))) return null;
        if (await require('../sounds/routes').renderWithheld(obj)) return null;
        const local = (await model.listLocations(obj.id)).find((l) => l.provider === 'local' && l.state === 'present' && l.key);
        const md = model.parseJson(obj.metadata, {});
        return { id, appId: obj.app_id, name: String(md.filename || obj.id), mime: obj.mime_type || 'application/octet-stream',
            bytes: Number(obj.size_bytes) || 0, source: obj.content_hash || `${obj.size_bytes}:${obj.updated_at}`,
            file: local ? local.key : null, owner, open, url: open ? `${config.publicUrl}/o/${obj.id}` : null, poster: null };
    }
    if (ATT.test(id)) {
        const row = await db.get('SELECT * FROM media_attachments WHERE id = ?', [id]);
        if (!row || Date.parse(row.expires_at) <= Date.now()) return null;
        const owner = ownsAttachment(row, person);
        const shaped = attachments.shape(row);
        return { id, appId: 'attachments', name: row.name, mime: row.mime, bytes: Number(row.size_bytes) || 0,
            source: row.sha256 || `${row.size_bytes}:${row.created_at}`, file: path.join(path.resolve(config.attachments.path), row.id, row.stored_name),
            owner, open: true, url: shaped.url, poster: shaped.thumb };
    }
    return null;
}

/** The model as this person may see it: findings for the owner only, the bytes' address where it is open. */
async function previewFor(id, person) {
    const src = await sourceOf(id, person);
    if (!src) return null;
    let m;
    try { m = await service.modelOf(src); } catch (err) {
        console.warn(`[Previews] ${id}:`, err.message);
        m = { v: 1, reader: service.READER, kind: 'binary', id, name: src.name, mime: src.mime, bytes: src.bytes, title: null,
            facts: [], text: '', cut: null, problem: 'This file could not be read. It can still be downloaded.' };
    }
    const out = { ...m };
    if (!src.owner) delete out.findings;
    if (out.media && typeof out.media === 'object') out.media = { ...out.media, url: src.url, poster: out.media.poster || src.poster };
    return { model: out, shared: src.open && !src.owner && !m.pending };   // "being read" is never kept by a cache
}

/** An answer for this credential alone: never kept outside, no ETag, no CORS for a foreign origin. */
function sendPrivate(req, res, body) {
    res.set('Cache-Control', 'private, no-store');
    if (!openVibeOrigins().has(req.headers.origin)) res.removeHeader('Access-Control-Allow-Origin');
    res.type('application/json').end(JSON.stringify(body));   // end(): Express adds no ETag of its own
}

router.get('/:id', who, limits('media.preview.read', { minute: 240, hour: 4000 }), async (req, res) => {
    if (require('../drill').refuseBytes(res)) return;   // a restore drill reads no stored byte and writes nothing
    try {
        const got = await previewFor(String(req.params.id || ''), req.person);
        if (!got) return problem(res, 404, 'media.preview.not_found', 'no such file');
        if (!got.shared) return sendPrivate(req, res, got.model);
        const body = JSON.stringify(got.model);
        const etag = `"fv${service.READER}-${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
        res.set('ETag', etag);
        res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=86400');
        res.set('Cross-Origin-Resource-Policy', 'cross-origin');
        if (String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(etag)) return res.status(304).end();
        res.type('application/json').send(body);
    } catch (err) {
        console.error('[Previews] Read error:', err.message);
        problem(res, 500, 'media.preview.failed', 'the preview could not be made');
    }
});

router.post('/', who, limits('media.preview.batch', { minute: 60, hour: 1200 }), async (req, res) => {
    const ids = req.body && Array.isArray(req.body.ids) ? [...new Set(req.body.ids.map(String))] : null;
    if (!ids) return problem(res, 400, 'media.preview.ids_required', 'send { "ids": ["med_…", "att_…"] }');
    if (ids.length > MAX_IDS) return problem(res, 400, 'media.preview.too_many', `at most ${MAX_IDS} ids at once`);
    try {
        const got = await Promise.all(ids.map((id) => previewFor(id, req.person)));
        sendPrivate(req, res, { previews: got.filter(Boolean).map((g) => g.model) });
    } catch (err) {
        console.error('[Previews] Batch error:', err.message);
        problem(res, 500, 'media.preview.failed', 'the previews could not be made');
    }
});

module.exports = router;
module.exports._previewFor = previewFor;
