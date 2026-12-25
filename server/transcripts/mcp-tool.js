'use strict';
/**
 * MCP read of a stored translated caption track (plan-media-brain-1217 section 3:
 * "translate the captions to Spanish"). Stored tracks only: this tool never triggers a
 * translation — when no stored track binds to the object's current authorised source plan,
 * the transcript service answers not-found and so does this tool. Access is the transcript
 * service's own policy, under the same principal shape as its HTTP route's verified-caller
 * and delegated paths, so an MCP caller is served exactly what the HTTP translation route
 * would serve them — no wider.
 */
const { NO_TRACK } = require('../broadcasts/transcript-tool');

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const inputSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'lang'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    lang: { type: 'string', minLength: 2, maxLength: 35 },
} };

function toolError(status, mcpMessage) {
    const err = new Error(mcpMessage);
    err.status = status;
    err.mcpMessage = mcpMessage;
    return err;
}

function createTranscriptTranslationTool({ transcript } = {}) {
    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw toolError(400, 'Invalid tool arguments');
        // Advertised types are enforced here, before any service read: an array or number would otherwise
        // coerce (String(['med_…']) joins into a passing id) and an overlong lang would reach the service.
        const objectId = typeof args.object_id === 'string' ? args.object_id : '';
        if (!OBJECT.test(objectId)) throw toolError(400, 'Invalid tool arguments');
        const lang = typeof args.lang === 'string' ? args.lang : '';
        if (lang.length < 2 || lang.length > 35) throw toolError(400, 'Invalid tool arguments');
        if (!transcript || typeof transcript.translation !== 'function') {
            throw toolError(503, 'Verified broadcast data is unavailable');
        }
        const actor = String(context.actor || '');
        const principal = { type: 'user', subject: actor, key: actor, staff: false };
        try {
            return await transcript.translation(objectId, lang, principal, { authorization: context.authorization || null });
        } catch (err) {
            const status = err?.status === 404 ? 404 : err?.status === 400 ? 400 : 503;
            // Only the service's own track-miss result (decided after it authorized this caller to the object and its
            // current source plan, rechecked after the read) is a missing track, as in media.transcript.translate.
            // Every other 404 (an absent id, a sandbox, private or hidden object, a denied source) is "Media object
            // not found", so the answer never shows that an object the caller may not read exists.
            throw toolError(status, status === 404 ? (err.trackMissing === true ? NO_TRACK : 'Media object not found')
                : status === 400 ? 'Invalid tool arguments' : 'Verified broadcast data is unavailable');
        }
    }
    return { name: 'media.transcript.translation',
        description: 'The stored translated caption track of one of your media objects in one language ("translate the captions to Spanish"): timed segments in that language, with the source language named. Stored tracks only — when no translation is stored for this object and language it answers not found rather than translating on demand.',
        inputSchema, annotations, run };
}

module.exports = { createTranscriptTranslationTool };
