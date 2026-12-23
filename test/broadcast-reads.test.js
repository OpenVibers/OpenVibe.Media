'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { generateKeyPairSync } = require('node:crypto');
const { modernRequest } = require('openvibe-sdk/mcp');
const contracts = require('openvibe-contracts');
const db = require('../server/db/database');
const model = require('../server/objects/model');
const { createAuthClient } = require('../server/user-auth');
const { createRoutes, enabledBy } = require('../server/broadcasts/read-routes');
const { summarizeHealth, locate } = require('../server/broadcasts/read');
const owner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
const other = 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2';
const tailOwner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNC3';
const when = '2026-12-17T10:00:00.000Z';
const delegated = { sub: owner, subject_id: owner, typ: 'delegated', svc: ['media'], act: { sub: 'ck_test_caller' }, scope: 'read', role: 'user', aud: ['openvibe.media'] };
const claims = {
    owner: { sub: owner, aud: 'openvibe.media' },
    other: { sub: other, aud: ['openvibe.media'], role: 'admin' },
    tailOwner: { sub: tailOwner, aud: 'openvibe.media' },
    badAudience: { sub: owner, aud: 'openvibe.live' },
    service: { sub: 'svc:live', aud: 'openvibe.media', subject_id: owner },
    typed: { sub: owner, aud: 'openvibe.media', purpose: 'export' },
    delegatedRead: delegated,
    delegatedWrite: { ...delegated, scope: 'write' },
    delegatedWrongService: { ...delegated, svc: ['tools'] },
    delegatedWrongAudience: { ...delegated, aud: ['openvibe.network'] },
    delegatedExpired: { ...delegated, iat: Math.floor(Date.now() / 1000) - 900, exp: Math.floor(Date.now() / 1000) - 600 },
    delegatedNoActor: { sub: owner, subject_id: owner, typ: 'delegated', svc: ['media'], scope: 'read', role: 'user', aud: ['openvibe.media'] },
};

async function main() {
    assert.equal(enabledBy({}), false);
    assert.equal(enabledBy({ MEDIA_TIMELINE_ENABLED: '1' }), false);
    assert.equal(enabledBy({ MEDIA_BROADCAST_READ_ENABLED: '1' }), false);
    const env = { MEDIA_TIMELINE_ENABLED: '1', MEDIA_BROADCAST_READ_ENABLED: '1' };
    assert.equal(enabledBy(env), true);
    await db.upsertApp({ app_id: 'live', api_key: 'synthetic-broadcast-read-fixture' });
    async function make(subject) {
        const id = await model.createObject({ app_id: 'live', owner_subject: subject, kind: 'asset',
            lifecycle_status: 'ready', mime_type: 'video/mp4', visibility: 'private' });
        await db.run(`INSERT INTO media_broadcasts
            (object_id,owner_subject,source_key,revision,state,generation,changed_at)
            VALUES (?,?,'fixture-source',5,'live',2,?)`, [id, subject, when]);
        return id;
    }
    const first = await make(owner);
    const second = await make(owner);
    // The second broadcast ended deliberately: the list must say so (and why), not just its state word.
    await db.run(`UPDATE media_broadcasts SET state='ended', ended_at=?, end_reason='creator_end', changed_at=? WHERE object_id = ?`, [when, when, second]);
    // An interrupted broadcast (rejoin window still open) and one that ended by grace expiry:
    // the two lifecycle cases the list must distinguish without a get per row.
    const interrupted = await make(owner);
    const rejoinWhen = '2026-12-17T10:30:00.000Z'; // the table pins rejoin_until_at = interrupted_at + 30 minutes
    await db.run(`UPDATE media_broadcasts SET state='interrupted', interrupted_at=?, rejoin_until_at=?, interruption_reason='network', changed_at=? WHERE object_id = ?`,
        [when, rejoinWhen, when, interrupted]);
    const graceEnded = await make(owner);
    await db.run(`UPDATE media_broadcasts SET state='ended', ended_at=?, end_reason='grace_expired', changed_at=? WHERE object_id = ?`, [when, when, graceEnded]);
    const theirs = await make(other);
    const entries = [[1, 0, 4000, 'unknown'], [2, 7000, 9000, 'network']];
    const events = ['evt_' + contracts.ids.ulid(), 'evt_' + contracts.ids.ulid(), 'evt_' + contracts.ids.ulid()];
    for (const [generation, from, to, reason] of entries) {
        await db.run('INSERT INTO media_broadcast_live_aliases (live_stream_id,object_id) VALUES (?,?)', [generation, first]);
        const vod = Number((await db.createVod({ app_id: 'live', stream_id: generation, visibility: 'private' })).lastInsertRowid);
        await db.run(`INSERT INTO media_broadcast_parts (object_id,part_id,live_stream_id,legacy_vod_id,generation,
            owner_fence_digest,journal_lineage,lease_until_at,state,from_ms,to_ms,sealed_at,gap_reason,
            first_tick,next_tick,timescale,sequence,manifest_digest,sealed_revision,boundary_event_id,gap_event_id)
            VALUES (?,?,?,?,?,?,'fixture-lineage',?,'sealed',?,?,?,?,0,2,1,1,?,?,?,?)`,
        [first, 'part' + generation, generation, vod, generation, 'a'.repeat(64), when, from, to, when, reason, 'b'.repeat(64),
            generation, events[generation - 1], generation === 2 ? events[2] : null]);
    }
    await db.run('UPDATE media_broadcasts SET timeline_events_covered = true WHERE object_id = ?', [first]);
    // Ended broadcasts whose last part was fenced, not sealed: Creator End and grace expiry fence a writing part
    // (authority finish/interrupt), and reconciliation may still seal its recorded tail or abandon an empty one.
    // A separate owner keeps the list walks above unchanged.
    let tailStream = 100;
    async function addPart(objectId, generation, state, from, to, reason, recorded = true) {
        tailStream += 1;
        await db.run('INSERT INTO media_broadcast_live_aliases (live_stream_id,object_id) VALUES (?,?)', [tailStream, objectId]);
        const vod = Number((await db.createVod({ app_id: 'live', stream_id: tailStream, visibility: 'private' })).lastInsertRowid);
        const sealed = state === 'sealed';
        await db.run(`INSERT INTO media_broadcast_parts (object_id,part_id,live_stream_id,legacy_vod_id,generation,
            owner_fence_digest,journal_lineage,lease_until_at,state,from_ms,to_ms,sealed_at,gap_reason,
            first_tick,next_tick,timescale,sequence,manifest_digest,reconciler_digest,reconcile_until_at)
            VALUES (?,?,?,?,?,?,'fixture-lineage',?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [objectId, 'g' + generation, tailStream, vod, generation, 'a'.repeat(64), when, state, from, sealed ? to : null,
            sealed ? when : null, reason, recorded ? 0 : null, recorded ? 2 : null, recorded ? 1 : null, recorded ? 1 : 0,
            'b'.repeat(64), state === 'fenced' && recorded ? 'c'.repeat(64) : null,
            state === 'fenced' && recorded ? '2999-01-01T00:00:00.000Z' : null]);
    }
    async function endedWithTail(reason, recordedTail) {
        const id = await make(tailOwner);
        if (reason === 'grace_expired') {
            await db.run(`UPDATE media_broadcasts SET state='ended', interrupted_at=?, rejoin_until_at=?, interruption_reason='network',
                ended_at=?, end_reason='grace_expired', changed_at=? WHERE object_id=?`, [when, rejoinWhen, rejoinWhen, rejoinWhen, id]);
        } else {
            await db.run(`UPDATE media_broadcasts SET state='ended', ended_at=?, end_reason='creator_end', changed_at=? WHERE object_id=?`, [when, when, id]);
        }
        await addPart(id, 1, 'sealed', 0, 3000, 'unknown');
        await addPart(id, 2, 'sealed', 5000, 8000, 'restart');
        // A recorded tail starts after a network gap; an empty one right at the sealed end.
        await addPart(id, 3, 'fenced', recordedTail ? 9000 : 8000, null, 'network', recordedTail);
        return id;
    }
    const tails = [];
    for (const reason of ['creator_end', 'grace_expired']) {
        for (const recordedTail of [true, false]) tails.push({ reason, recordedTail, id: await endedWithTail(reason, recordedTail) });
    }

    const app = express();
    app.use(express.json());
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    require('../server/auth')._setNetworkPublicKeyForTests(keys.publicKey);
    const { verify, verifyDelegated } = createAuthClient({ networkUrl: 'https://network.example.invalid',
        networkInternalUrl: 'http://127.0.0.1:1',
        oauth: { clientId: 'media', clientSecret: '', redirectUri: 'https://media.example.invalid/auth/callback' } });
    const now = Math.floor(Date.now() / 1000);
    const tokens = Object.fromEntries(Object.entries({ ...claims, expired: { ...claims.owner, exp: now - 600 } })
        .map(([name, value]) => [name, contracts.serviceAuth.signServiceToken({
            iss: 'https://network.example.invalid', iat: now, exp: now + 300, ...value,
        }, keys.privateKey)]));
    const eventSecret = 'broadcast-events-test-secret-0123456789';
    app.use('/off', createRoutes({ verify, enabled: false }));
    app.use('/nosecret', createRoutes({ verify, enabled: enabledBy(env), origin: 'https://media.example.invalid' }));
    app.use('/shortsecret', createRoutes({ verify, enabled: enabledBy(env), origin: 'https://media.example.invalid', eventSecret: 'too-short' }));
    app.use(createRoutes({ verify, delegatedVerify: verifyDelegated, enabled: enabledBy(env), origin: 'https://media.example.invalid', eventSecret }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const get = (path, token, extra = {}) => fetch(url + path, {
        headers: { ...(token ? { Authorization: 'Bearer ' + (tokens[token] ?? token) } : {}), ...extra },
    });
    const rpc = (body, token = 'owner', headers = {}, prefix = '') => fetch(url + prefix + '/mcp/broadcasts', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + (tokens[token] ?? token) } : {}), ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
    });
    try {
        assert.equal((await get('/off/v1/broadcasts/' + first, 'owner')).status, 404);
        assert.equal((await rpc({ method: 'tools/list' }, 'owner', {}, '/off')).status, 404);
        for (const token of [null, 'badAudience', 'service', 'typed', 'expired', 'forged']) {
            assert.equal((await get('/v1/broadcasts/' + first, token, { 'X-OV-User-Id': owner })).status, 401);
        }
        assert.equal((await rpc({ method: 'tools/list' }, null)).status, 200, 'the network MCP server lists the tool declarations without an owner token');
        assert.equal((await rpc({ method: 'tools/call', params: { name: 'media.broadcast.list', arguments: {} } }, 'service')).status, 401);
        assert.equal((await rpc({ method: 'tools/call', params: { name: 'media.broadcast.list', arguments: {} } }, null)).status, 401);
        assert.equal((await rpc({ method: 'tools/list' }, null, { Origin: 'https://wrong.example.invalid' })).status, 403);
        const path = '/v1/broadcasts/' + first;
        const res = await get(path, 'owner');
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        const broadcast = await res.json();
        assert.equal(contracts.validate('media.broadcast@1', broadcast).valid, true);
        assert.deepEqual(broadcast.parts, [
            { part_id: 'part1', from_ms: 0, to_ms: 4000, playback: null },
            { part_id: 'part2', from_ms: 7000, to_ms: 9000, playback: null },
        ]);
        assert.deepEqual(broadcast.gaps, [{ from_ms: 4000, to_ms: 7000, reason: 'network' }]);
        const healthRes = await get(path + '/health', 'owner');
        assert.equal(healthRes.status, 200);
        assert.equal(healthRes.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await healthRes.json(), { object_id: first, revision: broadcast.revision,
            snapshot_at: broadcast.snapshot_at, lifecycle: broadcast.lifecycle,
            interruptions: { count: 1, total_ms: 3000, longest_ms: 3000, causes: { network: { count: 1, total_ms: 3000 } } } });
        assert.equal((await get('/api/v1/broadcasts/' + first + '/health', 'owner')).status, 200);
        assert.equal((await get(path + '/health', 'other')).status, 404);
        assert.equal((await get(path + '/health', null)).status, 401);
        assert.deepEqual(summarizeHealth({ object_id: first, revision: 2, snapshot_at: '2026-01-01T00:00:00.000Z', lifecycle: { state: 'ended' },
            gaps: [{ from_ms: 0, to_ms: 1000, reason: 'restart' }, { from_ms: 2000, to_ms: 6000, reason: 'away' }, { from_ms: 7000, to_ms: 8500, reason: 'weird' }] }),
        { object_id: first, revision: 2, snapshot_at: '2026-01-01T00:00:00.000Z', lifecycle: { state: 'ended' },
            interruptions: { count: 3, total_ms: 6500, longest_ms: 4000,
                causes: { restart: { count: 1, total_ms: 1000 }, away: { count: 1, total_ms: 4000 }, unknown: { count: 1, total_ms: 1500 } } } });
        // Position: an elapsed moment before, inside, between and after the two sealed parts (live broadcast).
        const at = async (ms) => { const r = await get(path + '/position?at_ms=' + ms, 'owner'); assert.equal(r.status, 200, String(ms)); return r.json(); };
        const head = { object_id: first, revision: broadcast.revision, snapshot_at: broadcast.snapshot_at, lifecycle: broadcast.lifecycle };
        const none = { part_id: null, part_elapsed_ms: null, gap: null, resume: null, sealed_to_ms: 9000, playback: null };
        assert.deepEqual(await at(0), { ...head, ...none, at_ms: 0, position: 'part', part_id: 'part1', part_elapsed_ms: 0 });
        assert.deepEqual(await at(3999), { ...head, ...none, at_ms: 3999, position: 'part', part_id: 'part1', part_elapsed_ms: 3999 });
        assert.deepEqual(await at(4000), { ...head, ...none, at_ms: 4000, position: 'gap',
            gap: { from_ms: 4000, to_ms: 7000, reason: 'network' }, resume: { part_id: 'part2', at_ms: 7000 } }, 'a gap moment resumes at the next part');
        assert.deepEqual(await at(7500), { ...head, ...none, at_ms: 7500, position: 'part', part_id: 'part2', part_elapsed_ms: 500 });
        assert.deepEqual(await at(9000), { ...head, ...none, at_ms: 9000, position: 'unsealed' }, 'past the sealed end of a live broadcast is not "after"');
        for (const bad of ['', '-1', '1.5', 'abc', '9999999999999999']) {
            const r = await get(path + '/position?at_ms=' + bad, 'owner');
            assert.equal(r.status, 400, bad);
            assert.equal((await r.json()).detail, 'Invalid position');
        }
        assert.equal((await get(path + '/position', 'owner')).status, 400);
        assert.equal((await get(path + '/position?at_ms=0', 'other')).status, 404);
        assert.equal((await get(path + '/position?at_ms=0', null)).status, 401);
        const ended = { object_id: first, revision: 1, snapshot_at: when, lifecycle: { state: 'ended' }, gaps: [],
            parts: [{ part_id: 'a', from_ms: 2000, to_ms: 5000 }, { part_id: 'b', from_ms: 5000, to_ms: 6000 }, { part_id: 'c', from_ms: 8000, to_ms: 9000 }] };
        assert.deepEqual([locate(ended, 1000).position, locate(ended, 1000).resume], ['before', { part_id: 'a', at_ms: 2000 }]);
        assert.deepEqual([locate(ended, 5000).part_id, locate(ended, 5000).part_elapsed_ms], ['b', 0], 'a touching boundary belongs to the next part');
        assert.deepEqual(locate(ended, 6500).gap, { from_ms: 6000, to_ms: 8000, reason: 'unknown' }, 'an unrecorded gap reason stays unknown');
        assert.deepEqual([locate(ended, 9000, { settled: true }).position, locate(ended, 9000, { settled: true }).resume], ['after', null]);
        assert.equal(locate(ended, 9000).position, 'unsealed', 'without proof every part is settled, an ended broadcast is not "after"');
        assert.equal(locate(ended, 9000, { settled: 'yes' }).position, 'unsealed');
        assert.deepEqual([locate({ ...ended, parts: [] }, 0).position, locate({ ...ended, parts: [] }, 0).sealed_to_ms], ['unsealed', null],
            'no sealed parts is unknown, never "after"');
        // Creator End and grace expiry with a fenced tail (nonempty or empty): past the sealed end stays unsealed, over
        // HTTP and MCP, until reconciliation seals the tail or abandons it; parts, gaps and boundaries already answer.
        const tailAt = async (id, ms) => {
            const r = await get('/v1/broadcasts/' + id + '/position?at_ms=' + ms, 'tailOwner');
            assert.equal(r.status, 200, id + '@' + ms);
            return r.json();
        };
        const tailMcp = async (id, ms) => {
            const body = await (await rpc({ method: 'tools/call', params: { name: 'media.broadcast.position', arguments: { object_id: id, at_ms: ms } } }, 'tailOwner')).json();
            return body.result.structuredContent;
        };
        const pick = (r) => ({ position: r.position, part_id: r.part_id, part_elapsed_ms: r.part_elapsed_ms, gap: r.gap,
            resume: r.resume, sealed_to_ms: r.sealed_to_ms });
        const settledBefore = async (id, label) => {
            assert.deepEqual(pick(await tailAt(id, 2999)), { position: 'part', part_id: 'g1', part_elapsed_ms: 2999, gap: null, resume: null, sealed_to_ms: 8000 }, label);
            assert.deepEqual(pick(await tailAt(id, 3000)), { position: 'gap', part_id: null, part_elapsed_ms: null,
                gap: { from_ms: 3000, to_ms: 5000, reason: 'restart' }, resume: { part_id: 'g2', at_ms: 5000 }, sealed_to_ms: 8000 }, label);
            assert.deepEqual(pick(await tailAt(id, 5000)), { position: 'part', part_id: 'g2', part_elapsed_ms: 0, gap: null, resume: null, sealed_to_ms: 8000 }, label);
            assert.deepEqual(pick(await tailAt(id, 7999)), { position: 'part', part_id: 'g2', part_elapsed_ms: 2999, gap: null, resume: null, sealed_to_ms: 8000 }, label);
        };
        for (const { reason, recordedTail, id } of tails) {
            const label = reason + (recordedTail ? ' with a recorded tail' : ' with an empty tail');
            const snap = await (await get('/v1/broadcasts/' + id, 'tailOwner')).json();
            assert.equal(contracts.validate('media.broadcast@1', snap).valid, true, label);
            assert.deepEqual([snap.lifecycle.state, snap.lifecycle.reason, snap.parts.map((x) => x.part_id)], ['ended', reason, ['g1', 'g2']], label);
            await settledBefore(id, label);
            for (const ms of [8000, 8500, 9000, 20000]) {
                const r = await tailAt(id, ms);
                assert.deepEqual([r.position, r.resume, r.sealed_to_ms, r.lifecycle.reason], ['unsealed', null, 8000, reason], label + ' @' + ms + ' is not past the end yet');
            }
            assert.equal((await tailMcp(id, 8000)).position, 'unsealed', label + ' over MCP');
            assert.equal((await get('/v1/broadcasts/' + id + '/position?at_ms=8000', 'owner')).status, 404, 'still owner-only');
            if (recordedTail) {
                // Reconciliation seals the recovered tail (authority seal with recovery): a new revision and part.
                await db.run(`UPDATE media_broadcast_parts SET state='sealed', to_ms=11000, sealed_at=?, reconciler_digest=NULL,
                    reconcile_until_at=NULL WHERE object_id=? AND part_id='g3'`, [when, id]);
                await db.run('UPDATE media_broadcasts SET revision=revision+1, changed_at=? WHERE object_id=?', [rejoinWhen, id]);
                const gap = await tailAt(id, 8000);
                assert.deepEqual([gap.position, gap.gap, gap.resume, gap.sealed_to_ms], ['gap', { from_ms: 8000, to_ms: 9000, reason: 'network' },
                    { part_id: 'g3', at_ms: 9000 }, 11000], label + ': the old end is now a gap');
                assert.deepEqual([(await tailAt(id, 9000)).part_id, (await tailAt(id, 9000)).part_elapsed_ms], ['g3', 0], label);
                assert.deepEqual([(await tailAt(id, 10999)).part_id, (await tailAt(id, 10999)).part_elapsed_ms], ['g3', 1999], label);
                assert.deepEqual([(await tailAt(id, 11000)).position, (await tailAt(id, 11000)).sealed_to_ms], ['after', 11000], label);
                assert.deepEqual([(await tailMcp(id, 11000)).position, (await tailMcp(id, 9500)).part_id], ['after', 'g3'], label + ' over MCP');
            } else {
                // Reconciliation verifies the tail empty (authority seal at sequence 0): abandoned, no new revision.
                await db.run(`UPDATE media_broadcast_parts SET state='abandoned' WHERE object_id=? AND part_id='g3'`, [id]);
                await settledBefore(id, label);
                for (const ms of [8000, 20000]) {
                    const r = await tailAt(id, ms);
                    assert.deepEqual([r.position, r.resume, r.sealed_to_ms], ['after', null, 8000], label + ' @' + ms);
                }
                assert.equal((await tailMcp(id, 8000)).position, 'after', label + ' over MCP');
            }
        }
        const missing = await get(path, 'other', { 'X-OV-User-Id': owner });
        assert.equal(missing.status, 404);
        const notBroadcast = await get('/v1/broadcasts/' + 'med_00000000000000000000000000', 'owner');
        assert.equal(notBroadcast.status, 404);
        assert.deepEqual(await missing.json(), await notBroadcast.json());
        const page = await (await get('/api/v1/broadcasts?limit=1', 'owner')).json();
        assert.equal(page.broadcasts.length, 1);
        const last = await (await get('/v1/broadcasts?limit=1&before=' + page.next_before, 'owner')).json();
        assert.equal(last.broadcasts.length, 1);
        assert.deepEqual([page, last].flatMap((p) => p.broadcasts.map((b) => b.object_id)).sort(), [graceEnded, interrupted].sort());
        const all = [];
        for (let cursor = null, guard = 0; guard < 10; guard++) {
            const p = await (await get('/v1/broadcasts?limit=2' + (cursor ? '&before=' + cursor : ''), 'owner')).json();
            all.push(...p.broadcasts);
            if (!p.next_before) break;
            cursor = p.next_before;
        }
        assert.deepEqual(all.map((b) => b.object_id).sort(), [first, second, interrupted, graceEnded].sort(), 'the walk sees every owned broadcast exactly once');
        assert.deepEqual(all.find((b) => b.object_id === second).lifecycle,
            { state: 'ended', ended_at: when, reason: 'creator_end' }, 'list items carry the same lifecycle as get (why it ended matters for joins)');
        assert.deepEqual(all.find((b) => b.object_id === graceEnded).lifecycle,
            { state: 'ended', ended_at: when, reason: 'grace_expired' }, 'list items distinguish grace_expired from creator_end');
        assert.deepEqual(all.find((b) => b.object_id === interrupted).lifecycle,
            { state: 'interrupted', interrupted_at: when, rejoin_until_at: rejoinWhen, reason: 'network' }, 'list items carry the interrupted lifecycle with its rejoin window');
        assert.deepEqual(all.find((b) => b.object_id === first).lifecycle, { state: 'live' });
        assert.ok(!JSON.stringify(all).includes(theirs));
        assert.equal((await get('/v1/broadcasts?limit=51', 'owner')).status, 400);
        // Without the stable cursor secret the verified events stay dark (and are not advertised as an MCP tool).
        assert.equal((await get('/nosecret/v1/broadcasts/' + first + '/events', 'owner')).status, 503);
        const noSecretTools = await (await rpc({ method: 'tools/list' }, 'owner', {}, '/nosecret')).json();
        assert.deepEqual(noSecretTools.result.tools.map((t) => t.name), ['media.broadcast.list', 'media.broadcast.get', 'media.broadcast.parts', 'media.broadcast.health', 'media.broadcast.position', 'media.broadcast.merge_dry_run']);
        // A too-short cursor secret is refused the same way (dark events, no events tool); only a valid >=32-byte secret works.
        assert.equal((await get('/shortsecret/v1/broadcasts/' + first + '/events', 'owner')).status, 503);
        const shortSecretTools = await (await rpc({ method: 'tools/list' }, 'owner', {}, '/shortsecret')).json();
        assert.deepEqual(shortSecretTools.result.tools.map((t) => t.name), ['media.broadcast.list', 'media.broadcast.get', 'media.broadcast.parts', 'media.broadcast.health', 'media.broadcast.position', 'media.broadcast.merge_dry_run']);
        // With the secret, the owner reads the durable part-boundary and gap event page.
        const eventsRes = await get(path + '/events', 'owner');
        assert.equal(eventsRes.status, 200);
        assert.equal(eventsRes.headers.get('cache-control'), 'private, no-store');
        const pageEvents = await eventsRes.json();
        assert.equal(contracts.validate('media.timeline-event-list@1', pageEvents).valid, true);
        assert.equal(pageEvents.head_revision, 5);
        assert.equal(pageEvents.events.length, 3);
        assert.deepEqual([pageEvents.events[0].kind, pageEvents.events[0].at_ms, pageEvents.events[0].playback.state], ['part_boundary', 0, 'unavailable']);
        const gapEvent = pageEvents.events.find((e) => e.kind === 'gap');
        assert.deepEqual([gapEvent.at_ms, gapEvent.playback.state, gapEvent.payload.reason], [4000, 'gap', 'network']);
        assert.ok(pageEvents.events.some((e) => e.kind === 'part_boundary' && e.at_ms === 7000));
        assert.deepEqual(pageEvents.events, [...pageEvents.events].sort((a, b) => a.revision - b.revision || (a.event_id > b.event_id ? 1 : a.event_id < b.event_id ? -1 : 0)), 'events sort by revision then event ID');
        assert.equal(pageEvents.next_cursor, null);
        const firstEvents = await (await get(path + '/events?limit=1', 'owner')).json();
        assert.equal(firstEvents.events.length, 1);
        assert.ok(firstEvents.next_cursor);
        const restEvents = await (await get(path + '/events?limit=50&cursor=' + encodeURIComponent(firstEvents.next_cursor), 'owner')).json();
        assert.deepEqual([...firstEvents.events, ...restEvents.events], pageEvents.events);
        assert.equal((await get(path + '/events?limit=0', 'owner')).status, 400);
        assert.equal((await get(path + '/events?limit=abc', 'owner')).status, 400);
        // Deterministically invalid (04:56): tamper the cursor DATA, not the MAC tail --
        // swapping the last MAC char for 'A' can decode to the same bytes. A data change
        // always breaks the MAC, whatever cursor this run issued.
        const badCursor = firstEvents.next_cursor[0] === 'A' ? 'B' + firstEvents.next_cursor.slice(1) : 'A' + firstEvents.next_cursor.slice(1);
        assert.equal((await get(path + '/events?cursor=' + encodeURIComponent(badCursor), 'owner')).status, 400);
        assert.equal((await get(path + '/events', 'other')).status, 404);
        assert.equal((await get('/v1/broadcasts/' + second + '/events', 'owner')).status, 503, 'an uncovered broadcast never looks empty');
        // The timeline event twin answers the same owner-only verified page and cursor rules.
        for (const alias of ['/v1/timelines/' + first + '/events', '/api/v1/timelines/' + first + '/events']) {
            const ar = await get(alias, 'owner');
            assert.equal(ar.status, 200, alias);
            assert.equal(ar.headers.get('cache-control'), 'private, no-store');
            assert.deepEqual(await ar.json(), pageEvents, alias + ' matches the broadcasts events page');
            assert.equal((await get(alias, 'other')).status, 404);
            assert.equal((await get(alias + '?limit=0', 'owner')).status, 400);
            assert.equal((await get('/nosecret' + alias, 'owner')).status, 503);
        }
        assert.equal((await get('/off/v1/timelines/' + first + '/events', 'owner')).status, 404);
        assert.equal((await get('/v1/timelines/' + first + '/events', null, { 'X-OV-User-Id': owner })).status, 401);
        assert.equal((await get('/v1/timelines/' + second + '/events', 'owner')).status, 503);

        const legacy = await (await rpc({ method: 'initialize', params: { protocolVersion: '2025-11-25' } })).json();
        assert.equal(legacy.result.capabilities.tools !== undefined, true);
        const listing = await (await rpc({ method: 'tools/list' }, null)).json();
        assert.deepEqual(listing.result.tools.map((t) => t.name), [
            'media.broadcast.list', 'media.broadcast.get', 'media.broadcast.parts', 'media.broadcast.health', 'media.broadcast.position', 'media.broadcast.merge_dry_run',
            'media.broadcast.events',
        ]);
        assert.ok(listing.result.tools.every((t) => t.annotations.readOnlyHint === true));
        const named = (op, args) => ({ method: 'tools/call', params: { name: 'media.broadcast.' + op, arguments: args } });
        assert.equal((await get('/v1/broadcasts/' + first, 'delegatedRead')).status, 401, 'a delegated token is accepted on MCP only');
        for (const bad of ['delegatedWrongService', 'delegatedWrongAudience', 'delegatedExpired', 'delegatedNoActor']) {
            assert.equal((await rpc(named('list', {}), bad)).status, 401, bad + ' is refused');
        }
        for (const good of ['delegatedRead', 'delegatedWrite']) {
            const via = await rpc(named('list', {}), good);
            assert.equal(via.status, 200, good);
            const body = await via.json();
            assert.deepEqual(body.result.structuredContent.broadcasts.map((b) => b.object_id).sort(), [first, second, interrupted, graceEnded].sort());
        }
        const modern = modernRequest({ id: 1, ...named('parts', { object_id: first }) });
        const parts = await (await rpc(modern.body, 'owner', modern.headers)).json();
        assert.equal(parts.result.resultType, 'complete');
        assert.deepEqual(parts.result.structuredContent.parts, broadcast.parts);
        const viaMcp = await (await rpc(named('position', { object_id: first, at_ms: 5000 }), 'delegatedRead')).json();
        assert.deepEqual([viaMcp.result.structuredContent.position, viaMcp.result.structuredContent.resume], ['gap', { part_id: 'part2', at_ms: 7000 }]);
        assert.equal((await (await rpc(named('position', { object_id: first, at_ms: '5' }))).json()).result.isError, true);
        assert.equal((await rpc(named('position', { object_id: first }))).status, 400, 'at_ms is required');
        const noPeek = await (await rpc(named('get', { object_id: first }), 'other')).json();
        assert.deepEqual(noPeek.result.content, [{ type: 'text', text: 'Broadcast not found' }]);
        const modernEvents = modernRequest({ id: 1, ...named('events', { object_id: first, limit: 2 }) });
        const eventCall = await (await rpc(modernEvents.body, 'owner', modernEvents.headers)).json();
        assert.equal(eventCall.result.resultType, 'complete');
        assert.equal(eventCall.result.structuredContent.events.length, 2);
        assert.ok(eventCall.result.structuredContent.next_cursor);
        const badEvents = await (await rpc(named('events', { object_id: first, limit: 101 }), 'owner')).json();
        assert.equal(badEvents.result.isError, true, 'an out-of-range limit is refused');
        assert.equal((await rpc(named('get', { object_id: first, owner_subject: owner }))).status, 400);
        assert.equal((await rpc(named('end', { object_id: first }))).status, 400);
        await db.run("UPDATE media_objects SET review_status='hidden' WHERE id=?", [first]);
        assert.equal((await get(path, 'owner')).status, 404, 'no replay from cache once hidden');
        assert.equal((await get(path + '/events', 'owner')).status, 404, 'hidden objects have no event history either');
        assert.equal((await get(path + '/events?cursor=' + encodeURIComponent(firstEvents.next_cursor), 'owner')).status, 404, 'a cursor cannot replay a hidden object');
        const revised = await (await rpc(named('list', {}))).json();
        assert.deepEqual(revised.result.structuredContent.broadcasts.map((it) => it.object_id).sort(), [second, interrupted, graceEnded].sort());
        await db.run('UPDATE media_broadcasts SET dedicated_revoked_at=? WHERE object_id=?', [when, second]);
        assert.deepEqual((await (await rpc(named('list', {}))).json()).result.structuredContent.broadcasts.map((it) => it.object_id).sort(), [interrupted, graceEnded].sort());
        console.log('broadcast reads: owner-only GET and MCP, verified event pages with cursor and secret, revocation, paging, sealed parts, flags and no write tools passed');
    } finally {
        server.close();
        await once(server, 'close');
    }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
