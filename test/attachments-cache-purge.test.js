'use strict';
// A composer attachment that is deleted, expires or goes with an erased account leaves Cloudflare's cache too: its
// /a/<id>/ prefix is purged (server/attachments/purges.js), written down before anything goes so a purge that fails
// is sent again by the sweep with backoff, until Cloudflare confirms or the year's max-age has run out. A response
// already being read when the folder went still finishes and Cloudflare can store it after the first purge, so the
// id is crossed off only after a confirmed purge sent an hour after it went.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const sharp = require('sharp');
const jwt = require('jsonwebtoken');
const { ids } = require('openvibe-contracts');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-attachment-purge-'));
    process.env.ATTACHMENTS_PATH = path.join(tmp, 'attachments');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.MEDIA_CLOUDFLARE_PURGE_TOKEN = 'purge-for-tests';
    process.env.MEDIA_CLOUDFLARE_ZONE_ID = 'zone-for-tests';
    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const routes = require('../server/attachments/routes');
    const purges = require('../server/attachments/purges');
    const accountData = require('../server/account-data');
    routes._ensureDirs();

    // Cloudflare, stubbed: every purge body is kept; `failing` answers 500.
    const sent = [];
    let failing = false;
    const realFetch = globalThis.fetch;
    const cloudflare = async (url, opts) => {
        assert.match(String(url), /^https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/zone-for-tests\/purge_cache$/);
        sent.push(JSON.parse(opts.body));
        return failing ? new Response('{"success":false}', { status: 500 }) : new Response('{"success":true}', { status: 200 });
    };
    globalThis.fetch = (url, opts) => (String(url).startsWith('https://api.cloudflare.com/') ? cloudflare(url, opts) : realFetch(url, opts));
    // The purge the route sends after answering, so the test can wait for it.
    let lastSend = Promise.resolve();
    const send = purges.send;
    purges.send = (...args) => (lastSend = send(...args));

    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    auth._setNetworkPublicKeyForTests(publicKey.export({ type: 'spki', format: 'pem' }));
    const now = Math.floor(Date.now() / 1000);
    const SUBJECT = ids.newId('user');
    const token = jwt.sign({ iss: 'https://openvibe.network', sub: 42, subject_id: SUBJECT, aud: ['openvibe.media'], iat: now, exp: now + 600 },
        privateKey.export({ type: 'pkcs8', format: 'pem' }), { algorithm: 'RS256' });
    const app = express();
    app.use(express.json());
    app.use('/api/v1/attachments', routes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366ff' } }).png().toBuffer();
    const upload = async () => {
        const form = new FormData();
        form.append('file', new Blob([png], { type: 'image/png' }), 'shot.png');
        const r = await fetch(`${base}/api/v1/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
        assert.strictEqual(r.status, 201);
        return (await r.json()).id;
    };
    const del = (id) => fetch(`${base}/api/v1/attachments/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    const prefix = (id) => `media.test/a/${id}/`;
    const waiting = async () => (await db.all('SELECT attachment_id, attempts FROM media_attachment_purges ORDER BY attachment_id'));
    // The sweep an hour and a minute on: the second purge of what went, after which nothing waits.
    const settle = async (ids) => {
        assert.deepStrictEqual(await purges.sweepPurges({ now: () => Date.now() + 61 * 60 * 1000 }), { sent: ids.length, failed: 0, expired: 0 });
        assert.deepStrictEqual(sent.pop().prefixes.slice().sort(), ids.map(prefix).sort(), 'purged once more when the hour is up');
        assert.deepStrictEqual(await waiting(), [], 'crossed off after the purge an hour on');
    };

    try {
        // Deleted by its owner: purged at once.
        const a = await upload();
        assert.strictEqual((await del(a)).status, 204);
        await lastSend;
        assert.deepStrictEqual(sent.pop(), { prefixes: [prefix(a)] }, 'the deleted attachment\'s addresses are purged');
        assert.deepStrictEqual(await waiting(), [{ attachment_id: a, attempts: 0 }],
            'a purge confirmed right away is not crossed off: a response still running can be stored again after it');
        assert.deepStrictEqual(await purges.sweepPurges({ now: () => Date.now() + 30 * 60 * 1000 }), { sent: 0, failed: 0, expired: 0 },
            'not sent again before the hour is up');
        assert.strictEqual(sent.length, 0);
        await settle([a]);

        // Cloudflare fails: written down, sent again by the sweep once it is due.
        const b = await upload();
        failing = true;
        assert.strictEqual((await del(b)).status, 204);
        await lastSend;
        assert.deepStrictEqual(sent.pop(), { prefixes: [prefix(b)] });
        assert.deepStrictEqual(await waiting(), [{ attachment_id: b, attempts: 1 }], 'a failed purge waits for the sweep');
        failing = false;
        assert.deepStrictEqual(await purges.sweepPurges(), { sent: 0, failed: 0, expired: 0 }, 'not before its backoff');
        assert.deepStrictEqual(await purges.sweepPurges({ now: () => Date.now() + 5 * 60 * 1000 }), { sent: 1, failed: 0, expired: 0 });
        assert.deepStrictEqual(sent.pop(), { prefixes: [prefix(b)] });
        assert.deepStrictEqual(await waiting(), [{ attachment_id: b, attempts: 1 }], 'confirmed five minutes on: still sent once more');
        await settle([b]);

        // Not written down: nothing is deleted, the person can try again.
        const c = await upload();
        const remember = purges.remember;
        purges.remember = async () => { throw new Error('the database is busy'); };
        assert.strictEqual((await del(c)).status, 500, 'a purge that cannot be written down deletes nothing yet');
        purges.remember = remember;
        assert.ok(await db.get('SELECT id FROM media_attachments WHERE id = ?', [c]), 'the attachment is still there');
        assert.strictEqual((await del(c)).status, 204);
        await lastSend;
        assert.deepStrictEqual(sent.pop(), { prefixes: [prefix(c)] });
        await settle([c]);

        // A delete that failed after the id was written down, tried again 50 minutes later: the hour before the id is
        // crossed off counts from when the folder really went, not from the first try.
        const g = await upload();
        const run = db.run;
        let failOnce = true;
        db.run = async (sql, params) => {
            if (failOnce && /^DELETE FROM media_attachment_keeps/.test(sql)) { failOnce = false; throw new Error('the database is busy'); }
            return run.call(db, sql, params);
        };
        assert.strictEqual((await del(g)).status, 500, 'the first delete fails after the id was written down');
        db.run = run;
        assert.ok(await db.get('SELECT id FROM media_attachments WHERE id = ?', [g]), 'the attachment is still there');
        await db.run('UPDATE media_attachment_purges SET created_ms = created_ms - ?, next_ms = next_ms - ? WHERE attachment_id = ?',
            [50 * 60 * 1000, 50 * 60 * 1000, g]);
        assert.strictEqual((await del(g)).status, 204, 'tried again 50 minutes on');
        await lastSend;
        assert.deepStrictEqual(sent.pop(), { prefixes: [prefix(g)] });
        assert.deepStrictEqual(await purges.sweepPurges({ now: () => Date.now() + 15 * 60 * 1000 }), { sent: 0, failed: 0, expired: 0 },
            'a quarter of an hour after the folder went it is not crossed off: a response still running can be stored again');
        assert.deepStrictEqual((await waiting()).map((r) => r.attachment_id), [g], 'still waiting for its purge an hour after it went');
        await settle([g]);

        // Expired: the hourly sweep purges what it removes.
        const d = await upload();
        await db.run('UPDATE media_attachments SET expires_at = ? WHERE id = ?', [new Date(Date.now() - 1000).toISOString(), d]);
        assert.strictEqual(await routes.cleanupExpired(), 1);
        assert.deepStrictEqual(sent.pop(), { prefixes: [prefix(d)] }, 'an expired attachment\'s addresses are purged');
        await settle([d]);

        // The account is erased: every attachment of the person is purged.
        const e = await upload();
        const f = await upload();
        await accountData.erase(db.getDb(), [SUBJECT], { resolve: async () => ({}) });
        await lastSend;
        const erased = sent.pop();
        assert.deepStrictEqual(erased.prefixes.slice().sort(), [prefix(e), prefix(f)].sort(), 'an erased account\'s attachments are purged');
        await settle([e, f]);

        // An erased account with more attachments than one insert can name (3 bind parameters each, PostgreSQL takes
        // at most 65,535): written down in batches, every one of them.
        const many = Array.from({ length: 21846 }, (_, i) => `att_many${String(i).padStart(5, '0')}`);
        let most = 0;
        const runAll = db.run;
        db.run = async (sql, params) => {
            if (/^INSERT INTO media_attachment_purges/.test(sql)) most = Math.max(most, (params || []).length);
            return runAll.call(db, sql, params);
        };
        try { await purges.remember(many); } finally { db.run = runAll; }
        assert.ok(most > 0 && most <= 65535, `no insert passes PostgreSQL's bind parameter limit (largest ${most})`);
        assert.strictEqual((await db.get("SELECT COUNT(*)::int AS n FROM media_attachment_purges WHERE attachment_id LIKE 'att_many%'")).n, many.length,
            'every attachment is written down');
        await db.run("DELETE FROM media_attachment_purges WHERE attachment_id LIKE 'att_many%'");

        // The service migrates at boot and refuses two migrations with one number: the purge table has its own.
        const migrations = fs.readdirSync(path.join(__dirname, '../migrations')).filter((f) => /^\d{4}_.*\.sql$/.test(f));
        const mine = migrations.filter((f) => f.endsWith('_attachment_purges.sql'));
        assert.deepStrictEqual(mine, ['0074_attachment_purges.sql']);
        assert.deepStrictEqual(migrations.filter((f) => f.startsWith(mine[0].slice(0, 5))), mine, 'no other migration shares its number');

        // A purge Cloudflare never confirmed within the year's max-age is dropped: the edge has let it go by itself.
        await db.run('INSERT INTO media_attachment_purges (attachment_id, created_ms, next_ms) VALUES (?, ?, ?)', ['att_old', 1, 1]);
        assert.deepStrictEqual(await purges.sweepPurges(), { sent: 0, failed: 0, expired: 1 });
        console.log('attachments cache purge: deleted, expired and erased attachments are purged at Cloudflare, again an hour on, and a failed purge is sent again');
    } finally {
        globalThis.fetch = realFetch;
        await new Promise((r) => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
        await db.close();
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
