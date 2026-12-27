'use strict';
// Sign-out everywhere (network.user.token_valid_after) ends a person's older session tokens on every path that reads
// a Network user JWT: the timelines/frames/transcripts/clips caller check (timelines/access.authenticate through
// auth.viewerOf), the view-count reader (viewerOf, viewerSubject), and the attachment routes. A token issued after the
// cutoff, or a person without one, still works.
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

(async () => {
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const auth = require('../server/auth');
    const revocations = require('../server/revocations');
    const access = require('../server/timelines/access');
    const { createRoutes } = require('../server/timelines/routes');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const SIGNED_OUT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP1';
    const now = Math.floor(Date.now() / 1000);
    const tokenFor = (subject, iat, extra = {}) => jwt.sign({ iss: 'https://openvibe.network', sub: 7, subject_id: subject,
        aud: ['openvibe.media', 'openvibe.network'], iat, exp: now + 600, ...extra }, keys.privateKey, { algorithm: 'RS256' });
    const before = tokenFor(SIGNED_OUT, now - 120);
    const after = tokenFor(SIGNED_OUT, now - 5);
    const otherOld = tokenFor(OTHER, now - 120);

    // The person signs out everywhere 60 s ago: the delivery moves their cutoff (as POST /internal/events does).
    await revocations.load();
    assert.strictEqual(await revocations._cutoffs().apply({
        event_id: 'evt_01JAB2C3D4E5F6G7H8J9K0MNPQ', event_type: revocations.TOPIC, version: 1, source: 'network',
        payload: { subject: { type: 'user', id: SIGNED_OUT }, valid_after: new Date((now - 60) * 1000).toISOString(), reason: 'signed_out_everywhere' },
    }), 'revoked');

    // ── The view-count reader ──
    assert.strictEqual(await auth.viewerOf(before), null, 'a token from before the cutoff names nobody');
    assert.strictEqual(await auth.viewerSubject(before), null);
    assert.deepStrictEqual(await auth.viewerOf(after), { subject: SIGNED_OUT, admin: false }, 'a token issued after it still works');
    assert.strictEqual(await auth.viewerSubject(otherOld), OTHER, 'a person without a cutoff is unaffected');

    // ── The caller check of timelines, frames, transcripts, audio events and clips ──
    const reqWith = (token) => ({ get: (h) => (String(h).toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined) });
    for (const options of [{}, { allowDelegated: true }, { capability: access.CLIP, allowAnonymous: false }]) {
        await assert.rejects(access.authenticate(reqWith(before), options), (e) => e.status === 401 && e.code === 'token.invalid',
            `a token from before the cutoff is refused (${JSON.stringify(options)})`);
        const ok = await access.authenticate(reqWith(after), options);
        assert.strictEqual(ok.subject, SIGNED_OUT);
    }

    // Through a real route: the timeline snapshot answers 401 to the old token, the owner's view to the new one.
    const service = { snapshot: async (objectId, actor) => ({ objectId, subject: actor.subject || null }) };
    const app = express();
    app.use(createRoutes({ service }));
    const attachments = require('../server/attachments/routes');
    app.use('/api/v1/attachments', attachments);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const OBJ = 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const snap = (token) => fetch(`${base}/v1/timelines/${OBJ}`, { headers: { Authorization: `Bearer ${token}` } });
        let r = await snap(before);
        assert.strictEqual(r.status, 401, 'the timeline refuses a token from before the cutoff');
        r = await snap(after);
        assert.strictEqual(r.status, 200);
        assert.strictEqual((await r.json()).subject, SIGNED_OUT);

        // ── The attachment routes (a person's own uploads) ──
        const upload = (token) => {
            const f = new FormData();
            f.append('file', new Blob([Buffer.from('hello')], { type: 'text/plain' }), 'a.txt');
            return fetch(`${base}/api/v1/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: f });
        };
        r = await upload(before);
        assert.strictEqual(r.status, 401, 'an attachment upload with a token from before the cutoff is refused');
        assert.strictEqual((await r.json()).code, 'token.invalid');
        r = await upload(after);
        assert.notStrictEqual(r.status, 401, 'a token issued after the cutoff passes the attachment check');
    } finally {
        server.close();
    }
    console.log('user token cutoff: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
