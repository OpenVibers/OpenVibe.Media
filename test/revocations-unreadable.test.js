'use strict';
// Sign-out everywhere fails closed: when the cutoff store cannot be opened (no database) or its read throws,
// revocations.isRevoked refuses the token, so every path that reads a Network user JWT (the site session, the
// view-count reader, the timeline caller check) names nobody. Once the store reads again, tokens work again.
const assert = require('assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

(async () => {
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const database = require('../server/db/database');
    const auth = require('../server/auth');
    const revocations = require('../server/revocations');
    const access = require('../server/timelines/access');
    const { createAuthClient } = require('../server/user-auth');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const SUBJECT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: 'https://openvibe.network', sub: 7, subject_id: SUBJECT, aud: ['openvibe.media', 'openvibe.network'], iat: now - 30, exp: now + 600 };
    const token = jwt.sign(claims, keys.privateKey, { algorithm: 'RS256' });
    const session = createAuthClient({ oauth: { clientId: 'media', clientSecret: 'x', redirectUri: 'https://media.test/auth/callback' },
        networkUrl: 'https://openvibe.network', networkInternalUrl: 'http://127.0.0.1:9' });
    const reqWith = (t) => ({ get: (h) => (String(h).toLowerCase() === 'authorization' ? `Bearer ${t}` : undefined) });
    const refusedEverywhere = async (why) => {
        assert.strictEqual(revocations.isRevoked(claims), true, `isRevoked refuses (${why})`);
        assert.strictEqual(await auth.viewerOf(token), null, `the view-count reader names nobody (${why})`);
        assert.strictEqual(await session.verify(token), null, `the site session is refused (${why})`);
        await assert.rejects(access.authenticate(reqWith(token), {}), (e) => e.status === 401, `the timeline caller check answers 401 (${why})`);
    };
    const acceptedEverywhere = async (why) => {
        assert.strictEqual(revocations.isRevoked(claims), false, `isRevoked lets it through (${why})`);
        assert.deepStrictEqual(await auth.viewerOf(token), { subject: SUBJECT, admin: false }, `the view-count reader names them (${why})`);
        assert.strictEqual((await session.verify(token) || {}).subject_id, SUBJECT, `the site session works (${why})`);
        assert.strictEqual((await access.authenticate(reqWith(token), {})).subject, SUBJECT, `the timeline caller check passes (${why})`);
    };

    const errors = [];
    const realError = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try {
        // 1. No database open yet: the store cannot even be created.
        const testDb = globalThis.__ovMediaTestDb;
        delete globalThis.__ovMediaTestDb;
        database.setDb(null);
        assert.throws(() => database.getDb(), /not open/);
        await refusedEverywhere('no database');
        globalThis.__ovMediaTestDb = testDb;
        database.setDb(testDb);

        // The database is back: the store opens, reads, and the same token works.
        await revocations.load();
        await acceptedEverywhere('store readable');

        // 2. The store's read throws.
        const store = revocations._cutoffs();
        const read = store.isRevoked;
        store.isRevoked = () => { throw new Error('cutoff memory unreadable'); };
        errors.length = 0;
        await refusedEverywhere('store read throws');
        assert.strictEqual(errors.filter((l) => l.includes('[Revocations]')).length, 1, 'the failure is logged once, not on every request');
        assert.ok(!errors.some((l) => l.includes(token)), 'the log never carries the token');

        // It reads again: nothing sticks.
        store.isRevoked = read;
        await acceptedEverywhere('store reads again');
    } finally {
        console.error = realError;
    }
    console.log('revocations unreadable: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
