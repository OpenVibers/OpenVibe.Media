'use strict';
/**
 * POST /v1/frames/:id/keep while its source changes (docs/frames.md): the source is checked once more, under its row
 * lock, in the transaction that writes the kept frame. A source deleted, quarantined or given to another owner while
 * the keep waited (between the access recheck and the write) gets no kept frame: the deletion trigger (0013) only
 * follows deletes that come after the kept frame exists, so a frame kept after the delete would stay ready.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const jwt = require('jsonwebtoken');

(async () => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0 || spawnSync('ffprobe', ['-version']).status !== 0) {
        console.log('frames keep race: skipped (ffmpeg not found)');
        process.exit(0);
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-frames-keep-race-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods'); process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files'); process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbs'); process.env.PASTES_PATH = dir('pastes');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test'; process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const video = path.join(process.env.VOD_PATH, 'red.mp4');
    const made = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:d=4:r=5',
        '-vf', 'format=yuv420p', '-c:v', 'mpeg4', '-q:v', '2', '-g', '5', video]);
    assert.strictEqual(made.status, 0, String(made.stderr));

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const auth = require('../server/auth');
    const { createRoutes } = require('../server/frames/routes');
    const { createFrameService } = require('../server/frames/service');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    auth._setNetworkPublicKeyForTests(keys.publicKey);
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const now = Math.floor(Date.now() / 1000);
    const token = jwt.sign({ iss: 'https://openvibe.network', sub: 7, subject_id: OWNER, aud: ['openvibe.media', 'openvibe.network'], iat: now, exp: now + 600 }, keys.privateKey, { algorithm: 'RS256' });
    const owner = { Authorization: `Bearer ${token}` };

    await db.upsertApp({ app_id: 'live', api_key: 'fixture-key' });
    const mk = async (title) => {
        const r = await db.createVod({ app_id: 'live', title, user_id: 7, file_path: video, file_size: fs.statSync(video).size, duration_seconds: 4, visibility: 'public' });
        const obj = await model.getObjectByLegacyRef(`legacy:live:vod:${Number(r.lastInsertRowid)}`);
        assert.ok(obj && obj.lifecycle_status === 'ready');
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OWNER, obj.id]);
        return obj.id;
    };

    // checkRoom runs after the keep's last access recheck and before the write: `during` changes the source there, the
    // way a delete, a moderation decision or an ownership change committed by another request would.
    const derive = require('../server/jobs/derive');
    let during = null;
    const deriveJobs = { ...derive, checkRoom: async (...args) => { if (during) { const f = during; during = null; await f(); } return derive.checkRoom(...args); } };
    const app = require('express')();
    app.use(createRoutes({ service: createFrameService({ deriveJobs }) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const keep = async (id, at) => {
        const res = await fetch(`${base}/v1/frames/${id}/keep`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...owner }, body: JSON.stringify({ at_ms: at }) });
        const text = await res.text();
        let body = null; try { body = JSON.parse(text); } catch { /* not json */ }
        return { status: res.status, body, text };
    };
    const keptOf = async (id) => (await db.all(`SELECT id, lifecycle_status FROM media_objects WHERE kind = 'asset'
        AND json_extract(metadata, '$.derived_from') = ?`, [id]));
    const objectFiles = () => { try { return fs.readdirSync(path.join(process.env.OBJECTS_PATH, 'live')); } catch { return []; } };
    try {
        // Unchanged source: the keep is admitted (the hook itself changes nothing).
        const plain = await mk('Plain');
        const ok = await keep(plain, 1000);
        assert.strictEqual(ok.status, 201, ok.text.slice(0, 300));

        const cases = [
            ['deleted', (id) => db.run("UPDATE media_objects SET lifecycle_status = 'deleted', deleted_at = ov_now() WHERE id = ?", [id])],
            ['quarantined', (id) => db.run("UPDATE media_objects SET review_status = 'quarantined' WHERE id = ?", [id])],
            ['given to another owner', (id) => db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [OTHER, id])],
        ];
        for (const [label, change] of cases) {
            const id = await mk(`Source ${label}`);
            const filesBefore = objectFiles().length;
            during = () => change(id);
            const r = await keep(id, 2000);
            assert.strictEqual(during, null, `${label}: the change ran while the keep waited`);
            assert.strictEqual(r.status, 404, `${label}: ${r.status} ${r.text.slice(0, 300)}`);
            assert.strictEqual(r.body.code, 'resource.not_found', label);
            const kept = await keptOf(id);
            assert.deepStrictEqual(kept.filter((k) => k.lifecycle_status !== 'deleted'), [], `${label}: no kept frame outlives the change`);
            assert.strictEqual(kept.length, 0, `${label}: no kept object row is written`);
            assert.strictEqual(objectFiles().length, filesBefore, `${label}: the moved file is removed again`);
        }
        console.log('frames keep race: ok');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
