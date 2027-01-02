'use strict';
/**
 * Account export and deletion → Media (roadmap WS-B task 7, ADR-033; Contracts 0.71.0). Both arrive at
 * POST /internal/events (server/revocations.js), signed and loopback-only, once per export or deletion
 * (account_data_events); the delivery is answered after Network took the part or the confirmation, so a failure is
 * redelivered without erasing twice.
 *
 *   network.account.export_requested  Media's part (POST /internal/account-exports/:id/parts with a service token):
 *                                     objects.json (every media object the subject owns, with its public URL while
 *                                     it has one), vods.json and clips.json (their rows, stream keys and storage keys
 *                                     left out), sounds.json (the sounds the subject made, each with every
 *                                     version's recipe). The bytes are downloaded from the URLs.
 *   network.account.deleted           what the subject (and the accounts merged into it) own goes:
 *                                     - native objects are soft-deleted; their bytes are purged after the retention
 *                                       days, as for any deletion;
 *                                     - VODs, clips and files are removed like their delete routes do (the bytes
 *                                       everywhere, the row, and the object through the row-delete trigger);
 *                                     - the thumbnails of those VODs and clips are marked deleted;
 *                                     - the timeline markers of every object erased go with it (only the owner
 *                                       writes them, and updated_by names that owner); on an object that is
 *                                       someone else's now (an ownership transfer) they stay without the person's id;
 *                                     - the sounds the subject made go with their renders, versions and moments,
 *                                       and the ledger of what they encoded.
 *                                     - other people's sounds over their objects no longer name them as the
 *                                       source's owner.
 *                                     Sounds (and their renders) the release before stored for an app's user under
 *                                     the app-local owner app:<app>:user:<id> are the subject's too when Network maps
 *                                     that id to the subject (ownersOf): exported and erased with the rest.
 *                                     So are the media objects (a Live VOD, clip, thumbnail or file) that name only
 *                                     the tenant's own user id because the owner-subject job has not filled their
 *                                     owner_subject yet, when Network maps that id to the subject (ownership).
 *                                     Media under a retention hold (ADR-006) is kept and counted, and listed in
 *                                     the deletion's record: once the hold is released, eraseReleased (the hourly
 *                                     objects sweep) erases it, if it is still the person's. The owner-subject job
 *                                     never writes a deleted account's subject, so what was kept without one stays
 *                                     without it.
 *                                     Media then confirms with counts (POST /internal/account-deletions/:id/confirmations).
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const EXPORT_RE = /^exp_[0-9A-HJKMNP-TV-Z]{26}$/;
const DELETION_RE = /^del_[0-9A-HJKMNP-TV-Z]{26}$/;
const TOPICS = ['network.account.export_requested', 'network.account.deleted'];
const SECRET_COL = /(^|_)(token|secret|hash|password|key|keys|stream_key|storage_key)($|_)/i;
const ROW_LIMIT = 5000;


/** Network's identity.subject.resolve (server/objects/owner-subject.js), made once: (system, ids) → Map<id, usr_… | null>. */
let resolver = null;
const networkResolve = (system, list) => (resolver || (resolver = require('./objects/owner-subject').createResolver())).resolve(system, list);

/**
 * Everyone a person's sounds and renders are stored under: their subjects, and each app-local owner (app:<app>:user:<id>)
 * the release before stored an app's user's sounds and renders under, when Network maps that id to one of the subjects
 * (docs/sounds.md: it did not resolve the Network subject yet). Network is asked only when such owners exist; a lookup
 * that fails throws, so the export or deletion is redelivered, never answered without them.
 */
async function ownersOf(db, subjects, resolve = networkResolve) {
    return (await ownership(db, subjects, resolve)).owners;
}

/**
 * ownersOf, and the app-local users ({ app, userId }) whose media objects still have no owner_subject because the
 * owner-subject job (server/objects/owner-subject.js) has not reached them yet: a Live recording or clip made shortly
 * before the deletion, or while the job was off or Network was down. Network maps each such user id of a SOURCE_SYSTEMS
 * tenant through the same resolver; the ones that map to the subjects are theirs. One lookup per system.
 */
async function ownership(db, subjects, resolve = networkResolve) {
    const { SOURCE_SYSTEMS } = require('./objects/owner-subject');
    const rows = await db.prepare(`SELECT owner_subject FROM media_sounds WHERE owner_subject LIKE 'app:%:user:%'
        UNION SELECT owner_subject FROM media_sound_renders WHERE owner_subject LIKE 'app:%:user:%'
        UNION SELECT owner_subject FROM media_sound_encodes WHERE owner_subject LIKE 'app:%:user:%'
        UNION SELECT owner_subject FROM media_objects WHERE owner_subject LIKE 'app:%:user:%'`).all();
    const tenants = Object.keys(SOURCE_SYSTEMS);
    const pending = await db.prepare(`SELECT DISTINCT COALESCE(owner_app, app_id) AS owner_app, owner_user_id FROM media_objects
        WHERE owner_subject IS NULL AND owner_user_id IS NOT NULL AND COALESCE(owner_app, app_id) IN ${inList(tenants)}`).all(...tenants);
    const bySystem = new Map();
    const entry = (app, id) => {
        const system = SOURCE_SYSTEMS[app];
        if (!bySystem.has(system)) bySystem.set(system, new Map());
        const ids = bySystem.get(system);
        if (!ids.has(id)) ids.set(id, { owners: [], users: [] });
        return ids.get(id);
    };
    for (const { owner_subject: owner } of rows) {
        const m = /^app:([^:]+):user:([^:]+)$/.exec(String(owner));
        if (!m || !Object.prototype.hasOwnProperty.call(SOURCE_SYSTEMS, m[1])) continue;
        entry(m[1], m[2]).owners.push(owner);
    }
    for (const { owner_app: app, owner_user_id: userId } of pending) entry(app, String(userId)).users.push({ app, userId: String(userId) });
    const wanted = new Set(subjects);
    const owners = new Set(subjects);
    const users = [];
    for (const [system, ids] of bySystem) {
        const got = await resolve(system, [...ids.keys()]);
        for (const [id, local] of ids) {
            if (!wanted.has(got.get(id))) continue;
            for (const o of local.owners) owners.add(o);
            users.push(...local.users);
        }
    }
    return { owners: [...owners], users };
}

const inList = (xs) => `(${xs.map(() => '?').join(',')})`;

/** The media_objects a person owns: by owner_subject, or by an app-local user id that has no owner_subject yet. */
function ownedObjects({ owners, users }) {
    const local = users.map(() => '(owner_subject IS NULL AND COALESCE(owner_app, app_id) = ? AND owner_user_id = ?)');
    return {
        where: `(owner_subject IN ${inList(owners)}${local.map((c) => ` OR ${c}`).join('')})`,
        params: [...owners, ...users.flatMap((u) => [u.app, u.userId])],
    };
}

const clean = (row) => { const o = {}; for (const [k, v] of Object.entries(row)) if (!SECRET_COL.test(k)) o[k] = v; return o; };

async function exportPart(db, subjects, { resolve } = {}) {
    const model = require('./objects/model');
    const who = await ownership(db, subjects, resolve);
    const { owners } = who;
    const mine = ownedObjects(who);
    const objs = await db.prepare(`SELECT * FROM media_objects WHERE ${mine.where} AND lifecycle_status != 'deleted' ORDER BY created_at DESC LIMIT ${ROW_LIMIT}`).all(...mine.params);
    const objects = (await Promise.all(objs.map(async (o) => {
        const p = await model.objectPublic(o, { locations: false });
        return { id: p.id, kind: p.kind, visibility: p.visibility, lifecycle_status: p.lifecycle_status, mime_type: p.mime_type, size_bytes: p.size_bytes,
            public_url: p.public_url, legacy_ref: p.legacy_ref, created_at: p.created_at, held: p.held };
    })));
    const ids = objs.map((o) => o.id);
    const rows = async (table) => (ids.length ? (await db.prepare(`SELECT * FROM ${table} WHERE object_id IN ${inList(ids)} ORDER BY created_at DESC`).all(...ids)).map(clean) : []);
    const files = [{ name: 'objects.json', content: objects }];
    const vods = await rows('vods'); const clips = await rows('clips'); const plain = await rows('files');
    if (vods.length) files.push({ name: 'vods.json', content: vods });
    if (clips.length) files.push({ name: 'clips.json', content: clips });
    if (plain.length) files.push({ name: 'files.json', content: plain });
    // Composer attachments are not media_objects: the person's own files before (or instead of) a message. Their
    // metadata goes in attachments.json; the bytes are downloaded from openvibe.media/a/<id>/<name>.
    const attachments = await db.prepare(`SELECT id, name, kind, mime, size_bytes, message_id, kept_at, created_at, expires_at
        FROM media_attachments WHERE subject IN ${inList(subjects)} ORDER BY created_at DESC LIMIT ${ROW_LIMIT}`).all(...subjects);
    if (attachments.length) files.push({ name: 'attachments.json', content: attachments });
    // The share.v1 rows the person owns or is on (step 5): the recording itself is above; this is who it was
    // shared with. `people` is a list of subject ids, never a name.
    const owned = await db.prepare(`SELECT service, kind, resource_id, audience, lock, revision FROM shares WHERE owner_subject->>'id' IN ${inList(subjects)} ORDER BY resource_id DESC LIMIT ${ROW_LIMIT}`).all(...subjects);
    if (owned.length) files.push({ name: 'shares.json', content: owned });
    const memberships = await db.prepare(`SELECT s.service, s.kind, s.resource_id, s.audience, m.role, m.added_at, m.expires_at
        FROM share_members m JOIN shares s ON s.service=m.service AND s.kind=m.kind AND s.resource_id=m.resource_id
        WHERE m.subject->>'id' IN ${inList(subjects)} ORDER BY m.added_at DESC LIMIT ${ROW_LIMIT}`).all(...subjects);
    if (memberships.length) files.push({ name: 'shared_with_me.json', content: memberships });
    // The sounds the person made (docs/sounds.md), with every version's recipe; not one they deleted for good.
    const sounds = await db.prepare(`SELECT id, app_id, title, visibility, status, head_version, parent_sound_id, allow_remix, created_at, updated_at
        FROM media_sounds WHERE owner_subject IN ${inList(owners)} AND NOT (status = 'deleted' AND deleted_by = 'owner')
        ORDER BY created_at DESC LIMIT ${ROW_LIMIT}`).all(...owners);
    for (const snd of sounds) {
        snd.versions = (await db.prepare('SELECT version, body, created_at FROM media_sound_versions WHERE sound_id = ? ORDER BY version DESC').all(snd.id))
            .map((v) => ({ version: v.version, recipe: typeof v.body === 'string' ? JSON.parse(v.body) : v.body, created_at: v.created_at }));
    }
    if (sounds.length) files.push({ name: 'sounds.json', content: sounds });
    return { files, truncated: [...(objs.length >= ROW_LIMIT ? ['objects.json'] : []), ...(sounds.length >= ROW_LIMIT ? ['sounds.json'] : [])], note: 'Download each file from its public_url; private ones from openvibe.media while signed in.' };
}

/** Erase what the subjects own → { erased, retained }. Each object in its own step: a hold stops only that one. */
async function erase(db, subjects, { resolve } = {}) {
    const model = require('./objects/model');
    // Asked before anything is erased: a failed lookup erases nothing and the deletion is redelivered.
    const who = await ownership(db, subjects, resolve);
    const { owners } = who;
    // The account is gone, so no profile points at its pictures any more: release the avatar references first, or
    // the in-use guard (model.softDelete) would keep the person's own avatar forever.
    for (const s of subjects) await model.releaseAvatar({ subject: s });
    const erased = {};
    const retained = {};
    const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
    // Composer attachments: the row and the stored bytes, like DELETE /api/v1/attachments/:id does.
    // Their addresses leave Cloudflare's cache too: written down before anything goes (server/attachments/purges.js).
    const attachments = await db.prepare(`SELECT id FROM media_attachments WHERE subject IN ${inList(subjects)}`).all(...subjects);
    const attachmentPurges = require('./attachments/purges');
    await attachmentPurges.remember(attachments.map((a) => a.id));
    for (const a of attachments) {
        await db.prepare('DELETE FROM media_attachments WHERE id = ?').run(a.id);
        await db.prepare('DELETE FROM media_file_previews WHERE object_id = ?').run(a.id);   // its preview's excerpts
        try { fs.rmSync(path.join(path.resolve(config.attachments.path), a.id), { recursive: true, force: true }); } catch { /* gone */ }
        bump(erased, 'attachments');
    }
    if (attachments.length) attachmentPurges.send(attachments.map((a) => a.id)).catch(() => {});
    // The sounds the person made: their renders go as a deleted sound's do (a held render stays, and is counted with
    // the objects below), then the sound with its versions and moments. Sounds by others that quote the person's
    // objects are theirs: deleting those objects below marks them deleted (trigger 0055).
    const sounds = await db.prepare(`SELECT * FROM media_sounds WHERE owner_subject IN ${inList(owners)}`).all(...owners);
    if (sounds.length) {
        const { dropRenders } = require('./sounds/routes');
        for (const snd of sounds) {
            // Stopped first, so no read or render in flight makes it again.
            await db.prepare("UPDATE media_sounds SET status = 'deleted', deleted_by = 'owner', deleted_at = COALESCE(deleted_at, ov_now()), updated_at = ov_now() WHERE id = ?").run(snd.id);
            await dropRenders(snd);
            await db.tx(async () => {
                await db.prepare('DELETE FROM media_sound_inputs WHERE sound_id = ?').run(snd.id);
                await db.prepare('DELETE FROM media_sound_versions WHERE sound_id = ?').run(snd.id);
                await db.prepare('DELETE FROM media_sounds WHERE id = ?').run(snd.id);
            });
            bump(erased, 'sounds');
        }
    }
    await db.prepare(`DELETE FROM media_sound_renders WHERE owner_subject IN ${inList(owners)}`).run(...owners);
    await db.prepare(`DELETE FROM media_sound_encodes WHERE owner_subject IN ${inList(owners)}`).run(...owners);
    // Also the objects still named only by the person's app-local user id (ownership): listed after the sounds went, so
    // a render committed meanwhile is erased too.
    const mine = ownedObjects(who);
    const objs = await db.prepare(`SELECT * FROM media_objects WHERE ${mine.where} AND lifecycle_status != 'deleted' ORDER BY (kind = 'thumbnail'), created_at`).all(...mine.params);
    const held = [];
    for (const o of objs) {
        if (await eraseObject(db, o, erased)) continue;
        bump(retained, 'held_media');
        held.push(heldItem(o, subjects));
    }
    // Chat ownership bindings and legacy Chat creator attribution go with the erased person: Releases/ownership
    // transfers in Chat also clear through the internal route, this is the defense-in-depth Media-side erase. One
    // transaction under the ownership lock (a view in flight cannot write the person back), and a failure is thrown
    // so the deletion is redelivered instead of confirmed; only an old restore copy without the views tables skips.
    try {
        const cleared = await require('./views/unified').eraseChatOwners(subjects);
        if (cleared) erased.chat_view_owners = cleared;
    } catch (e) {
        if ((e?.cause?.code || e?.code) !== '42P01') throw e;
    }
    // The added lifetime view membership also goes with a signed-in viewer; aggregate counts name nobody.
    try {
        await require('./views/unified').eraseViewerMembership(subjects);
    } catch (e) {
        if ((e?.cause?.code || e?.code) !== '42P01') throw e;
    }
    // Other people's sounds over the person's media no longer name the person as the source's owner (those sounds were
    // marked deleted with their source, trigger 0055).
    await db.prepare(`UPDATE media_sound_inputs SET source_owner_subject = NULL WHERE source_owner_subject IN ${inList(subjects)}`).run(...subjects);
    // Markers the person set on a recording they have since handed over stay the new owner's, without the person's id.
    // Their own objects' markers went with them above; a held one's stay as they are until eraseReleased takes them.
    const markerKeys = subjects.map((s) => `user:${s}`);
    await db.prepare(`UPDATE media_timeline_markers m SET updated_by = NULL FROM media_objects o
        WHERE o.id = m.object_id AND m.updated_by IN ${inList(markerKeys)} AND NOT COALESCE(${mine.where}, false)`).run(...markerKeys, ...mine.params);
    // The recording's share.v1 row goes with the recording: ownership, memberships, requests and transfers.
    // share_log is the append-only audit trail and stays (ids only, no titles or content).
    for (const subject of subjects) {
        for (const sql of [
            'DELETE FROM share_members WHERE subject->>\'id\' = ?',
            'DELETE FROM share_access_requests WHERE subject->>\'id\' = ?',
            'DELETE FROM share_transfers WHERE from_subject->>\'id\' = ? OR to_subject->>\'id\' = ?',
            'DELETE FROM shares WHERE owner_subject->>\'id\' = ?',
        ]) {
            const params = sql.includes('to_subject') ? [subject, subject] : [subject];
            try { await db.run(sql, params); } catch { /* sharing tables absent in an old restore copy */ }
        }
    }
    try { require('./events').kick(); } catch { /* the relay polls anyway */ }
    return { erased, retained, held };
}

/**
 * Take a deleted person's Network id off the media their deletion kept under a hold and listed with its tenant's user
 * id (heldItem, a SOURCE_SYSTEMS tenant): that is the id the owner-subject job writes, and the item is still found by
 * the user id when the hold is released (stillTheirs). The job writes no deleted account's subject
 * (server/objects/owner-subject.js), yet one can land after the deletion's record: written by the previous release's
 * job, by a job batch that committed after the deletion took it back, or left by a stop between the record and the
 * take-back. So apply runs this for its deletion, and every owner-subject pass and the hourly sweep for all of them.
 * A record without a held list (the release before) names no user id to find an object by again, so it is left alone.
 * → the number of objects whose id was taken back
 */
async function unnameHeld(db, { deletionId = null } = {}) {
    const { SOURCE_SYSTEMS } = require('./objects/owner-subject');
    const recs = deletionId
        ? await db.prepare("SELECT id, subject, outcome FROM account_data_events WHERE id = ? AND kind = 'deletion'").all(deletionId)
        : await db.prepare("SELECT id, subject, outcome FROM account_data_events WHERE kind = 'deletion' AND outcome LIKE '%\"held\"%'").all();
    let taken = 0;
    for (const rec of recs) {
        const o = JSON.parse(rec.outcome || '{}');
        if (!Array.isArray(o.held)) continue;
        const subjects = Array.isArray(o.subjects) && o.subjects.length ? o.subjects : [rec.subject];
        for (const item of o.held) {
            if (!item || item.user == null || item.app == null || !Object.prototype.hasOwnProperty.call(SOURCE_SYSTEMS, String(item.app))) continue;
            taken += (await db.prepare(`UPDATE media_objects SET owner_subject = NULL, updated_at = ov_now()
                WHERE id = ? AND lifecycle_status != 'deleted' AND owner_subject IN ${inList(subjects)} AND COALESCE(owner_app, app_id) = ? AND owner_user_id = ?`)
                .run(String(item.id), ...subjects, String(item.app), String(item.user))).changes;
        }
    }
    return taken;
}

/**
 * What a deletion lists of a media object it kept under a hold: its id, and the owner it was found by when that is not
 * one of the deletion's subjects: an app-local owner (app:<app>:user:<id>, a sound's render made before the release
 * resolved Network subjects; never rewritten), or the tenant's own user id while the object has no owner_subject yet.
 * Each with its tenant, so a later sweep matches exactly that owner and nothing in another app.
 */
function heldItem(o, subjects) {
    if (o.owner_subject == null) return { id: o.id, app: o.owner_app || o.app_id, user: String(o.owner_user_id) };
    // Found by a subject that the owner-subject job filled in: its tenant's user id is kept too, so an operator rolling
    // that backfill back (owner_subject cleared, the same user) does not make it someone else's.
    if (subjects.includes(o.owner_subject)) return o.owner_user_id != null ? { id: o.id, app: o.owner_app || o.app_id, user: String(o.owner_user_id) } : { id: o.id };
    return { id: o.id, app: o.app_id, owner: o.owner_subject };
}

/** The SQL that a held item is still the person's: one of their subjects, or the very owner it was listed with. */
function stillTheirs(subjects, item) {
    const where = [`owner_subject IN ${inList(subjects)}`];
    const params = [...subjects];
    if (item.owner != null && item.app != null) { where.push('(owner_subject = ? AND app_id = ?)'); params.push(String(item.owner), String(item.app)); }
    if (item.user != null && item.app != null) { where.push('(owner_subject IS NULL AND COALESCE(owner_app, app_id) = ? AND owner_user_id = ?)'); params.push(String(item.app), String(item.user)); }
    return { where: `(${where.join(' OR ')})`, params };
}

/**
 * One media object of an erased person, as its delete route removes it → true, or false while it is under a retention
 * hold. The row goes before the bytes: its delete trigger refuses a hold placed since isHeld, and then no byte is gone.
 */
async function eraseObject(db, o, erased) {
    const done = await eraseObjectRow(db, o, erased);
    // Its timeline markers (highlights, chapters) go with it: an erased object's row stays (soft-deleted), and so would
    // updated_by, the owner who set them.
    // Its preview (excerpts of the text, findings) goes too, whichever way the row went.
    if (done) {
        await db.prepare('DELETE FROM media_timeline_markers WHERE object_id = ?').run(o.id);
        await db.prepare('DELETE FROM media_file_previews WHERE object_id = ?').run(o.id);
    }
    return done;
}

async function eraseObjectRow(db, o, erased) {
    const model = require('./objects/model');
    const bump = (k) => { erased[k] = (erased[k] || 0) + 1; };
    if (await model.isHeld(o.id)) return false;
    try {
        if (!o.legacy_ref) { await model.softDelete(o, { by: 'account_deleted' }); bump('objects'); return true; }
        if (o.kind === 'vod') {
            const vod = await db.prepare('SELECT * FROM vods WHERE object_id = ?').get(o.id);
            if (!vod) return true;
            await db.prepare('DELETE FROM vods WHERE id = ?').run(vod.id);
            await require('./public/search-documents').syncNow('vod', vod.id);   // out of Search now, not at the next sync
            if (vod.file_path) {
                require('./vod/vod-storage').deleteVodObjects(vod).catch((e) => console.warn(`[AccountData] VOD ${vod.id} remote cleanup:`, e.message));
                for (const p of [vod.file_path, vod.master_file_path]) { try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch { /* gone */ } }
            }
            bump('vods');
        } else if (o.kind === 'clip') {
            const clip = await db.prepare('SELECT * FROM clips WHERE object_id = ?').get(o.id);
            if (!clip) return true;
            await db.prepare('DELETE FROM clips WHERE id = ?').run(clip.id);
            await require('./public/search-documents').syncNow('clip', clip.id);
            try { if (clip.file_path && fs.existsSync(clip.file_path)) fs.unlinkSync(clip.file_path); } catch { /* gone */ }
            if (clip.storage_provider && clip.storage_provider !== 'local' && clip.storage_key) {
                require('./vod/vod-storage').deleteVodObjects(clip).catch((e) => console.warn(`[AccountData] clip ${clip.id} remote cleanup:`, e.message));
            }
            bump('clips');
        } else if (o.kind === 'file') {
            const row = await db.prepare('SELECT * FROM files WHERE object_id = ?').get(o.id);
            if (!row) return true;
            await db.prepare('DELETE FROM files WHERE key = ?').run(row.key);
            try { const p = require('./files/routes').filePathForKey(row); if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* gone */ }
            bump('files');
        } else if (o.kind === 'thumbnail') {
            await db.prepare("UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = COALESCE(deleted_at, ov_now()), updated_at = ov_now() WHERE id = ? AND lifecycle_status != 'deleted'").run(o.id);
            bump('thumbnails');
        } else {
            await model.softDelete(o, { by: 'account_deleted' });
            bump('objects');
        }
        return true;
    } catch (e) {
        if (/retention hold/.test(e.message)) return false;
        throw e;
    }
}

/**
 * Media a deletion kept under a retention hold is erased once the hold is released (by any path: the objects and admin
 * routes, a review overruled). The deletion's record (account_data_events.outcome) lists what it kept in `held`, with
 * the owner it was found by when that was not one of the subjects (heldItem: an app-local owner app:<app>:user:<id>, or
 * the tenant's user id while it had no Network id yet); an item is erased only while it still belongs to the person
 * (their subject, which the owner-subject job may since have filled in, or that same owner in the same tenant), and
 * leaves the list when it is erased or is no longer theirs. A deletion recorded before `held` existed has only the
 * count, not which objects: its first sweep takes up every object of the subject still there, found the way the
 * deletion found them (ownership, Network asked about app-local owners), erases the released ones and lists the ones
 * still held, so the count is never spent on another object; a failed lookup skips it until the next sweep. What is erased is
 * added up in `after_hold`; the confirmation Network has is unchanged. A failed erase keeps the item for the next
 * sweep. → { erased, still_held }
 */
async function eraseReleased(db = require('./db/database').getDb(), { resolve = networkResolve } = {}) {
    const out = { erased: 0, still_held: 0 };
    // Also while the owner-subject job is off: an id the previous release's job wrote is taken back (unnameHeld).
    const taken = await unnameHeld(db);
    if (taken) console.log(`[AccountData] took a deleted account's Network id back off ${taken} held object(s)`);
    const recs = await db.prepare("SELECT id, subject, outcome FROM account_data_events WHERE kind = 'deletion' AND outcome LIKE '%held_media%' ORDER BY applied_at").all();
    for (const rec of recs) {
        const o = JSON.parse(rec.outcome || '{}');
        const listed = Array.isArray(o.held);
        if (listed ? !o.held.length : !(Number(o.retained?.held_media) > 0)) continue;
        const subjects = Array.isArray(o.subjects) && o.subjects.length ? o.subjects : [rec.subject];
        let items = o.held;
        if (!listed) {
            let mine;
            try { mine = ownedObjects(await ownership(db, subjects, resolve)); } catch (e) { console.warn(`[AccountData] deletion ${rec.id}: owner lookup failed, kept for the next sweep:`, e.message); continue; }
            items = (await db.prepare(`SELECT * FROM media_objects WHERE ${mine.where} AND lifecycle_status != 'deleted' ORDER BY (kind = 'thumbnail'), created_at`)
                .all(...mine.params)).map((r) => heldItem(r, subjects));
        }
        const after = { ...(o.after_hold || {}) };
        const left = [];
        for (const item of items) {
            const theirs = stillTheirs(subjects, item);
            const obj = await db.prepare(`SELECT * FROM media_objects WHERE id = ? AND lifecycle_status != 'deleted' AND ${theirs.where}`).get(item.id, ...theirs.params);
            if (!obj) continue;
            let gone = false;
            try { gone = await eraseObject(db, obj, after); } catch (e) { console.warn(`[AccountData] deletion ${rec.id}: ${item.id} kept for the next sweep:`, e.message); }
            if (gone) out.erased++; else { out.still_held++; left.push(item); }
        }
        const next = JSON.stringify({ ...o, held: left, after_hold: after });
        if (next === rec.outcome) continue;
        // Written only over the outcome this sweep read: a sweep that ran meanwhile wins, and this one's erasures are
        // found already gone by the next.
        await db.prepare('UPDATE account_data_events SET outcome = ? WHERE id = ? AND outcome = ?').run(next, rec.id, rec.outcome);
        console.log(`[AccountData] deletion ${rec.id}: erased after its hold ${JSON.stringify(after)}`);
    }
    return out;
}

async function networkCall(path, body) {
    const clientSecret = process.env.OV_OAUTH_CLIENT_SECRET || '';
    if (!clientSecret) throw new Error('OV_OAUTH_CLIENT_SECRET is not set');
    const base = String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    if (!networkCall.tokens) {
        const { createServiceTokenClient } = require('openvibe-sdk/auth');
        networkCall.tokens = createServiceTokenClient({ tokenUrl: `${base}/oauth/token`, clientId: process.env.OV_OAUTH_CLIENT_ID || 'media', clientSecret });
    }
    const token = await networkCall.tokens.getToken({ audience: 'openvibe.network', scope: path.includes('/account-exports/') ? 'network.account.export.contribute' : 'network.account.deletion.confirm' });
    return fetch(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
}

/** One envelope → 'exported' | 'erased' | 'confirmed' | 'closed' | 'unchanged' | 'ignored:<why>'; throws to be redelivered. */
async function apply(ev, { db = require('./db/database').getDb(), send = networkCall, resolve = networkResolve } = {}) {
    if (!ev || !TOPICS.includes(ev.event_type)) return 'ignored:type';
    if (ev.source !== 'network') return 'ignored:source';
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    if (ev.event_type === 'network.account.export_requested') {
        if (!EXPORT_RE.test(String(p.export_id || '')) || !SUBJECT_RE.test(String(p.subject || ''))) return 'ignored:payload';
        const seen = await db.prepare('SELECT sent_at FROM account_data_events WHERE id = ?').get(p.export_id);
        if (seen && seen.sent_at) return 'unchanged';
        const part = await exportPart(db, [p.subject], { resolve });
        const res = await send(`/internal/account-exports/${p.export_id}/parts`, { subject: p.subject, ...part });
        const outcome = res.ok ? 'exported' : (res.status === 409 || res.status === 404 ? 'closed' : null);
        if (!outcome) throw new Error(`export part refused: ${res.status}`);
        await db.prepare(`INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, subject = excluded.subject, outcome = excluded.outcome, sent_at = excluded.sent_at, applied_at = ov_now_iso()`)
            .run(p.export_id, 'export', p.subject, JSON.stringify({ result: outcome, objects: part.files[0].content.length }), new Date().toISOString());
        return outcome;
    }
    if (!DELETION_RE.test(String(p.deletion_id || '')) || !SUBJECT_RE.test(String(p.subject || ''))) return 'ignored:payload';
    let rec = await db.prepare('SELECT * FROM account_data_events WHERE id = ?').get(p.deletion_id);
    let result = 'confirmed';
    if (!rec) {
        const subjects = [p.subject, ...(Array.isArray(p.aliases) ? p.aliases.filter((s) => SUBJECT_RE.test(String(s))) : [])];
        const sources = require('./broadcasts/private-source');
        const initiallyRevoked = new Set(await sources.revokeSubjectParts(db, subjects));
        const counts = await erase(db, subjects, { resolve });
        // Freeze any dedicated admission that won a race before the
        // generic tombstone. No legacy handler can confirm its private
        // bytes gone. Revoke before retrying any late canonical tombstone.
        const pending = await sources.revokeSubjectParts(db, subjects);
        if (pending.length) {
            if (pending.some((id) => !initiallyRevoked.has(id))) await erase(db, subjects, { resolve });
            throw Error('Dedicated recorder erasure is pending');
        }
        await db.prepare('INSERT INTO account_data_events (id, kind, subject, outcome) VALUES (?, ?, ?, ?)').run(p.deletion_id, 'deletion', p.subject, JSON.stringify({ ...counts, subjects }));
        // From this record on the owner-subject job writes none of these subjects. A kept object it named while the
        // deletion ran (Network asked before the record existed) loses that id again: it is still found by its
        // tenant's user id (heldItem), so eraseReleased takes it once the hold is released. A stop before this line is
        // caught up by the next owner-subject pass or hourly sweep (unnameHeld).
        await unnameHeld(db, { deletionId: p.deletion_id });
        console.log(`[AccountData] deletion ${p.deletion_id}: ${JSON.stringify({ erased: counts.erased, retained: counts.retained })}`);
        rec = await db.prepare('SELECT * FROM account_data_events WHERE id = ?').get(p.deletion_id);
        result = 'erased';
    }
    if (rec.sent_at) return 'unchanged';
    const o = JSON.parse(rec.outcome || '{}');
    const res = await send(`/internal/account-deletions/${p.deletion_id}/confirmations`, { subject: p.subject, completed_at: rec.applied_at, erased: o.erased || {}, retained: o.retained || {} });
    if (!res.ok && res.status !== 404) throw new Error(`confirmation refused: ${res.status}`);
    await db.prepare('UPDATE account_data_events SET sent_at = ? WHERE id = ?').run(new Date().toISOString(), p.deletion_id);
    return result;
}

module.exports = { apply, exportPart, erase, eraseReleased, unnameHeld, ownersOf, TOPICS };
