/**
 * OpenVibe.Media — job type sound.render (the `sound` lane; docs/sounds.md).
 *
 * Renders one version of a sound (media_sounds) in one format to a private `asset` object owned by the sound's maker,
 * marked as a render by its `render_of_sound` column (only this job writes it) and derived from every source: a
 * `derived_from` relationship and a media_variants row (`snd-<render id>-<format>`) per source, so migration 0013's
 * trigger deletes the render when any source is deleted, and restore brings it back only once every source is ready
 * (objects/model.js). The variant is named by the render's own id: two makers' identical edits are two renders with one
 * variant row each, never one row the second overwrites. The render cache row (media_sound_renders) names the object.
 *
 * params { sound_id, version, format, render_key }. Started by POST /api/v2/:app/sounds and its /download, never by
 * the jobs API. A source that changed since the request (another generation: a re-cut clip, new bytes) fails the job
 * for good: the next request computes the new key and renders again.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const config = require('../config');
const db = require('../db/database');
const model = require('../objects/model');
const derive = require('./derive');
const queue = require('./queue');
const { JobError } = queue;
const recipes = require('../sounds/recipe');
const render = require('../sounds/render');
const access = require('../timelines/access');

const TYPE = 'sound.render';

/**
 * The sound render this object is, or was copied from by a job (a remux, a split part, a waveform: adopt() writes
 * `derived_from` in the copy's metadata, jobs/derive.js). → { render, sound } (`sound` null when missing), or null when
 * the object owes nothing to a sound. A chain deeper than any job makes is { render: null }: a render nobody may read.
 */
async function renderLineage(obj) {
    let cur = obj;
    for (let hop = 0; cur && hop < 8; hop++) {
        const md = model.parseJson(cur.metadata, {}) || {};
        // A render is known by its render_of_sound column, which only this job writes (derive.isSoundRender): metadata is
        // the uploader's, so an ordinary upload naming a sound_id and a render_key is no render.
        if (derive.isSoundRender(cur)) {
            const soundId = cur.render_of_sound || md.sound_id;
            return { render: cur, sound: await db.get('SELECT * FROM media_sounds WHERE id = ? AND app_id = ?', [String(soundId), cur.app_id]) };
        }
        if (!md.derived_from) return null;
        const parent = await model.getObject(String(md.derived_from));
        if (!parent || parent.app_id !== cur.app_id) return null;
        cur = parent;
    }
    return { render: null, sound: null };
}

/**
 * The recipe's sources in this tenant, by id, with each one's generation. Missing, foreign or not-ready ones are listed
 * apart (`unavailable`). So is a sound's render or a job's copy of one (`renders`: id → object, also unavailable): a sound
 * quotes recordings, never another sound, whose own sources (someone's voice, made private since) it could not answer for.
 */
async function loadSources(appId, recipe) {
    const objects = {};
    const generations = {};
    const unavailable = [];
    const renders = {};
    for (const id of new Set(recipe.parts.map((p) => p.src))) {
        const obj = await model.getObject(id);
        if (!obj || obj.app_id !== appId || obj.lifecycle_status !== 'ready') { unavailable.push(id); continue; }
        // Asked before isMediaObject, which a render never is: it is refused as a sound, not as a missing source.
        if (await renderLineage(obj)) { renders[id] = obj; unavailable.push(id); continue; }
        if (!derive.isMediaObject(obj)) { unavailable.push(id); continue; }
        objects[id] = obj;
        generations[id] = recipes.generation(obj, await derive.fileVersion(obj));
    }
    return { objects, generations, unavailable, renders };
}

/**
 * May the sound's own maker quote these sources now, asked without a request (the render job, a signed /o/ read)? As
 * the sounds API's mayQuote: nothing hidden, and a person (a user subject, or an app's user) nothing private to someone
 * else; the tenant or a service itself quotes its namespace.
 */
function makerMayQuote(sound, objects) {
    const owner = String(sound.owner_subject || '');
    const person = sound.owner_user_id != null || ids.isSubjectId('user', owner) || /^app:[^:]+:user:/.test(owner);
    for (const obj of Object.values(objects)) {
        if (!obj || !access.safe(obj)) return false;
        const owns = (!!obj.owner_subject && obj.owner_subject === owner)
            || (sound.owner_user_id != null && obj.owner_user_id != null && Number(obj.owner_user_id) === Number(sound.owner_user_id));
        if (person && obj.visibility === 'private' && !owns) return false;
    }
    return true;
}

/** The moment links a download names in its comment tag. */
function commentFor(recipe) {
    const { moments } = recipes.timeline(recipe);
    const links = moments.map((m) => `${config.publicUrl}/m/${m.replace(':', '/')}`);
    return `Made on OpenVibe from: ${links.join(' ')}; stitched from ${moments.length} moment${moments.length === 1 ? '' : 's'}`;
}

/**
 * The object a render cache row names, as a cache hit counts it (it may be deleted: the caller asks its lifecycle), or
 * null: none, or a render whose own sound (render_of_sound) is deleted or taken back. GET /o/:id refuses such a render
 * for good (sounds/routes.js liveSources), also when a hold on it or its MP4 kept it ready, so the maker's other sound of
 * the same edit, which the row answers too, renders its own instead of handing out a link that answers 404. dropRenders
 * evicts the row then; this answers the rows the previous release left behind. A failed lookup throws.
 */
async function cachedObject(row) {
    if (!row || !row.object_id) return null;
    const obj = await model.getObject(row.object_id);
    if (!obj || !derive.isSoundRender(obj)) return obj || null;
    const own = obj.render_of_sound || (model.parseJson(obj.metadata, {}) || {}).sound_id;
    const sound = own ? await db.get('SELECT status FROM media_sounds WHERE id = ? AND app_id = ?', [String(own), obj.app_id]) : null;
    return sound && sound.status === 'active' ? obj : null;
}

/**
 * The cached render of this key and format, or a job making it. Inside the caller's transaction.
 * `admit` (async) runs only when a new encode starts — a first render or a retry of a cache row whose render is gone
 * or whose job ended — and throws to refuse it (the day's allowance); each encode it lets through is written to
 * media_sound_encodes, the ledger that allowance is summed from.
 * → { row, job, deduped }: deduped when a finished render or a running job answers it (no second encode).
 */
async function ensureRender({ appId, owner, ownerUserId, soundId, version, recipe, key, format, createdBy, admit = null }) {
    const row = await db.get('SELECT * FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ? FOR UPDATE',
        [appId, owner, key, format]);
    if (row && row.object_id) {
        const obj = await cachedObject(row);
        if (obj && obj.lifecycle_status === 'ready') return { row, job: row.job_id ? await queue.get(row.job_id) : null, deduped: true };
    }
    if (row && row.job_id && !row.object_id) {
        const job = await queue.get(row.job_id);
        if (job && queue.ACTIVE.includes(job.status)) return { row, job, deduped: true };
    }
    const { duration_ms: durationMs, cuts } = recipes.timeline(recipe);
    if (admit) await admit();
    const made = await queue.enqueue({ appId, type: TYPE, params: { sound_id: soundId, version, format, render_key: key },
        dedupeActive: true, createdBy, ownerUserId: ownerUserId == null ? null : Number(ownerUserId) });
    // Each new encode is one entry of the day's ledger (the allowance sums it): a cache row is rewritten by a retry, so it
    // cannot be the count. A job that was already running answers it without a new encode.
    if (!made.deduped) {
        await db.run(`INSERT INTO media_sound_encodes (job_id, app_id, owner_subject, render_key, format, duration_ms) VALUES (?, ?, ?, ?, ?, ?)
                      ON CONFLICT (job_id) DO NOTHING`, [made.job.id, appId, owner, key, format, durationMs]);
    }
    await db.run(`INSERT INTO media_sound_renders (app_id, owner_subject, render_key, format, object_id, job_id, duration_ms, cuts)
                  VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
                  ON CONFLICT (app_id, owner_subject, render_key, format) DO UPDATE SET object_id = NULL, job_id = excluded.job_id, created_at = ov_now()`,
    [appId, owner, key, format, made.job.id, durationMs, JSON.stringify(cuts)]);
    return { row: await db.get('SELECT * FROM media_sound_renders WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?', [appId, owner, key, format]),
        job: made.job, deduped: made.deduped };
}

function validate() {
    throw new JobError('media.job.invalid', 'sound.render is started by POST /api/v2/:app/sounds (or its /download), not the jobs API', { permanent: true });
}

async function run(job, ctx) {
    const { sound_id: soundId, version, format, render_key: key } = job.params;
    const sound = await db.get('SELECT * FROM media_sounds WHERE id = ? AND app_id = ?', [soundId, job.app_id]);
    if (!sound || sound.status !== 'active') throw new JobError('not_found', 'The sound no longer exists', { permanent: true });
    if (ctx.checkpoint && ctx.checkpoint.object_id) return { sound_id: soundId, version, format, ...ctx.checkpoint };
    const v = await db.get('SELECT body FROM media_sound_versions WHERE sound_id = ? AND version = ?', [soundId, version]);
    const recipe = typeof v.body === 'string' ? JSON.parse(v.body) : v.body;
    const { objects, generations, unavailable, renders } = await loadSources(job.app_id, recipe);
    if (Object.keys(renders).length) throw new JobError('media.sound.source_is_sound', 'A sound quotes recordings, not another sound\'s render', { permanent: true });
    if (unavailable.length) throw new JobError('not_ready', `A source is no longer ready: ${unavailable.join(', ')}`, { permanent: true });
    // A source hidden, quarantined or held for review since the request is heard by nobody: no audio is made of it.
    const unsafe = Object.values(objects).filter((o) => !access.safe(o)).map((o) => o.id);
    if (unsafe.length) throw new JobError('sound.source_unavailable', `A source may not be heard now: ${unsafe.join(', ')}`, { permanent: true });
    if (recipes.renderKey(recipe, generations, format) !== key) throw new JobError('sound.source_changed', 'A source changed since the request: ask again', { permanent: true });
    // A source made private or hidden since the request: not encoded for the maker (the reads refuse it as well).
    if (!makerMayQuote(sound, objects)) throw new JobError('media.object.not_found', 'A source is no longer the maker\'s to quote', { permanent: true });

    const inputs = {};
    for (const [id, obj] of Object.entries(objects)) {
        const source = await derive.resolveSource(obj, { readPurpose: 'rebuild' });
        if (!source) throw new JobError('media_unavailable', `The bytes of ${id} are unavailable`, { permanent: true });
        const info = await derive.probeStreams(source, { signal: ctx.signal });
        if (!info.audio) throw new JobError('no_audio', `${id} has no sound`, { permanent: true });
        inputs[id] = { ...source, duration_ms: Math.round(info.duration * 1000) };
    }
    for (const p of recipe.parts) {
        if (inputs[p.src].duration_ms && p.to_ms > inputs[p.src].duration_ms + 50) {
            throw new JobError('sound.range_past_end', `${p.src} is ${inputs[p.src].duration_ms} ms long; the part ends at ${p.to_ms}`, { permanent: true });
        }
    }
    const { duration_ms: durationMs, cuts } = recipes.timeline(recipe);
    const perSecond = format === 'wav' ? 96000 * recipe.out.channels : format === 'flac' ? 72000 * recipe.out.channels : 24000;
    const app = await db.getApp(job.app_id);
    await derive.checkRoom({ app_id: job.app_id, namespace: sound.namespace || db.rootNamespace(app) }, Math.ceil(durationMs / 1000) * perSecond);

    const out = path.join(derive.workDir(job.id), `sound.${format}`);
    try {
        const made = await render.render({ recipe, inputs: recipe.parts.map((p) => inputs[p.src]), format, out, comment: commentFor(recipe),
            ffmpeg: derive.ffmpeg, signal: ctx.signal, timeoutMs: Math.max(120000, durationMs * 4) });
        if (ctx.signal.aborted) throw ctx.signal.reason || new Error('aborted');
        const measured = Math.round((await derive.probeStreams({ input: out })).duration * 1000);
        const size = fs.statSync(out).size;
        const hash = await derive.sha256File(out);
        const id = ids.newId('media');
        const dest = path.join(config.objects.path, job.app_id, id);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(out, dest);
        const cp = { object_id: id, size_bytes: size, duration_ms: measured, recipe_duration_ms: durationMs, cuts, loudness: made.loudness };
        try {
            await ctx.saveCheckpoint(cp, async () => {
                // Asked again at the write: a sound deleted or taken back while this ran gets no file.
                const now = await db.get('SELECT status FROM media_sounds WHERE id = ? FOR SHARE', [soundId]);
                if (!now || now.status !== 'active') throw new JobError('not_found', 'The sound was deleted or taken back while it rendered', { permanent: true });
                // And its sources, locked: one made private or hidden while this ran gets no file either.
                const fresh = {};
                for (const src of Object.keys(objects)) fresh[src] = await db.get('SELECT * FROM media_objects WHERE id = ? FOR SHARE', [src]);
                if (Object.values(fresh).some((o) => !o || o.lifecycle_status !== 'ready') || !makerMayQuote(sound, fresh)) {
                    throw new JobError('media.object.not_found', 'A source was made private or hidden while it rendered', { permanent: true });
                }
                await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, owner_subject, owner_app, owner_user_id, visibility, lifecycle_status,
                            mime_type, size_bytes, content_hash, canonical_provider, canonical_key, legacy_ref, metadata, render_of_sound)
                        VALUES (?, ?, ?, 'asset', ?, ?, ?, 'private', 'ready', ?, ?, ?, 'local', ?, NULL, ?, ?)`,
                [id, job.app_id, sound.namespace, sound.owner_subject, job.app_id, sound.owner_user_id == null ? null : Number(sound.owner_user_id),
                    recipes.FORMATS[format], size, hash, dest,
                    JSON.stringify({ title: sound.title || null, sound_id: soundId, sound_version: version, job_id: job.id, render_key: key,
                        filename: `${soundId}-v${version}.${format}`, duration_ms: measured, duration_seconds: measured / 1000, cuts }), soundId]);
                await model.upsertLocation(id, { provider: 'local', key: dest, state: 'present', size_bytes: size, checksum: hash, verified: true });
                for (const src of Object.keys(objects)) {
                    await model.setRelationship(id, 'derived_from', src, { job_id: job.id, method: 'sound.render', sound_id: soundId, generation: generations[src] });
                    await model.setVariant(src, `snd-${id}-${format}`, id, `sound.render@1:${key}`);
                }
                await db.run('UPDATE media_sound_renders SET object_id = ?, job_id = ?, duration_ms = ? WHERE app_id = ? AND owner_subject = ? AND render_key = ? AND format = ?',
                    [id, job.id, durationMs, job.app_id, sound.owner_subject, key, format]);
            });
        } catch (err) {
            try { fs.unlinkSync(dest); } catch { /* not moved */ }
            throw err;
        }
        return { sound_id: soundId, version, format, ...cp };
    } finally {
        derive.cleanupWork(job.id);
    }
}

module.exports = {
    TYPE, loadSources, renderLineage, ensureRender, cachedObject, commentFor, makerMayQuote,
    // Each ffmpeg run has its own budget (4× the output's length, at least 2 min); this bounds the whole job.
    spec: { lane: 'sound', maxAttempts: 3, timeoutMs: 2 * 3600 * 1000, needsObject: false, validate, run },
};
