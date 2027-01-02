'use strict';
/**
 * Media's own watch pages in OpenVibe.Search (roadmap WS-O task 10; Contracts 0.45.0
 * media.index_document.upserted|deleted): one document per VOD or clip whose canonical page is here
 * (/v/<id>, /c/<id>): exactly the pages the sitemap lists (./crawl.js WATCH_WHERE, pages.watchIndexable,
 * no sandbox tenant). Live's VODs and clips are not among them: their canonical pages are Live's, and
 * Live sends their documents (live.index_document type vod and clip).
 *
 *   sync()  every 10 minutes: every such page, sent when it changed, and a tombstone for each page sent
 *           before that no longer qualifies (deleted, private, unplayable, quarantined)
 *
 * search_doc_pushes keeps a hash and the revision, which grows by one with every document or tombstone;
 * the event is queued in the transaction that records the push. Off while the outbox is off.
 */
const crypto = require('crypto');
const config = require('../config');
const db = require('../db/database');
const events = require('../events');
const crawl = require('./crawl');
const pages = require('./pages');

const SYNC_MS = 10 * 60 * 1000;
const stats = { sent: 0, tombstones: 0, unchanged: 0, lastError: null, lastSyncAt: null };
let timer = null;


const iso = (v) => {
    if (!v) return null;
    const d = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(String(v)) ? `${String(v).replace(' ', 'T')}Z` : v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const hashOf = (doc) => crypto.createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 32);

function documentFor(kind, row) {
    const doc = {
        owner: 'media', type: kind, id: String(row.id), deleted: false, visibility: 'public',
        canonical_url: `${config.publicUrl}/${kind === 'vod' ? 'v' : 'c'}/${row.id}`,
        title: clean(row.title, 500) || (kind === 'vod' ? 'Video' : 'Clip'),
        summary: clean(row.description, 4000) || `A ${kind === 'vod' ? 'video' : 'clip'} on OpenVibe.Media.`,
        facets: { app: String(row.app_id).slice(0, 200), duration_seconds: Math.round(Number(row.duration_seconds) || 0) },
        authorship: 'human', publication_state: 'published', published_at: iso(row.created_at),
        indexability: { decision: 'index' },
    };
    const body = clean(row.description, 40000);
    if (body) doc.body = body;
    return doc;
}

/** The page's document as the row is now, or null when it does not qualify (gone, private, unplayable, sandbox). */
async function currentDoc(kind, id) {
    const table = kind === 'vod' ? 'vods' : 'clips';
    const cols = `id, app_id, title, description, duration_seconds, visibility, is_public, ${kind === 'clip' ? 'auto_generated, ' : ''}created_at`;
    const row = await db.get(`SELECT ${cols} FROM ${table} WHERE id = ? AND ${crawl.WATCH_WHERE[kind]}`, [Number(id)]);
    if (!row || (await crawl.sandboxApps()).has(row.app_id) || !pages.watchIndexable(kind, row)) return null;
    return documentFor(kind, row);
}

/**
 * Send one document or tombstone when it changed. → 'sent' | 'tombstone' | 'unchanged'
 *
 * `hint` (the periodic sync's batch copy) only skips the unchanged pages cheaply. Anything sent is decided under a
 * lock on the page, from its row read inside that lock: two sends at once take turns, the revision only grows, and a
 * send that read the row before it was made private or deleted can never follow that change's tombstone.
 */
async function send(kind, id, hint, now) {
    const d = db.getDb();
    const PREV = 'SELECT hash, revision, deleted FROM search_doc_pushes WHERE kind = ? AND media_id = ?';
    if (hint !== undefined) {
        const prev = await d.prepare(PREV).get(kind, id);
        if (hint ? (prev && prev.hash === hashOf(hint)) : (!prev || prev.deleted)) { stats.unchanged++; return 'unchanged'; }
    }
    const sid = String(id);
    const out = await d.tx(async () => {
        await d.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(`media.search_doc:${kind}:${sid}`);
        const prev = await d.prepare(`${PREV} FOR UPDATE`).get(kind, id);
        const doc = await currentDoc(kind, id);
        if (!doc && (!prev || prev.deleted)) return 'unchanged';
        const hash = doc ? hashOf(doc) : 'deleted';
        if (prev && prev.hash === hash) return 'unchanged';
        const revision = (prev ? Number(prev.revision) : 0) + 1;
        if (doc) await events.recordIndexDocument('media.index_document.upserted', { type: kind, id: sid, revision }, { ...doc, revision, updated_at: new Date(now).toISOString() });
        else await events.recordIndexDocument('media.index_document.deleted', { type: kind, id: sid, revision }, { type: kind, id: sid, revision });
        await d.prepare(`INSERT INTO search_doc_pushes (kind, media_id, hash, revision, deleted, pushed_at) VALUES (?, ?, ?, ?, ?, ov_now())
                   ON CONFLICT(kind, media_id) DO UPDATE SET hash = excluded.hash, revision = excluded.revision, deleted = excluded.deleted, pushed_at = excluded.pushed_at`)
            .run(kind, id, hash, revision, doc ? 0 : 1);
        return doc ? 'sent' : 'tombstone';
    });
    stats[out === 'sent' ? 'sent' : out === 'tombstone' ? 'tombstones' : 'unchanged']++;
    return out;
}

async function sync({ now = Date.now() } = {}) {
    if (!(await events.status()).enabled) return 0;
    const sandbox = await crawl.sandboxApps();
    let n = 0;
    for (const kind of ['vod', 'clip']) {
        const table = kind === 'vod' ? 'vods' : 'clips';
        const rows = (await db.all(`SELECT id, app_id, title, description, duration_seconds, visibility, is_public, ${kind === 'clip' ? 'auto_generated, ' : ''}created_at
            FROM ${table} WHERE ${crawl.WATCH_WHERE[kind]}`)).filter((r) => !sandbox.has(r.app_id) && pages.watchIndexable(kind, r));
        const seen = new Set();
        for (const r of rows) {
            seen.add(r.id);
            try { await send(kind, r.id, documentFor(kind, r), now); n++; } catch (err) { stats.lastError = err.message; }
        }
        for (const p of await db.all('SELECT media_id FROM search_doc_pushes WHERE kind = ? AND deleted = 0', [kind])) {
            if (!seen.has(p.media_id)) { try { await send(kind, p.media_id, null, now); } catch (err) { stats.lastError = err.message; } }
        }
    }
    stats.lastSyncAt = new Date(now).toISOString();
    return n;
}

/**
 * Bring one page in line at once (a share audience change, a visibility change or a delete through the API): send
 * its new document while it is still an indexable Everyone page, otherwise a tombstone. No-op while the outbox is off.
 */
async function syncOne(kind, id, { now = Date.now() } = {}) {
    if (!(await events.status()).enabled) return 'off';
    if (!['vod', 'clip'].includes(kind)) return 'ignored';
    return await send(kind, id, undefined, now);
}

/**
 * syncOne for each id, right after a route changed or deleted the rows, and never throws: the change itself is done,
 * and a page left out here is still caught by the next sync. Call it once the change committed.
 */
async function syncNow(kind, ids) {
    for (const id of [].concat(ids)) {
        try { await syncOne(kind, id); } catch (err) { stats.lastError = err.message; console.warn(`[Search] ${kind} ${id} not synced now:`, err.message); }
    }
}

async function start() {
    if (timer || !(await events.status()).enabled || process.env.MEDIA_SEARCH_DOCUMENTS === 'off') return false;
    const run = async () => { try { await sync(); } catch (err) { stats.lastError = err.message; } };
    const first = setTimeout(run, 60 * 1000);
    if (first.unref) first.unref();
    timer = setInterval(run, SYNC_MS);
    if (timer.unref) timer.unref();
    return true;
}

function stop() { if (timer) clearInterval(timer); timer = null; }
function status() { return { ...stats }; }

module.exports = { start, stop, sync, syncOne, syncNow, documentFor, status };
