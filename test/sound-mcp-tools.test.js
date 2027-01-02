'use strict';
// Local MCP endpoint, synthetic owner and recording, real recipe, queue and database.
// No provider or recording bytes. Keep the job queued instead of launching an encoder.
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { createRoutes } = require('../server/broadcasts/read-routes');
const db = require('../server/db/database');
const model = require('../server/objects/model');

(async () => {
    const actor = 'usr_' + 'A'.repeat(26);
    const other = 'usr_' + 'B'.repeat(26);
    await db.upsertApp({ app_id: 'live', api_key: 'local-fixture' });
    const src = await model.createObject({ app_id: 'live', owner_subject: actor, lifecycle_status: 'ready',
        kind: 'asset', visibility: 'private', mime_type: 'audio/mp4', size_bytes: 42 });
    const reads = { async get(who, id) {
        if (who !== actor || id !== src) throw Object.assign(new Error('missing'), { status: 404 });
        return { object_id: src };
    } };
    const entry = require('fs').readFileSync(require.resolve('../server/index'), 'utf8');
    assert.match(entry, /require\('\.\/sounds\/mcp-tools'\)\.createSoundTools/, 'register sound tools with broadcast MCP');
    const tools = require('../server/sounds/mcp-tools').createSoundTools({ reads });
    let kicked = 0;
    const worker = require('../server/jobs/worker');
    const kick = worker.kick;
    worker.kick = () => { kicked++; };
    const app = express();
    app.use(express.json());
    app.use(createRoutes({ enabled: true, service: reads, extraTools: tools,
        verify: async (token) => ({ aud: 'openvibe.media', sub: token === 'fixture' ? actor : other }) }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const ask = async (method, params = {}, token = 'fixture') => {
            const r = await fetch('http://127.0.0.1:' + server.address().port + '/mcp/broadcasts', {
                method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            });
            const answer = await r.json();
            assert.equal(r.status, 200, JSON.stringify(answer));
            return answer.result;
        };
        const call = (name, args, token) => ask('tools/call', { name: 'media.sound.' + name, arguments: args }, token);
        const listed = (await ask('tools/list')).tools.filter((t) => t.name.startsWith('media.sound.'));
        assert.deepEqual(listed.map((t) => [t.name, t.annotations.readOnlyHint]), [['media.sound.render', false], ['media.sound.status', true]]);
        const args = { idempotency_key: 'cut-once', recipe: { v: 1, parts: [{ src, from_ms: 0, to_ms: 1250 }] } };
        await assert.rejects(tools[0].run(args, { actor, delegated: true, scope: 'read' }), { status: 403 });
        assert.equal(kicked, 0);
        const first = await call('render', args);
        assert.ok(first.structuredContent, JSON.stringify(first));
        const sound = first.structuredContent.sound;
        assert.equal(sound.status, 'rendering');
        assert.equal(sound.duration_ms, 1250);
        assert.equal(sound.visibility, 'private');
        assert.equal((await call('render', args)).structuredContent.sound.id, sound.id);
        const query = { sound_id: sound.id };
        assert.equal((await call('status', query)).structuredContent.sound.job_id, sound.job_id);
        assert.equal((await call('status', query, 'different')).isError, true);
        assert.equal((await call('render', args, 'different')).isError, true);
        assert.equal((await call('render', { ...args, title: 'changed' })).isError, true);
        assert.equal((await call('render', { ...args, recipe: { v: 1, parts: [] } })).isError, true);
        assert.equal(kicked, 1);
        assert.equal((await db.all('SELECT id FROM media_sounds')).length, 1);
        console.log('sound MCP: registration, owner, private render, replay, status and refusal checks passed');
    } finally { worker.kick = kick; server.close(); }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
