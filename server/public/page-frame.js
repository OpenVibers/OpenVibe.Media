/**
 * OpenVibe.Media — the shared layout for every server-rendered page (the T11 sweep).
 *
 * `page()` composes the document through openvibe-shared/shell: the shell owns the doctype and <head>
 * (openvibe-shared/seo: title, description, canonical, robots, Open Graph/Twitter, JSON-LD), the
 * theme-loader before paint, the deferred web runtime/navbar/footer, the no-JavaScript nav and the
 * shared footer. This module supplies what the shell does not: the site's navbar options (sign-in,
 * history, the account menu's "Your media"), the server-rendered footer's links, the app icon, the
 * Open Graph video tags and the page palette, which reads the shared theme tokens (--bg-primary,
 * --accent, …) that theme-loader.js sets on <html> and falls back to the default Vibe palette.
 */
'use strict';

const config = require('../config');
const ovServe = require('openvibe-shared/serve');
const shell = require('openvibe-shared/shell');
const seoLib = require('openvibe-shared/seo');
const social = require('openvibe-shared/social');
const appIcon = require('openvibe-shared/app-icon');

const NETWORK_URL = (config.network && config.network.url) || 'https://openvibe.network';
const SITE_NAME = 'OpenVibe.Media';
// The site's content-hashed share card (openvibe-shared/social), served from this site's own /shared copy.
const DEFAULT_OG_IMAGE = `${config.publicUrl}${social.url('media')}`;

// Public base URL per app for canonical / "source" links (env-overridable JSON map).
const APP_PUBLIC_URLS = (() => {
    const defaults = {
        live: 'https://openvibe.live',
        games: 'https://openvibe.games',
        tools: 'https://openvibe.tools',
        network: NETWORK_URL,
        community: process.env.COMMUNITY_PUBLIC_URL || 'https://openvibe.community',
    };
    try {
        const m = JSON.parse(process.env.APP_PUBLIC_URLS || '');
        if (m && typeof m === 'object') return { ...defaults, ...m };
    } catch { /* unset or malformed: defaults */ }
    return defaults;
})();
const appUrl = (appId) => APP_PUBLIC_URLS[appId] || APP_PUBLIC_URLS.live;
// Live's recordings and clips are watched on OpenVibe.Video since 2026-10-19: Live's /vod/<id> and /clip/<id> 301 there.
const VIDEO_PUBLIC_URL = String(process.env.VIDEO_PUBLIC_URL || 'https://openvibe.video').replace(/\/+$/, '');
/**
 * The canonical watch page of an app's VOD or clip: OpenVibe.Video's /watch?v=<watch id> for Live's (YouTube's shape,
 * plan track U), the app's own /vod or /clip otherwise. A Live item with no watch id yet (a row the backfill has not
 * reached and the caller did not fill) falls back to the numbered page Video still answers and redirects.
 */
function watchPageUrl(kind, appId, id, watchId = null) {
    const app = appId || 'live';
    if (app === 'live') {
        return watchId ? `${VIDEO_PUBLIC_URL}/watch?v=${watchId}` : `${VIDEO_PUBLIC_URL}/${kind === 'clip' ? 'c' : 'v'}/${id}`;
    }
    return `${appUrl(app)}/${kind === 'clip' ? 'clip' : 'vod'}/${id}`;
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const abs = (u) => (!u ? null : (/^https?:\/\//i.test(u) ? u : `${config.publicUrl}${u.startsWith('/') ? '' : '/'}${u}`));
const snip = (s, n = 200) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };
/** JSON that is safe inside a <script>: no `</` can end the element early. */
const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

/** ISO 8601 from a "YYYY-MM-DD HH:MM:SS" (UTC) text timestamp, as the migrations store them, or null. */
function isoDate(dt) {
    if (!dt) return null;
    const d = new Date(String(dt).includes('T') ? dt : `${dt}Z`.replace(' ', 'T'));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
/** Seconds → ISO 8601 duration (PT1H2M3S), or null. */
function isoDuration(sec) {
    sec = Math.floor(Number(sec) || 0);
    if (sec <= 0) return null;
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return `PT${h ? h + 'H' : ''}${m ? m + 'M' : ''}${s || (!h && !m) ? s + 'S' : ''}`;
}
function fmtDuration(sec) {
    sec = Math.floor(Number(sec) || 0);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function fmtDate(dt) {
    const iso = isoDate(dt);
    if (!iso) return '';
    try { return new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }); } catch { return iso.slice(0, 10); }
}

/**
 * The site-specific <head> additions the shared shell does not own: the app icon, the page palette,
 * and the Open Graph video tags (openvibe-shared/seo has no video fields). `page()` passes this as
 * `shell.page`'s `head`, so the shell still owns title, description, canonical, robots, og/twitter
 * mirroring and JSON-LD.
 */
function extraHead(seo, css, kit = false, kitCss = false) {
    const image = seo.image || DEFAULT_OG_IMAGE;
    const videoTags = seo.video && seo.video.url ? [
        `<meta property="og:video" content="${esc(seo.video.url)}">`,
        `<meta property="og:video:secure_url" content="${esc(seo.video.url)}">`,
        seo.video.type ? `<meta property="og:video:type" content="${esc(seo.video.type)}">` : '',
    ].filter(Boolean).join('\n') : '';
    return [
        appIcon.headTags({ site: 'media', iconBase: '/assets' }),
        // openvibe-shared/showcase's stylesheet (the index's hero; the kit's sections on any page).
        `<link rel="stylesheet" href="${ovServe.url('showcase.css')}">`,
        // A page with the kit's cards and rails (the front page's latest media) carries room.css, their look; it needs
        // neither kit.css nor kit-web.js (no menus on these cards, and wide screens wrap the rail instead of scrolling it).
        kit ? `<link rel="stylesheet" href="${ovServe.url('room.css')}">` : '',
        // An empty list draws the kit's empty state, whose look and button live in kit.css: load it only on that page.
        kitCss ? `<link rel="stylesheet" href="${ovServe.url('kit.css')}">` : '',
        // A page with a video plays it in the network's player (openvibe-shared player.js/css on video[data-ov-player]).
        seo.video ? `<link rel="stylesheet" href="${ovServe.url('player.css')}">\n<script src="${ovServe.url('player.js')}" defer></script>` : '',
        `<style>${baseCss()}${css}</style>`,
        videoTags,
        ...(seo.alternates || []).map(({ href, type, title }) => `<link rel="alternate" href="${esc(href)}" type="${esc(type)}" title="${esc(title)}">`),
        // The default share card is 1200×630; a media thumbnail carries its own dimensions.
        image === DEFAULT_OG_IMAGE ? '<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">' : '',
    ].filter(Boolean).join('\n');
}

/** Page palette on the shared theme tokens (fallback: the default Vibe theme). */
// The default theme's tokens (openvibe-shared DEFAULT_VARS), so a page paints with them when openvibe.network,
// where the theme loader lives, cannot be reached (ADR-024). The loader's per-person values, set on <html>,
// override them.
const DEFAULT_THEME_CSS = (() => {
    try {
        const vars = require('openvibe-shared/builtin-themes').DEFAULT_VARS || {};
        return Object.entries(vars).filter(([k, v]) => /^--[a-z0-9-]+$/.test(k) && /^[#a-z0-9%.,()\s/+-]+$/i.test(String(v))).map(([k, v]) => `${k}:${v}`).join(';');
    } catch { return ''; }
})();

function baseCss() {
    return `
  /* Task 82 (12-16): media title links show keyboard focus (#2089). */
  .ovk-card-link:focus-visible { outline: 2px solid var(--acc, #3b82f6); outline-offset: 2px; }
  ${DEFAULT_THEME_CSS ? `:root { ${DEFAULT_THEME_CSS} }` : ''}
  :root { --bg: var(--bg-primary, #0a0f1c); --panel: var(--bg-card, #131c2e); --line: var(--border, #1f2d47);
          --text: var(--text-primary, #e6edf7); --muted: var(--text-secondary, #96a7c2);
          --link: var(--accent-light, #60a5fa); --acc: var(--accent, #3b82f6); --on-acc: var(--on-accent, #fff); }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body { background: var(--bg); color: var(--text); font: 15px/1.6 system-ui, -apple-system, 'Segoe UI', sans-serif; display: flex; flex-direction: column; min-height: 100vh; }
  main { width: 100%; max-width: 1040px; margin: 0 auto; padding: 1.2rem 16px 0; flex: 1 0 auto; }
  a { color: var(--link); }
  h1 { font-size: 1.35rem; line-height: 1.3; margin: .2rem 0 .4rem; overflow-wrap: anywhere; }
  .meta { color: var(--muted); font-size: .86rem; margin: 0 0 1rem; display: flex; flex-wrap: wrap; gap: .25rem .6rem; align-items: center; }
  .meta a { text-decoration: none; }
  .meta a:hover { text-decoration: underline; }
  .note { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: .7rem 1rem; margin: 0 0 1rem; color: var(--muted); font-size: .9rem; }
  .note a { font-weight: 600; }
  /* A filled button uses the strong accent: white on --accent (#3b82f6) is 3.7:1, under AA; on --accent-strong it passes. */
  .btn { display: inline-block; padding: .5rem .95rem; border-radius: 10px; background: var(--accent-strong, #2563eb); color: var(--on-accent-strong, #fff); text-decoration: none; font-weight: 600; font-size: .9rem; }
  .btn.ghost { background: transparent; color: var(--link); border: 1px solid var(--line); }
  button.btn { font: inherit; font-weight: 600; font-size: .9rem; cursor: pointer; }
  /* Shared's Share button takes its row's colours only when the row names them (ov-small-actions.css). */
  .actions { display: flex; flex-wrap: wrap; gap: .5rem; margin: 0 0 1rem; --ov-row-paper: var(--bg); --ov-row-ink: var(--link); --ov-row-line: var(--line); }
  .desc { color: var(--muted); white-space: pre-wrap; overflow-wrap: anywhere; }
  #ov-footer { flex: none; }
`;
}

/**
 * openvibe-shared/shell's `navbar` option: this site's OpenVibeNavbar.init config.
 *   history  { type, title } → recorded to the signed-in user's network history
 */
function navOptions({ history } = {}) {
    const navOpts = { service: 'media', apiBase: NETWORK_URL, silentLogin: `${config.publicUrl}/auth/login?silent=1&next={url}`, fedcmLogin: `${config.publicUrl}/auth/fedcm`, loginUrl: `${config.publicUrl}/auth/login?next={url}`, logoutUrl: '/auth/logout?next={path}', sessionUrl: '/auth/me' };
    if (history) navOpts.history = history;
    // The account menu's section for this site: the signed-in person's own media (server/me/, WS-G task 12).
    navOpts.menu = { before: [{ id: 'media-mine', label: 'Your media', href: '/me', icon: 'film' }] };
    return navOpts;
}

/** openvibe-shared/shell's `footer` option (openvibe-shared/frame.footer on the server). */
function footerOptions(footer) {
    return {
        service: 'media',
        variant: (footer && footer.variant) || 'compact',
        links: (footer && footer.links) || defaultFooterLinks(),
        mount: '#ov-footer',
        updates: '/updates',   // the footer's "shipped X ago" line and Updates link open this site's log
    };
}

/**
 * openvibe-shared/shell (v2.10.0) loads footer.js but only boots the navbar: without this call the
 * server-rendered footer keeps its placeholder "shipped" line (shipped.js is loaded by footer.js's
 * init) and the client never re-renders with the site's links. Same options as the SSR footer, so it
 * rebuilds the same DOM; footer.js is deferred, so it has run by DOMContentLoaded when this fires.
 */
function footerBootScript(footer) {
    return `<script>window.addEventListener('DOMContentLoaded', function () { try { OpenVibeFooter.init(${jsonForScript(footerOptions(footer))}); } catch (e) { /* footer optional */ } });</script>`;
}

function defaultFooterLinks() {
    return [
        {
            heading: 'Media',
            // The shared footer's items are { name, url } (label/href rendered as empty links).
            items: [
                { name: 'Media index', url: `${config.publicUrl}/` },
                { name: 'Videos', url: `${config.publicUrl}/?tab=videos` },
                { name: 'Clips', url: `${config.publicUrl}/?tab=clips` },
                { name: 'Pastes', url: `${appUrl('community')}/pastes` },
            ],
        },
    ];
}

/**
 * A whole document, composed by openvibe-shared/shell: `seo` maps onto the shell's SEO options
 * (title, description, canonical, robots, image, og type, JSON-LD), `css` adds the page styles and
 * `body` is the <main> contents. The shell emits the theme-loader/web-runtime/navbar/footer scripts,
 * the no-JavaScript nav and the shared footer; `history` and `footer` become the navbar init options
 * and the server-rendered footer. The site's app icon, palette and Open Graph video tags ride in
 * through the shell's `head`. `summary` is the page's AI summary (openvibe-shared/seo pageSummary): a
 * string, or { summary, url, facts: [[label, value]], updated, name }; the url defaults to the canonical, and name (the
 * WebPage's name) to the title: give the page's visible heading when the title differs, as the release check reads it.
 */
function oneGraph(nodes) {
    if (!nodes || ![].concat(nodes).length) return undefined;
    return { '@context': 'https://schema.org', '@graph': [].concat(nodes).map(({ '@context': _context, ...node }) => node) };
}

function page({ seo, css = '', body, history, footer, summary, agentLayer = false, kit = false, kitCss = false, train }) {
    const sum = summary == null ? null : typeof summary === 'object' ? summary : { summary };
    const summaryData = sum ? seoLib.pageSummary({ title: seo.title, summary: sum.summary, facts: sum.facts, url: sum.url || seo.canonical, updated: sum.updated, ...(sum.name ? { title: sum.name } : {}) }) : null;
    const html = shell.page({
        name: SITE_NAME,
        lang: 'en',
        title: seo.title,
        siteName: SITE_NAME,
        description: seo.description,
        canonical: seo.canonical,
        // The page names its Markdown twin (openvibe-shared/agent-layer) when it has one.
        ...(agentLayer ? { agentLayer: true, llms: '/llms.txt' } : {}),
        image: seo.image || DEFAULT_OG_IMAGE,
        type: seo.ogType,
        robots: seo.robots || 'index, follow',
        // false: the person on this page said no to AI training (robots gets noai, noimageai).
        ...(train === false ? { train: false } : {}),
        jsonLd: oneGraph([...[].concat(seo.jsonLd || []), ...(summaryData ? [summaryData.jsonLd] : [])]),
        head: extraHead(seo, css, kit, kitCss) + (summaryData && summaryData.meta ? `<meta name="ai-summary" content="${summaryData.meta}">` : '') + footerBootScript(footer),
        body: `${summaryData ? summaryData.body : ''}<div id="navbar-mount"></div>\n<main id="main">\n${body}\n</main>`,
        navLinks: [{ label: 'Videos', href: '/?tab=videos' }, { label: 'Clips', href: '/?tab=clips' }],
        navbar: navOptions({ history }),
        footer: footerOptions(footer),
    });
    // The shell picks the card from whether a large image is present; a page can ask for the small
    // card explicitly (the account pages). seo.headTags has no override, so swap the one tag it
    // emitted after the fact.
    if (seo.twitterCard && seo.twitterCard !== 'summary_large_image') {
        return html.replace('<meta name="twitter:card" content="summary_large_image">', `<meta name="twitter:card" content="${esc(seo.twitterCard)}">`);
    }
    return html;
}

module.exports = {
    NETWORK_URL, SITE_NAME, DEFAULT_OG_IMAGE, APP_PUBLIC_URLS, appUrl, VIDEO_PUBLIC_URL, watchPageUrl,
    esc, abs, snip, isoDate, isoDuration, fmtDuration, fmtDate, jsonForScript,
    extraHead, baseCss, navOptions, footerOptions, defaultFooterLinks, page, DEFAULT_THEME_CSS,
};
