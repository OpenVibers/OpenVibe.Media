'use strict';
/**
 * POST /internal/objects/lookup   (loopback; a service token for audience openvibe.media with media.object.lookup)
 *
 *   { refs: [{ kind: 'photo'|'clip', id, subject: 'usr_…' }] }            1 to 100 refs
 *   → { items: [{ kind, id, found: false }                                 one per ref, in the order asked
 *              | { kind, id, found: true, type, owner_subject, audience }] }
 *
 * A service asks whether each item a person gave it (a photo /o/<id>, a clip /c/<id>) is that person's own and open
 * to anyone with its link: OpenVibe.Tours' trip diary keeps a traveler's own items only (its server/diary-media.js).
 *
 * found is true only for an item Media's public routes serve to an anon holding the link (public/read-rules.js, the
 * same rules as /o/:id and /c/:id), that is the kind asked (a photo is an uploaded picture, a clip a ready clip), is
 * under no hold, and whose owner is exactly the `subject` the ref names. Then type is the kind, owner_subject is that
 * same subject echoed back (never anybody else's) and audience is public or link. Every other ref — unknown, removed,
 * private, shared with specific people, hidden by a review, held, in a developer sandbox, another type, another
 * person's — answers { kind, id, found: false } and nothing more, so the lookup tells nobody that a closed item exists
 * or who owns it. Never a URL, a title or a date. A lookup Media could not finish is a 503, never a found false.
 */
const { http } = require('openvibe-contracts');
const db = require('../db/database');
const model = require('./model');
const { objectGate, recordAudience } = require('../public/read-rules');

const PATH = '/internal/objects/lookup';
const CAPABILITY = 'media.object.lookup';
const MAX_REFS = 100;
const KINDS = new Set(['photo', 'clip']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// A picture a page can show as one: a raster image, never SVG (served only as an attachment-safe document).
const PHOTO_MIME = /^image\/(?!svg)[a-z0-9.+-]+$/i;

/** The refs of a request body, or a reason it is refused. */
function parseRefs(body) {
    const refs = body && typeof body === 'object' && !Array.isArray(body) ? body.refs : undefined;
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > MAX_REFS) return { error: `refs must be a list of 1 to ${MAX_REFS} items` };
    for (const r of refs) {
        if (!r || typeof r !== 'object' || !KINDS.has(r.kind) || typeof r.id !== 'string' || !ID_RE.test(r.id)) {
            return { error: 'each ref is { kind: photo or clip, id, subject }' };
        }
        if (typeof r.subject !== 'string' || !SUBJECT_RE.test(r.subject)) {
            return { error: 'each ref names the person (subject, usr_…) it must belong to' };
        }
    }
    return { refs: refs.map((r) => ({ kind: r.kind, id: r.id, subject: r.subject })) };
}

/** A photo ref: the open audience when it is the subject's own uploaded picture, else null. */
async function photoAudience(id, subject) {
    const obj = await model.getObject(id);
    if (!obj || obj.kind !== 'file' || !PHOTO_MIME.test(String(obj.mime_type || ''))) return null;
    if ((await objectGate(obj)).answer !== 'ok') return null;
    if (obj.owner_subject !== subject) return null;
    if (await model.isHeld(obj.id)) return null;
    return obj.visibility === 'unlisted' ? 'link' : 'public';
}

/** A clip ref: the open audience when it is the subject's own ready clip, else null. */
async function clipAudience(id, subject, sharing) {
    if (!/^\d{1,15}$/.test(id)) return null;
    const clip = await db.getClipById(Number(id));
    if (!clip || clip.status !== 'ready' || (!clip.file_path && clip.storage_provider !== 'timeline')) return null;
    const a = await recordAudience('clip', clip, { sharing });
    // Not knowing the share row is not a no: the caller must not take the item off for it.
    if (!a.shareRead) throw new Error('the share audience could not be read');
    if (a.sandbox || (a.audience !== 'public' && a.audience !== 'link')) return null;
    // The clip's owner is its object's (a transfer moves it there: sharing.js onOwnerChange).
    const owner = await db.get('SELECT owner_subject FROM media_objects WHERE legacy_ref = ?', [`legacy:${clip.app_id}:clip:${clip.id}`]);
    if (!owner || owner.owner_subject !== subject) return null;
    if (await model.isHeldRow(clip)) return null;
    return a.audience;
}

async function lookup(req, res) {
    const parsed = parseRefs(req.body);
    if (parsed.error) return http.sendProblem(res, 400, 'media.lookup.bad_request', { detail: parsed.error });
    const sharing = req.app && req.app.locals ? req.app.locals.sharing : null;
    const items = [];
    try {
        for (const r of parsed.refs) {
            const audience = r.kind === 'photo' ? await photoAudience(r.id, r.subject) : await clipAudience(r.id, r.subject, sharing);
            items.push(audience
                ? { kind: r.kind, id: r.id, found: true, type: r.kind, owner_subject: r.subject, audience }
                : { kind: r.kind, id: r.id, found: false });
        }
    } catch (err) {
        console.error('[Objects] lookup failed:', err.message);
        return http.sendProblem(res, 503, 'media.lookup.unavailable', { detail: 'Media could not answer every ref; try again' });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ items });
}

module.exports = { PATH, CAPABILITY, MAX_REFS, lookup, parseRefs };
