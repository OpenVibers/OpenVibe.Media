'use strict';
/**
 * What deleting a VOD would do, before anyone does it (plan 16, the owner 2026-12-12: "check for any related clips, AI
 * analysis, transcripts, timelines, thumbnails … and then ask the user with a list of related stuff they can additionally
 * delete"). GET /api/v1/:app/vods/:id/deletion-preview reads only: it changes nothing and deletes nothing.
 *
 * It answers for the VOD the delete would name, with the same rights as DELETE /:id (the app key, or acting for the
 * VOD's own user): its owner and exact creation time in UTC, that the delete cannot be undone, what stops it (a
 * retention hold) or what it would cut short (a recording or upload still going: active, stale or unknown), what Media
 * removes with it (the stored copies its inventory names, thumbnail, preview, playable timelines, chapters and
 * highlights, transcript and AI overview), the recording it is a part of (a recording plays whole or not at all), and
 * every clip that depends on it (UTC clips too) with what happens to that clip. Media never deletes a clip with its VOD: a clip with
 * bytes or a timeline of its own keeps playing, a virtual clip (a window over this VOD or its recording) stops, and a
 * clip still being cut cannot finish. The caller chooses which of them to delete too (DELETE /clips/:id). Comments, AI
 * notes, Rundown entries, pastes and feed items are other services' and are named, not counted.
 *
 * Clips are disclosed as the clip routes would: the app key sees every one of its clips; a call acting for a user sees
 * that user's own clips and other people's public, ready ones, and nothing (not even a count) of the rest.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('../db/database');
const recorder = require('./recorder');
const chunkSessions = require('./chunk-sessions');
const vodStorage = require('./vod-storage');
const objects = require('../objects/model');
const { isoTime } = require('../iso-times');

const MAX_CLIPS = 500;   // the most items one page lists; `clips.total` and the counts are always over every clip

const visibilityOf = (row) => row.visibility || (Number(row.is_public) ? 'public' : 'private');

/** Whether the caller may learn of this clip: the clip routes' rule (private = missing to anyone but its owner). */
function clipVisibleTo(clip, viewer) {
    if (viewer && viewer.app) return true;
    if (viewer && viewer.userId != null && clip.user_id != null && String(clip.user_id) === String(viewer.userId)) return true;
    return visibilityOf(clip) === 'public' && (clip.status || 'ready') === 'ready';
}

/**
 * What happens to a clip when its source VOD goes. `gone` is the set of objects the delete takes from under it: the
 * VOD's own and, when the VOD is a part, its recording's (no window over it plays once a part's VOD is gone).
 *   keeps_playing    its own bytes, or its own timeline rows (materialized), or a window over something else
 *   stops_playing    a virtual clip that plays now, over this VOD or its recording
 *   cannot_finish    still being cut, with no bytes of its own yet
 *   not_playing_now  it plays nothing today (failed, or no playable window), and the delete changes nothing
 */
async function clipAfter(clip, gone = new Set()) {
    const status = clip.status || 'ready';
    if (clip.file_path || clip.storage_key) return await fileClipPlays(clip) ? 'keeps_playing' : 'not_playing_now';
    if (status === 'processing' || status === 'pending') return 'cannot_finish';
    if (status !== 'ready' || !clip.object_id) return 'not_playing_now';
    const obj = await objects.getObject(clip.object_id);
    if (!obj) return 'not_playing_now';
    // Read fresh: a recording's joined rows are a 20 s warm cache for players, and a preview answers for now.
    const { rows, window } = await require('../objects/hls').timelineOf(obj, { derive: false, fresh: true });
    // A playable timeline has its init (seq 0) and at least one media segment; segments with no init play nothing.
    if (!rows.some((r) => Number(r.seq) === 0) || !rows.some((r) => Number(r.seq) > 0)) return 'not_playing_now';
    if (!window) return 'keeps_playing';   // materialized: rows of its own, whose bytes a source delete keeps
    return gone.has(String(window.sourceId)) ? 'stops_playing' : 'keeps_playing';
}

/**
 * Whether a clip with a file of its own has its bytes somewhere today: on this disk (its own path or the clips
 * directory), or a present copy on the remote provider its row names. A clip whose file is gone plays nothing.
 */
async function fileClipPlays(clip) {
    const provider = vodStorage.providerOf(clip);
    if (provider !== 'local' && clip.object_id) {
        const remote = await db.get("SELECT 1 AS ok FROM media_locations WHERE object_id = ? AND provider = ? AND state = 'present'",
            [clip.object_id, provider]);
        if (remote) return true;
    }
    if (!clip.file_path) return false;
    try {
        return fs.existsSync(clip.file_path) || fs.existsSync(path.join(config.vod.clipsPath, path.basename(clip.file_path)));
    } catch { return false; }
}

/**
 * The stored copies, from the VOD's inventory (media_locations, which every tier move and sync re-projects), checked
 * against the providers this node is configured for. The delete removes what is on disk and tries the VOD's key on
 * every configured remote (vod-storage.deleteVodObjects), so:
 *   removed      a present copy on a provider the delete reaches (the disk copy only while the file is there)
 *   unconfirmed  a provider the delete reaches where the inventory holds no present copy (one still pending):
 *                whatever is there by then goes, nothing is promised
 *   unreachable  a copy on a provider this node is not configured for: the delete cannot reach it, so it stays
 * The remotes the row itself says hold a copy (vod-storage.expectedRemotes, the delete's own rule) are always named;
 * a VOD with no inventory yet has its copies there.
 */
async function copiesOf(vod) {
    const removed = [], unconfirmed = [], unreachable = [];
    if (!vod.file_path) return { removed, unconfirmed, unreachable };
    let locations = [];
    if (vod.object_id) {
        locations = await db.all("SELECT provider, state FROM media_locations WHERE object_id = ? AND state <> 'missing' ORDER BY provider", [vod.object_id]);
    }
    const local = (() => { try { return fs.existsSync(vodStorage.localPathForVod(vod)) || fs.existsSync(vod.file_path); } catch { return false; } })();
    const present = new Set(locations.filter((l) => l.state === 'present').map((l) => l.provider));
    const named = new Set(locations.map((l) => l.provider));
    // The remotes the row says hold a copy (vod-storage.expectedRemotes: B2 once the VOD left local, R2 while it plays
    // from R2) are named even when the inventory lacks them: the delete reports such a copy on a remote this node is
    // not configured for as failed/not_configured, one that stays. With no inventory yet they are where its copies are.
    for (const p of vodStorage.expectedRemotes(vod)) {
        named.add(p);
        if (!locations.length) present.add(p);
    }
    // The delete removes what is on disk; a stale local row names nothing to remove.
    named.delete('local'); present.delete('local');
    if (local) removed.push('local');
    for (const p of [...named].sort()) {
        if (!vodStorage.providerConfigured(p)) unreachable.push(p);
        else if (present.has(p)) removed.push(p);
        else unconfirmed.push(p);
    }
    removed.sort();
    return { removed, unconfirmed, unreachable };
}

/** The VOD's timelines that play today: a rendition with an init and at least one media segment. */
async function playableTimelinesOf(objectId) {
    if (!objectId) return [];
    const rows = await db.all(`SELECT rendition,
            SUM(CASE WHEN seq > 0 THEN 1 ELSE 0 END) AS segments,
            SUM(CASE WHEN seq = 0 THEN 1 ELSE 0 END) AS inits,
            MIN(CASE WHEN seq > 0 THEN start_ms END) AS first_ms,
            MAX(CASE WHEN seq > 0 THEN end_ms END) AS last_ms
        FROM media_timeline WHERE object_id = ? GROUP BY rendition ORDER BY rendition`, [objectId]);
    return rows.filter((r) => Number(r.inits) > 0 && Number(r.segments) > 0)
        .map((r) => ({ rendition: r.rendition, segments: Number(r.segments), duration_ms: Number(r.last_ms) - Number(r.first_ms) }));
}

/** The recording this VOD is a part of, and what the delete does to it: a recording plays whole or not at all. */
async function recordingOf(vod) {
    const part = await db.get(`SELECT p.recording_object_id, p.seq FROM media_recording_parts p
        JOIN media_recordings r ON r.object_id = p.recording_object_id WHERE p.vod_id = ? AND r.app_id = ?`, [vod.id, vod.app_id]);
    if (!part) return null;
    const parts = await db.all(`SELECT p.vod_id, v.id AS present FROM media_recording_parts p LEFT JOIN vods v ON v.id = p.vod_id AND v.app_id = ?
        WHERE p.recording_object_id = ? ORDER BY p.seq`, [vod.app_id, part.recording_object_id]);
    const others = parts.filter((p) => Number(p.vod_id) !== Number(vod.id));
    const obj = await objects.getObject(part.recording_object_id);
    const recordings = require('./recordings');
    // Read fresh, not the players' 20 s warm cache: a part re-cut or gone since then changes the answer.
    const playsNow = !!obj && obj.lifecycle_status === 'ready'
        && (await recordings.rowsOf(obj, { derive: false, fresh: true })).some((r) => Number(r.seq) > 0);
    return {
        id: part.recording_object_id,
        part: Number(part.seq),
        parts: parts.length,
        // The other parts are other VODs and stay, each still playable on its own; a part already deleted is not counted.
        parts_staying: others.filter((p) => p.present != null).length,
        plays_now: playsNow,
        // A recording joins every part's timeline: with this part gone it plays nothing (recordings.js joinedRows).
        stops_playing: playsNow,
    };
}

/**
 * What the delete would cut short. Each one is `active` (bytes are arriving now), `stale` (Media holds it open but
 * nothing has arrived within its window), `unknown` (Media cannot tell) or `none`. The windows are the ones /api/ready
 * counts protected sessions with (vod/chunk-sessions.js, protected-sessions.js).
 *
 * A VOD that is a canonical broadcast part (media_broadcast_parts.legacy_vod_id) is written by the canonical recorder,
 * not by this process: its row keeps is_recording = 0 and no file_path (broadcasts/authority.js), so neither the
 * recorder map nor a file can tell. A part `writing` under a lease that has not run out is active; any other listed
 * part is unknown, as GET /:id/ingest answers it (broadcasts/legacy-protection.js: no age or mtime proves one idle).
 * The lookup failing throws (a 500), never "none".
 */
async function ongoingOf(vod, now = Date.now()) {
    const session = chunkSessions.sessions.get(vod.id) || chunkSessions.sessions.get(Number(vod.id)) || null;
    const upload = !session ? { state: 'none', last_activity_at: null }
        : { state: now - (session.lastChunkAt || 0) <= chunkSessions.CHUNK_SESSION_IDLE_MS ? 'active' : 'stale',
            last_activity_at: session.lastChunkAt ? new Date(session.lastChunkAt).toISOString() : null };

    let recording = { state: 'none', last_activity_at: null };
    const part = await db.get('SELECT state, lease_until_at FROM media_broadcast_parts WHERE legacy_vod_id = ?', [vod.id]);
    if (part) {
        const lease = part.lease_until_at == null ? NaN : new Date(part.lease_until_at).getTime();
        recording = { state: part.state === 'writing' && Number.isFinite(lease) && lease > now ? 'active' : 'unknown',
            last_activity_at: null, authority: 'canonical' };
    } else if (recorder.isRecording(vod.id)) recording = { state: 'active', last_activity_at: null };   // ffmpeg is writing it
    else if (Number(vod.is_recording) === 1) {
        if (upload.state === 'active') recording = { state: 'active', last_activity_at: upload.last_activity_at };
        else if (require('../drill').enabled) recording = { state: 'unknown', last_activity_at: null };   // a drill reads no file
        else {
            // A recording the database holds and no session in memory knows: open while its file still grows.
            let mtime = 0;
            try { mtime = vod.file_path ? fs.statSync(vod.file_path).mtimeMs : 0; } catch { mtime = 0; }
            if (!mtime) recording = { state: 'unknown', last_activity_at: null };
            else recording = { state: now - mtime < require('../protected-sessions').graceMs() ? 'active' : 'stale', last_activity_at: new Date(mtime).toISOString() };
        }
    }
    const states = [recording.state, upload.state];
    const stops = states.includes('active') ? true : states.includes('unknown') ? null : false;
    return { recording, upload, stops_on_delete: stops };
}

/**
 * Every clip that depends on this VOD: cut from it (vod_id), over the recording it is a part of (recording_object_id),
 * or an accepted UTC clip (clips.utc_clip, created with vod_id = null: clip/utc-store.js) whose canonical object is
 * this VOD's or its recording's, or whose pinned source is this VOD (media_utc_clips.source: pinObjectId, vodId). One
 * row per clip, in id order, of this app only.
 */
async function dependentClipsOf(vod, recordingId) {
    const rows = await db.all(`SELECT * FROM clips WHERE app_id = ? AND (vod_id = ? OR (recording_object_id IS NOT NULL AND recording_object_id = ?))
        ORDER BY id`, [vod.app_id, vod.id, recordingId]);
    const objectIds = [vod.object_id, recordingId].filter(Boolean);
    const utc = await db.all(`SELECT c.*, u.object_id AS utc_object_id FROM media_utc_clips u
        JOIN clips c ON c.id = u.clip_id AND c.app_id = u.app_id AND c.utc_clip
        WHERE u.app_id = ? AND (u.object_id = ANY(?) OR u.source->>'pinObjectId' = ANY(?) OR u.source->>'vodId' = ?)
        ORDER BY c.id`, [vod.app_id, objectIds, objectIds, String(vod.id)]);
    const byId = new Map(rows.map((c) => [Number(c.id), c]));
    for (const c of utc) if (!byId.has(Number(c.id))) byId.set(Number(c.id), c);
    return [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

/**
 * The preview. `viewer` is { app: true } for the app key, { userId } when acting for a user. `clipsLimit` (1..500) and
 * `clipsAfter` (a clip id) page the clip items; `clips.next_after` names the next page's cursor.
 */
async function previewOf(vod, { viewer = { app: true }, clipsLimit = MAX_CLIPS, clipsAfter = null } = {}) {
    // The delete's hold rule (objects.isHeldRow: a VOD row is held through its object), but a lookup that fails throws
    // (500) instead of reading as "not held": the preview never promises a delete it could not check.
    const held = vod.object_id ? await objects.isHeld(vod.object_id) : false;
    const ongoing = await ongoingOf(vod);
    const copies = await copiesOf(vod);
    const timelines = await playableTimelinesOf(vod.object_id);

    let chapters = 0, highlights = 0, derivatives = 0;
    if (vod.object_id) {
        for (const m of await db.all('SELECT kind, COUNT(*) AS n FROM media_timeline_markers WHERE object_id = ? GROUP BY kind', [vod.object_id])) {
            if (m.kind === 'chapter') chapters = Number(m.n) || 0;
            if (m.kind === 'highlight') highlights = Number(m.n) || 0;
        }
        derivatives = Number((await db.get('SELECT COUNT(*) AS n FROM media_variants WHERE object_id = ?', [vod.object_id])).n) || 0;
    }

    const recording = await recordingOf(vod);
    // A clip over the recording plays from the parts its window touches (recordings.windowRows), even while the
    // recording as a whole plays nothing; with any part's VOD gone no window over it plays (recordings.windowPlan), so
    // the recording goes from under every clip over it whether or not it plays whole now.
    const gone = new Set([vod.object_id, recording ? recording.id : null].filter(Boolean).map(String));

    // Every clip that depends on this VOD (dependentClipsOf). Only the caller's own and what anyone may see are disclosed.
    const clipRows = (await dependentClipsOf(vod, recording ? recording.id : null)).filter((c) => clipVisibleTo(c, viewer));
    const limit = Math.min(Math.max(Number.parseInt(clipsLimit, 10) || MAX_CLIPS, 1), MAX_CLIPS);
    const after = clipsAfter != null && Number.isFinite(Number(clipsAfter)) ? Number(clipsAfter) : null;
    const counts = { keeps_playing: 0, stops_playing: 0, cannot_finish: 0, not_playing_now: 0 };
    const items = [];
    let more = false;
    for (const c of clipRows) {
        const fate = await clipAfter(c, gone);
        counts[fate]++;
        if (after != null && Number(c.id) <= after) continue;
        if (items.length >= limit) { more = true; continue; }
        items.push({
            id: Number(c.id), title: c.title || null, user_id: c.user_id ?? null, auto_generated: Number(c.auto_generated) === 1,
            visibility: visibilityOf(c), status: c.status || null,
            over_recording: !!c.recording_object_id || (!!recording && c.utc_object_id === recording.id), utc: !!c.utc_clip,
            created_at: isoTime(c.created_at), after: fate,
        });
    }

    return {
        vod: {
            id: vod.id, title: vod.title || null, owner_user_id: vod.user_id ?? null, stream_id: vod.stream_id ?? null,
            created_at: isoTime(vod.created_at), timezone: 'UTC',
        },
        irreversible: true,
        can_delete: !held,
        blocked: held ? { code: 'media.object.held', reason: 'VOD is under a retention hold' } : null,
        ongoing,
        goes_with_it: {
            copies: copies.removed,
            thumbnail: !!vod.thumbnail_url,
            preview: !!(vod.preview_url || vod.preview_webm_url),
            transcript: !!vod.ai_transcript,
            ai_overview: !!vod.ai_overview,
            timelines,
            timeline_segments: timelines.reduce((n, t) => n + t.segments, 0),
            chapters,
            highlights,
            derivatives,
        },
        // A provider the delete tries where no present copy is known (a copy still pending): nothing promised either way.
        copies_unconfirmed: copies.unconfirmed,
        // A copy on a provider this node is not configured for: the delete cannot reach it, so it stays.
        copies_staying: copies.unreachable,
        recording,
        // Never deleted with the VOD: each one goes only when the caller deletes it (DELETE /clips/:id).
        clips: {
            scope: viewer && viewer.app ? 'all' : 'yours_and_public',
            total: clipRows.length, ...counts, limit, items, next_after: more && items.length ? items[items.length - 1].id : null,
        },
        not_counted_here: ['comments', 'ai_notes', 'rundown', 'pastes', 'feed'],
    };
}

module.exports = { previewOf, clipAfter, clipVisibleTo, ongoingOf, copiesOf, dependentClipsOf, MAX_CLIPS };
