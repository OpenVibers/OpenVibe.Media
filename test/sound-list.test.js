'use strict';
// GET /api/v2/:app/sounds?made_from=me pages over the sounds that quote the caller: a newer sound that quotes someone
// else is not on her page, so `limit` counts only hers and `next_before` leads to the older ones (docs/sounds.md).
const assert = require('assert');
const http = require('http');

(async () => {
    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const model = require('../server/objects/model');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v2/:app/sounds', require('../server/sounds/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const list = async (user, q = '') => {
        const res = await fetch(`${api}/api/v2/live/sounds?made_from=me${q}`, { headers: { authorization: 'Bearer live-key', 'x-ov-user-id': String(user) } });
        return { status: res.status, body: await res.json() };
    };

    const obj = (owner) => model.createObject({ app_id: 'live', owner_user_id: owner, lifecycle_status: 'ready', kind: 'file', visibility: 'public', mime_type: 'audio/mp4', size_bytes: 1 });
    const hers = await obj(6);
    const other = await obj(7);
    const sound = async (id, src, maker) => {
        await db.run(`INSERT INTO media_sounds (id, app_id, namespace, owner_subject, owner_user_id, title, visibility) VALUES (?, 'live', 'live', ?, ?, ?, 'public')`,
            [id, `app:live:user:${maker}`, String(maker), id]);
        await db.run("INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, 1, '{}', ?, 'test')", [id, '0'.repeat(64)]);
        await db.run('INSERT INTO media_sound_inputs (sound_id, version, object_id, source_owner_subject, from_ms, to_ms) VALUES (?, 1, ?, NULL, 0, 1000)', [id, src]);
    };
    const A = 'snd_01ARZ3NDEKTSV4RRFFQ69G5FA1';
    const B = 'snd_01ARZ3NDEKTSV4RRFFQ69G5FA2';
    const NEWER = 'snd_01ARZ3NDEKTSV4RRFFQ69G5FA9';
    await sound(A, hers, 5);
    await sound(B, hers, 5);
    await sound(NEWER, other, 5);   // newer than both, quoting only user 7

    const page1 = await list(6, '&limit=1');
    assert.strictEqual(page1.status, 200, JSON.stringify(page1.body));
    assert.deepStrictEqual([page1.body.sounds.map((s) => s.id), page1.body.next_before], [[B], B], `a newer sound of someone else's is not on her page: ${JSON.stringify(page1.body)}`);
    const page2 = await list(6, `&limit=1&before=${B}`);
    assert.deepStrictEqual(page2.body.sounds.map((s) => s.id), [A], 'the next page has the older one');
    assert.deepStrictEqual((await list(6)).body.sounds.map((s) => s.id), [B, A]);
    assert.deepStrictEqual((await list(7, '&limit=1')).body.sounds.map((s) => s.id), [NEWER]);

    server.close();
    console.log('sound list: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
