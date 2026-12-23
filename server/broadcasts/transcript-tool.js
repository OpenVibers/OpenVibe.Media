'use strict';

const { cleanLanguage } = require('../transcripts/service');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_LANGUAGE_LENGTH = 20;
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const inputSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'language'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    language: { type: 'string', minLength: 1, maxLength: MAX_LANGUAGE_LENGTH, description: 'A language tag such as es or pt-BR' },
} };

function invalid(message) {
    const err = new Error(message);
    err.status = 400;
    err.mcpMessage = 'Invalid tool arguments';
    return err;
}

function notFoundError() {
    const out = new Error('Media object not found');
    out.status = 404;
    out.mcpMessage = out.message;
    return out;
}

// The caller's ownership of the object is confirmed before the read, so a 404 from the translation read means this
// object has no current stored track in that language (never built, or built from an older transcript): say so,
// rather than tell the owner their own media does not exist.
const NO_TRACK = 'No translated captions are stored for this media in that language yet';

function translationToolError(err, owned = false) {
    const status = err?.status === 400 ? 400 : err?.status === 404 ? 404 : 503;
    const message = status === 400 ? 'Invalid tool arguments'
        : status === 404 ? (owned ? NO_TRACK : 'Media object not found') : 'Translated captions are unavailable';
    const out = new Error(message);
    out.status = status;
    out.mcpMessage = message;
    return out;
}

// The tool is advertised as owner-only: an ordinary reader of a public object (or share) is not its owner. The
// requested object's current owner is checked before and after the read; the transcript service still enforces the
// requested object's own access and every clip/recording source ACL, plus its post-read source-plan recheck.
// Answers true only when the ownership was actually confirmed; false means no object model was wired to check it.
async function requireObjectOwner(objects, context, objectId) {
    if (!objects || typeof objects.getObject !== 'function') return false;
    let obj;
    try { obj = await objects.getObject(objectId); } catch (err) {
        // Only a confirmed missing/not-owned object is 404; an operational lookup failure is retryable (503 below).
        if (err && err.status === 404) throw notFoundError();
        throw err;
    }
    if (!obj) throw notFoundError();
    if (obj.owner_subject !== context.actor
        || (obj.lifecycle_status && obj.lifecycle_status !== 'ready')
        || ['pending', 'hidden', 'quarantined', 'rejected'].includes(obj.review_status)
        || ['minor_sexual', 'sex_acts'].includes(obj.review_category)) throw notFoundError();
    return true;
}

function createTranscriptTranslateTool({ transcript, objects } = {}) {
    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        if (Object.keys(args).some((key) => key !== 'object_id' && key !== 'language')) throw invalid('Invalid tool arguments');
        if (typeof args.object_id !== 'string' || !OBJECT.test(args.object_id)) throw invalid('Expected a canonical media object ID');
        const language = cleanLanguage(args.language);
        if (!language) throw invalid('Expected a language tag like es or pt-BR');
        if (!transcript || typeof transcript.translation !== 'function') {
            const err = new Error('Translated captions are unavailable');
            err.status = 503;
            err.mcpMessage = err.message;
            throw err;
        }
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        let owned = false;
        try {
            await requireObjectOwner(objects, context, args.object_id);
            let out;
            try {
                out = await transcript.translation(args.object_id, language, principal, {
                    authorization: context.authorization || null, viewer: null, ownerOnly: true,
                });
            } catch (err) {
                // Still the caller's own media after the failed read: a missing track is not a missing object.
                if (err?.status === 404) owned = await requireObjectOwner(objects, context, args.object_id);
                throw err;
            }
            await requireObjectOwner(objects, context, args.object_id);
            return out;
        } catch (err) { throw translationToolError(err, owned); }
    }
    return { name: 'media.transcript.translate',
        description: 'Read the stored translated caption track of one of your media objects in a target language tag (such as es or pt-BR), with current ownership and source-plan checks before and after the read.',
        inputSchema, annotations, run };
}

module.exports = { createTranscriptTranslateTool, inputSchema, requireObjectOwner, NO_TRACK };
