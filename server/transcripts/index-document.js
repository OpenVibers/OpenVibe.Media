'use strict';

/**
 * Durable transcript indexing (media brain item 169, §4): a successful anonymous read of a public
 * Media transcript is proof the transcript is public — the first such read sends one plain-text
 * Search document (owner media, type transcript, id = the canonical object id) through Media's
 * existing media.index_document.upserted event. The transcript stays in OpenVibe.Search after the
 * source transcript goes away; no new tracking, no private object, never fake words.
 *
 * transcript_index_pushes keeps the hash and monotonic revision per object, so an unchanged
 * transcript sends nothing and a changed one bumps the revision once. Failures are the caller's to
 * swallow: indexing must never break a transcript read.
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

/**
 * Send the public transcript document when anonymous access proved it public and its words changed.
 * → { indexed, reason?, revision?, hash? }
 */
async function indexTranscript({
    objectId, doc, actor = null, now = Date.now(), publicUrl = null,
    db = null, events = null,
} = {}) {
    if (!OBJECT_ID.test(String(objectId || ''))) return { indexed: false, reason: 'invalid_object' };
    if (!actor || actor.type !== 'anonymous') return { indexed: false, reason: 'not_public_read' };
    const database = db || require('../db/database');
    const outboxEvents = events || require('../events');
    const config = require('../config');
    const built = transcriptDocument(objectId, doc, { publicUrl: publicUrl || config.publicUrl, now });
    if (!built) return { indexed: false, reason: 'empty' };
    const status = typeof outboxEvents.status === 'function' ? await outboxEvents.status() : { enabled: true };
    if (!status || !status.enabled) return { indexed: false, reason: 'disabled' };
    const hash = crypto.createHash('sha256').update(JSON.stringify({ ...built, updated_at: null })).digest('hex').slice(0, 32);
    const d = database.getDb();
    const prev = await d.prepare('SELECT hash, revision FROM transcript_index_pushes WHERE object_id = ?').get(objectId);
    if (prev && prev.hash === hash) return { indexed: false, reason: 'unchanged' };
    const revision = (prev ? Number(prev.revision) || 0 : 0) + 1;
    const document = { ...built, revision };
    const v = validate('search.index-document@1', document);
    if (!v || v.valid === false) return { indexed: false, reason: 'invalid_document' };
    let sent = false;
    await d.tx(async () => {
        const env = await outboxEvents.recordIndexDocument('media.index_document.upserted', { type: 'transcript', id: objectId, revision }, document);
        if (!env) return;
        await d.prepare(`INSERT INTO transcript_index_pushes (object_id, hash, revision, pushed_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (object_id) DO UPDATE SET hash = excluded.hash, revision = excluded.revision, pushed_at = excluded.pushed_at`)
            .run(objectId, hash, revision, new Date(now).toISOString());
        sent = true;
    });
    if (!sent) return { indexed: false, reason: 'not_recorded' };
    return { indexed: true, reason: 'sent', revision, hash };
}

module.exports = { transcriptDocument, indexTranscript, MAX_BODY, MAX_SUMMARY };
