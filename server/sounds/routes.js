/**
 * OpenVibe.Media — sounds (docs/sounds.md): a recipe over moments of Media objects, rendered on demand and cached.
 *
 *   POST /api/v2/:app/sounds                    { title?, visibility?, recipe } + Idempotency-Key (required)
 *                                               → 202 { sound, deduped } (the m4a playback render starts, or a cached one
 *                                               answers); the same key and body again → 200 + Idempotent-Replayed; the same
 *                                               key with another body → 409
 *   GET  /api/v2/:app/sounds?made_from=me       { sounds }: the sounds that quote the caller's own objects, with only
 *                                               the caller's moments (never who made them; a private sound's title hidden)
 *   GET  /api/v2/:app/sounds/:snd               { sound }
 *   PATCH /api/v2/:app/sounds/:snd              { title?, visibility?, recipe?, version? } → 200 { sound, changed }: a new
 *                                               recipe is a new version (the same recipe again is none); `version` is
 *                                               the head it was edited from (409 when another edit came first)
 *   DELETE /api/v2/:app/sounds/:snd             → 204; the sound stays deleted (a restored source never brings it back)
 *   GET  /api/v2/:app/sounds/:snd/versions      { versions }: every recipe, newest first
 *   POST /api/v2/:app/sounds/:snd/withdraw      { reason? } → 200: the owner of a quoted object takes the sound back
 *   GET  /api/v2/:app/sounds/:snd/download?format=m4a|opus|mp3|wav|flac
 *                                               → 302 to a signed URL when that format is rendered, else 202 { job }
 *   GET  /s/:snd                                → the sound's page (its player, length and cuts), for anyone who may hear it
 *                                               (a bearer credential, else the person the ov_token cookie signs in)
 *   GET  /s/:snd/audio                          → 302 to the playback render, rechecked on every read; 404 for anyone who
 *                                               may not hear it (the sound or any source private to someone else, a hidden or
 *                                               deleted source, a sandbox tenant). Anyone but the maker gets a listener's
 *                                               link (signing.signedHearUrl), bound to this sound and checked as a listener's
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
const remove = tenantAuth({ verb: 'delete', project: true });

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

/** The app-local owner (app:<app>:user:<id>) makerOf names an app's user by when no X-OV-Subject is sent, else null. */
const appLocalOwner = (req, maker) => (maker && maker.userId != null && maker.owner === `app:${req.appId}:user:${maker.userId}` ? maker.owner : null);

/**
 * The maker as the sound stores them, for a caller loadSound found to be the sound's own maker: an app's user (no
 * X-OV-Subject) is named app-locally by makerOf, but the sound was stored under the Network subject create resolved for
 * that same user id (storedMakerOf), whose own objects may carry that subject alone. Quoting is asked as that subject
 * then, as at create, never as the app-local name (which owns none of them). Any other caller is asked as they are.
 */
function soundMakerOf(req, maker, sound) {
    if (!appLocalOwner(req, maker) || !sound || sound.owner_user_id == null || String(sound.owner_user_id) !== String(maker.userId)) return maker;
    return ownerSubjects.isUserSubject(sound.owner_subject) ? { ...maker, owner: sound.owner_subject } : maker;
}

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

const ownsObject = (maker, obj) => (!!obj.owner_subject && obj.owner_subject === maker.owner)
    || (maker.userId != null && obj.owner_user_id != null && Number(obj.owner_user_id) === Number(maker.userId));
const ownsSound = (req, maker, sound) => (req.authType !== 'user' && !req.headers['x-ov-subject']) || sound.owner_subject === maker.owner
    || (maker.userId != null && sound.owner_user_id != null && String(sound.owner_user_id) === String(maker.userId));

async function headRecipe(sound) {
    const v = await db.get('SELECT body FROM media_sound_versions WHERE sound_id = ? AND version = ?', [sound.id, sound.head_version]);
    return typeof v.body === 'string' ? JSON.parse(v.body) : v.body;
}

/** The playback render of the sound's head version as its sources are now: { recipe, key, row, object } (row/object may be null). */
async function playback(sound) {
    const recipe = await headRecipe(sound);
    const { objects, generations, unavailable } = await jobs.loadSources(sound.app_id, recipe);
    if (unavailable.length) return { recipe, key: null, row: null, object: null };
    const key = recipes.renderKey(recipe, generations, recipes.PLAYBACK_FORMAT);
    const row = await db.get('SELECT * FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?',
        [sound.app_id, sound.owner_subject, key, recipes.PLAYBACK_FORMAT]);
    const object = await jobs.cachedObject(row);
    return { recipe, key, row, object: object && object.lifecycle_status === 'ready' ? object : null, stored: object, objects, generations };
}

/** The sound as its maker sees it. `refused` (headRefusal): a source the maker may no longer quote, so it is `failed`, no file. */
async function view(sound, { refused = null } = {}) {
    const pb = await playback(sound);
    const { recipe, row } = pb;
    const object = refused ? null : pb.object;
    const { duration_ms: durationMs, cuts, moments } = recipes.timeline(recipe);
    const job = row && row.job_id ? await queue.get(row.job_id) : null;
    const status = sound.status !== 'active' ? sound.status : refused ? 'failed' : object ? 'ready' : job && ['failed', 'cancelled'].includes(job.status) ? 'failed' : 'rendering';
    const sandbox = await db.isSandboxTenant(sound.app_id);
    return {
        id: sound.id, version: sound.head_version, title: sound.title, visibility: sound.visibility, status,
        duration_ms: durationMs, cuts, moments, job_id: row ? row.job_id : null,
        ...(status === 'failed' && refused ? { error_code: refused.code } : status === 'failed' && job ? { error_code: job.error_code || null } : {}),
        ...(status === 'withdrawn' ? { withdrawn_reason: sound.withdrawn_reason || null } : {}),
        url: sandbox ? null : `${config.publicUrl}/s/${sound.id}`,
        audio_url: sandbox ? null : `${config.publicUrl}/s/${sound.id}/audio`,
        media_id: object ? object.id : null,
        created_at: sound.created_at,
    };
}

/**
 * Audio encoded today (UTC) for this maker, against the day's allowance: throws 429 media.sound.daily_limit past it.
 * Summed from the encode ledger (media_sound_encodes, one row per encode started), so the same edit encoded again
 * counts again. In the caller's transaction, under a lock on the maker: two encodes at once are summed one after the other.
 */
async function checkDaily(appId, owner, addMs, allOwn) {
    await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.sounds.daily:${appId}:${owner}`]);
    const now = new Date();
    const used = Number((await db.get(`SELECT COALESCE(SUM(duration_ms), 0) AS n FROM media_sound_encodes
        WHERE app_id = ? AND owner_subject = ? AND created_at >= ?`,
    [appId, owner, `${now.toISOString().slice(0, 10)} 00:00:00`])).n);
    const allowance = allOwn ? DAILY_OWN_MS : DAILY_MS;
    if (used + addMs <= allowance) return;
    const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    const err = new recipes.SoundError(429, 'media.sound.daily_limit', `At most ${allowance / 3600000} hours of sound are rendered per day`);
    err.retryAfterS = Math.ceil((midnight - now) / 1000);
    err.extra = { retry_after: midnight.toISOString() };
    throw err;
}

async function loadSound(req, res, maker) {
    const id = String(req.params.snd || '');
    const sound = SOUND_ID.test(id) ? await db.get('SELECT * FROM media_sounds WHERE id = ? AND app_id = ?', [id, req.appId]) : null;
    if (!sound || !ownsSound(req, maker, sound)) { problem(res, 404, 'media.sound.not_found', 'No such sound'); return null; }
    return sound;
}

const missingSource = (id) => new recipes.SoundError(404, 'media.object.not_found', `No such object in this namespace: ${id}`);
const quotesSound = () => new recipes.SoundError(422, 'media.sound.source_is_sound', 'A sound quotes recordings, not another sound\'s render: quote the moments it was made from');

/**
 * May this maker quote these (ready) sources now? Throws the problem when not: a hidden source, one private to someone
 * else, or a namespace the caller may not read. Asked when a sound is made or edited, and again on each download and
 * read of it, so a source made private or hidden afterwards is neither handed out nor encoded again.
 */
async function mayQuote(req, maker, objects) {
    for (const obj of Object.values(objects)) {
        if (!access.safe(obj) || (obj.visibility === 'private' && (req.authType === 'user' || req.headers['x-ov-subject']) && !ownsObject(maker, obj))) throw missingSource(obj.id);
        const g = await namespaceGrant(req, 'read', obj.namespace);
        if (!g.allowed) throw new recipes.SoundError(403, g.code, g.reason);
    }
}

/**
 * The problem that refuses the maker the head version's sources now (mayQuote, or a source that is another sound's
 * render), or null. Missing sources are not asked.
 */
async function headRefusal(req, maker, sound) {
    const { objects, renders } = await jobs.loadSources(sound.app_id, await headRecipe(sound));
    if (Object.keys(renders).length) return quotesSound();
    try { await mayQuote(req, maker, objects); } catch (err) {
        if (err instanceof recipes.SoundError) return err;
        throw err;
    }
    return null;
}

const renderLineage = jobs.renderLineage;

/**
 * The render's sources while it may still be handed out by anyone, else null: its sound is active (not deleted, not
 * taken back), the render itself is ready (unless it is `self`, the object asked about: a restore asks of a deleted
 * one), and every source is ready, in its tenant, not hidden and not itself a sound's render (whose own sources a
 * check of this render's would not see).
 */
async function liveSources(lin, self) {
    if (!lin.render || !lin.sound || lin.sound.status !== 'active') return null;
    if (lin.render.id !== self.id && lin.render.lifecycle_status !== 'ready') return null;
    const objects = {};
    for (const r of await db.all("SELECT to_object_id FROM media_relationships WHERE from_object_id = ? AND relation = 'derived_from'", [lin.render.id])) {
        const src = await model.getObject(r.to_object_id);
        if (!src || src.app_id !== lin.render.app_id || src.lifecycle_status !== 'ready' || !access.safe(src)) return null;
        if (await renderLineage(src)) return null;
        objects[src.id] = src;
    }
    return objects;
}

/**
 * Is this object a sound's render, or a job's copy of one, that the caller may not have now: its sound deleted or taken
 * back, a source gone or hidden, or one the caller may no longer quote (mayQuote)? The objects API asks it on a read
 * and before a restore (`restoring`: of a deleted object), so a render of a source made private or hidden since, or of
 * a sound taken back, is handed out there neither directly, nor as a copy, nor brought back (the twin of /download).
 */
async function renderRefused(req, obj, { restoring = false } = {}) {
    if (!obj || (!restoring && obj.lifecycle_status === 'deleted')) return false;   // a deleted one answers 410 as ever
    const lin = await renderLineage(obj);
    if (!lin) return false;
    const objects = await liveSources(lin, obj);
    if (!objects) return true;
    const maker = makerOf(req);
    if (!maker) return true;
    try { await mayQuote(req, soundMakerOf(req, maker, lin.sound), objects); } catch (err) {
        if (err instanceof recipes.SoundError) return true;
        throw err;
    }
    return false;
}

/**
 * The same, asked by GET /o/:id and its HLS paths, where a signed address names no caller: the sound's own maker must
 * still be allowed to quote every source (jobs.makerMayQuote). So an address signed before a source went private,
 * hidden or the sound was taken back stops at once, not at its expiry.
 */
async function renderWithheld(obj) {
    const lin = await renderLineage(obj);
    if (!lin) return false;
    const objects = await liveSources(lin, obj);
    return !objects || !jobs.makerMayQuote(lin.sound, objects);
}

/**
 * May a listener's link (/s/:snd/audio, a 'hear' signature naming `soundId`) open this render now? renderWithheld asks
 * the maker's own rules of the render's sound; a listener's are stricter, and are asked of the sound the link was handed
 * out for: the render cache answers every sound of one maker with the same edit by one render, whose own sound
 * (render_of_sound) is the first of them, maybe a private draft while the one asked for is public. That sound is active,
 * plays this render (the same maker, the same edit), not in a sandbox, and neither it nor any source is private, so a
 * listener's saved link stops once the maker makes the sound or their own source private. A failed lookup throws.
 */
async function renderServable(obj, { listener = false, soundId = null } = {}) {
    if (!require('../jobs/derive').isSoundRender(obj)) return true;
    if (!listener) return !await renderWithheld(obj);
    if (!soundId) return false;
    const lin = await renderLineage(obj);
    if (!lin || !lin.render || lin.render.id !== obj.id) return false;
    const sound = await db.get('SELECT * FROM media_sounds WHERE id = ? AND app_id = ?', [String(soundId), obj.app_id]);
    if (!sound || sound.status !== 'active' || sound.visibility === 'private' || await db.isSandboxTenant(sound.app_id)) return false;
    const ownId = obj.render_of_sound || model.parseJson(obj.metadata, {}).sound_id;
    if (String(soundId) !== String(ownId) && !await playsRender(sound, obj, ownId)) return false;
    const objects = await liveSources({ render: obj, sound }, obj);
    if (!objects || !Object.keys(objects).length || !jobs.makerMayQuote(sound, objects)) return false;
    return !Object.values(objects).some((o) => o.visibility === 'private');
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

/** May this maker quote these sources? → { objects, generations, allOwn, durationMs }, or throws the problem. */
async function checkSources(req, maker, recipe) {
    const { objects, generations, unavailable, renders } = await jobs.loadSources(req.appId, recipe);
    const missing = unavailable.find((id) => !renders[id]);
    if (missing) throw missingSource(missing);
    // Another sound's render: refused as that, once the caller could see it at all (else it is as missing as any).
    if (Object.keys(renders).length) {
        await mayQuote(req, maker, renders);
        throw quotesSound();
    }
    await mayQuote(req, maker, objects);
    const allOwn = Object.values(objects).every((o) => ownsObject(maker, o));
    const { duration_ms: durationMs } = recipes.timeline(recipe);
    if (durationMs > recipes.MAX_OUTPUT_MS && !allOwn) {
        throw new recipes.SoundError(422, 'media.sound.too_long', `A sound is at most ${recipes.MAX_OUTPUT_MS / 60000} minutes, or 4 hours when every source is your own`);
    }
    return { objects, generations, allOwn, durationMs };
}

/**
 * The most a sound over these sources may show: the least visible of them as they are now. Inside the caller's
 * transaction, read FOR SHARE: a source being lowered meanwhile waits for this write, and its trigger then lowers the sound.
 */
async function capVisibility(srcIds, wanted) {
    const rows = await db.all(`SELECT visibility FROM media_objects WHERE id IN (${srcIds.map(() => '?').join(', ')}) FOR SHARE`, srcIds);
    let v = rows.length === srcIds.length ? wanted : 'private';
    for (const r of rows) if (!(r.visibility in VISIBILITY_RANK) || VISIBILITY_RANK[r.visibility] < VISIBILITY_RANK[v]) v = r.visibility in VISIBILITY_RANK ? r.visibility : 'private';
    return v;
}

async function addVersion(soundId, version, recipe, objects, createdBy) {
    await db.run('INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, ?, ?, ?, ?)',
        [soundId, version, JSON.stringify(recipe), recipes.bodyHash(recipe), createdBy]);
    for (const p of recipe.parts) {
        await db.run('INSERT INTO media_sound_inputs (sound_id, version, object_id, source_owner_subject, from_ms, to_ms) VALUES (?, ?, ?, ?, ?, ?)',
            [soundId, version, p.src, objects[p.src].owner_subject || null, p.from_ms, p.to_ms]);
    }
}

/**
 * The m4a playback render of a recipe for this maker: from the cache, or a job. Every new encode (a first render, or a
 * retry of a cache row whose render is gone) is within the day's allowance. In a transaction.
 */
async function startPlayback(sound, version, recipe, chk, maker) {
    const key = recipes.renderKey(recipe, chk.generations, recipes.PLAYBACK_FORMAT);
    const format = recipes.PLAYBACK_FORMAT;
    return await jobs.ensureRender({ appId: sound.app_id, owner: sound.owner_subject, ownerUserId: sound.owner_user_id, soundId: sound.id, version, recipe,
        key, format, createdBy: maker.owner, admit: () => checkDaily(sound.app_id, sound.owner_subject, chk.durationMs, chk.allOwn) });
}

/**
 * Is the playback render of an active sound gone for good, with nothing making it? A render shared with another sound of
 * the same maker (the same edit is one render) goes when that sound is deleted or taken back, and a job shared with it
 * fails when that sound goes mid-render; a source's new generation has no render yet. A job that failed for this very
 * sound stays failed (an edit or a download asks again), and a render being restored is left to come back.
 */
async function playbackLost(sound, pb) {
    if (!pb.key || pb.object) return false;
    if (!pb.row) return true;
    if (pb.row.object_id) return !pb.stored || pb.stored.lifecycle_status === 'deleted';
    const job = pb.row.job_id ? await queue.get(pb.row.job_id) : null;
    if (!job) return true;
    if (queue.ACTIVE.includes(job.status)) return false;
    return queue.jobPublic(job).params.sound_id !== sound.id;
}

/**
 * A read of an active sound makes its playback render again when it is lost (playbackLost), within the maker's day's
 * allowance, so a sound nobody edits or downloads still plays. Never in a restore drill (it writes nothing).
 * → { started } or { limited: the 429 problem } or {}.
 */
async function renderOnRead(sound) {
    if (sound.status !== 'active' || require('../drill').enabled) return {};
    if (!await playbackLost(sound, await playback(sound))) return {};
    const maker = { owner: sound.owner_subject, userId: sound.owner_user_id };
    try {
        return await db.getDb().tx(async () => {
            const cur = await db.get('SELECT * FROM media_sounds WHERE id = ? AND app_id = ? FOR SHARE', [sound.id, sound.app_id]);
            if (!cur || cur.status !== 'active') return {};
            const pb = await playback(cur);
            if (!await playbackLost(cur, pb)) return {};
            const { duration_ms: durationMs } = recipes.timeline(pb.recipe);
            const allOwn = Object.values(pb.objects).every((o) => ownsObject(maker, o));
            await startPlayback(cur, cur.head_version, pb.recipe, { generations: pb.generations, durationMs, allOwn }, maker);
            return { started: true };
        });
    } catch (err) {
        if (err instanceof recipes.SoundError && err.code === 'media.sound.daily_limit') return { limited: err };
        throw err;
    }
}

/** The caller's own objects quoted by sounds (any version), as SQL over inputs `i` joined to objects `o`. */
function quotesMine(req, maker) {
    const own = maker.userId != null ? ' OR o.owner_user_id = ?' : '';
    return { sql: `o.app_id = ? AND (o.owner_subject = ?${own})`, params: [req.appId, maker.owner, ...(own ? [Number(maker.userId)] : [])] };
}

/**
 * A sound that is deleted or taken back loses its renders: each one made for it, and the files its head version would
 * serve (a render shared with another sound of the same maker is made again for that one on its next read). The
 * variant rows go first, so restoring a source never brings a render back. A held render stays, as every held object,
 * and so does one whose derivative (its MP4) is held: deleting it would delete that too (0013) and raise in the hold
 * guard, rolling back the delete, withdrawal or erasure it is part of. Whichever of two twin sounds goes first, the
 * second one's delete still finds such a render once its hold is released: its own by the render_of_sound mark, the
 * first one's by its render key.
 * `shared` is false when this sound was already deleted or taken back (a replay of the request): its served files went
 * then, so the cache row now names what a surviving twin made for itself since, and only files made for this sound go.
 */
async function dropRenders(sound, { shared = true } = {}) {
    const recipe = await headRecipe(sound);
    const { generations, unavailable } = await jobs.loadSources(sound.app_id, recipe);
    const keys = !shared || unavailable.length ? [] : Object.keys(recipes.FORMATS).map((f) => recipes.renderKey(recipe, generations, f));
    const served = new Set(keys.length ? (await db.all(`SELECT object_id FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND object_id IS NOT NULL
        AND render_key IN (${keys.map(() => '?').join(', ')})`, [sound.app_id, sound.owner_subject, ...keys])).map((r) => r.object_id) : []);
    const made = await db.all(`SELECT DISTINCT v.derived_object_id AS id FROM media_sound_inputs i JOIN media_variants v ON v.object_id = i.object_id
        WHERE i.sound_id = ? AND v.variant_name LIKE 'snd-%'`, [sound.id]);
    // Its renders by their mark too: a twin deleted or taken back while a hold kept one ready took its variants and cache
    // rows, the two links above, so without the mark it would stay ready for good once the hold is released.
    const owned = await db.all("SELECT id FROM media_objects WHERE app_id = ? AND render_of_sound = ? AND lifecycle_status != 'deleted'", [sound.app_id, sound.id]);
    // And a twin's render of this edit (same maker, a render key this sound is answered by) that a hold kept ready when
    // its own sound went first, for good (deleted by its maker or taken back): that delete evicted its cache row, so this
    // sound rendered its own, and it is the last sound left to take it.
    const orphans = new Set();
    if (keys.length) {
        for (const r of await db.all(`SELECT o.id, o.metadata FROM media_objects o JOIN media_sounds s ON s.id = o.render_of_sound AND s.app_id = o.app_id
                WHERE o.app_id = ? AND o.owner_subject = ? AND o.render_of_sound != ? AND o.lifecycle_status != 'deleted'
                  AND (s.status = 'withdrawn' OR (s.status = 'deleted' AND s.deleted_by = 'owner'))`, [sound.app_id, sound.owner_subject, sound.id])) {
            if (keys.includes((model.parseJson(r.metadata, {}) || {}).render_key)) orphans.add(r.id);
        }
    }
    for (const id of new Set([...served, ...made.map((r) => r.id), ...owned.map((r) => r.id), ...orphans])) {
        const obj = await model.getObject(id);
        if (!obj || obj.app_id !== sound.app_id || obj.owner_subject !== sound.owner_subject) continue;
        let md = obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : {};
        try { if (typeof obj.metadata === 'string') md = JSON.parse(obj.metadata) || {}; } catch { /* not a render */ }
        if (!served.has(id) && !orphans.has(id) && (obj.render_of_sound || md.sound_id) !== sound.id) continue;
        await db.run("DELETE FROM media_variants WHERE derived_object_id = ? AND variant_name LIKE 'snd-%'", [id]);
        // Its cache rows go too, also when a hold keeps it (or its MP4) ready below: /o/:id refuses it once its sound is
        // gone, so a surviving sound of the same edit renders its own on its next read instead of being sent there.
        await db.run('DELETE FROM media_sound_renders WHERE app_id = ? AND object_id = ?', [sound.app_id, id]);
        await dropCopies(id);
        if (obj.lifecycle_status === 'deleted' || await model.isHeldBelow(id)) continue;
        try { await model.softDelete(obj, { by: 'sound.removed' }); } catch (err) {
            if (!(err instanceof model.HeldError)) throw err;
        }
    }
}

/** The copies jobs made of a render (and of those copies) go with it: a split part has no variant row to follow it. */
async function dropCopies(id, depth = 0) {
    if (depth >= 8) return;
    for (const r of await db.all("SELECT from_object_id FROM media_relationships WHERE to_object_id = ? AND relation = 'derived_from'", [id])) {
        const copy = await model.getObject(r.from_object_id);
        if (!copy || (model.parseJson(copy.metadata, {}) || {}).derived_from !== id) continue;
        await dropCopies(copy.id, depth + 1);
        if (copy.lifecycle_status === 'deleted' || await model.isHeldBelow(copy.id)) continue;
        try { await model.softDelete(copy, { by: 'sound.removed' }); } catch (err) {
            if (!(err instanceof model.HeldError)) throw err;
        }
    }
}

const router = express.Router({ mergeParams: true });
router.use(tenantCors);

async function createSound(req, { key, title, visibility, recipe, checkBroadcasts }) {
    const hash = recipes.bodyHash({ title, visibility, recipe });
    // A sound the previous release stored for this app's user under their app-local owner (it did not resolve the
    // Network subject) is the same request's answer: replayed (or 409) as it was, with no lookup, encode or second sound.
    const local = makerOf(req);
    const legacy = appLocalOwner(req, local);
    const legacyPrior = () => (legacy ? db.get('SELECT * FROM media_sounds WHERE app_id = ? AND owner_subject = ? AND owner_user_id = ? AND idempotency_key = ?',
        [req.appId, legacy, String(local.userId), String(key)]) : null);
    const replayOf = (prior) => {
        if (prior.request_hash !== hash) throw new recipes.SoundError(409, 'media.sound.idempotency_conflict', 'This Idempotency-Key was used for a different sound');
        return { sound: prior, replayed: true };
    };
    const early = await legacyPrior();
    if (early) {
        const out = replayOf(early);
        await checkSources(req, local, recipe);   // as any replay: may the maker (as that sound names them) still quote it
        return out;
    }
    const maker = await storedMakerOf(req);
    const chk = await checkSources(req, maker, recipe);
    return db.getDb().tx(async () => {
        await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.sounds:${req.appId}:${maker.owner}`]);
        // The previous release's lock on the app-local owner too (taken after this one, as by every caller here): a sound
        // it is storing for this key meanwhile is found below, not made twice.
        if (legacy && legacy !== maker.owner) await db.get('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked', [`media.sounds:${req.appId}:${legacy}`]);
        const prior = await db.get('SELECT * FROM media_sounds WHERE app_id = ? AND owner_subject = ? AND idempotency_key = ?', [req.appId, maker.owner, String(key)])
            || await legacyPrior();
        if (prior) return replayOf(prior);
        const id = `snd_${ids.ulid()}`;
        const effective = await capVisibility(Object.keys(chk.objects), visibility);
        // The sources again, now that capVisibility holds their rows (FOR SHARE) until the inputs below are stored: one
        // deleted, hidden or made private to someone else since the check above is not quoted (a change after this
        // waits for the inputs, then lowers or deletes the sound through trigger 0055).
        const fresh = await jobs.loadSources(req.appId, recipe);
        if (fresh.unavailable.length) throw Object.keys(fresh.renders).length ? quotesSound() : missingSource(fresh.unavailable[0]);
        await mayQuote(req, maker, fresh.objects);
        // The broadcast MCP surface is narrower: its caller must still own each recording.
        if (checkBroadcasts) await checkBroadcasts();
        await db.run(`INSERT INTO media_sounds (id, app_id, namespace, owner_subject, owner_user_id, title, visibility, idempotency_key, request_hash)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, req.appId, db.rootNamespace(req.appRow), maker.owner, maker.userId == null ? null : String(maker.userId), title, effective, String(key), hash]);
        await addVersion(id, 1, recipe, chk.objects, maker.owner);
        const sound = await db.get('SELECT * FROM media_sounds WHERE id = ?', [id]);
        const r = await startPlayback(sound, 1, recipe, chk, maker);
        return { sound, deduped: r.deduped };
    });
}

router.post('/', transform, limits('media.sound.create', QUEUE), async (req, res) => {
    try {
        if (!makerOf(req)) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const key = req.headers['idempotency-key'];
        if (!key || !/^[\x21-\x7e]{1,200}$/.test(String(key))) return problem(res, 400, 'media.sound.idempotency_key_required', 'Send an Idempotency-Key of 1-200 visible ASCII characters');
        const b = req.body || {};
        const title = b.title == null ? '' : String(b.title).trim().slice(0, 200);
        const visibility = b.visibility == null ? 'private' : String(b.visibility);
        if (!(visibility in VISIBILITY_RANK)) return problem(res, 400, 'media.sound.invalid', 'visibility is public, unlisted or private');
        const recipe = recipes.validate(b.recipe);
        const out = await createSound(req, { key, title, visibility, recipe });
        if (out.replayed) return res.set('Idempotent-Replayed', 'true').status(200).json({ sound: await view(out.sound) });
        require('../jobs/worker').kick();
        res.status(202).json({ sound: await view(out.sound), deduped: !!out.deduped });
    } catch (err) { sendError(res, err); }
});

router.get('/:snd', read, limits('media.sound.read'), async (req, res) => {
    try {
        const maker = makerOf(req);
        if (!maker) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const sound = await loadSound(req, res, maker);
        if (!sound) return;
        // A source made private or hidden since: no file and no new encode for the maker (as /s/ refuses them too).
        // Asked as the sound stores its maker (soundMakerOf): an app's user is the subject create resolved for them.
        const refused = sound.status === 'active' ? await headRefusal(req, soundMakerOf(req, maker, sound), sound) : null;
        if (!refused && (await renderOnRead(sound)).started) require('../jobs/worker').kick();
        res.json({ sound: await view(sound, { refused }) });
    } catch (err) { sendError(res, err); }
});

// The explorer reads the GET ?made_from=me projection in process, not with a tenant credential.
async function madeFrom(appId, maker, before, limit, explorer = false) {
    // /me spans the signed-in subject's objects, never app-local numeric ids. Each
    // quoted object must still be in the tenant of the sound that quotes it.
    const mine = explorer ? { sql: 'o.owner_subject = ?', params: [maker.owner] } : quotesMine({ appId }, maker);
    const scope = explorer ? '' : 's2.app_id = ? AND ';
    const rows = await db.all(`SELECT s.id, s.app_id, s.title, s.visibility, s.status, s.owner_subject, s.owner_user_id, s.withdrawn_by, s.created_at, i.object_id, i.from_ms, i.to_ms
          FROM media_sounds s JOIN media_sound_inputs i ON i.sound_id = s.id JOIN media_objects o ON o.id = i.object_id
         WHERE s.id IN (SELECT i2.sound_id FROM media_sound_inputs i2 JOIN media_objects o ON o.id = i2.object_id JOIN media_sounds s2 ON s2.id = i2.sound_id
                         WHERE ${scope}o.app_id = s2.app_id AND s2.status != 'deleted' AND ${mine.sql}${before ? ' AND s2.id < ?' : ''}
                         GROUP BY i2.sound_id ORDER BY i2.sound_id DESC LIMIT ?)
           AND o.app_id = s.app_id AND ${mine.sql}
         ORDER BY s.id DESC, i.object_id, i.from_ms`, [...(explorer ? [] : [appId]), ...mine.params, ...(before ? [before] : []), limit, ...mine.params]);
    const sounds = new Map();
    for (const r of rows) {
        if (!sounds.has(r.id)) {
            // A sound made for an app's user is owned by their Network subject (storedMakerOf): theirs by user id too.
            const yours = ownedBy({ subject: maker.owner, userId: maker.userId }, r);
            sounds.set(r.id, { id: r.id, ...(explorer ? { app_id: r.app_id } : {}), title: r.visibility === 'private' && !yours ? null : r.title,
                visibility: r.visibility, status: r.status, yours,
                withdrawn_by_you: r.status === 'withdrawn' && r.withdrawn_by === maker.owner, moments: [], created_at: r.created_at });
        }
        const m = sounds.get(r.id).moments;
        if (!m.some((x) => x.object_id === r.object_id && x.from_ms === Number(r.from_ms) && x.to_ms === Number(r.to_ms))) {
            m.push({ object_id: r.object_id, from_ms: Number(r.from_ms), to_ms: Number(r.to_ms) });
        }
    }
    const list = [...sounds.values()];
    return { sounds: list, next_before: list.length === limit ? list[list.length - 1].id : null };
}

const EXPLORER_SOUNDS = 50;
async function explorerSounds(subject, cursor) {
    if (!ids.isSubjectId('user', subject)) throw new Error('A user subject is required');
    const before = typeof cursor === 'string' && SOUND_ID.test(cursor) ? cursor : null;
    // One more than a page is read, so "Next sounds" is offered only when there is a next sound: a list of exactly
    // 50 (or 100) ends here rather than linking to an empty page.
    const page = await madeFrom(null, { owner: subject, userId: null }, before, EXPLORER_SOUNDS + 1, true);
    const sounds = page.sounds.slice(0, EXPLORER_SOUNDS);
    return { sounds, next_before: page.sounds.length > EXPLORER_SOUNDS ? sounds[sounds.length - 1].id : null };
}

router.get('/', read, limits('media.sound.read'), async (req, res) => {
    try {
        const maker = makerOf(req);
        if (!maker) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        if (req.query.made_from !== 'me') return problem(res, 400, 'media.sound.invalid', 'Ask for ?made_from=me');
        const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
        const before = SOUND_ID.test(String(req.query.before || '')) ? String(req.query.before) : null;
        const page = await madeFrom(req.appId, maker, before, limit);
        res.set('Cache-Control', 'private, no-store').json(page);
    } catch (err) { sendError(res, err); }
});

const PATCH_FIELDS = new Set(['title', 'visibility', 'recipe', 'version']);
router.patch('/:snd', transform, limits('media.sound.update', QUEUE), async (req, res) => {
    try {
        const maker = makerOf(req);
        if (!maker) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const sound = await loadSound(req, res, maker);
        if (!sound) return;
        const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        const extra = Object.keys(b).find((k) => !PATCH_FIELDS.has(k));
        if (extra) return problem(res, 400, 'media.sound.invalid', `Unknown field: ${extra}`);
        if (b.title === undefined && b.visibility === undefined && b.recipe === undefined) return problem(res, 400, 'media.sound.invalid', 'Send a title, a visibility or a recipe');
        if (b.version !== undefined && !Number.isInteger(b.version)) return problem(res, 400, 'media.sound.invalid', 'version is the whole number of the version you edited');
        if (b.visibility !== undefined && !(String(b.visibility) in VISIBILITY_RANK)) return problem(res, 400, 'media.sound.invalid', 'visibility is public, unlisted or private');
        const edited = b.recipe === undefined ? null : recipes.validate(b.recipe);
        const asMaker = soundMakerOf(req, maker, sound);   // the maker as the sound stores them, as at create
        const chk = edited ? await checkSources(req, asMaker, edited) : null;   // may the maker quote the new recipe's sources now
        const out = await db.getDb().tx(async () => {
            const cur = await db.get('SELECT * FROM media_sounds WHERE id = ? AND app_id = ? FOR UPDATE', [sound.id, req.appId]);
            if (!cur || cur.status === 'deleted') throw new recipes.SoundError(404, 'media.sound.not_found', 'No such sound');
            if (cur.status !== 'active') throw new recipes.SoundError(409, 'media.sound.withdrawn', 'This sound was taken back by the owner of a moment in it');
            const head = await headRecipe(cur);
            const recipe = edited && recipes.bodyHash(edited) !== recipes.bodyHash(head) ? edited : null;   // the same edit again is no new version
            if (recipe && b.version !== undefined && b.version !== cur.head_version) {
                throw new recipes.SoundError(409, 'media.sound.version_conflict', `The sound is at version ${cur.head_version}: load it and edit again`);
            }
            const version = recipe ? cur.head_version + 1 : cur.head_version;
            const title = b.title === undefined ? cur.title : String(b.title == null ? '' : b.title).trim().slice(0, 200);
            const wanted = b.visibility === undefined ? cur.visibility : String(b.visibility);
            // Capped by the sources of the recipe that will be the head, read in this transaction (not the one loaded before it).
            const visibility = recipe || b.visibility !== undefined ? await capVisibility([...new Set((recipe || head).parts.map((p) => p.src))], wanted) : wanted;
            if (!recipe && title === cur.title && visibility === cur.visibility) return { sound: cur, changed: false };
            if (recipe) await addVersion(cur.id, version, recipe, chk.objects, asMaker.owner);
            await db.run('UPDATE media_sounds SET title = ?, visibility = ?, head_version = ?, updated_at = ov_now() WHERE id = ?', [title, visibility, version, cur.id]);
            const next = await db.get('SELECT * FROM media_sounds WHERE id = ?', [cur.id]);
            if (recipe) await startPlayback(next, version, recipe, chk, asMaker);
            return { sound: next, changed: true, rendering: !!recipe };
        });
        if (out.rendering) require('../jobs/worker').kick();
        res.json({ sound: await view(out.sound), changed: out.changed });
    } catch (err) { sendError(res, err); }
});

router.delete('/:snd', remove, limits('media.sound.update', QUEUE), async (req, res) => {
    try {
        const maker = makerOf(req);
        if (!maker) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const sound = await loadSound(req, res, maker);
        if (!sound) return;
        // deleted_by 'owner': the source trigger brings back only what a source took with it, never this. One transaction:
        // a delete cut short is done again whole, and a repeat (nothing changed) leaves a twin's new render alone.
        await db.getDb().tx(async () => {
            const changed = await db.run(`UPDATE media_sounds SET status = 'deleted', deleted_by = 'owner', deleted_at = COALESCE(deleted_at, ov_now()), updated_at = ov_now()
                           WHERE id = ? AND NOT (status = 'deleted' AND deleted_by = 'owner')`, [sound.id]);
            await dropRenders(sound, { shared: changed.changes > 0 });
        });
        res.status(204).end();
    } catch (err) { sendError(res, err); }
});

router.get('/:snd/versions', read, limits('media.sound.read'), async (req, res) => {
    try {
        const maker = makerOf(req);
        if (!maker) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const sound = await loadSound(req, res, maker);
        if (!sound) return;
        const rows = await db.all('SELECT version, body, created_at FROM media_sound_versions WHERE sound_id = ? ORDER BY version DESC', [sound.id]);
        res.set('Cache-Control', 'private, no-store').json({ versions: rows.map((v) => {
            const recipe = typeof v.body === 'string' ? JSON.parse(v.body) : v.body;
            const { duration_ms: durationMs, cuts, moments } = recipes.timeline(recipe);
            return { version: v.version, head: v.version === sound.head_version, duration_ms: durationMs, cuts, moments, recipe, created_at: v.created_at };
        }) });
    } catch (err) { sendError(res, err); }
});

async function withdraw(appId, maker, id, reason) {
    const mine = quotesMine({ appId }, maker);
    // Only the owner of a moment in it (in any version) may take a sound back; to anyone else it is missing.
    const quoted = SOUND_ID.test(id) ? await db.get(`SELECT s.* FROM media_sounds s WHERE s.id = ? AND s.app_id = ? AND EXISTS (
            SELECT 1 FROM media_sound_inputs i JOIN media_objects o ON o.id = i.object_id WHERE i.sound_id = s.id AND ${mine.sql})`, [id, appId, ...mine.params]) : null;
    if (!quoted) return null;
    // Taken back for good: nothing restores it (the source trigger only revives 'deleted' by a source), and a first
    // withdrawal is never overwritten. A sound its maker deleted stays deleted.
    // As DELETE: one transaction, and a repeat leaves a twin's new render alone.
    await db.getDb().tx(async () => {
        const changed = await db.run(`UPDATE media_sounds SET status = 'withdrawn', withdrawn_by = ?, withdrawn_reason = ?, updated_at = ov_now()
                       WHERE id = ? AND status != 'withdrawn' AND NOT (status = 'deleted' AND deleted_by = 'owner')`, [maker.owner, reason, id]);
        await dropRenders(quoted, { shared: changed.changes > 0 });
    });
    const now = await db.get('SELECT status FROM media_sounds WHERE id = ?', [id]);
    return { id, status: now.status };
}

async function explorerWithdraw(subject, appId, id) {
    if (!ids.isSubjectId('user', subject)) throw new Error('A user subject is required');
    return withdraw(appId, { owner: subject, userId: null }, id, 'other');
}

const WITHDRAW_REASONS = new Set(['not_consented', 'out_of_context', 'other']);
router.post('/:snd/withdraw', transform, limits('media.sound.withdraw', QUEUE), async (req, res) => {
    try {
        const maker = makerOf(req);
        if (!maker) return problem(res, 400, 'media.sound.invalid', 'X-OV-Subject must be a user subject');
        const reason = req.body && req.body.reason != null ? String(req.body.reason) : 'other';
        if (!WITHDRAW_REASONS.has(reason)) return problem(res, 400, 'media.sound.invalid', `reason is one of ${[...WITHDRAW_REASONS].join(', ')}`);
        const id = String(req.params.snd || '');
        const sound = await withdraw(req.appId, maker, id, reason);
        if (!sound) return problem(res, 404, 'media.sound.not_found', 'No such sound');
        res.set('Cache-Control', 'private, no-store').json({ sound });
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
        if (unavailable.length) return problem(res, 404, 'media.sound.not_found', 'No such sound');
        // Asked again now: a source made private or hidden since the sound was made is neither handed out nor encoded.
        // As the sound stores its maker (soundMakerOf): an app's user is the subject create resolved for them.
        const asMaker = soundMakerOf(req, maker, sound);
        try { await mayQuote(req, asMaker, objects); } catch (err) {
            if (err instanceof recipes.SoundError) return problem(res, 404, 'media.sound.not_found', 'No such sound');
            throw err;
        }
        // And as the sound's own maker: a source taken from them since is handed to nobody, also not to the app key.
        if (!jobs.makerMayQuote(sound, objects)) return problem(res, 404, 'media.sound.not_found', 'No such sound');
        const key = recipes.renderKey(recipe, generations, format);
        const out = await db.getDb().tx(async () => {
            const row = await db.get('SELECT * FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?', [sound.app_id, sound.owner_subject, key, format]);
            const obj = await jobs.cachedObject(row);
            if (obj && obj.lifecycle_status === 'ready') {
                await db.run('UPDATE media_sound_renders SET last_read_at = ov_now() WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?', [sound.app_id, sound.owner_subject, key, format]);
                return { object: obj };
            }
            return await jobs.ensureRender({ appId: sound.app_id, owner: sound.owner_subject, ownerUserId: sound.owner_user_id, soundId: sound.id,
                version: sound.head_version, recipe, key, format, createdBy: asMaker.owner,
                admit: () => checkDaily(sound.app_id, sound.owner_subject, recipes.timeline(recipe).duration_ms, Object.values(objects).every((o) => ownsObject(asMaker, o))) });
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
 * held, not private to someone else) and is no other sound's render → { principal, maker }, or null for the same 404
 * as a missing id.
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
        if (await renderLineage(obj)) return null;   // another sound's render: no check here sees its sources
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
        const again = await renderOnRead(sound);
        if (again.started) require('../jobs/worker').kick();
        if (again.limited) {
            return res.status(503).set('Retry-After', String(again.limited.retryAfterS)).set('Cache-Control', 'no-store')
                .json({ error: 'The sound is waiting for its maker\'s daily allowance', code: 'media.sound.daily_limit' });
        }
        const { key, row, object } = await playback(sound);
        if (!object) {
            const job = row && row.job_id ? await queue.get(row.job_id) : null;
            if (job && ['failed', 'cancelled'].includes(job.status)) {
                // It failed for this sound and is not made again by a read: asking again in 5 s changes nothing.
                return res.status(503).set('Cache-Control', 'no-store').json({ error: 'The sound could not be made', code: 'media.sound.failed' });
            }
            return res.status(503).set('Retry-After', '5').set('Cache-Control', 'no-store').json({ error: 'The sound is still being made', code: 'media.sound.rendering' });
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
module.exports.dropRenders = dropRenders;
module.exports.renderRefused = renderRefused;
module.exports.renderWithheld = renderWithheld;
module.exports.renderLineage = renderLineage;
module.exports.renderServable = renderServable;
module.exports.personOf = personOf;
module.exports.ownedBy = ownedBy;
module.exports.explorerSounds = explorerSounds;
module.exports.explorerWithdraw = explorerWithdraw;
module.exports.createSound = createSound;
module.exports.headRecipe = headRecipe;
module.exports.QUEUE = QUEUE;
