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
 *   - a visibility change committed while a send was open is caught after that send commits;
 *   - a read that began before a correction and finishes after it leaves the corrected revision in Search;
 *   - made private while the read's indexing waited: the read answers 404 without the words (and tombstones).
 *   - a source confirmed gone right before the words go out is a refusal (404), never a readable link 'private'.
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
    // One source read can be held after it took its words (a slow upstream): { enter, wait }.
    let gate = null;
    const service = createTranscriptService({
        fetchTranscripts: async (appId, ids) => {
            if (down) throw unavailable();
            const took = words;
            if (gate) { const g = gate; gate = null; g.enter(); await g.wait; }
            const out = {};
            for (const id of ids) out[id] = { segments: [{ start: 1, end: 3, text: `${took} (${id})` }], events: [] };
            return out;
        },
    });
    // The routes' service is the real one; afterGet runs once right after a read's service.get answered (the owner
    // changing the share while that read's indexing waits).
    let afterGet = null;
    const routeService = { ...service, get: async (...args) => {
        const out = await service.get(...args);
        if (afterGet) { const f = afterGet; afterGet = null; await f(); }
        return out;
    } };
    const anon = { type: 'anonymous' };
    const currentOf = (id) => () => service.get(id, anon);
    assert.equal(await events.initWriter() != null, true, 'the outbox writes rows in this test');

    let actor = { type: 'anonymous' };
    const app = express();
    app.use(createRoutes({ service: routeService, authenticate: async () => actor, enabled: true }));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const read = async (id, suffix = '') => (await fetch(`${base}/v1/transcripts/${id}${suffix}`)).status;
    const sent = async (id) => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
        .filter((e) => /^media\.index_document\./.test(e.event_type) && e.subject && e.subject.id === id)
        .map((e) => [e.event_type.replace('media.index_document.', ''), e.payload.revision]);
    const lastPayload = async (id) => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
        .filter((e) => e.event_type === 'media.index_document.upserted' && e.subject && e.subject.id === id).pop().payload;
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
        const r4 = await indexTranscript({ objectId: lateObj, doc: lateDoc, actor: { type: 'anonymous' }, recheck: () => service.indexAudience(lateObj), current: currentOf(lateObj) });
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
            recheck: () => service.indexAudience(sameObj), current: currentOf(sameObj) })));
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
        const r8c = await indexTranscript({
            objectId: racing2Obj, doc: racing2Doc, actor: { type: 'anonymous' },
            recheck: () => service.indexAudience(racing2Obj),
            current: async () => {
                const fresh = await service.get(racing2Obj, anon);       // read before the change was seen
                await db.run('UPDATE vods SET visibility = ? WHERE id = ?', ['unlisted', racing2]);
                indexing.schedule();
                return fresh;
            },
        });
        assert.equal(r8c.retracted, true, 'a send overtaken by a visibility change is tombstoned after it commits');
        assert.notEqual(r8c.denied, true, 'link-only is not a refusal');
        assert.deepStrictEqual(await sent(racing2Obj), [['upserted', 1], ['deleted', 2]]);

        // 9. Late and older: a read takes the old words, a correction is read and sent as revision 1, then the slow
        // read finishes. Its words are not sent as revision 2: Search keeps the corrected text.
        const corrected = await mk('Corrected during a slow read', 'public');
        const correctedObj = await objOf('vod', corrected);
        words = 'The tide is cmoing in.';
        let entered, release;
        const entering = new Promise((r) => { entered = r; });
        gate = { enter: entered, wait: new Promise((r) => { release = r; }) };
        const slow = fetch(`${base}/v1/transcripts/${correctedObj}`).then(async (r) => [r.status, await r.text()]);
        await entering;
        words = 'The tide is coming in, corrected.';
        assert.equal(await read(correctedObj), 200);
        assert.deepStrictEqual(await sent(correctedObj), [['upserted', 1]]);
        release();
        const [slowStatus, slowBody] = await slow;
        assert.equal(slowStatus, 200, 'the slow reader still gets its answer');
        assert.match(slowBody, /cmoing/);
        assert.deepStrictEqual(await sent(correctedObj), [['upserted', 1]], 'a late older read leaves the corrected revision intact');
        assert.match((await lastPayload(correctedObj)).body, /coming in, corrected/);
        assert.doesNotMatch((await lastPayload(correctedObj)).body, /cmoing/);
        assert.equal(Number((await push(correctedObj)).revision), 1);
        // The words read under the lock are refused (404) while the share still says public: nothing sent, not denied.
        const moved = await mk('Plan moved under the fresh read', 'public');
        const movedObj = await objOf('vod', moved);
        const movedDoc = await service.get(movedObj, anon);
        const r9 = await indexTranscript({ objectId: movedObj, doc: movedDoc, actor: anon, recheck: () => service.indexAudience(movedObj),
            current: async () => { throw Object.assign(new Error('gone'), { status: 404 }); } });
        assert.deepStrictEqual([r9.indexed, r9.reason, r9.denied], [false, 'changed', undefined]);
        assert.deepStrictEqual(await sent(movedObj), []);
        // A source failure under the lock sends nothing and is never a refusal.
        await assert.rejects(indexTranscript({ objectId: movedObj, doc: movedDoc, actor: anon, recheck: () => service.indexAudience(movedObj),
            current: async () => { throw unavailable(); } }), (err) => err.status === 503 && !err.denied);
        assert.deepStrictEqual(await sent(movedObj), []);

        // 10. Made private while the read's indexing waited: the anonymous reader gets 404 without the words.
        words = 'Words only the owner may read now.';
        const hidden = await mk('Made private during indexing', 'public');
        const hiddenObj = await objOf('vod', hidden);
        assert.equal(await read(hiddenObj), 200);
        assert.deepStrictEqual(await sent(hiddenObj), [['upserted', 1]]);
        afterGet = () => setVisibility(hidden, 'private');
        const late404 = await fetch(`${base}/v1/transcripts/${hiddenObj}.vtt`);
        const late404Body = await late404.text();
        assert.equal(late404.status, 404, 'a refusal confirmed while indexing waited is a 404');
        assert.doesNotMatch(late404Body, /owner may read/, 'no transcript text');
        assert.equal(late404.headers.get('access-control-allow-origin'), null, 'the same answer as a missing transcript');
        assert.deepStrictEqual(await sent(hiddenObj), [['upserted', 1], ['deleted', 2]], 'and Search\'s copy is tombstoned');
        // Never indexed before: still 404, nothing sent, no push row.
        const first = await mk('Private before its first send', 'public');
        const firstObj = await objOf('vod', first);
        afterGet = () => setVisibility(first, 'private');
        const first404 = await fetch(`${base}/v1/transcripts/${firstObj}`);
        assert.equal(first404.status, 404);
        assert.doesNotMatch(await first404.text(), /owner may read/);
        assert.deepStrictEqual(await sent(firstObj), []);
        assert.equal(await push(firstObj), null);
        // Read as link-only, made private while the held document's retraction waited: 404 and tombstoned.
        const linked = await mk('Link-only, then private', 'public');
        const linkedObj = await objOf('vod', linked);
        assert.equal(await read(linkedObj), 200);
        await setVisibility(linked, 'unlisted');
        afterGet = () => setVisibility(linked, 'private');
        const linked404 = await fetch(`${base}/v1/transcripts/${linkedObj}?format=srt`);
        assert.equal(linked404.status, 404);
        assert.doesNotMatch(await linked404.text(), /owner may read/);
        assert.deepStrictEqual(await sent(linkedObj), [['upserted', 1], ['deleted', 2]]);
        // Still public after the read: the words are answered (a denial is only a confirmed refusal).
        const kept = await mk('Stays public', 'public');
        const keptObj = await objOf('vod', kept);
        afterGet = async () => {};
        assert.equal(await read(keptObj), 200);
        assert.deepStrictEqual(await sent(keptObj), [['upserted', 1]]);

        // 11. confirmed-refusal-independent-of-index: a refusal confirmed after the read is a 404 whatever indexing
        // did; the conservative index-only 'private' classification of an intentional link share is not a refusal,
        // and a failed confirmation is neither a refusal nor a permission.
        const PEOPLE = async (vodId) => db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'people')
            ON CONFLICT (service, kind, resource_id) DO UPDATE SET audience = 'people'`, [String(vodId), owner]);
        const body404 = async (res) => {
            const text = await res.text();
            assert.equal(res.status, 404, `a confirmed refusal is a 404 (${res.status} ${text.slice(0, 80)})`);
            assert.doesNotMatch(text, /owner may read/, 'no transcript text');
            assert.equal(res.headers.get('access-control-allow-origin'), null, 'the same answer as a missing transcript');
        };
        // a) Read link-only, never held by Search, made people-only while the indexer looked (nothing to retract).
        const linkPeople = await mk('Link-only, then people', 'unlisted');
        const linkPeopleObj = await objOf('vod', linkPeople);
        afterGet = () => PEOPLE(linkPeople);
        await body404(await fetch(`${base}/v1/transcripts/${linkPeopleObj}`));
        assert.deepStrictEqual(await sent(linkPeopleObj), []);
        assert.equal(await push(linkPeopleObj), null, 'nothing held, nothing written');
        // b) An inert indexer (outbox off, empty, unchanged, any early return) carries no denied flag: the route asks itself.
        let inertCalls = 0;
        const inert = async () => { inertCalls++; return { indexed: false, reason: 'disabled' }; };
        const inertApp = express();
        inertApp.use(createRoutes({ service: routeService, authenticate: async () => actor, enabled: true, indexTranscript: inert, retractTranscript: async () => ({ indexed: false }) }));
        const inertServer = http.createServer(inertApp).listen(0);
        if (!inertServer.listening) await new Promise((r) => inertServer.once('listening', r));
        const inertBase = `http://127.0.0.1:${inertServer.address().port}`;
        // A share that throws on the confirmation only (the read itself succeeded first).
        let confirmFails = false;
        const flakyService = { ...routeService, indexAudience: async (id) => { if (confirmFails) throw unavailable(); return service.indexAudience(id); } };
        const flakyApp = express();
        flakyApp.use(createRoutes({ service: flakyService, authenticate: async () => actor, enabled: true, indexTranscript: inert }));
        const flakyServer = http.createServer(flakyApp).listen(0);
        if (!flakyServer.listening) await new Promise((r) => flakyServer.once('listening', r));
        const flakyBase = `http://127.0.0.1:${flakyServer.address().port}`;
        try {
            const pubPeople = await mk('Public, then people, inert index', 'public');
            const pubPeopleObj = await objOf('vod', pubPeople);
            afterGet = () => PEOPLE(pubPeople);
            await body404(await fetch(`${inertBase}/v1/transcripts/${pubPeopleObj}.vtt`));
            assert.equal(inertCalls, 1, 'the indexer ran and returned no denied flag');
            const pubPrivate = await mk('Public, then private, inert index', 'public');
            const pubPrivateObj = await objOf('vod', pubPrivate);
            afterGet = () => setVisibility(pubPrivate, 'private');
            await body404(await fetch(`${inertBase}/v1/transcripts/${pubPrivateObj}`));
            // Opposite control: an intentional link share over a private column. Its index-only classification is
            // 'private' (conservative: never sent to Search) but anonymous readers with the link still get the words.
            const linkShare = await mk('Private column, link share', 'private');
            const linkShareObj = await objOf('vod', linkShare);
            await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'link')`, [String(linkShare), owner]);
            assert.equal(await service.indexAudience(linkShareObj), 'private', 'conservatively private for Search');
            assert.equal((await service.get(linkShareObj, anon)).audience, 'private');
            for (const b of [base, inertBase]) {
                const res = await fetch(`${b}/v1/transcripts/${linkShareObj}`);
                assert.equal(res.status, 200, 'an intentional link-only transcript stays readable');
                assert.match((await res.json()).text, /owner may read/);
            }
            assert.deepStrictEqual(await sent(linkShareObj), [], 'and is never sent to Search');
            const unlRes = await fetch(`${inertBase}/v1/transcripts/${unlObj}`);
            assert.equal(unlRes.status, 200, 'an unlisted transcript stays readable');
            // Unknown control: the confirmation itself fails. Not a refusal (no 404), not a permission (no words).
            const flaky = await mk('Confirmation fails', 'public');
            const flakyObj = await objOf('vod', flaky);
            afterGet = async () => { confirmFails = true; };
            const res503 = await fetch(`${flakyBase}/v1/transcripts/${flakyObj}`);
            const text503 = await res503.text();
            confirmFails = false;
            assert.equal(res503.status, 503, 'an unknown current decision is unavailable');
            assert.doesNotMatch(text503, /owner may read/);
            assert.deepStrictEqual(await sent(flakyObj), []);
            assert.equal((await fetch(`${flakyBase}/v1/transcripts/${flakyObj}`)).status, 200, 'answered again once the decision is known');
        } finally {
            afterGet = null;
            await new Promise((r) => inertServer.close(r));
            await new Promise((r) => flakyServer.close(r));
        }
        // c) The indexer's own recheck: a current classification of people-only is a refusal (denied) as well as a
        // tombstone; the conservative 'private' one tombstones without a denial; link-only neither denies.
        for (const [audience, denied] of [['people', true], ['private', undefined], ['link', undefined], ['none', true]]) {
            const v = await mk(`Held, rechecked ${audience}`, 'public');
            const vObj = await objOf('vod', v);
            assert.equal(await read(vObj), 200);
            const vDoc = await service.get(vObj, anon);
            const out = await indexTranscript({ objectId: vObj, doc: vDoc, actor: anon, recheck: async () => audience, current: currentOf(vObj) });
            assert.deepStrictEqual([out.retracted, out.denied], [true, denied], `rechecked ${audience}`);
            assert.deepStrictEqual(await sent(vObj), [['upserted', 1], ['deleted', 2]]);
            const v2 = await mk(`Never held, rechecked ${audience}`, 'unlisted');
            const v2Obj = await objOf('vod', v2);
            const r2 = await retractTranscript({ objectId: v2Obj, recheck: async () => audience });
            assert.notEqual(r2.retracted, true);
        }

        // 12. confirmed-source-absence-independent-of-index: a source confirmed gone between the final confirmation's
        // plan check and its audience lookup (the VOD row deleted, the part object deleted or hidden, the row remapped)
        // is a refusal (404, no words, no CORS), never the readable 'private' of a link share; the link share itself
        // still answers 200 and a failing lookup there is a 503. The race runs against the real database: `race` fires
        // once, right before the audience lookup's first source query, after the plan was authorised.
        let race = null;
        const AUDIENCE_LOOKUP = /^SELECT id, (app_id, object_id, visibility, is_public FROM vods|visibility(, [a-z_, ]+)? FROM media_objects) WHERE id = \?/;
        const racedDb = new Proxy(db, { get: (t, k) => {
            if (k !== 'get') return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
            return async (sql, params) => {
                if (race && AUDIENCE_LOOKUP.test(String(sql))) { const f = race; race = null; await f(sql); }
                return t.get(sql, params);
            };
        } });
        const racedService = createTranscriptService({ database: racedDb, fetchTranscripts: async (appId, ids) => {
            const out = {};
            for (const id of ids) out[id] = { segments: [{ start: 1, end: 3, text: `${words} (${id})` }], events: [] };
            return out;
        } });
        // The read answers first; then the race is armed, so it fires inside the route's own final confirmation.
        let armAfterGet = null;
        const racedRoutes = { ...racedService, get: async (...args) => {
            const out = await racedService.get(...args);
            if (armAfterGet) { race = armAfterGet; armAfterGet = null; }
            return out;
        } };
        const racedApps = [];
        for (const extra of [{ indexTranscript: inert, retractTranscript: async () => ({ indexed: false }) }, {}]) {
            const a = express();
            a.use(createRoutes({ service: racedRoutes, authenticate: async () => actor, enabled: true, ...extra }));
            const srv = http.createServer(a).listen(0);
            if (!srv.listening) await new Promise((r) => srv.once('listening', r));
            racedApps.push(srv);
        }
        const [inertRaced, indexedRaced] = racedApps.map((srv) => `http://127.0.0.1:${srv.address().port}`);
        try {
            words = 'Words only the owner may read now.';
            const gone = [
                ['the VOD row deleted', (vodId) => db.run('DELETE FROM vods WHERE id = ?', [vodId])],
                ['the VOD row remapped', (vodId) => db.run('UPDATE vods SET object_id = NULL WHERE id = ?', [vodId])],
                ['the part object deleted', async (vodId, objId) => db.run("UPDATE media_objects SET lifecycle_status = 'deleted' WHERE id = ?", [objId])],
                ['the part object hidden', async (vodId, objId) => db.run("UPDATE media_objects SET review_status = 'hidden' WHERE id = ?", [objId])],
            ];
            for (const [label, drop] of gone) {
                for (const b of [inertRaced, indexedRaced]) {
                    const v = await mk(`Source gone: ${label}`, 'public');
                    const vObj = await objOf('vod', v);
                    armAfterGet = () => drop(v, vObj);
                    const res = await fetch(`${b}/v1/transcripts/${vObj}${b === inertRaced ? '' : '.vtt'}`);
                    assert.equal(race, null, `${label}: the race ran inside the confirmation`);
                    await body404(res);
                    assert.deepStrictEqual(await sent(vObj), [], `${label}: nothing sent to Search`);
                }
            }
            // The decision itself, asked directly: a confirmed missing source is 'none' (refused), not 'private'.
            const direct = await mk('Source gone, asked directly', 'public');
            const directObj = await objOf('vod', direct);
            race = () => db.run('DELETE FROM vods WHERE id = ?', [direct]);
            assert.equal(await racedService.indexAudience(directObj), 'none');
            assert.equal(indexing.refusesAnonymous(await (async () => {
                const again = await mk('Part object gone, asked directly', 'public');
                const againObj = await objOf('vod', again);
                race = () => db.run("UPDATE media_objects SET lifecycle_status = 'deleted' WHERE id = ?", [againObj]);
                return racedService.indexAudience(againObj);
            })()), true);
            // Positive permission: the intentional link share over a private column keeps its words through the same
            // service (its classification is still 'private', never 'none').
            const keepLink = await mk('Private column, link share, raced service', 'private');
            const keepLinkObj = await objOf('vod', keepLink);
            await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media','vod',?,?::jsonb,'link')`, [String(keepLink), owner]);
            assert.equal(await racedService.indexAudience(keepLinkObj), 'private');
            for (const b of [inertRaced, indexedRaced]) {
                const res = await fetch(`${b}/v1/transcripts/${keepLinkObj}`);
                assert.equal(res.status, 200, 'an intentional link-only transcript stays readable');
                assert.match((await res.json()).text, /owner may read/);
            }
            assert.deepStrictEqual(await sent(keepLinkObj), []);
            // Unknown sibling: the audience lookup itself fails inside the confirmation → 503, no words, no CORS, nothing sent.
            const fails = await mk('Audience lookup fails', 'public');
            const failsObj = await objOf('vod', fails);
            armAfterGet = async () => { throw new Error('database down'); };
            const res503 = await fetch(`${inertRaced}/v1/transcripts/${failsObj}`);
            const text503 = await res503.text();
            assert.equal(res503.status, 503, 'a failed lookup is unavailable, neither a refusal nor a permission');
            assert.doesNotMatch(text503, /owner may read/);
            assert.equal(res503.headers.get('access-control-allow-origin'), null);
            assert.deepStrictEqual(await sent(failsObj), []);
            assert.equal((await fetch(`${inertRaced}/v1/transcripts/${failsObj}`)).status, 200, 'answered once the lookup works');
        } finally {
            race = null; armAfterGet = null;
            for (const srv of racedApps) await new Promise((r) => srv.close(r));
        }
    } finally {
        await new Promise((r) => server.close(r));
        events._reset();
    }
    console.log('transcript index: public only (link-only never sent, also via a clip source or a link share), rechecked under the row lock, one document for reads at once, tombstoned on a link-only read, a 404, a visibility change and the sweep; a failed recheck is never gone; a late older read never overwrites a correction; a late refusal is a 404');
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
