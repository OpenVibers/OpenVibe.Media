'use strict';

/**
 * Durable transcript indexing (media brain item 169, §4): Search holds exactly the transcripts anyone can read
 * without a link. A successful anonymous read whose every part is shared with Everyone (doc.audience 'public', from
 * service.get) sends one plain-text Search document (owner media, type transcript, id = the canonical object id)
 * through Media's media.index_document.upserted event. A link-only (unlisted), people, private, hidden or deleted
 * transcript is never sent; one that was sent and stopped being public gets a media.index_document.deleted
 * tombstone (on its next read, on any object visibility change, and on the 10-minute sweep).
 *
 * transcript_index_pushes keeps the hash, the monotonic revision and whether the last send was a tombstone, per
 * object. Each send locks that row, asks the transcript service again (service.indexAudience: the current
 * anonymous decision, no words read) and only then computes the next revision and queues the event in the same
 * transaction: two reads at once send one document, and a share change between the read and the write is seen.
 * Failures are the caller's to swallow: indexing must never break a transcript read; a failed recheck sends nothing.
 */
const crypto = require('node:crypto');
const { validate } = require('openvibe-contracts');

const OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const LANGUAGE = /^[a-zA-Z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const MAX_BODY = 40000;
const MAX_SUMMARY = 400;

function clean(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

function textOf(doc) {
    if (doc && typeof doc.text === 'string' && clean(doc.text)) return clean(doc.text);
    const segments = doc && Array.isArray(doc.segments) ? doc.segments.slice(0, 5000) : [];
    return clean(segments.map((s) => (s && typeof s.text === 'string' ? s.text : '')).join(' '));
}

/** Build the Search index document for a public transcript, or null when there are no words. */
function transcriptDocument(objectId, doc, { publicUrl, now = Date.now() } = {}) {
    if (!OBJECT_ID.test(String(objectId || '')) || !doc || typeof doc !== 'object') return null;
    const text = textOf(doc);
    if (!text) return null;
    const base = String(publicUrl || '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/.test(base)) return null;
    const language = typeof doc.language === 'string' && LANGUAGE.test(doc.language) ? doc.language : null;
    const out = {
        owner: 'media', type: 'transcript', id: objectId, deleted: false,
        visibility: 'public', publication_state: 'published',
        canonical_url: `${base}/api/v1/transcripts/${objectId}`,
        title: language ? `Transcript (${language})` : 'Transcript',
        summary: text.slice(0, MAX_SUMMARY),
        body: text.slice(0, MAX_BODY),
        facets: {
            app: String(doc.app_id || '').slice(0, 200),
            duration_seconds: Math.max(0, Math.round(Number(doc.duration_ms) / 1000) || 0),
        },
        updated_at: new Date(now).toISOString(),
        indexability: { decision: 'index' },
    };
    if (language) out.language = language;
    return out;
}

const ROLLBACK = Symbol('nothing to write');
const SWEEP_MS = 10 * 60 * 1000;
// generation grows with every schedule() (an object visibility change or deletion committed).
const state = { service: null, timer: null, running: null, again: false, generation: 0,
    stats: { checked: 0, retracted: 0, failed: 0, lastError: null, lastSweepAt: null } };

/**
 * Run fn(prev) inside one transaction holding transcript_index_pushes' row for objectId: a missing row is created as
 * a placeholder first, so a second sender for the same object waits for the first to commit and then sees its row.
 * fn returns { write: { hash, revision, deleted, event: [type, subject, payload] }, result } or { result } (nothing
 * written: the transaction rolls back, a placeholder with it).
 */
async function withPushRow(d, objectId, now, fn) {
    let result;
    try {
        await d.tx(async () => {
            await d.prepare(`INSERT INTO transcript_index_pushes (object_id, hash, revision, deleted, pushed_at) VALUES (?, '', 0, 1, ?)
                ON CONFLICT (object_id) DO NOTHING`).run(objectId, new Date(now).toISOString());
            const row = await d.prepare('SELECT hash, revision, deleted FROM transcript_index_pushes WHERE object_id = ? FOR UPDATE').get(objectId);
            const prev = row && Number(row.revision) > 0 ? { hash: row.hash, revision: Number(row.revision), deleted: Number(row.deleted) === 1 } : null;
            const step = await fn(prev);
            result = step.result;
            if (!step.write) throw ROLLBACK;
            const [type, subject, payload] = step.write.event;
            const env = await step.events.recordIndexDocument(type, subject, payload);
            if (!env) { result = { indexed: false, reason: 'not_recorded' }; throw ROLLBACK; }
            await d.prepare('UPDATE transcript_index_pushes SET hash = ?, revision = ?, deleted = ?, pushed_at = ? WHERE object_id = ?')
                .run(step.write.hash, step.write.revision, step.write.deleted ? 1 : 0, new Date(now).toISOString(), objectId);
        });
    } catch (err) {
        if (err !== ROLLBACK) throw err;
    }
    return result;
}

const deps = (db, events) => ({ database: db || require('../db/database'), outboxEvents: events || require('../events') });

async function outboxOn(outboxEvents) {
    const status = typeof outboxEvents.status === 'function' ? await outboxEvents.status() : { enabled: true };
    return !!(status && status.enabled);
}

/** A tombstone step for a row Search holds (null when Search holds nothing for it). */
function tombstone(objectId, prev, outboxEvents, reason) {
    if (!prev || prev.deleted) return null;
    const revision = prev.revision + 1;
    return {
        events: outboxEvents,
        write: { hash: 'deleted', revision, deleted: true,
            event: ['media.index_document.deleted', { type: 'transcript', id: objectId, revision }, { type: 'transcript', id: objectId, revision }] },
        result: { indexed: false, reason, retracted: true, revision },
    };
}

/**
 * Send the public transcript document when anonymous access proved it shared with Everyone and its words changed;
 * a transcript read anonymously through its link only (or no longer public when rechecked) is not sent, and a
 * document Search already holds for it is tombstoned. recheck() → the service's current indexAudience(objectId);
 * without one nothing is sent.
 * → { indexed, reason?, revision?, hash?, retracted? }
 */
async function indexTranscript({
    objectId, doc, actor = null, recheck = null, now = Date.now(), publicUrl = null,
    db = null, events = null,
} = {}) {
    if (!OBJECT_ID.test(String(objectId || ''))) return { indexed: false, reason: 'invalid_object' };
    if (!actor || actor.type !== 'anonymous') return { indexed: false, reason: 'not_public_read' };
    if (!doc || doc.audience !== 'public') {
        return await retractTranscript({ objectId, recheck, now, db, events, reason: 'not_public' });
    }
    if (typeof recheck !== 'function') return { indexed: false, reason: 'not_rechecked' };
    const { database, outboxEvents } = deps(db, events);
    const config = require('../config');
    const built = transcriptDocument(objectId, doc, { publicUrl: publicUrl || config.publicUrl, now });
    if (!built) return { indexed: false, reason: 'empty' };
    if (!await outboxOn(outboxEvents)) return { indexed: false, reason: 'disabled' };
    const hash = crypto.createHash('sha256').update(JSON.stringify({ ...built, updated_at: null })).digest('hex').slice(0, 32);
    const d = database.getDb();
    const generation = state.generation;
    const out = await withPushRow(d, objectId, now, async (prev) => {
        // Changed while it waited: the share may have become link-only, people or private since the read.
        const audience = await recheck();
        if (audience !== 'public') return tombstone(objectId, prev, outboxEvents, 'not_public') || { result: { indexed: false, reason: 'not_public' } };
        if (prev && !prev.deleted && prev.hash === hash) return { result: { indexed: false, reason: 'unchanged' } };
        const revision = (prev ? prev.revision : 0) + 1;
        const document = { ...built, revision };
        const v = validate('search.index-document@1', document);
        if (!v || v.valid === false) return { result: { indexed: false, reason: 'invalid_document' } };
        return {
            events: outboxEvents,
            write: { hash, revision, deleted: false,
                event: ['media.index_document.upserted', { type: 'transcript', id: objectId, revision }, document] },
            result: { indexed: true, reason: 'sent', revision, hash },
        };
    });
    // A visibility change committed while this send was open: the sweep it started could not see this row yet, so
    // this object is asked once more now that it is committed.
    if (out && out.indexed && state.generation !== generation) {
        const again = await retractTranscript({ objectId, recheck, now, db, events, reason: 'not_public' });
        if (again && again.retracted) return { ...out, retracted: true, retractedRevision: again.revision };
    }
    return out;
}

/**
 * Tombstone the transcript document Search holds for objectId when recheck() (service.indexAudience) confirms it is
 * no longer public ('none', 'link', 'people', 'private'). Nothing held, still public, no recheck, or a failed
 * recheck (thrown, an error is never "gone") sends nothing.
 */
async function retractTranscript({ objectId, recheck = null, now = Date.now(), db = null, events = null, reason = 'not_public' } = {}) {
    if (!OBJECT_ID.test(String(objectId || ''))) return { indexed: false, reason: 'invalid_object' };
    const { database, outboxEvents } = deps(db, events);
    const d = database.getDb();
    const held = await d.prepare('SELECT deleted FROM transcript_index_pushes WHERE object_id = ? AND revision > 0').get(objectId);
    if (!held || Number(held.deleted) === 1) return { indexed: false, reason };
    if (typeof recheck !== 'function') return { indexed: false, reason: 'not_rechecked' };
    if (!await outboxOn(outboxEvents)) return { indexed: false, reason: 'disabled' };
    return await withPushRow(d, objectId, now, async (prev) => {
        const audience = await recheck();
        if (audience === 'public') return { result: { indexed: false, reason: 'still_public' } };
        return tombstone(objectId, prev, outboxEvents, reason) || { result: { indexed: false, reason } };
    });
}

// ── The sweep: every transcript Search holds is asked again ─────────────────────────────────────────────────────

/** Recheck every transcript Search holds and tombstone each that is no longer public. → how many were tombstoned */
async function sweep({ service = state.service, now = Date.now(), db = null, events = null } = {}) {
    if (!service || typeof service.indexAudience !== 'function') return 0;
    const { database, outboxEvents } = deps(db, events);
    if (!await outboxOn(outboxEvents)) return 0;
    const rows = await database.getDb().prepare('SELECT object_id FROM transcript_index_pushes WHERE deleted = 0 AND revision > 0 ORDER BY object_id').all();
    let n = 0;
    for (const r of rows) {
        state.stats.checked++;
        try {
            const out = await retractTranscript({ objectId: r.object_id, recheck: () => service.indexAudience(r.object_id), now, db, events, reason: 'swept' });
            if (out && out.retracted) { n++; state.stats.retracted++; }
        } catch (err) { state.stats.failed++; state.stats.lastError = err.message; }
    }
    state.stats.lastSweepAt = new Date(now).toISOString();
    return n;
}

/**
 * Sweep soon (an object's visibility changed or it was deleted: events.recordObjectChanges). Coalesced: one sweep
 * runs at a time and one more follows when asked during it. Does nothing until start() registered the service.
 */
function schedule() {
    state.generation++;
    if (!state.service) return false;
    if (state.running) { state.again = true; return true; }
    state.running = (async () => {
        try {
            do {
                state.again = false;
                try { await sweep(); } catch (err) { state.stats.lastError = err.message; }
            } while (state.again);
        } finally { state.running = null; }
    })();
    return true;
}

/** Register the transcript service and sweep every 10 minutes (server/index.js). Off with MEDIA_TRANSCRIPT_INDEX=off. */
function start({ service } = {}) {
    if (state.timer || !service || process.env.MEDIA_TRANSCRIPT_INDEX === 'off') return false;
    state.service = service;
    state.timer = setInterval(() => { schedule(); }, SWEEP_MS);
    if (state.timer.unref) state.timer.unref();
    return true;
}

function stop() { if (state.timer) clearInterval(state.timer); state.timer = null; state.service = null; }
/** Resolves when the sweep schedule() started (if any) has finished. */
function settled() { return state.running || Promise.resolve(); }
function status() { return { ...state.stats }; }

module.exports = { transcriptDocument, indexTranscript, retractTranscript, sweep, schedule, settled, start, stop, status, MAX_BODY, MAX_SUMMARY };
