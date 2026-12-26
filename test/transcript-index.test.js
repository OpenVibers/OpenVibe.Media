'use strict';
/**
 * Durable transcript indexing (media brain item 169): public anonymous transcript reads send one
 * search.index-document@1 transcript document per changed transcript (hash/revision deduped, never
 * private, never breaks the read).
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const contracts = require('openvibe-contracts');
const { transcriptDocument, indexTranscript, MAX_BODY } = require('../server/transcripts/index-document');
const { createRoutes } = require('../server/transcripts/routes');

const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const doc = {
    object_id: OBJECT, app_id: 'live', kind: 'vod', duration_ms: 125000, language: 'en',
    text: 'Hello from the coast. The tide is coming in.', segments: [], sound_events: [],
};

function fakes() {
    const rows = new Map();
    const d = {
        prepare(sql) {
            if (/^SELECT/i.test(sql)) return { get: async (id) => rows.get(id) || null };
            if (/^INSERT/i.test(sql)) return { run: async (id, hash, revision, at) => { rows.set(id, { hash, revision, at }); return { changes: 1 }; } };
            throw new Error(`unexpected sql ${sql}`);
        },
        async tx(fn) { return await fn(); },
    };
    const calls = [];
    let enabled = true, record = true;
    const events = {
        status: async () => ({ enabled }),
        async recordIndexDocument(eventType, subject, payload) {
            calls.push({ eventType, subject, payload });
            return record ? { event_id: 'evt_1' } : null;
        },
    };
    return { rows, db: { getDb: () => d }, events, calls, setEnabled: (v) => { enabled = v; }, setRecord: (v) => { record = v; } };
}

(async () => {
    // The builder: contract-valid document, bounded body/summary, language/facets, empty => null.
    const built = transcriptDocument(OBJECT, doc, { publicUrl: 'https://openvibe.media/', now: Date.UTC(2026, 11, 19, 16, 0, 0) });
    assert.equal(built.owner, 'media');
    assert.equal(built.type, 'transcript');
    assert.equal(built.id, OBJECT);
    assert.equal(built.visibility, 'public');
    assert.equal(built.canonical_url, `https://openvibe.media/api/v1/transcripts/${OBJECT}`);
    assert.equal(built.title, 'Transcript (en)');
    assert.equal(built.language, 'en');
    assert.equal(built.summary, doc.text);
    assert.equal(built.body, doc.text);
    assert.deepStrictEqual(built.facets, { app: 'live', duration_seconds: 125 });
    assert.deepStrictEqual(contracts.validate('search.index-document@1', { ...built, revision: 1 }), { valid: true, errors: [] });

    const long = transcriptDocument(OBJECT, { ...doc, text: 'word '.repeat(12000), language: 'not a language' }, { publicUrl: 'https://openvibe.media', now: 1 });
    assert.equal(long.body.length, MAX_BODY);
    assert.ok(long.summary.length <= 400);
    assert.equal(long.title, 'Transcript');
    assert.ok(!('language' in long));
    assert.deepStrictEqual(contracts.validate('search.index-document@1', { ...long, revision: 2 }), { valid: true, errors: [] });
    assert.equal(transcriptDocument(OBJECT, { ...doc, text: '   ' }, { publicUrl: 'https://openvibe.media' }), null);
    assert.equal(transcriptDocument('med_bad', doc, { publicUrl: 'https://openvibe.media' }), null);
    assert.equal(transcriptDocument(OBJECT, doc, { publicUrl: 'ftp://nope' }), null);
    // Segments fallback when text is absent.
    const fromSegments = transcriptDocument(OBJECT, { ...doc, text: '', segments: [{ text: 'one' }, { text: 'two' }] }, { publicUrl: 'https://openvibe.media' });
    assert.equal(fromSegments.body, 'one two');

    // indexTranscript: anonymous only, hash/revision dedupe, bumps on change, disabled/error paths.
    {
        const f = fakes();
        const first = await indexTranscript({ objectId: OBJECT, doc, actor: { type: 'anonymous' }, publicUrl: 'https://openvibe.media', db: f.db, events: f.events, now: 1 });
        assert.equal(first.indexed, true);
        assert.equal(first.revision, 1);
        assert.equal(f.calls.length, 1);
        assert.equal(f.calls[0].eventType, 'media.index_document.upserted');
        assert.deepStrictEqual(f.calls[0].subject, { type: 'transcript', id: OBJECT, revision: 1 });
        assert.equal(f.calls[0].payload.owner, 'media');
        assert.equal(f.calls[0].payload.type, 'transcript');
        assert.equal(f.calls[0].payload.revision, 1);
        assert.deepStrictEqual(contracts.validate('search.index-document@1', f.calls[0].payload), { valid: true, errors: [] });

        const again = await indexTranscript({ objectId: OBJECT, doc, actor: { type: 'anonymous' }, publicUrl: 'https://openvibe.media', db: f.db, events: f.events, now: 2 });
        assert.equal(again.indexed, false);
        assert.equal(again.reason, 'unchanged');
        assert.equal(f.calls.length, 1);

        const changed = await indexTranscript({ objectId: OBJECT, doc: { ...doc, text: 'Hello again.' }, actor: { type: 'anonymous' }, publicUrl: 'https://openvibe.media', db: f.db, events: f.events, now: 3 });
        assert.equal(changed.indexed, true);
        assert.equal(changed.revision, 2);
        assert.equal(f.calls.length, 2);
        assert.equal(f.calls[1].payload.revision, 2);
        assert.notEqual(f.calls[1].payload.summary, f.calls[0].payload.summary);

        const user = await indexTranscript({ objectId: OBJECT, doc, actor: { type: 'user', subject: 'usr_x' }, publicUrl: 'https://openvibe.media', db: f.db, events: f.events });
        assert.equal(user.indexed, false);
        assert.equal(user.reason, 'not_public_read');
        assert.equal(f.calls.length, 2);
    }
    {
        const f = fakes();
        f.setEnabled(false);
        const off = await indexTranscript({ objectId: OBJECT, doc, actor: { type: 'anonymous' }, publicUrl: 'https://openvibe.media', db: f.db, events: f.events });
        assert.deepStrictEqual(off, { indexed: false, reason: 'disabled' });
        assert.equal(f.calls.length, 0);
        f.setEnabled(true); f.setRecord(false);
        const dropped = await indexTranscript({ objectId: OBJECT, doc, actor: { type: 'anonymous' }, publicUrl: 'https://openvibe.media', db: f.db, events: f.events });
        assert.equal(dropped.indexed, false);
        assert.equal(dropped.reason, 'not_recorded');
        assert.equal(f.rows.size, 0, 'no push record when the outbox refused the event');
        const empty = await indexTranscript({ objectId: OBJECT, doc: { ...doc, text: '' }, actor: { type: 'anonymous' }, publicUrl: 'https://openvibe.media', db: f.db, events: f.events });
        assert.equal(empty.reason, 'empty');
    }

    // Route wiring: anonymous JSON read indexes; a signed-in read does not; a throwing indexer never fails the read.
    {
        const service = {
            async get(id, actor) {
                if (id === 'med_01ARZ3NDEKTSV4RRFFQ69G5FAW') throw Object.assign(new Error('missing'), { status: 404 });
                return doc;
            },
        };
        const seen = [];
        let actor = { type: 'anonymous' };
        const routes = createRoutes({ service, authenticate: async () => actor, indexTranscript: async (args) => { seen.push(args); if (seen.length === 1) throw new Error('index down'); }, enabled: true });
        const app = express();
        app.use(routes);
        const server = await new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve({ s, port: s.address().port })); });
        const base = `http://127.0.0.1:${server.port}`;
        try {
            const ok = await fetch(`${base}/v1/transcripts/${OBJECT}`);
            assert.equal(ok.status, 200, 'a throwing indexer never breaks the transcript read');
            assert.equal((await ok.json()).text, doc.text);
            assert.equal(seen.length, 1);
            assert.equal(seen[0].objectId, OBJECT);
            assert.equal(seen[0].doc, doc);
            assert.equal(seen[0].actor.type, 'anonymous');
            const alias = await fetch(`${base}/api/v1/transcripts/${OBJECT}.vtt?format=vtt`);
            assert.equal(alias.status, 200);
            assert.equal(seen.length, 2, 'vtt reads index too');
            actor = { type: 'user', subject: 'usr_01MA8B40A9F4FENT35MA2TVBY9' };
            const signed = await fetch(`${base}/v1/transcripts/${OBJECT}`);
            assert.equal(signed.status, 200);
            assert.equal(seen.length, 2, 'signed-in reads never index');
            assert.equal((await fetch(`${base}/v1/transcripts/med_01ARZ3NDEKTSV4RRFFQ69G5FAW`)).status, 404);
        } finally { await new Promise((r) => server.s.close(r)); }
    }
    console.log('transcript index: contract-valid document, hash/revision dedupe + bump, anonymous-only, disabled/refused/empty paths, throwing indexer never breaks reads, both mounts pass');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
