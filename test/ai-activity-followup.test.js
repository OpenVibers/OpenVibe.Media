'use strict';
// Codex 3 review follow-up for Media's ai.activity producer (PR #772):
// - real Events acceptance (internal, anonymous service metadata, ai.activity@1) and Network rollup dedup;
// - eligibility rechecked at dispatch, commit and delivery, including mid-flight publish/withdraw and
//   withdrawn/held/moderated/deleted/non-ready/sandbox/legacy files before delivery;
// - source-revision bound commits: overlapping 90/90 and 90/180 answers rotate once, one event; manual
//   pixel/metadata edits and retries win over stale answers; legitimate re-look still counts once;
// - upload and batch --apply with Events on/off and event/binding rollback on failure.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const sharp = require('sharp');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-ai-orientation-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'), OBJECTS_PATH: dir('objects'),
        MEDIA_PUBLIC_URL: 'https://media.test', MEDIA_SIGNING_SECRET: 'test-signing-secret',
        MEDIA_OBJECT_MAX_MB: '1', MEDIA_PGLITE_DIR: dir('pglite'),
        OV_OAUTH_CLIENT_SECRET: 's', OV_AI_INTERNAL_URL: 'http://ai.test',
        OV_NETWORK_INTERNAL_URL: 'http://network.test', OV_NETWORK_URL: 'https://openvibe.network',
        MEDIA_ORIENTATION: 'on',
    });

    const nativeFetch = globalThis.fetch;
    const aiToken = () => new Response(JSON.stringify({ access_token: 'test-token', token_type: 'Bearer', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
    const aiResponse = (answer) => new Response(JSON.stringify({
        method: 'vision', answered: true, ...answer, setting: { confidence: 0.8 },
        model: 'SECRET_MODEL', receipt_id: 'SECRET_RECEIPT', cost_usd: 0.0001,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    globalThis.fetch = async (url, opts) => {
        const s = String(url);
        if (s.includes('http://network.test/oauth/token')) return aiToken();
        if (s.includes('http://ai.test/api/v1/vision/orientation')) return aiResponse({ rotation: 90, confidence: 0.9 });
        return nativeFetch(url, opts);
    };

    const contracts = require('openvibe-contracts');
    const db = require('../server/db/database');
    const config = require('../server/config');
    const model = require('../server/objects/model');
    const events = require('../server/events');
    const aiActivity = require('../server/ai-activity');
    const { createDetector } = require('../server/images/ai-orientation');
    const { rotateObject } = require('../server/images/rotate');
    const { runScript } = require('./helpers/run-script');
    await db.initDb();
    const raw = db.getDb();
    const localKey = async (id) => {
        const row = await raw.prepare("SELECT key FROM media_locations WHERE object_id = ? AND provider = 'local'").get(id);
        return row && row.key;
    };
    const SUBJECT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

    // Realistic Events stub: accepts only internal, anonymous service-metadata ai.activity@1 from media,
    // deduplicates by event_id like Events#523, and feeds a Network rollup consumer that also dedupes by id.
    const accepted = [];
    const rejected = [];
    let rejectActivity = null;
    const eventIds = new Map();
    const networkSeen = new Set();
    const networkRollup = { events: 0, actions: 0 };
    const consumeNetwork = (env) => {
        if (networkSeen.has(env.event_id)) return { duplicate: true };
        networkSeen.add(env.event_id);
        networkRollup.events += 1;
        networkRollup.actions += Number(env.payload.counts.actions) || 0;
        return { duplicate: false };
    };
    const stub = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
            if (req.method !== 'POST' || req.url !== '/api/v1/events') { res.statusCode = 404; return res.end('{}'); }
            let parsed = {};
            try { parsed = JSON.parse(body || '{}'); } catch { res.statusCode = 400; return res.end('{}'); }
            const list = Array.isArray(parsed.events) ? parsed.events : [parsed];
            const results = [];
            for (const env of list) {
                if (env && env.event_type === 'ai.activity' && rejectActivity) {
                    res.statusCode = rejectActivity.status;
                    return res.end(JSON.stringify({ code: rejectActivity.code, status: rejectActivity.status, title: 'refused' }));
                }
                if (!env || env.event_type !== 'ai.activity') {
                    // Other Media events (uploads, moderation actions) pass through; only ai.activity is under test here.
                    const duplicate = eventIds.has(env && env.event_id);
                    if (!duplicate) eventIds.set(env && env.event_id, env);
                    results.push({ event_id: env && env.event_id, duplicate, cursor: 'cursor' });
                    continue;
                }
                const bad = env.source !== 'media' || env.visibility !== 'internal' || env.version !== 1
                    || env.actor?.type !== 'service' || env.actor?.id !== 'media'
                    || env.subject?.type !== 'service' || env.subject?.id !== 'media'
                    || env.payload?.actor !== null || env.payload?.site !== 'media'
                    || !contracts.validate('ai.activity@1', env.payload).valid;
                if (bad) {
                    rejected.push(env);
                    res.statusCode = 403;
                    return res.end(JSON.stringify({ code: 'events.invalid_activity' }));
                }
                const duplicate = eventIds.has(env.event_id);
                if (!duplicate) { eventIds.set(env.event_id, env); accepted.push(env); }
                results.push({ event_id: env.event_id, duplicate, cursor: 'cursor' });
            }
            return res.end(JSON.stringify(Array.isArray(parsed.events) ? { results } : results[0]));
        });
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;

    let outbox = null;
    let nowMs = Date.parse('2026-12-20T00:00:00.000Z');
    const nextTime = () => { nowMs += 3600000; return nowMs; };
    const detectorConfig = {
        ...config,
        ai: { internalUrl: 'http://ai.test', clientSecret: 's', clientId: 'media', audience: 'openvibe.ai', timeoutMs: 5000 },
        orientation: { enabled: true },
    };
    const makeDetector = (opts = {}) => createDetector({
        config: detectorConfig, db, fetchImpl: globalThis.fetch, log: { warn: () => {} },
        clock: { now: () => nowMs }, ...opts,
    });

    const imageBytes = await sharp({ create: { width: 30, height: 20, channels: 3, background: '#3c3' } }).jpeg().toBuffer();
    async function picture({ app = 'media-hub', visibility = 'public', lifecycle = 'ready', metadata = {}, mime = 'image/jpeg', legacyRef = null, unknown = false } = {}) {
        const id = await model.createObject({
            app_id: app, namespace: app, kind: 'file', owner_subject: SUBJECT, visibility, lifecycle_status: lifecycle,
            mime_type: mime, size_bytes: imageBytes.length, content_hash: sha(imageBytes), legacy_ref: legacyRef,
            metadata: { title: 'SECRET_TITLE', description: 'SECRET_DESCRIPTION', ...(unknown ? { orientation_status: 'orientation unknown' } : {}), ...metadata },
        });
        fs.mkdirSync(config.objects.path, { recursive: true });
        const key = path.join(config.objects.path, `${id}.jpg`);
        fs.writeFileSync(key, imageBytes);
        await model.updateObject(id, { canonical_provider: 'local', canonical_key: key });
        await model.upsertLocation(id, { provider: 'local', key, state: 'present', size_bytes: imageBytes.length, checksum: sha(imageBytes), verified: true });
        return { id, key, obj: await model.getObject(id) };
    }
    const envelopes = async () => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));
    const aiEnvelopes = async () => (await envelopes()).filter((e) => e.event_type === 'ai.activity');
    const bindingCount = async () => Number((await raw.prepare('SELECT COUNT(*) AS n FROM media_ai_activity_bindings').get()).n);

    try {
        await db.upsertApp({ app_id: 'media-hub', api_key: 'mh-key-ai-followup' });
        await db.upsertApp({ app_id: 'live', api_key: 'live-key-ai-followup' });
        const sandbox = (await db.ensureProjectTenant('prj_01TESTAIFOLLOWUP00000001', 'sandbox', 1024)).app_id;

        // Fresh writer/relay per scenario, stopped so flush() is explicit.
        const startOutbox = async (opts = {}) => {
            events._reset();
            outbox = events.init({ eventsUrl: base, clientSecret: 's', networkUrl: base, intervalMs: 3600000, ...opts });
            assert.ok(outbox);
            await outbox.stop();
            return outbox;
        };
        await startOutbox();

        // ── 1/2. Accepted internal delivery, anonymous envelope, Network dedup on redelivery ──
        nextTime();
        const deliveredPic = await picture({ unknown: true });
        const turned = await makeDetector().detect(deliveredPic.obj);
        assert.deepStrictEqual([turned.status, turned.turned], ['turned', true]);
        const beforeFlush = await aiEnvelopes();
        const queued = beforeFlush.at(-1);
        assert.strictEqual(queued.visibility, 'internal');
        assert.deepStrictEqual(queued.subject, { type: 'service', id: 'media' });
        assert.ok(!JSON.stringify(queued).includes(deliveredPic.id), 'queued envelope is not picture-linked');
        assert.strictEqual(await bindingCount(), 1, 'internal object binding is stored alongside the outbox row');
        await outbox.flush();
        assert.strictEqual(accepted.length, 1, 'Events accepted the internal anonymous event');
        assert.strictEqual(rejected.length, 0, 'no public/picture-linked or malformed envelope was offered');
        assert.strictEqual(await bindingCount(), 0, 'binding is removed after delivery');
        assert.strictEqual((await outbox.pending()), 0);
        assert.deepStrictEqual(consumeNetwork(accepted[0]), { duplicate: false });
        assert.deepStrictEqual([networkRollup.events, networkRollup.actions], [1, 1]);
        // Events/Network redelivery of the same event id is deduplicated, not counted twice.
        const retry = await nativeFetch(`${base}/api/v1/events`, {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' }, body: JSON.stringify(accepted[0]),
        });
        const retryBody = await retry.json();
        assert.strictEqual(retryBody.duplicate, true, 'Events answers a repeated event_id as duplicate');
        assert.deepStrictEqual(consumeNetwork(accepted[0]), { duplicate: true });
        assert.deepStrictEqual([networkRollup.events, networkRollup.actions], [1, 1], 'Network rollup counts the event once');
        assert.ok(!JSON.stringify(accepted[0]).includes(deliveredPic.id));
        console.log('✅ internal anonymous event accepted; Events/Network deduplicate redelivery once');

        // ── 3a. Eligibility at delivery: withdrawn/held/moderated/deleted/non-ready/sandbox/legacy rows are skipped ──
        nextTime();
        const deliveryCases = [
            ['private', async (pic) => { await raw.prepare('UPDATE media_objects SET visibility = ? WHERE id = ?').run('private', pic.id); }],
            ['unlisted', async (pic) => { await raw.prepare('UPDATE media_objects SET visibility = ? WHERE id = ?').run('unlisted', pic.id); }],
            ['held', async (pic) => { await model.placeHold({ object_id: pic.id, kind: 'moderation', reason: 'withdraw before delivery', placed_by: SUBJECT }); }],
            ['moderated', async (pic) => { await raw.prepare("UPDATE media_objects SET review_status = 'quarantined', review_category = 'minor_sexual' WHERE id = ?").run(pic.id); }],
            ['deleted', async (pic) => { await raw.prepare("UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = ov_now() WHERE id = ?").run(pic.id); }],
            ['non-ready', async (pic) => { await raw.prepare("UPDATE media_objects SET lifecycle_status = 'uploading' WHERE id = ?").run(pic.id); }],
            ['sandbox', async (pic) => { await raw.prepare('UPDATE media_objects SET app_id = ? WHERE id = ?').run(sandbox, pic.id); }],
        ];
        for (const [label, withdraw] of deliveryCases) {
            const pic = await picture({ unknown: false });
            const queuedRow = await raw.tx(async () => await aiActivity.recordImageActivity({ object: pic.obj, appId: 'media-hub', at: nextTime() }));
            assert.ok(queuedRow && queuedRow.event_id, `${label}: event queued while public`);
            await withdraw(pic);
            const beforeAccepted = accepted.length;
            await outbox.flush();
            assert.strictEqual(accepted.length, beforeAccepted, `${label}: withdrawn event is not delivered`);
            assert.strictEqual(await bindingCount(), 0, `${label}: binding is cleared after skip`);
            assert.strictEqual(await outbox.pending(), 0, `${label}: skipped row is settled, not retried forever`);
        }
        // Legacy projected VOD whose share audience becomes non-public before delivery is skipped too.
        const vodRow = await raw.prepare(`INSERT INTO vods (app_id, title, file_path, visibility, is_public, duration_seconds)
            VALUES ('live', 'SECRET_VOD', ?, 'public', 1, 0) RETURNING id`).get(path.join(tmp, 'secret.webm'));
        const legacy = await picture({ app: 'live', legacyRef: `legacy:live:vod:${Number(vodRow.id)}` });
        await raw.prepare("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('media', 'vod', ?, '{}'::jsonb, 'public')")
            .run(String(vodRow.id));
        const legacyQueued = await raw.tx(async () => await aiActivity.recordImageActivity({ object: legacy.obj, appId: 'live', at: nextTime() }));
        assert.ok(legacyQueued && legacyQueued.event_id);
        await raw.prepare("UPDATE shares SET audience = 'people' WHERE service = 'media' AND kind = 'vod' AND resource_id = ?").run(String(vodRow.id));
        const acceptedBeforeLegacy = accepted.length;
        await outbox.flush();
        assert.strictEqual(accepted.length, acceptedBeforeLegacy, 'legacy share withdrawn before delivery is not delivered');
        console.log('✅ delivery rechecks all eligibility states and skips withdrawn work');

        // One queued activity is withdrawn during token authorization. In the same flush another
        // activity gets a transient storage failure, and an ordinary event must still settle.
        const handoff = await picture();
        const transient = await picture();
        let startAuth, releaseAuth;
        const authStarted = new Promise((resolve) => { startAuth = resolve; });
        const authGate = new Promise((resolve) => { releaseAuth = resolve; });
        await startOutbox({
            fetchImpl: async (url, opts) => {
                if (String(url) === base + '/oauth/token') { startAuth(); await authGate; }
                return nativeFetch(url, opts);
            },
        });
        const keepRows = await raw.tx(async () => ({
            withdrawn: await aiActivity.recordImageActivity({ object: handoff.obj, at: nextTime() }),
            transient: await aiActivity.recordImageActivity({ object: transient.obj, at: nextTime() }),
            normal: await events.record('storage.recovered', null, { kind: 'local' }),
        }));
        assert.ok(keepRows.withdrawn && keepRows.transient && keepRows.normal);
        const realPrepare = raw.prepare;
        raw.prepare = (sql) => {
            const stmt = realPrepare(sql);
            if (!sql.includes('FROM media_ai_activity_bindings WHERE event_id')) return stmt;
            return { ...stmt, async get(eventId) {
                if (eventId === keepRows.transient.event_id) throw new Error('synthetic temporary activity lookup failure');
                return stmt.get(eventId);
            } };
        };
        const flushHandoff = outbox.flush();
        try {
            await authStarted;
            await raw.prepare("UPDATE media_objects SET visibility = 'private' WHERE id = ?").run(handoff.id);
            releaseAuth();
            await flushHandoff;
            assert.strictEqual(eventIds.has(keepRows.withdrawn.event_id), false, 'last-moment withdrawal is never offered');
            assert.strictEqual(eventIds.has(keepRows.transient.event_id), false);
            assert.strictEqual(eventIds.has(keepRows.normal.event_id), true, 'ordinary Events continue during a transient activity lookup failure');
            const state = await raw.prepare('SELECT sent_at, last_error FROM event_outbox WHERE event_id = ?').get(keepRows.transient.event_id);
            assert.strictEqual(state.sent_at, null);
            assert.match(state.last_error, /synthetic temporary activity lookup failure/);
            assert.strictEqual(await bindingCount(), 1, 'only retryable activity keeps a binding');
        } finally {
            releaseAuth();
            raw.prepare = realPrepare;
        }
        await raw.prepare('UPDATE event_outbox SET next_attempt_at = 0 WHERE event_id = ?').run(keepRows.transient.event_id);
        await outbox.flush();
        assert.strictEqual(accepted.filter((env) => env.event_id === keepRows.transient.event_id).length, 1);
        assert.strictEqual(await bindingCount(), 0);
        console.log('✅ token handoff rechecks withdrawal; an activity read failure retains only that binding and does not delay ordinary Events');

        // A permanent Events refusal is terminal: the outbox marks the row rejected and its picture
        // binding is cleared. A retryable failure keeps the binding until a later delivery succeeds;
        // unrelated events in the same transaction still settle.
        const permanentPic = await picture();
        const permanentRows = await raw.tx(async () => ({
            activity: await aiActivity.recordImageActivity({ object: permanentPic.obj, at: nextTime() }),
            normal: await events.record('storage.recovered', null, { kind: 'local' }),
        }));
        assert.ok(permanentRows.activity && permanentRows.normal);
        rejectActivity = { status: 403, code: 'events.invalid_activity' };
        const acceptedBeforePermanent = accepted.length;
        await outbox.flush();
        rejectActivity = null;
        assert.strictEqual(accepted.length, acceptedBeforePermanent, 'permanently refused activity is never accepted');
        assert.strictEqual(eventIds.has(permanentRows.activity.event_id), false);
        const permanentState = await raw.prepare('SELECT sent_at, rejected_at, last_error FROM event_outbox WHERE event_id = ?')
            .get(permanentRows.activity.event_id);
        assert.strictEqual(permanentState.sent_at, null);
        assert.ok(permanentState.rejected_at, 'permanent Events refusal marks the outbox row rejected');
        assert.match(String(permanentState.last_error), /events\.invalid_activity|403/);
        assert.strictEqual(await bindingCount(), 0, 'permanent rejection clears the picture binding');
        assert.strictEqual(eventIds.has(permanentRows.normal.event_id), true, 'unrelated event traffic still delivers');
        const retryPic = await picture();
        const retryActivity = await raw.tx(async () => await aiActivity.recordImageActivity({ object: retryPic.obj, at: nextTime() }));
        assert.ok(retryActivity && retryActivity.event_id);
        rejectActivity = { status: 503, code: 'events.unavailable' };
        await outbox.flush();
        rejectActivity = null;
        const retryState = await raw.prepare('SELECT sent_at, rejected_at, last_error FROM event_outbox WHERE event_id = ?')
            .get(retryActivity.event_id);
        assert.strictEqual(retryState.sent_at, null);
        assert.strictEqual(retryState.rejected_at, null, 'retryable failure is not terminal');
        assert.match(String(retryState.last_error), /events\.unavailable|503/);
        assert.strictEqual(await bindingCount(), 1, 'retryable failure keeps the picture binding');
        await raw.prepare('UPDATE event_outbox SET next_attempt_at = 0 WHERE event_id = ?').run(retryActivity.event_id);
        await outbox.flush();
        assert.strictEqual(accepted.filter((env) => env.event_id === retryActivity.event_id).length, 1);
        assert.strictEqual(await bindingCount(), 0, 'delivery after retry clears the pending binding');

        // Local settlement failure after a terminal rejection: the outbox row and its picture binding commit
        // atomically. The row stays unsettled (not falsely sent) and unrelated normal events still deliver.
        const settlePic = await picture();
        const settleRows = await raw.tx(async () => ({
            activity: await aiActivity.recordImageActivity({ object: settlePic.obj, at: nextTime() }),
            normal: await events.record('storage.recovered', null, { kind: 'local' }),
        }));
        assert.ok(settleRows.activity && settleRows.normal);
        rejectActivity = { status: 403, code: 'events.invalid_activity' };
        const realQuery = raw.query;
        let failedSettle = false;
        raw.query = async (sql, params) => {
            if (!failedSettle && /SET\s+rejected_at/.test(String(sql)) && /DELETE FROM media_ai_activity_bindings/.test(String(sql))) {
                failedSettle = true;
                throw new Error('synthetic local settlement failure');
            }
            return await realQuery(sql, params);
        };
        try {
            await assert.rejects(outbox.flush(), /synthetic local settlement failure/);
            assert.ok(failedSettle, 'local rejection settlement failure was simulated');
            assert.strictEqual(await bindingCount(), 1, 'binding survives a failed local rejection settlement');
            const pendingState = await raw.prepare('SELECT sent_at, rejected_at FROM event_outbox WHERE event_id = ?').get(settleRows.activity.event_id);
            assert.deepStrictEqual([pendingState.sent_at, pendingState.rejected_at], [null, null], 'failed settlement leaves the row unsettled, not sent');
            for (let i = 0; i < 100 && !eventIds.has(settleRows.normal.event_id); i++) await new Promise((r) => setTimeout(r, 5));
            assert.ok(eventIds.has(settleRows.normal.event_id), 'unrelated normal event still delivers during the activity settlement failure');
        } finally { raw.query = realQuery; }
        await raw.prepare('UPDATE event_outbox SET next_attempt_at = 0 WHERE event_id = ?').run(settleRows.activity.event_id);
        await outbox.flush();
        rejectActivity = null;
        const settledState = await raw.prepare('SELECT sent_at, rejected_at FROM event_outbox WHERE event_id = ?').get(settleRows.activity.event_id);
        assert.strictEqual(settledState.sent_at, null, 'a permanently rejected retry is never marked sent');
        assert.ok(settledState.rejected_at, 'permanent rejection settles on retry');
        assert.strictEqual(await bindingCount(), 0, 'binding clears atomically with the rejected settlement');
        console.log('✅ permanent rejection clears bindings; retryable failures keep them; unrelated events pass; settlement is atomic');

        // ── 3b. Mid-flight publication and withdrawal ──
        nextTime();
        let hook = null;
        const hookFetch = async (url, opts) => {
            const s = String(url);
            if (s.includes('http://network.test/oauth/token')) return aiToken();
            if (hook) { await hook(); hook = null; }
            return aiResponse({ rotation: 90, confidence: 0.9 });
        };
        // Private at dispatch, published while AI is answering: never counted.
        const latePub = await picture({ visibility: 'private', unknown: true });
        const beforeLatePub = (await aiEnvelopes()).length;
        hook = async () => { await raw.prepare("UPDATE media_objects SET visibility = 'public' WHERE id = ?").run(latePub.id); };
        const latePubOut = await makeDetector({ fetchImpl: hookFetch }).detect(latePub.obj);
        assert.deepStrictEqual([latePubOut.status, latePubOut.turned], ['turned', true], 'private picture still turns for its owner');
        assert.strictEqual((await aiEnvelopes()).length, beforeLatePub, 'private at dispatch, public mid-flight: no activity');
        // Public at dispatch, withdrawn while AI is answering: never counted.
        const lateWithdraw = await picture({ visibility: 'public', unknown: true });
        const beforeWithdraw = (await aiEnvelopes()).length;
        hook = async () => { await raw.prepare("UPDATE media_objects SET visibility = 'private' WHERE id = ?").run(lateWithdraw.id); };
        const withdrawOut = await makeDetector({ fetchImpl: hookFetch }).detect(lateWithdraw.obj);
        assert.deepStrictEqual([withdrawOut.status, withdrawOut.turned], ['turned', true], 'picture still turns for its owner');
        assert.strictEqual((await aiEnvelopes()).length, beforeWithdraw, 'public at dispatch, withdrawn mid-flight: no activity');
        console.log('✅ eligibility at dispatch and commit ignores mid-flight publication/withdrawal');

        // ── 4. Overlapping answers bind commits to the source revision ──
        const currentPixels = async (file) => { const m = await sharp(file).metadata(); return [m.width, m.height]; };
        async function overlapping(answerA, answerB, order) {
            nextTime();
            const pic = await picture({ unknown: true });
            const before = (await aiEnvelopes()).length;
            const gates = [];
            const gatedFetch = async (url) => {
                const s = String(url);
                if (s.includes('http://network.test/oauth/token')) return aiToken();
                return await new Promise((resolve) => { gates.push(resolve); });
            };
            const detector = makeDetector({ fetchImpl: gatedFetch });
            const p1 = detector.detect(await model.getObject(pic.id));
            const p2 = detector.detect(await model.getObject(pic.id));
            while (gates.length < 2) await new Promise((r) => setImmediate(r));
            const answerFor = [answerA, answerB];
            gates[order[0]](aiResponse(answerFor[order[0]]));
            // A promise released first need not acquire the PostgreSQL row lock first.
            // Observe its commit while the competing request is still awaiting an answer.
            let winner;
            try { winner = await Promise.race([p1, p2]); }
            finally { gates[order[1]](aiResponse(answerFor[order[1]])); }
            const results = await Promise.all([p1, p2]);
            assert.strictEqual(winner.status, 'turned');
            assert.deepStrictEqual(results.map((r) => r.reason || r.status).sort(), ['stale', 'turned']);
            const md = model.parseJson((await model.getObject(pic.id)).metadata, {});
            return { pic, results, md, events: (await aiEnvelopes()).length - before, pixels: await currentPixels(await localKey(pic.id)) };
        }
        const both90 = await overlapping({ rotation: 90, confidence: 0.9 }, { rotation: 90, confidence: 0.9 }, [0, 1]);
        assert.deepStrictEqual(both90.pixels, [20, 30], 'two overlapping 90° answers rotate pixels once (90°, not 180°)');
        assert.strictEqual(both90.md.rotation, 90, 'metadata records one 90° turn');
        assert.strictEqual(both90.md.orientation_status, 'orientation applied by model');
        assert.strictEqual(both90.events, 1, 'two overlapping answers emit one event');
        assert.deepStrictEqual(both90.results.map((r) => r.reason || r.status).sort(), ['stale', 'turned'], 'one commit wins, the other is stale');
        const orderA = await overlapping({ rotation: 90, confidence: 0.9 }, { rotation: 180, confidence: 0.9 }, [0, 1]);
        assert.deepStrictEqual([orderA.md.rotation, orderA.events, orderA.pixels], [90, 1, [20, 30]], 'first-resolved 90° wins exactly once');
        const orderB = await overlapping({ rotation: 90, confidence: 0.9 }, { rotation: 180, confidence: 0.9 }, [1, 0]);
        assert.deepStrictEqual([orderB.md.rotation, orderB.events, orderB.pixels], [180, 1, [30, 20]], 'later-resolved 180° wins exactly once in the other order');

        // A failed location write must not turn pixels underneath rolled-back metadata.
        // Drive both writers, check persisted location and outbox, then retry against the same file.
        for (const [writer, failure] of ['manual', 'model'].flatMap((writer) =>
            ['location write', 'outer rollback'].map((failure) => [writer, failure]))) {
            nextTime();
            const pic = await picture({ unknown: true });
            const label = `${writer}, ${failure}`;
            const eventCount = (await aiEnvelopes()).length;
            const getLocation = () => raw.prepare("SELECT key, checksum, size_bytes FROM media_locations WHERE object_id = ? AND provider = 'local'").get(pic.id);
            const locationBefore = await getLocation();
            const turn = () => writer === 'manual'
                ? rotateObject(pic.obj, 90, { by: `user:${SUBJECT}` })
                : makeDetector().detect(pic.obj);
            const upsert = model.upsertLocation;
            const tx = raw.tx;
            let failed = false;
            if (failure === 'location write') {
                model.upsertLocation = async (id, data) => {
                    if (id === pic.id) {
                        failed = true;
                        throw new Error('synthetic turn failure');
                    }
                    return upsert(id, data);
                };
            } else {
                // Force an actual rollback after the callback staged its committed row/location changes.
                raw.tx = (callback, opts) => {
                    const outer = !raw.inTransaction();
                    return tx(async (t) => {
                        const result = await callback(t);
                        if (outer && !failed) {
                            const stagedRow = await model.getObject(pic.id);
                            if (stagedRow && stagedRow.content_hash !== pic.obj.content_hash) {
                                failed = true;
                                throw new Error('synthetic turn failure');
                            }
                        }
                        return result;
                    }, opts);
                };
            }
            try {
                await assert.rejects(turn(), /synthetic turn failure/);
            } finally {
                model.upsertLocation = upsert;
                raw.tx = tx;
            }
            assert.ok(failed, label);
            assert.strictEqual(sha(fs.readFileSync(pic.key)), sha(imageBytes), label + ': original bytes');
            assert.deepStrictEqual(await getLocation(), locationBefore, label + ': location data');
            const rolledBack = await model.getObject(pic.id);
            assert.strictEqual(rolledBack.content_hash, pic.obj.content_hash);
            assert.deepStrictEqual(rolledBack.metadata, pic.obj.metadata);
            assert.strictEqual((await aiEnvelopes()).length, eventCount);
            await turn();
            const turnedAgain = await model.getObject(pic.id);
            const currentKey = await localKey(pic.id);
            assert.deepStrictEqual(await currentPixels(currentKey), [20, 30], label + ': only one physical turn after retry');
            const md = model.parseJson(turnedAgain.metadata, {});
            assert.strictEqual(md.rotation, 90);
            assert.strictEqual(md.rotation_audit.length, 1);
            assert.strictEqual((await getLocation()).checksum, sha(fs.readFileSync(currentKey)));
            assert.strictEqual((await aiEnvelopes()).length, eventCount + (writer === 'model' ? 1 : 0));
        }
        console.log('✅ manual and model rollback before and after swapping pixels preserve file and row; retry turns only once');

        // A lost COMMIT acknowledgement (the database committed, then the driver threw) must keep
        // the committed pixels, checksum, audit and event together for manual and model turns.
        for (const writer of ['manual', 'model']) {
            nextTime();
            const pic = await picture({ unknown: true });
            const eventCount = (await aiEnvelopes()).length;
            const realTx = raw.tx;
            let lost = false;
            raw.tx = async (callback, opts) => {
                const outer = !raw.inTransaction();
                const result = await realTx(callback, opts);
                // Only the turn's own acknowledgement is lost; the settling check that follows is answered.
                if (outer && !lost) {
                    lost = true;
                    throw new Error('synthetic lost commit acknowledgement');
                }
                return result;
            };
            const turn = () => writer === 'manual'
                ? rotateObject(pic.obj, 90, { by: `user:${SUBJECT}` })
                : makeDetector().detect(pic.obj);
            let turnResult;
            try {
                turnResult = await turn();
            } finally {
                raw.tx = realTx;
            }
            assert.ok(lost, `${writer} lost acknowledgement was simulated`);
            if (writer === 'manual') {
                assert.strictEqual(turnResult.id, pic.id, 'a committed lost-ack manual turn reports success');
                assert.strictEqual(model.parseJson(turnResult.metadata, {}).rotation, 90);
            } else {
                assert.deepStrictEqual([turnResult.status, turnResult.turned], ['turned', true], 'a committed lost-ack model turn reports success');
            }
            const row = await model.getObject(pic.id);
            const md = model.parseJson(row.metadata, {});
            const committedKey = await localKey(pic.id);
            assert.strictEqual(md.rotation, 90, `${writer}: committed rotation kept`);
            assert.strictEqual(md.rotation_audit.length, 1, `${writer}: committed audit kept`);
            assert.deepStrictEqual(await currentPixels(committedKey), [20, 30], `${writer}: committed pixels kept`);
            assert.strictEqual(sha(fs.readFileSync(committedKey)), row.content_hash, `${writer}: pixels match committed checksum`);
            const loc = await raw.prepare("SELECT key, checksum, size_bytes FROM media_locations WHERE object_id = ? AND provider = 'local'").get(pic.id);
            assert.strictEqual(loc.checksum, row.content_hash, `${writer}: location checksum matches`);
            assert.strictEqual(Number(loc.size_bytes), Number(row.size_bytes), `${writer}: location size matches`);
            assert.strictEqual((await aiEnvelopes()).length, eventCount + (writer === 'model' ? 1 : 0), `${writer}: event generation matches`);
            if (writer === 'model') {
                const retried = await makeDetector().detect(await model.getObject(pic.id));
                assert.deepStrictEqual([retried.scanned, retried.reason], [false, 'already_settled'], 'lost-ack model retry is settled');
                assert.strictEqual((await aiEnvelopes()).length, eventCount + 1, 'lost-ack model retry emits no duplicate event');
            }
        }
        console.log('✅ lost commit acknowledgement keeps committed pixels, checksum, audit and event together');

        // A committed turn with a lost acknowledgement reports success even when a newer turn commits before
        // verification; its durable operation receipt also makes a retry idempotent across later edits and rollbacks.
        {
            nextTime();
            const pic = await picture({ unknown: true });
            const realTx = raw.tx;
            let first = true;
            let newer = null;
            raw.tx = async (callback, opts) => {
                const outer = !raw.inTransaction();
                const result = await realTx(callback, opts);
                if (outer && first) {
                    first = false;
                    newer = await rotateObject(await model.getObject(pic.id), 90, { by: `user:${SUBJECT}-newer` });
                    throw new Error('synthetic lost commit acknowledgement with newer turn');
                }
                return result;
            };
            let lostResult;
            try {
                lostResult = await rotateObject(pic.obj, 90, { by: `user:${SUBJECT}`, operationId: 'lost-ack-newer-turn-op' });
            } finally { raw.tx = realTx; }
            assert.strictEqual(first, false);
            assert.ok(newer);
            assert.strictEqual(lostResult.id, pic.id, 'lost-ack operation with a newer committed turn reports success');
            const rowAfter = await model.getObject(pic.id);
            const mdAfter = model.parseJson(rowAfter.metadata, {});
            assert.deepStrictEqual([mdAfter.rotation, mdAfter.rotation_audit.length], [180, 2]);
            assert.deepStrictEqual(mdAfter.rotation_audit.map((e) => e.by), [`user:${SUBJECT}`, `user:${SUBJECT}-newer`]);
            const keyAfter = await localKey(pic.id);
            assert.deepStrictEqual(await currentPixels(keyAfter), [30, 20]);
            assert.strictEqual(sha(fs.readFileSync(keyAfter)), rowAfter.content_hash);
            // Retry with the same operation id after a later metadata edit: no extra rotation or audit.
            await model.updateObject(pic.id, { metadata: { ...mdAfter, note: 'later edit' } });
            const replay = await rotateObject(await model.getObject(pic.id), 90, { by: `user:${SUBJECT}`, operationId: 'lost-ack-newer-turn-op' });
            assert.strictEqual(replay.id, pic.id);
            const mdReplay = model.parseJson((await model.getObject(pic.id)).metadata, {});
            assert.deepStrictEqual([mdReplay.rotation, mdReplay.rotation_audit.length, mdReplay.note], [180, 2, 'later edit']);
            assert.strictEqual(await localKey(pic.id), keyAfter, 'idempotent replay keeps the committed generation');
            assert.deepStrictEqual(await currentPixels(keyAfter), [30, 20]);
            await assert.rejects(rotateObject(await model.getObject(pic.id), 180, { by: `user:${SUBJECT}`, operationId: 'lost-ack-newer-turn-op' }),
                (err) => err.code === 'media.rotate.idempotency_conflict' && err.status === 409);
            assert.deepStrictEqual(await currentPixels(keyAfter), [30, 20]);

            // Model turn lost-ack with a newer manual turn committing before verification also reports success once.
            nextTime();
            const modelPic = await picture({ unknown: true });
            const beforeModelEvents = (await aiEnvelopes()).length;
            const realTx2 = raw.tx;
            let modelFirst = true;
            raw.tx = async (callback, opts) => {
                const outer = !raw.inTransaction();
                const result = await realTx2(callback, opts);
                if (outer && modelFirst && opts && opts.retries === 0) {
                    modelFirst = false;
                    await rotateObject(await model.getObject(modelPic.id), 90, { by: `user:${SUBJECT}-newer` });
                    throw new Error('synthetic lost model commit acknowledgement with newer turn');
                }
                return result;
            };
            let modelLost;
            try {
                modelLost = await makeDetector().detect(modelPic.obj);
            } finally { raw.tx = realTx2; }
            assert.deepStrictEqual([modelLost.status, modelLost.turned], ['turned', true]);
            const modelMd = model.parseJson((await model.getObject(modelPic.id)).metadata, {});
            assert.strictEqual(modelMd.rotation_audit.length, 2);
            assert.deepStrictEqual(await currentPixels(await localKey(modelPic.id)), [30, 20]);
            assert.strictEqual((await aiEnvelopes()).length, beforeModelEvents + 1, 'one model event with the committed turn');
            const retriedModel = await makeDetector().detect(await model.getObject(modelPic.id));
            assert.deepStrictEqual([retriedModel.scanned, retriedModel.reason], [false, 'already_settled']);
            assert.strictEqual((await aiEnvelopes()).length, beforeModelEvents + 1);
        }
        console.log('✅ lost-ack commits with newer turns report success; operation receipts make retries idempotent');

        // A definite rollback after its row lock is released must not overwrite a newer turn that
        // committed while the failed turn was cleaning up, for manual/model writers and retries.
        for (const [firstWriter, secondWriter] of [['manual', 'manual'], ['model', 'manual'], ['manual', 'model'], ['model', 'model']]) {
            nextTime();
            const pic = await picture({ unknown: true });
            const eventCount = (await aiEnvelopes()).length;
            const realTx = raw.tx;
            let firstAttempt = true;
            let injected = false;
            let newerResult = null;
            raw.tx = async (callback, opts) => {
                const outer = !raw.inTransaction();
                try {
                    return await realTx(async (t) => {
                        const result = await callback(t);
                        if (outer && firstAttempt) {
                            const stagedRow = await model.getObject(pic.id);
                            if (stagedRow && stagedRow.content_hash !== pic.obj.content_hash) {
                                firstAttempt = false;
                                throw new Error('synthetic first turn rollback');
                            }
                        }
                        return result;
                    }, opts);
                } catch (err) {
                    if (outer && !injected && /synthetic first turn rollback/.test(String(err && err.message))) {
                        injected = true;
                        newerResult = secondWriter === 'manual'
                            ? await rotateObject(await model.getObject(pic.id), 90, { by: `user:${SUBJECT}-newer` })
                            : await makeDetector().detect(await model.getObject(pic.id));
                    }
                    throw err;
                }
            };
            const turn = () => firstWriter === 'manual'
                ? rotateObject(pic.obj, 90, { by: `user:${SUBJECT}` })
                : makeDetector().detect(pic.obj);
            try {
                await assert.rejects(turn(), /synthetic first turn rollback/);
            } finally {
                raw.tx = realTx;
            }
            assert.ok(injected, `${firstWriter}->${secondWriter}: newer turn ran before rollback cleanup`);
            assert.ok(newerResult, `${firstWriter}->${secondWriter}: newer turn returned`);
            if (secondWriter === 'model') assert.strictEqual(newerResult.status, 'turned', `${firstWriter}->${secondWriter}: newer model turn succeeded`);
            const row = await model.getObject(pic.id);
            const md = model.parseJson(row.metadata, {});
            assert.strictEqual(md.rotation, 90, `${firstWriter}->${secondWriter}: newer turn metadata kept`);
            assert.strictEqual(md.rotation_audit.length, 1, `${firstWriter}->${secondWriter}: one audit entry for newer turn`);
            assert.strictEqual(md.rotation_audit[0].by, secondWriter === 'manual' ? `user:${SUBJECT}-newer` : 'svc:media:orientation');
            const newerKey = await localKey(pic.id);
            assert.deepStrictEqual(await currentPixels(newerKey), [20, 30], `${firstWriter}->${secondWriter}: newer turn pixels kept`);
            assert.strictEqual(sha(fs.readFileSync(newerKey)), row.content_hash, `${firstWriter}->${secondWriter}: newer pixels match row`);
            const loc = await raw.prepare("SELECT checksum FROM media_locations WHERE object_id = ? AND provider = 'local'").get(pic.id);
            assert.strictEqual(loc.checksum, row.content_hash, `${firstWriter}->${secondWriter}: newer location checksum matches`);
            assert.strictEqual((await aiEnvelopes()).length, eventCount + (secondWriter === 'model' ? 1 : 0), `${firstWriter}->${secondWriter}: only newer turn emits its event`);
        }
        console.log('✅ definite rollback cleanup never overwrites a newer manual/model turn');

        // Manual pixel rotation while AI answers: stale answer cannot overwrite or double-turn; retry is settled.
        nextTime();
        const manualPic = await picture({ unknown: true });
        const beforeManual = (await aiEnvelopes()).length;
        let releaseManual;
        let manualStarted;
        const manualGate = new Promise((resolve) => { releaseManual = resolve; });
        const manualReachedAi = new Promise((resolve) => { manualStarted = resolve; });
        const manualFetch = async (url) => {
            if (String(url).includes('http://network.test/oauth/token')) return aiToken();
            manualStarted();
            await manualGate;
            return aiResponse({ rotation: 180, confidence: 0.9 });
        };
        const manualDetect = makeDetector({ fetchImpl: manualFetch }).detect(manualPic.obj);
        await manualReachedAi;
        await rotateObject(await model.getObject(manualPic.id), 90, { by: `user:${SUBJECT}` });
        releaseManual();
        const manualOut = await manualDetect;
        assert.deepStrictEqual([manualOut.scanned, manualOut.reason], [false, 'stale'], 'stale answer loses to manual turn');
        const manualMd = model.parseJson((await model.getObject(manualPic.id)).metadata, {});
        assert.deepStrictEqual([manualMd.rotation, manualMd.orientation_status], [90, 'rotated by hand']);
        assert.deepStrictEqual(await currentPixels(await localKey(manualPic.id)), [20, 30], 'manual turn is the only 90° rotation');
        assert.strictEqual((await aiEnvelopes()).length, beforeManual, 'stale answer emits no event');
        const retrySettled = await makeDetector().detect(await model.getObject(manualPic.id));
        assert.deepStrictEqual([retrySettled.scanned, retrySettled.reason], [false, 'already_settled'], 'retry after manual turn does not ask or count');
        assert.strictEqual((await aiEnvelopes()).length, beforeManual);

        // Manual metadata edit while AI answers: preserved; a later legitimate look binds to the new revision.
        nextTime();
        const editPic = await picture({ unknown: true });
        const beforeEdit = (await aiEnvelopes()).length;
        let releaseEdit;
        let editStarted;
        const editGate = new Promise((resolve) => { releaseEdit = resolve; });
        const editReachedAi = new Promise((resolve) => { editStarted = resolve; });
        const editFetch = async (url) => {
            if (String(url).includes('http://network.test/oauth/token')) return aiToken();
            editStarted();
            await editGate;
            return aiResponse({ rotation: 90, confidence: 0.9 });
        };
        const editDetect = makeDetector({ fetchImpl: editFetch }).detect(editPic.obj);
        await editReachedAi;
        await model.updateObject(editPic.id, { metadata: { orientation_status: 'orientation unknown', note: 'manual metadata edit' } });
        releaseEdit();
        const editOut = await editDetect;
        assert.deepStrictEqual([editOut.scanned, editOut.reason], [false, 'stale']);
        const editMd = model.parseJson((await model.getObject(editPic.id)).metadata, {});
        assert.strictEqual(editMd.note, 'manual metadata edit', 'manual metadata edit is preserved');
        assert.strictEqual((await aiEnvelopes()).length, beforeEdit);
        const relook = await makeDetector().detect(await model.getObject(editPic.id));
        assert.deepStrictEqual([relook.status, relook.turned], ['turned', true], 'a new look after the edit succeeds against the new revision');
        assert.strictEqual((await aiEnvelopes()).length, beforeEdit + 1, 'legitimate new look counts once');
        assert.strictEqual(model.parseJson((await model.getObject(editPic.id)).metadata, {}).note, 'manual metadata edit', 'metadata note survives the answer merge');
        console.log('✅ overlapping answers, manual edits, retries and legitimate re-look bind to source revision');

        // ── 5a. Events on/off and event rollback on failure ──
        // Settle events left pending by the concurrency checks above; all are still public and deliver once.
        await outbox.flush();
        assert.strictEqual(await bindingCount(), 0, 'pending concurrency events delivered and their bindings cleared');
        // Failure to insert the internal binding rolls back the outbox row with it; orientation still commits.
        // Simulate the app role's binding-write failure without DDL (hosted PostgreSQL roles may not ALTER tables).
        nextTime();
        const rollbackPic = await picture({ unknown: true });
        const beforeRollback = (await aiEnvelopes()).length;
        let failBindingWrite = true;
        const realGetDb = db.getDb;
        db.getDb = () => {
            const real = realGetDb();
            return {
                prepare: (...args) => real.prepare(...args),
                query: async (sql, params) => {
                    if (failBindingWrite && /INSERT INTO media_ai_activity_bindings/i.test(String(sql))) throw new Error('permission denied for table media_ai_activity_bindings');
                    return await real.query(sql, params);
                },
                tx: async (fn) => await real.tx(() => fn()),
                inTransaction: () => real.inTransaction(),
            };
        };
        try {
            const failedBinding = await makeDetector().detect(rollbackPic.obj);
            assert.deepStrictEqual([failedBinding.status, failedBinding.turned], ['turned', true], 'orientation still turns when the event/binding fails');
        } finally {
            db.getDb = realGetDb;
        }
        assert.strictEqual((await aiEnvelopes()).length, beforeRollback, 'event row rolled back when its binding could not be written');
        assert.strictEqual(await bindingCount(), 0, 'no orphan binding remains');

        // With Events off, the detector still turns the picture and writes neither outbox row nor binding.
        events._reset();
        process.env.EVENTS_PUBLISH = 'off';
        assert.strictEqual(events.init({ eventsUrl: base, clientSecret: 's', networkUrl: base }), null);
        nextTime();
        const offRollbackPic = await picture({ unknown: true });
        const beforeOffRollback = (await aiEnvelopes()).length;
        const offTurned = await makeDetector().detect(offRollbackPic.obj);
        assert.deepStrictEqual([offTurned.status, offTurned.turned], ['turned', true], 'orientation turns with Events off');
        assert.strictEqual((await aiEnvelopes()).length, beforeOffRollback, 'Events off writes no activity row');
        assert.strictEqual(await bindingCount(), 0, 'Events off writes no binding');
        delete process.env.EVENTS_PUBLISH;
        events._reset();

        // Upload path: complete triggers the detector; with Events on one event is queued, with Events off none.
        const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
        const auth = require('../server/auth');
        auth._setNetworkPublicKeyForTests(keys.publicKey);
        const objectRoutes = require('../server/objects/routes');
        const app = express();
        app.put('/api/v2/:app/objects/:id/content', ...objectRoutes.contentHandlers);
        app.use(express.json());
        app.use('/api/v2/:app/objects', objectRoutes);
        const uploadServer = http.createServer(app);
        await new Promise((r) => uploadServer.listen(0, '127.0.0.1', r));
        const uploadBase = `http://127.0.0.1:${uploadServer.address().port}`;
        const uploadTarget = (p) => {
            const s = String(p);
            if (s.startsWith('https://media.test')) return uploadBase + s.slice('https://media.test'.length);
            return s.startsWith('http') ? s : uploadBase + s;
        };
        const uploadCall = async (method, p, { body, headers = {}, rawBody } = {}) => {
            const h = { authorization: 'Bearer mh-key-ai-followup', ...headers };
            let payload;
            if (rawBody !== undefined) payload = rawBody;
            else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
            const res = await nativeFetch(uploadTarget(p), { method, headers: h, body: payload, redirect: 'manual' });
            const text = await res.text();
            let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
            return { status: res.status, body: json, text };
        };
        const uploadInit = async (visibility = 'public') => {
            let r = await uploadCall('POST', '/api/v2/media-hub/objects', { body: { kind: 'file', mime_type: 'image/jpeg', size_bytes: imageBytes.length, filename: 'p.jpg', visibility, content_hash: sha(imageBytes) } });
            assert.strictEqual(r.status, 201, r.text);
            const id = r.body.id;
            r = await uploadCall('PUT', r.body.upload.url, { headers: { 'Content-Type': 'application/octet-stream' }, rawBody: imageBytes });
            assert.strictEqual(r.status, 200, r.text);
            return id;
        };
        const waitApplied = async (id) => {
            const until = Date.now() + 15000;
            while (Date.now() < until) {
                const md = model.parseJson((await model.getObject(id)).metadata, {});
                if (md.orientation_status === 'orientation applied by model') return md;
                await new Promise((r) => setTimeout(r, 20));
            }
            throw new Error(`orientation did not apply for ${id}`);
        };
        await startOutbox();
        const uploadOnId = await uploadInit('public');
        const uploadOnStart = (await aiEnvelopes()).length;
        const completeOn = await uploadCall('POST', `/api/v2/media-hub/objects/${uploadOnId}/complete`, { body: {} });
        assert.strictEqual(completeOn.status, 200, completeOn.text);
        await waitApplied(uploadOnId);
        assert.strictEqual((await aiEnvelopes()).length, uploadOnStart + 1, 'upload with Events on queues one activity event');
        // Events off (EVENTS_PUBLISH=off): complete still turns, no event row.
        events._reset();
        process.env.EVENTS_PUBLISH = 'off';
        assert.strictEqual(events.init({ eventsUrl: base, clientSecret: 's', networkUrl: base }), null);
        const uploadOffId = await uploadInit('public');
        const uploadOffStart = (await aiEnvelopes()).length;
        const completeOff = await uploadCall('POST', `/api/v2/media-hub/objects/${uploadOffId}/complete`, { body: {} });
        assert.strictEqual(completeOff.status, 200, completeOff.text);
        await waitApplied(uploadOffId);
        assert.strictEqual((await aiEnvelopes()).length, uploadOffStart, 'upload with Events off turns the picture but queues no event');
        delete process.env.EVENTS_PUBLISH;
        if (typeof uploadServer.closeAllConnections === 'function') uploadServer.closeAllConnections();
        await new Promise((r) => uploadServer.close(r));
        console.log('✅ upload path: Events on queues one event, Events off queues none, binding failure rolls back event');

        // ── 5b. Batch script --apply initializes the outbox writer with Events on and stays silent with Events off ──
        const batchOn = await picture({ unknown: true });
        events._reset();
        const beforeBatchOn = (await aiEnvelopes()).length;
        const runOn = await runScript('scripts/orientation-detect.js', ['--apply', '--batch', '500'], { env: { MEDIA_ORIENTATION: 'on', EVENTS_PUBLISH: 'on' } });
        assert.strictEqual(runOn.code, 0, runOn.err);
        await db.initDb();
        const rawAgain = db.getDb();
        const batchOnMd = model.parseJson((await model.getObject(batchOn.id)).metadata, {});
        assert.strictEqual(batchOnMd.orientation_status, 'orientation applied by model', 'batch --apply turns the picture');
        const outboxAfterOn = (await rawAgain.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
            .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)).filter((e) => e.event_type === 'ai.activity');
        assert.strictEqual(outboxAfterOn.length, beforeBatchOn + 1, 'batch --apply with Events on initializes the writer and queues one event');
        assert.ok(outboxAfterOn.at(-1).visibility === 'internal' && !JSON.stringify(outboxAfterOn.at(-1)).includes(batchOn.id));
        events._reset();
        const batchOff = await picture({ unknown: true });
        const beforeBatchOff = outboxAfterOn.length;
        const runOff = await runScript('scripts/orientation-detect.js', ['--apply', '--batch', '500'], { env: { MEDIA_ORIENTATION: 'on', EVENTS_PUBLISH: 'off' } });
        assert.strictEqual(runOff.code, 0, runOff.err);
        await db.initDb();
        const rawOff = db.getDb();
        const batchOffMd = model.parseJson((await model.getObject(batchOff.id)).metadata, {});
        assert.strictEqual(batchOffMd.orientation_status, 'orientation applied by model', 'batch --apply still turns with Events off');
        const outboxAfterOff = (await rawOff.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
            .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)).filter((e) => e.event_type === 'ai.activity');
        assert.strictEqual(outboxAfterOff.length, beforeBatchOff, 'batch --apply with Events off writes no event');
        events._reset();
        console.log('✅ batch --apply initializes the writer with Events on and writes nothing with Events off');

        console.log('\n✅ All media ai.activity follow-up checks passed');
        if (typeof stub.closeAllConnections === 'function') stub.closeAllConnections();
        await new Promise((resolve) => stub.close(resolve));
        await db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
        process.exit(0);
    } catch (err) {
        events._reset();
        try { if (typeof stub.closeAllConnections === 'function') stub.closeAllConnections(); await new Promise((resolve) => stub.close(resolve)); } catch { /* already closed */ }
        try { await db.close(); } catch { /* closed */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* absent */ }
        console.error(err);
        process.exit(1);
    }
})().catch((err) => { console.error(err); process.exit(1); });
