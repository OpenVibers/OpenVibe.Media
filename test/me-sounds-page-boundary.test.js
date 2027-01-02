'use strict';
// "Next sounds" on /me is offered only when a next sound exists: 49 and 50 sounds have no link, 51 links to a page
// holding the 51st, and 100 links to a second page of 50 that ends there. Fixtures only: one verified person, one
// synthetic source and recipe rows, no media or service calls.
const assert = require('node:assert/strict');
const express = require('express');
const { ids } = require('openvibe-contracts');
const db = require('../server/db/database');
const model = require('../server/objects/model');
const { createMeRoutes } = require('../server/me/routes');

(async () => {
    const subject = 'usr_' + ids.ulid();
    const maker = 'usr_' + ids.ulid();
    const auth = { verify: async () => ({ subject_id: subject, aud: ['openvibe.media'] }) };
    const app = express();
    app.use('/me', createMeRoutes({ auth }).pages);
    await db.upsertApp({ app_id: 'live', name: 'live', api_key: 'fixture-live' });
    await db.ensureRootNamespace(await db.getApp('live'));
    const source = await model.createObject({ app_id: 'live', owner_subject: subject, lifecycle_status: 'ready',
        kind: 'file', visibility: 'public', mime_type: 'audio/mp4', size_bytes: 1 });
    const made = [];
    const makeUpTo = async (n) => {
        while (made.length < n) {
            const id = 'snd_' + String(made.length + 1).padStart(26, '0');
            const recipe = { v: 1, parts: [{ src: source, from_ms: 0, to_ms: 1000 }] };
            await db.run('INSERT INTO media_sounds (id, app_id, namespace, owner_subject, title, visibility) VALUES (?, ?, ?, ?, ?, ?)',
                [id, 'live', 'live', maker, 'Sound ' + id, 'public']);
            await db.run('INSERT INTO media_sound_versions (sound_id, version, body, body_hash, created_by) VALUES (?, 1, ?, ?, ?)',
                [id, JSON.stringify(recipe), '0'.repeat(64), maker]);
            await db.run('INSERT INTO media_sound_inputs (sound_id, version, object_id, source_owner_subject, from_ms, to_ms) VALUES (?, 1, ?, ?, 0, 1000)',
                [id, source, subject]);
            made.push(id);
        }
    };
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/me';
    const page = async (q = '') => {
        const res = await fetch(url + q, { headers: { authorization: 'Bearer fixture' } });
        assert.equal(res.status, 200);
        const html = await res.text();
        const section = html.slice(html.indexOf('<section id="made-from-me"'));
        const shown = [...section.matchAll(/\/me\/sounds\/(snd_\w+)\/withdraw/g)].map(m => m[1]);
        const next = /href="\/me\?sounds_before=(snd_\w+)#made-from-me"/.exec(section);
        return { shown, next: next ? next[1] : null, empty: section.includes('No sounds made from your moments.') };
    };
    try {
        await makeUpTo(49);
        let p = await page();
        assert.deepEqual([p.shown.length, p.next], [49, null], '49 sounds: one page, no Next');

        await makeUpTo(50);
        p = await page();
        assert.deepEqual([p.shown.length, p.next], [50, null], 'exactly 50 sounds: no Next to an empty page');

        await makeUpTo(51);
        p = await page();
        assert.equal(p.shown.length, 50);
        assert.equal(p.next, p.shown[49], '51 sounds: Next after the 50th shown');
        assert.equal(p.next, made[1]);
        let rest = await page('?sounds_before=' + p.next);
        assert.deepEqual([rest.shown, rest.next, rest.empty], [[made[0]], null, false], 'the 51st sound, then the end');

        await makeUpTo(100);
        p = await page();
        assert.deepEqual([p.shown.length, p.next], [50, made[50]], '100 sounds: Next after the 50th');
        rest = await page('?sounds_before=' + p.next);
        assert.equal(rest.shown.length, 50);
        assert.deepEqual([rest.shown[0], rest.shown[49], rest.next, rest.empty], [made[49], made[0], null, false],
            'exactly 100 sounds: the second page ends without a Next to an empty page');
        console.log('made from my moments page boundary: ok');
    } finally { server.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
