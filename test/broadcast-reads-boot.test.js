'use strict';
// Real server/index.js startup with both broadcast-read switches on: the router builds its owner read service
// through broadcasts/read.createReadService and the app mounts GET /v1/broadcasts/:objectId. The isolated router
// tests cannot catch a bad factory import in startup.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const freePort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-broadcast-reads-boot-'));
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test', VALKEY_URL: '',
            MEDIA_PGLITE_DIR: path.join(dir, 'pglite'), DATABASE_URL: '', DATABASE_DIRECT_URL: '',
            VOD_PATH: path.join(dir, 'vods'), CLIPS_PATH: path.join(dir, 'clips'), FILES_PATH: path.join(dir, 'files'),
            THUMBNAILS_PATH: path.join(dir, 'thumbnails'), PASTES_PATH: path.join(dir, 'pastes'), OBJECTS_PATH: path.join(dir, 'objects'),
            MEDIA_JOBS_ENABLED: 'off',
            MEDIA_TIMELINE_ENABLED: '1',
            MEDIA_BROADCAST_READ_ENABLED: '1',
            MEDIA_BROADCAST_EVENTS_SECRET: 'boot-test-broadcast-events-secret-0123456789',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const base = `http://127.0.0.1:${port}`;
    try {
        let up = false;
        for (let i = 0; i < 600 && !up; i++) {
            if (child.exitCode !== null || child.signalCode !== null) break;
            up = await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up && child.exitCode === null && child.signalCode === null, `Media did not start with both broadcast-read flags on:\n${stderr}`);
        const r = await fetch(`${base}/api/v1/broadcasts/med_01ARZ3NDEKTSV4RRFFQ69G5FAV`);
        assert.strictEqual(r.status, 401, `the owner broadcast route is mounted; got ${r.status} ${await r.clone().text().catch(() => '')}\n${stderr}`);
        const body = await r.json();
        assert.strictEqual(body.code, 'token.invalid', 'the mounted route asks for a verified owner token');
        const missing = await fetch(`${base}/api/v1/not-a-broadcast-route`);
        assert.strictEqual(missing.status, 404, 'control: an unmounted path is a plain 404');
        console.log('broadcast reads boot: both flags on starts Media and mounts the owner read route');
    } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', resolve); });
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
