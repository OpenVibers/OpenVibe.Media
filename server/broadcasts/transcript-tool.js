'use strict';

const OBJECT = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const inputSchema = { type: 'object', additionalProperties: false, required: ['object_id', 'language'], properties: {
    object_id: { type: 'string', pattern: OBJECT.source },
    language: { type: 'string', minLength: 1, maxLength: 35, description: 'A language tag such as es or pt-BR' },
} };

function invalid(message) {
    const err = new Error(message);
    err.status = 400;
    err.mcpMessage = 'Invalid tool arguments';
    return err;
}

function translationToolError(err) {
    const status = err?.status === 400 ? 400 : err?.status === 404 ? 404 : 503;
    const message = status === 400 ? 'Invalid tool arguments'
        : status === 404 ? 'Media object not found' : 'Translated captions are unavailable';
    const out = new Error(message);
    out.status = status;
    out.mcpMessage = message;
    return out;
}

function createTranscriptTranslateTool({ transcript } = {}) {
    async function run(args, context = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid('Expected tool arguments');
        if (Object.keys(args).some((key) => key !== 'object_id' && key !== 'language')) throw invalid('Invalid tool arguments');
        const objectId = String(args.object_id || '');
        if (!OBJECT.test(objectId)) throw invalid('Expected a canonical media object ID');
        if (typeof args.language !== 'string' || !args.language.trim() || args.language.length > 35) {
            throw invalid('Expected a language tag like es or pt-BR');
        }
        if (!transcript || typeof transcript.translation !== 'function') {
            const err = new Error('Translated captions are unavailable');
            err.status = 503;
            err.mcpMessage = err.message;
            throw err;
        }
        const principal = { type: 'user', subject: context.actor, key: context.actor, staff: false };
        try {
            return await transcript.translation(objectId, args.language, principal, {
                authorization: context.authorization || null, viewer: null,
            });
        } catch (err) { throw translationToolError(err); }
    }
    return { name: 'media.transcript.translate',
        description: 'Read the stored translated caption track of one of your media objects in a target language tag (such as es or pt-BR), with the current access and source-plan checks of the transcripts API.',
        inputSchema, annotations, run };
}

module.exports = { createTranscriptTranslateTool, inputSchema };
