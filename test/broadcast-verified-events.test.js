'use strict';

const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const contracts = require('openvibe-contracts');
const db = require('../server/db/database');
const model = require('../server/objects/model');
const { createBroadcastAuthority, WINDOW_MS, LEASE_MS } = require('../server/broadcasts/authority');
const { createEventReader } = require('../server/broadcasts/verified-events');

const owner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
const other = 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2';
const token = () => randomBytes(32).toString('hex');

async function main() {
    await db.upsertApp({ app_id: 'live', api_key: 'synthetic-verified-events-fixture' });
    let now = Date.parse('2026-12-17T10:00:00.000Z');
    let publishing = true;
    const shared = {
        authorize: async ({ actor }) => actor === owner,
        verifyDurable: async () => true,
        clock: async () => now,
        publish: async () => publishing ? { event_id: 'fixture-lifecycle-receipt' } : null,
    };
    let authority = createBroadcastAuthority({ ...shared, recordVerifiedTimelineEvents: true });
    const read = createEventReader({ db, secret: token(), now: () => now });
    let source = 9700;

    async function freshObject() {
        return await model.createObject({ app_id: 'live', owner_subject: owner,
            kind: 'asset', lifecycle_status: 'ready', mime_type: 'video/mp4', visibility: 'private' });
    }
    async function allocate(request) {
        const liveStreamId = ++source;
        const vodId = Number((await db.createVod({ app_id: 'live', stream_id: liveStreamId, visibility: 'private' })).lastInsertRowid);
        const result = { ...request, actor: owner, liveStreamId, vodId, sourceKey: 'fixture-source',
            visibility: 'private', sourceReservation: token(), writerToken: token() };
        await db.run(`INSERT INTO media_broadcast_source_reservations (reservation_digest,object_id,owner_subject,live_stream_id,
            legacy_vod_id,source_key,visibility,expires_at) VALUES (?,?,?,?,?,?,?,?)`,
        [createHash('sha256').update(result.sourceReservation).digest('hex'), result.objectId, owner, liveStreamId,
            vodId, result.sourceKey, 'private', new Date(now + WINDOW_MS * 2).toISOString()]);
        return result;
    }
    async function appendAndBuildSeal(request, opened, key) {
        const writer = { ...request, partId: opened.part_id };
        const append = await authority.append({ ...writer, fragment: {
            sequence: 1, fromTick: 0, toTick: 90_000, timescale: 90_000, length: 2048, digest: 'a'.repeat(64),
        } });
        return { ...writer, expectedRevision: opened.broadcast.revision, sequence: 1, manifestDigest: append.digest, key };
    }

    const objectId = await freshObject();
    const first = await allocate({ objectId, generation: 1, fromMs: 0, key: 'fixture-open-new' });
    const opened = await authority.open(first);
    assert.deepEqual((await read(owner, objectId)).events, [], 'new verified history, no sealed part yet');
    const firstSeal = await appendAndBuildSeal(first, opened, 'fixture-seal-first');
    publishing = false;
    await assert.rejects(authority.seal(firstSeal), { status: 503 });
    assert.deepEqual((await read(owner, objectId)).events, [], 'event and part rollback together');
    publishing = true;
    const sealed = await authority.seal(firstSeal);
    await authority.seal(firstSeal);
    const firstRead = await read(owner, objectId);
    assert.deepEqual(firstRead.events.map((e) => [e.kind, e.at_ms, e.playback.state]),
        [['part_boundary', 0, 'unavailable']]);
    assert.equal(firstRead.events[0].revision, sealed.revision);
    assert.equal(firstRead.events[0].at, undefined);

    // Recreate the authority with rollout disabled. Previously covered
    // broadcasts must still record each later seal or the read would lie.
    authority = createBroadcastAuthority(shared);
    const step = async (current, row, generation, from) => {
        now += LEASE_MS;
        const stopped = await authority.interrupt({ ...current, partId: row.partId,
            expectedRevision: row.revision, key: 'fixture-interrupt-' + generation, reason: 'network' });
        const input = await allocate({ objectId, generation, fromMs: from,
            key: 'fixture-resume-' + generation, expectedRevision: stopped.revision });
        const joined = await authority.resume(input);
        const output = await authority.seal(await appendAndBuildSeal(input, joined, 'fixture-seal-' + generation));
        return { input, output, partId: joined.part_id };
    };
    const two = await step(first, { revision: sealed.revision, partId: opened.part_id }, 2, 7000);
    const firstPage = await read(owner, objectId, { limit: 1 });
    assert.ok(firstPage.next_cursor && firstPage.head_revision === two.output.revision);
    const modern = await read(owner, objectId);
    assert.equal(contracts.validate('media.timeline-event-list@1', modern).valid, true);
    assert.equal(modern.events.length, 3);
    const gap = modern.events.find((e) => e.kind === 'gap');
    assert.deepEqual([gap.at_ms, gap.payload.to_ms, gap.payload.reason, gap.playback],
        [1000, 7000, 'network', { state: 'gap' }]);
    assert.equal(modern.events[0].event_id, firstRead.events[0].event_id);

    const three = await step(two.input, { revision: two.output.revision, partId: two.partId }, 3, 10_000);
    assert.ok(three.output.revision > firstPage.head_revision);
    const continued = await read(owner, objectId, { limit: 100, cursor: firstPage.next_cursor });
    assert.equal(continued.next_cursor, null);
    assert.deepEqual([...firstPage.events, ...continued.events], modern.events, 'late seal cannot enter old cursor page');
    assert.equal((await read(owner, objectId)).events.length, 5);
    const expiredAt = now;
    now += 15 * 60 * 1000;
    await assert.rejects(read(owner, objectId, { cursor: firstPage.next_cursor }), { status: 400 });
    now = expiredAt;
    await assert.rejects(read(other, objectId, { cursor: firstPage.next_cursor }), { status: 404 });
    await assert.rejects(read(owner, objectId, { cursor: firstPage.next_cursor.replace(/^./, (m) => m === 'A' ? 'B' : 'A') }), { status: 400 });
    await assert.rejects(read(owner, objectId, { limit: 101 }), { status: 400 });
    const gapId = gap.event_id;
    await db.run('UPDATE media_broadcast_parts SET gap_event_id=NULL WHERE gap_event_id=?', [gapId]);
    await assert.rejects(read(owner, objectId), { status: 503 }, 'incomplete covered event evidence fails closed');
    await db.run('UPDATE media_broadcast_parts SET gap_event_id=? WHERE object_id=? AND part_id=?',
        [gapId, objectId, two.partId]);
    await db.run("UPDATE media_objects SET visibility='public' WHERE id=?", [objectId]);
    await assert.rejects(read(owner, objectId, { cursor: firstPage.next_cursor }), { status: 400 });
    await db.run("UPDATE media_objects SET review_status='hidden' WHERE id=?", [objectId]);
    await assert.rejects(read(owner, objectId), { status: 404 });

    const legacy = await freshObject();
    const legacyRequest = await allocate({ objectId: legacy, generation: 1, fromMs: 0, key: 'fixture-open-legacy' });
    await authority.open(legacyRequest);
    await assert.rejects(read(owner, legacy), { status: 503 }, 'uncovered old broadcasts do not look empty');
    console.log('broadcast verified events: atomic sealed IDs, local gaps, mixed-version writer, fixed head, and current ACL passed');
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(async () => { await db.close(); await globalThis.__ovMediaTestDbClose?.(); });
