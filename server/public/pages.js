/**
 * OpenVibe.Media — the human-facing pages behind the public URLs.
 *
 *   /v/:id and /c/:id are, first of all, the media bytes (players, <video>
 *   tags, curl, the object-store redirect). A browser NAVIGATING there — a
 *   shared link, the address bar, a link-preview crawler — gets a watch page
 *   instead: player, title, source link and full SEO. wantsHtmlPage() draws
 *   that line; ?raw=1 always yields the bytes.
 *
 *   /p/:slug has no page here: pastes live on OpenVibe.Community and the
 *   route is a 301 (see public/routes.js).
 */
'use strict';

const path = require('path');
const config = require('../config');
const pageFrame = require('./page-frame');
const showcase = require('openvibe-shared/showcase');
const ovServe = require('openvibe-shared/serve');

const { esc, abs, snip, appUrl, watchPageUrl, isoDate, isoDuration, fmtDuration, fmtDate, SITE_NAME, NETWORK_URL } = pageFrame;
const { nameAttr } = require('../name-mark');

const VIDEO_MIME = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska' };
/** Link-preview and search crawlers: they want the page, never the bytes. */
const PAGE_BOTS = /facebookexternalhit|twitterbot|discordbot|slackbot|linkedinbot|whatsapp|telegrambot|googlebot|bingbot|applebot|duckduckbot|yandex|pinterest|redditbot|mastodon|embedly/i;

/**
 * The watch page's player is the network's one player (openvibe-shared ov-player-core.js, plan-one-player §5.2):
 * OVPlayer.create(box, { preset, controls, data }) with the preset by kind (recording, clip, or audio for an
 * audio-only item). Its parts are the ones this page wired by hand before: player.js chrome and keys, player-prefs
 * speed, ov-captions (only when the item has subtitle tracks, as before; it joins at the first press, since nothing
 * draws a caption before the picture moves), and ov-timeline in the player's bar with hover pictures (on every item, an audio-only one too, as before:
 * the audio preset has no bar of its own, so the page asks for it). The core loads each part's file when create() runs; player.js and player.css are already on the page
 * (page-frame), so the plain <video controls> still plays where no script runs.
 *
 * What stays Media's own, inline (this site serves no first-party page JS):
 *   - the timeline snapshot (GET /v1/timelines/<objectId>, frames-json-format-1217): one same-origin fetch, read by
 *     the shared OVSeekPreview.readIndex into ranges, gaps (M27), markers (D17), broadcast and the hover pictures,
 *     then handed to the bar; an index still pending is asked once more after 30 s;
 *   - shared moments (plan-dvr §1): ?t=<ISO> through the snapshot's verified UTC ranges, ?t=-90s from the end, plain
 *     elapsed seconds; Share writes ?t=<ISO> once the clock is known;
 *   - the reconnecting chip over the last frame while the playhead sits in a gap;
 *   - the saved volume and mute in OVPlayerPrefs both ways (M25; the prefs part keeps the speed only).
 * Two bridges until the shared timeline part takes them itself: the row's duration stands in for the video's while
 * the bytes have not said one (no preload: a long fragmented MP4 may never say one), so the bar mounts before the
 * first press; and the bar's remembered place (M29, kept under the broadcast id) is played from again, because the
 * part puts the bar back to the video's zero when it binds.
 */
let playerCoreUrlCache = null;
function playerCoreUrl() {
    if (playerCoreUrlCache == null) {
        try { playerCoreUrlCache = ovServe.url('ov-player-core.js'); } catch { playerCoreUrlCache = ''; }
    }
    return playerCoreUrlCache;
}

/** recording, clip or audio: the one player's preset for this item. */
function playerPreset(kind, record) {
    if (Number(record.audio_only || 0)) return 'audio';
    return kind === 'vod' ? 'recording' : 'clip';
}

/** The media object whose timeline snapshot (/v1/timelines/<id>) feeds the bar, or '' for an item without one. */
function timelineObjectId(record) {
    return /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(record.object_id || '')) ? record.object_id : '';
}

function playerAttrs(kind, record, captionLangs) {
    const oid = timelineObjectId(record);
    const durationMs = Number.isFinite(+record.duration_seconds) && +record.duration_seconds > 0 ? Math.round(+record.duration_seconds * 1000) : 0;
    const captions = Array.isArray(captionLangs) && captionLangs.length ? ' data-ovv-captions' : '';
    return ` data-ovv-preset="${playerPreset(kind, record)}"${oid ? ` data-ovv-frames-url="/v1/timelines/${oid}"` : ''}${durationMs ? ` data-ovv-duration-ms="${durationMs}"` : ''}${captions}`;
}

const PLAYER_SCRIPT_SRC = `(function () {
    var ISO_SEEK = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d{1,3}))?(Z|([+-])(\\d{2}):(\\d{2}))$/;
    var REL_SEEK = /^-(\\d+(?:\\.\\d+)?)([smh])$/i;
    var SECONDS_SEEK = /^(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?s?$/i;
    var GAP_WORDS = { restart: 'Stream restarted', network: 'Network lost', away: 'Unreachable', unavailable: 'No recording there' };
    function parseIsoMs(raw) {
        var v = typeof raw === 'string' ? raw.trim() : '';
        var m = ISO_SEEK.exec(v);
        if (!m) return null;
        var y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]), hh = Number(m[4]), mi = Number(m[5]), sec = Number(m[6]);
        var oh = m[9] === undefined ? 0 : Number(m[9]), om = m[10] === undefined ? 0 : Number(m[10]);
        if (mo < 1 || mo > 12 || day < 1 || day > 31 || hh > 23 || mi > 59 || sec > 59 || oh > 23 || om > 59) return null;
        var c = new Date(Date.UTC(y, mo - 1, day));
        if (c.getUTCFullYear() !== y || c.getUTCMonth() !== mo - 1 || c.getUTCDate() !== day) return null;
        var ms = Date.parse(v);
        return Number.isFinite(ms) ? ms : null;
    }
    function mount() {
        var box = document.querySelector('.player[data-ovv-preset]');
        var video = box && box.querySelector('video');
        if (!video || !window.OVPlayer || box.ovvPlayer) return;
        var preset = box.getAttribute('data-ovv-preset');
        var framesUrl = box.getAttribute('data-ovv-frames-url') || '';
        var rowS = +(box.getAttribute('data-ovv-duration-ms') || 0) / 1000;
        var oid = (/\\/timelines\\/([^/?#]+)/.exec(framesUrl) || [])[1];
        var linkRaw = null;
        try { linkRaw = new URLSearchParams(location.search).get('t'); } catch (e) { /* no t */ }
        var tl = null, up = false, linked = false, index = null, startedAt = null, wall = [], gap = null, chip = null, chipText = null;
        var own = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'duration');
        if (rowS > 0 && own && own.get) {
            Object.defineProperty(video, 'duration', { configurable: true, get: function () { var d = own.get.call(video); return d > 0 && d < Infinity ? d : rowS; } });
        }
        function durMs() { var d = video.duration; return d > 0 && d < Infinity ? d * 1000 : 0; }
        function toElapsed(raw, d) {
            var v = typeof raw === 'string' ? raw.trim() : '';
            if (!v) return null;
            if (SECONDS_SEEK.test(v)) { var s = parseFloat(v); return Number.isFinite(s) && s >= 0 ? Math.min(Math.round(s * 1000), d) : null; }
            var rel = REL_SEEK.exec(v);
            if (rel) { var off = Number(rel[1]) * ({ s: 1, m: 60, h: 3600 }[rel[2].toLowerCase()] || 0); return Number.isFinite(off) && off > 0 ? Math.max(0, d - Math.round(off * 1000)) : null; }
            var utc = parseIsoMs(v);
            if (utc == null) return null;
            for (var i = 0; i < wall.length; i++) {
                if (utc >= wall[i].utcFrom && utc <= wall[i].utcTo) return Math.max(0, Math.min(d, wall[i].fromMs + (utc - wall[i].utcFrom)));
            }
            // Only an uncalibrated timeline extrapolates from started_at; a time in a gap or outside verified ranges has no link.
            return startedAt != null && !wall.length ? Math.max(0, Math.min(d, utc - startedAt)) : null;
        }
        function toUtc(atMs) {
            for (var i = 0; i < wall.length; i++) if (atMs >= wall[i].fromMs && atMs <= wall[i].toMs) return wall[i].utcFrom + (atMs - wall[i].fromMs);
            return startedAt != null && !wall.length ? startedAt + atMs : null;
        }
        function shareUrl(atMs) {
            var u = new URL(location.href), utc = toUtc(atMs);
            u.hash = '';
            if (utc != null && Number.isFinite(utc)) {
                u.searchParams.set('t', new Date(utc).toISOString().replace(/\\.000Z$/, 'Z'));
                return u.toString().replace(/%3A/gi, ':');
            }
            u.searchParams.set('t', String(Math.round(atMs / 1000)));
            return u.toString();
        }
        function seekTo(ms, how) {
            var at = ms;
            if (tl) {
                var seg = tl.segments();
                if (seg && Array.isArray(seg.ranges) && !seg.ranges.length) return false;
                at = tl.seek(ms, how);
            }
            var go = function () { try { video.currentTime = at / 1000; } catch (e) { /* still settling */ } };
            if (video.readyState >= 1) go(); else video.addEventListener('loadedmetadata', go, { once: true });
            return true;
        }
        function applyLink() {
            if (!up || linked || linkRaw == null || !durMs()) return;
            var at = toElapsed(linkRaw, durMs());
            if (at != null && seekTo(at, 'link')) linked = true;
        }
        function resume() {
            var at = 0;
            try { at = +localStorage.getItem('ovt-pos:' + decodeURIComponent(oid)); } catch (e) { /* private mode */ }
            if (at > (video.currentTime || 0) * 1000 + 1000 && at < durMs() - 2000) seekTo(at, 'resume');
        }
        function timeline() {
            var d = durMs(), x = index || {};
            var out = { start: 0, ranges: x.ranges || [{ from: 0, to: d }], liveEdge: d, windowEnd: d, markers: x.markers || [] };
            if (x.gaps && x.gaps.length) out.gaps = x.gaps;
            if (x.broadcast) out.broadcast = x.broadcast;
            if (x.frames) out.frames = x.frames;
            if (x.thumbs) out.thumbs = x.thumbs;
            return out;
        }
        function paintChip() {
            if (!chip) {
                chip = document.createElement('div');
                chip.className = 'ovv-reconnecting';
                chip.setAttribute('role', 'status');
                chip.hidden = true;
                var p = document.createElement('p');
                chipText = document.createElement('span');
                p.textContent = 'Reconnecting… ';
                p.appendChild(chipText);
                chip.appendChild(p);
                box.appendChild(chip);
            }
            if (!gap) { chip.hidden = true; return; }
            var secs = Math.round(Math.max(0, gap.to - (tl ? tl.position() : 0)) / 1000);
            chipText.textContent = (GAP_WORDS[gap.reason] || 'Gap in the stream') + ' · back in ' + Math.floor(secs / 60) + ':' + ('0' + (secs % 60)).slice(-2);
            chip.hidden = false;
        }
        function grab() {
            if (!up) return;
            var part = player.part('timeline'), was = tl;
            tl = (part && part.timeline) || null;
            if (tl && durMs()) { data.timeline = timeline(); tl.setTimeline(data.timeline); }
            if (tl && !was && linkRaw == null && oid) resume();
            applyLink();
        }
        function sound() {
            var P = window.OVPlayerPrefs;
            if (!P) return;
            var apply = function () {
                try { video.volume = P.get('volume'); } catch (e) { /* */ }
                try { video.muted = !!P.get('mute'); } catch (e) { /* */ }
                try { var r = P.get('rate'); if (Math.abs((video.playbackRate || 1) - r) > 0.01) video.playbackRate = r; } catch (e) { /* */ }
            };
            apply();
            P.on(function (k) { if (k === 'volume' || k === 'mute' || k === 'rate') apply(); });
            var t = 0;
            video.addEventListener('volumechange', function () {
                clearTimeout(t);
                t = setTimeout(function () {
                    if (Math.abs(P.get('volume') - video.volume) > 0.005) P.set('volume', video.volume);
                    if (P.get('mute') !== !!video.muted) P.set('mute', !!video.muted);
                }, 300);
            });
        }
        function load(again) {
            if (!framesUrl) return;
            fetch(framesUrl, { headers: { accept: 'application/json' } })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (body) {
                    if (!body) return;
                    var started = typeof body.started_at === 'string' ? parseIsoMs(body.started_at) : null;
                    if (started != null) startedAt = started;
                    if (Array.isArray(body.ranges)) {
                        wall = body.ranges.map(function (r) {
                            return { fromMs: r.from_ms != null ? +r.from_ms : NaN, toMs: r.to_ms != null ? +r.to_ms : NaN, utcFrom: typeof r.from === 'string' ? parseIsoMs(r.from) : null, utcTo: typeof r.to === 'string' ? parseIsoMs(r.to) : null };
                        }).filter(function (r) { return r.utcFrom != null && r.utcTo != null && Number.isFinite(r.fromMs) && Number.isFinite(r.toMs) && r.toMs > r.fromMs && r.utcTo > r.utcFrom; });
                    }
                    if (window.OVSeekPreview) index = window.OVSeekPreview.readIndex(body, new URL(framesUrl, location.href).href);
                    grab();
                    if (!again && index && index.frames && index.frames.status === 'pending') setTimeout(function () { load(true); }, 30000);
                })
                .catch(function () { /* no index yet: the bar stays, its hover shows the time */ });
        }
        var data = {};
        var controls = { captions: false };
        // Every item keeps the bar, an audio-only one too (the shared audio preset has none): its chapters, gaps, Share
        // at a moment and the remembered place are the snapshot's, not the pictures'. mode is said, since the audio
        // preset gives the part no options of its own (without it the part would wait for a live timeline).
        controls.timeline = { mode: 'vod', shareUrl: shareUrl, onGapChange: function (g) { gap = g; paintChip(); } };
        if (oid) controls.timeline.broadcastId = decodeURIComponent(oid);
        if (durMs()) data.timeline = timeline();
        var player = window.OVPlayer.create(box, { preset: preset, controls: controls, data: data });
        box.ovvPlayer = player;
        video.addEventListener('loadedmetadata', grab);
        video.addEventListener('durationchange', grab);
        video.addEventListener('timeupdate', function () { if (gap) paintChip(); });
        player.ready.then(function () { up = true; sound(); grab(); load(false); });
        // Captions draw nothing before the picture moves: their part (and its file) joins at the first press.
        var press = ['pointerdown', 'keydown', 'play'];
        function captions() {
            press.forEach(function (t) { box.removeEventListener(t, captions, true); });
            player.ready.then(function () {
                box.ovvCaptions = window.OVPlayer.create(video.closest('.ov-player') || box, { preset: preset, controls: { prefs: false, player: false, timeline: false } });
            });
        }
        if (box.hasAttribute('data-ovv-captions')) press.forEach(function (t) { box.addEventListener(t, captions, true); });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
    else mount();
})();`;
// The page carries this on every playable item: minified once by openvibe-shared/minify (as /shared/ files are served),
// sent without its indentation until that is done or if it fails.
let playerScriptBody = PLAYER_SCRIPT_SRC.replace(/^ +/gm, '');
const playerScriptMinified = require('openvibe-shared/minify').minifyJs(PLAYER_SCRIPT_SRC)
    .then((code) => { if (code && code.length < playerScriptBody.length) playerScriptBody = code; })
    .catch(() => { /* keep the plain body */ });

/**
 * withIndex: the item has a timeline snapshot. The page reads it with the shared OVSeekPreview.readIndex (ranges, gaps,
 * markers, hover pictures), so it loads ov-seek-preview.js itself: since openvibe-shared 4.568.0 the one player loads
 * that file only for data.framesUrl, which would make the bar fetch the snapshot a second time.
 */
function playerScripts(withIndex) {
    const url = playerCoreUrl();
    if (!url) return '';
    let reader = '';
    if (withIndex) { try { reader = `\n  <script src="${ovServe.url('ov-seek-preview.js')}" defer></script>`; } catch { /* the bar shows the time alone */ } }
    return `${reader}\n  <script src="${url}" defer></script>\n  <script>\n${playerScriptBody}\n</` + 'script>';
}

/**
 * True when the request is a top-level browser navigation (or a preview
 * crawler) that should see the watch page rather than the media bytes.
 * Players and fetches (Sec-Fetch-Dest: video / empty, Accept without
 * text/html, Range requests) always get the bytes, as does ?raw=1.
 */
function wantsHtmlPage(req) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    if (req.query && (req.query.raw != null || req.query.download != null)) return false;
    if (req.headers.range) return false;
    const dest = req.headers['sec-fetch-dest'];
    if (dest) return dest === 'document';
    if (PAGE_BOTS.test(String(req.headers['user-agent'] || ''))) return true;
    const accept = String(req.headers.accept || '');
    return /(^|,)\s*text\/html/.test(accept);
}

function creatorLine(record) {
    // Media stores the owning app's user id only; the app's page carries the name.
    return record.display_name || record.username || null;
}

/** Where this item is watched: OpenVibe.Video for Live's (on its /watch?v=<watch id> page), the owning app's own page otherwise. */
function sourcePage(kind, record) {
    return watchPageUrl(kind, record.app_id, record.id, record.watch_id || null);
}

/**
 * The canonical watch page of an item when it lives on another site: an absolute https URL
 * (OpenVibe.Video for Live's items, the owning app's own page otherwise). Null when this site
 * IS the canonical home (the same host), or when the URL is not an absolute https URL: the
 * caller then keeps serving what it serves today instead of redirecting nowhere.
 */
function canonicalPageUrl(kind, record) {
    const url = sourcePage(kind, record);
    if (!url) return null;
    let target, self;
    try { target = new URL(url); self = new URL(config.publicUrl); } catch { return null; }
    if (target.protocol !== 'https:') return null;
    if (target.hostname === self.hostname) return null;   // this site is the canonical home
    return target.toString();
}

/** A clip the owning app's automation cut (AI moments), not a person. */
function isAiClip(kind, record) {
    return kind === 'clip' && !!Number(record.auto_generated || 0);
}

// Apps whose items have their own watch page on another site: Live's recordings and clips (OpenVibe.Video's /v and
// /c), and OpenVibe.Video's uploads (app media-hub: /u/vup_…, an id only MediaHub knows). Media's page for one of them
// never competes with it in search (SEO audit 11-03: upload 6155 was indexable here and on openvibe.video).
const PAGES_ELSEWHERE = new Set(['live', 'media-hub']);

/**
 * May search engines index this watch page? Only when it is public, Media is its canonical home (the
 * owning app has no watch page of its own: PAGES_ELSEWHERE), and a person made it: AI clips are noindex,
 * as on Live. The sitemap lists exactly these pages (server/public/crawl.js).
 */
function watchIndexable(kind, record) {
    const visibility = record.visibility || (record.is_public ? 'public' : 'private');
    const pageElsewhere = PAGES_ELSEWHERE.has(record.app_id || 'live');
    return visibility === 'public' && !pageElsewhere && !isAiClip(kind, record);
}

// The health states finalize, the recorder and the health job quarantine a recording with (crawl.js WATCH_WHERE).
const UNPUBLISHED_HEALTH = new Set(['corrupt', 'zero_byte', 'missing_file', 'needs_review']);

/**
 * May this watch page send its title to Search as the "Elsewhere on OpenVibe" query? Only when the route enforced a
 * public audience (`audience`, from the share row when there is one: a grouped VOD can keep a Specific-people share
 * while a sibling's update marks its row public) and the row is published: public in the column and in is_public
 * (a quarantine clears is_public and leaves visibility), not quarantined, not in a quarantined health state, titled.
 * A caller that did not read the audience (null, or a failed share read) gets no query.
 */
function relatedQueryAllowed(kind, record, audience) {
    if (audience !== 'public' || !record || !String(record.title || '').trim()) return false;
    if ((record.visibility || (Number(record.is_public) ? 'public' : 'private')) !== 'public') return false;
    // vods.is_public is the publication switch (WATCH_WHERE: = 1); a clip row with none is public (COALESCE 1).
    if (kind === 'vod' ? Number(record.is_public) !== 1 : (record.is_public != null && Number(record.is_public) !== 1)) return false;
    if (record.quarantined_at || UNPUBLISHED_HEALTH.has(String(record.health_status || ''))) return false;
    return true;
}

/**
 * The source VOD link for an AI clip, or null. `record.source_vod` is read with the clip
 * (server/public/source-vod.js): it must be a row /v/:id answers 200 for — not private, not a
 * clips-only shell, finished and playable — and not missing. Without that evidence no link is shown:
 * a private or unread VOD used to be linked anyway and answered 404.
 */
function sourceVodHref(record) {
    const source = record && record.source_vod;
    if (!source) return null;
    const visibility = source.visibility || (Number(source.is_public) ? 'public' : 'private');
    if (visibility === 'private') return null;
    if (Number(source.clips_only || 0) || Number(source.is_recording || 0)) return null;
    if (!source.playable) return null;
    const id = source.id != null ? source.id : record.vod_id;
    return id != null ? `${config.publicUrl}/v/${id}` : null;
}

/**
 * What the watch page says instead of a player when the item is not playable (readiness.reason,
 * server/objects/readiness.js): [heading, detail].
 */
function unavailableText(kind, reason) {
    const isVod = kind === 'vod';
    const thing = isVod ? 'recording' : 'clip';
    switch (reason) {
        case 'recording': return ['Still being recorded', 'This stream is still being recorded. It can be watched here once the recording is finished.'];
        case 'processing': return ['Still processing', isVod ? 'This recording is still being processed. Check back in a few minutes.' : 'This clip is still being cut. Check back in a minute.'];
        case 'verification_pending': return ['Still processing', `The stored copy of this ${thing} has not been checked yet. Check back soon.`];
        case 'failed': return ['Not available', isVod ? 'This recording could not be processed.' : 'This clip could not be cut.'];
        case 'no_verified_copy': return ['Not available', `No verified copy of this ${thing} can be found right now.`];
        default: return ['Not available', `This ${thing} cannot be played right now.`];
    }
}

/**
 * /v/:id and /c/:id as a page. Canonical stays with the owning app when that
 * app serves the item (Live's /vod/:id and /clip/:id); anything else is
 * self-canonical here.
 *
 * `readiness` (server/objects/readiness.js, computed by the route) decides whether a player is
 * offered: when it is not playable the page says why (still recording, still processing, not
 * available), offers no player or download, carries no video metadata and is noindex. Without it
 * (callers that vouch for the bytes themselves) the player is rendered.
 */
/** opts.train: false when the uploader said no to AI training (robots meta noai, noimageai; server/ai-training.js). */
/** opts.audience: the audience the route enforced (the share row's, else the column's); null when it was not read. */
/** opts.signedQuery: `exp=…&sig=…` the route verified for this row; put on the player and download link only. */
/** opts.sandbox: the row is a developer project's sandbox tenant's (ADR-014): the page is read as a private item's whatever
 *  the column says (no Markdown twin, noindex, no structured data or summary, no transcript links), as the route reads it. */
function renderWatchPage(kind, record, readiness = null, captionLangs = null, { train = true, audience = null, signedQuery = null, sandbox = false } = {}) {
    const isVod = kind === 'vod';
    const id = record.id;
    const self = `${config.publicUrl}/${isVod ? 'v' : 'c'}/${id}`;
    const rawUrl = `${self}?raw=1`;
    // The player and the download link only: a page opened through the row's signed link reads its bytes with the same
    // signature (routes.js, signedQuery). The metadata below (og:video, contentUrl) never carries it.
    const playUrl = signedQuery ? `${rawUrl}&${signedQuery}` : rawUrl;
    // The visibility the route enforced for the row's own page: a sandbox row is private (routes.js), so nothing below
    // advertises it as public (index, a Markdown twin, a VideoObject) or links an answer that looks missing to a reader.
    const visibility = sandbox ? 'private' : (record.visibility || (record.is_public ? 'public' : 'private'));
    const title = snip(record.title || (isVod ? `VOD #${id}` : `Clip #${id}`), 120);
    const ai = isAiClip(kind, record);
    // An AI clip is attributed to no person: the automation cut it from someone's stream.
    const by = ai ? null : creatorLine(record);
    const ownerUrl = by && record.username ? ((record.app_id || 'live') === 'live'
        ? `https://openvibe.video/@${encodeURIComponent(record.username)}`
        : `${appUrl(record.app_id)}/@${encodeURIComponent(record.username)}`) : null;
    const description = snip(record.description || record.ai_overview || `${isVod ? 'A recorded live stream' : ai ? 'An AI-picked clip from a live stream' : 'A clip'}${by ? ` by ${by}` : ''} on the OpenVibe network.`, 200);
    // A private item's page is its owner's: its picture is signed, or /t/ would refuse it (private-pictures.js).
    const thumb = require('../thumbnails/private-pictures').pictureUrl(kind, record, abs(record.thumbnail_url));
    const ownedByLive = (record.app_id || 'live') === 'live';
    const canonical = ownedByLive ? sourcePage(kind, record) : self;
    const playable = !readiness || !!readiness.playable;
    const publicVod = isVod && !record.clips_only
        && visibility === 'public'
        && (!audience || audience === 'public');
    const preview = publicVod && playable && record.preview_url
        ? abs(require('../thumbnails/preview-service').normalizePreviewUrl(record.preview_url)) : null;
    // The owning app has the canonical page; unlisted items, AI clips and pages without a player never index.
    const robots = playable && !sandbox && watchIndexable(kind, record) ? 'index, follow' : 'noindex, follow';
    const sourceVod = ai && record.vod_id ? sourceVodHref(record) : null;
    const mime = VIDEO_MIME[path.extname(record.file_path || '').toLowerCase()] || 'video/mp4';
    const uploadDate = isoDate(record.created_at);
    const duration = isoDuration(record.duration_seconds);
    // The one view store when the page route attached it; a crawl (or a legacy row) falls back to view_count.
    const viewTotal = record.counts && record.counts.views != null ? Number(record.counts.views) : (record.view_count != null ? Number(record.view_count) : null);
    // Only the public views here: the real numbers (engaged viewers and the rest) are the creator's and staff's (12-16).

    const videoObject = {
        '@type': 'VideoObject',
        name: title,
        description,
        url: canonical,
        contentUrl: rawUrl,
        embedUrl: self,
        ...(thumb ? { thumbnailUrl: [thumb] } : {}),
        ...(uploadDate ? { uploadDate } : {}),
        ...(duration ? { duration } : {}),
        author: ownerUrl ? { '@type': 'Person', name: by, url: ownerUrl } : { '@type': 'Organization', name: 'OpenVibe AI', url: NETWORK_URL },
        creator: ownerUrl ? { '@type': 'Person', name: by, url: ownerUrl } : { '@type': 'Organization', name: 'OpenVibe AI', url: NETWORK_URL },
        ...(sourceVod ? { isBasedOn: sourceVod } : {}),
        ...(viewTotal ? { interactionStatistic: { '@type': 'InteractionCounter', interactionType: 'https://schema.org/WatchAction', userInteractionCount: viewTotal } } : {}),
        publisher: { '@type': 'Organization', name: 'OpenVibe', url: NETWORK_URL },
        isFamilyFriendly: true,
    };

    const metaBits = [
        isVod ? 'VOD' : ai ? 'AI clip' : 'Clip',
        record.duration_seconds ? fmtDuration(record.duration_seconds) : null,
        viewTotal != null ? `${viewTotal.toLocaleString('en-US')} view${viewTotal === 1 ? '' : 's'}` : null,
        fmtDate(record.created_at) || null,
        by ? (ownerUrl ? `by <a href="${esc(ownerUrl)}"${nameAttr({ subject: record.owner_subject || record.creator_subject || record.subject, username: record.username, is_ai: ai })}>${esc(by)}</a>` : `by <span${nameAttr({ subject: record.owner_subject || record.creator_subject || record.subject, username: record.username, is_ai: ai })}>${esc(by)}</span>`) : null,
    ].filter(Boolean);

    // Live owns the scene notes behind audio description (X1): every Live watch page offers the track, same
    // origin; a private item's track only loads for someone who can prove they may see it (descriptions.js).
    const descriptionTrack = ownedByLive
        ? `\n      <track kind="descriptions" srclang="en" label="Audio description" src="${esc(`${self}/descriptions.vtt`)}">`
        : '';
    // Captions (M31): subtitle tracks for exactly the languages AI holds for this object, probed
    // by the page handler (captionLangs); absent param (crawl renders) or no track -> no element,
    // the M25 inert state. The shared player adopts these and its menu switches language.
    const captionTracks = Array.isArray(captionLangs)
        ? captionLangs.map((e) => `\n      <track kind="subtitles" srclang="${esc(e.lang)}" label="${esc(e.label || e.lang)}" src="${esc(`${self}/captions.vtt?lang=${encodeURIComponent(e.lang)}${signedQuery ? `&${signedQuery}` : ''}`)}"${e.isDefault ? ' default' : ''}>`).join('')
        : '';
    const [stateTitle, stateText] = playable ? [null, null] : unavailableText(kind, readiness.reason);
    // No preload: a long recording is a fragmented MP4 whose moov has no duration, so Chrome keeps range-reading the
    // whole file to find one, never reaches HAVE_METADATA, and the window's load event waits for it (v/6170: 30 s+
    // timeout). The poster is the first frame, and pressing play still fetches the bytes; the page itself must load.
    const player = playable
        ? `<div class="player"${playerAttrs(kind, record, captionLangs)}>
    <video data-ov-player controls playsinline preload="none"${thumb ? ` poster="${esc(thumb)}"` : ''} src="${esc(playUrl)}">${descriptionTrack}${captionTracks}
      Your browser cannot play this video. <a href="${esc(playUrl)}">Download it</a> instead.
    </video>
  </div>`
        : `<div class="player unavailable" role="status" data-readiness="${esc(readiness.reason || 'unavailable')}">
    <p class="state">${esc(stateTitle)}</p>
    <p class="state-detail">${esc(stateText)}</p>
  </div>`;

    // Next steps on other OpenVibe products (Shared ADR 0002, D94): real pages that work signed out, no
    // identity in the URL; the kit keeps at most four and appends ?ov_from=media.
    // Elsewhere on OpenVibe (plan 10r(c)): Shared ov-related.js fills this place with relatives from the other
    // sites (the navbar loads it for the mark; at Media's current Shared pin the place simply stays empty and
    // takes no room). Its data-q is sent to Search, so only an item everybody may see carries it
    // (relatedQueryAllowed): never a private, unlisted, Specific-people or quarantined item's title.
    const mediaHost = (() => { try { return new URL(config.publicUrl).hostname; } catch { return 'openvibe.media'; } })();
    const related = relatedQueryAllowed(kind, record, audience)
        ? `<section class="ovm-related" data-ov-related data-q="${esc(snip(record.title, 120))}" data-site="${esc(mediaHost)}" data-limit="6"></section>\n  `
        : '';

    const nextSteps = showcase.nextSteps({ id: 'after-watch', title: 'What next?', items: [
        ownedByLive ? { what: 'Watch on OpenVibe.Video', text: 'The watch page for this video.', href: canonical, to: 'video', from: 'media' } : null,
        sourceVod ? { what: 'See the VOD this clip came from', text: 'The full stream, auto-recorded.', href: sourceVod, from: 'media' } : null,
        playable && !isVod ? { what: 'Go live from your browser', text: 'No OBS and no follower minimum: stream on OpenVibe.Live and clip the best moments.', href: 'https://openvibe.live/', to: 'live', from: 'media' } : null,
        { what: 'Browse everything on OpenVibe.Media', text: 'Every public video, clip and file on the network.', href: `${config.publicUrl}/`, from: 'media' },
    ].filter(Boolean) });

    const body = `
  <h1>${esc(title)}</h1>
  <p class="meta">${metaBits.map(b => `<span>${b}</span>`).join('<span aria-hidden="true">·</span>')}</p>
  ${player}${playable ? playerScripts(!!timelineObjectId(record)) : ''}
  <div class="actions">
    ${playable ? `<a class="btn ghost" href="${esc(playUrl)}" download>Download ${isVod ? 'VOD' : 'clip'}</a>` : ''}
    ${publicVod ? `<a class="btn ghost" href="${esc(`${self}/transcript.txt`)}">Transcript (text)</a>` : ''}
    ${isVod && !sandbox ? `<a class="btn ghost" href="${esc(`${self}/transcript.json`)}">Transcript (JSON)</a>` : ''}
    ${preview ? `<a class="btn ghost" href="${esc(preview)}">Short preview</a>` : ''}
    <button type="button" class="btn ghost" data-ov-share-sheet data-kind="${isVod ? 'vod' : 'clip'}" data-id="${id}"
      data-title="${esc(title)}" data-url="${self}" data-text="${esc(description)}"${thumb ? ` data-image="${esc(thumb)}"` : ''}>Share</button>
  </div>
  ${record.description ? `<p class="desc">${esc(snip(record.description, 2000))}</p>` : ''}
  ${record.ai_overview && record.ai_overview !== record.description ? `<section><h2 class="h2">Overview</h2><p class="desc">${esc(snip(record.ai_overview, 3000))}</p></section>` : ''}
  ${related}${nextSteps}`;

    const css = `
  .player { position: relative; background: #000; border-radius: 12px; overflow: hidden; border: 1px solid var(--line); margin: 0 0 1rem; }
  .ovv-reconnecting { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; z-index: 6; }
  .ovv-reconnecting[hidden] { display: none; }
  .ovv-reconnecting p { margin: 0; padding: 8px 16px; border-radius: 999px; background: color-mix(in srgb, var(--panel, #131c2e) 82%, transparent); border: 1px solid var(--line); font-size: .9rem; font-weight: 600; color: #fff; }
  .ovv-reconnecting span { opacity: .75; font-weight: 500; }
  .player video { display: block; width: 100%; max-height: 72vh; background: #000; }
  /* The shared player hides its volume slider on a screen of 380 px or less; this player is narrower than its screen,
     so the same cut follows the player's own width (at 390 px the slider pushed Fullscreen out of the bar). */
  .player { container-type: inline-size; }
  @container (max-width: 380px) { .ov-player.can-volume .ov-player-volume-slider { display: none; } }
  .player.unavailable { background: var(--panel); padding: 2.5rem 1.2rem; text-align: center; }
  .player .state { font-size: 1.15rem; font-weight: 600; margin: 0 0 .4rem; color: var(--text); }
  .player .state-detail { margin: 0; color: var(--muted); }
  .h2 { font-size: 1rem; margin: 1.2rem 0 .3rem; color: var(--text); }`;

    // Structured data and the AI summary describe public items only; unlisted and private pages carry none.
    const described = playable && visibility === 'public' && (ai || !!ownerUrl);
    return pageFrame.page({
        ...(train === false ? { train: false } : {}),
        seo: {
            title: `${title} — ${SITE_NAME}`, description, canonical, robots,
            image: thumb || undefined, ogType: playable ? 'video.other' : 'website',
            // No playable bytes: no video URL for previews and no VideoObject that names them.
            video: playable ? { url: rawUrl, type: mime } : undefined,
            alternates: publicVod ? [
                { href: `${self}/transcript.txt`, type: 'text/plain', title: 'Transcript and summary' },
                { href: `${self}/transcript.json`, type: 'application/json', title: 'Transcript with timing and summary' },
                ...(preview ? [{ href: preview, type: 'video/mp4', title: 'Short preview' }] : []),
            ] : [],
            jsonLd: described ? [videoObject] : [],
        },
        css, body,
        summary: described ? {
            summary: description, url: canonical,
            facts: [
                ['Duration', record.duration_seconds ? fmtDuration(record.duration_seconds) : null],
                ['Views', viewTotal != null ? viewTotal.toLocaleString('en-US') : null],
            ].filter(([, v]) => v != null),
            updated: uploadDate || undefined,
        } : undefined,
        history: { type: isVod ? 'vod' : 'clip', title, image_url: thumb || null, private: visibility === 'private', mature: !!record.mature },
        footer: { variant: 'compact' },
        // A public or unlisted item has a Markdown twin; a private one is a person's own and has none.
        agentLayer: visibility !== 'private',
    });
}

/**
 * The page a person who is not on a Specific-people recording's list sees: the audience, never the
 * title, the description, the pictures or the player. OVShare.gate offers "Ask for access" to a
 * signed-in person and "Sign in" to everybody else.
 */
function renderShareGate(kind, id, { signedInAs = null, signInUrl = '/auth/login' } = {}) {
    const isVod = kind === 'vod';
    const body = `<section class="message">
<h1>A ${isVod ? 'recording' : 'clip'} on OpenVibe.Media</h1>
<p>This is shared with specific people.</p>
<div data-ov-share-gate data-kind="${isVod ? 'vod' : 'clip'}" data-id="${esc(id)}"${signedInAs ? ` data-signed-in-as="${esc(signedInAs)}"` : ''} data-sign-in-url="${esc(signInUrl)}">This ${isVod ? 'recording' : 'clip'} is shared with specific people on OpenVibe.Media.</div>
</section>
<script src="${ovServe.url('ov-share.js')}" defer></script>`;
    return pageFrame.page({
        seo: {
            title: `A ${isVod ? 'recording' : 'clip'} on OpenVibe.Media`,
            description: `A ${isVod ? 'recording' : 'clip'} shared with specific people on OpenVibe.Media.`,
            canonical: `${config.publicUrl}/${isVod ? 'v' : 'c'}/${encodeURIComponent(id)}`,
            robots: 'noindex, nofollow',
        },
        body,
        css: `.message { max-width: 640px; margin: 3rem auto; padding: 0 1rem; }`,
        footer: { variant: 'compact' },
    });
}

module.exports = { playerScriptMinified, wantsHtmlPage, renderWatchPage, renderShareGate, sourcePage, canonicalPageUrl, watchIndexable, relatedQueryAllowed, isAiClip };
