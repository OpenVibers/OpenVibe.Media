/**
 * OpenVibe.Media — Thumbnail API routes (mounted at /api/v1/:app/thumbnails)
 *
 * POST /:kind/:id  (upload or generate) → { url }
 *   kind = 'vod' | 'clip'  → multipart 'thumbnail' (or JSON { image: base64 })
 *                            uploads a custom image; with no image, the
 *                            thumbnail is (re)generated from the media file by a
 *                            thumbnail.regenerate job (server/jobs): the route queues
 *                            it (joining one already queued or running for the same
 *                            item), runs it at once and answers { url } as before.
 *                            ?async=1 answers 202 { job } without waiting.
 *                            A finished item whose picture is on disk answers
 *                            it ({ url, current: true }) with no job; ?force=1
 *                            makes a new one anyway. One whose file could not
 *                            be read just now keeps it too ({ unverified: true }).
 *   kind = 'live'|'stream' → upload only; stored under a stable per-app/id
 *                            filename so the URL survives refreshes.
 *
 * Public serving is at GET /t/:id (see public routes).
 */
'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db/database');
const thumbService = require('./thumbnail-service');
const { tenantAuth, tenantCors } = require('../auth');

const router = express.Router({ mergeParams: true });
router.use(tenantCors);

// Multer for raw image upload (max 2 MB)
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024 },
});

function _imageFromRequest(req) {
    if (req.file) return req.file.buffer;
    if (req.body && req.body.image) return req.body.image;
    return null;
}

router.post('/:kind/:id', tenantAuth({ verb: 'write', allowUser: true }), upload.single('thumbnail'), async (req, res) => {
    try {
        const kind = String(req.params.kind || '').toLowerCase();
        const id = String(req.params.id);
        // The id names a file (stream-<app>-<id>.jpg): Express decodes %2f in a route param, so only a plain id passes.
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ error: 'Invalid id' });
        const imageData = _imageFromRequest(req);

        // ── Live stream thumbnail (upload from the owning app's broadcaster) ──
        if (kind === 'live' || kind === 'stream') {
            if (!imageData) return res.status(400).json({ error: 'No image data provided' });
            const url = thumbService.saveLiveThumbnail(req.appId, id, imageData);
            if (!url) return res.status(400).json({ error: 'Invalid image data' });
            return res.json({ url });
        }

        if (kind !== 'vod' && kind !== 'clip') {
            return res.status(400).json({ error: "kind must be 'vod', 'clip', or 'live'" });
        }

        const numId = parseInt(id, 10);
        const row = kind === 'vod' ? await db.getVodById(numId, req.appId) : await db.getClipById(numId, req.appId);
        if (!row) return res.status(404).json({ error: `${kind} not found` });
        // Acting for one of the app's users (X-OV-User-Id): only that user's own VOD or clip. Someone
        // else's private one answers as a missing one would; anything else 403.
        if (req.authType === 'user' && !(row.user_id != null && String(row.user_id) === String(req.userId))) {
            if ((row.visibility || (row.is_public ? 'public' : 'private')) === 'private') return res.status(404).json({ error: `${kind} not found` });
            return res.status(403).json({ error: `Not your ${kind}` });
        }

        // Custom upload → save as the entity's thumbnail.
        if (imageData) {
            let buffer = Buffer.isBuffer(imageData)
                ? imageData
                : Buffer.from(String(imageData).replace(/^data:image\/\w+;base64,/, ''), 'base64');
            if (buffer.length < 4) return res.status(400).json({ error: 'Invalid image data' });
            const filename = `${kind}-${numId}-${Date.now()}.jpg`;
            fs.writeFileSync(path.join(thumbService.THUMB_DIR, filename), buffer);
            const url = `/t/${filename}`;
            const table = kind === 'vod' ? 'vods' : 'clips';
            // A chosen picture is not a frame of the video: no dark mark from an earlier judgement stays under it.
            await db.withObject(kind, numId, async () => await db.run(`UPDATE ${table} SET thumbnail_url = ?, picture_dark = NULL WHERE id = ?`, [url, numId]));   // row + objects together
            return res.json({ url });
        }

        // An audio-only recording is not refused here any more: the job makes the streamer's avatar card and marks the
        // row audio_only (Media#240 / R4). The old shortcut answered 404 media.no_video for every later ask, so a
        // recording that got one before this release can still be given a picture now.

        // A clip whose cut failed has no picture to take, and that does not change by asking: no job (thumbnail.js says
        // the same if one runs anyway).
        if (kind === 'clip' && row.status === 'failed' && !row.file_path) {
            return res.status(404).json({ error: 'Media file unavailable', code: 'media.clip_not_cut' });
        }

        // A finished item whose picture is on disk keeps it. Asking again (a page's image failing to load for a moment,
        // many visitors at once) made a new picture under a new name and deleted the old one, which emptied every page
        // and cached feed still naming it (11-18). A recording still being written is remade (Live's live-edge cadence),
        // and ?force=1 remakes one on purpose.
        const force = ['1', 'true'].includes(String(req.query.force || ''));
        const recording = kind === 'vod' && (row.is_recording === true || Number(row.is_recording) === 1);
        // A picture whose file could not be read just now (an I/O error, not a missing file) is kept too: a failed read
        // is no proof it is gone, and remaking it would delete the file every page still names.
        const picture = row.thumbnail_url ? thumbService.pictureState(row.thumbnail_url) : 'absent';
        if (!force && !recording && picture !== 'absent') {
            return res.json(picture === 'present' ? { url: row.thumbnail_url, current: true } : { url: row.thumbnail_url, current: true, unverified: true });
        }
        // Generate from the media file (local or presigned remote) as a thumbnail.regenerate job.
        const queue = require('../jobs/queue');
        const worker = require('../jobs/worker');
        const thumbnailJob = require('../jobs/thumbnail');
        if (!force && !recording) {
            const source = await thumbnailJob.checkSource(req.appId, kind, numId);
            if (!source.ok) return res.status(404).json({ error: 'Media file unavailable', code: 'media.unavailable', reason: source.message });
        }
        const r = await queue.enqueue({
            appId: req.appId, type: 'thumbnail.regenerate', objectId: row.object_id || null, params: { kind, id: numId },
            dedupeActive: true, maxAttempts: 1, createdBy: `app:${req.appId}${req.authType === 'user' ? `:user:${req.userId}` : ''}`,
            ownerUserId: req.authType === 'user' ? req.userId : null,
        });
        if (['1', 'true'].includes(String(req.query.async || ''))) {
            worker.kick();
            return res.status(202).json({ job: queue.jobPublic(r.job) });
        }
        if (r.created || r.job.status === 'queued') worker.runNow(r.job.id).catch(() => {});   // claims it unless someone already has
        const done = await queue.waitFor(r.job.id, 90 * 1000);
        if (!done || done.status === 'queued' || done.status === 'running') return res.status(202).json({ job: queue.jobPublic(done || r.job) });
        if (done.status === 'succeeded') {
            const result = queue.parseJson(done.result, {});
            if (result.skipped && result.reason === 'media_unavailable') return res.status(404).json({ error: 'Media file unavailable', code: 'media.unavailable', job_id: done.id, reason: result.message });
            return res.json({ url: result.url, job_id: done.id });
        }
        // the code lets a caller keep the answer for a day, like no_video (12-06: Live asked hourly, 172 jobs for one gone file)
        if (done.error_code === 'media_unavailable') return res.status(404).json({ error: 'Media file unavailable', code: 'media.unavailable', job_id: done.id });
        if (done.error_code === 'storage_unavailable') { res.set('Retry-After', '60'); return res.status(503).json({ error: 'Media storage is unavailable right now', code: 'media.storage_unavailable', job_id: done.id }); }
        if (done.error_code === 'no_video') return res.status(404).json({ error: 'The recording has no video', code: 'media.no_video', job_id: done.id });
        res.status(500).json({ error: 'Failed to generate thumbnail', job_id: done.id });
    } catch (err) {
        if (err && err.code === 'media_unavailable') return res.status(404).json({ error: 'Media file unavailable', code: 'media.unavailable' });
        if (err && err.code === 'media.job.too_many') {
            res.set('Retry-After', String(err.retryAfterS || 60));
            return res.status(429).json({ error: err.message });
        }
        console.error('[Thumbnails] Error:', err.message);
        res.status(500).json({ error: 'Failed to process thumbnail' });
    }
});

module.exports = router;
