'use strict';
/**
 * A VOD delete that also removes the related items its owner chose (plan 16), instead of a blind cascade.
 *
 * Without a list a VOD delete is what it always was: the VOD goes (its own transcript, AI overview and pictures are in
 * its row and go with it) and every clip cut from it stays. With `also_delete` (a JSON body array, or
 * ?also_delete=a,b) the owner names what else goes; everything not named stays:
 *   clips        every clip cut from this VOD
 *   clip:<id>    that clip; it must be cut from this VOD, in this app
 *   transcript   the transcript text the clips that stay carry from the VOD (not a held clip's)
 *   analysis     the AI overview the clips that stay carry from the VOD (not a held clip's)
 *   thumbnails   the VOD's pictures go with it anyway. A clip that stays keeps its own picture (the thumbnail backfill
 *                would make it again), so this is refused while any clip stays: choose that clip too, or leave it out.
 * Every check runs before anything changes; the clip rows, the cleared text and the VOD row go in one transaction.
 * Acting for a user (X-OV-User-Id), only that user's own clips are chosen or cleared, as DELETE /clips/:id allows.
 */
const db = require('../db/database');
const objects = require('../objects/model');

const KINDS = new Set(['clips', 'transcript', 'analysis', 'thumbnails']);
const MAX_ENTRIES = 500;

const isPrivate = (row) => (row.visibility || (row.is_public ? 'public' : 'private')) === 'private';
const bad = (status, code, error, extra = {}) => ({ status, body: { error, code, ...extra } });

/** The owner's list from the request: null when none was sent, { status, body } when it is unreadable. */
function parse(req) {
    const fromBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body) && req.body.also_delete !== undefined;
    let raw = fromBody ? req.body.also_delete : req.query.also_delete;
    if (raw === undefined) return null;
    if (!fromBody) raw = [].concat(raw).flatMap((s) => String(s).split(',')).filter((s) => s.trim() !== '');
    if (!Array.isArray(raw) || raw.length > MAX_ENTRIES || raw.some((s) => typeof s !== 'string')) {
        return bad(400, 'media.delete.bad_related', `also_delete must be a list of at most ${MAX_ENTRIES} words`);
    }
    const choice = { all: false, clipIds: new Set(), transcript: false, analysis: false, thumbnails: false, chosen: [] };
    const unknown = [];
    for (const entry of raw) {
        const word = entry.trim().toLowerCase();
        const m = /^clip:(\d{1,15})$/.exec(word);
        if (m) choice.clipIds.add(Number(m[1]));
        else if (KINDS.has(word)) { if (word === 'clips') choice.all = true; else choice[word] = true; }
        else { unknown.push(entry); continue; }
        if (!choice.chosen.includes(word)) choice.chosen.push(word);
    }
    if (unknown.length) return bad(400, 'media.delete.unknown_related', 'also_delete names something a VOD delete cannot remove', { unknown });
    return { choice };
}

/**
 * Which clips go and which stay, or the refusal. Reads only. A clip lookup that fails throws (nothing is deleted on
 * an empty answer that was really an error).
 */
async function plan(req, vod, choice) {
    const rows = await db.all('SELECT * FROM clips WHERE vod_id = ? AND app_id = ? ORDER BY id', [vod.id, vod.app_id]);
    const asUser = req.authType === 'user';
    const mine = (c) => !asUser || (c.user_id != null && String(c.user_id) === String(req.userId));
    // Someone else's private clip is not shown to a user, and naming it answers as a missing one would.
    const visible = rows.filter((c) => mine(c) || !isPrivate(c));
    const byId = new Map(visible.map((c) => [Number(c.id), c]));
    const missing = [...choice.clipIds].filter((id) => !byId.has(id));
    if (missing.length) return { refuse: bad(400, 'media.delete.not_related', 'These clips are not cut from this VOD', { clips: missing }) };
    const notYours = [...choice.clipIds].filter((id) => !mine(byId.get(id)));
    if (notYours.length) return { refuse: bad(403, 'media.delete.not_your_clip', 'Not your clip', { clips: notYours }) };

    const go = [], stay = [];
    for (const c of visible) {
        if (!(choice.all || choice.clipIds.has(Number(c.id))) || !mine(c)) stay.push(c);
        else if (await objects.isHeldRow(c)) stay.push({ ...c, _held: true });
        else go.push(c);
    }
    // A clip of someone else's that the user cannot see still stays; it only keeps the thumbnails refusal honest.
    if (choice.thumbnails && (stay.length || visible.length < rows.length)) {
        return { refuse: bad(422, 'media.delete.thumbnails_of_kept_clips', 'A clip you keep keeps its picture: choose that clip too, or leave thumbnails out',
            { clips: stay.map((c) => Number(c.id)) }) };
    }
    return { go, stay, mine, known: rows.map((c) => Number(c.id)), userId: asUser ? String(req.userId) : null };
}

/**
 * Delete the chosen clips, clear the chosen text from the clips that stay, and delete the VOD row, in one transaction.
 * Returns the outcome per clip; null when the VOD row was already gone (a delete that ran at the same time won),
 * { held } when a hold came in between, or { changed } when a clip was cut since the plan: then nothing changed.
 */
async function apply(vod, choice, { go, stay, mine, known, userId }) {
    const events = require('../events');
    const GONE = new Error('vod gone');
    const CHANGED = new Error('clips changed');
    // Acting for a user, a row is written only while it is still that user's (it may have changed since the plan).
    const own = userId == null ? '' : ' AND user_id IS NOT NULL AND CAST(user_id AS text) = ?';
    const ownArgs = userId == null ? [] : [userId];
    const clips = [];
    const deleted = [];
    let notDone = 0;
    try {
        await db.getDb().tx(async () => {
            // A clip cut after the plan was read is in neither list: stop, so nothing is removed or kept unseen.
            const now = await db.all('SELECT id FROM clips WHERE vod_id = ? AND app_id = ?', [vod.id, vod.app_id]);
            if (now.some((r) => !known.includes(Number(r.id)))) throw CHANGED;
            for (const c of go) {
                const r = await db.run(`DELETE FROM clips WHERE id = ? AND vod_id = ? AND app_id = ?${own}`, [c.id, vod.id, vod.app_id, ...ownArgs]);
                if (r.changes) deleted.push(c);
                // Not deleted here: gone already, or no longer this user's (then it stays, and is said to).
                const left = !r.changes && await db.get('SELECT 1 AS x FROM clips WHERE id = ?', [c.id]);
                if (left) notDone++;
                clips.push({ id: Number(c.id), result: r.changes ? 'deleted' : left ? 'kept_not_yours' : 'already_gone' });
            }
            for (const c of stay) {
                const chosen = choice.all || choice.clipIds.has(Number(c.id));
                const out = { id: Number(c.id), result: c._held ? 'kept_held' : !mine(c) ? 'kept_not_yours' : 'kept' };
                if (chosen && out.result !== 'kept') notDone++;   // chosen, but a hold or another owner keeps it
                for (const [kind, cols, col] of [['transcript', 'ai_transcript = NULL', 'ai_transcript'], ['analysis', 'ai_overview = NULL, ai_analyzed_at = NULL', 'ai_overview']]) {
                    if (!choice[kind]) continue;
                    if (!mine(c)) { out[kind] = 'kept_not_yours'; notDone++; continue; }
                    if (c._held) { out[kind] = 'kept_held'; notDone++; continue; }   // a held item is not changed at all
                    // Asked of the row as it is now, not of the plan's copy: text written since then goes too. The hold is
                    // asked in the same statement: no trigger guards an UPDATE, and a hold placed after the plan (or one
                    // the plan's lookup failed to see) keeps the text.
                    const r = await objects.withObject('clip', c.id, async () => await db.run(
                        `UPDATE clips SET ${cols} WHERE id = ? AND vod_id = ? AND app_id = ? AND ${col} IS NOT NULL${own} AND NOT ${db.heldSql('clips.object_id')}`,
                        [c.id, vod.id, vod.app_id, ...ownArgs]));
                    if (r.changes) { out[kind] = 'removed'; continue; }
                    // Not cleared: say why, from the row as it is now.
                    const now = await db.get(`SELECT user_id, ${col} AS text, ${db.heldSql('clips.object_id')} AS held FROM clips WHERE id = ?`, [c.id]);
                    const theirs = userId != null && !(now && now.user_id != null && String(now.user_id) === userId);
                    out[kind] = !now || now.text == null ? 'none' : theirs ? 'kept_not_yours' : now.held ? 'kept_held' : 'none';
                    if (out[kind] !== 'none') notDone++;
                }
                clips.push(out);
            }
            const v = await db.run('DELETE FROM vods WHERE id = ? AND app_id = ?', [vod.id, vod.app_id]);
            if (!v.changes) throw GONE;
            await events.recordObjectChanges();   // the deleted rows' media.object.deleted, same transaction
        });
    } catch (err) {
        if (err === GONE) return null;
        if (err === CHANGED) return { changed: true };
        // A hold placed after the plan was read: the delete triggers refused, and nothing of this delete was kept.
        if (/retention hold/.test(String(err && err.message))) return { held: true };
        throw err;
    }
    events.kick();
    const removeClipBytes = require('./clips-routes').removeClipBytes;
    for (const c of deleted) await removeClipBytes(c).catch((err) => console.warn(`[VOD] clip ${c.id} bytes:`, err.message));
    clips.sort((a, b) => a.id - b.id);
    const related = { chosen: choice.chosen, clips };
    if (choice.thumbnails) related.thumbnails = 'removed_with_vod';
    return { related, notDone };
}

module.exports = { parse, plan, apply };
