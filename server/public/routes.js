/**
 * OpenVibe.Media — Public serving routes (no auth unless the item is private)
 *
 * GET /v/:id             VOD playback: local stream w/ Range, or 302 presigned
 *                        B2/R2 (inherited logic). Live recordings serve the
 *                        fully-indexed .seekable sidecar for DVR. A browser
 *                        NAVIGATING here gets a watch page instead (see
 *                        pages.js — ?raw=1 always yields the bytes).
 * GET /c/:id             clip playback (same tiering/range logic + watch page)
 * GET /p/:slug           301 to OpenVibe.Community — pastes live there now
 * GET /p/:slug/raw       301 to OpenVibe.Community's raw text
 * GET /p/:slug/screenshot 301 to the screenshot's or avatar's media object (/o/<id>), else to Community
 * GET /t/:id             thumbnails (id = filename); ?w=&fmt= a resized WebP/AVIF/JPEG variant, or PNG up to 96 px (F4)
 * GET /f/:key            files with correct Content-Type + Range
 * GET /og-image.png      the site's share card
 * GET /robots.txt, /sitemap.xml, /llms.txt, /llms-full.txt   crawler files (crawl.js): the sitemap lists only
 *                        the watch pages Media is canonical for (public, not Live's, not AI clips)
 *
 * /v /c /t /f bytes carry X-Robots-Tag: noindex — the owning app has the
 * canonical page (the watch page says so with rel=canonical). Paste pages
 * redirect away: Community owns that URL now.
 */
'use strict';

const express = require('express');
const seoLib = require('openvibe-shared/seo');
const ovServe = require('openvibe-shared/serve');
const cache = require('openvibe-shared/cache-policy');
const path = require('path');
const fs = require('fs');
const config = require('../config');
const { parseRangeHeader } = require('../range-cap');
const db = require('../db/database');
const tools = require('../vod/media-tools');
const { optionalIdentity } = require('../auth');
const { pipeFile } = require('../objects/pipe-file');
const pages = require('./pages');
const sharingLib = require('../sharing');
const sourceVod = require('./source-vod');
const notFoundPage = require('./not-found-page');
const aiTraining = require('../ai-training');
const { canAccessPrivate } = require('./owner-access');
// A restore drill (MEDIA_DRILL) serves no stored bytes: every byte route answers 503 before it looks
// at a file path (the database's paths are production's files). Watch pages still render.
const drill = require('../drill');

const router = express.Router();
// /robots.txt, /sitemap.xml, /llms.txt, /llms-full.txt (server/public/crawl.js).
router.use(require('./crawl'));

const MIME_TYPES = {
    '.webm': 'video/webm', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
};

const views = require('../views/service');
// Views + unique views live in ../views/service (visit-based with a cooldown, hashed
// visitors, owner/bot/rate-limit exclusions). A playback session counts once: only the
// request for the first bytes, not every seek/range request.
async function trackUniqueView(kind, id, req, ownerUserId = null) {
    try { if (views.isInitialPlaybackRequest(req)) await views.recordView(kind, id, { req, ownerUserId }); } catch { /* non-critical */ }
}

/** public | unlisted | private. Rows without a visibility fall back to is_public (0 = private). */
function recordVisibility(record) {
    return record.visibility || (record.is_public ? 'public' : 'private');
}

/**
 * The single "no such thing" answer for every id-addressed route, used for private items too. A browser that
 * navigates there (or a link-preview crawler) gets the site's own 404 page; an API client or a player keeps the
 * JSON answer. The page never says what was asked for: a private item looks exactly like a missing one.
 */
function notFound(req, res) {
    if (pages.wantsHtmlPage(req)) {
        res.set('Cache-Control', 'no-store');
        return res.status(404).type('html').send(notFoundPage.renderNotFound());
    }
    return notFoundBytes(res);
}

/** The JSON answer for a byte route (a player, an API client): never a page. */
function notFoundBytes(res) {
    return res.status(404).json({ error: 'Not found' });
}

/** Pipe a file (or a byte range of it) to the response; objects/pipe-file.js closes it however the response ends. */
function sendFileStream(res, filePath, opts) {
    if (drill.enabled) { try { res.destroy(); } catch { /* */ } return null; }   // unreachable: every caller refuses first
    return pipeFile(res, filePath, opts);
}

function streamFileWithRange(req, res, filePath, extraHeaders = {}, { completeOpenEnded = true } = {}) {
    if (drill.refuseBytes(res)) return;
    const stat = fs.statSync(filePath);
    const range = req.headers.range;
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    const parsed = parseRangeHeader(range, stat.size, { completeOpenEnded });
    if (parsed === false) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, ...extraHeaders });
        return res.end();
    }
    if (parsed) {
        const { start, end } = parsed;
        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': contentType,
            'X-Content-Type-Options': 'nosniff',
            ...extraHeaders,
        });
        sendFileStream(res, filePath, { start, end });
    } else {
        res.writeHead(200, {
            'Content-Length': stat.size,
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
            'X-Content-Type-Options': 'nosniff',
            ...extraHeaders,
        });
        sendFileStream(res, filePath);
    }
}

// ── Downloads (?download) ────────────────────────────────────
// `?download` asks for a recording's or clip's bytes as an attachment, so a browser saves them instead of playing them
// (OpenVibe.Video's Download menu, through Live's /api/vods/:id/download-url). `?name` names the file; the real extension
// is added. A file on disk is sent with the header, a copy in B2/R2 is a presigned URL the store answers with it, and a
// virtual clip (no file of its own, F3.5) is its playlist remuxed into one MP4 as it is sent.
const REMUX_MAX = 2;               // virtual clips remuxed at once; more wait (503, Retry-After)
const REMUX_KILL_MS = 120000;      // a clip is at most a minute or two: a remux that runs longer is stuck
let _remuxing = 0;
// ffmpeg's HLS reader on a segment it could not read: it skips the segment and still exits 0, so the file has a hole.
// A segment whose answer ended before its Content-Length is read only as far as it came, with nothing else said.
const REMUX_SKIPPED = /Failed to open segment|failed too many times, skipping|Stream ends prematurely/;
// The X-OV-Remux header each running remux sends on its own reads (ffmpeg -headers), a random value per remux. A
// segment it reads from a cloud copy is then fetched whole and checked by Media (objects/routes.js sendSegmentRow)
// instead of redirected: a copy reset in the middle of its answer is read by ffmpeg as a short segment without a word.
// Each value maps to its remux's stop(why).
const _remuxReads = new Map();

const remuxOf = (req) => {
    const value = req && req.headers ? req.headers['x-ov-remux'] : null;
    return typeof value === 'string' ? _remuxReads.get(value) || null : null;
};

/** Whether this request is one of a running download remux's own reads (its X-OV-Remux value). */
function isRemuxRead(req) {
    return !!remuxOf(req);
}

/**
 * Called by Media's HLS routes (objects/routes.js hlsRoute) on every request: when it is a running download remux's
 * own read and Media's answer to it fails (4xx/5xx) or ends before it is whole (a file that failed while it was sent,
 * a reset connection), that remux stops and its download is cut. ffmpeg says nothing of a reset answer and only a
 * warning of the others, and goes on with the next segment either way.
 */
function watchRemuxRead(req, res) {
    const stop = remuxOf(req);
    if (!stop) return;
    res.once('close', () => {
        const what = String(req.originalUrl || req.url || '').split('?')[0].slice(0, 120);
        if (res.statusCode >= 400) stop(`its read of ${what} answered ${res.statusCode}`);
        else if (!res.writableFinished) stop(`its read of ${what} broke off`);
    });
}

/** The file name ?name asks for: no control, quote or path characters, at most 150 characters. '' when none. */
function downloadBase(name) {
    return String(name || '').replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
}

/** The Content-Disposition of a ?download request (null otherwise): attachment, an ASCII name and the UTF-8 one. */
function downloadDisposition(req, kind, record, ext) {
    if (!req.query || req.query.download == null) return null;
    const file = `${downloadBase(req.query.name) || `${kind}-${record.id}`}${ext || ''}`;
    const ascii = file.replace(/[^\x20-\x7e]/g, '_');
    const utf8 = encodeURIComponent(file).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/**
 * A virtual clip as one MP4: ffmpeg copies its own playlist (/o/<object>/source/index.m3u8 over loopback, signed when
 * the clip is closed) into a fragmented MP4 piped to the reader, so it starts at once and no file is kept. The headers
 * go out with the first bytes: a remux that fails before them is a 502 the caller can show. One that fails after them
 * (a segment it could not read, ffmpeg's own error, the stuck-remux kill) cuts the connection instead of ending the
 * answer, so the browser marks the download failed rather than saving a clip with a hole or a missing end as whole.
 */
function sendVirtualClipFile(req, res, record, closed, disposition, membersOnly = false, robots = 'noindex') {
    if (_remuxing >= REMUX_MAX) {
        res.set('Retry-After', '5');
        return res.status(503).json({ error: 'Other downloads are being prepared: try again in a few seconds' });
    }
    let query = '';
    if (closed) {
        const signed = new URL(require('../objects/signing').signedPlaylistUrl(record.object_id).url);
        query = `?exp=${encodeURIComponent(signed.searchParams.get('exp'))}&sig=${encodeURIComponent(signed.searchParams.get('sig'))}`;
    }
    const src = `http://127.0.0.1:${config.port}/o/${encodeURIComponent(record.object_id)}/source/index.m3u8${query}`;
    _remuxing++;
    const readToken = require('crypto').randomBytes(16).toString('hex');
    let released = false;
    const release = () => { if (!released) { released = true; _remuxing--; _remuxReads.delete(readToken); } };
    // 'warning', not 'error': ffmpeg's HLS reader skips a segment it cannot open with only a warning and exits 0.
    const ff = require('child_process').spawn('ffmpeg', ['-hide_banner', '-loglevel', 'warning', '-headers', `X-OV-Remux: ${readToken}\r\n`, '-i', src,
        '-map', '0:v:0?', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
    let started = false;
    let lastErr = '';
    let broken = false;
    const stop = (why) => {
        if (broken || released) return;
        broken = true;
        lastErr = why.slice(0, 200);
        try { ff.kill('SIGKILL'); } catch { /* */ }
    };
    _remuxReads.set(readToken, stop);
    const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch { /* */ } }, REMUX_KILL_MS);
    ff.stderr.on('data', (d) => {
        const text = String(d);
        if (broken) return;   // the reason it was stopped stays the one logged
        lastErr = text.trim().split('\n').pop().slice(0, 200) || lastErr;
        if (REMUX_SKIPPED.test(text)) stop(text.trim().split('\n').find((l) => REMUX_SKIPPED.test(l)));
    });
    ff.stdout.on('data', (chunk) => {
        if (broken) return;
        if (!started) {
            started = true;
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Disposition': disposition, 'Cache-Control': closed || membersOnly ? 'private, no-store' : 'private, max-age=0',
                'X-Robots-Tag': robots, 'X-Content-Type-Options': 'nosniff' });
        }
        if (!res.write(chunk)) { ff.stdout.pause(); res.once('drain', () => ff.stdout.resume()); }
    });
    const end = (code) => {
        clearTimeout(timer);
        release();
        const ok = code === 0 && !broken;
        if (started && ok) return res.end();
        if (!ok) console.warn(`[Public] clip ${record.id} download remux failed${started ? ' after it started' : ''}: ${lastErr || `exit ${code}`}`);
        // The headers (and some bytes) are out: only a cut connection tells the browser the file is not whole.
        if (started) return res.destroy();
        if (!res.headersSent) res.status(502).json({ error: 'The clip could not be prepared for download' });
    };
    ff.on('close', end);
    ff.on('error', () => end(-1));
    res.on('close', () => { if (ff.exitCode == null) { try { ff.kill('SIGKILL'); } catch { /* */ } } });
}

/**
 * Serve a vods/clips row: local file (Range + live-DVR sidecar) or 302
 * presigned B2/R2 — the inherited playback logic.
 */
async function serveMediaRecord(kind, record, req, res) {
    const vodStorage = require('../vod/vod-storage');

    // A developer project's sandbox tenant is never public (ADR-014): its rows read as private whatever their column
    // or a share row says, so only the owning app or a signed URL gets past the gate below, as on /f/:key.
    const sandbox = await db.isSandboxTenant(record.app_id);
    const visibility = sandbox ? 'private' : recordVisibility(record);
    const sharing = req.app && req.app.locals ? req.app.locals.sharing : null;
    // The share row is the audience authority for an item that has one; a legacy row keeps the column.
    let audience = visibility === 'private' ? 'private' : visibility === 'unlisted' ? 'link' : 'public';
    let onList = false;
    // A share read that failed leaves the column's audience for entry (as before), but is not evidence that the
    // item is public: the page then sends nothing out on its behalf (pages.relatedQueryAllowed).
    let shareRead = true;
    if (sharing && !sandbox) {
        try {
            const share = await sharing.shareOf(kind, record.id);
            if (share && ['public', 'link', 'people', 'private'].includes(share.audience)) audience = share.audience;
            if (audience === 'people' || audience === 'private') onList = await sharing.canView(kind, record.id, req.shareClaims);
        } catch (err) { shareRead = false; console.warn('[Public] share audience:', err.message); }
    }
    // A member of a Specific-people item reads it like its owner; everybody else gets exactly the answer
    // a missing id gets — on the page as the gate, on the bytes as a 404 (never a 403 that names it).
    if (audience === 'people' && !onList && !canAccessPrivate(record, req, kind)) {
        if (pages.wantsHtmlPage(req)) {
            const claims = req.shareClaims || null;
            res.set('Cache-Control', 'no-store');
            return res.status(404).type('html').send(pages.renderShareGate(kind, record.id, {
                signedInAs: claims && claims.username ? String(claims.username) : null,
                signInUrl: `/auth/login?next=${encodeURIComponent(req.originalUrl || req.url || '')}`,
            }));
        }
        // A member could cache these bytes in a browser or a shared cache; the unsigned answer is an
        // empty 404, so nothing about the recording travels with it.
        res.set('Cache-Control', 'private, no-store');
        return res.status(404).end();
    }
    if (audience === 'private' && !onList && !canAccessPrivate(record, req, kind)) {
        // Exactly the answer a missing id gets: a 403 here told anyone probing ids which private
        // recordings exist (and, through the basename form of /v, which file names are real).
        return notFound(req, res);
    }
    // A reader let through a closed gate (private, a sandbox tenant's row, Specific people) by this row's own signed
    // link keeps that signature on the page's player and download link: they come back here with ?raw=1 and would
    // otherwise be refused while the link is still valid. The page's public metadata (og:video, structured data)
    // keeps the bare URL, and the signature is only the one this request already carried and proved for this row.
    let signedQuery = null;
    if ((audience === 'private' || audience === 'people') && req.query && typeof req.query.exp === 'string' && typeof req.query.sig === 'string'
        && require('../objects/signing').verifyMedia(kind, record.id, req.query.exp, req.query.sig)) {
        signedQuery = `exp=${encodeURIComponent(String(req.query.exp))}&sig=${encodeURIComponent(String(req.query.sig))}`;
    }

    // The uploader (for a clip, also the owner of its source VOD) turned off "Use my public posts for AI training"
    // (server/ai-training.js): noai, noimageai. The page may wait for the check; bytes take only the answer already
    // kept, never a Network call of their own.
    const train = await aiTraining.mayTrain(await aiTraining.ownersOfRecord(kind, record), { wait: pages.wantsHtmlPage(req) });
    const noindex = { 'X-Robots-Tag': aiTraining.robots('noindex', train) };

    // A virtual clip (F3.5) has no file: its bytes are its HLS playlist over the source's timeline. Every reader allowed
    // here (public, the owner, or a 'getc' URL from GET /api/clips/:id/signed-url) is sent to the master playlist,
    // signed for a closed clip with the clip's own 'hls' token, which reaches only the segments inside the clip's
    // window. A browser navigating to an open clip gets the canonical watch page instead (it has the player and
    // the SEO; this site's own watch page cannot: it has no bytes for the ?raw=1 its player asks for).
    if (kind === 'clip' && !record.file_path && record.storage_provider === 'timeline') {
        // A closed clip (private, or a sandbox tenant's) plays through a signed playlist: only a reader
        // holding a signed link can open it, and the canonical page cannot show it to them.
        const closed = visibility === 'private';
        // A browser NAVIGATING to a shared virtual clip gets the canonical watch page (OpenVibe.Video for
        // Live's items, the owning app's page otherwise): a virtual clip has no bytes for a watch page of
        // its own — its player and download link name ?raw=1 bytes it does not have — and that page plays it.
        // No view is counted for it (a view is for bytes); every other reader keeps the playlist below.
        if (!closed && pages.wantsHtmlPage(req)) {
            const canonical = pages.canonicalPageUrl(kind, record);
            if (canonical) {
                res.set({ 'Cache-Control': audience === 'people' ? 'private, no-store' : 'private, max-age=0', ...noindex });
                return res.redirect(302, canonical);
            }
        }
        if (drill.refuseBytes(res)) return;
        if (!config.hls.enabled || !record.object_id || record.status !== 'ready') return res.status(404).json({ error: 'Media file unavailable' });
        await trackUniqueView(kind, record.id, req, record.user_id);
        const asFile = downloadDisposition(req, kind, record, '.mp4');
        if (asFile) return sendVirtualClipFile(req, res, record, closed, asFile, audience === 'people', noindex['X-Robots-Tag']);
        res.set({ 'Cache-Control': audience === 'people' ? 'private, no-store' : 'private, max-age=0', ...noindex });
        return res.redirect(302, closed ? require('../objects/signing').signedPlaylistUrl(record.object_id).url : `${config.publicUrl}/o/${record.object_id}/master.m3u8`);
    }

    // A person (or a link-preview crawler) landing on the URL gets the watch
    // page; its <video> comes back here with ?raw=1 for the bytes. The page offers a player only when
    // the object is playable (server/objects/readiness.js: finished, and a copy whose bytes were
    // verified); otherwise it says why. The bytes route below is unchanged: Live's DVR player reads a
    // recording's sidecar through it while the stream is still being recorded.
    if (pages.wantsHtmlPage(req)) {
        // A watch page names media that can become private at any moment: no stale serving, or a cache
        // could still hand out its title and description afterwards.
        // A Live item's canonical is Video's /watch?v=<watch id>: fill an id the backfill has not reached yet, so the
        // canonical names the page rather than a numbered URL that only redirects to it.
        if ((record.app_id || 'live') === 'live' && !record.watch_id) {
            record.watch_id = await require('../watch-ids').ensure(kind, record.id);
        }
        // The one view store's numbers for the page (server/views/unified.js); a legacy row with no store row
        // still shows its view_count, and the store is where the new API's views and engagement land.
        record.counts = await require('../views/unified').countsFor({ service: 'media', kind, id: String(record.id) });
        // A shared cache keeps a page only everybody may read: a Specific-people share on a row still marked public
        // (a grouped VOD whose sibling was made public) is the members' page, kept privately like the bytes.
        res.set('Cache-Control', cache.htmlHeaders(visibility === 'public' && audience === 'public' && shareRead ? { maxAge: 60, swr: 0 } : { private: true }));
        const captionLangs = await require('./captions').languagesForRecord(kind, record, req).catch(() => []);
        if (!train) require('openvibe-shared/agent-layer').noTraining(res);
        return res.type('html').send(pages.renderWatchPage(kind, record, await require('../objects/readiness').forRow(record), captionLangs, { train, audience: shareRead ? audience : null, signedQuery, sandbox }));
    }
    if (drill.refuseBytes(res)) return;

    await trackUniqueView(kind, record.id, req, record.user_id);

    // Track last access time for storage tier decisions
    if (kind === 'vod') {
        try { await db.run("UPDATE vods SET last_accessed_at = datetime('now') WHERE id = ?", [record.id]); } catch {}
    }

    // Resolve the local file. Clips keep their own absolute path; VODs resolve
    // by basename under VOD_PATH (legacy rows carry old absolute paths). A local copy is served from
    // disk without asking the router: promoting a VOD to R2 frees its local copy, so a VOD still on disk
    // has not been promoted, and a growing recording exists only here.
    let filePath = null;
    if (record.file_path) {
        const candidates = kind === 'vod'
            ? [vodStorage.localPathForVod(record), record.file_path]
            : [record.file_path, path.join(path.resolve(require('../config').vod.clipsPath), path.basename(record.file_path))];
        for (const p of candidates) {
            if (p && fs.existsSync(p)) { filePath = p; break; }
        }
    }

    // Offloaded (B2/R2) — redirect to a presigned object-store URL. Range
    // requests are handled natively by the object store. A row restored to local disk keeps its B2 canonical copy
    // (vod-storage moveToHot): when the disk copy is gone, its object's locations are asked too (placement/router.js
    // reads them through object_id), so a retained cloud copy is served or "try again", not a missing recording.
    if (!filePath && (vodStorage.isRemote(record) || record.object_id)) {
        const router = require('../placement/router');
        // The shield could not fetch this read (nginx handed it back): another copy, and no shield for this one.
        const shieldFailed = require('../placement/shield').failedOf(req);
        let plan = await vodStorage.resolvePlayback(record, { session: router.sessionFor(req, `${kind}:${record.id}`), exclude: shieldFailed ? [shieldFailed] : [] });
        const shield = require('../placement/shield');
        if (plan?.kind === 'redirect' && plan.provider === 'b2') {
            const crawlerShare = require('../placement/crawler-share');
            const initialEdge = shield.enabled('b2') && shieldFailed !== 'b2' && visibility !== 'private' && !record.is_recording && shield.toEdge(req, 'b2');
            const share = await crawlerShare.take(req, { provider: 'b2', size: record.file_size, count: !initialEdge });
            if (!share.ok) {
                const alternate = await vodStorage.resolvePlayback(record, { exclude: ['b2'], purpose: 'playback' });
                if (alternate?.kind === 'file') plan = alternate;
                else if (alternate?.kind === 'redirect' && alternate.provider !== 'b2') plan = alternate;
                else return crawlerShare.refuse(res, share, await crawlerShare.lightUrl(kind, record, { audience, sharing, confirmed: shareRead }));
            }
        }
        const key = plan?.kind === 'redirect' ? (plan.key || vodStorage.keyForVod(record)) : null;
        const asFile = key && downloadDisposition(req, kind, record, path.extname(key) || path.extname(record.file_path || ''));
        // The origin shield (placement/shield.js): a public copy on a shielded provider is served by nginx through
        // its slice cache with a long internal presign (only on the DNS-only edge host), a download too (nginx keeps
        // this answer's Content-Disposition); everything else keeps the short-lived 302.
        const shieldable = plan?.kind === 'redirect' && shield.enabled(plan.provider) && plan.provider !== shieldFailed && visibility !== 'private' && !record.is_recording;
        const edge = shieldable && shield.toEdge(req, plan.provider);
        if (plan?.kind === 'redirect') {
            const own = { 'Cache-Control': audience === 'people' ? 'private, no-store' : 'private, max-age=0', ...noindex };
            if (edge) { res.set(own); return res.redirect(302, edge); }
            if (shieldable && shield.onEdge(req)) {
                const url = await vodStorage.presignGet(plan.provider, key, shield.SHIELD_TTL_SECONDS).catch(() => null);
                const t = url && shield.target({ provider: plan.provider, url, visibility, edge: shield.edgeOf(req) });
                if (t) return shield.send(res, t, { ...own, ...(audience !== 'people' && visibility === 'public' ? { 'Cache-Control': 'public, max-age=300' } : {}), ...(asFile ? { 'Content-Disposition': asFile } : {}) });
            }
            // Not through the shield: the store's own presigned URL, a download answered as an attachment.
            const attached = asFile && await vodStorage.presignGet(plan.provider, key, 900, { contentDisposition: asFile }).catch(() => null);
            res.set(own);
            return res.redirect(302, attached || plan.url);
        }
        if (plan?.kind === 'file') filePath = plan.path;
        if (plan?.kind === 'resting') return require('../placement/b2-reads').sendResting(res);
        // A cloud copy is stored but could not be served just now: 503 + Retry-After, so a site's proxy or a player
        // tries again instead of showing a missing recording. Reached only after the privacy checks above.
        if (!filePath && plan?.kind === 'unavailable') return require('../objects/routes').storageBusy(res, plan, 'Media file unavailable');
    }

    if (!filePath) return res.status(404).json({ error: 'Media file unavailable' });

    // For a live recording, serve the fully-indexed seekable sidecar so DVR
    // viewers can seek anywhere.
    const seekablePath = tools.seekableSidecarPath(filePath);
    const isLiveSeekable = !!record.is_recording && !!seekablePath && seekablePath !== filePath && fs.existsSync(seekablePath);
    if (isLiveSeekable) filePath = seekablePath;
    // A still-recording MP4 grows in place — serve it no-cache so the player
    // keeps discovering new bytes (DVR to the live edge).
    const isLiveMp4 = !!record.is_recording && filePath.endsWith('.mp4');

    const cacheHeaders = (isLiveSeekable || isLiveMp4)
        ? { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' }
        : {};
    const asFile = downloadDisposition(req, kind, record, path.extname(filePath));
    // A public/unlisted recording is readable from another origin (openvibe.video's player, and the Web Audio
    // analyser that draws an audio-only item's level ring: createMediaElementSource needs an untainted CORS load).
    const corsHeaders = visibility === 'private' ? {} : { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' };

    streamFileWithRange(req, res, filePath, { ...cacheHeaders, ...noindex, ...(audience === 'people' ? { 'Cache-Control': 'private, no-store' } : {}), ...corsHeaders, ...(asFile ? { 'Content-Disposition': asFile } : {}) });
}

// ── VOD playback ─────────────────────────────────────────────
// By numeric id only: a file name is not a route (the basename fallback for old /api/vods/file/<name> URLs
// was retired with compatibility register C-75 once Live asked by id).
router.get('/v/:id', optionalIdentity, sharingLib.attachViewer, async (req, res) => {
    try {
        if (!/^\d+$/.test(req.params.id)) return notFound(req, res);
        const vod = await db.getVodById(parseInt(req.params.id, 10));
        if (!vod || vod.clips_only) return notFound(req, res);
        return await serveMediaRecord('vod', vod, req, res);
    } catch (err) {
        console.error('[Public] /v error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to serve media' });
    }
});

// ── DVR of a recording in progress (vod/fmp4-index.js; docs/media-fabric.md F3.2) ──
// While an MP4 recording is written, /v/:id/dvr.m3u8 is an EVENT playlist over the file itself: dvr/init.mp4 (its ftyp
// and moov) and dvr/<offset>-<length>.m4s (whole moof+mdat fragments, about 6 s a segment), so a DVR player seeks
// anywhere in the stream without a second copy of the recording. After the picture changes shape (a phone turned),
// dvr/init-<offset>.mp4 is the moov rewritten for the new SPS, named after a discontinuity. Public and unlisted recordings only (an HLS player
// sends no credentials), CORS-open like the other public media. The playlist is never cached; a segment's bytes never
// change while the file grows. Not recording (finalize rewrites the file) or not an MP4: 404, and players keep /v/:id.
const DVR_SEGMENT = /^(\d{1,15})-(\d{1,10})\.m4s$/;
const DVR_PERIOD_INIT = /^init-(\d{1,15})\.mp4$/;
const DVR_SEGMENT_MAX_BYTES = 64 * 1024 * 1024;
async function dvrSource(req, res) {
    if (drill.refuseBytes(res)) return null;
    if (!/^\d+$/.test(req.params.id)) { notFoundBytes(res); return null; }
    const vod = await db.getVodById(parseInt(req.params.id, 10));
    if (!vod || vod.clips_only || !vod.is_recording || recordVisibility(vod) === 'private' || await db.isSandboxTenant(vod.app_id)) { notFoundBytes(res); return null; }
    const vodStorage = require('../vod/vod-storage');
    const filePath = [vodStorage.localPathForVod(vod), vod.file_path].find((p) => p && p.endsWith('.mp4') && fs.existsSync(p));
    if (!filePath) { notFoundBytes(res); return null; }
    const index = await require('../vod/fmp4-index').refresh(filePath);
    if (index.broken || !index.initEnd) { notFoundBytes(res); return null; }
    const train = await aiTraining.mayTrain(await aiTraining.ownersOfRecord('vod', vod), { wait: false });   // kept answer only
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': aiTraining.robots('noindex', train) });
    return { vod, filePath, index };
}
const dvrRoute = (fn) => async (req, res) => {
    try {
        const s = await dvrSource(req, res);
        if (s) await fn(req, res, s);
    } catch (err) {
        console.error('[Public] DVR error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to serve the DVR' });
    }
};
router.get('/v/:id/dvr.m3u8', dvrRoute(async (req, res, { index }) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.type('application/vnd.apple.mpegurl').send(require('../vod/fmp4-index').playlist(index));
}));
router.get('/v/:id/dvr/init.mp4', dvrRoute(async (req, res, { filePath, index }) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': index.initEnd, 'Cache-Control': 'public, max-age=3600' });
    sendFileStream(res, filePath, { start: 0, end: index.initEnd - 1 });
}));
router.get('/v/:id/dvr/:segment', dvrRoute(async (req, res, { filePath, index }) => {
    // A later period's init segment (the moov rewritten for the shape the stream turned to: vod/fmp4-index.js periods).
    const init = DVR_PERIOD_INIT.exec(String(req.params.segment || ''));
    if (init) {
        const head = Buffer.alloc(index.initEnd);
        const fh = await fs.promises.open(filePath, 'r');
        try { await fh.read(head, 0, index.initEnd, 0); } finally { await fh.close(); }
        let bytes = null;
        try { bytes = require('../vod/fmp4-index').periodInit(head, index, Number(init[1])); } catch (err) { console.warn('[Public] DVR period init:', err.message); }
        if (!bytes) return notFoundBytes(res);
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': bytes.length, 'Cache-Control': 'public, max-age=3600' });
        return res.end(bytes);
    }
    const m = DVR_SEGMENT.exec(String(req.params.segment || ''));
    const last = index.fragments[index.fragments.length - 1];
    const offset = m ? Number(m[1]) : NaN;
    const length = m ? Number(m[2]) : NaN;
    // Only bytes already indexed (whole fragments after the init segment): never a part still being written.
    if (!m || !last || length <= 0 || length > DVR_SEGMENT_MAX_BYTES || offset < index.initEnd || offset + length > last.offset + last.length) return notFoundBytes(res);
    res.writeHead(200, { 'Content-Type': 'video/iso.segment', 'Content-Length': length, 'Cache-Control': 'public, max-age=3600' });
    sendFileStream(res, filePath, { start: offset, end: offset + length - 1 });
}));

// ── Clip playback ────────────────────────────────────────────
router.get('/c/:id', optionalIdentity, sharingLib.attachViewer, async (req, res) => {
    try {
        if (!/^\d+$/.test(req.params.id)) return notFound(req, res);
        const wantsPage = pages.wantsHtmlPage(req);
        // The page needs its source VOD's state beside the clip; the bytes path keeps the plain read.
        const clip = wantsPage
            ? await sourceVod.clipForPage(parseInt(req.params.id, 10))
            : await db.getClipById(parseInt(req.params.id, 10));
        // A clip still being cut (or whose cut failed) has no file yet: its bytes are a 404, and a
        // browser navigation gets the watch page saying so (private clips still look missing).
        if (!clip || (!clip.file_path && clip.storage_provider !== 'timeline' && !wantsPage)) return notFound(req, res);
        await serveMediaRecord('clip', clip, req, res);
    } catch (err) {
        console.error('[Public] /c error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to serve media' });
    }
});

// ── Audio description track (X1, consent plan 2026-10-31) ───
// The same-origin WebVTT a watch page's <track kind="descriptions"> loads; Live builds it from its scene
// notes and speech timeline. Public/unlisted items are cacheable; a private one needs the owning app, a
// signed playback URL or this site's session (descriptions.js).
const descriptionsRoute = (kind) => async (req, res) => {
    try {
        await require('./descriptions').handle(kind, req, res);
    } catch (err) {
        console.error(`[Public] ${kind} descriptions error:`, err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to load the descriptions' });
    }
};
router.get('/v/:id/descriptions.vtt', optionalIdentity, descriptionsRoute('vod'));
router.get('/c/:id/descriptions.vtt', optionalIdentity, descriptionsRoute('clip'));

// ── Captions track (M31, media-brain §2.6) ───
// The same-origin WebVTT a watch page's <track kind="subtitles"> loads, from AI's stored caption
// tracks (source + translations). Public/unlisted items are cacheable; a private one needs the
// viewer's session forwarded to AI (captions.js).
const captionsRoute = (kind) => async (req, res) => {
    try {
        await require('./captions').handle(kind, req, res);
    } catch (err) {
        console.error(`[Public] ${kind} captions error:`, err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to load the captions' });
    }
};
router.get('/v/:id/captions.vtt', optionalIdentity, sharingLib.attachViewer, captionsRoute('vod'));
router.get('/c/:id/captions.vtt', optionalIdentity, sharingLib.attachViewer, captionsRoute('clip'));

// ── Share card (og:image default) ────────────────────────────
router.get('/og-image.png', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.join(__dirname, '..', 'static', 'og-image.png'));
});

// ── Thumbnails and their hover previews ─────────────────────
// A preview lives in the same directory and shares the thumbnail route (its file name is vod|clip-<id>-<time>.mp4|webm):
// /p/ is Community's legacy paste namespace in production, so it cannot be this route's home.
router.get('/t/:id', optionalIdentity, sharingLib.attachViewer, async (req, res) => {
    if (drill.refuseBytes(res)) return;
    // Open to every origin like the other public images: Live's player samples a stream thumbnail's colours on a
    // canvas (an anonymous CORS load), which failed with a console error on every offline channel page (2026-10-23).
    // Whoever has the URL can already load the image; this lets a page read its pixels.
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    const previewName = path.basename(String(req.params.id || ''));
    // A private item's pictures (thumbnail and hover preview, under any name) answer only its owning app, its owner,
    // staff, its share list or a signed picture URL, never into a shared cache; everybody else gets a missing file's
    // answer. Asked on every request: a change to private must close the next one (server/thumbnails/private-pictures.js).
    let gate = { private: false };
    const item = /^(vod|clip)-(\d{1,15})-/.exec(previewName);
    if (item) {
        try { gate = await require('../thumbnails/private-pictures').gate(req, item[1], Number(item[2]), previewName); } catch (err) {
            console.warn('[Public] picture access:', err.message);
            res.set({ 'Cache-Control': 'no-store', 'Retry-After': '30' });
            return res.status(503).end();
        }
        if (!gate.allowed) {
            res.set('Cache-Control', 'private, no-store');
            return res.status(404).end();
        }
    }
    // A picture is part of the recording or clip. Use only the existing uploader preference reading for its
    // robots metadata; it never changes the admission, cache or byte-serving decisions below.
    const pictureOptions = async (noStore = false) => {
        if (!item || !aiTraining.enabled()) return { noStore };
        let train = false;
        try {
            const kind = item[1];
            const row = kind === 'vod'
                ? await db.get('SELECT id, app_id, object_id, user_id FROM vods WHERE id = ?', [Number(item[2])])
                : await db.get('SELECT id, app_id, object_id, user_id, vod_id FROM clips WHERE id = ?', [Number(item[2])]);
            const owners = row ? await aiTraining.ownersOfRecord(kind, row) : [undefined];
            train = await aiTraining.mayTrain(owners, { wait: false });
        } catch { /* a missing preference is not permission to train */ }
        return { noStore, robots: aiTraining.robots('noindex', train) };
    };
    if (require('../thumbnails/preview-service').NAME_RE.test(previewName)) {
        return require('../thumbnails/preview-service').servePreview(req, res, await pictureOptions(gate.private));
    }
    if (gate.private) return require('../thumbnails/thumbnail-service').serveThumbnail(req, res, await pictureOptions(true));
    // A Specific-people recording's picture is part of it: only the owner and the people on its list may fetch
    // it, by the same check the watch page and its bytes use.
    try {
        const m = /^(vod|clip)-(\d+)-/i.exec(String(req.params.id || ''));
        const sharing = req.app && req.app.locals ? req.app.locals.sharing : null;
        if (m && sharing) {
            const audience = await sharing.audienceOf(m[1].toLowerCase(), Number(m[2]));
            if (audience === 'people') {
                if (!(await sharing.canView(m[1].toLowerCase(), Number(m[2]), req.shareClaims))) {
                    res.set('Cache-Control', 'private, no-store');
                    return res.status(404).end();
                }
                return require('../thumbnails/thumbnail-service').serveThumbnail(req, res, await pictureOptions(true));
            }
        }
    } catch { /* the thumbnail service decides */ }
    require('../thumbnails/thumbnail-service').serveThumbnail(req, res, await pictureOptions());
});

// ── Live frame API (public, dev-facing) ──────────────────────
// GET /live/:sel/frame.jpg[?w=640][&app=live][&format=json]
// :sel = slot id ("1"), slot slug ("whip"), or "@username" (that streamer's
// top-viewed live slot). Returns a near-realtime JPEG frame extracted from the
// slot's in-progress recording; when the target isn't live, a styled OFFLINE
// card (SVG) is served with a 404 so <img> embeds still look good while API
// consumers can key off the status code (or pass ?format=json).
// Cached 5s per slot (that cache IS the rate limit); CORS-open.
router.get('/live/:sel/frame.jpg', async (req, res) => {
    if (drill.refuseBytes(res)) return;   // ffprobe + ffmpeg on the live recording
    const frames = require('../thumbnails/live-frame-service');
    const wantJson = String(req.query.format || '') === 'json';
    const sendCard = async (status, label, subtitle) => {
        if (wantJson) return res.status(status).json({ error: subtitle ? `${label} ${subtitle}` : `${label} is offline` });
        // Always JPEG bytes — the URL says .jpg and dev pipelines decode accordingly.
        let buf = null, type = 'image/jpeg';
        try { buf = await frames.offlineCardJpeg(label, subtitle); }
        catch (err) {
            console.warn('[Public] offline card render failed:', err.message);
            buf = Buffer.from(frames.offlineCardSvg(label, subtitle));
            type = 'image/svg+xml; charset=utf-8';
        }
        res.status(status).set({
            'Content-Type': type,
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=5',
            'X-Robots-Tag': 'noindex',
        });
        res.end(buf);
    };
    try {
        res.set('Access-Control-Allow-Origin', '*');
        // Each cache miss spawns ffprobe+ffmpeg, so the endpoint is guarded by a
        // per-IP token bucket before any work is done.
        if (!frames.rateLimitOk(req.ip)) {
            res.set('Retry-After', '2');
            if (wantJson) return res.status(429).json({ error: 'Too many requests' });
            return res.status(429).end();
        }
        const appId = String(req.query.app || 'live');
        // Snap to a fixed width ladder — an unbounded `w` would give every request
        // its own cache key and defeat the cache that IS the rate limit.
        const w = frames.quantizeWidth(req.query.w);

        const resolved = await frames.resolveSelector(appId, req.params.sel);
        if (!resolved.msid) return await sendCard(404, resolved.label, 'is offline right now');

        const out = await frames.getLiveFrame(appId, resolved.msid, w);
        if (!out.ok) {
            if (out.reason === 'not_live') return await sendCard(404, resolved.label, 'is offline right now');
            if (out.reason === 'busy') {
                res.set('Retry-After', '2');
                return await sendCard(503, resolved.label, 'is live — server busy, retry shortly');
            }
            return await sendCard(503, resolved.label, 'is live — frame unavailable, retry shortly');
        }
        res.set({
            'Content-Type': 'image/jpeg',
            'Content-Length': out.buf.length,
            'Cache-Control': 'public, max-age=5',
            'X-Robots-Tag': 'noindex',
        });
        res.end(out.buf);
    } catch (err) {
        console.error('[Public] /live frame error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to grab frame' });
    }
});

// ── App assets (emotes / sounds) by id ───────────────────────
router.get('/a/:id', async (req, res) => {
    if (drill.refuseBytes(res)) return;
    // An app asset's id is a number; anything else (a bare attachment id without its file name, att_…) is not one of
    // them. 11-18: those reached the query as NaN and answered 500 (browser tests' stand-ins asking production).
    if (!/^[1-9][0-9]{0,15}$/.test(String(req.params.id))) return res.status(404).json({ error: 'Not found' });
    try {
        const a = await db.getAssetById(parseInt(req.params.id, 10));
        if (!a || !a.file_path || !fs.existsSync(a.file_path)) return res.status(404).json({ error: 'Not found' });
        // Content is replaced under the same URL on re-upload — cache a day, not immutable.
        // An asset's type is the uploader's word (a streamer's emote or sound, through an app): only images (never
        // SVG), audio and video are shown inline, anything else downloads, and the bytes never run as a page on this
        // origin (nosniff, a sandboxing CSP).
        const mime = a.mime || 'application/octet-stream';
        // 2026-11-16: an SVG is shown in place too, under the same sandbox (its own styles allowed, no script).
        const inline = /^(image\/|audio\/|video\/)/i.test(mime);
        streamFileWithRange(req, res, a.file_path, {
            'Content-Type': mime,
            'Content-Disposition': inline ? 'inline' : 'attachment',
            'Content-Security-Policy': require('../objects/routes').isSvg(mime) ? require('../objects/routes').SANDBOX_CSP : "default-src 'none'; sandbox",
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'public, max-age=86400',
            'Access-Control-Allow-Origin': '*',
            'X-Robots-Tag': 'noindex',
        });
    } catch (err) {
        console.error('[Public] /a error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to serve asset' });
    }
});

// ── Media index home page ────────────────────────────────────
// GET / — server-rendered mass index of all public media (tabs: All / Videos /
// Clips / Images / Text / Thumbnails / Files), each card linking back to its
// source page in the owning app. See public/browse.js.
router.get('/', async (req, res) => await require('./browse').handle(req, res));

// What shipped on OpenVibe.Media: the shared update log every OpenVibe site has.
router.get('/updates', (req, res) => {
    const pf = require('./page-frame');
    const frame = require('openvibe-shared/frame');
    res.set('Cache-Control', cache.htmlHeaders({ maxAge: 60 })).type('html').send(pf.page({
        // The page says what it is, which site it is on and where it sits (the owner, 12-27), and names its Markdown twin.
        seo: { title: 'What shipped on OpenVibe.Media', description: 'Every change deployed to OpenVibe.Media, newest first, with the Patch notes that gather them.', canonical: pf.abs('/updates'),
            jsonLd: [seoLib.jsonLd.webPage({ name: 'What shipped on OpenVibe.Media', url: pf.abs('/updates'), description: 'Every change deployed to OpenVibe.Media, newest first, with the Patch notes that gather them.', siteUrl: pf.abs('/') }),
                seoLib.jsonLd.breadcrumbs([{ name: 'OpenVibe.Media', url: pf.abs('/') }, { name: 'What shipped', url: pf.abs('/updates') }]),
                // The site the page is part of, and OpenVibe as its publisher, named here as the home names them: the
                // pinned Shared adds neither to a page that writes its own graph.
                seoLib.jsonLd.website({ name: 'OpenVibe.Media', url: pf.abs('/'), description: 'Video hosting for the OpenVibe network: public videos, clips and files to watch without an account.' }),
                seoLib.jsonLd.organization()] },
        agentLayer: true,
        // The trail the structured data names is on the page: nothing in the data that the page does not show.
        css: '.ov-crumbs{font-size:.9rem;margin:0 0 1rem;color:var(--text-secondary,inherit)}.ov-crumbs a{color:inherit}',
        body: `<nav class="ov-crumbs" aria-label="Breadcrumbs"><a href="/">OpenVibe.Media</a> / <span aria-current="page">What shipped</span></nav>`
            + frame.updatesBody({ service: 'media', siteName: 'OpenVibe.Media', ...drill.shippedRows() }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`,
        footer: { variant: 'full' },
    }));
});
router.get('/browse', async (req, res) => await require('./browse').handle(req, res));

// ── Dev data APIs: transcripts / AI timelines / chat insight ─
// JSON companions to the frame API — same selector grammar, 30s cache as the
// rate limit, CORS-open. See README "Public serving". `revocable`: the answer carries words a recording's owner can take
// back at any time (the transcript routes), so no shared or browser cache may keep it (no-store, whatever the status).
function _devDataRoute(handler, { revocable = false } = {}) {
    return async (req, res) => {
        try {
            res.set('Access-Control-Allow-Origin', '*');
            const { status, body } = await handler(req, res);
            res.status(status).set('Cache-Control', revocable || status >= 500 ? 'no-store' : 'public, max-age=15').json(body);
        } catch (err) {
            console.error('[Public] dev-data error:', err.message);
            if (!res.headersSent) res.status(500).json({ error: 'Failed to load data' });
        }
    };
}

/** The recordings a transcript answer names (vod_id, current, sessions). → [id…] */
function transcriptVodIds(b) {
    if (!b) return [];
    return [...new Set([b.vod_id, b.current && b.current.vod_id, ...(Array.isArray(b.sessions) ? b.sessions.map((v) => v && v.vod_id) : [])]
        .filter((v) => v != null).map(Number).filter((v) => Number.isSafeInteger(v) && v > 0))];
}

/**
 * Which recordings a transcript answer names may be used for AI training (server/ai-training.js; the kept answer only,
 * as the bytes; an unreadable owner is off). Sets no header: the answer is marked only once it is sure to go out, so a
 * refusal looks exactly like a missing id. → (ids) => true when every one of them may train (always true when off).
 */
async function transcriptTraining(out) {
    const ids = out && out.status === 200 ? transcriptVodIds(out.body) : [];
    if (!aiTraining.enabled() || !ids.length) return () => true;
    const may = new Map();
    try {
        const rows = await db.all(`SELECT id, app_id, object_id, user_id FROM vods WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
        const owners = await aiTraining.ownersOfRows(rows.map((row) => ({ kind: 'vod', row })));
        if (owners) await Promise.all(rows.map(async (row, i) => { may.set(Number(row.id), await aiTraining.mayTrain(owners[i], { wait: false })); }));
    } catch { may.clear(); }
    return (named) => named.every((id) => may.get(id) === true);
}

/**
 * The recordings among `ids` whose words may go out now. The dev-data answers are kept 30 s, so the audience is read
 * here, after the kept answer and right before it is sent: a recording made private, turned into a clips-only source
 * or shared with Specific people since then is not in the set, and neither is a developer project's sandbox recording. `allowed` names the share audiences that may read
 * (the share row wins over the column, as on the watch page; a column-private row stays closed). The share rows are
 * read first and the vods row last, so a revoke on the row that lands while the share store answers is still seen.
 * A lookup that fails throws: the caller answers 503, never the kept words. → Set of ids.
 */
async function transcriptReadableIds(req, ids, allowed) {
    const list = [...new Set(ids.map(Number).filter((v) => Number.isSafeInteger(v) && v > 0))];
    if (!list.length) return new Set();
    const sharing = req.app && req.app.locals ? req.app.locals.sharing : null;
    const audiences = sharing ? await sharing.audiencesOf('vod', list) : null;
    const rows = await db.all(`SELECT id, app_id, visibility, is_public, clips_only FROM vods WHERE id IN (${list.map(() => '?').join(',')})`, list);
    const open = new Set();
    for (const row of rows) {
        const column = recordVisibility(row);
        if (row.clips_only || column === 'private') continue;
        // A developer project's sandbox recording is never public (ADR-014), whatever its column or share row says: its
        // words look missing here as its bytes do on /v/:id.
        if (await db.isSandboxTenant(row.app_id)) continue;
        const audience = audiences ? audiences.get(Number(row.id)) : (column === 'unlisted' ? 'link' : 'public');
        if (allowed.includes(audience)) open.add(Number(row.id));
    }
    return open;
}

const transcriptsUnavailable = () => ({ status: 503, body: { error: 'Transcripts are temporarily unavailable' } });

/** One recording's kept transcript answer, given out only while the recording may still be read by its id. */
async function currentVodTranscript(req, id, out) {
    if (!out || out.status === 404) return out;
    let open;
    try { open = await transcriptReadableIds(req, [id], ['public', 'link']); }
    catch (err) { console.warn('[Public] transcript audience:', err.message); return transcriptsUnavailable(); }
    return open.has(id) ? out : require('./dev-data').vodNotFound();
}

/** A kept timeline without the recordings that may no longer be listed (only public ones ever are). */
async function currentTimeline(req, out) {
    if (!out || out.status !== 200 || !out.body) return out;
    const b = out.body;
    const sessions = Array.isArray(b.sessions) ? b.sessions : [];
    let open;
    try { open = await transcriptReadableIds(req, [b.current && b.current.vod_id, ...sessions.map((v) => v && v.vod_id)], ['public']); }
    catch (err) { console.warn('[Public] timeline audience:', err.message); return transcriptsUnavailable(); }
    const keep = (v) => !!v && open.has(Number(v.vod_id));
    // A copy: the kept answer is shared by every request in its 30 s.
    return { status: 200, body: { ...b, live: keep(b.current), current: keep(b.current) ? b.current : null, sessions: sessions.filter(keep) } };
}

/**
 * A kept transcript answer as it may be sent now. Every other wait (the AI-training owner lookups) comes first and the
 * audience is read last (`current(out)`); the caller sends what this returns without waiting on anything else, so a
 * recording made private or restricted while the answer was being prepared is refused like a missing id. The
 * AI-training mark is set only on an answer that goes out, and only for the recordings it still names.
 */
async function sendableTranscript(res, out, current) {
    const trainable = await transcriptTraining(out);
    const now = await current(out);
    if (now && now.status === 200 && now.body) aiTraining.markText(res, trainable(transcriptVodIds(now.body)));
    return now;
}

// Full transcript log + AI overview timeline for a slot (id/slug) or streamer (@username).
router.get('/live/:sel/transcript.json', _devDataRoute(async (req, res) =>
    await sendableTranscript(res, await require('./dev-data').getTranscriptTimeline(String(req.query.app || 'live'), req.params.sel, req.query.limit),
        (out) => currentTimeline(req, out)), { revocable: true }));

// A user's chat-related AI insight + timeline (@username or numeric user id).
router.get('/live/:sel/chat-insight.json', _devDataRoute((req) =>
    require('./dev-data').getChatInsight(String(req.query.app || 'live'), req.params.sel)));

/** One recording's transcript answer as it may be sent now (see sendableTranscript). */
async function vodTranscriptNow(req, res, id) {
    return await sendableTranscript(res, await require('./dev-data').getVodTranscript(id), (out) => currentVodTranscript(req, id, out));
}

// Transcript + AI overview for one existing VOD id.
router.get('/v/:id/transcript.json', _devDataRoute(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return { status: 400, body: { error: 'Bad VOD id' } };
    return await vodTranscriptNow(req, res, id);
}, { revocable: true }));

// Plain text keeps a recording's words and overview available without fetching its video bytes.
// The same answer as transcript.json (vodTranscriptNow: the audience read last, not the kept one), AI marks and no-store.
router.get('/v/:id/transcript.txt', async (req, res) => {
    try {
        res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*' });
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id < 1) return res.status(404).type('text/plain').send('Recording not found.\n');
        const out = await vodTranscriptNow(req, res, id);
        if (out.status !== 200) return res.status(out.status).type('text/plain').send(out.status === 404 ? 'Recording not found.\n' : 'Transcript is temporarily unavailable.\n');
        const item = out.body;
        const lines = [item.title || `Recording ${id}`];
        if (item.ai_overview) lines.push('', 'Summary', String(item.ai_overview));
        lines.push('', 'Transcript', item.transcript ? String(item.transcript) : 'Transcript is not available yet.');
        return res.status(200).type('text/plain; charset=utf-8').send(lines.join('\n') + '\n');
    } catch (err) {
        console.error('[Public] transcript text error:', err.message);
        if (!res.headersSent) res.status(500).type('text/plain').send('Transcript is temporarily unavailable.\n');
    }
});

// ── Files ────────────────────────────────────────────────────
router.get('/f/:key', async (req, res) => {
    if (drill.refuseBytes(res)) return;
    try {
        const row = await db.getFileByKey(String(req.params.key));
        if (!row) return res.status(404).json({ error: 'Not found' });
        // Developer-project sandbox files are never public: only a valid signed URL (from the
        // Files API) serves them, and a missing signature looks exactly like a missing file.
        const sandbox = await db.isSandboxTenant(row.app_id);
        if (sandbox && !require('../objects/signing').verifyFile(row.key, req.query.exp, req.query.sig)) return res.status(404).json({ error: 'Not found' });
        const filesRoutes = require('../files/routes');
        const filePath = filesRoutes.filePathForKey(row);
        if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Not found' });

        const stat = fs.statSync(filePath);
        const range = req.headers.range;
        const contentType = row.mime || 'application/octet-stream';
        const served = require('../objects/routes');
        const inline = /^[\w.+-]+\/[\w.+-]+$/.test(contentType) && served.INLINE.test(contentType.toLowerCase());
        // Uploaders (developer apps included) choose the Content-Type: only inert types render here, and an SVG only
        // under the sandbox policy (no script runs); everything else (HTML, XML…) downloads, so it never runs on this origin.
        const headers = {
            'X-Robots-Tag': 'noindex',
            'X-Content-Type-Options': 'nosniff',
            ...(served.isSvg(contentType) ? { 'Content-Security-Policy': served.SANDBOX_CSP } : {}),
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${row.key}"`,
            'Cache-Control': sandbox ? 'private, no-store' : 'public, max-age=86400',
            // A public file is for any site (2026-11-16: a font in another site's @font-face); a sandbox one never.
            ...(sandbox ? {} : { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' }),
        };
        const parsed = parseRangeHeader(range, stat.size, { completeOpenEnded: true });
        if (parsed === false) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, ...headers });
            return res.end();
        }
        if (parsed) {
            const { start, end } = parsed;
            res.writeHead(206, {
                'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': end - start + 1,
                'Content-Type': contentType,
                ...headers,
            });
            sendFileStream(res, filePath, { start, end });
        } else {
            res.writeHead(200, {
                'Content-Length': stat.size,
                'Content-Type': contentType,
                'Accept-Ranges': 'bytes',
                ...headers,
            });
            sendFileStream(res, filePath);
        }
    } catch (err) {
        console.error('[Public] /f error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'Failed to serve file' });
    }
});

// ── Pastes ───────────────────────────────────────────────────

// Pastes live on OpenVibe.Community (the paste authority since 2026-09-22): every slug — found, missing
// or private — is a permanent 301 to Community's own /p/<slug> (and its /raw).
const movedTo = () => config.pastes.movedTo;
const communityPasteUrl = (slug, suffix = '') => `${movedTo()}/p/${encodeURIComponent(String(slug))}${suffix}`;

router.get('/p/:slug', (req, res) => res.redirect(301, communityPasteUrl(req.params.slug)));

router.get('/p/:slug/raw', (req, res) => res.redirect(301, communityPasteUrl(req.params.slug, '/raw')));

// A screenshot or avatar made before the move is a media object now, found by the slug in its legacy ref
// (legacy:live:paste:<slug>, legacy:live:avatar:<slug>; Live was the only tenant with pastes): a permanent
// 301 to its /o/<id>, which serves the bytes with range and caching. Every other slug — made on Community
// since the move, private or unknown — goes to Community's /p/<slug>/screenshot (the image, or its 404).
const LEGACY_PASTE_APP = 'live';

router.get('/p/:slug/screenshot', async (req, res) => {
    if (drill.refuseBytes(res)) return;
    const slug = String(req.params.slug);
    try {
        const model = require('../objects/model');
        const obj = await db.get('SELECT id, visibility, lifecycle_status FROM media_objects WHERE legacy_ref IN (?, ?) LIMIT 1',
            [model.legacyRef(LEGACY_PASTE_APP, 'paste', slug), model.legacyRef(LEGACY_PASTE_APP, 'avatar', slug)]);
        if (obj && obj.visibility !== 'private' && obj.lifecycle_status === 'ready') {
            res.set('Cache-Control', 'public, max-age=86400');
            return res.redirect(301, `/o/${obj.id}`);
        }
        if (!movedTo()) return res.status(404).send('Not found');
        res.set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }));
        return res.redirect(301, communityPasteUrl(slug, '/screenshot'));
    } catch {
        res.status(500).send('Error');
    }
});

module.exports = router;
module.exports.streamFileWithRange = streamFileWithRange;
module.exports.isRemuxRead = isRemuxRead;
module.exports.watchRemuxRead = watchRemuxRead;
module.exports.recordVisibility = recordVisibility;
