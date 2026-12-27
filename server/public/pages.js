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
 * The shared timeline bar on the watch page (M24, plan-dvr §4): ov-timeline under the <video>,
 * bound to it both ways, with hover previews from Media's frames index (frames-json-format-1217,
 * GET /v1/timelines/<objectId>). The same snapshot's gaps and markers ride the bar too (M27, D17);
 * the playhead in a gap raises the reconnecting chip over the last frame. ov-timeline.js joins the page only when the pinned
 * openvibe-shared carries it (4.464.0): ovServe.url throws for a file the pin lacks, so the URL is
 * probed once and cached. The mount script is inline (this site serves no first-party page JS);
 * the bar's own scripts are the shared ones. Duration comes from the row first (a long recording's
 * fragmented MP4 may never report one from metadata alone), then from the video itself. Shared
 * moment links follow plan-dvr §1: the snapshot's verified UTC ranges map ?t=<ISO> (or a relative
 * ?t=-90s from the end) to elapsed time, and Share writes ?t=<ISO> once the clock is known (plain
 * elapsed seconds stay the fallback for a timeline without calibrated UTC).
 */
let timelineSharedUrlCache = null;
function timelineSharedUrl() {
    if (timelineSharedUrlCache == null) {
        try { timelineSharedUrlCache = ovServe.url('ov-timeline.js'); } catch { timelineSharedUrlCache = ''; }
    }
    return timelineSharedUrlCache;
}

function timelineBarAttrs(record) {
    const oid = /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(record.object_id || '')) ? record.object_id : '';
    const durationMs = Number.isFinite(+record.duration_seconds) && +record.duration_seconds > 0 ? Math.round(+record.duration_seconds * 1000) : 0;
    return ` data-ovv-timeline${oid ? ` data-ovv-frames-url="/v1/timelines/${oid}"` : ''}${durationMs ? ` data-ovv-duration-ms="${durationMs}"` : ''}`;
}

const TIMELINE_BAR_SCRIPT = `<script>
(function () {
    function absolutize(frames, base) {
        if (!frames || !base) return frames;
        // The frames URL here is path-relative (/v1/timelines/<oid> is this service's own route);
        // an asset URL resolves against its absolute form, never against the watch page (batch 7).
        var absBase = base;
        try { absBase = new URL(base, location.href).toString(); } catch { /* keep the raw base */ }
        function fix(u) {
            if (!u || /^(https?:|data:|blob:)/i.test(u)) return u;
            try { return new URL(u, absBase).toString(); } catch { return u; }
        }
        (frames.sheets || []).forEach(function (sh) { sh.url = fix(sh.url); });
        (frames.recent || []).forEach(function (fr) { fr.url = fix(fr.url); });
        frames.frame_url_template = fix(frames.frame_url_template);
        return frames;
    }
    function mount() {
        var bar = document.querySelector('[data-ovv-timeline]');
        var video = document.querySelector('video[data-ov-player]');
        if (!bar || !video || !window.OpenVibeTimeline || bar.dataset.ovvMounted) return;
        bar.dataset.ovvMounted = '1';
        var framesUrl = bar.getAttribute('data-ovv-frames-url') || '';
        var durationAttr = +(bar.getAttribute('data-ovv-duration-ms') || 0);
        var tl = null;
        var framesCache = null;
        var serverRanges = null;
        var serverGaps = null;
        var serverMarkers = null;
        var serverBroadcast = null;
        var serverStartedAt = null;
        var serverWallRanges = [];
        var overlay = null;
        var overlayText = null;
        var currentGap = null;
        var linkRaw = null;
        var linkApplied = false;
        try { linkRaw = new URLSearchParams(location.search).get('t'); } catch (e) { /* no t */ }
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
            var calendar = new Date(Date.UTC(y, mo - 1, day));
            if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== mo - 1 || calendar.getUTCDate() !== day) return null;
            var ms = Date.parse(v);
            return Number.isFinite(ms) ? ms : null;
        }
        function durationMsNow() {
            return durationAttr || (Number.isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0);
        }
        function parseWall(raw, durationMs) {
            var v = typeof raw === 'string' ? raw.trim() : '';
            if (!v) return null;
            if (SECONDS_SEEK.test(v)) {
                var secs = parseFloat(v);
                return Number.isFinite(secs) && secs >= 0 ? Math.min(Math.round(secs * 1000), durationMs) : null;
            }
            var rel = REL_SEEK.exec(v);
            if (rel) {
                var off = Number(rel[1]) * ({ s: 1, m: 60, h: 3600 }[rel[2].toLowerCase()] || 0);
                return Number.isFinite(off) && off > 0 ? Math.max(0, durationMs - Math.round(off * 1000)) : null;
            }
            var utc = parseIsoMs(v);
            if (utc == null) return null;
            for (var i = 0; i < serverWallRanges.length; i++) {
                var r = serverWallRanges[i];
                if (utc >= r.utcFrom && utc <= r.utcTo) {
                    var elapsed = r.fromMs + (utc - r.utcFrom);
                    return Math.max(0, Math.min(durationMs, elapsed));
                }
            }
            // Only an uncalibrated timeline may extrapolate from started_at; with verified ranges, a gap or a time
            // outside them has no wall-clock link.
            if (serverStartedAt != null && !serverWallRanges.length) return Math.max(0, Math.min(durationMs, utc - serverStartedAt));
            return null;
        }
        function elapsedToUtc(atMs) {
            for (var i = 0; i < serverWallRanges.length; i++) {
                var r = serverWallRanges[i];
                if (atMs >= r.fromMs && atMs <= r.toMs) return r.utcFrom + (atMs - r.fromMs);
            }
            return serverStartedAt != null && !serverWallRanges.length ? serverStartedAt + atMs : null;
        }
        function momentIso(ms) {
            return new Date(ms).toISOString().replace(/\\.000Z$/, 'Z');
        }
        function shareUrl(atMs) {
            var u = new URL(location.href);
            var utc = elapsedToUtc(atMs);
            if (utc != null && Number.isFinite(utc)) {
                u.searchParams.set('t', momentIso(utc));
                u.hash = '';
                return u.toString().replace(/%3A/gi, ':');
            }
            u.searchParams.set('t', String(Math.round(atMs / 1000)));
            u.hash = '';
            return u.toString();
        }
        function applyLinkMs(ms) {
            if (!tl) return;
            var seg = typeof tl.segments === 'function' ? tl.segments() : null;
            if (seg && Array.isArray(seg.ranges) && !seg.ranges.length) return;
            linkApplied = true;
            var landed = tl.seek(ms, 'link');
            var sec = landed / 1000;
            if (video.readyState >= 1) {
                try { video.currentTime = sec; } catch (e) { /* still settling */ }
            } else {
                video.addEventListener('loadedmetadata', function () { try { video.currentTime = sec; } catch (e) { /* still settling */ } }, { once: true });
            }
        }
        function applyPendingLink() {
            if (linkApplied || linkRaw == null) return;
            var durationMs = durationMsNow();
            if (!durationMs) return;
            var targetMs = parseWall(linkRaw, durationMs);
            if (targetMs != null) applyLinkMs(targetMs);
        }
        function ensureOverlay() {
            if (overlay) return;
            var player = video.closest('.player');
            if (!player) return;
            overlay = document.createElement('div');
            overlay.className = 'ovv-reconnecting';
            overlay.setAttribute('role', 'status');
            overlay.hidden = true;
            var chip = document.createElement('p');
            overlayText = document.createElement('span');
            chip.textContent = 'Reconnecting… ';
            chip.appendChild(overlayText);
            overlay.appendChild(chip);
            player.appendChild(overlay);
        }
        function paintOverlay() {
            if (!overlay) return;
            if (!currentGap) { overlay.hidden = true; return; }
            var left = Math.max(0, currentGap.to - (tl ? tl.position() : 0));
            var secs = Math.round(left / 1000);
            overlayText.textContent = (GAP_WORDS[currentGap.reason] || 'Gap in the stream') + ' · back in ' + Math.floor(secs / 60) + ':' + ('0' + (secs % 60)).slice(-2);
            overlay.hidden = false;
        }
        function timelineObj(durationMs) {
            var out = {
                start: 0,
                ranges: serverRanges !== null ? serverRanges : [{ from: 0, to: durationMs }],
                liveEdge: durationMs,
                windowEnd: durationMs,
                markers: serverMarkers || [],
            };
            if (serverGaps && serverGaps.length) out.gaps = serverGaps;
            if (serverBroadcast) out.broadcast = serverBroadcast;
            if (framesCache) out.frames = framesCache;
            return out;
        }
        function ensureTl() {
            var durationMs = durationMsNow();
            if (!durationMs) return;
            if (!tl) {
                // M29: resume keyed to the broadcast (the timeline object id), not the part; a shared
                // ?t= link still wins over the remembered place. A wall-clock link needs the snapshot's
                // verified UTC ranges, so it is applied once loadFrames has the snapshot.
                var targetMs = linkRaw == null ? null : parseWall(linkRaw, durationMs);
                var bcMatch = /\\/timelines\\/([^/?#]+)/.exec(framesUrl || '');
                var createOpts = {
                    mode: 'vod',
                    timeline: timelineObj(durationMs),
                    shareUrl: shareUrl,
                    onGapChange: function (gap) { currentGap = gap; ensureOverlay(); paintOverlay(); },
                    onAction: function (action, atMs, extra) {
                        if (action === 'catchup') video.playbackRate = extra ? 1.1 : 1;
                    },
                };
                if (bcMatch) createOpts.broadcastId = decodeURIComponent(bcMatch[1]);
                if (targetMs != null) createOpts.position = Math.min(targetMs, durationMs);
                tl = window.OpenVibeTimeline.create(bar, createOpts);
                tl.bindVideo(video, { startMs: 0 });
                // A shared ?t= link seeks on landing (02:37): the search param is not a
                // media fragment, so nothing else ever applies it. Before metadata a
                // seek throws (and the first ensureTl may run that early), so applyLinkMs
                // waits for loadedmetadata when it has to.
                if (targetMs != null) applyLinkMs(targetMs);
                if (targetMs == null && tl.position() > (video.currentTime || 0) * 1000 + 1000 && tl.position() < durationMs - 2000) {
                    try { video.currentTime = tl.position() / 1000; } catch (e) { /* metadata still settling */ }
                }
                video.addEventListener('timeupdate', function () { if (currentGap) paintOverlay(); });
            } else {
                tl.setTimeline(timelineObj(durationMs));
            }
            applyPendingLink();
        }
        function loadFrames(retryPending) {
            if (!framesUrl) return;
            fetch(framesUrl, { headers: { accept: 'application/json' } })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (body) {
                    if (!body) return;
                    if (typeof body.started_at === 'string') {
                        var startedMs = parseIsoMs(body.started_at);
                        if (startedMs != null) serverStartedAt = startedMs;
                    }
                    // An explicit ranges: [] stays empty (04:20): the timeline reports
                    // nothing watchable, so the whole recording is a gap -- only an
                    // ABSENT ranges field falls back to the full-duration paint.
                    if (Array.isArray(body.ranges)) {
                        serverWallRanges = [];
                        serverRanges = body.ranges.map(function (r) {
                            var fromMs = r.from_ms != null ? +r.from_ms : NaN;
                            var toMs = r.to_ms != null ? +r.to_ms : NaN;
                            var utcFrom = typeof r.from === 'string' ? parseIsoMs(r.from) : null;
                            var utcTo = typeof r.to === 'string' ? parseIsoMs(r.to) : null;
                            if (utcFrom != null && utcTo != null && Number.isFinite(fromMs) && Number.isFinite(toMs)
                                && toMs > fromMs && utcTo > utcFrom) {
                                serverWallRanges.push({ fromMs: fromMs, toMs: toMs, utcFrom: utcFrom, utcTo: utcTo });
                            }
                            return { from: r.from_ms != null ? +r.from_ms : +r.from, to: r.to_ms != null ? +r.to_ms : +r.to };
                        }).filter(function (r) { return Number.isFinite(r.from) && Number.isFinite(r.to) && r.to > r.from; });
                    }
                    if (Array.isArray(body.gaps)) {
                        serverGaps = body.gaps.map(function (g) {
                            var o = { from: +g.from_ms, to: +g.to_ms };
                            if (g.reason) o.reason = String(g.reason);
                            return o;
                        }).filter(function (g) { return Number.isFinite(g.from) && Number.isFinite(g.to) && g.to > g.from; });
                    }
                    if (Array.isArray(body.markers)) {
                        serverMarkers = body.markers.filter(function (m) { return m && Number.isFinite(+m.at_ms); }).map(function (m) {
                            var o = { at_ms: +m.at_ms };
                            if (m.kind) o.kind = String(m.kind);
                            if (m.label || m.title) o.label = String(m.label || m.title);
                            if (m.id) o.id = String(m.id);
                            return o;
                        });
                    }
                    if (body.broadcast && typeof body.broadcast === 'object') serverBroadcast = body.broadcast;
                    if (body.frames) framesCache = absolutize(body.frames, framesUrl);
                    ensureTl();
                    if (retryPending && framesCache && framesCache.status === 'pending') setTimeout(function () { loadFrames(false); }, 30000);
                })
                .catch(function () { /* no index yet: the bar stays, previews show the time */ });
        }
        video.addEventListener('loadedmetadata', ensureTl);
        video.addEventListener('durationchange', ensureTl);
        if (video.readyState >= 1 || durationAttr) ensureTl();
        loadFrames(true);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
    else mount();
})();
</` + 'script>';

/**
 * Player preferences on the watch page (M25): player-prefs.js joins the page only when the pinned
 * openvibe-shared carries it (ovServe.url throws otherwise; probed once and cached). The mount
 * script is inline (this site serves no first-party page JS): it applies volume/mute/speed from
 * OVPlayerPrefs both ways. The prefs sync half lives on the account (Network #1461's sibling
 * routes); signed out everything stays in this site's localStorage.
 *
 * Captions (M31): /v and /c emit <track kind="subtitles"> for exactly the languages AI holds
 * stored caption tracks in for the object (probed by the page handler; captions.js), and the
 * shared ov-captions renderer joins the page only then — adopting those tracks with its language
 * menu and the player-prefs captions preference. No stored track, no track element, no renderer
 * (the M25 inert state), and the descriptions track is unchanged beside them.
 */
let prefsSharedCache = null;
function prefsSharedUrls() {
    if (prefsSharedCache == null) {
        const probe = (n) => { try { return ovServe.url(n); } catch { return ''; } };
        prefsSharedCache = { prefs: probe('player-prefs.js'), captions: probe('ov-captions.js') };
    }
    return prefsSharedCache;
}

const VIDEO_PREFS_SCRIPT = `<script>
(function () {
    function mount() {
        var video = document.querySelector('video[data-ov-player]');
        if (!video) return;
        // Captions (M31): the shared renderer adopts this video's subtitle tracks (language
        // menu + player-prefs preference inside it). Attached here, once, whatever prefs do.
        if (window.OVCaptions && !video._ovvCaptions && video.parentElement) {
            video._ovvCaptions = true;
            try { window.OVCaptions.attach(video.parentElement, { video }); } catch (e) { /* captions never break the player */ }
        }
        if (!window.OVPlayerPrefs) {
            if (document.readyState !== 'complete') window.addEventListener('load', mount, { once: true });
            return;
        }
        if (video._ovvPrefs) return;
        video._ovvPrefs = true;
        function apply() {
            try { video.volume = window.OVPlayerPrefs.get('volume'); } catch (e) { /* */ }
            try { video.muted = !!window.OVPlayerPrefs.get('mute'); } catch (e) { /* */ }
            try {
                var r = window.OVPlayerPrefs.get('rate');
                if (Math.abs((video.playbackRate || 1) - r) > 0.01) video.playbackRate = r;
            } catch (e) { /* */ }
        }
        apply();
        window.OVPlayerPrefs.on(function (k) {
            if (k === 'volume' || k === 'mute' || k === 'rate') apply();
        });
        var volTimer = 0;
        video.addEventListener('volumechange', function () {
            clearTimeout(volTimer);
            volTimer = setTimeout(function () {
                if (Math.abs(window.OVPlayerPrefs.get('volume') - video.volume) > 0.005) window.OVPlayerPrefs.set('volume', video.volume);
                if (window.OVPlayerPrefs.get('mute') !== !!video.muted) window.OVPlayerPrefs.set('mute', !!video.muted);
            }, 300);
        });
        video.addEventListener('ratechange', function () {
            var r = video.playbackRate;
            if (Math.abs(r * 4 - Math.round(r * 4)) < 0.01 && Math.abs(window.OVPlayerPrefs.get('rate') - r) > 0.01) window.OVPlayerPrefs.set('rate', r);
        });
        // Captions ride the <track> elements above; OVCaptions adopted them at mount.
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
    else mount();
})();
</` + 'script>';

function timelineScripts() {
    const url = timelineSharedUrl();
    if (!url) return '';
    return `\n  <script src="${url}" defer></script>\n  ${TIMELINE_BAR_SCRIPT}`;
}

function prefsScripts(captionLangs) {
    const u = prefsSharedUrls();
    if (!u.prefs) return '';
    const captions = u.captions && Array.isArray(captionLangs) && captionLangs.length
        ? `\n  <script src="${u.captions}" defer></script>`
        : '';
    return `\n  <script src="${u.prefs}" defer></script>${captions}\n  ${VIDEO_PREFS_SCRIPT}`;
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
function renderWatchPage(kind, record, readiness = null, captionLangs = null, { train = true, audience = null } = {}) {
    const isVod = kind === 'vod';
    const id = record.id;
    const self = `${config.publicUrl}/${isVod ? 'v' : 'c'}/${id}`;
    const rawUrl = `${self}?raw=1`;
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
        && (record.visibility || (record.is_public ? 'public' : 'private')) === 'public'
        && (!audience || audience === 'public');
    const preview = publicVod && playable && record.preview_url
        ? abs(require('../thumbnails/preview-service').normalizePreviewUrl(record.preview_url)) : null;
    // The owning app has the canonical page; unlisted items, AI clips and pages without a player never index.
    const robots = playable && watchIndexable(kind, record) ? 'index, follow' : 'noindex, follow';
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
        ? captionLangs.map((e) => `\n      <track kind="subtitles" srclang="${esc(e.lang)}" label="${esc(e.label || e.lang)}" src="${esc(`${self}/captions.vtt?lang=${encodeURIComponent(e.lang)}`)}"${e.isDefault ? ' default' : ''}>`).join('')
        : '';
    const [stateTitle, stateText] = playable ? [null, null] : unavailableText(kind, readiness.reason);
    // No preload: a long recording is a fragmented MP4 whose moov has no duration, so Chrome keeps range-reading the
    // whole file to find one, never reaches HAVE_METADATA, and the window's load event waits for it (v/6170: 30 s+
    // timeout). The poster is the first frame, and pressing play still fetches the bytes; the page itself must load.
    const player = playable
        ? `<div class="player">
    <video data-ov-player controls playsinline preload="none"${thumb ? ` poster="${esc(thumb)}"` : ''} src="${esc(rawUrl)}">${descriptionTrack}${captionTracks}
      Your browser cannot play this video. <a href="${esc(rawUrl)}">Download it</a> instead.
    </video>
    <div class="ovv-timelinebar"${timelineBarAttrs(record)}></div>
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
  ${player}${playable ? timelineScripts() : ''}${playable ? prefsScripts(captionLangs) : ''}
  <div class="actions">
    ${playable ? `<a class="btn ghost" href="${esc(rawUrl)}" download>Download ${isVod ? 'VOD' : 'clip'}</a>` : ''}
    ${publicVod ? `<a class="btn ghost" href="${esc(`${self}/transcript.txt`)}">Transcript (text)</a>` : ''}
    ${isVod ? `<a class="btn ghost" href="${esc(`${self}/transcript.json`)}">Transcript (JSON)</a>` : ''}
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
  .player .ovv-timelinebar { padding: 2px 12px 10px; }
  .player .ovv-timelinebar .ovtl-trackwrap { padding-top: 40px; }
  .player.unavailable { background: var(--panel); padding: 2.5rem 1.2rem; text-align: center; }
  .player .state { font-size: 1.15rem; font-weight: 600; margin: 0 0 .4rem; color: var(--text); }
  .player .state-detail { margin: 0; color: var(--muted); }
  .h2 { font-size: 1rem; margin: 1.2rem 0 .3rem; color: var(--text); }`;

    // Structured data and the AI summary describe public items only; unlisted and private pages carry none.
    const described = playable && (record.visibility || (record.is_public ? 'public' : 'private')) === 'public' && (ai || !!ownerUrl);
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
        history: { type: isVod ? 'vod' : 'clip', title, image_url: thumb || null, private: (record.visibility || (record.is_public ? 'public' : 'private')) === 'private', mature: !!record.mature },
        footer: { variant: 'compact' },
        // A public or unlisted item has a Markdown twin; a private one is a person's own and has none.
        agentLayer: (record.visibility || (record.is_public ? 'public' : 'private')) !== 'private',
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

module.exports = { wantsHtmlPage, renderWatchPage, renderShareGate, sourcePage, canonicalPageUrl, watchIndexable, relatedQueryAllowed, isAiClip };
