/**
 * OpenVibe.Media — recordings (docs/recordings.md): one playable video over a stream's parts.
 *
 * A recording is a native media object (kind 'asset', metadata { recording: true, virtual: true }) with a row in
 * media_recordings and its parts, in order, in media_recording_parts. It stores no bytes and has no VOD row: its HLS
 * timeline is its parts' source rows joined on every read (objects/timeline.js joinRows), through the same routes and
 * rules as any object (/o/<id>/master.m3u8), and a clip may sit on it (a window in recording time, across a join too).
 * The first part is the video's public face: its VOD row stays, lists hide the parts after it (db._vodConds), and its
 * answer carries `recording` so an app plays and counts the whole.
 *
 *   setParts(appId, key, parts, { title, state })   the recording for an app's key, with these parts (idempotent);
 *                                                    fewer than two parts: none (a part alone is its own video)
 *   forVod(appId, vodId)                            the recording a VOD is part of, with its place in it, or null
 *   get(appId, objectId) / byKey(appId, key)        a recording with its parts
 *   rowsOf(obj)                                     the joined source rows of a recording object ([] when a part has
 *                                                    no timeline yet: a recording plays whole or not at all)
 *   windowRows(obj, startMs, endMs)                 a clip's window of it: needs only the parts the window touches
 *   summaries(vodIds)                               the `recording` field of many VODs in one query (list answers)
 *   syncPart(vodId, { visibility, title })          a part's visibility is every part's and the recording's; the first
 *                                                    part's title is the recording's
 *   router                                          GET/PUT /api/v1/:app/recordings/:key, POST …/:key/close,
 *                                                    GET /api/v1/:app/recordings/object/:id
 */
'use strict';

const express = require('express');
const db = require('../db/database');
const model = require('../objects/model');
const { tenantAuth, namespaceGrant } = require('../auth');
const timelineAccess = () => require('../timelines/access');
const timelineError = () => Object.assign(new Error('Recording not found'), { status: 404, code: 'media.recording.not_found' });
const lockKey = (appId, key) => db.get('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))',
    ['media.timeline.association:' + appId + ':' + key]);

const KEY = /^[A-Za-z0-9:_.-]{1,120}$/;
const MAX_PARTS = 200;

const isRecording = (obj) => !!obj && obj.kind === 'asset' && model.parseJson(obj.metadata, {}).recording === true;

async function partsOf(objectId) {
    return await db.all(`SELECT p.seq, p.vod_id, p.gap_before_ms, p.stream_offset_ms, v.object_id, v.duration_seconds, v.title, v.visibility,
            v.thumbnail_url, v.created_at
        FROM media_recording_parts p LEFT JOIN vods v ON v.id = p.vod_id
        WHERE p.recording_object_id = ? ORDER BY p.seq`, [objectId]);
}

/** Each part's length in ms: its timeline's (exact), else its row's duration. */
async function partLengths(parts) {
    const ids = parts.map((p) => p.object_id).filter(Boolean);
    const spans = new Map();
    if (ids.length) {
        for (const r of await db.all(`SELECT object_id, MIN(start_ms) AS a, MAX(end_ms) AS b FROM media_timeline
                WHERE rendition = 'source' AND seq > 0 AND object_id = ANY(?) GROUP BY object_id`, [ids])) {
            spans.set(r.object_id, Number(r.b) - Number(r.a));
        }
    }
    return parts.map((p) => (spans.has(p.object_id) ? spans.get(p.object_id) : Math.round(Number(p.duration_seconds || 0) * 1000)));
}

/**
 * A recording's public answer: its object id, state, length and parts with their place (recording time, ms).
 * `hls: false` or `derive: false` skips discovery entirely for a side-effect-free plan read (no CMAF/rendition
 * work is queued and no timeline/HLS reads happen); other reads keep discovery, with derive on by default for a
 * v1 timeline.
 */
async function present(rec, { derive: deriveOpt = null, hls = true } = {}) {
    if (!rec) return null;
    const parts = await partsOf(rec.object_id);
    const lengths = await partLengths(parts);
    let at = 0;
    const out = parts.map((p, i) => {
        const part = { seq: p.seq, vod_id: Number(p.vod_id), start_ms: at, duration_ms: lengths[i], gap_before_ms: Number(p.gap_before_ms) || 0,
            ...(p.stream_offset_ms != null && { stream_offset_ms: Number(p.stream_offset_ms) }) };
        at += lengths[i];
        return part;
    });
    let info = null;
    if (hls && deriveOpt !== false) {
        const obj = await model.getObject(rec.object_id);
        const derive = deriveOpt === true || (deriveOpt == null && model.parseJson(obj?.metadata, {}).timeline_v1 !== true);
        info = await require('../objects/hls').discoveryForObject(obj, { derive }).catch(() => null);
    }
    return {
        id: rec.object_id, key: rec.group_key, state: rec.state, duration_ms: at, duration_seconds: Math.round(at / 1000),
        vod_id: out.length ? out[0].vod_id : null, parts: out, ...(info || {}),
        created_at: rec.created_at, updated_at: rec.updated_at,
    };
}

async function byKey(appId, key, options = {}) {
    const rec = await db.get('SELECT * FROM media_recordings WHERE app_id = ? AND group_key = ?', [appId, String(key)]);
    return rec ? await present(rec, options) : null;
}

async function get(appId, objectId, options = {}) {
    const rec = await db.get('SELECT * FROM media_recordings WHERE app_id = ? AND object_id = ?', [appId, String(objectId)]);
    return rec ? await present(rec, options) : null;
}

async function forVod(appId, vodId) {
    const p = await db.get(`SELECT r.* FROM media_recording_parts p JOIN media_recordings r ON r.object_id = p.recording_object_id
        WHERE p.vod_id = ? AND r.app_id = ?`, [Number(vodId), appId]);
    if (!p) return null;
    const rec = await present(p);
    const part = rec.parts.find((x) => x.vod_id === Number(vodId)) || null;
    return { recording: rec, part };
}

/**
 * The `recording` field of VOD answers, for many VODs in two queries: { recording_id, seq, parts, start_ms, duration_ms,
 * first_vod_id }. duration_ms is the whole recording's (its parts' row durations; the detail answer is exact).
 */
async function summaries(vodIds) {
    const ids = [...new Set((vodIds || []).map(Number).filter(Number.isFinite))];
    const out = new Map();
    if (!ids.length) return out;
    const mine = await db.all('SELECT recording_object_id, vod_id FROM media_recording_parts WHERE vod_id = ANY(?)', [ids]);
    if (!mine.length) return out;
    const recs = [...new Set(mine.map((r) => r.recording_object_id))];
    const all = await db.all(`SELECT p.recording_object_id, p.seq, p.vod_id, v.duration_seconds FROM media_recording_parts p
        LEFT JOIN vods v ON v.id = p.vod_id WHERE p.recording_object_id = ANY(?) ORDER BY p.recording_object_id, p.seq`, [recs]);
    const byRec = new Map();
    for (const r of all) { if (!byRec.has(r.recording_object_id)) byRec.set(r.recording_object_id, []); byRec.get(r.recording_object_id).push(r); }
    for (const m of mine) {
        const parts = byRec.get(m.recording_object_id) || [];
        let at = 0, start = 0, seq = 0;
        for (const p of parts) {
            if (Number(p.vod_id) === Number(m.vod_id)) { start = at; seq = p.seq; }
            at += Math.round(Number(p.duration_seconds || 0) * 1000);
        }
        out.set(Number(m.vod_id), { recording_id: m.recording_object_id, seq, parts: parts.length, start_ms: start, duration_ms: at,
            first_vod_id: parts.length ? Number(parts[0].vod_id) : null });
    }
    return out;
}

// The joined rows of a recording, kept a short while: every segment request of a player reads them. setParts clears
// its recording's entry; a part re-cut or packed shows within ROWS_TTL_MS.
const ROWS_TTL_MS = 20000;
const ROWS_MAX = 200;
const rowsCache = new Map();   // object id → { at, rows }

/**
 * The joined source rows of a recording object, or [] (not a recording, a part missing, a part with no timeline).
 * `fresh` skips the warm cache (a caller that answers for now, not a player); the fresh rows refill it.
 */
async function rowsOf(obj, { derive = true, fresh = false } = {}) {
    if (!isRecording(obj)) return [];
    const hit = fresh ? null : rowsCache.get(obj.id);
    if (hit && Date.now() - hit.at < ROWS_TTL_MS) return hit.rows;
    const rows = await joinedRows(obj, derive);
    if (rows.length) {
        if (rowsCache.size >= ROWS_MAX) rowsCache.delete(rowsCache.keys().next().value);
        rowsCache.set(obj.id, { at: Date.now(), rows });
    }
    return rows;
}

async function joinedRows(obj, derive) {
    const timeline = require('../objects/timeline');
    const parts = await partsOf(obj.id);
    if (parts.length < 2 || parts.some((p) => !p.object_id)) return [];
    const rows = [];
    for (const p of parts) rows.push(await timeline.list(p.object_id, timeline.SOURCE));
    if (rows.some((r) => !r.some((x) => Number(x.seq) > 0))) {
        // A part not cut yet: queue it (idempotent) and answer nothing until every part plays.
        if (!derive) return [];
        const hls = require('../objects/hls');
        for (const [i, r] of rows.entries()) if (!r.some((x) => Number(x.seq) > 0)) await hls.queueCmafOnce(obj.app_id, parts[i].object_id);
        return [];
    }
    return timeline.joinRows(rows);
}

/**
 * The parts a window [startMs, endMs) of recording time touches, at their place (present()'s lengths): { rows, lengths,
 * missing } with `rows` each touched part's source rows (null for a part outside the window) and `missing` the touched
 * parts with no media row yet ({ vod_id, object_id }). Null when obj is not a recording of two or more stored parts.
 */
async function windowPlan(obj, startMs, endMs) {
    if (!isRecording(obj)) return null;
    const timeline = require('../objects/timeline');
    const parts = await partsOf(obj.id);
    if (parts.length < 2 || parts.some((p) => !p.object_id)) return null;
    const lengths = await partLengths(parts);
    const rows = [], missing = [];
    let at = 0;
    for (const [i, p] of parts.entries()) {
        const touched = at < endMs && at + lengths[i] > startMs;
        at += lengths[i];
        if (!touched) { rows.push(null); continue; }
        const r = await timeline.list(p.object_id, timeline.SOURCE);
        if (!r.some((x) => Number(x.seq) > 0)) missing.push({ vod_id: Number(p.vod_id), object_id: p.object_id });
        rows.push(r);
    }
    return { rows, lengths, missing };
}

/**
 * The rows of a window of recording time (a clip over a recording): the whole join's window when every part plays,
 * else the join of only the parts the window touches, so a clip never waits for a part outside it. [] while a touched
 * part has no timeline; with `derive` that part (and only it) is queued for its cut. `fresh` reads the whole join past
 * its warm cache (rowsOf); the touched parts' rows are always read from the timeline.
 */
async function windowRows(obj, startMs, endMs, { derive = true, fresh = false } = {}) {
    const timeline = require('../objects/timeline');
    const whole = await rowsOf(obj, { derive: false, fresh });
    if (whole.length) return timeline.clipRows(whole, startMs, endMs);
    const plan = await windowPlan(obj, startMs, endMs);
    if (!plan) return [];
    if (plan.missing.length) {
        if (derive) for (const p of plan.missing) await require('../objects/hls').queueCmafOnce(obj.app_id, p.object_id);
        return [];
    }
    return timeline.clipRows(timeline.joinRows(plan.rows, { lengths: plan.lengths }), startMs, endMs);
}

const RANK = { private: 0, unlisted: 1, public: 2 };
/** A row's visibility as its readers see it: one of the three words, else is_public's (database.js, syncPart). */
const shownOf = (v) => (v && RANK[v.visibility] != null ? v.visibility : (v && Number(v.is_public) ? 'public' : 'private'));

/**
 * A part that joins a recording (setParts, attachTimelineVod) gets the recording's visibility, so one added after its
 * owner chose Private or Specific people does not start out public. Inside setParts' transaction, under the
 * recording's lock (syncPart takes the same one). The recording's visibility is the lowest of its object and of the
 * parts that stay (one left private before #886 counts); a recording formed now has its first part's. Each joining
 * part more visible than that gets it: its row, its object and its share row, as syncPart sets the other parts. Never
 * raised. A joining part is read again with its share row and row locked, in the share sheet's order (share row,
 * then row), so a choice saved on it meanwhile is the one compared, and `byId` is refreshed for the checks and the
 * recording object after this. A lowered part's own clips follow it (vod-clip-caps.js). Answers the lowered parts
 * ([{ id, to }]) and clips ([{ id, to, kind: 'clip' }]).
 */
async function joinAtRecordingVisibility(rec, prior, list, byId) {
    const ids = list.map((p) => p.vod_id);
    const staying = rec ? new Set((await partsOf(rec.object_id)).map((p) => Number(p.vod_id))) : new Set();
    const joining = ids.filter((id) => !staying.has(id)).sort((x, y) => x - y);
    if (!joining.length) return [];
    await db.all("SELECT resource_id FROM shares WHERE service = 'media' AND kind = 'vod' AND resource_id = ANY(?) ORDER BY resource_id FOR UPDATE",
        [joining.map(String)]);
    await db.all('SELECT id FROM vods WHERE id = ANY(?) ORDER BY id FOR UPDATE', [joining]);
    for (const f of await db.all('SELECT id, visibility, is_public FROM vods WHERE id = ANY(?)', [ids])) {
        const v = byId.get(Number(f.id));
        if (v) Object.assign(v, { visibility: shownOf(f), is_public: f.is_public });
    }
    let base = rec ? (prior && RANK[prior.visibility] != null ? prior.visibility : 'private') : byId.get(ids[0]).visibility;
    for (const id of staying) if (byId.has(id) && RANK[byId.get(id).visibility] < RANK[base]) base = byId.get(id).visibility;
    const lowered = [];
    for (const id of joining) {
        const v = byId.get(id);
        if (RANK[v.visibility] <= RANK[base]) continue;
        await require('../sharing').syncShareAudience(db.getDb(), 'vod', id, base);
        await db.setVodVisibility(id, base);   // the row and its object together
        Object.assign(v, { visibility: base, is_public: base === 'public' ? 1 : 0 });
        lowered.push({ id, to: base });
        // Its own clips follow it down, as a PUT of it would lower them (vod-clip-caps.js): row, object, share row.
        const syncAudience = async (kind, clipId, vis) => await require('../sharing').syncShareAudience(db.getDb(), kind, clipId, vis);
        for (const c of await require('./vod-clip-caps').capInTx(id, { syncAudience })) lowered.push({ id: c.id, to: c.to, kind: 'clip' });
    }
    return lowered;
}

/** The title a recording shows: the first part's, without a " (Part 1)" the app may have added. */
const baseTitle = (t) => String(t || 'Recording').replace(/\s*\(part \d+\)\s*$/i, '').slice(0, 200) || 'Recording';

/**
 * Make the recording for (appId, key) hold exactly `parts` ([{ vod_id, gap_before_ms?, stream_offset_ms? }], in order).
 * Every VOD must be this app's, finished or recording, and in no other recording. Two or more parts: the recording is
 * created or updated; fewer: an existing one is removed (its object deleted) and nothing is answered. Idempotent.
 */
async function setParts(appId, key, parts, { title = null, state = null, timeline = false } = {}) {
    if (!KEY.test(String(key || ''))) throw Object.assign(new Error('the key is 1-120 letters, digits and : _ . -'), { status: 400, code: 'media.recording.bad_key' });
    const list = (parts || []).map((p) => (typeof p === 'object' && p ? p : { vod_id: p }))
        .map((p) => ({ vod_id: Number(p.vod_id), gap_before_ms: Math.max(0, Math.round(Number(p.gap_before_ms) || 0)),
            stream_offset_ms: p.stream_offset_ms == null || !Number.isFinite(Number(p.stream_offset_ms)) ? null : Math.round(Number(p.stream_offset_ms)) }));
    if (list.length > MAX_PARTS) throw Object.assign(new Error(`at most ${MAX_PARTS} parts`), { status: 400, code: 'media.recording.too_many_parts' });
    if (list.some((p) => !Number.isFinite(p.vod_id)) || new Set(list.map((p) => p.vod_id)).size !== list.length) {
        throw Object.assign(new Error('parts are distinct VOD ids'), { status: 400, code: 'media.recording.bad_parts' });
    }
    const vods = list.length ? await db.all('SELECT id, app_id, object_id, title, visibility, user_id, clips_only, stream_id FROM vods WHERE id = ANY(?)', [list.map((p) => p.vod_id)]) : [];
    const byId = new Map(vods.map((v) => [Number(v.id), v]));
    for (const p of list) {
        const v = byId.get(p.vod_id);
        if (!v || v.app_id !== appId || v.clips_only) throw Object.assign(new Error(`VOD ${p.vod_id} is not one of this app's videos`), { status: 404, code: 'media.recording.vod_not_found' });
    }
    const raw = db.getDb();
    const objectId = await raw.tx(async () => {
        await lockKey(appId, key);
        const rec = await db.get('SELECT * FROM media_recordings WHERE app_id = ? AND group_key = ? FOR UPDATE', [appId, String(key)]);
        const prior = rec && await model.getObject(rec.object_id);
        const tracked = prior && model.parseJson(prior.metadata, {}).timeline_v1 === true;
        // Older Live writers may send fewer than two parts. A verified recording
        // is not deleted, shortened or reassigned by those grouping messages.
        if (tracked && !timeline) return prior.id;
        const lowered = list.length >= (timeline ? 1 : 2) ? await joinAtRecordingVisibility(rec, prior, list, byId) : [];
        if (timeline) {
            const first = byId.get(list[0]?.vod_id);
            if (!first || appId !== 'live' || String(key) !== 'stream:' + first.stream_id || first.user_id == null
                || list.some(p => {
                    const v = byId.get(p.vod_id);
                    return !v.object_id || Number(v.stream_id) !== Number(first.stream_id) || v.user_id !== first.user_id
                        || v.visibility !== first.visibility;
                }) || (prior && (prior.owner_user_id !== first.user_id || !timelineAccess().safe(prior)))) throw timelineError();
            if (rec) {
                const old = await partsOf(rec.object_id);
                if (old.some((p, i) => Number(p.vod_id) !== list[i]?.vod_id)) throw timelineError();
                if (tracked && old.length === list.length) return prior.id;
            }
        }
        const taken = list.length ? await db.all('SELECT vod_id, recording_object_id FROM media_recording_parts WHERE vod_id = ANY(?)', [list.map((p) => p.vod_id)]) : [];
        const other = taken.find((t) => !rec || t.recording_object_id !== rec.object_id);
        if (other) throw Object.assign(new Error(`VOD ${other.vod_id} is part of another recording`), { status: 409, code: 'media.recording.part_taken' });
        if (list.length < (timeline ? 1 : 2)) {
            if (rec) {
                await db.run('DELETE FROM media_recordings WHERE object_id = ?', [rec.object_id]);
                await model.updateObject(rec.object_id, { lifecycle_status: 'deleted', deleted_at: new Date().toISOString().replace('T', ' ').slice(0, 19) });
            }
            return null;
        }
        const first = byId.get(list[0].vod_id);
        const metadata = { recording: true, virtual: true, ...(timeline ? { timeline_v1: true } : {}), group_key: String(key), title: title ? String(title).slice(0, 200) : baseTitle(first.title) };
        let id = rec && rec.object_id;
        if (!id) {
            id = await model.createObject({ app_id: appId, kind: 'asset', visibility: first.visibility || 'public', lifecycle_status: 'ready',
                owner_app: appId, owner_user_id: first.user_id ?? null, mime_type: 'application/vnd.apple.mpegurl', metadata });
            await db.run('INSERT INTO media_recordings (object_id, app_id, group_key, state) VALUES (?, ?, ?, ?)', [id, appId, String(key), state === 'closed' ? 'closed' : 'open']);
        } else {
            // A regroup never widens who may see the recording: the owner opens it through syncPart (PUT /vods/:id, the
            // share sheet), which sets every part and the object. A part put first that joined before #1021 may still be
            // public in a private recording (recording-part-caps.js brings it down); it only ever lowers the object.
            const obj = await model.getObject(id);
            const was = RANK[obj.visibility] != null ? obj.visibility : 'private';
            const visibility = RANK[first.visibility] != null && RANK[first.visibility] < RANK[was] ? first.visibility : was;
            await model.updateObject(id, { metadata: { ...model.parseJson(obj.metadata, {}), ...metadata }, visibility });
            await db.run("UPDATE media_recordings SET state = COALESCE(?, state), updated_at = ov_now() WHERE object_id = ?", [state === 'closed' || state === 'open' ? state : null, id]);
        }
        await db.run('DELETE FROM media_recording_parts WHERE recording_object_id = ?', [id]);
        for (const [i, p] of list.entries()) {
            await db.run('INSERT INTO media_recording_parts (recording_object_id, seq, vod_id, gap_before_ms, stream_offset_ms) VALUES (?, ?, ?, ?, ?)',
                [id, i + 1, p.vod_id, p.gap_before_ms, p.stream_offset_ms]);
        }
        if (lowered.length) {
            const events = require('../events');
            await events.recordObjectChanges();
            events.kick();
            const hidden = lowered.filter((x) => x.to === 'private');
            if (hidden.length) {
                raw.afterCommit(async () => {
                    const pictures = require('../thumbnails/private-pictures');
                    for (const x of hidden) await pictures.rename(x.kind || 'vod', x.id).catch((err) => console.warn('[Recordings] pictures not renamed:', err.message));
                });
            }
        }
        return id;
    });
    for (const id of [...rowsCache.keys()]) rowsCache.delete(id);   // a recording's parts changed: read them again
    return objectId ? (timeline ? { id: objectId, key: String(key) } : await get(appId, objectId)) : null;
}

/**
 * The most a clip over this recording may show: the lowest visibility of the recording's object and of every part (a
 * missing object or part row counts as private). A part's visibility is the whole recording's since #886, but one made
 * private on its own share sheet before that left the first part and the object public, and a clip across the join
 * plays that part's bytes. visibleRecording above refuses a recording with any private part the same way.
 */
async function visibilityOf(objectId) {
    const rank = { private: 0, unlisted: 1, public: 2 };
    const shown = (vis, isPublic) => (rank[vis] != null ? vis : (Number(isPublic) ? 'public' : 'private'));
    const obj = await db.get('SELECT visibility FROM media_objects WHERE id = ?', [String(objectId)]);
    const parts = await db.all(`SELECT v.id, v.visibility, v.is_public FROM media_recording_parts p LEFT JOIN vods v ON v.id = p.vod_id
        WHERE p.recording_object_id = ?`, [String(objectId)]);
    let low = obj && rank[obj.visibility] != null ? obj.visibility : 'private';
    for (const v of parts) {
        const vis = v.id == null ? 'private' : shown(v.visibility, v.is_public);
        if (rank[vis] < rank[low]) low = vis;
    }
    return low;
}

async function attachTimelineVod(vod) {
    const stream = Number(vod?.stream_id), vodId = Number(vod?.id);
    if (vod?.app_id !== 'live' || !Number.isSafeInteger(stream) || stream <= 0 || !Number.isSafeInteger(vodId) || vodId <= 0) throw timelineError();
    const key = 'stream:' + stream;
    return db.getDb().tx(async () => {
        await lockKey('live', key);
        // Re-read under the same lock as the older grouping endpoint.
        const rec = await db.get('SELECT object_id FROM media_recordings WHERE app_id = ? AND group_key = ? FOR UPDATE', ['live', key]);
        const current = rec ? await partsOf(rec.object_id) : [];
        const parts = current.map(p => ({ ...p, vod_id: Number(p.vod_id) }));
        if (!parts.some(p => p.vod_id === vodId)) parts.push({ vod_id: vodId });
        return setParts('live', key, parts, { timeline: true });
    }, { retries: 1 });
}

async function close(appId, key) {
    await db.run("UPDATE media_recordings SET state = 'closed', updated_at = ov_now() WHERE app_id = ? AND group_key = ?", [appId, String(key)]);
    return await byKey(appId, key);
}

/**
 * A part changed: its visibility is the whole recording's (every part and the recording object follow; the app sets it
 * on one, through PUT /vods/:id or the share sheet), and the first part's title is the recording's.
 *
 * The visibility applied is the changed part's own column, read under a lock on the recording: two changes to its
 * parts apply one after the other, and a late call never puts back an older choice. The recording object (it plays
 * every part) changes first, in its own transaction, so a failure with the parts never leaves it behind; then the
 * other parts, each row with its object and (given `syncAudience`, sharing.js) its share row, the audience /v/<id>
 * obeys. The parts made private get new picture names once that commits.
 *
 * Any VOD, part of a recording or not: the clips cut from it (and from each other part) in its own time are never more
 * visible than it, lowered last in their own transaction (vod-clip-caps.js), so a failure there throws and the app's
 * retry of the same change lowers them then.
 */
async function syncPart(vodId, { visibility, title, syncAudience = null } = {}) {
    const raw = db.getDb();
    const outer = raw.inTransaction();
    const locked = async (fn) => await raw.tx(async () => {
        const p = await db.get('SELECT recording_object_id, seq FROM media_recording_parts WHERE vod_id = ?', [Number(vodId)]);
        if (!p) return;
        await db.get('SELECT object_id FROM media_recordings WHERE object_id = ? FOR UPDATE', [p.recording_object_id]);
        const own = await db.get('SELECT visibility, is_public FROM vods WHERE id = ?', [Number(vodId)]);
        const current = own ? (own.visibility || (Number(own.is_public) ? 'public' : 'private')) : 'private';
        await fn(p, ['public', 'unlisted', 'private'].includes(current) ? current : 'private');
        if (!outer) await require('../events').recordObjectChanges();
    });
    await locked(async (p, vis) => {
        if (visibility !== undefined) await model.updateObject(p.recording_object_id, { visibility: vis });
        if (title !== undefined && Number(p.seq) === 1) {
            const obj = await model.getObject(p.recording_object_id);
            await model.updateObject(p.recording_object_id, { metadata: { ...model.parseJson(obj.metadata, {}), title: baseTitle(title) } });
        }
    });
    const vods = [Number(vodId)];
    if (visibility !== undefined) {
        await locked(async (p, vis) => {
            const others = await db.all(`SELECT p.vod_id, v.visibility, v.is_public FROM media_recording_parts p JOIN vods v ON v.id = p.vod_id
                WHERE p.recording_object_id = ? AND p.vod_id <> ?`, [p.recording_object_id, Number(vodId)]);
            vods.push(...others.map((o) => Number(o.vod_id)));
            const hidden = [];
            const moved = [];
            for (const o of others) {
                await db.setVodVisibility(o.vod_id, vis);   // the row and its object together
                if (syncAudience) await syncAudience('vod', o.vod_id, vis);
                if ((o.visibility || (Number(o.is_public) ? 'public' : 'private')) !== vis) moved.push(o.vod_id);
                if (vis === 'private' && (o.visibility || (Number(o.is_public) ? 'public' : 'private')) !== 'private') hidden.push(o.vod_id);
            }
            // The clips cut in recording time over it are never more visible than it, as at their cut
            // (recording-clip-caps.js): lowered with the parts, in this transaction. Never raised.
            const hiddenClips = [];
            const lowered = [];
            const caps = require('./recording-clip-caps');
            const clips = await db.all(`SELECT id FROM clips WHERE recording_object_id = ? AND ${caps.SHOWN} <> 'private' ORDER BY id`, [p.recording_object_id]);
            for (const c of clips) {
                const done = await caps.capInTx(c.id, { syncAudience });
                if (done) lowered.push(done.id);
                if (done && done.to === 'private') hiddenClips.push(done.id);
            }
            // The other parts and the lowered clips are in line in Search once this commits (search-documents.js).
            if (moved.length || lowered.length) {
                raw.afterCommit(async () => {
                    const search = require('../public/search-documents');
                    await search.syncNow('vod', moved);
                    await search.syncNow('clip', lowered);
                });
            }
            // Made private: the parts' and clips' pictures get new names (thumbnails/private-pictures.js), once this commits.
            if (hidden.length || hiddenClips.length) {
                raw.afterCommit(async () => {
                    const pictures = require('../thumbnails/private-pictures');
                    for (const id of hidden) await pictures.rename('vod', id).catch((err) => console.warn('[Recordings] pictures not renamed:', err.message));
                    for (const id of hiddenClips) await pictures.rename('clip', id).catch((err) => console.warn('[Recordings] clip pictures not renamed:', err.message));
                });
            }
        });
        await raw.tx(async () => {
            // The recording first, as every change to it locks it (above, recording-clip-caps.js): then its VODs, then clips.
            const p = await db.get('SELECT recording_object_id FROM media_recording_parts WHERE vod_id = ?', [Number(vodId)]);
            if (p) await db.get('SELECT object_id FROM media_recordings WHERE object_id = ? FOR UPDATE', [p.recording_object_id]);
            const hidden = [];
            for (const id of vods) {
                for (const c of await require('./vod-clip-caps').capInTx(id, { syncAudience })) if (c.to === 'private') hidden.push(c.id);
            }
            if (!outer) await require('../events').recordObjectChanges();
            if (hidden.length) {
                raw.afterCommit(async () => {
                    const pictures = require('../thumbnails/private-pictures');
                    for (const id of hidden) await pictures.rename('clip', id).catch((err) => console.warn('[Recordings] clip pictures not renamed:', err.message));
                });
            }
        });
    }
    if (!outer) require('../events').kick();
}

// ── Routes (/api/v1/:app/recordings) ──
const router = express.Router({ mergeParams: true });
async function visibleRecording(req, rec) {
    if (!rec) return false;
    const obj = await model.getObject(rec.object_id);
    if (!obj || model.parseJson(obj.metadata, {}).timeline_v1 !== true) return !!obj;
    // This is the existing tenant-authenticated discovery DTO, not the v1
    // timeline. Keep its existing read capability during a mixed-version rollout.
    const readable = async (object, privateVod = false) => timelineAccess().safe(object) && object.app_id === req.appId
        && object.namespace === obj.namespace && (await namespaceGrant(req, 'read', object.namespace)).allowed
        && ((!privateVod && object.visibility !== 'private') || (req.authType === 'user'
            && req.userId != null && Number(object.owner_user_id) === Number(req.userId)));
    if (!await readable(obj)) return false;
    const parts = await partsOf(rec.object_id);
    if (!parts.length) return false;
    for (const p of parts) {
        if (!await readable(await model.getObject(p.object_id), p.visibility === 'private')) return false;
    }
    return true;
}

const fail = (res, err) => {
    if (err && err.status) return res.status(err.status).json({ error: err.message, code: err.code });
    console.error('[Recordings]', err && err.message);
    return res.status(500).json({ error: 'Failed' });
};

router.get('/object/:id', tenantAuth({ verb: 'read' }), async (req, res) => {
    try {
        const row = await db.get('SELECT * FROM media_recordings WHERE app_id = ? AND object_id = ?', [req.appId, req.params.id]);
        if (!await visibleRecording(req, row)) return res.status(404).json({ error: 'Recording not found', code: 'media.recording.not_found' });
        const rec = await present(row);
        rec.counts = rec.vod_id ? await require('../views/unified').countsFor({ service: 'media', kind: 'vod', id: String(rec.vod_id) }, { realFor: require('../views/real').tenantRealFor(req) }) : null;
        return res.json(require('../views/real').privateAnswer(res, rec));
    } catch (err) { return fail(res, err); }
});

router.get('/:key', tenantAuth({ verb: 'read' }), async (req, res) => {
    try {
        const row = await db.get('SELECT * FROM media_recordings WHERE app_id = ? AND group_key = ?', [req.appId, req.params.key]);
        if (!await visibleRecording(req, row)) return res.status(404).json({ error: 'Recording not found', code: 'media.recording.not_found' });
        const rec = await present(row);
        rec.counts = rec.vod_id ? await require('../views/unified').countsFor({ service: 'media', kind: 'vod', id: String(rec.vod_id) }, { realFor: require('../views/real').tenantRealFor(req) }) : null;
        return res.json(require('../views/real').privateAnswer(res, rec));
    } catch (err) { return fail(res, err); }
});

// Body: { parts: [vod_id | { vod_id, gap_before_ms?, stream_offset_ms? }], title?, state? }. Answers the recording, or
// { recording: null } when fewer than two parts were given (a part alone is its own video).
router.put('/:key', tenantAuth({ verb: 'write' }), async (req, res) => {
    if (req.authType !== 'app') return res.status(403).json({ error: 'only the owning app groups its videos' });
    try {
        const b = req.body || {};
        const rec = await setParts(req.appId, req.params.key, Array.isArray(b.parts) ? b.parts : [], { title: b.title || null, state: b.state || null });
        return res.json(rec || { recording: null });
    } catch (err) { return fail(res, err); }
});

router.post('/:key/close', tenantAuth({ verb: 'write' }), async (req, res) => {
    if (req.authType !== 'app') return res.status(403).json({ error: 'only the owning app closes a recording' });
    try {
        const rec = await close(req.appId, req.params.key);
        return rec ? res.json(rec) : res.status(404).json({ error: 'Recording not found', code: 'media.recording.not_found' });
    } catch (err) { return fail(res, err); }
});

module.exports = { isRecording, attachTimelineVod, setParts, close, get, byKey, forVod, summaries, rowsOf, windowPlan, windowRows, syncPart, visibilityOf, present, baseTitle, router };
