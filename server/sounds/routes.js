/**
 * OpenVibe.Media — sounds (docs/sounds.md): a recipe over moments of Media objects, rendered on demand and cached.
 *
 *   POST /api/v2/:app/sounds                    { title?, visibility?, recipe } + Idempotency-Key (required)
 *                                               → 202 { sound, deduped } (the m4a playback render starts, or a cached one
 *                                               answers); the same key and body again → 200 + Idempotent-Replayed; the same
 *                                               key with another body → 409
 *   GET  /api/v2/:app/sounds/:snd               { sound }
 *   GET  /api/v2/:app/sounds/:snd/download?format=m4a|opus|mp3|wav|flac
 *                                               → 302 to a signed URL when that format is rendered, else 202 { job };
 *                                               every source is rechecked as at create (404 once one is not quotable)
 *   GET  /s/:snd                                → the sound's page (its player, length and cuts), for anyone who may hear it
 *                                               (a bearer credential, else the person the ov_token cookie signs in)
 *   GET  /s/:snd/audio                          → 302 to the playback render, rechecked on every read; 404 for anyone who
 *                                               may not hear it (the sound or any source private to someone else, a hidden or
 *                                               deleted source, a sandbox tenant). A sound whose source was re-cut or given new
 *                                               bytes since has no render of its new key yet: this read (and the status read)
 *                                               starts it, charged to the maker, and answers 503 + Retry-After meanwhile.
 *
 * Auth as the jobs API: the app key (with X-OV-User-Id, the caller acts for one of the app's users and quotes only what
 * that user may see), a Network token with the verb, or a project token. X-OV-Subject names the maker's user subject.
 * A sound made for an app's user is always owned by that person's Network subject (usr_…), the id their account's
 * export and erasure name: without X-OV-Subject it is resolved through Network (identity_legacy_map) before anything is
 * stored. An app whose user ids Network cannot map must send X-OV-Subject (400 media.sound.subject_required), a user with
 * no account cannot make one (422 media.sound.subject_unknown), and a failed lookup is 503 media.sound.identity_unavailable.
 * A sound is never more visible than its least visible source. Errors are RFC 9457 problems.
 */
'use strict';

const express = require('express');
const { http, ids } = require('openvibe-contracts');
const config = require('../config');
const db = require('../db/database');
const model = require('../objects/model');
const signing = require('../objects/signing');
const access = require('../timelines/access');
const queue = require('../jobs/queue');
const jobs = require('../jobs/sound-render');
const recipes = require('./recipe');
const ownerSubjects = require('../objects/owner-subject');
const { tenantAuth, tenantCors, namespaceGrant } = require('../auth');
const { limits } = require('../actor-limits');

const SOUND_ID = /^snd_[0-9A-HJKMNP-TV-Z]{26}$/;
const VISIBILITY_RANK = { private: 0, unlisted: 1, public: 2 };
const DAILY_MS = 4 * 3600 * 1000;
const DAILY_OWN_MS = 12 * 3600 * 1000;
const QUEUE = { minute: 10, hour: 200 };      // the jobs API's own limit: a render is an ffmpeg run

const transform = tenantAuth({ verb: 'transform', project: true });
const read = tenantAuth({ verb: 'read', project: true });

function problem(res, status, code, detail, extra) {
    return http.sendProblem(res, status, code, { detail, extra });
}
function sendError(res, err) {
    if (err instanceof recipes.SoundError || err instanceof queue.JobError) {
        if (err.retryAfterS) res.set('Retry-After', String(err.retryAfterS));
        return problem(res, err.status || 400, err.code, err.message, err.extra);
    }
    console.error('[Sounds] API error:', err.message);
    return problem(res, 500, 'media.sound.failed_request', 'The sound request failed');
}

/** Who makes the sound: X-OV-Subject (a user subject), else the app's user, else the caller. → { owner, userId } or null. */
function makerOf(req) {
    const raw = req.headers['x-ov-subject'];
    let subject = null;
    if (raw != null && raw !== '') {
        const parsed = ids.parseSubject(String(raw).trim());
        subject = parsed && parsed.type === 'user' ? parsed.id : ids.isSubjectId('user', String(raw).trim()) ? String(raw).trim() : undefined;
        if (subject === undefined) return null;
    }
    const userId = req.authType === 'user' ? req.userId : null;
    const owner = subject || (userId != null ? `app:${req.appId}:user:${userId}` : req.principal ? req.principal.sub : `app:${req.appId}`);
    return { owner, userId };
}
let resolver = null;
/**
 * The Network subject (usr_…) of this app's user, from identity_legacy_map. Throws a SoundError when there is none:
 * an app with no user-id space at Network, a user without an account, or Network unavailable (never read as "none").
 */
async function userSubject(appId, userId) {
    const system = Object.prototype.hasOwnProperty.call(ownerSubjects.SOURCE_SYSTEMS, appId) ? ownerSubjects.SOURCE_SYSTEMS[appId] : null;
    if (!system) throw new recipes.SoundError(400, 'media.sound.subject_required', "Name the maker in X-OV-Subject: this app's user ids have no OpenVibe account here");
    let got;
    try {
        if (!resolver) resolver = ownerSubjects.createResolver();
        got = await resolver.resolve(system, [String(userId)]);
    } catch (err) {
        console.warn('[Sounds] the maker could not be resolved:', err.message);
        const e = new recipes.SoundError(503, 'media.sound.identity_unavailable', "The maker's account could not be looked up; ask again");
        e.retryAfterS = 30;
        throw e;
    }
    const subject = got.get(String(userId));
    if (!ownerSubjects.isUserSubject(subject)) throw new recipes.SoundError(422, 'media.sound.subject_unknown', 'This user has no OpenVibe account to own a sound');
    return subject;
}

/** makerOf for a sound about to be stored: an app's user is their Network subject, never an app-local owner. */
async function storedMakerOf(req) {
    const maker = makerOf(req);
    if (!maker || ownerSubjects.isUserSubject(maker.owner) || maker.userId == null) return maker;
    return { ...maker, owner: await userSubject(req.appId, maker.userId) };
}

const ownsObject = (maker, obj) => (!!obj.owner_subject && obj.owner_subject === maker.owner)
    || (maker.userId != null && obj.owner_user_id != null && Number(obj.owner_user_id) === Number(maker.userId));
/** The sound's owner as a maker: the checks made for whoever is handed its audio, whatever they asked with. */
const ownerOf = (sound) => ({ owner: sound.owner_subject, userId: sound.owner_user_id });
/**
 * Was a source taken from the sound's owner since it was made? A person's sound (a usr_ owner) was refused every source
 * private to someone else at create, so such a source now was made private afterwards: its audio is handed out to
 * nobody, also not to the app key that asks for that person's sound. (A sound the app or a service made may quote the
 * app's private sources, as at create.)
 */
function ownerRefused(sound, objects) {
    if (!ownerSubjects.isUserSubject(sound.owner_subject)) return false;
    const owner = ownerOf(sound);
    return Object.values(objects).some((o) => o.visibility === 'private' && !ownsObject(owner, o));
}
const ownsSound = (req, maker, sound) => (req.authType !== 'user' && !req.headers['x-ov-subject']) || sound.owner_subject === maker.owner
    || (maker.userId != null && sound.owner_user_id != null && String(sound.owner_user_id) === String(maker.userId));

/**
 * The person a generic read (the objects and jobs APIs) acts for, as ownsSound reads the request: null for the app or a
 * service acting for nobody (it sees its namespace, a sound's renders and render jobs too), else { subject, userId } for
 * an app's user (X-OV-User-Id) or the person named in X-OV-Subject (subject null when malformed: it owns nothing by it).
 * A render and its job carry the maker's private draft (its title, sound id and every cut: source ids and offsets), so
 * such a caller sees them only when the sound is theirs (ownedBy).
 */
function personOf(req) {
    const named = req.headers['x-ov-subject'] != null && req.headers['x-ov-subject'] !== '';
    if (req.authType !== 'user' && !named) return null;
    const maker = named ? makerOf(req) : null;
    return { subject: maker ? maker.owner : null, userId: req.authType === 'user' ? req.userId : null };
}
/** Is this sound, or a render of it (owned as its sound is), the person's own? */
const ownedBy = (person, row) => (!!person.subject && row.owner_subject === person.subject)
    || (person.userId != null && row.owner_user_id != null && String(row.owner_user_id) === String(person.userId));

async function headRecipe(sound) {
    const v = await db.get('SELECT body FROM media_sound_versions WHERE sound_id = ? AND version = ?', [sound.id, sound.head_version]);
    return typeof v.body === 'string' ? JSON.parse(v.body) : v.body;
}

/** The playback render of the sound's head version as its sources are now: { recipe, key, row, object } (row/object may be null). */
async function playback(sound) {
    const recipe = await headRecipe(sound);
    const { generations, unavailable } = await jobs.loadSources(sound.app_id, recipe);
    if (unavailable.length) return { recipe, key: null, row: null, object: null };
    const key = recipes.renderKey(recipe, generations, recipes.PLAYBACK_FORMAT);
    const row = await db.get('SELECT * FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?',
        [sound.app_id, sound.owner_subject, key, recipes.PLAYBACK_FORMAT]);
    const object = row && row.object_id ? await model.getObject(row.object_id) : null;
    return { recipe, key, row, object: object && object.lifecycle_status === 'ready' ? object : null };
}

/**
 * The sound as an answer. `refusal` is why its playback render could not be started just now (ensurePlayback: the
 * maker's day is used up, the tenant's queue is full): then it is `failed` with that code, not `rendering` with no job.
 */
async function view(sound, { refusal = null } = {}) {
    const { recipe, row, object } = await playback(sound);
    const { duration_ms: durationMs, cuts, moments } = recipes.timeline(recipe);
    const job = row && row.job_id ? await queue.get(row.job_id) : null;
    const failed = (job && ['failed', 'cancelled'].includes(job.status)) || (!object && !job && refusal);
    const status = sound.status !== 'active' ? sound.status : object ? 'ready' : failed ? 'failed' : 'rendering';
    const sandbox = await db.isSandboxTenant(sound.app_id);
    return {
        id: sound.id, version: sound.head_version, title: sound.title, visibility: sound.visibility, status,
        duration_ms: durationMs, cuts, moments, job_id: row ? row.job_id : null,
        ...(status === 'failed' ? { error_code: job ? job.error_code || null : refusal.code } : {}),
        url: sandbox ? null : `${config.publicUrl}/s/${sound.id}`,
        audio_url: sandbox ? null : `${config.publicUrl}/s/${sound.id}/audio`,
        media_id: object ? object.id : null,
        created_at: sound.created_at,
    };
}

const makerLock = jobs.makerLock;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** The first job id (mjob_<ULID>) that can have been made at or after this time: its ULID's 10 time characters. */
function firstJobIdAt(ms) {
    let t = Math.max(0, Math.floor(ms));
    let out = '';
    for (let i = 0; i < 10; i++) { out = CROCKFORD[t % 32] + out; t = Math.floor(t / 32); }
    return `mjob_${out}`;
}

/**
 * Audio this maker asked to be rendered today (UTC), against the day's allowance: throws 429 media.sound.daily_limit past
 * it. Every render job started today counts its recipe's length, whether it finished, failed or was cancelled, so asking
 * again after a failure is charged again; a cached render or a running job that answers a request starts no job and costs
 * nothing. Called by ensureRender just before it starts a job, inside the caller's transaction.
 */
async function checkDaily(appId, owner, addMs, allOwn) {
    // The maker's lock (the one a create takes): two requests at once, a create and a download or two downloads, would
    // both read the same allowance left and both start a render.
    await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [makerLock(appId, owner)]);
    const now = new Date();
    const midnightMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const used = Number((await db.get(`SELECT COALESCE(SUM(r.duration_ms), 0) AS n FROM media_jobs j
            JOIN media_sounds s ON s.id = (j.params::jsonb ->> 'sound_id') AND s.app_id = j.app_id
            JOIN media_sound_renders r ON r.app_id = j.app_id AND r.owner_subject = s.owner_subject
             AND r.render_key = (j.params::jsonb ->> 'render_key') AND r.format = (j.params::jsonb ->> 'format')
           WHERE j.app_id = ? AND j.job_type = ? AND j.id >= ? AND j.created_at >= ? AND s.owner_subject = ?`,
    [appId, jobs.TYPE, firstJobIdAt(midnightMs), `${now.toISOString().slice(0, 10)} 00:00:00`, owner])).n);
    const allowance = allOwn ? DAILY_OWN_MS : DAILY_MS;
    if (used + addMs <= allowance) return;
    const midnight = new Date(midnightMs + 24 * 3600 * 1000);
    const err = new recipes.SoundError(429, 'media.sound.daily_limit', `At most ${allowance / 3600000} hours of sound are rendered per day`);
    err.retryAfterS = Math.ceil((midnight - now) / 1000);
    err.extra = { retry_after: midnight.toISOString() };
    throw err;
}

/**
 * May this caller quote these sources (each loaded and ready, by id)? → null, or the refusal { status, code, detail }.
 * Rechecked on every create and every download: a source made private, hidden or quarantined since the sound was made
 * stops its audio from being handed out again, as the public /s/:snd/audio answer does.
 */
async function sourcesRefused(req, maker, objects) {
    for (const obj of Object.values(objects)) {
        const mine = ownsObject(maker, obj);
        if (!access.safe(obj) || (obj.visibility === 'private' && (req.authType === 'user' || req.headers['x-ov-subject']) && !mine)) {
            return { status: 404, code: 'media.object.not_found', detail: `No such object in this namespace: ${obj.id}` };
        }
        const g = await namespaceGrant(req, 'read', obj.namespace);
        if (!g.allowed) return { status: 403, code: g.code, detail: g.reason };
    }
    return null;
}

/**
 * The recipe's sources as this caller may quote them now → { objects, generations, effective, allOwn }, or a SoundError
 * (a missing or refused source, or a sound too long for someone else's sources). Asked before the create's transaction
 * for a quick answer, and again inside it with the source rows locked (FOR SHARE) before anything is stored: a source
 * made private, hidden or deleted in between is seen there, or its change waits for the sound's inputs to commit and
 * then lowers or deletes the sound through trigger 0055.
 */
async function quote(req, maker, recipe, visibility, { lock = false } = {}) {
    if (lock) {
        const srcs = [...new Set(recipe.parts.map((p) => p.src))].sort();
        await db.all(`SELECT id FROM media_objects WHERE id IN (${srcs.map(() => '?').join(', ')}) ORDER BY id FOR SHARE`, srcs);
    }
    const { objects, generations, unavailable } = await jobs.loadSources(req.appId, recipe);
    if (unavailable.length) throw new recipes.SoundError(404, 'media.object.not_found', `No such object in this namespace: ${unavailable[0]}`);
    const refused = await sourcesRefused(req, maker, objects);
    if (refused) throw new recipes.SoundError(refused.status, refused.code, refused.detail);
    let effective = visibility;
    for (const obj of Object.values(objects)) {
        if (VISIBILITY_RANK[obj.visibility] < VISIBILITY_RANK[effective]) effective = obj.visibility;
    }
    const allOwn = Object.values(objects).every((o) => ownsObject(maker, o));
    if (recipes.timeline(recipe).duration_ms > recipes.MAX_OUTPUT_MS && !allOwn) {
        throw new recipes.SoundError(422, 'media.sound.too_long', `A sound is at most ${recipes.MAX_OUTPUT_MS / 60000} minutes, or 4 hours when every source is your own`);
    }
    return { objects, generations, effective, allOwn };
}

/**
 * Is this object a sound's render that the caller may not be handed now (GET /api/v2/:app/objects/:id/download)? The
 * same checks as the sounds download: the caller owns the sound (loadSound's ownsSound: an app acting for another
 * X-OV-Subject is not handed a private sound by its render's id), and every source it was rendered from is ready and
 * may still be quoted by the caller. A render with no source left to check is refused. → boolean; a failed lookup
 * throws (never read as allowed).
 */
async function renderRefused(req, obj) {
    if (!require('../jobs/derive').isSoundRender(obj)) return false;
    const maker = makerOf(req);
    if (!maker) return true;
    const got = await renderSources(obj);
    return !got || !ownsSound(req, maker, got.sound) || !!await sourcesRefused(req, maker, got.objects);
}

/**
 * A render's sound and sources, when its bytes may still be handed to anyone: its sound is active, and every source it
 * was rendered from is ready, in its tenant, not hidden, quarantined or held for review, and not taken from the sound's
 * owner since (ownerRefused). For a listener (a link /s/:snd/audio signed for someone else than the maker) also what
 * hearer() asks: the sound and every source are not private, so a listener's saved link stops once the maker makes the
 * sound or their own source private. `soundId` is the sound a listener's link was handed out for: the render cache
 * answers every sound of one maker with the same edit by one render, whose own sound (render_of_sound) is the first of
 * them, maybe private while the one asked for is public. That sound is checked then, once it is shown to be one this
 * render plays (the same maker, the same edit). → { sound, objects } or null. A failed lookup throws (never read as allowed).
 */
async function renderSources(obj, { listener = false, soundId = null } = {}) {
    const ownId = obj.render_of_sound || model.parseJson(obj.metadata, {}).sound_id;
    const id = soundId || ownId;
    const sound = id ? await db.get('SELECT * FROM media_sounds WHERE id = ? AND app_id = ?', [String(id), obj.app_id]) : null;
    if (!sound || sound.status !== 'active') return null;
    if (soundId && String(soundId) !== String(ownId) && !await playsRender(sound, obj, ownId)) return null;
    const rels = await db.all("SELECT to_object_id FROM media_relationships WHERE from_object_id = ? AND relation = 'derived_from'", [obj.id]);
    if (!rels.length) return null;
    const objects = {};
    for (const r of rels) {
        const src = await model.getObject(r.to_object_id);
        if (!src || src.app_id !== obj.app_id || src.lifecycle_status !== 'ready' || !access.safe(src)) return null;
        objects[src.id] = src;
    }
    if (ownerRefused(sound, objects)) return null;
    if (listener && (sound.visibility === 'private' || Object.values(objects).some((o) => o.visibility === 'private')
        || await db.isSandboxTenant(sound.app_id))) return null;
    return { sound, objects };
}

/**
 * Is this render one the sound plays: made for the same maker from the same edit (its own sound's version has the same
 * body hash as this sound's head)? A render cached for one sound answers the maker's other sounds of that edit.
 */
async function playsRender(sound, obj, ownId) {
    if (!ownId || !obj.owner_subject || obj.owner_subject !== sound.owner_subject) return false;
    const md = model.parseJson(obj.metadata, {});
    const made = await db.get('SELECT body_hash FROM media_sound_versions WHERE sound_id = ? AND version = ?', [String(ownId), Number(md.sound_version) || 1]);
    const head = await db.get('SELECT body_hash FROM media_sound_versions WHERE sound_id = ? AND version = ?', [sound.id, sound.head_version]);
    return !!made && !!head && made.body_hash === head.body_hash;
}

/**
 * May this object's bytes be served to the holder of a signed link (GET /o/:id)? Every object but a sound's render may;
 * a render only while renderSources allows it, so a link handed out before a source was made private, hidden,
 * quarantined or deleted stops at once, not when it expires. `listener`: the link is a listener's ('hear' signature),
 * checked as a listener of the sound it names (`soundId`), not as the maker.
 */
async function renderServable(obj, { listener = false, soundId = null } = {}) {
    if (!require('../jobs/derive').isSoundRender(obj)) return true;
    if (listener && !soundId) return false;
    return !!await renderSources(obj, { listener, soundId: listener ? soundId : null });
}

/**
 * The playback render of the sound's head as its sources are now, started when nobody has asked for it yet: a source
 * re-cut or given new bytes since the sound was made is another render key, with no cache row and no job. Charged to the
 * maker under their lock, as any render (two listeners at once start one job). A render that failed or was cancelled is
 * not started again from here (a listener would spend the maker's day on it): the maker asks again by a download.
 * → { started, refusal }: refusal is the SoundError/JobError that kept it from starting (the day used up, a full queue).
 */
async function ensurePlayback(sound) {
    if (sound.status !== 'active') return { started: false, refusal: null };
    const recipe = await headRecipe(sound);
    const { objects, generations, unavailable } = await jobs.loadSources(sound.app_id, recipe);
    if (unavailable.length) return { started: false, refusal: null };
    // A source hidden, quarantined or held for review (or taken from the maker since) is served to nobody: a render of
    // it would be charged to the maker's day and never played. Nothing is started; the status says why.
    if (ownerRefused(sound, objects) || !Object.values(objects).every((o) => access.safe(o))) {
        return { started: false, refusal: new recipes.SoundError(404, 'media.sound.source_unavailable', 'A source of this sound may not be heard now') };
    }
    const key = recipes.renderKey(recipe, generations, recipes.PLAYBACK_FORMAT);
    const allOwn = Object.values(objects).every((o) => ownsObject(ownerOf(sound), o));
    try {
        const out = await db.getDb().tx(async () => {
            await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [makerLock(sound.app_id, sound.owner_subject)]);
            const row = await db.get('SELECT * FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?',
                [sound.app_id, sound.owner_subject, key, recipes.PLAYBACK_FORMAT]);
            if (row) {
                const obj = row.object_id ? await model.getObject(row.object_id) : null;
                if (obj && obj.lifecycle_status === 'ready') return { started: false };
                const job = row.job_id ? await queue.get(row.job_id) : null;
                // Running, or failed: nothing to start. A render whose job finished and whose object is gone (or whose job
                // was pruned) is made again.
                if (job && (queue.ACTIVE.includes(job.status) || ['failed', 'cancelled'].includes(job.status))) return { started: false };
            }
            const r = await jobs.ensureRender({ appId: sound.app_id, owner: sound.owner_subject, ownerUserId: sound.owner_user_id, soundId: sound.id,
                version: sound.head_version, recipe, key, format: recipes.PLAYBACK_FORMAT, createdBy: sound.owner_subject,
                charge: () => checkDaily(sound.app_id, sound.owner_subject, recipes.timeline(recipe).duration_ms, allOwn) });
            return { started: !r.deduped };
        });
        if (out.started) require('../jobs/worker').kick();
        return { started: out.started, refusal: null };
    } catch (err) {
        if (err instanceof recipes.SoundError || err instanceof queue.JobError) return { started: false, refusal: err };
        throw err;
    }
}

/** view() once the playback render of the sound as it is now is made or being made (ensurePlayback). */
async function viewNow(sound) {
    const { refusal } = await ensurePlayback(sound);
    return await view(sound, { refusal });
}

async function loadSound(req, res, maker) {
    const id = String(req.params.snd || '');
    const sound = SOUND_ID.test(id) ? await db.get('SELECT * FROM media_sounds WHERE id = ? AND app_id = ?', [id, req.appId]) : null;
    if (!sound || !ownsSound(req, maker, sound)) { problem(res, 404, 'media.sound.not_found', 'No such sound'); return null; }
    return sound;
}

const router = express.Router({ mergeParams: true });
router.use(tenantCors);

router.post('/', transform, limits('media.sound.create', QUEUE), async (req, res) => {
    try {
        if (!makerOf(req)) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const key = req.headers['idempotency-key'];
        if (!key || !/^[\x21-\x7e]{1,200}$/.test(String(key))) return problem(res, 400, 'media.sound.idempotency_key_required', 'Send an Idempotency-Key of 1-200 visible ASCII characters');
        const maker = await storedMakerOf(req);
        const b = req.body || {};
        const title = b.title == null ? '' : String(b.title).trim().slice(0, 200);
        const visibility = b.visibility == null ? 'private' : String(b.visibility);
        if (!(visibility in VISIBILITY_RANK)) return problem(res, 400, 'media.sound.invalid', 'visibility is public, unlisted or private');
        const recipe = recipes.validate(b.recipe);
        await quote(req, maker, recipe, visibility);
        const { duration_ms: durationMs } = recipes.timeline(recipe);
        const hash = recipes.bodyHash({ title, visibility, recipe });
        const out = await db.getDb().tx(async () => {
            await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [makerLock(req.appId, maker.owner)]);
            const prior = await db.get('SELECT * FROM media_sounds WHERE app_id = ? AND owner_subject = ? AND idempotency_key = ?', [req.appId, maker.owner, String(key)]);
            if (prior) {
                if (prior.request_hash !== hash) throw new recipes.SoundError(409, 'media.sound.idempotency_conflict', 'This Idempotency-Key was used for a different sound');
                return { sound: prior, replayed: true };
            }
            // The sources again, as they are now and locked until the inputs below are stored.
            const { objects, generations, effective, allOwn } = await quote(req, maker, recipe, visibility, { lock: true });
            const renderKey = recipes.renderKey(recipe, generations, recipes.PLAYBACK_FORMAT);
            const id = `snd_${ids.ulid()}`;
            await db.run(`INSERT INTO media_sounds (id, app_id, namespace, owner_subject, owner_user_id, title, visibility, idempotency_key, request_hash)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, req.appId, db.rootNamespace(req.appRow), maker.owner, maker.userId == null ? null : String(maker.userId), title, effective, String(key), hash]);
            await db.run('INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, 1, ?, ?, ?)',
                [id, JSON.stringify(recipe), recipes.bodyHash(recipe), maker.owner]);
            for (const p of recipe.parts) {
                await db.run('INSERT INTO media_sound_inputs (sound_id, version, object_id, source_owner_subject, from_ms, to_ms) VALUES (?, 1, ?, ?, ?, ?)',
                    [id, p.src, objects[p.src].owner_subject || null, p.from_ms, p.to_ms]);
            }
            const r = await jobs.ensureRender({ appId: req.appId, owner: maker.owner, ownerUserId: maker.userId, soundId: id, version: 1, recipe,
                key: renderKey, format: recipes.PLAYBACK_FORMAT, createdBy: maker.owner,
                charge: () => checkDaily(req.appId, maker.owner, durationMs, allOwn) });
            return { sound: await db.get('SELECT * FROM media_sounds WHERE id = ?', [id]), deduped: r.deduped };
        });
        if (out.replayed) return res.set('Idempotent-Replayed', 'true').status(200).json({ sound: await viewNow(out.sound) });
        require('../jobs/worker').kick();
        res.status(202).json({ sound: await view(out.sound), deduped: !!out.deduped });
    } catch (err) { sendError(res, err); }
});

router.get('/:snd', read, limits('media.sound.read'), async (req, res) => {
    try {
        const maker = makerOf(req);
        if (!maker) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const sound = await loadSound(req, res, maker);
        if (sound) res.json({ sound: await viewNow(sound) });
    } catch (err) { sendError(res, err); }
});

router.get('/:snd/download', transform, limits('media.sound.download', QUEUE), async (req, res) => {
    try {
        const maker = makerOf(req);
        if (!maker) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const sound = await loadSound(req, res, maker);
        if (!sound) return;
        const format = String(req.query.format || recipes.PLAYBACK_FORMAT);
        if (!recipes.FORMATS[format]) return problem(res, 400, 'media.sound.invalid', `format is one of ${Object.keys(recipes.FORMATS).join(', ')}`);
        if (sound.status !== 'active') return problem(res, 404, 'media.sound.not_found', 'No such sound');
        const recipe = await headRecipe(sound);
        const { objects, generations, unavailable } = await jobs.loadSources(sound.app_id, recipe);
        if (unavailable.length || ownerRefused(sound, objects) || await sourcesRefused(req, maker, objects)) return problem(res, 404, 'media.sound.not_found', 'No such sound');
        const key = recipes.renderKey(recipe, generations, format);
        const allOwn = Object.values(objects).every((o) => ownsObject(maker, o));
        const out = await db.getDb().tx(async () => {
            const row = await db.get('SELECT * FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?', [sound.app_id, sound.owner_subject, key, format]);
            const obj = row && row.object_id ? await model.getObject(row.object_id) : null;
            if (obj && obj.lifecycle_status === 'ready') {
                await db.run('UPDATE media_sound_renders SET last_read_at = ov_now() WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?', [sound.app_id, sound.owner_subject, key, format]);
                return { object: obj };
            }
            return await jobs.ensureRender({ appId: sound.app_id, owner: sound.owner_subject, ownerUserId: sound.owner_user_id, soundId: sound.id,
                version: sound.head_version, recipe, key, format, createdBy: maker.owner,
                charge: () => checkDaily(sound.app_id, sound.owner_subject, recipes.timeline(recipe).duration_ms, allOwn) });
        });
        if (out.object) return res.redirect(302, signing.signedDownloadUrl(out.object.id).url);
        require('../jobs/worker').kick();
        res.status(202).json({ job: queue.jobPublic(out.job), deduped: !!out.deduped });
    } catch (err) { sendError(res, err); }
});

// ── Public: the playback render, for anyone who may hear it ──

const publicRouter = express.Router();

/** The ov_token cookie of the visitor signed in to this site (index.js parses cookies; read here too when it did not). */
function cookieToken(req) {
    if (req.cookies) return req.cookies.ov_token || null;
    for (const part of String(req.headers.cookie || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === 'ov_token') { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; } }
    }
    return null;
}

/**
 * The caller of a public sound route: a bearer credential (access.authenticate), else the person signed in to this site
 * by the ov_token cookie (a browser opening the page and its player sends no bearer), else anonymous. A cookie that does
 * not verify is a visitor who is not signed in: anonymous, never refused, never anyone.
 */
async function publicPrincipal(req) {
    if (req.get('Authorization')) return await access.authenticate(req);
    const token = cookieToken(req);
    if (!token) return { type: 'anonymous' };
    const user = await require('../auth').viewerOf(token).catch(() => null);
    return user && ownerSubjects.isUserSubject(user.subject) ? { type: 'user', subject: user.subject, key: user.subject } : { type: 'anonymous' };
}

/**
 * Who hears this sound now: the principal (anonymous, a person, a service) when the sound is active, not in a sandbox,
 * not private to someone else, and every source of its head may be read by them (access.allow: ready, not hidden or
 * held, not private to someone else) → { principal, maker }, or null for the same 404 as a missing id.
 */
async function hearer(req, sound) {
    if (!sound || sound.status !== 'active' || await db.isSandboxTenant(sound.app_id)) return null;
    let principal;
    try { principal = await publicPrincipal(req); } catch { return null; }
    const maker = principal.type === 'user' && principal.subject === sound.owner_subject;
    if (sound.visibility === 'private' && !maker) return null;
    const recipe = await headRecipe(sound);
    for (const src of new Set(recipe.parts.map((p) => p.src))) {
        const obj = await model.getObject(src);
        if (!obj || obj.app_id !== sound.app_id || !await access.allow({ object: obj, principal })) return null;
    }
    return { principal, maker };
}
const publicSound = async (req) => {
    const id = String(req.params.snd || '');
    return SOUND_ID.test(id) ? await db.get('SELECT * FROM media_sounds WHERE id = ?', [id]) : null;
};

publicRouter.get('/s/:snd/audio', limits('media.sound.audio', { minute: 120, hour: 2400 }), async (req, res) => {
    if (require('../drill').refuseBytes(res)) return;
    const missing = () => res.status(404).set('Cache-Control', 'private, no-store').json({ error: 'Not found' });
    try {
        const sound = await publicSound(req);
        const who = await hearer(req, sound);
        if (!who) return missing();
        let { key, object } = await playback(sound);
        if (!object) {
            // No render of the sound as it is now: start it (a source re-cut since), or say why it cannot be.
            const { refusal } = await ensurePlayback(sound);
            ({ key, object } = await playback(sound));
            if (!object && refusal) {
                return res.status(503).set('Retry-After', String(refusal.retryAfterS || 60)).set('Cache-Control', 'no-store')
                    .json({ error: 'The sound cannot be made now', code: refusal.code });
            }
            if (!object) {
                const row = key ? await db.get('SELECT job_id FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?',
                    [sound.app_id, sound.owner_subject, key, recipes.PLAYBACK_FORMAT]) : null;
                const job = row && row.job_id ? await queue.get(row.job_id) : null;
                if (!job || !queue.ACTIVE.includes(job.status)) {
                    // Failed (or its sources not ready): asking again in 5 s changes nothing, so no Retry-After.
                    return res.status(503).set('Cache-Control', 'no-store').json({ error: 'The sound could not be made', code: 'media.sound.failed' });
                }
                return res.status(503).set('Retry-After', '5').set('Cache-Control', 'no-store').json({ error: 'The sound is still being made', code: 'media.sound.rendering' });
            }
        }
        await db.run('UPDATE media_sound_renders SET last_read_at = ov_now() WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?',
            [sound.app_id, sound.owner_subject, key, recipes.PLAYBACK_FORMAT]);
        // The maker's link is theirs (a 'get' signature); anyone else's is a listener's of this sound, served by /o/:id
        // only while a listener may still hear this sound (not the render's first sound, maybe another of the maker's).
        const link = who.maker ? signing.signedDownloadUrl(object.id, 300) : signing.signedHearUrl(object.id, sound.id, 300);
        res.set('Cache-Control', 'private, no-store').redirect(302, link.url);
    } catch (err) {
        console.error('[Sounds] audio:', err.message);
        missing();
    }
});

const clock = (ms) => { const s = Math.round(ms / 100) / 10; return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`; };

/** The page the sound's `url` names: its player and its cuts, for whoever may hear it (the same check as its audio). */
publicRouter.get('/s/:snd', limits('media.sound.page', { minute: 120, hour: 2400 }), async (req, res) => {
    const missing = () => res.status(404).set('Cache-Control', 'private, no-store').type('html').send(require('../public/not-found-page').renderNotFound());
    try {
        const sound = await publicSound(req);
        if (!await hearer(req, sound)) return missing();
        const { duration_ms: durationMs, cuts, moments } = recipes.timeline(await headRecipe(sound));
        const pageFrame = require('../public/page-frame');
        const { esc } = pageFrame;
        const title = sound.title || 'A sound';
        const cutItems = cuts.map((c) => `<li>${esc(clock(c.at_ms))}: ${esc(c.kind === 'gap' ? 'a gap' : c.kind === 'crossfade' ? 'a crossfade' : 'a cut')}</li>`).join('');
        res.set('Cache-Control', 'private, no-store').type('html').send(pageFrame.page({
            seo: { title: `${title} — ${pageFrame.SITE_NAME}`, description: `A sound made from ${moments.length} moment${moments.length === 1 ? '' : 's'}`,
                canonical: `${config.publicUrl}/s/${sound.id}`, robots: sound.visibility === 'public' ? 'index, follow' : 'noindex, nofollow', ogType: 'music.song' },
            body: `
  <h1>${esc(title)}</h1>
  <audio controls preload="none" src="${esc(`${config.publicUrl}/s/${sound.id}/audio`)}"></audio>
  <p class="note">${esc(clock(durationMs))} long, made on OpenVibe from ${moments.length} moment${moments.length === 1 ? '' : 's'}.</p>
  ${cuts.length ? `<h2>Cuts</h2><ul>${cutItems}</ul>` : '<p class="note">One moment, no cuts.</p>'}`,
            footer: { variant: 'compact' },
        }));
    } catch (err) {
        console.error('[Sounds] page:', err.message);
        missing();
    }
});

module.exports = router;
module.exports.publicRouter = publicRouter;
module.exports.view = view;
module.exports.renderRefused = renderRefused;
module.exports.renderServable = renderServable;
module.exports.personOf = personOf;
module.exports.ownedBy = ownedBy;
