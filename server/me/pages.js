/**
 * OpenVibe.Media — the object explorer's pages (roadmap WS-G task 12): /me, /me/objects/:id, /me/ops.
 *
 * Server-rendered in the OpenVibe Frame (public/page-frame.js), complete without JavaScript: the first
 * page of objects, the usage table, filters as a GET form, pages as links, and the operator recompute
 * as a POST form. /me/app.js (client.js) only enhances /me: filters and "load more" without a reload,
 * and upload progress polled while something is uploading. Every page is noindex and private.
 * Strings from the database are escaped (esc) and never reach a script.
 */
'use strict';
const { nameAttr } = require('../name-mark');

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const pageFrame = require('../public/page-frame');
const glyphs = require('openvibe-shared/glyphs');
const model = require('../objects/model');
const { siteOf, key: opsKey } = require('./ops-names');

const { esc, SITE_NAME } = pageFrame;

// The enhancement script, read once: served as /me/app.js?v=<its hash> (routes.js).
const CLIENT_PATH = path.join(__dirname, 'client.js');
const CLIENT_SOURCE = fs.readFileSync(CLIENT_PATH, 'utf8');
const CLIENT_VERSION = crypto.createHash('sha256').update(CLIENT_SOURCE).digest('hex').slice(0, 12);

const KIND_LABEL = { vod: 'VOD', clip: 'Clip', file: 'File', thumbnail: 'Thumbnail', screenshot: 'Screenshot', avatar: 'Avatar', asset: 'Asset' };
const STATUS_LABEL = { uploading: 'Uploading', ready: 'Ready', failed: 'Failed', archived: 'Archived', deleted: 'Deleted' };
const REASON_TEXT = {
    no_object: 'no object', deleted: 'deleted', metadata_unreadable: 'metadata unreadable', failed: 'failed', archived: 'archived',
    recording: 'still recording', processing: 'still processing', verification_pending: 'copy not checked yet', no_verified_copy: 'no verified copy',
};

function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n, i = -1;
    do { v /= 1024; i++; } while (v >= 1024 && i < units.length - 1);
    return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
function fmtWhen(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    return Number.isNaN(d.getTime()) ? '' : `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
const num = (n) => Number(n || 0).toLocaleString('en-US');
const personLabel = (person) => person.display_name || (person.username ? `@${person.username}` : person.subject);
const displayName = (it) => it.title || it.filename || `${KIND_LABEL[it.kind] || it.kind} ${it.id.slice(-6)}`;

/** A table that becomes one card per row (each cell labelled from data-label) on narrow screens. */
const stackRules = (t) => `
    ${t} thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
    ${t}, ${t} tbody, ${t} tr, ${t} td, ${t} th { display: block; width: 100%; }
    ${t} tr { border: 1px solid var(--line); border-radius: 10px; padding: .35rem .6rem; margin: 0 0 .6rem; background: var(--panel); }
    ${t} td, ${t} th { border: 0; padding: .25rem 0; display: flex; gap: .8rem; justify-content: space-between; text-align: right; }
    ${t} td::before, ${t} th[data-label]::before { content: attr(data-label); color: var(--muted); font-weight: 400; text-align: left; flex: none; }
    ${t} td > *, ${t} th > * { min-width: 0; }`;

const CSS = `
  [hidden] { display: none !important; }   /* UI note #190: a hidden Next page stayed drawn as a .btn */
  main { max-width: 1240px; }
  h2 { font-size: 1.08rem; margin: 1.6rem 0 .5rem; }
  h3 { font-size: .98rem; margin: 1.1rem 0 .4rem; }
  .sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  .hint { color: var(--muted); font-size: .88rem; margin: 0 0 .6rem; }
  a:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible { outline: 3px solid var(--link); outline-offset: 2px; }
  button.btn { border: 0; cursor: pointer; font: inherit; font-weight: 600; font-size: .9rem; }
  /* The accent darkened a little: white on the default blue (#3b82f6) is 3.7:1, under WCAG AA for this size. */
  .btn:not(.ghost) { background: var(--acc); background: color-mix(in srgb, var(--acc) 82%, #000); }
  .grid { width: 100%; border-collapse: collapse; font-size: .88rem; margin: 0 0 .8rem; }
  .grid th, .grid td { text-align: left; padding: .45rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: break-word; }
  .grid tbody th, .grid .id, .grid .sub { overflow-wrap: anywhere; }
  .grid tbody th { font-weight: 400; }
  .grid tbody th a { font-weight: 600; }
  .grid thead th { color: var(--muted); font-weight: 600; font-size: .8rem; }
  .grid td.n, .grid th.n { text-align: right; white-space: nowrap; }
  .grid tr.total td, .grid tr.total th { font-weight: 600; }
  .grid a.src { display: inline-flex; align-items: center; min-height: 44px; }
  .id { font: 12px/1.4 ui-monospace, Menlo, monospace; color: var(--muted); display: block; }
  .sub { color: var(--muted); font-size: .8rem; display: block; }
  .tag { display: inline-block; font-size: .74rem; line-height: 1.5; padding: 0 .45rem; border-radius: 999px; border: 1px solid var(--line); margin: 0 .25rem .25rem 0; white-space: nowrap; }
  .tag.ok { border-color: color-mix(in srgb, #22c55e 55%, var(--line)); }
  .tag.no { border-style: dashed; color: var(--muted); }
  .tag.warn { border-color: color-mix(in srgb, #f59e0b 60%, var(--line)); }
  .up { display: grid; gap: .2rem; min-width: 9rem; }
  .up progress { width: 100%; height: .6rem; accent-color: var(--acc); }
  .filters { display: flex; flex-wrap: wrap; gap: .6rem .8rem; align-items: flex-end; margin: 0 0 .8rem; }
  .filters div { display: grid; gap: .2rem; }
  .filters label { font-size: .8rem; color: var(--muted); }
  .filters input, .filters select { font: inherit; font-size: .9rem; padding: .4rem .5rem; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); color: var(--text); max-width: 100%; }
  .filters input { width: 16rem; }
  .filters .go { display: flex; gap: .5rem; flex-direction: row; }
  .pager { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin: .4rem 0 1rem; }
  .empty { color: var(--muted); }
  .moment-sounds { list-style: none; padding: 0; margin: 0; }
  .moment-sounds > li { display: flex; flex-wrap: wrap; gap: .35rem 1rem; align-items: center; justify-content: space-between; padding: .75rem 0; border-bottom: 1px solid var(--line); }
  .moment-sounds .sound-name { flex: 1 1 12rem; min-width: 0; overflow-wrap: anywhere; }
  .moment-sounds form { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; max-width: 100%; margin: 0; }
  .moment-sounds label { display: inline-flex; align-items: center; gap: .4rem; min-height: 44px; cursor: pointer; }
  .moment-sounds label input { flex: none; accent-color: var(--acc); }
  .moment-sounds button, #made-from-me .pager a { min-width: 44px; min-height: 44px; box-sizing: border-box; }
  #made-from-me .pager a { display: inline-flex; align-items: center; }
  dl.facts { display: grid; grid-template-columns: max-content 1fr; gap: .3rem 1rem; margin: 0 0 1rem; font-size: .9rem; }
  dl.facts dt { color: var(--muted); }
  dl.facts dd { margin: 0; overflow-wrap: anywhere; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: .6rem 1rem; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: .7rem .9rem; }
  .card b { display: block; font-size: 1.2rem; }
  .card span { color: var(--muted); font-size: .82rem; }
  pre.err { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; font: 12px/1.4 ui-monospace, Menlo, monospace; }
  .ops-report { min-width: 0; }
  .ops-report .grid { table-layout: fixed; }
  .ops-report .grid td, .ops-report .grid th { overflow-wrap: anywhere; }
  .ops-report .identity { display: block; min-width: 0; max-width: 100%; }
  .ops-report .site-label { display: inline-flex; align-items: center; gap: .35rem; min-width: 0; overflow-wrap: anywhere; }
  .ops-report .site-label img { width: 18px; height: 18px; flex: none; border-radius: 4px; }
  .ops-report .project-mark { font-size: 1rem; color: var(--muted); flex: none; }
  .ops-report details { min-width: 0; max-width: 100%; }
  .ops-report details summary { min-height: 44px; padding: .55rem .15rem; color: var(--link); font-size: .8rem; cursor: pointer; }
  .ops-report details code { display: block; overflow-wrap: anywhere; white-space: normal; }
  .ops-report button[data-copy-id] { min-height: 44px; min-width: 44px; padding: .4rem .65rem; margin-block: .2rem; font: inherit; font-size: .8rem; color: var(--text); border: 1px solid var(--line); border-radius: 8px; background: var(--panel); cursor: pointer; }
  .ops-report .copy-result { display: block; color: var(--muted); font-size: .8rem; }
  .ops-report .filters button, .ops-report .filters select { min-height: 44px; }
  @media (max-width: 760px) {
${stackRules('.grid.stack')}
    .filters input { width: 100%; }
    .filters div { flex: 1 1 100%; min-width: 0; }
    .ops-report .grid.stack td, .ops-report .grid.stack th { min-width: 0; gap: .5rem; white-space: normal; overflow-wrap: anywhere; }
    .ops-report .grid.stack td::before { flex: 0 0 36%; white-space: normal; overflow-wrap: anywhere; }
    .ops-report .grid.stack td > * { max-width: 61%; min-width: 0; }
    .ops-report dl.facts { grid-template-columns: minmax(0, 34%) minmax(0, 1fr); gap: .4rem .7rem; }
    .ops-report dl.facts dt { overflow-wrap: anywhere; }
  }
  @media (min-width: 761px) and (max-width: 1060px) {
${stackRules('.grid.stack.objects')}
  }`;

function doc({ title, description, body, script = false }) {
    return pageFrame.page({
        seo: { title: `${title} — ${SITE_NAME}`, description, robots: 'noindex, nofollow', twitterCard: 'summary' },
        css: CSS,
        body: body + (script ? `\n<script src="/me/app.js?v=${CLIENT_VERSION}" defer></script>` : ''),
        footer: { variant: 'compact' },
    });
}

/** Query string for /me with these filters (+ a cursor). */
function query(filters = {}, extra = {}) {
    const p = new URLSearchParams();
    for (const k of ['q', 'kind', 'status', 'app']) if (filters[k]) p.set(k, filters[k]);
    if (filters.limit && filters.limit !== 25) p.set('limit', String(filters.limit));
    for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
    const s = p.toString();
    return s ? `?${s}` : '';
}

// ── Signed out / not allowed ─────────────────────────────────

function renderSignIn({ next = '/me', heading = 'Your media', reason = null } = {}) {
    const body = `
  <h1>${esc(heading)}</h1>
  <p class="note">${reason ? `${esc(reason)} ` : ''}Sign in with your OpenVibe account to see the media you own: uploads in progress, copies, derivatives, visibility and usage.</p>
  <div class="actions"><a class="btn" href="/auth/login?next=${encodeURIComponent(next)}">Sign in</a></div>`;
    return doc({ title: heading, description: 'Sign in to see the media you own on OpenVibe.Media.', body });
}

function renderForbidden({ person, heading = 'Media operations', need }) {
    const body = `
  <h1>${esc(heading)}</h1>
  <p class="note">Signed in as <strong${nameAttr({ subject: person.subject, username: person.username })}>${esc(personLabel(person))}</strong>. This page is for OpenVibe operators (the staff capability <code>${esc(need)}</code>).</p>
  <div class="actions"><a class="btn ghost" href="/me">Your media</a></div>`;
    return doc({ title: heading, description: 'Operator views of OpenVibe.Media.', body });
}

function renderDrill(heading = 'Your media') {
    return doc({ title: heading, description: 'Restore-drill instance.', body: `<h1>${esc(heading)}</h1><p class="note">This is a restore-drill instance (MEDIA_DRILL): nobody signs in here.</p>` });
}

/** A page that could not be built just now (a database read failed): say so, and offer the page again. */
function renderFailed({ person, heading = 'Your media', again = '/me' }) {
    const body = `
  <h1>${esc(heading)}</h1>
  <p class="note">Signed in as <strong${nameAttr({ subject: person.subject, username: person.username })}>${esc(personLabel(person))}</strong>. This page could not be loaded just now. Try again in a moment.</p>
  <div class="actions"><a class="btn" href="${esc(again)}">Try again</a> <a class="btn ghost" href="/me">Your media</a></div>`;
    return doc({ title: heading, description: 'This page could not be loaded just now.', body });
}

// ── Explorer (/me) ───────────────────────────────────────────

function statusCell(it) {
    const out = [`<span class="st">${esc(STATUS_LABEL[it.lifecycle_status] || it.lifecycle_status)}</span>`];
    const u = it.upload;
    if (u) {
        const label = `Upload of ${displayName(it)}`;
        const bar = u.percent != null
            ? `<progress max="100" value="${u.percent}" aria-label="${esc(label)}">${u.percent}%</progress>`
            : `<progress aria-label="${esc(label)}"></progress>`;
        const words = u.waiting_for === 'complete' ? 'all bytes stored, waiting for the app to complete it'
            : u.waiting_for === 'assembly' ? 'assembling the parts'
                : `${u.percent != null ? `${u.percent}% · ` : ''}${fmtBytes(u.received_bytes)}${u.declared_bytes ? ` of ${fmtBytes(u.declared_bytes)}` : ' received'}`
                + (u.method === 'multipart' ? ` · ${u.parts_received} of ${u.parts_expected} parts` : '');
        out.push(`<div class="up" data-upload="${esc(it.id)}">${bar}<span class="sub up-text">${esc(words)}</span>${u.expires_at ? `<span class="sub">unfinished uploads fail after ${esc(fmtWhen(u.expires_at))}</span>` : ''}</div>`);
    }
    if (it.failure) out.push(`<span class="sub">${esc(it.failure.replace(/_/g, ' '))}</span>`);
    if (it.deleted) out.push(`<span class="sub">${it.deleted.purged ? 'bytes purged' : it.deleted.retention_until ? `kept until ${esc(fmtWhen(it.deleted.retention_until))}` : 'kept for the retention period'}</span>`);
    if (it.held) out.push('<span class="tag warn">Held</span>');
    return out.join(' ');
}

function readinessCell(it) {
    const r = it.readiness || {};
    const tags = [
        r.metadata ? '<span class="tag ok">metadata</span>' : '<span class="tag no">no metadata</span>',
        r.bytes_verified ? '<span class="tag ok">bytes verified</span>' : '<span class="tag no">bytes not verified</span>',
    ];
    if (it.kind === 'vod' || it.kind === 'clip') {
        tags.push(r.playable ? '<span class="tag ok">playable</span>' : `<span class="tag no">not playable${r.reason && REASON_TEXT[r.reason] ? `: ${esc(REASON_TEXT[r.reason])}` : ''}</span>`);
    }
    return tags.join('');
}

function objectRow(it) {
    const name = displayName(it);
    return `<tr data-id="${esc(it.id)}" data-status="${esc(it.lifecycle_status)}"${it.upload ? ' data-uploading="1"' : ''}>
      <th scope="row" data-label="Name"><span><a href="/me/objects/${esc(it.id)}">${esc(name)}</a><span class="id">${esc(it.id)}</span>${it.mime_type ? `<span class="sub">${esc(it.mime_type)}</span>` : ''}</span></th>
      <td data-label="Kind">${esc(KIND_LABEL[it.kind] || it.kind)}</td>
      <td data-label="App"><span>${esc(it.tenant.name)}${it.tenant.sandbox ? ' <span class="tag">sandbox</span>' : ''}<span class="sub">${esc(it.namespace)}</span></span></td>
      <td data-label="Size" class="n">${esc(fmtBytes(it.size_bytes))}</td>
      <td data-label="Visibility"><span>${esc(it.visibility)}${it.public_url ? ` <a href="${esc(it.public_url)}">open<span class="sr"> ${esc(name)}</span></a>` : ''}</span></td>
      <td data-label="Status"><span>${statusCell(it)}</span></td>
      <td data-label="Readiness"><span>${readinessCell(it)}</span></td>
      <td data-label="Derivatives" class="n">${num(it.derivatives)}</td>
      <td data-label="Created"><span>${esc(fmtWhen(it.created_at))}</span></td>
    </tr>`;
}

function usageTable(usage) {
    if (!usage.tenants.length) return '<p class="empty">You own no media objects yet.</p>';
    const byStatus = (g, s) => g.by_status[s] || { objects: 0, bytes: 0 };
    const cells = (g) => `<td data-label="Objects" class="n">${num(g.objects)}</td>
        <td data-label="Stored" class="n">${esc(fmtBytes(g.stored_bytes))}</td>
        <td data-label="Uploading" class="n">${num(byStatus(g, 'uploading').objects)}${byStatus(g, 'uploading').objects ? ` · ${esc(fmtBytes(byStatus(g, 'uploading').bytes))}` : ''}</td>
        <td data-label="Failed" class="n">${num(byStatus(g, 'failed').objects)}</td>
        <td data-label="Deleted" class="n">${num(byStatus(g, 'deleted').objects)}${byStatus(g, 'deleted').objects ? ` · ${esc(fmtBytes(byStatus(g, 'deleted').bytes))}` : ''}</td>`;
    const rows = [];
    for (const t of usage.tenants) {
        for (const ns of t.namespaces) {
            rows.push(`<tr><th scope="row" data-label="Namespace"><span>${esc(t.name)}${t.sandbox ? ' <span class="tag">sandbox</span>' : ''}<span class="sub">${esc(ns.namespace)}</span></span></th>${cells(ns)}</tr>`);
        }
        if (t.namespaces.length > 1) rows.push(`<tr class="total"><th scope="row" data-label="App">${esc(t.name)}, all namespaces</th>${cells(t)}</tr>`);
    }
    if (usage.tenants.length > 1) rows.push(`<tr class="total"><th scope="row" data-label="Total">All apps</th>${cells(usage.totals)}</tr>`);
    return `<table class="grid stack usage">
    <caption class="sr">Your objects and bytes per app and namespace</caption>
    <thead><tr><th scope="col">App and namespace</th><th scope="col" class="n">Objects</th><th scope="col" class="n">Stored</th><th scope="col" class="n">Uploading</th><th scope="col" class="n">Failed</th><th scope="col" class="n">Deleted, kept until purge</th></tr></thead>
    <tbody>${rows.join('\n')}</tbody>
  </table>`;
}

function filtersForm(filters, tenants) {
    const opt = (v, label, cur) => `<option value="${esc(v)}"${String(cur || '') === String(v) ? ' selected' : ''}>${esc(label)}</option>`;
    return `<form class="filters" id="me-filters" method="get" action="/me" role="search" aria-label="Filter your objects">
    <div><label for="f-q">Search</label><input id="f-q" name="q" type="search" maxlength="100" value="${esc(filters.q || '')}" placeholder="Name, title, type or med_ id"></div>
    <div><label for="f-kind">Kind</label><select id="f-kind" name="kind">${opt('', 'Any kind', filters.kind)}${model.KINDS.map(k => opt(k, KIND_LABEL[k] || k, filters.kind)).join('')}</select></div>
    <div><label for="f-status">Status</label><select id="f-status" name="status">${opt('', 'Not deleted', filters.status)}${model.LIFECYCLES.map(s => opt(s, STATUS_LABEL[s] || s, filters.status)).join('')}${opt('all', 'All, deleted included', filters.status)}</select></div>
    <div><label for="f-app">App</label><select id="f-app" name="app">${opt('', 'All apps', filters.app)}${tenants.map(t => opt(t.app_id, t.name, filters.app)).join('')}</select></div>
    <div class="go"><button type="submit" class="btn">Apply</button><a class="btn ghost" href="/me">Clear</a></div>
  </form>`;
}

function objectsTable(items) {
    return `<table class="grid stack objects" id="me-objects"${items.length ? '' : ' hidden'}>
    <caption class="sr">Your objects, newest first</caption>
    <thead><tr><th scope="col">Name</th><th scope="col">Kind</th><th scope="col">App and namespace</th><th scope="col" class="n">Size</th><th scope="col">Visibility</th><th scope="col">Status</th><th scope="col">Readiness</th><th scope="col" class="n">Derivatives</th><th scope="col">Created</th></tr></thead>
    <tbody>${items.map(objectRow).join('\n')}</tbody>
  </table>`;
}

/** The sound list contains only the moment metadata the service returned for this person. */
function madeFromMe(person, sounds, nextSound) {
    const rows = sounds == null ? '<p class="empty">Could not load sounds. Reload to try again.</p>'
        : !sounds.length ? '<p class="empty">No sounds made from your moments.</p>'
        : `<ul class="moment-sounds">${sounds.map(sound => {
            const name = sound.title || (sound.visibility === 'private' ? 'Private sound' : 'Untitled sound');
            const count = Array.isArray(sound.moments) ? sound.moments.length : 0;
            const action = sound.status === 'withdrawn' ? '<span class="tag">Taken back</span>'
                : sound.status === 'active' ? `<form method="post" action="/me/sounds/${encodeURIComponent(sound.id)}/withdraw">
                    <input type="hidden" name="app" value="${esc(sound.app_id)}">
                    <input type="hidden" name="subject" value="${esc(person.subject)}">
                    <label><input type="checkbox" name="confirm" value="1" required> I understand this is permanent.</label>
                    <button type="submit" class="btn" aria-label="Take back ${esc(name)}">Take back</button>
                  </form>` : '<span class="tag">Unavailable</span>';
            return `<li><div class="sound-name"><strong>${esc(name)}</strong>
              <span class="sub">${esc(sound.app_id)} · ${num(count)} of your moment${count === 1 ? '' : 's'}</span></div>${action}</li>`;
        }).join('')}</ul>`;
    return `<section id="made-from-me" aria-labelledby="made-from-h">
      <h2 id="made-from-h">Made from my moments</h2>
      <p class="hint">Sounds that use media you own. Taking a sound back is permanent and stops it playing.</p>
      ${rows}
      ${nextSound ? `<nav class="pager" aria-label="Pages of sounds"><a class="btn ghost" rel="next" href="/me?sounds_before=${encodeURIComponent(nextSound)}#made-from-me">Next sounds</a></nav>` : ''}
    </section>`;
}

function renderExplorer({ person, list, usage, filters, canOps = false, sounds = null, nextSound = null }) {
    const who = personLabel(person);
    const tenants = usage.tenants.map(t => ({ app_id: t.app_id, name: t.name }));
    if (filters.app && !tenants.some(t => t.app_id === filters.app)) tenants.push({ app_id: filters.app, name: filters.app });
    const firstHref = `/me${query(filters)}`;
    const nextHref = list.next_cursor ? `/me${query(filters, { cursor: list.next_cursor })}` : null;
    const filtered = !!(filters.q || filters.kind || filters.status || filters.app);
    const body = `
  <h1>Your media</h1>
  <p class="meta"><span>Signed in as <strong${nameAttr({ subject: person.subject, username: person.username })}>${esc(who)}</strong></span><span aria-hidden="true">·</span><span>objects you own, in every app that stores media here</span>${canOps ? '<span aria-hidden="true">·</span><a href="/me/ops">Operator views</a>' : ''}</p>
  <p class="note" id="me-readonly">Objects: <strong>Read-only.</strong> Change an object's visibility, delete it or restore it in the app that stored it (its app below): Media's object API takes those changes from the app, not from your sign-in.</p>
  <section aria-labelledby="usage-h">
    <h2 id="usage-h">Usage</h2>
    <p class="hint">${esc(usage.note)} Uploading counts the declared sizes; deleted objects are kept for the retention period before their bytes are purged.</p>
    ${usageTable(usage)}
  </section>
  <section aria-labelledby="objects-h">
    <h2 id="objects-h">Objects</h2>
    ${filtersForm(filters, tenants)}
    <p id="me-status" class="hint" role="status" aria-live="polite">${list.objects.length ? `${num(list.objects.length)} object${list.objects.length === 1 ? '' : 's'} shown, newest first.` : ''}</p>
    ${objectsTable(list.objects)}
    <p class="empty" id="me-empty"${list.objects.length ? ' hidden' : ''}>${filtered ? 'No objects match these filters.' : 'No objects yet.'}</p>
    <nav class="pager" aria-label="Pages of objects">
      ${filters.cursor ? `<a class="btn ghost" href="${esc(firstHref)}">Newest</a>` : ''}
      <a class="btn ghost" id="me-next" rel="next" href="${esc(nextHref || firstHref)}"${nextHref ? '' : ' hidden'}>Next page</a>
    </nav>
  </section>
  ${madeFromMe(person, sounds, nextSound)}`;
    return doc({ title: 'Your media', description: 'The media you own on OpenVibe.Media: uploads, copies, derivatives, visibility and usage.', body, script: true });
}

// ── Detail (/me/objects/:id) ─────────────────────────────────

function table(caption, head, rows, { stack = true, numeric = [] } = {}) {
    if (!rows.length) return '';
    const th = head.map((h, i) => `<th scope="col"${numeric.includes(i) ? ' class="n"' : ''}>${esc(h)}</th>`).join('');
    const tr = rows.map(r => `<tr>${r.map((c, i) => `<td data-label="${esc(head[i])}"${numeric.includes(i) ? ' class="n"' : ''}>${c}</td>`).join('')}</tr>`).join('\n');
    return `<table class="grid${stack ? ' stack' : ''}"><caption class="sr">${esc(caption)}</caption><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table>`;
}

function renderDetail({ person, obj }) {
    const name = displayName(obj);
    const facts = [
        ['Id', `<code>${esc(obj.id)}</code>`],
        ['Kind', esc(KIND_LABEL[obj.kind] || obj.kind)],
        ['Tenant', `${esc(obj.tenant.name)} <span class="sub">${esc(obj.app_id)}${obj.tenant.sandbox ? ', sandbox' : ''}</span>`],
        ['Namespace', esc(obj.namespace)],
        ['File name', obj.filename ? esc(obj.filename) : '<span class="sub">none</span>'],
        ['Type', esc(obj.mime_type || 'unknown')],
        ['Size', `${esc(fmtBytes(obj.size_bytes))} <span class="sub">${num(obj.size_bytes)} bytes</span>`],
        ['Visibility', `${esc(obj.visibility)}${obj.public_url ? ` · <a href="${esc(obj.public_url)}">open</a>` : ''}`],
        ['Status', statusCell(obj)],
        ['Readiness', readinessCell(obj)],
        ['SHA-256', obj.content_hash ? `<code class="id">${esc(obj.content_hash)}</code>` : '<span class="sub">not computed yet</span>'],
        ['Written through', obj.managed_by === 'v1' ? 'the app\'s v1 API (a VOD, clip, file or screenshot row)' : 'the object API (v2)'],
        ['Created', esc(fmtWhen(obj.created_at))],
        ['Updated', esc(fmtWhen(obj.updated_at))],
    ];
    if (obj.source) facts.push(['Made from', `<a href="/me/objects/${esc(obj.source.id)}">${esc(obj.source.id)}</a> <span class="sub">${esc(obj.source.relation.replace(/_/g, ' '))}</span>`]);
    const body = `
  <p><a href="/me">${glyphs.svg('back', { size: 16 })} Your media</a></p>
  <h1>${esc(name)}</h1>
  <p class="meta"><span>Signed in as <strong${nameAttr({ subject: person.subject, username: person.username })}>${esc(personLabel(person))}</strong></span></p>
  <dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>
  <section aria-labelledby="copies-h">
    <h2 id="copies-h">Copies</h2>
    ${table('Where the bytes are', ['Provider', 'Class', 'State', 'Size', 'Checked'], obj.locations.map(l => [
        `${esc(l.provider)}${l.canonical ? ' <span class="tag">canonical</span>' : ''}`, esc(l.storage_class || ''), esc(l.state), esc(fmtBytes(l.size_bytes)), esc(fmtWhen(l.verified_at) || 'not yet'),
    ]), { numeric: [3] }) || '<p class="empty">No stored copy.</p>'}
  </section>
  <section aria-labelledby="derived-h">
    <h2 id="derived-h">Derivatives</h2>
    ${table('Objects made from this one', ['Object', 'Made as', 'Kind', 'Status', 'Size'], obj.derivative_list.map(d => [
        d.mine ? `<a href="/me/objects/${esc(d.id)}">${esc(d.id)}</a>` : `<code class="id">${esc(d.id)}</code>`, esc(d.name), esc(KIND_LABEL[d.kind] || d.kind), esc(STATUS_LABEL[d.lifecycle_status] || d.lifecycle_status), esc(fmtBytes(d.size_bytes)),
    ]), { numeric: [4] }) || '<p class="empty">None.</p>'}
  </section>
  <section aria-labelledby="jobs-h">
    <h2 id="jobs-h">Recent jobs</h2>
    ${table('Jobs on this object, newest first', ['Job', 'Status', 'Error', 'Attempts', 'Created', 'Finished'], obj.jobs.map(j => [
        esc(j.type), esc(j.status), esc(j.error_code || ''), `${num(j.attempts)} of ${num(j.max_attempts)}`, esc(fmtWhen(j.created_at)), esc(fmtWhen(j.finished_at)),
    ])) || '<p class="empty">None.</p>'}
  </section>
  <p class="note">Read-only: visibility, deletion and restore are changed in the app that stored this object.</p>`;
    return doc({ title: name, description: 'One of your media objects on OpenVibe.Media.', body, script: !!obj.upload });
}

// ── Operator views (/me/ops) ─────────────────────────────────

/** Dollars as an operator reads them: cents from $0.01, else up to six decimals, and a tiny cost never shown as $0. */
function fmtUsd(v) {
    v = Number(v) || 0;
    if (v >= 0.01) return `$${v.toFixed(2)}`;
    if (v > 0 && v < 1e-6) return 'under $0.000001';
    return `$${Number(v.toFixed(6))}`;
}

/** The 7-day origin reads in one line: unreadable and "none yet" are said apart, never as zero. */
function originLine(o) {
    if (!o || o.error) return '<strong>could not be read</strong>';
    if (!o.totals.objects) return 'none counted yet';
    return `${num(o.totals.objects)} object${o.totals.objects === 1 ? '' : 's'}, ${num(o.totals.misses)} reads, ${esc(fmtBytes(o.totals.bytes))} from the origin, ${esc(fmtUsd(o.totals.usd))}`;
}

/** Decimal GB, as B2 counts its cap. */
const gb = (n) => `${(Number(n) || 0) >= 1e11 ? Math.round(n / 1e9) : ((Number(n) || 0) / 1e9).toFixed(2)} GB`;
const pct = (share) => (share == null ? '' : `${Math.round(share * 100)} %`);

/** What left the paid store (B2) today against its daily cap, by purpose, and the last days. */
function b2ReadsSection(b) {
    if (!b) return '';
    if (!b.available) return `<section aria-labelledby="b2-h"><h2 id="b2-h">Paid store reads</h2><p class="empty">${esc(b.note)}</p></section>`;
    const t = b.today;
    const label = (p) => esc((b.purposes && b.purposes[p]) || p);
    const top = (d) => Object.entries(d.by_purpose).sort((x, y) => y[1].bytes - x[1].bytes)[0];
    return `<section aria-labelledby="b2-h">
    <h2 id="b2-h">Paid store reads</h2>
    <p class="hint">Bytes read out of B2 today (UTC), against its daily cap. ${esc(b.note)}</p>
    <dl class="facts">
      <dt>Today</dt><dd><strong>${esc(gb(t.bytes))}</strong>${b.cap_bytes ? ` of ${esc(gb(b.cap_bytes))} · ${esc(pct(t.share))} of the cap` : ' · no cap set'} · ${num(t.reads)} reads</dd>
      <dt>Resets</dt><dd>${esc(fmtWhen(t.resets_at))}</dd>
      <dt>Background reads</dt><dd>${b.cap_refused ? 'Provider refused the daily allowance; waiting until reset' : b.background_paused ? 'Daily viewer reserve reached; waiting until reset' : 'Room available'} · ${esc(pct(b.background_share))} share</dd>
      <dt>Not counted yet</dt><dd>${(b.not_counted_yet || []).map(esc).join(' · ')}</dd>
    </dl>
    <h3>Today by purpose</h3>
    ${table('Paid store reads today by purpose', ['Purpose', 'Read', 'Reads'], t.by_purpose.map(x => [esc(x.label), esc(gb(x.bytes)), num(x.reads)]), { numeric: [1, 2] }) || '<p class="empty">Nothing read today.</p>'}
    <h3>Crawler B2 reservations today</h3>
    <p class="hint">Reservations can overlap the purpose totals. Direct provider reads are not counted here.</p>
    ${table('Crawler B2 reservations', ['Crawler', 'Reserved'], Object.entries(b.crawler_reservations?.crawlers || {}).map(([name, amount]) => [esc(name), esc(`${amount} GB`)]), { numeric: [1] }) || '<p class="empty">No crawler reservations today.</p>'}
    <h3>Last ${num(b.days.length)} days</h3>
    ${table('Paid store reads by day', ['Day', 'Read', 'Of the cap', 'Most from'], b.days.map(d => {
        const m = top(d);
        return [esc(d.day), esc(gb(d.bytes)), esc(b.cap_bytes ? pct(d.bytes / b.cap_bytes) : ''), m ? `${label(m[0])} <span class="sub">${esc(gb(m[1].bytes))}</span>` : 'none'];
    }), { numeric: [1, 2] })}
  </section>`;
}

const usd = (v) => (v === null || v === undefined ? 'unknown' : v > 0 && v < 0.005 ? 'under $0.01' : `$${Number(v).toFixed(2)}`);

/** Each store's month for what it holds, the month if every item stood in one store, and the prices with their day and page. */
function storeCostsHtml(sc) {
    const unmeasured = (n) => (n > 0 ? `<span class="sub">${esc(num(n))} ${n === 1 ? 'copy' : 'copies'} not measured yet</span>` : '');
    const holds = (b, n = 0) => (b === null ? `unknown${unmeasured(n)}` : esc(fmtBytes(b)));
    const held = sc.stores.every(x => x.bytes !== null) ? sc.stores.reduce((a, x) => a + x.bytes, 0) : null;
    return `<h3>Cost a month by store</h3>
    <p class="hint">${esc(sc.note)}</p>
    ${table('Cost a month by store', ['Store', 'Holds', 'A month'], [
        ...sc.stores.map(x => [esc(x.name), holds(x.bytes, x.unsized_copies), esc(usd(x.usd))]),
    ], { numeric: [1, 2] }).replace('</tbody>', `<tr class="total"><td data-label="Store">All stores</td><td data-label="Holds" class="n">${holds(held)}</td><td data-label="A month" class="n">${esc(usd(sc.total_usd))}</td></tr></tbody>`)}
    <h3>If every item stood in one store</h3>
    <p class="hint">${sc.all_bytes === null ? `The size of all items is unknown${sc.unsized_items > 0 ? `: ${esc(num(sc.unsized_items))} ${sc.unsized_items === 1 ? 'item is' : 'items are'} not measured yet` : ''}.` : `${esc(fmtBytes(sc.all_bytes))} in all, each item once.`}</p>
    ${table('If every item stood in one store', ['Store', 'A month'], sc.if_all_in.map(x => [esc(x.name), esc(usd(x.usd))]), { numeric: [1] })}
    <h3>Prices</h3>
    ${table('Storage prices', ['Store', 'Per GB a month', 'Free', 'Read on', 'Source'], sc.prices.map(p => [
        esc(p.name),
        p.store === 'local' ? 'already paid' : esc(`$${p.usd_per_gb_month}`),
        p.free_gb ? `${esc(p.free_gb)} GB` : 'none',
        p.checked_on ? esc(p.checked_on) : '',
        p.source_url ? `<span><a class="src" href="${esc(p.source_url)}" rel="noopener noreferrer">price page</a>${p.note ? `<span class="sub">${esc(p.note)}</span>` : ''}</span>` : '',
    ]), { numeric: [1, 2] })}`;
}

/** The VOD sweep's offload mode and the uploads its last pass left waiting (ops.js offloadView), in plain words. */
const OFFLOAD_MODE = { off: 'Off', paused: 'Paused', failed: 'Last pass failed', usual: 'Usual', pressure: 'Draining', critical: 'Draining, disk critical' };
const OFFLOAD_HOST = { sooner: 'the host asks to move sooner', wait: 'the host asks to wait' };
function offloadWords(o) {
    if (!o) return { mode: 'No pass yet', why: 'the sweep has not run since Media started', waiting: 'Not known' };
    const why = { off: 'offload is off or B2 is not configured', paused: 'B2 is not answering, so the sweep skips each pass', usual: 'the usual policy', pressure: 'the disk is over its limit', critical: 'the disk is nearly full' }[o.mode] || o.mode;
    if (o.mode === 'failed') return { mode: OFFLOAD_MODE.failed, why: `the sweep's latest pass stopped with an error, so what waits is not known${o.at ? ` · ${fmtWhen(o.at)}` : ''}`, waiting: 'Not known' };
    if (!o.waiting) return { mode: OFFLOAD_MODE[o.mode] || o.mode, why, waiting: o.mode === 'off' ? 'None' : 'Not known' };
    const w = o.waiting;
    // A count the pass should have recorded but did not is named as not recorded, so the known ones are not read as all.
    const gone = new Set(w.missing || []);
    const part = (k, v, words) => (gone.has(k) ? `${words}: not recorded` : v === null ? null : `${num(v)} ${words}`);
    const parts = [
        part('back_off', w.back_off, 'after a failed upload'),
        part('rebuild', w.rebuild, 'to be rebuilt for seeking first'),
        part('host', w.host, "for the host's headroom"),
    ].filter(Boolean);
    return {
        mode: `${OFFLOAD_MODE[o.mode] || o.mode}${o.host ? ` (${OFFLOAD_HOST[o.host]})` : ''}`,
        why: `${why}${o.host ? ` · ${OFFLOAD_HOST[o.host]}` : ''}${o.at ? ` · last pass ${fmtWhen(o.at)}` : ''}`,
        waiting: w.total === null ? 'Not known' : num(w.total),
        partial: !!w.partial,
        parts: parts.length ? parts.join(' · ') : 'not known',
    };
}

// IDs are recovery handles, not a row's visible name. The native disclosure works without
// JavaScript; its text can be selected when the clipboard API is unavailable.
function opsId(label, id, extra = null) {
    if (id == null || id === '') return label;
    const line = (v) => `<code class="id">${esc(v)}</code><button type="button" data-copy-id="${esc(v)}">Copy id</button><span class="copy-result" role="status"></span>`;
    return `<span class="identity">${label}<details><summary>Details</summary>${line(id)}${extra && extra !== id ? line(extra) : ''}</details></span>`;
}
const JOB_WORDS = {
    'thumbnail.regenerate': 'Regenerate thumbnail', 'invariant.scan': 'Check object sizes', 'tiering.oversize.scan': 'Find large objects',
    'object.split': 'Split', 'object.remux': 'Remux for seeking', 'object.waveform': 'Make audio waveform', 'object.sprite': 'Make seek preview',
    'object.frames': 'Make frame sheet', 'preview.make': 'Make hover preview', 'object.cmaf': 'Make playback segments', 'object.pack': 'Pack playback segments',
    'object.startup-tier': 'Prepare startup copy', 'storage.startup.cleanup': 'Clean startup copies', 'rendition.create': 'Make playback rendition',
    'vod.finalize': 'Finish recording', 'clip.cut': 'Cut clip', 'vod.duration.reconcile': 'Measure recording duration', 'object.hash': 'Check file hash',
    'storage.orphans.scan': 'Check storage orphans', 'storage.move.cleanup': 'Clean old storage copies', 'storage.recordings.cleanup': 'Clean old recordings',
    'attachment.playback': 'Prepare attachment playback', 'sound.render': 'Render sound',
};
const jobWords = (type) => Object.hasOwn(JOB_WORDS, type) ? JOB_WORDS[type] : 'Other job';
const errorWords = (code) => typeof code === 'string' && !/^(prj|med|mjob|usr|app|zon)[_-]/i.test(code) && /^[a-z][a-z_.-]{0,79}$/i.test(code) ? code.replace(/[_.-]+/g, ' ') : 'An error';
function opsError(code, error) {
    if (!code && !error) return '';
    return `<span class="identity">${esc(code ? errorWords(code) : 'An error')}<details><summary>Error details</summary>${code ? `<code>${esc(code)}</code>` : ''}${error ? `<pre class="err">${esc(error)}</pre>` : ''}</details></span>`;
}
function namespaceWords(n) {
    const a = String(n.app_id || ''), id = String(n.namespace || '');
    if (id === a || id === 'app.' + a || id === 'app.' + a.replace(/-sandbox$/, '.sandbox')) return 'Root namespace';
    const last = id.split('.').pop();
    const known = { avatars:'Avatars', files:'Files', objects:'Objects', media:'Media', assets:'Assets', thumbnails:'Thumbnails', recordings:'Recordings' };
    return Object.hasOwn(known, last) ? known[last] : 'Namespace';
}
// Repeat observations with precisely the same recorded object/copy facts are one
// line with their count. Keep the first occurrence's order and all distinct rows.
function identicalCopies(rows) {
    const groups = new Map();
    for (const row of rows) {
        const k = JSON.stringify([row.app_id, row.object_id, row.kind, row.legacy_ref, row.provider, row.state, row.verified_at]);
        if (groups.has(k)) groups.get(k).count++;
        else groups.set(k, { ...row, count: 1 });
    }
    return [...groups.values()];
}

function renderOps({ person, report, names = null, canRecompute, recomputed = null }) {
    const r = report;
    const appName = app => siteOf(app) || names?.apps?.get(app) || { name: 'a private project' };
    const appLabel = (app, withId = true) => {
        if (!app) return '';
        const a = appName(app);
        const label = `<span class="site-label">${a.icon ? `<img src="${esc(a.icon)}" alt="" width="18" height="18">` : '<span class="project-mark" aria-hidden="true">▦</span>'}<span>${esc(a.name)}</span></span>`;
        return withId ? opsId(label, app) : label;
    };
    const fileLabel = (app, id, extra = null, vod = false) => {
        if (id === null || id === undefined || id === '') return '';
        const label = (vod ? names?.vods : names?.objects)?.get(opsKey(app, id)) || 'a private file';
        return opsId(esc(label), id, extra);
    };
    const opt = (v, label) => `<option value="${esc(v)}"${(r.scope === 'all' ? '' : r.scope) === v ? ' selected' : ''}>${esc(label)}</option>`;
    const scopeQs = r.scope === 'all' ? '' : `?app=${encodeURIComponent(r.scope)}`;
    const card = (value, label) => `<div class="card"><b>${value}</b><span>${esc(label)}</span></div>`;
    const kv = (obj) => Object.entries(obj || {}).map(([k, v]) => `${esc(k.replace(/_/g, ' '))} ${num(v)}`).join(' · ') || 'none';
    const t = r.tiering;
    const ow = offloadWords(t.offload);
    const no = t.native_objects || null;
    const big = no && no.oversize_blocked ? no.oversize_blocked : null;
    const bigWork = (w) => (w.type === 'object.split' ? `split into ${num(w.parts)} parts of about ${fmtBytes(w.part_bytes || w.target_bytes)}`
        : w.type === 'object.remux' ? 'remux first (length unknown), then split'
            : w.reason === 'parts_over_bound' ? `cannot split under the bound: ${num(w.parts)} parts of about ${fmtBytes(w.part_bytes)}`
                : w.reason === 'sound_render' ? "cannot split: a sound's render (its formats come from the sounds API)" : 'cannot split: not video or audio');
    const rc = no && no.receipts_24h ? no.receipts_24h : null;
    const receipt = (x) => `${num(x.decided)} decided (dry run) · ${num(x.applied)} applied · ${num(x.held)} held · ${num(x.refused)} refused · ${num(x.failed)} failed · ${num(x.already)} already`;
    const projection = r.projection;
    const m = r.missing;
    const body = `
  <div class="ops-report">
  <h1>Media operations</h1>
  <p class="meta"><span>Signed in as <strong${nameAttr({ subject: person.subject, username: person.username })}>${esc(person.display_name || (person.username ? '@' + person.username : 'your account'))}</strong></span><span aria-hidden="true">·</span><span>generated ${esc(fmtWhen(r.generated_at))}</span></p>
  <form class="filters" method="get" action="/me/ops" aria-label="Scope">
    <div><label for="ops-app">Tenant</label><select id="ops-app" name="app">${opt('', 'All tenants')}${r.tenants.map(a => opt(a, appName(a).name)).join('')}</select></div>
    <div class="go"><button type="submit" class="btn">Show</button></div>
  </form>
  ${recomputed ? `<p class="note" role="status">Usage recomputed for ${num(recomputed)} namespace${recomputed === '1' ? '' : 's'}.</p>` : ''}
  <div class="cols">
    ${card(num(r.jobs.failed.total), 'failed jobs')}
    ${card(m.no_good_copy.total == null ? 'Unknown' : num(m.no_good_copy.total), 'ready objects with no good copy' + (m.no_good_copy.as_of ? ` · counted ${fmtWhen(m.no_good_copy.as_of)}${m.no_good_copy.stale ? ' (last known)' : ''}` : ' · not counted yet'))}
    ${card(num(m.locations.missing_or_corrupt.length), 'missing or corrupt copies listed')}
    ${card(num(Object.values(projection.unprojected).reduce((a, b) => a + b, 0)), 'rows without an object')}
    ${card(num(t.pending_offload), 'VODs eligible to offload')}
    ${card(esc(ow.mode), 'offload mode')}
    ${card(esc(ow.waiting), 'uploads waiting')}
  </div>

  ${b2ReadsSection(r.b2_reads)}

  <section aria-labelledby="jobs-h">
    <h2 id="jobs-h">Failed jobs</h2>
    <p class="hint">Jobs by status: ${kv(r.jobs.by_status)}.</p>
    <h3>Last 7 days by type and error</h3>
    ${table('Failed jobs in the last 7 days', ['Type', 'Error code', 'Jobs'], r.jobs.failed.last_7_days.map(x => [esc(jobWords(x.type)), esc(x.error_code ? errorWords(x.error_code) : 'none'), num(x.count)]), { numeric: [2] }) || '<p class="empty">None.</p>'}
    <h3>Most recent</h3>
    ${table('Most recent failed jobs', ['Finished', 'Tenant', 'Job', 'Error', 'Attempts', 'Object'], r.jobs.failed.recent.map(j => [
        esc(fmtWhen(j.finished_at)), appLabel(j.app_id), opsId(esc(jobWords(j.type)), j.id),
        opsError(j.error_code, j.error),
        `${num(j.attempts)} of ${num(j.max_attempts)}`, fileLabel(j.app_id, j.object_id),
    ])) || '<p class="empty">None.</p>'}
  </section>

  <section aria-labelledby="usage-h">
    <h2 id="usage-h">Usage</h2>
    <p class="hint">The namespaces' usage snapshot (refreshed at complete, delete and restore, when read, and hourly). Checks always count from the rows.</p>
    ${canRecompute ? `<form method="post" action="/me/ops/recompute${scopeQs}"><button type="submit" class="btn">Recompute usage${r.scope === 'all' ? '' : ` of ${esc(appName(r.scope).name)}`} now</button></form>` : '<p class="hint">Recomputing needs the staff capability <code>staff.site.configure</code>.</p>'}
    ${table('Namespaces', ['Tenant', 'Namespace', 'Quota', 'Used', 'Reserved', 'Snapshot'], r.namespaces.map(n => [
        appLabel(n.app_id), opsId(esc(namespaceWords(n)), n.namespace),
        `${n.quota.bytes ? esc(fmtBytes(n.quota.bytes)) : 'no byte limit'}${n.quota.objects ? ` · ${num(n.quota.objects)} objects` : ''}`,
        `${esc(fmtBytes(n.usage.used_bytes))} · ${num(n.usage.used_objects)}`, `${esc(fmtBytes(n.usage.reserved_bytes))} · ${num(n.usage.reserved_objects)}`,
        esc(fmtWhen(n.usage.reconciled_at) || 'never'),
    ])) || '<p class="empty">No namespaces.</p>'}
  </section>

  <section aria-labelledby="missing-h">
    <h2 id="missing-h">Missing media</h2>
    <p class="hint">${esc(m.note)}</p>
    <p>Quarantined VODs: ${kv(m.vods_quarantined)}. Verification: ${kv(m.verification.statuses)}${m.verification.last_run ? `; last run ${esc(fmtWhen(m.verification.last_run.finished_at))}, ${num(m.verification.last_run.objects_checked)} checked, ${num(m.verification.last_run.no_good_copy)} with no good copy` : '; no run yet'}.</p>
    <h3>No good copy</h3>
    ${table('Ready objects with no good copy', ['Object', 'Tenant', 'Kind', 'Size', 'Last verification'], m.no_good_copy.objects.map(o => [
        fileLabel(o.app_id, o.id, o.legacy_ref), appLabel(o.app_id), esc(KIND_LABEL[o.kind] || 'Other file'), esc(fmtBytes(o.size_bytes)),
        o.last_verification ? `${esc(o.last_verification.status)} ${esc(fmtWhen(o.last_verification.at))}` : 'never',
    ]), { numeric: [3] }) || '<p class="empty">None.</p>'}
    <h3>Missing or corrupt copies</h3>
    ${table('Copies recorded missing or corrupt', ['Object', 'Tenant', 'Kind', 'Provider', 'State', 'Checked', 'Copies'], identicalCopies(m.locations.missing_or_corrupt).map(l => [
        fileLabel(l.app_id, l.object_id, l.legacy_ref), appLabel(l.app_id), esc(KIND_LABEL[l.kind] || 'Other file'), esc(l.provider), esc(l.state), esc(fmtWhen(l.verified_at)), num(l.count),
    ]), { numeric: [6] }) || '<p class="empty">None.</p>'}
    <h3>Not rebuilt for seeking</h3>
    <p class="hint">Two rebuilds did not check out, so the file stays as it is. It plays, but seeking waits.</p>
    ${!m.layout_left ? '<p class="empty">Not known.</p>' : table('Recordings not rebuilt for seeking', ['VOD', 'Tenant', 'Size', 'Tries', 'Why'], m.layout_left.vods.map(v => [
        fileLabel(v.app_id, v.id, null, true), appLabel(v.app_id), esc(fmtBytes(v.file_size)), num(v.tries), opsError(null, v.error),
    ]), { numeric: [2, 3] }) || '<p class="empty">None.</p>'}
    <h3>Copies by provider and state</h3>
    ${table('Copies by provider and state', ['Provider', 'State', 'Copies'], m.locations.by_provider_state.map(x => [esc(x.provider), esc(x.state), num(x.count)]), { numeric: [2] }) || '<p class="empty">None.</p>'}
  </section>

  <section aria-labelledby="projection-h">
    <h2 id="projection-h">Projection</h2>
    <p class="hint">${esc(projection.note)}</p>
    <dl class="facts">
      <dt>Rows without an object</dt><dd>${kv(projection.unprojected)}</dd>
      <dt>Owner subject unresolved</dt><dd>${num(projection.owner_subject.missing)}${projection.owner_subject.by_app.length ? ` (${projection.owner_subject.by_app.map(a => `${esc(appName(a.app_id).name)} ${num(a.count)}`).join(', ')})` : ''}</dd>
      <dt>Upload reservations seeded</dt><dd>${projection.namespace_reservations_seeded ? 'yes' : 'no'}</dd>
    </dl>
  </section>

  <section aria-labelledby="tiering-h">
    <h2 id="tiering-h">Tiering</h2>
    <p class="hint">${esc(t.note)}</p>
    <dl class="facts">
      <dt>Providers</dt><dd>B2 ${t.providers.b2 ? 'configured' : 'not configured'} · R2 ${t.providers.r2 ? 'configured' : 'not configured'}</dd>
      <dt>Policy</dt><dd>offload ${t.policy.enabled ? 'on' : 'off'} (age ${esc(t.policy.min_age_days)} d, at most ${esc(t.policy.max_views_for_cold)} views, idle ${esc(t.policy.min_last_access_days)} d) · R2 ${t.policy.r2_enabled ? 'on' : 'off'}</dd>
      <dt>Sweep</dt><dd>${t.sweep.running ? 'running' : 'idle'}${t.sweep.stalled ? ` · <strong>stalled</strong> (${num(t.sweep.stalled_passes)} passes)` : ''}; last ${esc(fmtWhen(t.sweep.last_run_at) || 'not in this process')}${t.sweep.next_run_at ? `; next ${esc(fmtWhen(t.sweep.next_run_at))}` : ''}${t.sweep.last_result ? `; moved ${num(t.sweep.last_result.migrated)} to B2, ${num(t.sweep.last_result.promoted)} to R2, ${num(t.sweep.last_result.demoted)} back, ${num(t.sweep.last_result.errors)} errors` : ''}</dd>
      <dt>Eligible to offload</dt><dd>${num(t.pending_offload)} VODs</dd>
      <dt>Offload mode</dt><dd>${esc(ow.mode)}: ${esc(ow.why)}</dd>
      <dt>Uploads waiting</dt><dd>${esc(ow.waiting)}${ow.partial ? ` (the last pass did not record every count): ${esc(ow.parts)}` : ow.waiting === 'Not known' || ow.waiting === 'None' ? '' : `: ${esc(ow.parts)}`}</dd>
      <dt>R2 decisions, 24 h</dt><dd>promote: ${kv(t.decisions_24h.promote)} · demote: ${kv(t.decisions_24h.demote)}</dd>
    </dl>
    ${table('VODs by provider', ['Provider', 'VODs', 'Bytes'], Object.entries(t.vods).map(([p, v]) => [esc(p), num(v.count), esc(fmtBytes(v.bytes))]), { numeric: [1, 2] })}
    ${table('Objects by canonical copy', ['Origin', 'Canonical copy', 'Objects', 'Bytes'], t.objects.map(o => [esc(o.origin), esc(o.canonical_provider), num(o.count), esc(fmtBytes(o.bytes))]), { numeric: [2, 3] })}
    ${t.store_costs ? storeCostsHtml(t.store_costs) : ''}
    <h3>Recent refused or failed moves</h3>
    ${table('Recent refused or failed tier moves', ['When', 'Tenant', 'VOD', 'Move', 'Outcome', 'Why'], t.recent_problems.map(d => [
        esc(fmtWhen(d.decided_at)), appLabel(d.app_id), d.object_id ? fileLabel(d.app_id, d.object_id, d.vod_id) : fileLabel(d.app_id, d.vod_id, null, true), `${esc(d.action)} ${esc(d.from_provider || '')} to ${esc(d.to_provider || '')}`, esc(d.outcome), opsError(null, d.error || d.reason),
    ])) || '<p class="empty">None.</p>'}
    ${no ? `<h3>Native objects</h3>
    <dl class="facts">
      <dt>Activation gate</dt><dd>${no.gate.active ? '<strong>on</strong>: the sweep moves objects' : 'off: dry runs only'} (${esc(no.gate.source)})</dd>
      <dt>Policy</dt><dd>promote at ${num(no.policy.promoteMinUniqueViewers7d)} unique viewers in 7 days, viewed within ${esc(no.policy.promoteRecentAccessDays)} d, ${Number(no.policy.promoteMinDaysViewed) > 1 ? `on ${esc(no.policy.promoteMinDaysViewed)} of 7 days, ` : ''}${Number(no.policy.promoteMinOriginMisses7d) > 0 ? `${num(no.policy.promoteMinOriginMisses7d)} reads without R2 in 7 days, ` : ''}${Number(no.policy.promoteMinOriginUsd7d) > 0 ? `$${esc(no.policy.promoteMinOriginUsd7d)} origin cost in 7 days, ` : ''}${no.policy.promoteScoreByOriginCost === true ? `ranked by measured origin cost${no.policy.promoteRequireOriginSavings === true ? ' (only where it saves more than the R2 copy costs)' : ''}, ` : ''}${esc(no.policy.promoteMinSizeMb)} to ${esc(no.policy.promoteMaxSizeMb)} MB · demote after ${esc(no.policy.demoteIdleDays)} idle days</dd>
      <dt>In R2</dt><dd>${num(no.r2_copies.count)} objects, ${esc(fmtBytes(no.r2_copies.bytes))} · eligible to promote now: ${num(no.eligible_to_promote)}</dd>
      ${big ? `<dt>Too big to promote</dt><dd>${big.count ? `<strong>${num(big.count)} objects</strong>, ${esc(fmtBytes(big.bytes))}` : 'none'}: in demand but over ${esc(no.policy.promoteMaxSizeMb)} MB${big.count ? ` · split: ${num(big.by_work['object.split'])} · remux first: ${num(big.by_work['object.remux'])} · cannot split: ${num(big.by_work.none)}` : ''}</dd>` : ''}
      <dt>Decisions, 24 h</dt><dd>promote: ${kv(no.decisions_24h.promote)} · demote: ${kv(no.decisions_24h.demote)}</dd>
      ${rc ? `<dt>Receipts, 24 h</dt><dd>promote: ${receipt(rc.promote)} · demote: ${receipt(rc.demote)}</dd>
      <dt>Failed, in cooldown</dt><dd>${rc.backoff.promote + rc.backoff.demote ? `${num(rc.backoff.promote)} promotions, ${num(rc.backoff.demote)} demotions failed within ${num(rc.backoff.hours)} h` : 'none'}${no.sweep.last_result ? ` · the last sweep held back ${num(no.sweep.last_result.skipped_backoff)} it had selected` : ''}</dd>` : ''}
      <dt>Reads without R2, 7 days</dt><dd>${originLine(no.origin_7d)}</dd>
    </dl>
    ${big && big.objects.length ? table('Objects too big to promote', ['Tenant', 'Object', 'Size', 'Viewers, 7 days', 'Work needed', 'Job'], big.objects.map(o => [
        appLabel(o.app_id), fileLabel(o.app_id, o.object_id), esc(fmtBytes(o.size_bytes)), num(o.unique_viewers_7d), esc(bigWork(o.work)),
        o.job ? `${esc(o.job.type === 'object.split' ? 'split' : jobWords(o.job.type))} ${esc(o.job.status)}` : 'none yet',
    ]), { numeric: [2, 3] }) : ''}
    ${rc && rc.backoff.objects.length ? `<p class="hint">Recent failed moves still in their cooldown. The sweep retries one after that only if it still selects it.</p>
    ${table('Recent failed moves in cooldown', ['Tenant', 'Object', 'Action', 'Failed', 'Cooldown ends', 'Why'], rc.backoff.objects.map(o => [
        appLabel(o.app_id), fileLabel(o.app_id, o.object_id), esc(o.action), esc(fmtWhen(o.failed_at)), esc(fmtWhen(o.retry_after) || ''), opsError(null, o.error),
    ]))}` : ''}
    ${no.origin_7d && no.origin_7d.objects.length ? '<p class="hint">Reads a local or B2 copy served, and what they cost at list price. Pick the two origin thresholds from these figures before you turn them on.</p>' : ''}
    ${no.origin_7d ? table('Objects read most without the R2 copy, last 7 days', ['Object', 'Tenant', 'Kind', 'Size', 'Reads', 'From origin', 'Cost'], no.origin_7d.objects.map(o => [
        fileLabel(o.app_id, o.object_id), appLabel(o.app_id), esc(KIND_LABEL[o.kind] || 'Other file'), esc(fmtBytes(o.size_bytes)), num(o.misses), esc(fmtBytes(o.bytes)), esc(fmtUsd(o.usd)),
    ]), { numeric: [3, 4, 5, 6] }) : ''}
    ${table('Recent native object tier decisions', ['When', 'Tenant', 'Object', 'Action', 'Outcome', 'Why'], no.recent.map(d => [
        esc(fmtWhen(d.decided_at)), appLabel(d.app_id), fileLabel(d.app_id, d.object_id), esc(d.action), esc(d.outcome.replace('_', ' ')), opsError(null, d.error || d.reason),
    ])) || '<p class="empty">None.</p>'}` : ''}
  </section>

  <p class="hint">JSON: <a href="/api/v2/me/ops${scopeQs}">/api/v2/me/ops</a>.</p>
  </div>`;
    return doc({ title: 'Media operations', description: 'Operator views of OpenVibe.Media: failed jobs, usage, missing media, projection and tiering.', body, script: true });
}

module.exports = {
    renderSignIn, renderForbidden, renderDrill, renderFailed, renderExplorer, renderDetail, renderOps,
    fmtBytes, fmtWhen, displayName, CLIENT_SOURCE, CLIENT_VERSION,
};
