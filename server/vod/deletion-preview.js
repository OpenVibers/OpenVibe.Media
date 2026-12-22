'use strict';
/**
 * What deleting a VOD would do, before anyone does it (plan 16, the owner 2026-12-12: "check for any related clips, AI
 * analysis, transcripts, timelines, thumbnails … and then ask the user with a list of related stuff they can additionally
 * delete"). GET /api/v1/:app/vods/:id/deletion-preview reads only: it changes nothing and deletes nothing.
 *
 * It answers for the VOD the delete would name, with the same rights as DELETE /:id (the app key, or acting for the
 * VOD's own user): its owner and exact creation time in UTC, that the delete cannot be undone, what stops it (a
 * retention hold) or what it would cut short (a recording or upload still going), what Media removes with it (its
 * stored copies, thumbnail, preview, timeline segments, chapters and highlights, transcript and AI overview), and every
 * clip cut from it with what happens to that clip. Media never deletes a clip with its VOD: a clip with bytes of its
 * own keeps playing, a virtual clip (played over the VOD's segments) stops, and a clip still being cut cannot finish.
 * The caller chooses which of them to delete too (DELETE /clips/:id). Comments, AI notes, Rundown entries, pastes and
 * feed items are other services' and are named, not counted.
 */

const db = require('../db/database');
const recorder = require('./recorder');
const chunkSessions = require('./chunk-sessions');
const vodStorage = require('./vod-storage');
const objects = require('../objects/model');
const { isoTime } = require('../iso-times');

const MAX_CLIPS = 500;   // listed one by one; `clips.total` is always the full count

/** What happens to a clip when its source VOD goes. */
async function clipAfter(clip) {
    if (clip.file_path || clip.storage_key) return 'keeps_playing';
    if (clip.storage_provider === 'timeline' && clip.object_id) {
        // Materialized: rows of its own, whose locations a source delete keeps (docs/materialized-clips.md).
        const own = await db.get('SELECT 1 AS x FROM media_timeline WHERE object_id = ? LIMIT 1', [clip.object_id]);
        if (own) return 'keeps_playing';
        if (clip.status === 'ready') return 'stops_playing';   // virtual: it plays the VOD's own segments
    }
    return clip.status === 'ready' ? 'stops_playing' : 'cannot_finish';
}

async function previewOf(vod) {
    const held = await objects.isHeldRow(vod);
    const recording = !!vod.is_recording || recorder.isRecording(vod.id);
    const uploading = !!(chunkSessions.sessions && chunkSessions.sessions.has(vod.id));

    // Stored copies the delete removes: the local file if it is on disk, and every configured remote (deleteVodObjects
    // tries each of them, with retries); a held VOD keeps all of its bytes.
    const copies = [];
    if (vod.file_path) {
        try { if (require('fs').existsSync(vodStorage.localPathForVod(vod))) copies.push('local'); } catch { /* */ }
        const provider = vodStorage.providerOf(vod);
        if (provider !== 'local') copies.push(provider);
        for (const p of ['b2', 'r2']) if (p !== provider && vodStorage.providerConfigured(p)) copies.push(`${p}_if_present`);
    }

    let segments = 0, chapters = 0, highlights = 0, derivatives = 0;
    if (vod.object_id) {
        segments = Number((await db.get('SELECT COUNT(*) AS n FROM media_timeline WHERE object_id = ?', [vod.object_id])).n) || 0;
        for (const m of await db.all('SELECT kind, COUNT(*) AS n FROM media_timeline_markers WHERE object_id = ? GROUP BY kind', [vod.object_id])) {
            if (m.kind === 'chapter') chapters = Number(m.n) || 0;
            if (m.kind === 'highlight') highlights = Number(m.n) || 0;
        }
        derivatives = Number((await db.get('SELECT COUNT(*) AS n FROM media_variants WHERE object_id = ?', [vod.object_id])).n) || 0;
    }

    const part = await db.get('SELECT recording_object_id FROM media_recording_parts WHERE vod_id = ?', [vod.id]);
    const otherParts = part ? Number((await db.get('SELECT COUNT(*) AS n FROM media_recording_parts WHERE recording_object_id = ? AND vod_id IS DISTINCT FROM ?',
        [part.recording_object_id, vod.id])).n) || 0 : 0;

    const clipRows = await db.all('SELECT * FROM clips WHERE vod_id = ? AND app_id = ? ORDER BY id', [vod.id, vod.app_id]);
    const counts = { keeps_playing: 0, stops_playing: 0, cannot_finish: 0 };
    const items = [];
    for (const c of clipRows) {
        const after = await clipAfter(c);
        counts[after]++;
        if (items.length < MAX_CLIPS) {
            items.push({
                id: c.id, title: c.title || null, user_id: c.user_id ?? null, auto_generated: Number(c.auto_generated) === 1,
                visibility: c.visibility || (Number(c.is_public) ? 'public' : 'private'), status: c.status || null,
                created_at: isoTime(c.created_at), after,
            });
        }
    }

    return {
        vod: {
            id: vod.id, title: vod.title || null, owner_user_id: vod.user_id ?? null, stream_id: vod.stream_id ?? null,
            created_at: isoTime(vod.created_at), timezone: 'UTC',
        },
        irreversible: true,
        can_delete: !held,
        blocked: held ? { code: 'media.object.held', reason: 'VOD is under a retention hold' } : null,
        // Still going: the delete would stop it and drop what it has so far.
        ongoing: { recording, upload: uploading, stops_on_delete: recording || uploading },
        goes_with_it: {
            copies,
            thumbnail: !!vod.thumbnail_url,
            preview: !!(vod.preview_url || vod.preview_webm_url),
            transcript: !!vod.ai_transcript,
            ai_overview: !!vod.ai_overview,
            timeline_segments: segments,
            chapters,
            highlights,
            derivatives,
        },
        // Other parts of the same recording are other VODs and stay.
        recording_parts_staying: otherParts,
        // Never deleted with the VOD: each one goes only when the caller deletes it (DELETE /clips/:id).
        clips: { total: clipRows.length, ...counts, items },
        not_counted_here: ['comments', 'ai_notes', 'rundown', 'pastes', 'feed'],
    };
}

module.exports = { previewOf, clipAfter, MAX_CLIPS };
