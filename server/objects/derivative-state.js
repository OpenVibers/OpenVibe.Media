/**
 * OpenVibe.Media — what one object really has stored: its thumbnail, hover preview and CMAF timeline (operator report).
 *
 * The ops report (server/me/ops.js) counts rows: a valid tier policy and an empty orphan list said nothing about
 * whether a recording's picture, preview or segments exist (12-05: none orphaned, the tier dry run clean, and several
 * items' previews, thumbnails and CMAF still not there). This answers per object, from the stored state:
 *
 *   thumbnail   the row's thumbnail_url and its file: present | absent | unknown (a read failed: not proof it is
 *               gone, thumbnail-service fileState) | none (no URL)
 *   preview     the MP4 and WebM files of preview_url / preview_webm_url, the same states, or not_expected when the
 *               preview job would make none (private, audio only, under 1.5 s: jobs/preview.js)
 *   cmaf        the source rendition's media_timeline rows: segments, the init, how many are durable, every local-only
 *               segment's file on this disk, and the end of the last segment against the item's duration. A
 *               materialized clip's own rows are judged the same way; a virtual object with none is not_applicable
 *   bytes       readiness.compute (a verified copy of the object itself)
 *
 * It reads; nothing is written, queued or repaired, and no provider is called: a durable segment counts as stored
 * because the job recorded it only after the provider confirmed its size. Local files are stat'ed (at most
 * MAX_LOCAL_CHECKS), so a restore drill without the bytes answers absent rather than present.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../db/database');
const config = require('../config');
const readiness = require('./readiness');

const MAX_LOCAL_CHECKS = 2000;
// A timeline that ends this much before the item's duration does not cover it (a cut that stopped early).
const SHORT_SLACK_MS = 10000;
const SHORT_SLACK_RATIO = 0.02;

/** present | absent | unknown for a local file: only ENOENT/ENOTDIR inside a readable folder proves it gone. */
function localState(file) {
    try { return fs.statSync(file).isFile() ? 'present' : 'absent'; } catch (err) {
        if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) return 'unknown';
        try { return fs.statSync(path.dirname(file)).isDirectory() ? 'absent' : 'unknown'; } catch (e) {
            return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'absent' : 'unknown';
        }
    }
}

/** The v1 row behind a vod/clip object, in the object's tenant: { kind, row } or null. */
async function sourceRow(obj) {
    const ref = require('./model').parseLegacyRef(obj.legacy_ref);
    const kind = ref && (ref.kind === 'vod' || ref.kind === 'clip') ? ref.kind : (obj.kind === 'vod' || obj.kind === 'clip' ? obj.kind : null);
    if (!kind) return null;
    const table = kind === 'vod' ? 'vods' : 'clips';
    let row = await db.get(`SELECT * FROM ${table} WHERE object_id = ? AND app_id = ? ORDER BY id LIMIT 1`, [obj.id, obj.app_id]);
    if (!row && ref && /^\d+$/.test(ref.id)) row = await db.get(`SELECT * FROM ${table} WHERE id = ? AND app_id = ?`, [Number(ref.id), obj.app_id]);
    return row ? { kind, row } : null;
}

function thumbnailOf(src) {
    if (!src) return { state: 'not_applicable', url: null };
    const thumbs = require('../thumbnails/thumbnail-service');
    const url = src.row.thumbnail_url || null;
    return { state: url ? thumbs.pictureState(url) : 'none', url };
}

function previewOf(src) {
    if (!src) return { state: 'not_applicable', mp4: null, webm: null };
    const thumbs = require('../thumbnails/thumbnail-service');
    const previews = require('../thumbnails/preview-service');
    const r = src.row;
    const file = (u) => {
        const url = u ? previews.normalizePreviewUrl(u) : null;
        return { url, state: url ? thumbs.pictureState(url) : 'none' };
    };
    const mp4 = file(r.preview_url);
    const webm = file(r.preview_webm_url);
    const visibility = r.visibility || (Number(r.is_public) ? 'public' : 'private');
    const expected = visibility !== 'private' && !r.audio_only && !(Number(r.duration_seconds) > 0 && Number(r.duration_seconds) < 1.5);
    return { state: mp4.state === 'none' && !expected ? 'not_expected' : mp4.state, mp4, webm };
}

async function cmafOf(obj, src) {
    const derive = require('../jobs/derive');
    const out = { hls_enabled: !!config.hls.enabled };
    if (!derive.isMediaObject(obj)) return { ...out, state: 'not_applicable' };
    const rows = await db.all("SELECT seq, durability, durable_provider, local_path, end_ms FROM media_timeline WHERE object_id = ? AND rendition = 'source' ORDER BY seq", [obj.id]);
    // A virtual object with no rows of its own plays from its source's timeline (a virtual clip) or its parts (a
    // recording). A materialized clip is virtual too (clipProjection), but its own rows are its bytes: judge them.
    if (readiness.isVirtual(obj) && !rows.length) return { ...out, state: 'not_applicable', note: 'virtual: it plays from its source\'s timeline' };
    const media = rows.filter(r => Number(r.seq) > 0);
    const local = { present: 0, absent: 0, unknown: 0, unchecked: 0 };
    let durable = 0;
    let checks = 0;
    for (const r of rows) {
        if (r.durability === 'durable' && r.durable_provider) { durable++; continue; }
        if (!r.local_path) { local.absent++; continue; }
        if (checks >= MAX_LOCAL_CHECKS) { local.unchecked++; continue; }
        checks++;
        local[localState(r.local_path)]++;
    }
    const durationMs = media.reduce((m, r) => Math.max(m, Number(r.end_ms) || 0), 0);
    const sourceSeconds = src ? Number(src.row.probe_duration_seconds) || Number(src.row.duration_seconds) || 0 : 0;
    const sourceMs = Math.round(sourceSeconds * 1000);
    const short = sourceMs > 0 && durationMs < sourceMs - Math.max(SHORT_SLACK_MS, sourceMs * SHORT_SLACK_RATIO);
    let state;
    if (!media.length) state = 'none';
    else if (!rows.some(r => Number(r.seq) <= 0)) state = 'no_init';
    else if (local.absent) state = 'files_missing';
    else if (local.unknown || local.unchecked) state = 'unknown';
    else if (short) state = 'short';
    else state = durable === rows.length ? 'durable' : 'local_only';
    return { ...out, state, segments: media.length, durable_rows: durable, local_files: local, duration_ms: durationMs, source_duration_ms: sourceMs || null };
}

/** The stored-derivative report of one object row (see the header). */
async function report(obj) {
    const src = await sourceRow(obj);
    const thumbnail = thumbnailOf(src);
    const preview = previewOf(src);
    const cmaf = await cmafOf(obj, src);
    const bytes = await readiness.compute(obj);
    return {
        object: { id: obj.id, app_id: obj.app_id, kind: obj.kind, legacy_ref: obj.legacy_ref || null, lifecycle_status: obj.lifecycle_status, visibility: obj.visibility },
        row: src ? { kind: src.kind, id: src.row.id, audio_only: !!src.row.audio_only } : null,
        bytes: { playable: bytes.playable, reason: bytes.reason, verified_copies: bytes.verified_copies },
        thumbnail,
        preview,
        cmaf,
        stored: {
            thumbnail: thumbnail.state === 'present',
            preview: preview.state === 'present',
            cmaf: cmaf.state === 'durable' || cmaf.state === 'local_only',
        },
        checked_at: new Date().toISOString(),
        note: 'Read from the rows and this disk: nothing is written, queued or repaired. unknown means a read failed, not that a file is gone.',
    };
}

/**
 * The object a request names: object_id (med_… or legacy ref), vod_id or clip_id, in tenant `appId` (null: any, for
 * Network staff). Never projects a row. → { obj } | { status, error }.
 */
async function target({ appId = null, object_id: objectId, vod_id: vodId, clip_id: clipId } = {}) {
    const model = require('./model');
    let obj = null;
    if (objectId != null && objectId !== '') {
        const key = String(objectId);
        obj = key.startsWith('legacy:') ? await model.getObjectByLegacyRef(key) : await model.getObject(key);
    } else {
        const pick = vodId != null && vodId !== '' ? ['vods', vodId] : clipId != null && clipId !== '' ? ['clips', clipId] : null;
        if (!pick) return { status: 400, error: 'object_id, vod_id or clip_id required' };
        if (!/^\d{1,15}$/.test(String(pick[1]))) return { status: 400, error: 'vod_id and clip_id are numbers' };
        const row = await db.get(`SELECT object_id, app_id FROM ${pick[0]} WHERE id = ?${appId ? ' AND app_id = ?' : ''}`, appId ? [Number(pick[1]), appId] : [Number(pick[1])]);
        obj = row && row.object_id ? await model.getObject(row.object_id) : null;
    }
    if (!obj || (appId && obj.app_id !== appId)) return { status: 404, error: 'No such object' + (appId ? ' in this app' : '') };
    return { obj };
}

module.exports = { report, target, localState, MAX_LOCAL_CHECKS };
