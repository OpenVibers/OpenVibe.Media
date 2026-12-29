'use strict';
// A video attachment whose web copy could not be queued when it was uploaded (the playback lane was full) waits
// with that reason, and the hourly sweep queues it once there is room: once, also when the sweep runs twice. A
// video from before this release that no job is making is queued too; one whose copy job already ended without a
// copy says the copy could not be made; one made ready in the meantime queues nothing. With the web copy switched
// off nothing is queued or transcoded, and no tenant can queue the copy of anyone's attachment.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { ids } = require('openvibe-contracts');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-copy-sweep-'));
    process.env.ATTACHMENTS_PATH = path.join(tmp, 'attachments');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    const db = require('../server/db/database');
    const auth = require('../server/auth');
    const queue = require('../server/jobs/queue');
    const routes = require('../server/attachments/routes');
    const playback = require('../server/attachments/playback');
    const copies = require('../server/jobs/attachment-playback');
    routes._ensureDirs();

    // An MKV no browser plays (no ffmpeg needed: the probe says so).
    playback.probe = async () => ({ ok: true, video_codec: 'hevc', audio_codec: 'aac', container: 'matroska', width: 320, height: 180, duration_s: 2 });
    playback.webSafe = () => ({ safe: false, reason: 'hevc is not a web codec' });
    const mkv = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x00, 0x00, 0x00, 0x00]), Buffer.from('matroska'), Buffer.alloc(600)]);

    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    auth._setNetworkPublicKeyForTests(publicKey.export({ type: 'spki', format: 'pem' }));
    const now = Math.floor(Date.now() / 1000);
    const SUBJECT = ids.newId('user');
    const token = jwt.sign({ iss: 'https://openvibe.network', sub: 42, subject_id: SUBJECT, aud: ['openvibe.media'], iat: now, exp: now + 600 },
        privateKey.export({ type: 'pkcs8', format: 'pem' }), { algorithm: 'RS256' });
    const config = require('../server/config');
    const derive = require('../server/jobs/derive');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key-copy-sweep' });
    const app = express();
    app.use(express.json());
    app.use('/api/v1/attachments', routes);
    app.use('/api/v2/:app/jobs', require('../server/jobs/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const read = async (id) => (await fetch(`${base}/api/v1/attachments/${id}`, { headers: { Authorization: `Bearer ${token}` } })).json();
    const jobsOf = (id) => db.all('SELECT status FROM media_jobs WHERE job_type = ? AND request_hash = ?', [copies.TYPE, queue.requestHash(copies.TYPE, null, { attachment_id: id })]);
    const row = async (status, { reason = null } = {}) => {
        const id = `att_${ids.ulid()}`;
        await db.run(`INSERT INTO media_attachments (id, subject, principal, name, stored_name, kind, mime, size_bytes, sha256, playback_status, playback_reason, expires_at)
                      VALUES (?, ?, ?, 'clip.mkv', 'clip.mkv', 'video', 'video/x-matroska', 1, 'x', ?, ?, ?)`,
        [id, SUBJECT, SUBJECT, status, reason, new Date(Date.now() + 3600000).toISOString()]);
        return id;
    };

    try {
        // The playback lane is full: 50 web copies are queued or running.
        for (let i = 0; i < queue.MAX_ACTIVE_PER_TENANT; i++) {
            await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, request_hash, params, created_by) VALUES (?, ?, ?, 'queued', ?, '{}', 'test')`,
                [`mjob_fill${String(i).padStart(3, '0')}`, queue.SYSTEM_APP, copies.TYPE, `fill-${i}`]);
        }
        const form = new FormData();
        form.append('file', new Blob([mkv], { type: 'video/x-matroska' }), 'clip.mkv');
        const up = await fetch(`${base}/api/v1/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
        const body = await up.json();
        assert.strictEqual(up.status, 201, JSON.stringify(body));
        assert.strictEqual(body.status, 'processing');
        assert.strictEqual(body.reason, copies.WAITING, 'the answer says the copy waits for room');
        assert.strictEqual((await jobsOf(body.id)).length, 0, 'no copy job could be queued yet');

        // Still full at the sweep: it waits, nothing is marked failed.
        await routes.sweep();
        assert.strictEqual((await read(body.id)).status, 'processing');
        assert.strictEqual((await jobsOf(body.id)).length, 0);

        // Room again. A video from before this release that no job is making, one whose job ended without a copy,
        // one that is being made, and one made ready while the sweep was on its way.
        await db.run("DELETE FROM media_jobs WHERE id LIKE 'mjob_fill%'");
        const older = await row('processing');
        const ended = await row('processing');
        await db.run(`INSERT INTO media_jobs (id, app_id, job_type, status, request_hash, params) VALUES (?, ?, ?, 'failed', ?, ?)`,
            ['mjob_ended', queue.SYSTEM_APP, copies.TYPE, queue.requestHash(copies.TYPE, null, { attachment_id: ended }), JSON.stringify({ attachment_id: ended })]);
        const making = await row('processing');
        await copies.enqueue(making);
        assert.strictEqual((await jobsOf(making)).length, 1);

        await routes.sweep();
        await routes.sweep();   // twice: still one job each
        assert.deepStrictEqual((await jobsOf(body.id)).map((j) => j.status), ['queued'], 'the waiting copy is queued once');
        const now2 = await read(body.id);
        assert.strictEqual(now2.status, 'processing');
        assert.strictEqual(now2.reason, null, 'the waiting reason goes once it is queued');
        assert.deepStrictEqual((await jobsOf(older)).map((j) => j.status), ['queued'], 'a video from before this release is queued');
        assert.strictEqual((await jobsOf(making)).length, 1, 'a copy being made is not queued again');
        const endedRow = await read(ended);
        assert.strictEqual(endedRow.status, 'failed', 'a copy job that ended without a copy is not run again');
        assert.strictEqual(endedRow.reason, 'the web copy could not be made');

        // Changed while it waited: made ready before the queue was asked, nothing is queued.
        const late = await row('processing');
        await db.run("UPDATE media_attachments SET playback_status = 'ready' WHERE id = ?", [late]);
        assert.strictEqual(await copies.enqueue(late), null);
        assert.strictEqual((await jobsOf(late)).length, 0, 'an attachment already ready gets no copy job');
        // A tenant with transform access cannot queue (or run) the web copy of an attachment: attachments are a
        // person's, and only the upload queues their copy (under the service's own queue).
        const theirs = await row('processing');
        const asTenant = await fetch(`${base}/api/v2/live/jobs`, { method: 'POST',
            headers: { Authorization: 'Bearer live-key-copy-sweep', 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: copies.TYPE, params: { attachment_id: theirs } }) });
        const refused = await asTenant.json().catch(() => null);
        assert.strictEqual(asTenant.status, 403, JSON.stringify(refused));
        assert.strictEqual(refused.code, 'media.job.forbidden');
        assert.strictEqual((await db.get('SELECT COUNT(*)::int AS n FROM media_jobs WHERE job_type = ? AND app_id = ?', [copies.TYPE, 'live'])).n, 0,
            'no tenant job names the attachment');
        let transcodes = 0;
        const ffmpeg = derive.ffmpeg;
        derive.ffmpeg = async () => { transcodes++; return { ok: false, code: 1, stderr: 'stub' }; };
        fs.mkdirSync(path.join(config.attachments.path, theirs), { recursive: true });
        fs.writeFileSync(path.join(config.attachments.path, theirs, 'clip.mkv'), mkv);
        await assert.rejects(copies.run({ id: 'mjob_tenant', app_id: 'live', params: { attachment_id: theirs } }, { signal: new AbortController().signal }),
            (err) => err.code === 'media.job.forbidden', 'a tenant job already on record does not run');
        assert.strictEqual(transcodes, 0);
        assert.strictEqual((await read(theirs)).status, 'processing', 'and changes nothing about the attachment');

        // The operator switches the web copy off (MEDIA_ATTACHMENT_PLAYBACK_ENABLED=0) while videos wait: the sweep
        // queues none of them, says the copy is off, and a copy job queued before the switch starts no transcode.
        const waitingOff = await row('processing', { reason: copies.WAITING });
        config.attachments.playback.enabled = false;
        try {
            await routes.sweep();
            assert.strictEqual((await jobsOf(waitingOff)).length, 0, 'switched off: the sweep queues no copy');
            const offRow = await read(waitingOff);
            assert.strictEqual(offRow.status, 'failed');
            assert.strictEqual(offRow.reason, 'the web copy is off on this server');
            assert.strictEqual(await copies.enqueue(waitingOff), null, 'nor does anything else queue one');
            await assert.rejects(copies.run({ id: 'mjob_off', app_id: queue.SYSTEM_APP, params: { attachment_id: theirs } }, { signal: new AbortController().signal }),
                (err) => err.code === 'media.attachment.copy_off');
            assert.strictEqual(transcodes, 0, 'a copy job queued before the switch starts no transcode');
            assert.strictEqual((await read(theirs)).reason, 'the web copy is off on this server');
        } finally {
            config.attachments.playback.enabled = true;
            derive.ffmpeg = ffmpeg;
        }
        console.log('attachments web copy sweep: a copy that could not be queued waits, then is queued once; an ended one says it failed');
    } finally {
        await new Promise((r) => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
        await db.close();
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
