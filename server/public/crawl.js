/**
 * OpenVibe.Media — crawler files at the origin: /robots.txt, /sitemap.xml, /llms.txt, /llms-full.txt.
 *
 * The sitemap lists the pages search engines may index here: the media index (/) and the watch
 * pages of public, ready VODs and clips that Media is the canonical home of (pages.watchIndexable:
 * not Live's, which Live lists under its own /vod and /clip pages; never AI clips; never private or
 * unlisted; never a developer project's sandbox), and only while they are playable (their object is
 * ready and has a copy whose bytes were verified: server/objects/readiness.js). A URL here always
 * renders `index, follow` with a player.
 */
'use strict';

const express = require('express');
const config = require('../config');
const db = require('../db/database');
const seo = require('openvibe-shared/seo');
const releaseLastmod = require('../sitemap-lastmod');
const cache = require('openvibe-shared/cache-policy');
const pages = require('./pages');
const sourceVod = require('./source-vod');
const readiness = require('../objects/readiness');

const MAX_URLS = 45000;          // under the 50,000-URL sitemap limit
const SITEMAP_MAX_BYTES = 50 * 1024 * 1024 - 1024 * 1024;   // under the 50 MiB (uncompressed) sitemap limit, with room to spare
const LLMS_FULL_MAX_BYTES = 512 * 1024;   // cap an /llms-full.txt over every watch page
const MAX_FULL_PAGES = 2000;     // rows considered for the full-text file (rendering every page at once is unbounded)
const LLMS_FULL_TTL_MS = 10 * 60 * 1000;   // a cold /llms-full.txt renders up to 2000 pages; serve one build for 10 minutes
const LLMS_SUMMARY = 'The media service of the OpenVibe network: it stores and serves recorded live streams (VODs), clips, thumbnails, screenshots and files for the network\'s apps.';
const AGENT_GREETING = [
    '# Hello, crawlers and AI agents: every one of you is welcome on every OpenVibe site.',
    '# Start at /llms.txt. Every page has a Markdown version: add .md to its address, or send Accept: text/markdown.',
    '# Public recording words and summaries: /v/<id>/transcript.txt (or transcript.json); short preview links appear on recording pages when available.',
    '# To act for a person (follow, post, clip, search): /.well-known/mcp.json and the network MCP server https://openvibe.services/mcp',
    '# The whole network, every site: https://openvibe.network/llms.txt',
].join('\n');
const router = express.Router();

const iso = (v) => {
    if (!v) return null;
    const s = String(v);
    const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const abs = (u) => (!u ? null : (/^https?:\/\//i.test(u) ? u : `${config.publicUrl}${u.startsWith('/') ? '' : '/'}${u}`));

/**
 * The watch pages Media is the canonical home of, as SQL: public, finished, playable, made by a person,
 * owned by an app other than Live. The sitemap and the Search documents (./search-documents.js) both
 * use it; pages.watchIndexable and the sandbox check still apply to each row.
 */
const WATCH_WHERE = {
    vod: `COALESCE(vods.is_recording, 0) = 0 AND COALESCE(vods.clips_only, 0) = 0 AND vods.is_public = 1 AND COALESCE(vods.visibility, 'public') = 'public'
          AND vods.quarantined_at IS NULL AND COALESCE(vods.health_status, 'ok') NOT IN ('corrupt', 'zero_byte', 'missing_file', 'needs_review')
          AND vods.file_path IS NOT NULL AND vods.app_id != 'live' AND ${readiness.playableSql('vods.object_id')}`,
    clip: `COALESCE(clips.status, 'ready') = 'ready' AND COALESCE(clips.is_public, 1) = 1 AND COALESCE(clips.visibility, 'public') = 'public'
          AND COALESCE(clips.auto_generated, 0) = 0 AND COALESCE(clips.file_path, '') != '' AND clips.app_id != 'live' AND ${readiness.playableSql('clips.object_id')}`,
};

async function sandboxApps() {
    return new Set((await db.all("SELECT app_id FROM apps WHERE env = 'sandbox'")).map(r => r.app_id));
}

/**
 * A video-sitemap entry (openvibe-shared seo.sitemapXml videos) for one listed watch page, or null without a thumbnail.
 * Google's video sitemap needs the video itself, and neither content_loc nor player_loc may be the page's own <loc>:
 * the entry names the public bytes, `<loc>?raw=1` (the watch page's VideoObject contentUrl, served to anyone who may
 * see the page: pages.wantsHtmlPage), and no player_loc, since Media has no player URL apart from the page.
 */
function sitemapVideo(kind, row, loc) {
    const thumb = row.thumbnail_url ? abs(row.thumbnail_url) : null;
    if (!thumb || !/^https?:\/\//i.test(thumb)) return null;
    const title = String(row.title || (kind === 'vod' ? `VOD #${row.id}` : `Clip #${row.id}`)).trim();
    const description = String(row.description || row.ai_overview || `${kind === 'vod' ? 'A recorded live stream' : 'A clip from a live stream'} on the OpenVibe network.`).trim();
    if (!title || !description) return null;
    return {
        thumbnail_loc: thumb, title, description,
        content_loc: `${loc}?raw=1`,
        ...(Number(row.duration_seconds) > 0 ? { duration: Math.round(Number(row.duration_seconds)) } : {}),
        ...(iso(row.created_at) ? { publication_date: iso(row.created_at) } : {}),
        ...(Number(row.view_count) > 0 ? { view_count: Math.round(Number(row.view_count)) } : {}),
    };
}

/**
 * The sitemap XML for `urls` (most important first), cut to the entries that fit in `maxBytes`: a sitemap may be at
 * most 50 MiB uncompressed, and with video entries (descriptions up to 2048 characters) 45,000 URLs can pass that.
 * Each entry is charged what it adds on its own (an overestimate when it declares the video namespace), so the
 * result never passes the cap; the entries cut are the last ones (the oldest watch pages).
 */
function cappedSitemapXml(urls, maxBytes = SITEMAP_MAX_BYTES) {
    const full = seo.sitemapXml(urls);
    if (Buffer.byteLength(full) <= maxBytes) return full;
    const empty = Buffer.byteLength(seo.sitemapXml([]));
    let used = empty;
    const kept = [];
    for (const u of urls) {
        const cost = Buffer.byteLength(seo.sitemapXml([u])) - empty;
        if (used + cost > maxBytes) break;
        used += cost;
        kept.push(u);
    }
    return seo.sitemapXml(kept);
}

/** The indexable watch pages, newest first: [{ loc, lastmod, images, videos? }]. */
async function sitemapEntries() {
    const sandbox = await sandboxApps();
    const out = [];
    const vods = await db.all(`SELECT id, app_id, visibility, is_public, title, description, ai_overview, thumbnail_url, duration_seconds, view_count, created_at FROM vods
        WHERE ${WATCH_WHERE.vod} ORDER BY created_at DESC LIMIT ?`, [MAX_URLS]);
    for (const v of vods) {
        if (sandbox.has(v.app_id) || !pages.watchIndexable('vod', v)) continue;
        const loc = `${config.publicUrl}/v/${v.id}`;
        const video = sitemapVideo('vod', v, loc);
        out.push({ loc, lastmod: iso(v.created_at), images: v.thumbnail_url ? [abs(v.thumbnail_url)] : [], ...(video ? { videos: [video] } : {}) });
    }
    const clips = await db.all(`SELECT id, app_id, visibility, is_public, auto_generated, title, description, ai_overview, thumbnail_url, duration_seconds, view_count, created_at FROM clips
        WHERE ${WATCH_WHERE.clip} ORDER BY created_at DESC LIMIT ?`, [MAX_URLS]);
    for (const c of clips) {
        if (sandbox.has(c.app_id) || !pages.watchIndexable('clip', c)) continue;
        const loc = `${config.publicUrl}/c/${c.id}`;
        const video = sitemapVideo('clip', c, loc);
        out.push({ loc, lastmod: iso(c.created_at), images: c.thumbnail_url ? [abs(c.thumbnail_url)] : [], ...(video ? { videos: [video] } : {}) });
    }
    out.sort((a, b) => String(b.lastmod || '').localeCompare(String(a.lastmod || '')));
    return out.slice(0, MAX_URLS - 1);
}

function robotsTxt() {
    return AGENT_GREETING + '\n\n' + seo.robotsTxt({
        sitemaps: [`${config.publicUrl}/sitemap.xml`],
        // APIs, sign-in, signed object bytes, operator and dev-data endpoints are not pages; /me is a
        // signed-in person's own media (noindex as well).
        disallow: ['/api/', '/auth/', '/internal/', '/o/', '/metrics', '/release-metrics', '/live/', '/me'],
    }) + `# Agent manifest: ${config.publicUrl}/.well-known/agent.json\n# MCP servers: ${config.publicUrl}/.well-known/mcp.json\n`;
}

/** The public MCP servers card an agent can use from this site (also served at /.well-known/mcp.json). */
function mcpCard() {
    const base = config.publicUrl;
    return {
        network: 'OpenVibe',
        site: new URL(base).hostname,
        servers: [{ name: 'openvibe-network', title: 'The OpenVibe network', url: 'https://openvibe.services/mcp', transport: 'streamable-http' }],
        auth: 'Reading needs nothing. Acting for a person uses that person\'s OpenVibe sign-in (OAuth 2.1 at openvibe.network).',
        agentCard: `${base}/.well-known/agent.json`,
        llms: `${base}/llms.txt`,
        network_map: 'https://openvibe.network/llms.txt',
        policy: 'https://openvibe.network/bot.json',
    };
}

/** The curl + jq recipes and agent links carried by /llms.txt and /llms-full.txt. */
function commandLineBlock() {
    const base = config.publicUrl;
    return [
        '## Command line', '',
        'Public JSON and Markdown with curl and jq:', '',
        '```sh',
        `curl -fsS "${base}/api/v1/views/counts?service=games&kind=vod&id=1" | jq "{views: .counts.views}"`,
        `curl -fsS -H "Accept: text/markdown" "${base}/browse?tab=videos" | head -60`,
        `curl -fsS "${base}/llms.txt" | head -20`,
        '```', '',
        `Agent descriptor: ${base}/.well-known/agent.json`,
        `MCP servers: ${base}/.well-known/mcp.json`,
        `OpenAPI: ${base}/openapi.json`,
        'The whole network for agents: https://openvibe.network/agents',
        '',
    ].join('\n');
}

// The facts /llms-full.txt carries about the service itself (SEO-33).
const LLMS_ABOUT = [
    'OpenVibe.Media is the media service of the OpenVibe network. It stores and serves the network\'s recorded live streams (VODs), clips, thumbnails, screenshots and uploaded files, and it cuts clips and records streams for the apps that ask it to, OpenVibe.Live and OpenRe.Stream among them.',
    'Recordings and clips are watched on OpenVibe.Video: https://openvibe.video/v/<id> for a recording and https://openvibe.video/c/<id> for a clip are their canonical pages, with chapters, captions, chat replay and the streamer\'s channel. Media\'s own /v/<id> and /c/<id> pages are noindex and name OpenVibe.Video as canonical. Asked without Accept: text/html, https://openvibe.media/v/<id> answers the video bytes (?raw=1 does the same). A public recording\'s transcript and AI overview are at https://openvibe.media/v/<id>/transcript.txt and https://openvibe.media/v/<id>/transcript.json; the recording page links a short preview when one exists.',
    'Clips marked "AI clip" were picked and cut automatically from a stream, not made by a person, and are credited to no one. Private and unlisted media is never listed in the index, the sitemap or this file.',
    'Thumbnails are served from https://openvibe.media/t/<file>. The public reads above need no token; an app stores, records and cuts media through Media\'s API with its own token.',
].join('\n\n');

function llmsTxt() {
    const base = config.publicUrl;
    const txt = seo.llmsTxt({
        name: 'OpenVibe.Media',
        // AGT-5: Media's own pages are linked at their Markdown twins (openvibe-shared 4.108.0 leaves files and other
        // sites' links as they are). What an agent may skip for a shorter context is in `optional`, written last.
        markdown: true,
        base,
        summary: LLMS_SUMMARY,
        details: [
            // 11-03: recordings and clips are watched on OpenVibe.Video now (Live's /vod and /clip redirect there).
            'Recordings and clips are watched on OpenVibe.Video: https://openvibe.video/v/<id> and https://openvibe.video/c/<id> are their canonical pages (chapters, captions, chat replay, the streamer\'s channel). Media\'s own /v/<id> and /c/<id> pages are noindex and name those as canonical; asked without Accept: text/html, /v/<id> answers the video bytes. A public recording\'s /v/<id>/transcript.txt gives its words and summary without video bytes; /transcript.json includes timing. The page links a short preview when available. Live\'s /vod/<id> and /clip/<id> redirect to OpenVibe.Video.',
            'Clips marked "AI clip" were picked and cut automatically from a stream, not made by a person.',
            'Frames are rebuilt on demand for completed video objects: GET /v1/frames/<med_id>?at_ms=N returns media.frames-at-result@1 and /image returns WebP (or JPEG/AVIF) bytes under current object access; /assets/<leaf> serves the cached same-object frame.',
            'Private and unlisted media is never listed here or in the sitemap.',
        ].join(' '),
        sections: [
            { title: 'Browse', links: [
                { title: 'Media index', url: `${base}/`, note: 'every public video, clip, image and file, newest first, each linking to its source page' },
            ] },
            { title: 'URLs', links: [
                // Real pages, not templates (SEO-34: /v/{id} and /c/{id} as links answered 404); the shapes are in the notes.
                { title: 'Browse public recordings and clips', url: `${base}/browse`, note: `each recording's page is ${base}/v/<id> (?raw=1 returns the video bytes), each clip's ${base}/c/<id>, and a public recording's words and AI overview ${base}/v/<id>/transcript.txt (timed JSON at /transcript.json); pages link a short preview when available` },
            ] },
            { title: 'Watch and stream on the network', links: [
                { title: 'Watch recordings and upload videos online on OpenVibe.Video', url: 'https://openvibe.video/', note: 'the canonical watch pages for recordings and clips, with chapters, captions and chat replay; anyone with an OpenVibe account can upload a video or record in the browser' },
                { title: 'Go live from your browser on OpenVibe.Live', url: 'https://openvibe.live/', note: 'live streaming with or without OBS: browser and phone streaming, RTMP for OBS, every stream recorded here as a VOD' },
                { title: 'Group chat and chat rooms on OpenVibe.Chat', url: 'https://openvibe.chat/', note: 'the global chat room, servers with voice channels, group chats and calls under the same OpenVibe account' },
            ] },
        ],
        // llmstxt.org's "## Optional": what an agent may skip when it needs a shorter context.
        optional: [
            { title: 'Sitemap', url: `${base}/sitemap.xml`, note: 'the media index; the watch pages are in OpenVibe.Video\'s sitemap' },
            { title: 'Full text', url: `${base}/llms-full.txt`, note: 'what Media is and serves, in full, for language models' },
            { title: 'OpenVibe.Video', url: 'https://openvibe.video/', note: 'where recordings and clips are watched: their canonical pages' },
            { title: 'OpenVibe.Live', url: 'https://openvibe.live/', note: 'live streams and channels' },
            { title: 'OpenVibe.Community', url: 'https://openvibe.community/', note: 'pastes and discussion' },
            { title: 'OpenVibe.Network', url: 'https://openvibe.network/', note: 'accounts and the network directory' },
        ],
    });
    const block = commandLineBlock();
    const optional = txt.indexOf('\n## Optional\n');
    return optional >= 0 ? txt.slice(0, optional + 1) + block + txt.slice(optional + 1) : txt + '\n' + block;
}

/**
 * The indexable watch pages with the fields a watch page renders, newest first: the same set the
 * sitemap lists (WATCH_WHERE, pages.watchIndexable, no sandbox tenant). Used by /llms-full.txt,
 * which bounds how many it will render (`limit`).
 */
async function indexableWatchRows(limit = MAX_URLS) {
    const sandbox = await sandboxApps();
    const out = [];
    // object_id, user_id (and a clip's vod_id): the uploader, and a clip's source's, decide whether /llms-full.txt may
    // carry the page (server/ai-training.js).
    const base = ['id', 'app_id', 'visibility', 'is_public', 'title', 'description', 'ai_overview', 'thumbnail_url', 'file_path', 'duration_seconds', 'view_count', 'created_at', 'object_id', 'user_id'];
    // Qualify the clip columns: its LEFT JOIN adds the source VOD's own id, app_id and visibility.
    const cols = (alias, extra = []) => [...base, ...extra].map((c) => `${alias}.${c}`).join(', ');
    for (const kind of ['vod', 'clip']) {
        const table = kind === 'vod' ? 'vods' : 'clips';
        // vods has no auto_generated column (only clips do); pages.watchIndexable reads it for clips.
        // The clip page's source VOD comes from the same read, so rendering a list stays one query.
        const select = kind === 'clip'
            ? `${cols('clips', ['auto_generated', 'vod_id'])}, ${sourceVod.COLUMNS}`
            : cols('vods');
        const from = kind === 'clip' ? 'clips LEFT JOIN vods sv ON sv.id = clips.vod_id' : table;
        const rows = await db.all(`SELECT ${select} FROM ${from} WHERE ${WATCH_WHERE[kind]} ORDER BY ${table}.created_at DESC LIMIT ?`, [limit]);
        for (const row of rows) {
            if (kind === 'clip') sourceVod.attach(row);
            if (sandbox.has(row.app_id) || !pages.watchIndexable(kind, row)) continue;
            out.push({ kind, row });
        }
    }
    out.sort((a, b) => String(b.row.created_at || '').localeCompare(String(a.row.created_at || '')));
    return out.slice(0, limit);
}

/**
 * /llms-full.txt (openvibe-shared/seo.llmsFull): the /llms.txt header, then the full text of the
 * public media pages — the index and the newest watch pages Media is the canonical home of, rendered
 * by the same pages.renderWatchPage the browser gets and stripped to text. Pages are rendered only
 * until the byte cap is passed, so a large estate cannot make the request unbounded; any that remain
 * become the standard "(truncated: N more pages …)" line.
 *
 * A cold build walks up to 2000 rows and renders each page, so the result is memoized in memory for
 * ten minutes (one bounded entry; a restart starts empty). Crawlers ask for this file far more often
 * than the estate changes.
 */
let _llmsFull = { at: 0, body: null };
// A person who turns off "Use my public posts for AI training" leaves this file at once (server/ai-training.js): their
// pages are left out of each build, and a change drops the kept build and any build already under way.
let _llmsFullGen = 0;
require('../ai-training').onChange(() => { _llmsFullGen++; _llmsFull = { at: 0, body: null }; });

async function llmsFullTxt() {
    if (_llmsFull.body != null && Date.now() - _llmsFull.at < LLMS_FULL_TTL_MS) return _llmsFull.body;
    const gen = _llmsFullGen;
    const base = config.publicUrl;
    const all = await indexableWatchRows(MAX_FULL_PAGES);
    const aiTraining = require('../ai-training');
    // Each row's uploader and, for a clip, its source's. A row whose owners could not be read (the lookup failed, the
    // object went, a person not resolved yet) is off: left out.
    const owners = aiTraining.enabled() ? await aiTraining.ownersOfRows(all) : null;
    const rows = await aiTraining.keepTrainable(all, (_, i) => (owners ? owners[i] : undefined));
    const watchPages = [];
    let bytes = 0;
    for (const { kind, row } of rows) {
        const html = pages.renderWatchPage(kind, row);
        watchPages.push({
            title: String(row.title || (kind === 'vod' ? `VOD #${row.id}` : `Clip #${row.id}`)),
            url: `${base}/${kind === 'vod' ? 'v' : 'c'}/${row.id}`,
            html,
        });
        bytes += Buffer.byteLength(html);
        if (bytes > LLMS_FULL_MAX_BYTES) break;   // the cap is already passed; stop rendering the rest
    }
    const block = commandLineBlock();
    const body = seo.llmsFull({
        site: { name: 'OpenVibe.Media', url: base },
        summary: LLMS_SUMMARY,
        base,
        maxBytes: LLMS_FULL_MAX_BYTES - Buffer.byteLength(block),
        sections: [
            { title: 'Browse', pages: [
                { title: 'Media index', url: `${base}/`, text: 'Every public video, clip, image and file on OpenVibe.Media, newest first, each linking to its source page in the app that made it.' },
                // SEO-33 (11-03): with the watch pages on OpenVibe.Video, this file was the index line alone (368
                // characters). What Media is, serves and where its media is watched, in full.
                { title: 'What OpenVibe.Media is', url: `${base}/browse`, text: LLMS_ABOUT },
            ] },
            { title: 'Watch pages', pages: watchPages },
        ],
    });
    const firstSection = body.indexOf('\n## ');
    const withCli = firstSection >= 0 ? body.slice(0, firstSection + 1) + block + body.slice(firstSection + 1) : block + body;
    if (gen === _llmsFullGen) _llmsFull = { at: Date.now(), body: withCli };
    return withCli;
}

function send(res, type, body) {
    res.set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }));
    res.type(type).send(body);
}

router.get(['/.well-known/mcp.json', '/.well-known/mcp'], (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.set('Access-Control-Allow-Origin', '*');
    res.type('application/json').send(JSON.stringify(mcpCard()));
});
router.get('/robots.txt', (req, res) => send(res, 'text/plain', robotsTxt()));
router.get('/llms.txt', (req, res) => send(res, 'text/plain', llmsTxt()));
router.get('/llms-full.txt', async (req, res) => {
    try {
        send(res, 'text/plain', await llmsFullTxt());
    } catch (err) {
        console.error('[Public] llms-full error:', err.message);
        res.status(500).type('text/plain').send('llms-full unavailable');
    }
});
router.get('/sitemap.xml', async (req, res) => {
    try {
        // 12-15 (the owner: "anything not offered to search engines is offered"): the update log is indexed and was in no sitemap.
        send(res, 'application/xml', cappedSitemapXml([{ loc: `${config.publicUrl}/`, lastmod: releaseLastmod, changefreq: 'hourly' }, { loc: `${config.publicUrl}/updates`, lastmod: releaseLastmod, changefreq: 'daily' }, ...await sitemapEntries()]));
    } catch (err) {
        console.error('[Public] sitemap error:', err.message);
        res.status(500).type('text/plain').send('sitemap unavailable');
    }
});

module.exports = router;
module.exports.sitemapEntries = sitemapEntries;
module.exports.cappedSitemapXml = cappedSitemapXml;
module.exports.SITEMAP_MAX_BYTES = SITEMAP_MAX_BYTES;
module.exports.WATCH_WHERE = WATCH_WHERE;
module.exports.sandboxApps = sandboxApps;
module.exports.robotsTxt = robotsTxt;
module.exports.mcpCard = mcpCard;
module.exports.commandLineBlock = commandLineBlock;
module.exports.llmsTxt = llmsTxt;
module.exports.llmsFullTxt = llmsFullTxt;
module.exports.indexableWatchRows = indexableWatchRows;
