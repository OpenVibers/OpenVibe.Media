'use strict';
// The explorer and GET /api/v2/:app/sounds?made_from=me use the same projection.
// Only fixtures: a verified person and three synthetic sound recipes, no media or service calls.
const assert = require('node:assert/strict');
const express = require('express');
const { ids } = require('openvibe-contracts');
const db = require('../server/db/database');
const model = require('../server/objects/model');
const { createMeRoutes } = require('../server/me/routes');

(async () => {
    const subject = 'usr_' + ids.ulid();
    const other = 'usr_' + ids.ulid();
    const auth = { verify: async () => ({ subject_id: subject, aud: ['openvibe.media'] }) };
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use('/me', createMeRoutes({ auth }).pages);
    let serial = 0;
    const make = async (appId, owner, title, visibility = 'public') => {
        const source = await model.createObject({ app_id: appId, owner_subject: owner, lifecycle_status: 'ready',
            kind: 'file', visibility: 'public', mime_type: 'audio/mp4', size_bytes: 1 });
        const id = 'snd_' + String(++serial).padStart(26, '0');
        const recipe = { v: 1, parts: [{ src: source, from_ms: 0, to_ms: 1000 }] };
        await db.run('INSERT INTO media_sounds (id, app_id, namespace, owner_subject, title, visibility) VALUES (?, ?, ?, ?, ?, ?)',
            [id, appId, appId, other, title, visibility]);
        await db.run('INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, 1, ?, ?, ?)',
            [id, JSON.stringify(recipe), '0'.repeat(64), other]);
        await db.run('INSERT INTO media_sound_inputs (sound_id, version, object_id, source_owner_subject, from_ms, to_ms) VALUES (?, 1, ?, ?, 0, 1000)',
            [id, source, owner]);
        return id;
    };
    for (const appId of ['live', 'tools']) {
        await db.upsertApp({ app_id: appId, name: appId, api_key: 'fixture-' + appId });
        await db.ensureRootNamespace(await db.getApp(appId));
    }
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/me';
    const headers = { authorization: 'Bearer fixture' };
    const page = async (q = '') => {
        const res = await fetch(url + q, { headers });
        assert.equal(res.status, 200);
        return res.text();
    };
    try {
        const first = await make('live', subject, 'Rain & snow');
        const privateId = await make('tools', subject, 'Unpublished title', 'private');
        const unrelated = await make('live', other, 'Other sound');
        const html = await page();
        assert.match(html, /Made from my moments/);
        assert.ok(html.includes('Rain &amp; snow') && html.includes('/me/sounds/' + first + '/withdraw'));
        assert.ok(html.includes(privateId) && !html.includes('Unpublished title'));
        assert.ok(!html.includes(unrelated) && !html.includes('Other sound'));
        assert.match(html, /Take back/);
        const older = await page('?sounds_before=' + privateId);
        assert.ok(older.includes(first) && !older.includes(privateId));
        const post = (fields) => fetch(url + '/sounds/' + first + '/withdraw', {
            method: 'POST', headers, body: new URLSearchParams({ app: 'live', subject, ...fields }), redirect: 'manual',
        });
        assert.equal((await post({})).status, 400, 'confirmation is required');
        assert.equal((await post({ confirm: '1', subject: other })).status, 409, 'reload a stale form after switching accounts');
        assert.ok((await page()).includes('/me/sounds/' + first + '/withdraw'), 'unchanged before confirmation');
        const taken = await post({ confirm: '1' });
        assert.equal(taken.status, 303);
        assert.equal(taken.headers.get('location'), '/me#made-from-me');
        const now = await page();
        assert.match(now, /Taken back/);
        assert.ok(!now.includes('/me/sounds/' + first + '/withdraw'));
        assert.ok(now.includes('/me/sounds/' + privateId + '/withdraw'));
        const state = await db.get('SELECT status, withdrawn_by FROM media_sounds WHERE id = ?', [first]);
        assert.deepEqual([state.status, state.withdrawn_by], ['withdrawn', subject]);
        assert.equal((await post({ confirm: '1' })).status, 303, 'a repeat stays taken back');
        console.log('made from my moments: ok');
    } finally { server.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
