'use strict';

// Pinned Contracts fixtures, real DB and transactional Events writer. All
// actors/bytes/intent are synthetic. SDK preload selects PGlite or native PG.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const db = require('../server/db/database');
const model = require('../server/objects/model');
const events = require('../server/events');
const contracts = require('openvibe-contracts');
const finalizeJobs = require('../server/jobs/vod-finalize');
const protection = require('../server/broadcasts/legacy-protection');
const { createBroadcastAuthority, LEASE_MS, WINDOW_MS } = require('../server/broadcasts/authority');

const owner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
const other = 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2';
const token = () => randomBytes(32).toString('hex');
const d = (n) => String(n).repeat(64);
const hash = (x) => createHash('sha256').update(x).digest('hex');
const M = (n) => ({ sequence: n, fromTick: (n - 1) * 90000, toTick: n * 90000, length: 4096, timescale: 90000, digest: d(n) });
const at = (date) => Date.parse(date);

async function main() {
    const pin = new URL(require('../package.json').dependencies['openvibe-contracts']);
    assert.equal(pin.pathname.split('/').pop(), `v${require('openvibe-contracts/package.json').version}.tar.gz`,
        'installed Contracts must match the release archive pinned by Media');
    await db.upsertApp({ app_id: 'live', api_key: 'synthetic-broadcast-owner-fixture' });
    await events.initWriter(); // no relay or outbound traffic
    let now = at('2026-12-17T10:00:00.000Z');
    let permitted = true, verified = true;
    const readIntent = (auth) => auth.actor === owner && permitted;
    const opts = { authorize: async (auth) => readIntent(auth), verifyDurable: async () => verified, clock: async () => now };
    let auth = createBroadcastAuthority(opts);
    assert.throws(() => createBroadcastAuthority({}), { status: 503 });

    async function source(streamId, visibility = 'private') {
        return Number((await db.createVod({ app_id: 'live', stream_id: streamId, visibility, title: 'Disposable broadcast part' })).lastInsertRowid);
    }
    // Write only known synthetic reservations. Nothing uses a deployed
    // issuer, user identity, authorization token or external account.
    async function reserve(a, expiresAt = now + 3 * WINDOW_MS) {
        await db.run(`INSERT INTO media_broadcast_source_reservations (reservation_digest,object_id,owner_subject,live_stream_id,
            legacy_vod_id,source_key,visibility,expires_at) VALUES (?,?,?,?,?,?,?,?)`, [hash(a.sourceReservation),a.objectId,a.actor,
            a.liveStreamId,a.vodId,a.sourceKey,a.visibility,new Date(expiresAt).toISOString()]);
    }
    async function consumed(a) {
        return (await db.get('SELECT consumed_at FROM media_broadcast_source_reservations WHERE reservation_digest=?',
            [hash(a.sourceReservation)])).consumed_at;
    }
    async function intake(streamId, { stage = true } = {}) {
        const objectId = await model.createObject({
            app_id: 'live', owner_subject: owner, kind: 'asset', lifecycle_status: 'ready', mime_type: 'video/mp4',
        });
        const vodId = await source(streamId);
        const a = { actor: owner, objectId, sourceKey: 'fixture-logical-source', liveStreamId: streamId,
            vodId, writerToken: token(), sourceReservation: token(), visibility: 'private', generation: 1, fromMs: 0, key: 'fixture-open' };
        if (stage) await reserve(a);
        return a;
    }
    function writer(opened, request) { return { ...request, partId: opened.part_id }; }
    async function eventTypes(id) {
        return (await db.all(`SELECT envelope->>'event_type' AS kind FROM event_outbox WHERE envelope #>> '{payload,object_id}' = ? ORDER BY id`, [id])).map((r) => r.kind);
    }

    try {
        const a = await intake(9101);
        const a0 = await auth.open(a);
        assert.equal(a0.broadcast.object_id, a.objectId);
        assert.equal(contracts.validate('media.broadcast@1', a0.broadcast).valid, true);
        assert.equal(a0.broadcast.started_at, null, 'operation time is not capture time');
        assert.deepEqual(a0.broadcast.parts, []);
        assert.deepEqual(await auth.open(a), a0);
        assert.equal(at(await consumed(a)), now);
        assert.deepEqual(await eventTypes(a.objectId), ['media.broadcast.opened']);
        await assert.rejects(auth.open({ ...a, fromMs: 1 }), { status: 409 });
        assert.equal(await protection.isProtected(a.vodId), true);
        assert.equal((await auth.resolveLiveAlias({ actor: owner, liveStreamId: 9101 })).object_id, a.objectId);
        await assert.rejects(auth.resolveLiveAlias({ actor: other, liveStreamId: 9101 }), { status: 404 });

        const w = writer(a0, a);
        const same = await Promise.all([auth.append({ ...w, fragment: M(1) }), auth.append({ ...w, fragment: M(1) })]);
        const p1 = same[0];
        assert.deepEqual(same[1], p1);
        assert.equal((await db.all('SELECT 1 FROM media_broadcast_fragments WHERE object_id=?', [a.objectId])).length, 1);
        assert.deepEqual(await auth.append({ ...w, fragment: M(1) }), p1);
        await assert.rejects(auth.append({ ...w, fragment: { ...M(1), digest: d(9) } }), { status: 409 });
        await assert.rejects(auth.append({ ...w, writerToken: token(), fragment: M(2) }), { status: 409 });
        await assert.rejects(auth.append({ ...w, fragment: M(3) }), { status: 422 });
        await assert.rejects(auth.append({ ...w, fragment: { ...M(2), timescale: 44100 } }), { status: 422 });
        verified = false;
        await assert.rejects(auth.append({ ...w, fragment: M(2) }), { status: 422 });
        verified = true;

        // Simulate loss of all in-process state while DB and journal authority remain.
        auth = createBroadcastAuthority(opts);
        await db.run('UPDATE vods SET is_recording=1 WHERE id=?', [a.vodId]);
        assert.equal((await finalizeJobs.orphans({ grace: 0 })).includes(a.vodId), false);
        assert.equal(await finalizeJobs.queueFinalize(a.vodId, 'orphan-fixture'), null);
        assert.equal(await require('../server/vod/finalize').finalizeVod(a.vodId), null);
        assert.equal(Number((await db.getVodById(a.vodId)).is_recording), 1);
        assert.equal((await auth.read(a)).lifecycle.state, 'live', 'no boot End inferred from process absence');
        // The legacy status router must distinguish unknown authority from
        // inactive recording without weakening tenant auth.
        const app = require('express')();
        app.use('/api/v1/:app/vods', require('../server/vod/routes'));
        const http = app.listen(0, '127.0.0.1');
        try {
            await once(http, 'listening');
            const url = 'http://127.0.0.1:' + http.address().port + '/api/v1/live/vods/' + a.vodId + '/ingest';
            assert.equal((await fetch(url)).status, 401);
            const state = await fetch(url, { headers: { authorization: 'Bearer synthetic-broadcast-owner-fixture' } });
            assert.equal(state.status, 503);
            assert.equal(state.headers.get('cache-control'), 'no-store');
            assert.deepEqual(await state.json(), { error: 'Recording status is unknown' });
        } finally { await new Promise((resolve) => http.close(resolve)); }


        const t0 = now;
        await assert.rejects(auth.interrupt({ ...w, expectedRevision: 1, key: 'fixture-interrupt', reason: 'restart' }), { status: 409 });
        now = t0 + LEASE_MS;
        const historicalOpen = await auth.open(a);
        assert.deepEqual(historicalOpen, a0, 'exact replay may be historical rather than a writer admission');
        await assert.rejects(auth.heartbeat(writer(historicalOpen, a)), { status: 409 });
        await assert.rejects(auth.append({ ...writer(historicalOpen, a), fragment: M(2) }), { status: 409 });
        const stopped = await auth.interrupt({ ...w, expectedRevision: 1, key: 'fixture-interrupt', reason: 'restart' });
        assert.equal(stopped.lifecycle.state, 'interrupted');
        assert.equal(at(stopped.lifecycle.rejoin_until_at) - at(stopped.lifecycle.interrupted_at), WINDOW_MS);
        now += 10_000;
        assert.equal((await auth.interrupt({ ...w, expectedRevision: stopped.revision, key: 'fixture-restart-observed', reason: 'restart' }))
            .lifecycle.rejoin_until_at, stopped.lifecycle.rejoin_until_at);
        await assert.rejects(auth.append({ ...w, fragment: M(2) }), { status: 409 });
        await assert.rejects(auth.claimReconciliation({ ...w, reconcilerToken: w.writerToken }), { status: 409 });

        // Recover already-durable tail under a different reconciliation fence.
        verified = false;
        await assert.rejects(auth.claimReconciliation({ ...w, reconcilerToken: token() }), { status: 503 });
        verified = true;
        const recovery = { ...w, writerToken: undefined, reconcilerToken: token(), recovery: true };
        const lease = await auth.claimReconciliation(recovery);
        assert.deepEqual([lease.sequence, lease.digest], [1, p1.digest]);
        await assert.rejects(auth.claimReconciliation({ ...recovery, reconcilerToken: token() }), { status: 409 });
        const p2 = await auth.append({ ...recovery, fragment: M(2) });
        await assert.rejects(auth.seal({ ...recovery, expectedRevision: stopped.revision, key: 'fixture-seal', sequence: 2, manifestDigest: d(1) }), { status: 422 });
        const sealed = await auth.seal({ ...recovery, expectedRevision: stopped.revision, key: 'fixture-seal', sequence: 2, manifestDigest: p2.digest });
        assert.deepEqual(sealed.parts.map((p) => [p.from_ms, p.to_ms, p.playback]), [[0, 2000, null]]);
        await assert.rejects(auth.append({ ...recovery, fragment: M(3) }), { status: 409 });
        const next = { ...a, liveStreamId: 9102, vodId: await source(9102), generation: 2, writerToken: token(),
            sourceReservation: token(), fromMs: 10_000, expectedRevision: sealed.revision, key: 'fixture-resume' };
        await reserve(next);
        now = at(stopped.lifecycle.rejoin_until_at) - 1;
        await assert.rejects(auth.expire({ ...a, expectedRevision: sealed.revision, key: 'fixture-early-expiry' }), { status: 409 });
        await assert.rejects(auth.resume({ ...next, sourceKey: 'other-logical-source' }), { status: 409 });
        await assert.rejects(auth.resume({ ...next, fromMs: 1999 }), { status: 422 });
        const a2 = await auth.resume(next);
        assert.equal(a2.broadcast.object_id, a.objectId);
        assert.equal((await auth.resolveLiveAlias({ actor: owner, liveStreamId: 9102 })).object_id, a.objectId);
        const w2 = writer(a2, next);
        const p3 = await auth.append({ ...w2, fragment: M(1) });
        const finishedPart = await auth.seal({ ...w2, expectedRevision: a2.broadcast.revision, key: 'fixture-seal-second', sequence: 1, manifestDigest: p3.digest });
        assert.deepEqual(finishedPart.gaps, [{ from_ms: 2000, to_ms: 10000, reason: 'restart' }]);
        const end = { ...a, expectedRevision: finishedPart.revision, key: 'fixture-creator-end' };
        const ended = await auth.end(end);
        assert.equal(contracts.validate('media.broadcast-write-result@1', ended).valid, true);
        assert.deepEqual(ended.broadcast.lifecycle, { state: 'ended', reason: 'creator_end', ended_at: new Date(now).toISOString() });
        assert.deepEqual(await auth.end(end), ended);
        const historicalResume = await auth.resume(next);
        assert.deepEqual(historicalResume, a2);
        await assert.rejects(auth.heartbeat(writer(historicalResume, next)), { status: 409 });
        await assert.rejects(auth.append({ ...writer(historicalResume, next), fragment: M(2) }), { status: 409 });
        await assert.rejects(auth.end({ ...end, actor: other }), { status: 404 });
        permitted = false;
        await assert.rejects(auth.end(end), { status: 404 }, 'replay reauthorizes instead of disclosing the stored result');
        permitted = true;
        await assert.rejects(auth.resume({ ...next, expectedRevision: ended.broadcast.revision, key: 'fixture-reopen' }), { status: 409 });
        assert.deepEqual(await eventTypes(a.objectId), ['media.broadcast.opened', 'media.broadcast.interrupted',
            'media.broadcast.part_attached', 'media.broadcast.resumed', 'media.broadcast.part_attached', 'media.broadcast.ended']);
        assert.ok((await db.all(`SELECT envelope FROM event_outbox WHERE envelope #>> '{payload,object_id}'=?`, [a.objectId]))
            .every(({ envelope }) => !/writerToken|sourceKey|sourceReservation|reservation_digest|journal_lineage|legacy_vod|owner_subject/.test(JSON.stringify(envelope))));
        console.log('  recovered durable tail, sealed exact ticks, preserved alias/canonical id, fenced stale writes, idempotent End');

        const b = await intake(9201);
        const b0 = await auth.open(b);
        const bw = writer(b0, b);
        now += LEASE_MS;
        const bInterrupt = await auth.interrupt({ ...bw, expectedRevision: 1, key: 'fixture-empty-interrupt', reason: 'restart' });
        const bReconcile = { ...bw, writerToken: undefined, recovery: true, reconcilerToken: token() };
        await auth.claimReconciliation(bReconcile);
        now += LEASE_MS;
        await assert.rejects(auth.claimReconciliation(bReconcile), { status: 409 });
        const newReconcile = { ...bReconcile, reconcilerToken: token() };
        await auth.claimReconciliation(newReconcile);
        await assert.rejects(auth.append({ ...bReconcile, fragment: M(1) }), { status: 409 });
        const empty = await auth.seal({ ...newReconcile, expectedRevision: bInterrupt.revision, key: 'fixture-empty-seal', sequence: 0, manifestDigest: '0'.repeat(64) });
        assert.deepEqual(empty.parts, []);
        const late = { ...b, expectedRevision: empty.revision, key: 'fixture-expired', fromMs: 1000, generation: 2,
            liveStreamId: 9202, vodId: await source(9202), writerToken: token(), sourceReservation: token() };
        await reserve(late);
        now = at(bInterrupt.lifecycle.rejoin_until_at);
        const race = await Promise.allSettled([auth.resume(late), auth.expire({ ...b, expectedRevision: empty.revision, key: 'fixture-expire' })]);
        assert.deepEqual(race.map((x) => x.status), ['rejected', 'fulfilled']);
        assert.equal(race[0].reason.status, 409);
        assert.deepEqual(race[1].value.broadcast.lifecycle, { state: 'ended', reason: 'grace_expired', ended_at: new Date(now).toISOString() });
        // An explicit creator End after grace expiry preserves the intentional End without rewriting life ended_at.
        const lateEnd = await auth.end({ ...b, expectedRevision: race[1].value.broadcast.revision, key: 'fixture-explicit-after-expiry' });
        assert.deepEqual(lateEnd.broadcast.lifecycle, { state: 'ended', reason: 'creator_end', ended_at: new Date(now).toISOString() });
        const afterLateEnd = await auth.expire({ ...b, expectedRevision: lateEnd.broadcast.revision, key: 'fixture-expire-after-explicit' });
        assert.strictEqual(afterLateEnd.broadcast.lifecycle.reason, 'creator_end', 'a later grace expiry keeps the explicit End');
        await assert.rejects(auth.resolveLiveAlias({ actor: owner, liveStreamId: 9202 }), { status: 404 });
        console.log('  exact 30m boundary: concurrent resume lost, one expiry won, explicit End preserved, empty epoch did not publish a part');

        // An orphan scan well after the actual durable lease elapsed must
        // not give the recorder an extra 30 minutes from detection time.
        const orphan = await intake(9401);
        const openedAt = now;
        const o0 = await auth.open(orphan);
        const ow = writer(o0, orphan);
        now += LEASE_MS + WINDOW_MS + 1_000;
        const lateLoss = await auth.interrupt({ ...ow, expectedRevision: 1, key: 'fixture-late-loss', reason: 'restart' });
        assert.equal(at(lateLoss.lifecycle.interrupted_at), openedAt + LEASE_MS);
        assert.equal(at(lateLoss.lifecycle.rejoin_until_at), openedAt + LEASE_MS + WINDOW_MS);
        const lateResume = { ...orphan, expectedRevision: lateLoss.revision, generation: 2, fromMs: 10_000,
            key: 'fixture-late-resume', liveStreamId: 9402, vodId: await source(9402), writerToken: token(), sourceReservation: token() };
        await reserve(lateResume);
        await assert.rejects(auth.resume(lateResume), { status: 409 });
        assert.equal((await auth.expire({ ...orphan, expectedRevision: lateLoss.revision, key: 'fixture-late-expire' }))
            .broadcast.lifecycle.reason, 'grace_expired');

        // A graceful seal is another persisted retirement boundary.
        const waiting = await intake(9501);
        const waitingPart = writer(await auth.open(waiting), waiting);
        const waitingFragment = await auth.append({ ...waitingPart, fragment: M(1) });
        const retiredAt = now;
        const stoppedPart = await auth.seal({ ...waitingPart, expectedRevision: 1, key: 'fixture-waiting-seal',
            sequence: 1, manifestDigest: waitingFragment.digest });
        now += 5_000;
        const waitingLoss = await auth.interrupt({ ...waitingPart, expectedRevision: stoppedPart.revision,
            key: 'fixture-waiting-loss', reason: 'network' });
        assert.equal(at(waitingLoss.lifecycle.interrupted_at), retiredAt);
        const deadline = at(waitingLoss.lifecycle.rejoin_until_at);
        assert.equal(deadline, retiredAt + WINDOW_MS);
        const delayed = { ...waiting, expectedRevision: waitingLoss.revision, generation: 2, fromMs: 2000,
            key: 'fixture-waits-on-vod', liveStreamId: 9502, vodId: await source(9502), writerToken: token(), sourceReservation: token() };
        await reserve(delayed);

        // On PostgreSQL, hold the actual source row from a separate
        // transaction and prove pg_blocking_pids sees the wait. PGlite
        // serializes transactions, so use a deterministic two-clock control.
        const nativePg = process.env.MEDIA_TEST_STORE === 'pg' || Boolean(process.env.D17_TEST_PG);
        let releaseSource, sourceLocked, holding, waitingCall, entry, releaseClock;
        const holdingGate = new Promise((resolve) => { releaseSource = resolve; });
        const locked = new Promise((resolve) => { sourceLocked = resolve; });
        const entered = new Promise((resolve) => { entry = resolve; });
        const followClock = new Promise((resolve) => { releaseClock = resolve; });
        let reads = 0;
        const delayAuth = createBroadcastAuthority({ ...opts, async clock() {
            if (++reads === 1) {
                entry();
                return deadline - 1;
            }
            await followClock;
            return deadline;
        } });
        try {
            let holderPid;
            if (nativePg) {
                holding = db.getDb().tx(async (t) => {
                    await t.prepare('SELECT id FROM vods WHERE id=? FOR UPDATE').get(delayed.vodId);
                    sourceLocked(await t.value('SELECT pg_backend_pid()'));
                    await holdingGate;
                });
                holderPid = await Promise.race([locked, holding.then(() => { throw Error('source lock closed early'); })]);
            }
            waitingCall = delayAuth.resume(delayed);
            await Promise.race([entered, waitingCall.then(() => { throw Error('resume committed before the source wait'); })]);
            if (nativePg) {
                let blocked = false;
                const stop = Date.now() + 5_000;
                do {
                    blocked = Boolean((await db.get(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
                        WHERE wait_event_type='Lock' AND ? = ANY(pg_blocking_pids(pid))) AS blocked`, [holderPid])).blocked);
                    if (!blocked) await delay(15);
                } while (!blocked && Date.now() < stop);
                assert.equal(blocked, true, 'resume must reach and wait on the actual VOD row');
            }
            releaseClock();
            releaseSource();
            await assert.rejects(waitingCall, { status: 409 });
        } finally {
            releaseClock();
            releaseSource();
            await Promise.allSettled([holding, waitingCall]);
        }
        assert.equal(reads, 2, 'expiry must be checked again after source admission locks');
        await assert.rejects(auth.resolveLiveAlias({ actor: owner, liveStreamId: 9502 }), { status: 404 });
        assert.equal(await protection.isProtected(delayed.vodId), false);
        assert.equal(await consumed(delayed), null);
        assert.equal((await auth.read(waiting)).revision, waitingLoss.revision, 'failed admission leaves no revision or alias');
        now = deadline;
        assert.equal((await auth.expire({ ...waiting, expectedRevision: waitingLoss.revision, key: 'fixture-waits-expire' }))
            .broadcast.lifecycle.reason, 'grace_expired');
        console.log(`  delayed loss kept original deadline; rejoin crossed expiry after ${nativePg ? 'an observed PG row lock' : 'the portable two-clock control'}`);

        const c = await intake(9301);
        await assert.rejects(createBroadcastAuthority({ ...opts, async publish(envelope) {
            await events.publish(envelope);
            throw Error('fixture outbox exception');
        } }).open(c), /fixture outbox exception/);
        assert.deepEqual(await eventTypes(c.objectId), []);
        assert.equal(await protection.isProtected(c.vodId), false);
        assert.equal(await consumed(c), null, 'outbox rollback leaves the intake reservation unused');
        await assert.rejects(auth.resolveLiveAlias({ actor: owner, liveStreamId: 9301 }), { status: 404 });
        const c0 = await auth.open(c);
        assert.equal(at(await consumed(c)), now);
        assert.deepEqual(await eventTypes(c.objectId), ['media.broadcast.opened']);
        const another = await intake(9301);
        await assert.rejects(auth.open(another), { status: 409 });
        assert.equal((await auth.resolveLiveAlias({ actor: owner, liveStreamId: 9301 })).object_id, c.objectId);
        const wc = writer(c0, c);
        const liveFragment = { ...M(1), fromTick: 42, toTick: 48042, timescale: 48000 };
        await auth.append({ ...wc, fragment: liveFragment });
        const explicit = await auth.end({ ...c, expectedRevision: 1, key: 'fixture-explicit-active-end' });
        assert.equal(explicit.broadcast.lifecycle.state, 'ended');
        await assert.rejects(auth.heartbeat(wc), { status: 409 });
        await assert.rejects(auth.append({ ...wc, fragment: M(2) }), { status: 409 });
        await model.updateObject(c.objectId, { owner_subject: other });
        await assert.rejects(auth.end({ ...c, expectedRevision: 1, key: 'fixture-explicit-active-end' }), { status: 404 });
        console.log('  transaction rollback left no state/alias/outbox; verified alias cannot retarget');
        const required = await intake(9701, { stage: false });
        await assert.rejects(auth.open(required), { status: 404 }, 'plausible numeric VOD/Live IDs are not authorization');
        const expired = { ...required, sourceReservation: token() };
        await reserve(expired, now);
        await assert.rejects(auth.open(expired), { status: 404 }, 'an exact-tick expired reservation cannot be consumed');
        assert.equal(await consumed(expired), null);
        const wrongActor = { ...required, actor: other, sourceReservation: token() };
        await reserve(wrongActor);
        await assert.rejects(auth.open({ ...required, sourceReservation: wrongActor.sourceReservation }), { status: 404 });
        const wrongKey = { ...required, sourceKey: 'wrong-logical-source', sourceReservation: token() };
        await reserve(wrongKey);
        await assert.rejects(auth.open({ ...required, sourceReservation: wrongKey.sourceReservation }), { status: 404 });
        const anotherVod = { ...required, vodId: await source(9701), sourceReservation: token() };
        await reserve(anotherVod);
        await assert.rejects(auth.open({ ...required, sourceReservation: anotherVod.sourceReservation }), { status: 404 });
        await reserve(required);
        await model.updateObject(required.objectId, { visibility: 'unlisted' });
        await assert.rejects(auth.open(required), { status: 404 }, 'reservation is not current canonical visibility');
        await model.updateObject(required.objectId, { visibility: 'private' });
        await db.run('UPDATE vods SET visibility=?,is_public=1 WHERE id=?', ['public', required.vodId]);
        await assert.rejects(auth.open(required), { status: 404 }, 'reservation is not current VOD visibility');
        await db.run('UPDATE vods SET visibility=?,is_public=0 WHERE id=?', ['private', required.vodId]);
        assert.equal(await consumed(required), null, 'wrong ACL did not burn the exact reservation');
        const proved = await auth.open(required);
        assert.deepEqual(await auth.open(required), proved);
        assert.ok(await consumed(required));
        assert.deepEqual(await eventTypes(required.objectId), ['media.broadcast.opened']);
        const canonicalPublic = await intake(9702, { stage: false });
        await model.updateObject(canonicalPublic.objectId, { visibility: 'public' });
        const privateSource = { ...canonicalPublic, visibility: 'public' };
        await reserve(privateSource);
        assert.equal((await auth.open(privateSource)).broadcast.object_id, privateSource.objectId);
        const backing = await db.get('SELECT visibility,is_public FROM vods WHERE id=?', [privateSource.vodId]);
        assert.deepEqual([backing.visibility, Number(backing.is_public)], ['private', 0], 'public canonical ACL never opens backing VOD');
        console.log('  numeric-only, mismatched, expired and ACL-drifted sources refused; exact evidence consumed once');


        // This dark boundary never adopts a preexisting active writer or
        // stored legacy payload; the trusted caller still owns reservation.
        const legacy = await intake(9601);
        await db.run('UPDATE vods SET is_recording=1 WHERE id=?', [legacy.vodId]);
        await assert.rejects(auth.open(legacy), { status: 404 });
        await db.run('UPDATE vods SET is_recording=0,file_path=? WHERE id=?', ['fixture-unread-legacy.webm', legacy.vodId]);
        await assert.rejects(auth.open(legacy), { status: 404 });
        await db.run('UPDATE vods SET file_path=NULL,clips_only=1 WHERE id=?', [legacy.vodId]);
        await assert.rejects(auth.open(legacy), { status: 404 });
        await assert.rejects(auth.resolveLiveAlias({ actor: owner, liveStreamId: 9601 }), { status: 404 });
        assert.deepEqual(await eventTypes(legacy.objectId), []);
        assert.equal(await protection.isProtected(legacy.vodId), false);
        console.log('  unsupported active, stored and clips-only legacy sources refused with no state, alias or event');

        // Preserve the original synchronous per-VOD reservation through the
        // asynchronous protection query, even for ordinary legacy sources.
        const finalize = require('../server/vod/finalize');
        const unusedLegacyVod = 999_888;
        const originalCheck = protection.isProtected;
        let arrive, proceed, inFlight, checks = 0;
        const arrived = new Promise((resolve) => { arrive = resolve; });
        const gate = new Promise((resolve) => { proceed = resolve; });
        try {
            protection.isProtected = async (id) => {
                assert.equal(id, unusedLegacyVod);
                checks++;
                arrive();
                await gate;
                return await originalCheck(id);
            };
            inFlight = finalize.finalizeVod(unusedLegacyVod);
            await arrived;
            assert.equal(finalize.isFinalizing(unusedLegacyVod), true);
            assert.equal(await finalize.finalizeVod(unusedLegacyVod), null);
            assert.equal(checks, 1);
        } finally {
            proceed();
            protection.isProtected = originalCheck;
            assert.equal(await inFlight, null);
        }
        assert.equal(finalize.isFinalizing(unusedLegacyVod), false);
        console.log('  two concurrent legacy finalizers kept one in-process reservation across async ownership lookup');
        console.log('broadcast authority: passed');
    } finally {
        events._reset();
        await db.close();
    }
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
