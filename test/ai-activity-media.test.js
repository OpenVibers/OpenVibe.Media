'use strict';
// Media's AI at work producer (plan-ai-activity-1217, step 3): one anonymous internal ai.activity per
// successful usable pics.orientation model answer on a verified public ready picture, queued through
// Media's outbox in a transaction; private/unlisted/link/people/sandbox/moderated/deleted/non-ready
// work and dry-run/disabled/off/budget/unavailable/unreadable/model failures emit nothing, and an
// outbox failure never breaks orientation. The payload is only the Contracts ai.activity@1 fields, the
// envelope is service-only (no picture id) and internal.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const sharp = require('sharp');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-ai-activity-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_SIGNING_SECRET: 'test-signing-secret',
        MEDIA_OBJECT_MAX_MB: '1', MEDIA_PGLITE_DIR: dir('pglite'),
    });

    const stub = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
            res.statusCode = 503; res.end('{}');          // Events down: rows stay in the outbox for inspection
        });
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;

    const contracts = require('openvibe-contracts');
    const db = require('../server/db/database');
    const config = require('../server/config');
    const model = require('../server/objects/model');
    const events = require('../server/events');
    const aiActivity = require('../server/ai-activity');
    const { createDetector } = require('../server/images/ai-orientation');
    await db.initDb();
    const raw = db.getDb();
    const SUBJECT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

    let outbox = null;
    try {
        // ── 0. Pure envelope: Contracts schema, minute floor, subject validation, no content ──
        assert.strictEqual(aiActivity.EVENT_TYPE, 'ai.activity');
        assert.strictEqual(aiActivity.minuteFloor('2026-12-20T21:06:59.999Z'), '2026-12-20T21:06:00.000Z');
        assert.strictEqual(aiActivity.minuteFloor(new Date('2026-12-19T11:17:42.123Z')), '2026-12-19T11:17:00.000Z');
        assert.strictEqual(aiActivity.minuteFloor(Date.parse('2026-12-20T23:59:59.999Z')), '2026-12-20T23:59:00.000Z');
        assert.throws(() => aiActivity.minuteFloor('not a date'));
        assert.throws(() => aiActivity.minuteFloor(NaN));
        assert.throws(() => aiActivity.minuteFloor());
        const pure = aiActivity.envelopeFor({ at: '2026-12-20T21:06:59.999Z' });
        assert.deepStrictEqual(pure, {
            event_type: 'ai.activity',
            actor: { type: 'service', id: 'media' },
            subject: { type: 'service', id: 'media' },
            visibility: 'internal',
            priority: 'low',
            payload: { kind: 'image', site: 'media', at: '2026-12-20T21:06:00.000Z', counts: { actions: 1 }, actor: null },
        });
        assert.ok(contracts.validate('ai.activity@1', pure.payload).valid, JSON.stringify(contracts.validate('ai.activity@1', pure.payload).errors));
        assert.ok(contracts.validate('ai.activity', pure.payload).valid);
        assert.deepStrictEqual(Object.keys(pure.payload).sort(), ['actor', 'at', 'counts', 'kind', 'site']);
        assert.deepStrictEqual(Object.keys(pure.payload.counts), ['actions']);
        assert.ok(!JSON.stringify(pure).includes('med_'), 'envelope carries no picture-linked id');
        assert.strictEqual(pure.visibility, 'internal', 'raw activity envelopes are internal, never public');
        assert.throws(() => aiActivity.envelopeFor({ at: 'nope' }));
        assert.throws(() => aiActivity.envelopeFor({}));
        const pureBase = {
            id: 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ', visibility: 'public', lifecycle_status: 'ready',
            deleted_at: null, review_status: null, review_category: null, mime_type: 'image/jpeg', is_public: undefined,
        };
        assert.strictEqual(aiActivity.isEligibleImageObject(pureBase), true);
        assert.strictEqual(aiActivity.isEligibleImageObject({ ...pureBase, id: 'has space' }), false);
        assert.strictEqual(aiActivity.isEligibleImageObject({ ...pureBase, mime_type: null }), false, 'unknown media type is not an eligible image');
        for (const [key, value] of [
            ['visibility', 'unlisted'], ['visibility', 'private'], ['visibility', 'link'], ['visibility', 'people'],
            ['visibility', undefined], ['visibility', 'unknown'], ['lifecycle_status', 'uploading'], ['lifecycle_status', 'failed'],
            ['deleted_at', '2026-12-20 00:00:00'], ['review_status', 'pending'], ['review_status', 'hidden'], ['review_status', 'quarantined'],
            ['review_category', 'sex_acts'], ['review_category', 'minor_sexual'], ['mime_type', 'video/mp4'], ['is_public', 0],
        ]) assert.strictEqual(aiActivity.isEligibleImageObject({ ...pureBase, [key]: value }), false, `${key}=${value} is not eligible`);
        console.log('✅ envelope: Contracts ai.activity@1, minute floor, bounded object id, fail-closed eligibility');

        await db.upsertApp({ app_id: 'media-hub', api_key: 'mh-key-ai-activity' });
        await db.upsertApp({ app_id: 'live', api_key: 'live-key-ai-activity' });
        const sandbox = (await db.ensureProjectTenant('prj_01TESTAIACTIVITY00000001', 'sandbox', 1024)).app_id;
        outbox = events.init({ eventsUrl: base, clientSecret: 's', networkUrl: base, intervalMs: 3600000 });
        assert.ok(outbox);

        const allEnvelopes = async () => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
            .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));
        const aiEnvelopes = async () => (await allEnvelopes()).filter((e) => e.event_type === 'ai.activity');
        const aiCount = async () => (await aiEnvelopes()).length;

        // ── 1. AI answers ──
        let answer = { rotation: 90, confidence: 0.9 };
        let aiMode = 'vision';
        let answered = true;
        let httpStatus = 200;
        let throwAsk = false;
        let asked = 0;
        const fetchImpl = async (url) => {
            if (String(url).includes('/oauth/token')) {
                return new Response(JSON.stringify({ access_token: 'test-token', token_type: 'Bearer', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            asked++;
            if (throwAsk) throw new Error('OpenVibe.AI is offline');
            if (httpStatus !== 200) return new Response(JSON.stringify({}), { status: httpStatus, headers: { 'content-type': 'application/json' } });
            const body = aiMode === 'off'
                ? { method: 'off' }
                : { method: 'vision', answered, ...answer, setting: { confidence: 0.8 }, model: 'SECRET_MODEL', receipt_id: 'SECRET_RECEIPT', cost_usd: 0.0001 };
            return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        };
        const resetAi = () => { answer = { rotation: 90, confidence: 0.9 }; aiMode = 'vision'; answered = true; httpStatus = 200; throwAsk = false; };
        const detectorConfig = {
            ...config,
            ai: { internalUrl: 'http://ai.test', clientSecret: 's', clientId: 'media', audience: 'openvibe.ai', timeoutMs: 5000 },
            orientation: { enabled: true },
        };
        let nowMs = Date.parse('2026-12-20T00:00:00.000Z');
        const nextTime = () => { nowMs += 3600000; return nowMs; };
        const makeDetector = (cfg = detectorConfig) => createDetector({ config: cfg, db, fetchImpl, log: { warn: () => {} }, clock: { now: () => nowMs } });

        const imageBytes = await sharp({ create: { width: 30, height: 20, channels: 3, background: '#3c3' } }).jpeg().toBuffer();
        async function picture({ app = 'media-hub', visibility = 'public', lifecycle = 'ready', metadata = {}, mime = 'image/jpeg', kind = 'file', legacyRef = null } = {}) {
            const id = await model.createObject({
                app_id: app, namespace: app, kind, owner_subject: SUBJECT, visibility, lifecycle_status: lifecycle,
                mime_type: mime, size_bytes: imageBytes.length, content_hash: sha(imageBytes), legacy_ref: legacyRef,
                metadata: { title: 'SECRET_TITLE', description: 'SECRET_DESCRIPTION', ...metadata },
            });
            fs.mkdirSync(config.objects.path, { recursive: true });
            const key = path.join(config.objects.path, `${id}.jpg`);
            fs.writeFileSync(key, imageBytes);
            await model.updateObject(id, { canonical_provider: 'local', canonical_key: key });
            await model.upsertLocation(id, { provider: 'local', key, state: 'present', size_bytes: imageBytes.length, checksum: sha(imageBytes), verified: true });
            return { id, key, obj: await model.getObject(id) };
        }

        // ── 2. A public ready picture turned by AI emits exactly one valid public envelope in the outbox transaction ──
        resetAi();
        nextTime();
        const pub = await picture({ visibility: 'public', metadata: { prompt: 'SECRET_PROMPT', output: 'SECRET_OUTPUT', exif: 'SECRET_EXIF' } });
        const beforePub = await aiCount();
        const realEnqueue = outbox.enqueue;
        const enqueueInTx = [];
        outbox.enqueue = async (t, envelope) => { enqueueInTx.push(raw.inTransaction()); return await realEnqueue(t, envelope); };
        const turned = await makeDetector().detect(pub.obj);
        outbox.enqueue = realEnqueue;
        assert.strictEqual(turned.status, 'turned', JSON.stringify(turned));
        assert.strictEqual(turned.turned, true);
        assert.deepStrictEqual(enqueueInTx, [true], 'the ai.activity outbox row is written inside a transaction');
        const afterPub = await aiEnvelopes();
        assert.strictEqual(afterPub.length, beforePub + 1, 'one event for one successful AI action');
        const e = afterPub[afterPub.length - 1];
        assert.strictEqual(e.event_type, 'ai.activity');
        assert.strictEqual(e.source, 'media');
        assert.strictEqual(e.visibility, 'internal');
        assert.strictEqual(e.priority, 'low');
        assert.deepStrictEqual(e.actor, { type: 'service', id: 'media' });
        assert.deepStrictEqual(e.subject, { type: 'service', id: 'media' });
        assert.ok(contracts.validate('ai.activity@1', e.payload).valid, JSON.stringify(contracts.validate('ai.activity@1', e.payload).errors));
        assert.deepStrictEqual(e.payload, {
            kind: 'image', site: 'media', at: aiActivity.minuteFloor(nowMs), counts: { actions: 1 }, actor: null,
        });
        assert.deepStrictEqual(Object.keys(e.payload).sort(), ['actor', 'at', 'counts', 'kind', 'site']);
        const eventJson = JSON.stringify(e);
        assert.ok(!eventJson.includes(pub.id), 'raw envelope never carries the media object id');
        for (const secret of ['SECRET_TITLE', 'SECRET_DESCRIPTION', 'SECRET_PROMPT', 'SECRET_OUTPUT', 'SECRET_EXIF', 'SECRET_MODEL', 'SECRET_RECEIPT']) {
            assert.ok(!eventJson.includes(secret), `event must not leak ${secret}`);
        }
        assert.ok(!/orientation_|confidence|receipt|cost_usd|app_id|owner|metadata/.test(eventJson), 'no AI metadata or tenant fields in the event');
        const pubMd = model.parseJson((await model.getObject(pub.id)).metadata, {});
        assert.strictEqual(pubMd.orientation_status, 'orientation applied by model');
        assert.strictEqual(pubMd.rotation, 90);
        // A retried detect on the settled picture does not ask AI again and emits nothing.
        const askedAfterTurn = asked;
        const retried = await makeDetector().detect(await model.getObject(pub.id));
        assert.deepStrictEqual([retried.scanned, retried.reason], [false, 'already_settled']);
        assert.strictEqual(asked, askedAfterTurn);
        assert.strictEqual(await aiCount(), beforePub + 1, 'no duplicate event for a settled picture');
        console.log('✅ public ready picture: one ai.activity in the outbox transaction, anonymous and content-free');

        // ── 3. Upright and below-confidence answers also count as usable AI observations that updated metadata ──
        resetAi();
        answer = { rotation: 0, confidence: 0.95 };
        nextTime();
        const uprightPic = await picture({ visibility: 'public' });
        const beforeUpright = await aiCount();
        const upright = await makeDetector().detect(uprightPic.obj);
        assert.deepStrictEqual([upright.status, upright.turned, upright.scanned], ['upright', false, true]);
        assert.strictEqual(await aiCount(), beforeUpright + 1, 'upright usable answer is one action');
        const uprightEv = (await aiEnvelopes()).at(-1);
        assert.strictEqual(uprightEv.payload.at, aiActivity.minuteFloor(nowMs));
        assert.strictEqual(uprightEv.payload.kind, 'image');
        const uprightRetry = await makeDetector().detect(await model.getObject(uprightPic.id));
        assert.deepStrictEqual([uprightRetry.scanned, uprightRetry.reason], [false, 'already_settled']);
        assert.strictEqual(await aiCount(), beforeUpright + 1);

        resetAi();
        answer = { rotation: 180, confidence: 0.4 };
        nextTime();
        const lowPic = await picture({ visibility: 'public' });
        const beforeLow = await aiCount();
        const low = await makeDetector().detect(lowPic.obj);
        assert.deepStrictEqual([low.status, low.turned, low.rotation], ['below_confidence', false, 180]);
        assert.strictEqual(await aiCount(), beforeLow + 1, 'usable below-confidence answer is one action and keeps the picture unknown');
        const lowMd = model.parseJson((await model.getObject(lowPic.id)).metadata, {});
        assert.strictEqual(lowMd.orientation_status, 'orientation unknown');
        assert.strictEqual(lowMd.orientation_model_confidence, 0.4);
        const askedBeforeRelook = asked;
        nextTime();
        const relook = await makeDetector().detect(await model.getObject(lowPic.id));
        assert.strictEqual(relook.status, 'below_confidence');
        assert.strictEqual(asked, askedBeforeRelook + 1, 'a later look asks AI again');
        assert.strictEqual(await aiCount(), beforeLow + 2, 'a new successful observation on the still-unknown picture is another action');
        console.log('✅ upright and below-confidence counts; settled pictures never duplicate');

        // ── 4. Dry-run, disabled, off, budget, unavailable, unreadable and model errors emit nothing ──
        const noEventPic = await picture({ visibility: 'public' });
        async function noEvent(label, setup, run, expectAsked) {
            resetAi();
            if (setup) setup();
            nextTime();
            const before = await aiCount();
            const askedBefore = asked;
            const out = await run();
            assert.ok(out, `${label}: detect returned`);
            assert.strictEqual(await aiCount(), before, `${label}: no ai.activity event`);
            if (expectAsked != null) assert.strictEqual(asked - askedBefore, expectAsked, `${label}: model ask count`);
            return out;
        }
        const dry = await noEvent('dry-run', null, () => makeDetector().detect(noEventPic.obj, { apply: false }), 0);
        assert.deepStrictEqual([dry.scanned, dry.turned, dry.rotation], [true, false, null]);
        const offCfg = { ...detectorConfig, orientation: { enabled: false } };
        const disabledOut = await noEvent('disabled', null, () => makeDetector(offCfg).detect(noEventPic.obj), 0);
        assert.deepStrictEqual([disabledOut.scanned, disabledOut.reason], [false, 'disabled']);
        const offOut = await noEvent('model off', () => { aiMode = 'off'; }, () => makeDetector().detect(noEventPic.obj), 1);
        assert.deepStrictEqual([offOut.scanned, offOut.reason], [false, 'off']);
        const budgetOut = await noEvent('budget', () => { httpStatus = 429; }, () => makeDetector().detect(noEventPic.obj), 1);
        assert.deepStrictEqual([budgetOut.scanned, budgetOut.reason], [false, 'budget']);
        const unansweredOut = await noEvent('unanswered', () => { answered = false; }, () => makeDetector().detect(noEventPic.obj), 1);
        assert.deepStrictEqual([unansweredOut.status, unansweredOut.turned], ['unavailable', false]);
        const errorOut = await noEvent('network error', () => { throwAsk = true; }, () => makeDetector().detect(noEventPic.obj), 1);
        assert.deepStrictEqual([errorOut.status, errorOut.turned], ['unavailable', false]);
        const unusableOut = await noEvent('unreadable answer', () => { answer = { rotation: 45, confidence: 0.9 }; }, () => makeDetector().detect(noEventPic.obj), 1);
        assert.deepStrictEqual([unusableOut.status, unusableOut.turned, unusableOut.rotation, unusableOut.confidence], ['unreadable', false, null, null]);
        const unusableMd = model.parseJson((await model.getObject(noEventPic.id)).metadata, {});
        assert.strictEqual(unusableMd.orientation_reason, 'model answer unusable');
        console.log('✅ no event for dry-run/disabled/off/budget/unavailable/unreadable/model errors');

        // ── 5. Private, unlisted, people/link, unknown, deleted, quarantined/pending/hidden, held, non-ready,
        //       sandbox, missing app/object and app mismatch produce no event (private work never counted) ──
        nextTime();
        resetAi();
        const privPic = await picture({ visibility: 'private' });
        const beforePriv = await aiCount();
        const privRecord = await aiActivity.recordImageActivity({ object: privPic.obj, appId: 'media-hub', at: nowMs });
        assert.strictEqual(privRecord, null);
        const privDetect = await makeDetector().detect(privPic.obj);
        assert.strictEqual(privDetect.status, 'turned', 'orientation still turns private pictures for their owner');
        assert.strictEqual(await aiCount(), beforePriv, 'private picture AI work is never counted');

        const unlistedPic = await picture({ visibility: 'unlisted' });
        assert.strictEqual(await aiActivity.recordImageActivity({ object: unlistedPic.obj, appId: 'media-hub', at: nowMs }), null);
        assert.strictEqual(await aiCount(), beforePriv, 'unlisted/link picture: no event');

        const unknownPic = await picture({ visibility: 'public' });
        assert.strictEqual(aiActivity.isEligibleImageObject({ ...(await model.getObject(unknownPic.id)), visibility: 'somewhere' }), false);
        const badMimePic = await picture({ visibility: 'public', mime: 'video/mp4' });
        assert.strictEqual(await aiActivity.recordImageActivity({ object: badMimePic.obj, appId: 'media-hub', at: nowMs }), null, 'non-image object: no event');

        const deletedPic = await picture({ visibility: 'public' });
        await model.softDelete(await model.getObject(deletedPic.id), { by: 'test' });
        assert.strictEqual(await aiActivity.recordImageActivity({ object: deletedPic.obj, appId: 'media-hub', at: nowMs }), null, 'deleted object: no event');

        const quarantinedPic = await picture({ visibility: 'public' });
        await db.run("UPDATE media_objects SET review_status = 'quarantined', review_category = 'minor_sexual' WHERE id = ?", [quarantinedPic.id]);
        assert.strictEqual(await aiActivity.recordImageActivity({ object: quarantinedPic.obj, appId: 'media-hub', at: nowMs }), null, 'quarantined object: no event');
        await db.run("UPDATE media_objects SET review_status = 'pending', review_category = NULL WHERE id = ?", [quarantinedPic.id]);
        assert.strictEqual(await aiActivity.recordImageActivity({ object: quarantinedPic.obj, appId: 'media-hub', at: nowMs }), null, 'pending review object: no event');
        await db.run("UPDATE media_objects SET review_status = 'hidden', review_category = 'sex_acts' WHERE id = ?", [quarantinedPic.id]);
        assert.strictEqual(await aiActivity.recordImageActivity({ object: quarantinedPic.obj, appId: 'media-hub', at: nowMs }), null, 'hidden/moderated object: no event');

        const heldPic = await picture({ visibility: 'public' });
        await model.placeHold({ object_id: heldPic.id, kind: 'moderation', reason: 'test hold', placed_by: SUBJECT });
        assert.strictEqual(await aiActivity.recordImageActivity({ object: heldPic.obj, appId: 'media-hub', at: nowMs }), null, 'held object: no event');

        const notReadyPic = await picture({ visibility: 'public', lifecycle: 'uploading' });
        assert.strictEqual(await aiActivity.recordImageActivity({ object: notReadyPic.obj, appId: 'media-hub', at: nowMs }), null, 'non-ready object: no event');

        const sandboxPic = await picture({ app: sandbox, visibility: 'public' });
        assert.strictEqual(await aiActivity.recordImageActivity({ object: sandboxPic.obj, appId: sandbox, at: nowMs }), null, 'sandbox tenant: no event');

        const ghostPic = await picture({ app: 'no-such-app', visibility: 'public' });
        assert.strictEqual(await aiActivity.recordImageActivity({ object: ghostPic.obj, appId: 'no-such-app', at: nowMs }), null, 'missing app: no event');

        const mismatched = await picture({ visibility: 'public' });
        assert.strictEqual(await aiActivity.recordImageActivity({ object: mismatched.obj, appId: 'live', at: nowMs }), null, 'app mismatch: no event');
        assert.strictEqual(await aiActivity.recordImageActivity({ object: { id: 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ' }, appId: 'media-hub', at: nowMs }), null, 'missing object: no event');
        assert.strictEqual(await aiActivity.recordImageActivity({ object: null, appId: 'media-hub', at: nowMs }), null, 'no object: no event');

        // Projected VOD with a people/link share audience is not public work even if its columns still say public.
        const vodRow = await db.run(`INSERT INTO vods (app_id, title, file_path, visibility, is_public, duration_seconds)
            VALUES ('live', 'SECRET_VOD', ?, 'public', 1, 0) RETURNING id`, [path.join(tmp, 'secret.webm')]);
        const vodId = Number(vodRow.lastInsertRowid);
        const legacyId = await model.createObject({
            app_id: 'live', namespace: 'live', kind: 'vod', owner_subject: SUBJECT, visibility: 'public', lifecycle_status: 'ready',
            mime_type: 'image/jpeg', size_bytes: imageBytes.length, content_hash: sha(imageBytes),
            legacy_ref: `legacy:live:vod:${vodId}`, metadata: { title: 'SECRET_VOD' },
        });
        for (const audience of ['people', 'link']) {
            await db.run(`INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media', 'vod', ?, '{}'::jsonb, ?)
                ON CONFLICT(service, kind, resource_id) DO UPDATE SET audience = excluded.audience`, [String(vodId), audience]);
            assert.strictEqual(await aiActivity.recordImageActivity({ object: { id: legacyId }, appId: 'live', at: nowMs }), null, `${audience} share: no event`);
        }
        assert.strictEqual(await aiCount(), beforePriv, 'no event for any ineligible object');
        console.log('✅ ineligible objects and tenants emit nothing (private, unlisted/link/people, deleted, moderated, held, non-ready, sandbox, missing app/object)');

        // ── 6. In an ambient transaction the event joins and rolls back with it; outbox failure never breaks orientation ──
        const rollbackPic = await picture({ visibility: 'public' });
        const beforeRollback = await aiCount();
        let joined = null;
        await assert.rejects(async () => await raw.tx(async () => {
            joined = await aiActivity.recordImageActivity({ object: rollbackPic.obj, appId: 'media-hub', at: nextTime() });
            assert.ok(joined && joined.event_id, 'recordImageActivity queues in the caller transaction');
            throw new Error('rollback media ai activity');
        }), /rollback media ai activity/);
        assert.strictEqual(await aiCount(), beforeRollback, 'a rolled-back transaction leaves no ai.activity row');

        resetAi();
        nextTime();
        const failurePic = await picture({ visibility: 'public' });
        const beforeFailure = await aiCount();
        const realEnqueue2 = outbox.enqueue;
        outbox.enqueue = async () => { throw new Error('outbox insert failed'); };
        let failedOut = null;
        try {
            failedOut = await makeDetector().detect(failurePic.obj);
        } finally {
            outbox.enqueue = realEnqueue2;
        }
        assert.strictEqual(failedOut.status, 'turned', 'orientation still answers and turns when the outbox fails');
        assert.strictEqual(failedOut.turned, true);
        assert.strictEqual(await aiCount(), beforeFailure, 'no event was committed for the failed outbox insert');
        const failedMd = model.parseJson((await model.getObject(failurePic.id)).metadata, {});
        assert.strictEqual(failedMd.orientation_status, 'orientation applied by model');
        assert.strictEqual(failedMd.rotation, 90, 'the turn commits even though its event insert was swallowed');
        console.log('✅ transaction join/rollback and swallowed outbox failure keep orientation intact');

        // ── 7. With Media's outbox disabled the picture still turns and no event is written ──
        events._reset();
        outbox = null;
        assert.strictEqual(events.init({ eventsUrl: '', clientSecret: '' }), null);
        resetAi();
        nextTime();
        const offOutboxPic = await picture({ visibility: 'public' });
        const rowsBeforeOff = Number((await raw.prepare('SELECT COUNT(*) AS n FROM event_outbox').get()).n);
        const turnedNoOutbox = await makeDetector().detect(offOutboxPic.obj);
        assert.strictEqual(turnedNoOutbox.status, 'turned');
        assert.strictEqual(turnedNoOutbox.turned, true);
        const rowsAfterOff = Number((await raw.prepare('SELECT COUNT(*) AS n FROM event_outbox').get()).n);
        assert.strictEqual(rowsAfterOff, rowsBeforeOff, 'outbox off: no new row');
        console.log('✅ outbox off: orientation still succeeds and writes no outbox row');

        console.log('\n✅ All media ai.activity tests passed');
        events._reset();
        await new Promise((resolve) => stub.close(resolve));
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        process.exit(0);
    } catch (err) {
        events._reset();
        try { await new Promise((resolve) => stub.close(resolve)); } catch { /* already closed */ }
        try { await db.close(); } catch { /* closed */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* absent */ }
        console.error(err);
        process.exit(1);
    }
})().catch((err) => { console.error(err); process.exit(1); });
