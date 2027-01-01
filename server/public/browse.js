/**
 * OpenVibe.Media — public media index ("home page").
 *
 * Server-rendered browse UI at GET / — a mass index of every public piece of
 * media this service owns, tabbed by kind (Videos / Clips / Thumbnails / Files).
 * Each card carries its description / AI overview and a link to its source page
 * in the owning app. Composed by page-frame (the shared shell) with the showcase hero on
 * the first page; no client JS required.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('../db/database');
const { isPublishedThumbnailName } = require('../thumbnails/thumbnail-service');

const PAGE_SIZE = 48;
const THUMB_DIR = path.resolve(config.thumbnails.path);

// Public base URL per app for "source" links — shared with the watch pages.
const pageFrame = require('./page-frame');
const { appUrl, watchPageUrl, isoDate } = pageFrame;
const cache = require('openvibe-shared/cache-policy');
const frame = require('openvibe-shared/frame');
const showcase = require('openvibe-shared/showcase');
const kit = require('openvibe-shared/kit');
const { pickBlock, foldBlock } = require('./short');
const { nameAttr } = require('../name-mark');

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const abs = (u) => (!u ? null : (/^https?:\/\//i.test(u) ? u : `${config.publicUrl}${u.startsWith('/') ? '' : '/'}${u}`));
const snip = (s, n = 180) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const fmtDur = (s) => { s = Math.round(s || 0); const m = Math.floor(s / 60), r = s % 60; return m >= 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m}:${String(r).padStart(2, '0')}`; };

// ── Row → card model per kind ────────────────────────────────
function vodCard(v) {
    return {
        kind: 'video', title: v.title || `VOD #${v.id}`, date: v.created_at, app: v.app_id,
        thumb: abs(v.thumbnail_url), duration: v.duration_seconds,
        text: snip(v.description || v.ai_overview),
        view: `${config.publicUrl}/v/${v.id}`,
        ref: { service: 'media', kind: 'vod', id: String(v.id) },
        source: watchPageUrl('vod', v.app_id, v.id), sourceLabel: 'VOD page',
    };
}
function clipCard(c) {
    return {
        kind: 'clip', title: c.title || `Clip #${c.id}`, date: c.created_at, app: c.app_id,
        thumb: abs(c.thumbnail_url), duration: c.duration_seconds,
        text: snip(c.description || c.ai_overview),
        view: `${config.publicUrl}/c/${c.id}`,
        ref: { service: 'media', kind: 'clip', id: String(c.id) },
        source: watchPageUrl('clip', c.app_id, c.id), sourceLabel: 'Clip page',
    };
}
function fileCard(f) {
    return {
        kind: 'file', title: f.original_name || f.key, date: f.created_at, app: f.app_id,
        thumb: (f.mime || '').startsWith('image/') ? `${config.publicUrl}/f/${encodeURIComponent(f.key)}` : null,
        text: snip(`${f.mime || 'file'}${f.size > 0 ? ` · ${Math.round(f.size / 1024)} KB` : ''}`),
        view: `${config.publicUrl}/f/${encodeURIComponent(f.key)}`,
        ref: { service: 'media', kind: 'file', id: String(f.key) },
        source: null,
    };
}
function assetCard(a) {
    const isEmote = a.kind === 'emote';
    const channel = a.channel_username || a.username || '';
    return {
        kind: a.kind, title: isEmote ? a.name : `!${a.name}`, date: a.created_at, app: a.app_id,
        thumb: isEmote ? `${config.publicUrl}/a/${a.id}` : null,
        duration: !isEmote ? a.duration_seconds : null,
        text: `uploaded by ${a.username || 'unknown'}${channel ? ` · channel @${channel}` : ''}`,
        // A name that is only blanks is no name: "unknown" for the uploader, no channel part (as before plan 185).
        names: { by: String(a.username || '').trim() ? String(a.username) : '', channel: String(channel).trim() ? String(channel) : '' },
        view: `${config.publicUrl}/a/${a.id}`,
        ref: { service: 'media', kind: /^[a-z][a-z0-9_]{1,39}$/.test(String(a.kind || '')) ? a.kind : 'asset', id: String(a.id) },
        source: channel ? `${appUrl(a.app_id)}/@${encodeURIComponent(channel)}` : null,
        sourceLabel: channel ? `@${channel}'s channel` : null,
    };
}

function thumbCard(name, mtimeMs) {
    const m = /^(vod|clip|stream)-(\d+)/.exec(name);
    let source = null, sourceLabel = null;
    if (m) {
        const base = appUrl('live');
        if (m[1] === 'vod') { source = watchPageUrl('vod', 'live', m[2]); sourceLabel = 'VOD page'; }
        else if (m[1] === 'clip') { source = watchPageUrl('clip', 'live', m[2]); sourceLabel = 'Clip page'; }
        else { source = `${base}/stream/${m[2]}`; sourceLabel = 'Stream'; }
    }
    return {
        kind: 'thumbnail', title: name, date: new Date(mtimeMs).toISOString().slice(0, 19).replace('T', ' '),
        thumb: `${config.publicUrl}/t/${encodeURIComponent(name)}`, text: '',
        view: `${config.publicUrl}/t/${encodeURIComponent(name)}`,
        ref: { service: 'media', kind: 'thumbnail', id: String(name) }, source, sourceLabel,
    };
}

// ── Data per tab ─────────────────────────────────────────────
// A recording's later parts (docs/recordings.md) are not videos of their own here: its first part stands for it.
// A developer project's sandbox tenant is never public (ADR-014): its recordings and clips are not listed, whatever their
// column says, as /v and /c answer them like a missing id.
const NOT_SANDBOX = (table) => `NOT EXISTS (SELECT 1 FROM apps sandbox_app WHERE sandbox_app.app_id = ${table}.app_id AND sandbox_app.env = 'sandbox')`;
const V_WHERE = `is_public = 1 AND COALESCE(is_recording,0) = 0 AND COALESCE(clips_only,0) = 0 AND NOT EXISTS (SELECT 1 FROM media_recording_parts rp WHERE rp.vod_id = vods.id AND rp.seq > 1) AND ${NOT_SANDBOX('vods')}`;
const C_WHERE = `COALESCE(is_public,1) = 1 AND ${NOT_SANDBOX('clips')}`;
// Developer-project tenants' files (ADR-014) are theirs to share; the gallery lists first-party files only.
const F_WHERE = "app_id NOT IN (SELECT app_id FROM apps WHERE project_id IS NOT NULL)";

// A VOD's or clip's thumbnail is listed only while the recording itself is public. The exact file name
// is what /t/<name> serves, so listing a private or unlisted recording's thumbnail would publish a frame
// of it (and its id) to anyone reading the index.
const THUMB_PUBLIC = {
    vod: `is_public = 1 AND COALESCE(visibility, 'public') = 'public' AND COALESCE(clips_only, 0) = 0 AND ${NOT_SANDBOX('vods')}`,
    clip: `COALESCE(is_public, 1) = 1 AND COALESCE(visibility, 'public') = 'public' AND ${NOT_SANDBOX('clips')}`,
};
// Only the revision a committed row names: a file whose cover write rolled back (or a superseded one not yet removed)
// lies in the directory under the item's prefix, but no row names it.
function thumbListable(name, publicThumbs) {
    const m = /^(vod|clip)-(\d+)-/i.exec(name);
    return !m || publicThumbs[m[1].toLowerCase()].get(Number(m[2])) === name;
}

let _thumbListCache = { at: 0, list: [] };
async function thumbList() {
    if (Date.now() - _thumbListCache.at < 60_000) return _thumbListCache.list;
    let list = [];
    try {
        const { thumbFileFromUrl } = require('../objects/model');
        const named = (rows) => new Map(rows.map(r => [Number(r.id), thumbFileFromUrl(r.thumbnail_url)]));
        const publicIds = {
            vod: named(await db.all(`SELECT id, thumbnail_url FROM vods WHERE ${THUMB_PUBLIC.vod} AND thumbnail_url IS NOT NULL`)),
            clip: named(await db.all(`SELECT id, thumbnail_url FROM clips WHERE ${THUMB_PUBLIC.clip} AND thumbnail_url IS NOT NULL`)),
        };
        list = fs.readdirSync(THUMB_DIR, { withFileTypes: true })
            .filter(entry => entry.isFile() && isPublishedThumbnailName(entry.name) && thumbListable(entry.name, publicIds))
            .map(entry => entry.name)
            .map(f => { try { return [f, fs.statSync(path.join(THUMB_DIR, f)).mtimeMs]; } catch { return null; } })
            .filter(Boolean)
            .sort((a, b) => b[1] - a[1]);
    } catch { /* */ }
    _thumbListCache = { at: Date.now(), list };
    return list;
}

async function fetchTab(tab, page) {
    const off = (page - 1) * PAGE_SIZE;
    const L = `ORDER BY created_at DESC, id DESC LIMIT ${PAGE_SIZE} OFFSET ${off}`;
    switch (tab) {
        case 'videos': return {
            total: (await db.get(`SELECT COUNT(*) c FROM vods WHERE ${V_WHERE}`)).c,
            cards: (await db.all(`SELECT * FROM vods WHERE ${V_WHERE} ${L}`)).map(vodCard),
        };
        case 'clips': return {
            total: (await db.get(`SELECT COUNT(*) c FROM clips WHERE ${C_WHERE}`)).c,
            cards: (await db.all(`SELECT * FROM clips WHERE ${C_WHERE} ${L}`)).map(clipCard),
        };
        case 'files': return {
            total: (await db.get(`SELECT COUNT(*) c FROM files WHERE ${F_WHERE}`)).c,
            cards: (await db.all(`SELECT * FROM files WHERE ${F_WHERE} ORDER BY created_at DESC, key DESC LIMIT ${PAGE_SIZE} OFFSET ${off}`)).map(fileCard),
        };
        case 'emotes': return {
            total: (await db.get("SELECT COUNT(*) c FROM assets WHERE kind = 'emote'")).c,
            cards: (await db.all(`SELECT * FROM assets WHERE kind = 'emote' ${L}`)).map(assetCard),
        };
        case 'sounds': return {
            total: (await db.get("SELECT COUNT(*) c FROM assets WHERE kind = 'sound'")).c,
            cards: (await db.all(`SELECT * FROM assets WHERE kind = 'sound' ${L}`)).map(assetCard),
        };
        case 'thumbnails': {
            const list = await thumbList();
            return { total: list.length, cards: list.slice(off, off + PAGE_SIZE).map(([f, t]) => thumbCard(f, t)) };
        }
        default: { // all — one unified reverse-chronological index across DB-backed media
            const rows = await db.all(`
                SELECT 'vod' k, id ref, title, description, ai_overview, thumbnail_url, duration_seconds, created_at, app_id, NULL slug, NULL type, NULL content, NULL language FROM vods WHERE ${V_WHERE}
                UNION ALL
                SELECT 'clip', id, title, description, ai_overview, thumbnail_url, duration_seconds, created_at, app_id, NULL, NULL, NULL, NULL FROM clips WHERE ${C_WHERE}
                UNION ALL
                SELECT 'asset', id, name, username, channel_username, kind, duration_seconds, created_at, app_id, NULL, NULL, NULL, NULL FROM assets
                ORDER BY created_at DESC, k, ref DESC LIMIT ${PAGE_SIZE} OFFSET ${off}`);
            const total = (await db.get(`SELECT
                (SELECT COUNT(*) FROM vods WHERE ${V_WHERE}) +
                (SELECT COUNT(*) FROM clips WHERE ${C_WHERE}) +
                (SELECT COUNT(*) FROM assets) c`)).c;
            const cards = rows.map(r => r.k === 'vod' ? vodCard({ ...r, id: r.ref })
                : r.k === 'clip' ? clipCard({ ...r, id: r.ref })
                : assetCard({ id: r.ref, name: r.title, username: r.description, channel_username: r.ai_overview, kind: r.thumbnail_url, duration_seconds: r.duration_seconds, created_at: r.created_at, app_id: r.app_id }));
            return { total, cards };
        }
    }
}

let _countCache = { at: 0, counts: null };
async function tabCounts() {
    if (_countCache.counts && Date.now() - _countCache.at < 60_000) return _countCache.counts;
    const c = async (sql) => { try { return (await db.get(sql)).c; } catch { return 0; } };
    const counts = {
        videos: await c(`SELECT COUNT(*) c FROM vods WHERE ${V_WHERE}`),
        clips: await c(`SELECT COUNT(*) c FROM clips WHERE ${C_WHERE}`),
        files: await c(`SELECT COUNT(*) c FROM files WHERE ${F_WHERE}`),
        emotes: await c("SELECT COUNT(*) c FROM assets WHERE kind = 'emote'"),
        sounds: await c("SELECT COUNT(*) c FROM assets WHERE kind = 'sound'"),
        thumbnails: (await thumbList()).length,
    };
    counts.all = counts.videos + counts.clips + counts.emotes + counts.sounds;
    _countCache = { at: Date.now(), counts };
    return counts;
}

// ── Rendering ────────────────────────────────────────────────
const KIND_ICON = { video: '🎬', clip: '✂️', thumbnail: '🏞️', file: '📦' };

/** JSON-LD for the index's first page: the site, and the cards it lists (ItemList). Later pages are noindex. */
function browseJsonLd(tab, cards) {
    const seo = require('openvibe-shared/seo');
    const abs = (u) => { try { return new URL(u, `${config.publicUrl}/`).toString(); } catch { return null; } };
    const items = cards.map((c) => ({ name: c.title || 'Untitled', url: abs(c.view) })).filter((it) => it.url);
    return [
        tab === 'all' ? seo.jsonLd.website({ name: 'OpenVibe.Media', url: `${config.publicUrl}/`, description: 'Video hosting for the OpenVibe network: public videos, clips and files to watch without an account.' }) : null,
        tab === 'all' ? seo.jsonLd.organization() : null,
        items.length ? seo.jsonLd.itemList(tab === 'all' ? 'Latest public media' : `Latest public ${tab}`, items, { url: `${config.publicUrl}/${tab === 'all' ? '' : `?tab=${tab}`}` }) : null,
    ].filter(Boolean);
}

const refKey = (r) => `${r.service}:${r.kind}:${r.id}`;
const viewAttrs = (c) => (c.ref ? ` data-ov-view="${esc(refKey(c.ref))}" data-ov-view-site="media"` : '');
const viewLabel = (n) => `${Number(n).toLocaleString('en-US')} ${Number(n) === 1 ? 'view' : 'views'}`;

// An asset card's "uploaded by X · channel @Y". Each name is marked for the shared items.js when it is a valid
// username, else it still shows as plain text: one bad name never hides the other or turns into "unknown" (plan 185).
const nameHtml = (n, prefix = '') => {
    const mark = nameAttr({ username: n });
    return mark ? `<span${mark}>${prefix}${esc(n)}</span>` : `${prefix}${esc(n)}`;
};
const byline = ({ by, channel }) => `uploaded by ${by ? nameHtml(by) : 'unknown'}${channel ? ` · channel ${nameHtml(channel, '@')}` : ''}`;

function renderCard(c) {
    const preview = c.thumb
        ? `<img src="${esc(c.thumb)}" alt="" loading="lazy">`
        : `<div class="ph">${KIND_ICON[c.kind] || '📦'}</div>`;
    return `<div class="card"${viewAttrs(c)}>
  <a class="thumb" href="${esc(c.view)}">${preview}
    ${c.duration ? `<span class="dur">${fmtDur(c.duration)}</span>` : ''}
    <span class="kind">${esc(c.kind)}</span></a>
  <div class="meta">
    <div class="title" title="${esc(c.title)}">${esc(c.title)}</div>
    ${c.names ? `<div class="desc">${byline(c.names)}</div>` : c.text ? `<div class="desc">${esc(c.text)}</div>` : ''}
    <div class="foot">
      <span>${esc(String(c.date || '').slice(0, 16))}${c.lang ? ` · ${esc(c.lang)}` : ''}${c.app ? ` · ${esc(c.app)}` : ''}${c.views != null ? ` · ${esc(viewLabel(c.views))}` : ''}</span>
      <span class="links"><a href="${esc(c.view)}">Open</a>${c.source ? `<a href="${esc(c.source)}" title="${esc(c.sourceLabel || 'source')}">Source ${kit.icon('open')}</a>` : ''}</span>
    </div>
  </div>
</div>`;
}

const TABS = [['all', 'All'], ['videos', 'Videos'], ['clips', 'Clips'], ['emotes', 'Emotes'], ['sounds', 'Sounds'], ['thumbnails', 'Thumbnails'], ['files', 'Files']];

// The index's own rules; page-frame's baseCss supplies the palette (--panel, --line, --muted, --acc …) and the reset.
// Card rules are scoped to .card: baseCss styles .meta and .desc for the watch pages.
const BROWSE_CSS = `
.sc-kinds{display:flex;flex-wrap:wrap;gap:8px;margin:4px 0 0}
.sc-kinds .ovk-btn{display:inline-flex;align-items:center;min-height:36px;padding:6px 13px;border:1px solid var(--line);border-radius:999px;background:var(--panel);color:inherit;font-weight:700;font-size:.88rem;text-decoration:none}.sc-kinds .ovk-btn:hover{border-color:var(--acc)}
/* :where(): the inline icons' size, without beating the kit's own (a card's fallback icon is 30% of its media). */
:where(.sc-media) .ovk-i{width:1.15em;height:1.15em;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;vertical-align:-.2em}
@media (pointer:coarse),(max-width:759px){.sc-kinds .ovk-btn{min-height:44px}}
/* The hero's four numbers sit two by two beside the title, never three and one. */
@media (min-width:600px){.sc-hero-aside .ovk-stats,.sc-hero-vis .ovk-stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
header.intro{display:flex;align-items:baseline;gap:.2rem .8rem;flex-wrap:wrap;padding:0 0 .4rem}
header.intro h1{font-size:1.15rem;margin:0}
header.intro .sub{color:var(--muted);font-size:.85rem}
nav.tabs{display:flex;gap:.25rem;padding:.2rem 0 .7rem;flex-wrap:wrap}
nav.tabs a{color:var(--muted);text-decoration:none;padding:.45rem .9rem;border-radius:999px;font-size:.88rem;border:1px solid transparent}
nav.tabs a:hover{color:var(--text)}nav.tabs a.on{color:var(--on-accent-strong,#fff);background:var(--accent-strong,#1d4ed8)}
nav.tabs a .n{opacity:.75;font-size:.78rem;margin-left:.3rem}nav.tabs a.on .n{opacity:1}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(250px,100%),1fr));gap:1rem}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
a.sc-card:focus,.sc-card:focus-visible,a.card:focus,a.card:focus-visible{outline:2px solid var(--link,#3b82f6);outline-offset:2px}
/* The preview keeps its 16:9 box whatever the picture's shape: a portrait recording's thumbnail used to set the box's
   minimum height (an aspect-ratio box grows to fit its content), stretching its card and its whole row to ~640 px. */
.card .thumb{position:relative;display:block;aspect-ratio:16/9;background:#0b0f18;overflow:hidden}
.card .thumb img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.card .thumb .ph{width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:2.2rem;opacity:.5}
.card .thumb .dur{position:absolute;right:.5rem;bottom:.5rem;background:rgba(0,0,0,.75);color:#fff;padding:.1rem .45rem;border-radius:6px;font-size:.75rem}
.card .thumb .kind{position:absolute;left:.5rem;top:.5rem;background:rgba(var(--accent-rgb,59,130,246),.85);color:var(--on-accent,#fff);padding:.1rem .5rem;border-radius:6px;font-size:.7rem;text-transform:uppercase;letter-spacing:.05em}
.card .meta{margin:0;padding:.7rem .8rem;display:flex;flex-direction:column;flex-wrap:nowrap;align-items:stretch;gap:.35rem;flex:1;color:var(--text);font-size:inherit;line-height:1.5}
.card .title{font-weight:600;font-size:.92rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.card .desc{color:var(--muted);font-size:.8rem;white-space:normal;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
/* The card's last row: when and where on the left, Open and Source as two small pills on the right (UI note #105, Codex
   12-08: the source link's icon drew at its default SVG size, a black file shape in a blank band, beside tiny links). */
.card .foot{margin-top:auto;display:flex;justify-content:space-between;align-items:center;gap:.5rem .6rem;color:var(--muted);font-size:.8rem;flex-wrap:wrap}
.card .foot .links{display:inline-flex;gap:6px}
.card .foot .links a{display:inline-flex;align-items:center;gap:4px;min-height:28px;padding:0 10px;border-radius:999px;color:var(--acc);text-decoration:none;font-weight:600;background:color-mix(in srgb,var(--acc) 12%,transparent)}
.card .foot .links a:hover{background:color-mix(in srgb,var(--acc) 22%,transparent)}
.card .foot .ovk-i{width:13px;height:13px;flex:none;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
@media (pointer:coarse){.card .foot .links a{min-height:44px;padding:0 14px}}
.pager{display:flex;gap:.5rem;justify-content:center;align-items:center;padding:1.4rem;color:var(--muted);font-size:.88rem}
.pg{color:var(--acc);text-decoration:none;padding:.35rem .8rem;border:1px solid var(--line);border-radius:8px}
.pg.dis{color:var(--muted);opacity:.4}
.empty{padding:3rem;text-align:center;color:var(--muted)}
/* The list's heading takes the showcase sections' face and size (openvibe-shared/showcase.css), like the rest of the home. */
.sec-h{font-family:var(--ov-font,'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif);font-size:clamp(22px,2.6vw,30px);letter-spacing:-.02em;margin:56px 0 .6rem}
.sc-media .sec-h{margin-top:0}   /* on the home the list is a showcase section, whose own margin spaces it */
.faq{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:4px 16px;margin:8px 0}
.faq[open]{padding-bottom:12px}.faq summary{cursor:pointer;font-weight:600;padding:8px 0}.faq p{margin:4px 0 0;color:var(--muted)}
@media (pointer: coarse){.faq summary{min-height:44px}}
/* Pick: on a phone every pane is shown, stacked; the chips are a row of links that jump to a pane (the owner's rule,
   2026-10-31: never hide content to shorten). A wide screen shows the panes as before, with no chips. */
.pick-head,.pick-row{display:none}
.pick-pane{min-width:0}
@media (max-width:640px){
  .pick-row{display:flex;gap:8px;overflow-x:auto;margin:10px -16px 0;padding:2px 16px 4px;scrollbar-width:none;overscroll-behavior-x:contain}
  .pick-row::-webkit-scrollbar{display:none}
  .pick-chip{display:inline-flex;align-items:center;flex:none;min-height:44px;padding:0 15px;border-radius:999px;border:1px solid var(--line);color:var(--muted);font-size:.9rem;font-weight:700;white-space:nowrap;text-decoration:none}
  .pick-chip:hover,.pick-chip:focus-visible{color:var(--text);border-color:var(--acc)}
  .pick-chip:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
  .pick .pick-pane{scroll-margin-top:72px}
  .pick .pick-pane+.pick-pane{margin-top:18px}
}
/* The fold (the owner's short-pages rule): closed on a phone, and where there is room it looks like the section it
   replaces: a heading and its content, with no card around it. */
.md-fold-block{margin:32px 0}
.md-fold-block:last-of-type{margin-bottom:0}
.md-fold-block>summary{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:48px;padding:0 16px;cursor:pointer;color:var(--text);font-weight:700;list-style:none;border:1px solid var(--line);border-radius:14px;background:var(--panel)}
.md-fold-block>summary::-webkit-details-marker{display:none}
.md-fold-block>summary h2{margin:0;padding:0;border:0;font-size:1.05rem}
.md-fold-block>summary span{color:var(--muted);font-weight:600;font-size:.86rem;text-align:right}
.md-fold-block>summary:focus-visible{outline:2px solid var(--acc);outline-offset:-2px;border-radius:14px}
.md-fold-block .sc-sec{margin:8px 0 0}
.md-fold-block .sc-sec>h2{display:none}
.md-fold-block .ov-shipped-home{margin:8px 0 0 !important;padding:0 !important}
@media (min-width:641px){
  .md-fold-block{border:0;background:none;margin-top:40px}
  .md-fold-block>summary{display:block;min-height:0;padding:0;border:0;background:none}
  .md-fold-block>summary h2{margin:0 0 6px;font-size:1.25rem;border-bottom:1px solid var(--line);padding-bottom:.2em}
  .md-fold-block>summary span{display:none}
}
`;

const DESCRIPTION = 'Watch public videos, clips and files online: every recording and clip on the OpenVibe network, playable and downloadable without an account.';
const TITLE = 'OpenVibe.Media: video hosting, clips and public media';

/** The home's questions: shown on the first page and given to search engines as FAQPage data (the same text). */
const HOME_FAQ = [
    { q: 'Do I need an account to watch?', a: 'No. Public videos, clips, sounds and files play and download without an account; watch pages for recordings and clips are on OpenVibe.Video.' },
    { q: 'How does my app store files here?', a: 'Over S3 with a project key from OpenVibe.Zone (any S3 tool, endpoint s3.openvibe.media), or through the object API with the openvibe-sdk/media client: single or multipart uploads, resumable, signed URLs.' },
    { q: 'What sizes can a thumbnail be?', a: 'Any public thumbnail answers /t/<id>?w=<width>&fmt=<format>: widths 64, 96, 160, 320, 480 or 640, as WebP, AVIF or JPEG, made once and cached.' },
    { q: 'Can I show what a live stream looks like right now?', a: 'Yes: /live/@<username>/frame.jpg is a near-real-time frame of that streamer\'s live recording (?w= for a width, ?format=json for a status). When they are offline it is an offline card with a 404.' },
    { q: 'What happens to something I delete?', a: 'A deleted object can be restored for a while before it is purged; the limits below say for how long. Its thumbnails and copies go with it.' },
    { q: 'What are the limits?', a: 'They are published as JSON at /limits.json and in the table on this page: storage per project, upload and part sizes, and how long an unfinished upload holds its space.' },
];
function homeFaqJsonLd() {
    return { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: HOME_FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a.replace(/<(\w+)>/g, '$1') } })) };
}
const bytes = (n) => { const v = Number(n) || 0; return v >= 1024 ** 3 ? `${+(v / 1024 ** 3).toFixed(1)} GB` : `${Math.round(v / 1024 ** 2)} MB`; };

/** The first page's developer half: what Media is for, how an app uses it, the limits it enforces, the questions.
 *  On a phone the parts read once are folds and the code samples are chips (the owner's short-pages rule, 2026-10-30);
 *  every part stays in the page, and a wider screen shows them all. */
function developerSections(rules) {
    const L = require('../limits').limitsOf(config).limits;
    const rows = L.filter((l) => ['storage_bytes', 'single_upload_bytes', 'multipart_bytes', 'part_bytes', 'unfinished_upload_hours', 'deleted_retention_days'].includes(l.id))
        .map((l) => ({ label: l.label, values: [l.unit === 'bytes' ? bytes(l.production) : `${l.production} ${l.unit}`, l.unit === 'bytes' ? bytes(l.sandbox) : `${l.sandbox} ${l.unit}`] }));
    const what = showcase.features({
        id: 'what',
        title: 'What it does',
        lede: 'The media layer under every OpenVibe site, open to your apps through the same API.',
        items: [
            { icon: 'ov:media', title: 'Objects and S3', text: 'Store any file in a project namespace: single or multipart uploads, signed URLs, and an S3 endpoint for the tools you have (through OpenVibe.Zone).', href: 'https://openvibe.zone/' },
            { icon: 'ov:video', title: 'Recordings and clips', text: 'Live recordings, clips cut from them or straight from the stream timeline, and clips trimmed in place. Watch pages are on OpenVibe.Video.', href: 'https://openvibe.video/' },
            { icon: 'ov:live', title: 'Streaming playback', text: 'Byte-range playback for every video, HLS for the ones that have a timeline, so players can seek without downloading.' },
            { icon: 'ov:pics', title: 'Thumbnails in any size', text: '/t/<id>?w=&fmt= gives WebP, AVIF or JPEG at six widths, so a card loads about half the bytes.' },
            { icon: 'ov:camera', title: 'Live frames', text: '/live/@<name>/frame.jpg: a near-real-time picture of a live stream, for embeds and bots.' },
            { icon: 'ov:check', title: 'Limits in public', text: 'Every limit Media enforces is published at /limits.json, the same numbers OpenVibe.Services and Zone show.', href: '/limits.json' },
        ],
    });
    // The code samples are blocks of the same kind: on a phone a row of chips picks one and the chip names it.
    const samples = [
        { id: 'thumbnail', label: 'Thumbnail', lang: 'html', code: `<img src="${config.publicUrl}/t/<thumbnail>?w=320&fmt=webp" width="320" loading="lazy" alt="">
<img src="${config.publicUrl}/live/@goosely/frame.jpg?w=640" alt="goosely, live now">` },
        { id: 'node', label: 'Node (openvibe-sdk)', lang: 'js', code: `const { createObjectsClient } = require('openvibe-sdk/media');

// tokens: createServiceTokenClient() for your developer app; app is your project id
const objects = createObjectsClient({ app: 'prj_…', tokenClient: tokens });
const obj = await objects.upload(fs.readFileSync('q3.pdf'), { kind: 'file', mimeType: 'application/pdf', filename: 'q3.pdf' });
const { url } = await objects.signedUrl(obj.id, { ttl: 300 });` },
        { id: 's3', label: 'S3 (any tool)', lang: 'bash', code: `aws --endpoint-url https://s3.openvibe.media s3 cp ./site s3://assets/ --recursive   # a Zone key and zone` },
    ];
    const panes = samples.map((c) => ({
        id: c.id,
        label: c.label,
        html: `<figure><figcaption>${esc(c.label)}</figcaption><pre tabindex="0" aria-label="${esc(c.label)}"><code class="language-${esc(c.lang)}">${esc(c.code)}</code></pre></figure>`,
    }));
    const api = `<section class="sc-sec md-pick-sec" id="api" aria-labelledby="api-h"><h2 id="api-h">From your app</h2>
<p class="sc-lede">Public media needs no key. Your own objects take a project token or a Zone key.</p>
${pickBlock({ key: 'api', label: 'The ways to call Media', head: 'From your app', bodyClass: 'sc-code', panes })}
</section>`;
    const limits = showcase.limits({
        title: 'Limits',
        lede: 'What one project gets in each environment.',
        columns: ['Production', 'Sandbox'],
        rows,
        source: `${config.publicUrl}/limits.json`,
    });
    const questions = `<section class="sc-sec" id="questions" aria-labelledby="faq-h"><h2>Questions</h2>${HOME_FAQ.map((f) => `<details class="faq"><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('')}</section>`;
    return foldBlock({ id: 'what', head: '<h2 id="what-h">What it does</h2>', html: what })
        + api
        + foldBlock({ id: 'limits', head: '<h2 id="limits-h">Limits</h2>', html: limits })
        + foldBlock({ id: 'questions', head: '<h2 id="faq-h">Questions</h2>', html: questions });
}

// The kit card's type by media kind (its shape and its icon when there is no picture).
const CARD_TYPE = { video: 'video', vod: 'vod', clip: 'clip', emote: 'meme', sound: 'post', thumbnail: 'video', file: 'post' };
const asCard = (c) => {
    const html = kit.card({
        href: c.view, title: c.title || c.kind, type: CARD_TYPE[c.kind] || 'post', image: c.thumb || '', ratio: '16/9',
        corner: c.duration ? fmtDur(c.duration) : '', badge: c.kind && c.kind !== 'video' ? String(c.kind).toUpperCase() : '',
        when: c.date || null, share: false,
        count: c.views != null && Number(c.views) > 0 ? [c.views, Number(c.views) === 1 ? 'view' : 'views'] : null,
    });
    return c.ref ? html.replace('<article ', `<article${viewAttrs(c)} `) : html;
};

function renderPage(tab, page, data, counts, { home = false } = {}) {
    const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
    // The rules that show the picked block of the pick block are written for this page.
    const rules = [];
    const nav = (p, label, dis) => dis ? `<span class="pg dis" aria-disabled="true">${label}</span>` : `<a class="pg" href="/?tab=${tab}&page=${p}">${label}</a>`;
    // The front page is "/" itself; "/?tab=all" (and every other tab and page) is the index.
    const first = home;
    const canonical = `${config.publicUrl}/${first ? '' : `?tab=${tab}${page > 1 ? `&page=${page}` : ''}`}`;
    // The one <h1> on the page: the showcase hero on the index's front page, the plain intro elsewhere.
    const stats = [
        [counts.videos, 'public recordings and videos'], [counts.clips, 'public clips'],
        [counts.emotes + counts.sounds, 'emotes and sounds'], [counts.thumbnails, 'thumbnails in six sizes'],
    ].filter(([n]) => n > 0);
    const heading = first ? showcase.hero({
        eyebrow: 'OpenVibe.Media · part of OpenVibe Services',
        title: 'Open media and object storage',
        accent: 'for OpenVibe and your apps.',
        lede: 'Every video, clip, picture and file on the OpenVibe sites lives here, and your apps get the same API: objects and S3, thumbnails in any size, streaming playback and live frames. Public media plays and downloads without an account.',
        actions: [
            // Two, so they sit side by side on a phone; watching lives on OpenVibe.Video, one tap from every card.
            { label: 'Browse public media', href: '#media', primary: true },
            { label: 'Use it from your app', href: '#api' },
        ],
        // One strip of numbers (it scrolls sideways on a phone instead of stacking four tiles).
        html: stats.length ? kit.stats(stats, { label: 'OpenVibe.Media in numbers' }) : undefined,
    }) : '<header class="intro"><h1>Every public file on the network</h1><span class="sub">videos, clips, files &amp; thumbnails from all OpenVibe sites</span></header>';
    // On the home the list is a section like the ones around it (the same inset, so its heading, tabs and grid line up
    // with the hero and the developer sections); later pages and tabs keep the plain index layout.
    const list = `<nav class="tabs" aria-label="Media types">${TABS.map(([k, label]) => `<a class="${k === tab ? 'on' : ''}" href="/?tab=${k}">${label}<span class="n">${(counts[k] ?? 0).toLocaleString()}</span></a>`).join('')}</nav>
${data.cards.length ? `<div class="grid">${data.cards.map(renderCard).join('')}</div>` : kit.empty({ icon: 'grid', title: 'Nothing here yet', text: 'No public media is in this list yet.', action: { href: '/me', label: 'Open your media', icon: 'plus' } })}
<div class="pager">${nav(page - 1, `${kit.icon('back')} Prev`, page <= 1)}<span>Page ${page} / ${pages} · ${data.total.toLocaleString()} items</span>${nav(page + 1, `Next ${kit.icon('chevron')}`, page >= pages)}</div>`;
    const body = `${heading}
${first ? `<section class="sc-sec sc-media">${kit.rail({ id: 'media', wrap: true, title: 'Latest public media', more: { href: '/?tab=all', label: `See all ${data.total.toLocaleString('en-US')}` }, items: data.cards.slice(0, 12).map(asCard) })}<p class="sc-kinds" aria-label="Browse by kind">${TABS.filter(([k]) => k !== 'all' && (counts[k] ?? 0) > 0).map(([k, label]) => kit.button({ href: `/?tab=${k}`, label: `${label} ${(counts[k] ?? 0).toLocaleString('en-US')}`, kind: 'quiet', small: true })).join(' ')}</p></section>` : list}
${first ? developerSections(rules) : ''}
${first ? foldBlock({ id: 'shipped', head: '<h2 id="shipped-h">Recently shipped on OpenVibe.Media</h2>', html: frame.shipped({ service: 'media', title: 'Recently shipped on OpenVibe.Media', ...require('../drill').shippedRows() }) }) : ''}`;
    return pageFrame.page({
        seo: {
            title: TITLE, description: DESCRIPTION, canonical,
            robots: page > 1 ? 'noindex, follow' : 'index, follow', ogType: 'website',
            // The home's list names only the cards its rail draws (12); the release check needs a list's names on the page.
            jsonLd: page === 1 ? [...browseJsonLd(tab, first ? data.cards.slice(0, 12) : data.cards), ...(first ? [homeFaqJsonLd()] : [])] : [],
        },
        css: BROWSE_CSS + (rules.length ? `@supports selector(:has(*)){@media (max-width:640px){${rules.join('')}}}` : ''),
        kit: first,
        kitCss: !data.cards.length && !first,
        body,
        // Later pages are noindex and carry no structured data, the summary's WebPage included.
        summary: page === 1 ? {
            ...(first ? { name: 'Open media and object storage for OpenVibe and your apps' } : {}),
            summary: 'Index of all public media on the OpenVibe network: videos, clips, emotes, sounds, files and thumbnails, browsable and playable without an account.',
            url: canonical,
            facts: [['Items', data.total.toLocaleString('en-US')]],
            updated: isoDate(data.cards[0] && data.cards[0].date) || undefined,
        } : undefined,
        history: { type: 'page', title: 'OpenVibe.Media' },
        footer: { variant: 'full' },
        agentLayer: true,
    });
}

/** Attach the public count from the one view store to each card that names a ref. */
async function attachViews(data) {
    const cards = (data && data.cards) || [];
    const refs = cards.filter((c) => c.ref).map((c) => ({ service: c.ref.service, kind: c.ref.kind, id: c.ref.id }));
    if (!refs.length) return;
    try {
        const counts = await require('../views/unified').countsMany(refs);
        for (const c of cards) {
            if (!c.ref) continue;
            const got = counts[refKey(c.ref)];
            if (got && got.views != null && Number.isFinite(Number(got.views))) c.views = Number(got.views);
        }
    } catch { /* the listing still renders when the view store is unavailable */ }
}

async function handle(req, res) {
    try {
        const tab = TABS.some(([k]) => k === req.query.tab) ? req.query.tab : 'all';
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const data = await fetchTab(tab, page);
        await attachViews(data);
        // The listing names media that can become private at any moment: no stale serving, or a cache
        // could still hand out the old listing afterwards.
        res.set({ 'Cache-Control': cache.htmlHeaders({ maxAge: 30, swr: 0 }), 'Content-Type': 'text/html; charset=utf-8' });
        res.send(renderPage(tab, page, data, await tabCounts(), { home: req.query.tab == null && page === 1 }));
    } catch (err) {
        console.error('[Browse] render error:', err.message);
        res.status(500).send('Failed to render media index');
    }
}

module.exports = { handle, renderPage };
