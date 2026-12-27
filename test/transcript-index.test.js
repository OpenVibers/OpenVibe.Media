'use strict';
/**
 * Durable transcript indexing (media brain item 169): Search holds exactly the transcripts anyone can read without
 * a link. Against the real transcript service, a migrated database and the real events outbox:
 *   - an anonymous read of a transcript shared with Everyone sends one search.index-document@1 document (hash and
 *     revision deduped), a link-only (unlisted) one is read but never sent, also through a clip of a link-only VOD
 *     and under a share row that says link over a public column; signed-in reads never index;
 *   - the share is asked again right before the send (a change while it waited sends nothing);
 *   - two reads at once send one document;
 *   - a transcript Search holds that stops being public is tombstoned: on its next read (link-only answer or 404),
 *     after an object visibility change (events.recordObjectChanges), by the sweep; a failed recheck is never gone;
 *   - a visibility change committed while a send was open is caught after that send commits.
 *
 *   node test/transcript-index.test.js   (loads test/helpers/pg-preload.mjs itself)
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

(async () => {
    if (!globalThis.__ovMediaTestDb) await import('./helpers/pg-preload.mjs');
    const fs = require('fs'), os = require('os'), path = require('path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-txi-'));
    for (const [k, d] of [['VOD_PATH', 'vods'], ['CLIPS_PATH', 'clips'], ['FILES_PATH', 'files'], ['OBJECTS_PATH', 'objects'],
        ['THUMBNAILS_PATH', 'thumbs'], ['PASTES_PATH', 'pastes']]) { process.env[k] = path.join(tmp, d); fs.mkdirSync(process.env[k], { recursive: true }); }
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    const contracts = require('openvibe-contracts');
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const events = require('../server/events');
    const indexing = require('../server/transcripts/index-document');
    const { transcriptDocument, indexTranscript, retractTranscript, sweep, MAX_BODY } = indexing;
    const { createTranscriptService, unavailable } = require('../server/transcripts/service');
    const { createRoutes } = require('../server/transcripts/routes');
    const raw = db.getDb();

    // ── The builder: contract-valid document, bounded body/summary, language/facets, empty => null ──
    const OBJECT = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const doc = { object_id: OBJECT, app_id: 'live', kind: 'vod', duration_ms: 125000, language: 'en',
        text: 'Hello from the coast. The tide is coming in.', segments: [], sound_events: [] };
    const built = transcriptDocument(OBJECT, doc, { publicUrl: 'https://openvibe.media/', now: Date.UTC(2026, 11, 19, 16, 0, 0) });
    assert.equal(built.visibility, 'public');
    assert.equal(built.canonical_url, `https://openvibe.media/api/v1/transcripts/${OBJECT}`);
    assert.equal(built.title, 'Transcript (en)');
    assert.deepStrictEqual(built.facets, { app: 'live', duration_seconds: 125 });
    assert.deepStrictEqual(contracts.validate('search.index-document@1', { ...built, revision: 1 }), { valid: true, errors: [] });
    const long = transcriptDocument(OBJECT, { ...doc, text: 'word '.repeat(12000), language: 'not a language' }, { publicUrl: 'https://openvibe.media', now: 1 });
    assert.equal(long.body.length, MAX_BODY);
    assert.ok(long.summary.length <= 400);
    assert.ok(!('language' in long));
    assert.equal(transcriptDocument(OBJECT, { ...doc, text: '   ' }, { publicUrl: 'https://openvibe.media' }), null);
    assert.equal(transcriptDocument('med_bad', doc, { publicUrl: 'https://openvibe.media' }), null);
    assert.equal(transcriptDocument(OBJECT, { ...doc, text: '', segments: [{ text: 'one' }, { text: 'two' }] }, { publicUrl: 'https://openvibe.media' }).body, 'one two');

    // ── Fixtures: VODs public / link-only, a public clip cut from a link-only VOD ──
    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (title, visibility) => Number((await db.createVod({ app_id: 'live', title, duration_seconds: 20, visibility, user_id: 7 })).lastInsertRowid);
    const objOf = async (kind, id) => (await model.getObjectByLegacyRef(`legacy:live:${kind}:${id}`)).id;
    const pub = await mk('Public', 'public');
    const unl = await mk('Unlisted', 'unlisted');
    const shared = await mk('Share says link', 'public');
    const clipFile = path.join(process.env.CLIPS_PATH, 'c1.mp4'); fs.writeFileSync(clipFile, Buffer.alloc(32, 1));
    const clip = Number((await db.createClip({ app_id: 'live', vod_id: unl, title: 'Cut', file_path: clipFile, start_time: 0, end_time: 10,
        duration_seconds: 10, visibility: 'public', status: 'ready' })).lastInsertRowid);
    const pubObj = await objOf('vod', pub), unlObj = await objOf('vod', unl), sharedObj = await objOf('vod', shared), clipObj = await objOf('clip', clip);
    const SIGNED_IN = require('openvibe-contracts').ids.newId('user');
    const owner = JSON.stringify({ type: 'user', id: SIGNED_IN });
    await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'link')`, [String(shared), owner]);

    let words = 'The tide is coming in.';
    let down = false;
    const service = createTranscriptService({
        fetchTranscripts: async (appId, ids) => {
            if (down) throw unavailable();
            const out = {};
            for (const id of ids) out[id] = { segments: [{ start: 1, end: 3, text: `${words} (${id})` }], events: [] };
            return out;
        },
    });
    assert.equal(await events.initWriter() != null, true, 'the outbox writes rows in this test');

    let actor = { type: 'anonymous' };
    const app = express();
    app.use(createRoutes({ service, authenticate: async () => actor, enabled: true }));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const read = async (id, suffix = '') => (await fetch(`${base}/v1/transcripts/${id}${suffix}`)).status;
    const sent = async (id) => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
        .filter((e) => /^media\.index_document\./.test(e.event_type) && e.subject && e.subject.id === id)
        .map((e) => [e.event_type.replace('media.index_document.', ''), e.payload.revision]);
    const push = async (id) => (await raw.prepare('SELECT hash, revision, deleted FROM transcript_index_pushes WHERE object_id = ?').get(id)) || null;
    // A visibility change the way Media makes one: the row (and its share), then the object projection and the
    // staged media.object.* events in one transaction.
    const setVisibility = async (vodId, visibility) => {
        await db.run('UPDATE vods SET visibility = ?, is_public = ? WHERE id = ?', [visibility, visibility === 'public' ? 1 : 0, vodId]);
        await raw.tx(async () => { await model.syncVod(vodId); await events.recordObjectChanges(); });
    };

    try {
        // 1. Public: one document, contract-valid, then deduped; a signed-in read never indexes.
        assert.equal(await read(pubObj), 200);
        assert.deepStrictEqual(await sent(pubObj), [['upserted', 1]]);
        const env = (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id DESC LIMIT 1').get()).envelope;
        const payload = (typeof env === 'string' ? JSON.parse(env) : env).payload;
        assert.equal(payload.type, 'transcript');
        assert.equal(payload.visibility, 'public');
        assert.deepStrictEqual(contracts.validate('search.index-document@1', payload), { valid: true, errors: [] });
        assert.equal(await read(pubObj, '.vtt'), 200);
        assert.deepStrictEqual(await sent(pubObj), [['upserted', 1]], 'an unchanged transcript sends nothing');
        words = 'The tide went out.';
        assert.equal(await read(pubObj), 200);
        assert.deepStrictEqual(await sent(pubObj), [['upserted', 1], ['upserted', 2]], 'changed words bump the revision once');

        // 2. Link-only: anonymous readers with the link get the words, Search never does.
        assert.equal(await read(unlObj), 200, 'an unlisted transcript answers whoever has its link');
        assert.deepStrictEqual(await sent(unlObj), [], 'a link-only transcript is never sent to Search');
        assert.equal(await push(unlObj), null);
        assert.equal(await read(clipObj), 200, 'a public clip of a link-only VOD answers anonymously');
        assert.deepStrictEqual(await sent(clipObj), [], 'a public clip cut from a link-only VOD is link-only too');
        assert.equal(await read(sharedObj), 200);
        assert.deepStrictEqual(await sent(sharedObj), [], 'the share row (link) wins over a public column');
        assert.equal(await service.indexAudience(unlObj), 'link');
        assert.equal(await service.indexAudience(pubObj), 'public');
        actor = { type: 'user', subject: SIGNED_IN, key: SIGNED_IN };
        const pub2 = await mk('Public, read signed in', 'public');
        assert.equal(await read(await objOf('vod', pub2)), 200);
        assert.deepStrictEqual(await sent(await objOf('vod', pub2)), [], 'signed-in reads never index');
        actor = { type: 'anonymous' };

        // 3. A service.get-shaped document without an audience (any other caller) is refused; so is one without a recheck.
        const plain = await service.get(pubObj, { type: 'anonymous' });
        assert.equal(plain.audience, 'public');
        assert.ok(!Object.keys(plain).includes('audience'), 'the JSON answer is unchanged');
        assert.equal((await indexTranscript({ objectId: unlObj, doc: { ...plain }, actor: { type: 'anonymous' } })).indexed, false);
        assert.equal((await indexTranscript({ objectId: unlObj, doc: plain, actor: { type: 'anonymous' } })).reason, 'not_rechecked');
        assert.deepStrictEqual(await sent(unlObj), []);

        // 4. Changed while it waited: the read said public, the share says link at the send.
        const late = await mk('Goes link-only during the read', 'public');
        const lateObj = await objOf('vod', late);
        const lateDoc = await service.get(lateObj, { type: 'anonymous' });
        assert.equal(lateDoc.audience, 'public');
        await setVisibility(late, 'unlisted');
        const r4 = await indexTranscript({ objectId: lateObj, doc: lateDoc, actor: { type: 'anonymous' }, recheck: () => service.indexAudience(lateObj) });
        assert.deepStrictEqual([r4.indexed, r4.reason], [false, 'not_public']);
        assert.deepStrictEqual(await sent(lateObj), []);
        assert.equal(await push(lateObj), null, 'nothing written, no placeholder left');

        // 5. Two reads at once send one document (the revision is computed under the row's lock).
        const twice = await mk('Read twice at once', 'public');
        const twiceObj = await objOf('vod', twice);
        assert.deepStrictEqual(await Promise.all([read(twiceObj), read(twiceObj), read(twiceObj)]), [200, 200, 200]);
        assert.deepStrictEqual(await sent(twiceObj), [['upserted', 1]]);
        assert.equal(Number((await push(twiceObj)).revision), 1);
        const same = await mk('Indexed twice in one tick', 'public');
        const sameObj = await objOf('vod', same);
        const sameDoc = await service.get(sameObj, { type: 'anonymous' });
        const both = await Promise.all([1, 2].map(() => indexTranscript({ objectId: sameObj, doc: sameDoc, actor: { type: 'anonymous' },
            recheck: () => service.indexAudience(sameObj) })));
        assert.deepStrictEqual(both.map((r) => r.reason).sort(), ['sent', 'unchanged']);
        assert.deepStrictEqual(await sent(sameObj), [['upserted', 1]], 'two sends at once: one document, one revision');

        // 6. Public → link-only: the next anonymous read tombstones; public again bumps; private → the 404 tombstones.
        await setVisibility(pub, 'unlisted');
        assert.equal(await read(pubObj), 200);
        assert.deepStrictEqual((await sent(pubObj)).slice(2), [['deleted', 3]], 'made link-only: tombstoned');
        assert.equal(Number((await push(pubObj)).deleted), 1);
        await setVisibility(pub, 'public');
        assert.equal(await read(pubObj), 200);
        assert.deepStrictEqual((await sent(pubObj)).slice(3), [['upserted', 4]], 'public again after a tombstone: sent again');
        await setVisibility(pub, 'private');
        assert.equal(await read(pubObj), 404);
        assert.deepStrictEqual((await sent(pubObj)).slice(4), [['deleted', 5]], 'made private: the 404 read tombstones');
        assert.equal(await read(pubObj), 404);
        assert.equal((await sent(pubObj)).length, 5, 'one tombstone only');

        // 7. Nobody reads it again: the sweep after a visibility change (recordObjectChanges) and the periodic sweep.
        const quiet = await mk('Made private, never read again', 'public');
        const quietObj = await objOf('vod', quiet);
        assert.equal(await read(quietObj), 200);
        assert.deepStrictEqual(await sent(quietObj), [['upserted', 1]]);
        assert.equal(indexing.start({ service }), true);
        try {
            await setVisibility(quiet, 'private');
            await indexing.settled();
            assert.deepStrictEqual(await sent(quietObj), [['upserted', 1], ['deleted', 2]], 'an object visibility change sweeps');
        } finally { indexing.stop(); }
        const swept = await mk('Share made people, swept', 'public');
        const sweptObj = await objOf('vod', swept);
        assert.equal(await read(sweptObj), 200);
        await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'people')`, [String(swept), owner]);
        // An error is never "gone": a failing recheck tombstones nothing, and a 503 read retracts nothing.
        const broken = { indexAudience: async () => { throw unavailable(); } };
        assert.equal(await sweep({ service: broken }), 0);
        assert.deepStrictEqual(await sent(sweptObj), [['upserted', 1]]);
        down = true;
        const stillHeld = await mk('Source down', 'public');
        const stillObj = await objOf('vod', stillHeld);
        down = false; assert.equal(await read(stillObj), 200); down = true;
        assert.equal(await read(stillObj), 503);
        down = false;
        assert.deepStrictEqual(await sent(stillObj), [['upserted', 1]], 'a 503 read is not a refusal');
        assert.equal(await sweep({ service }), 1, 'the sweep tombstones only the one no longer public');
        assert.deepStrictEqual(await sent(sweptObj), [['upserted', 1], ['deleted', 2]]);
        assert.equal(await sweep({ service }), 0, 'a second sweep sends nothing');
        assert.equal((await retractTranscript({ objectId: stillObj, recheck: () => service.indexAudience(stillObj) })).reason, 'still_public');

        // 8. A visibility change committed while the send was open is caught once that send commits.
        const racing2 = await mk('Changed during the send', 'public');
        const racing2Obj = await objOf('vod', racing2);
        const racing2Doc = await service.get(racing2Obj, { type: 'anonymous' });
        let asked2 = 0;
        const r8c = await indexTranscript({
            objectId: racing2Obj, doc: racing2Doc, actor: { type: 'anonymous' },
            recheck: async () => {
                asked2++;
                if (asked2 === 1) {
                    await db.run('UPDATE vods SET visibility = ? WHERE id = ?', ['unlisted', racing2]);
                    indexing.schedule();
                    return 'public';                                         // answered before the change was seen
                }
                return await service.indexAudience(racing2Obj);
            },
        });
        assert.equal(r8c.retracted, true, 'a send overtaken by a visibility change is tombstoned after it commits');
        assert.deepStrictEqual(await sent(racing2Obj), [['upserted', 1], ['deleted', 2]]);
    } finally {
        await new Promise((r) => server.close(r));
        events._reset();
    }
    console.log('transcript index: public only (link-only never sent, also via a clip source or a link share), rechecked under the row lock, one document for reads at once, tombstoned on a link-only read, a 404, a visibility change and the sweep; a failed recheck is never gone');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
