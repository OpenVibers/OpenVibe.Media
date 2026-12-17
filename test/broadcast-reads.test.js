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
const owner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
const other = 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2';
const when = '2026-12-17T10:00:00.000Z';
const claims = {
    owner: { sub: owner, aud: 'openvibe.media' },
    other: { sub: other, aud: ['openvibe.media'], role: 'admin' },
    badAudience: { sub: owner, aud: 'openvibe.live' },
    service: { sub: 'svc:live', aud: 'openvibe.media', subject_id: owner },
    typed: { sub: owner, aud: 'openvibe.media', purpose: 'export' },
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
    const theirs = await make(other);
    const entries = [[1, 0, 4000, 'unknown'], [2, 7000, 9000, 'network']];
    for (const [generation, from, to, reason] of entries) {
        await db.run('INSERT INTO media_broadcast_live_aliases (live_stream_id,object_id) VALUES (?,?)', [generation, first]);
        const vod = Number((await db.createVod({ app_id: 'live', stream_id: generation, visibility: 'private' })).lastInsertRowid);
        await db.run(`INSERT INTO media_broadcast_parts (object_id,part_id,live_stream_id,legacy_vod_id,generation,
            owner_fence_digest,journal_lineage,lease_until_at,state,from_ms,to_ms,sealed_at,gap_reason,
            first_tick,next_tick,timescale,sequence,manifest_digest)
            VALUES (?,?,?,?,?,?,'fixture-lineage',?,'sealed',?,?,?,?,0,2,1,1,?)`,
        [first, 'part' + generation, generation, vod, generation, 'a'.repeat(64), when, from, to, when, reason, 'b'.repeat(64)]);
    }

    const app = express();
    app.use(express.json());
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    require('../server/auth')._setNetworkPublicKeyForTests(keys.publicKey);
    const { verify } = createAuthClient({ networkUrl: 'https://network.example.invalid',
        networkInternalUrl: 'http://127.0.0.1:1',
        oauth: { clientId: 'media', clientSecret: '', redirectUri: 'https://media.example.invalid/auth/callback' } });
    const now = Math.floor(Date.now() / 1000);
    const tokens = Object.fromEntries(Object.entries({ ...claims, expired: { ...claims.owner, exp: now - 600 } })
        .map(([name, value]) => [name, contracts.serviceAuth.signServiceToken({
            iss: 'https://network.example.invalid', iat: now, exp: now + 300, ...value,
        }, keys.privateKey)]));
    app.use('/off', createRoutes({ verify, enabled: false }));
    app.use(createRoutes({ verify, enabled: enabledBy(env), origin: 'https://media.example.invalid' }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const get = (path, token, extra = {}) => fetch(url + path, {
        headers: { ...(token ? { Authorization: 'Bearer ' + (tokens[token] ?? token) } : {}), ...extra },
    });
    const rpc = (body, token = 'owner', headers = {}, prefix = '') => fetch(url + prefix + '/mcp/broadcasts', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (tokens[token] ?? token), ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
    });
    try {
        assert.equal((await get('/off/v1/broadcasts/' + first, 'owner')).status, 404);
        assert.equal((await rpc({ method: 'tools/list' }, 'owner', {}, '/off')).status, 404);
        for (const token of [null, 'badAudience', 'service', 'typed', 'expired', 'forged']) {
            assert.equal((await get('/v1/broadcasts/' + first, token, { 'X-OV-User-Id': owner })).status, 401);
        }
        assert.equal((await rpc({ method: 'tools/list' }, 'service')).status, 401);
        assert.equal((await rpc({ method: 'tools/list' }, 'owner', { Origin: 'https://wrong.example.invalid' })).status, 403);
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
        const missing = await get(path, 'other', { 'X-OV-User-Id': owner });
        assert.equal(missing.status, 404);
        const notBroadcast = await get('/v1/broadcasts/' + 'med_00000000000000000000000000', 'owner');
        assert.equal(notBroadcast.status, 404);
        assert.deepEqual(await missing.json(), await notBroadcast.json());
        const page = await (await get('/api/v1/broadcasts?limit=1', 'owner')).json();
        assert.equal(page.broadcasts.length, 1);
        const last = await (await get('/v1/broadcasts?limit=1&before=' + page.next_before, 'owner')).json();
        assert.equal(last.broadcasts.length, 1);
        assert.deepEqual([page, last].flatMap((p) => p.broadcasts.map((b) => b.object_id)).sort(), [first, second].sort());
        assert.ok(!JSON.stringify([page, last]).includes(theirs));
        assert.equal((await get('/v1/broadcasts?limit=51', 'owner')).status, 400);
        assert.equal((await get(path + '/events', 'owner')).status, 503);
        assert.equal((await get(path + '/events', 'other')).status, 404);

        const legacy = await (await rpc({ method: 'initialize', params: { protocolVersion: '2025-11-25' } })).json();
        assert.equal(legacy.result.capabilities.tools !== undefined, true);
        const listing = await (await rpc({ method: 'tools/list' })).json();
        assert.deepEqual(listing.result.tools.map((t) => t.name), [
            'media.broadcast.list', 'media.broadcast.get', 'media.broadcast.parts',
        ]);
        assert.ok(listing.result.tools.every((t) => t.annotations.readOnlyHint === true));
        const named = (op, args) => ({ method: 'tools/call', params: { name: 'media.broadcast.' + op, arguments: args } });
        const modern = modernRequest({ id: 1, ...named('parts', { object_id: first }) });
        const parts = await (await rpc(modern.body, 'owner', modern.headers)).json();
        assert.equal(parts.result.resultType, 'complete');
        assert.deepEqual(parts.result.structuredContent.parts, broadcast.parts);
        const noPeek = await (await rpc(named('get', { object_id: first }), 'other')).json();
        assert.deepEqual(noPeek.result.content, [{ type: 'text', text: 'Broadcast not found' }]);
        assert.equal((await rpc(named('get', { object_id: first, owner_subject: owner }))).status, 400);
        assert.equal((await rpc(named('end', { object_id: first }))).status, 400);
        await db.run("UPDATE media_objects SET review_status='hidden' WHERE id=?", [first]);
        assert.equal((await get(path, 'owner')).status, 404, 'no replay from cache once hidden');
        const revised = await (await rpc(named('list', {}))).json();
        assert.deepEqual(revised.result.structuredContent.broadcasts.map((it) => it.object_id), [second]);
        await db.run('UPDATE media_broadcasts SET dedicated_revoked_at=? WHERE object_id=?', [when, second]);
        assert.deepEqual((await (await rpc(named('list', {}))).json()).result.structuredContent.broadcasts, []);
        console.log('broadcast reads: owner-only GET and MCP, revocation, paging, sealed parts, flags and no write tools passed');
    } finally {
        server.close();
        await once(server, 'close');
    }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
