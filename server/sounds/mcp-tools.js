'use strict';
// Like the timeline tools, this surface only sees the caller's own Live broadcasts.
// An MCP argument never selects a tenant, a user or a higher visibility.
const db = require('../db/database');
const { SUBJECT } = require('../broadcasts/read');
const { limits } = require('../actor-limits');
const recipes = require('./recipe');
const sounds = require('./routes');

const fail = (status, mcpMessage) => { throw Object.assign(new Error(mcpMessage), { status, mcpMessage }); };
const missing = () => fail(404, 'Sound or recording not found');
const invalid = () => fail(400, 'Invalid sound arguments');
const key = /^[!-~]{1,200}$/;
const soundId = /^snd_[0-9A-HJKMNP-TV-Z]{26}$/;
const schema = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required });
const annotations = { destructiveHint: false, idempotentHint: true, openWorldHint: false };

function createSoundTools({ reads }) {
    const renderLimit = limits('media.sound.create', sounds.QUEUE);
    const readLimit = limits('media.sound.read');
    async function caller(ctx, write) {
        const actor = ctx?.actor;
        if (typeof actor !== 'string' || !SUBJECT.test(actor)) missing();
        if (write && ctx.delegated && ctx.scope !== 'write') fail(403, 'Write access required');
        // The limiter counts the verified person, not the MCP client's address.
        let allowed = false;
        await (write ? renderLimit : readLimit)({ person: { subject: actor } },
            { setHeader() {}, end() {} }, () => { allowed = true; });
        if (!allowed) fail(429, 'Too many sound requests');
        return actor;
    }

    async function check(actor, recipe) {
        for (const id of new Set(recipe.parts.map((p) => p.src))) {
            if (!await reads.get(actor, id)) missing();
        }
    }

    function tool(name, description, inputSchema, fn) {
        return { name: 'media.sound.' + name, description, inputSchema,
            annotations: { ...annotations, readOnlyHint: name === 'status' },
            async run(args, ctx) {
                if (!args || typeof args !== 'object' || Array.isArray(args)
                    || Object.keys(args).some((k) => !Object.hasOwn(inputSchema.properties, k))) invalid();
                try { return { sound: await fn(args, ctx) }; }
                catch (err) {
                    if (err.mcpMessage) throw err;
                    if (err.status === 404) missing();
                    if (err.status === 409) fail(409, 'Use a different idempotency key for a different edit');
                    if (err.status === 429) fail(429, 'Sound limit reached');
                    if (err instanceof recipes.SoundError) invalid();
                    fail(503, 'Sound service unavailable');
                }
            } };
    }
    return [
        tool('render', 'Make a private sound from moments of your own Live recordings. Repeat the same key for the same edit.',
            schema({ recipe: { type: 'object', description: 'media.sound-recipe@1: v=1 and parts with src, from_ms and to_ms' },
                title: { type: 'string', maxLength: 200 }, idempotency_key: { type: 'string', pattern: key.source } },
            ['recipe', 'idempotency_key']), async (args, ctx) => {
                const actor = await caller(ctx, true);
                if (typeof args.idempotency_key !== 'string' || !key.test(args.idempotency_key)
                    || (args.title !== undefined && (typeof args.title !== 'string' || args.title.length > 200))) invalid();
                const recipe = recipes.validate(args.recipe);
                await check(actor, recipe);
                const appRow = await db.getApp('live');
                if (!appRow || appRow.project_id) missing();
                const out = await sounds.createSound({ appId: 'live', appRow, headers: { 'x-ov-subject': actor } }, {
                    key: args.idempotency_key, title: (args.title || '').trim(), visibility: 'private', recipe,
                    checkBroadcasts: () => check(actor, recipe),
                });
                if (!out.replayed) require('../jobs/worker').kick();
                return sounds.view(out.sound);
            }),
        tool('status', 'Read the current state of your sound without starting another render.',
            schema({ sound_id: { type: 'string', pattern: soundId.source } }, ['sound_id']), async (args, ctx) => {
                const actor = await caller(ctx, false);
                if (typeof args.sound_id !== 'string' || !soundId.test(args.sound_id)) invalid();
                const sound = await db.get("SELECT * FROM media_sounds WHERE app_id = 'live' AND id = ? AND owner_subject = ?", [args.sound_id, actor]);
                if (!sound) missing();
                if (sound.status === 'active') await check(actor, await sounds.headRecipe(sound));
                return sounds.view(sound);
            }),
    ];
}
module.exports = { createSoundTools };
