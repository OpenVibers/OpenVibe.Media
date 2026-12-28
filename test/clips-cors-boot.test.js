'use strict';
// Real server/index.js route order with the UTC clip routes mounted (MEDIA_TIMELINE_ENABLED=1): the one tenant
// /api/v1/:app/* OPTIONS handler must let both the transcript/audio-event read preflights (main #809,
// server/transcripts/preflight.js) and the clip create/read preflights (server/clip/preflight.js) reach their
// route-scoped answers, while other methods and tenant overlap paths keep the tenant answer (no wildcard origin).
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-clips-cors-boot-'));
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test', VALKEY_URL: '',
            MEDIA_PGLITE_DIR: path.join(dir, 'pglite'), DATABASE_URL: '', DATABASE_DIRECT_URL: '',
            VOD_PATH: path.join(dir, 'vods'), CLIPS_PATH: path.join(dir, 'clips'), FILES_PATH: path.join(dir, 'files'),
            THUMBNAILS_PATH: path.join(dir, 'thumbnails'), PASTES_PATH: path.join(dir, 'pastes'), OBJECTS_PATH: path.join(dir, 'objects'),
            MEDIA_TIMELINE_RAM_PATH: path.join(dir, 'timeline-ram'),
            MEDIA_JOBS_ENABLED: 'off', MEDIA_VERIFY_ENABLED: '0', MEDIA_OWNER_SUBJECT_SYNC: '0', MEDIA_LINEAGE: 'off',
            MEDIA_TIMELINE_ENABLED: '1',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const base = `http://127.0.0.1:${port}`;
    const objectId = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const preflight = (p, method, headers) => fetch(base + p, {
        method: 'OPTIONS',
        headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': method, ...(headers ? { 'Access-Control-Request-Headers': headers } : {}) },
    });
    try {
        let up = false;
        for (let i = 0; i < 600 && !up; i++) {
            if (child.exitCode !== null || child.signalCode !== null) break;
            up = await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up && child.exitCode === null && child.signalCode === null, `Media did not start with timelines on:\n${stderr}`);

        // Clip create (POST on the root) and read (GET on a canonical id) answer the clip router's preflight.
        for (const prefix of ['/api/v1/clips', '/v1/clips']) {
            for (const [p, method] of [[prefix, 'POST'], [`${prefix}/${objectId}`, 'GET']]) {
                const res = await preflight(p, method, 'authorization,content-type,idempotency-key,traceparent,x-openvibe-request-id');
                assert.strictEqual(res.status, 204, `OPTIONS ${method} ${p} through the real route order\n${stderr}`);
                assert.strictEqual(res.headers.get('allow'), `${method}, OPTIONS`, `${method} ${p}`);
                assert.strictEqual(res.headers.get('access-control-allow-origin'), '*', `${method} ${p} gets the clip preflight`);
                assert.strictEqual(res.headers.get('access-control-allow-methods'), `${method}, OPTIONS`, `${method} ${p}`);
                for (const h of [/Authorization/i, /Idempotency-Key/i, /traceparent/i, /X-OpenVibe-Request-Id/i]) {
                    assert.match(res.headers.get('access-control-allow-headers') || '', h, `${method} ${p}`);
                }
                assert.strictEqual(res.headers.get('cache-control'), 'private, no-store', `${method} ${p}`);
            }
        }

        // The transcript read bypass main added sits in the same handler and still answers its own preflight.
        for (const p of [`/api/v1/transcripts/${objectId}`, `/api/v1/audio-events/${objectId}`]) {
            const res = await preflight(p, 'GET', 'authorization,traceparent');
            assert.strictEqual(res.status, 204, `OPTIONS GET ${p}\n${stderr}`);
            assert.strictEqual(res.headers.get('allow'), 'OPTIONS, GET', p);
            assert.strictEqual(res.headers.get('access-control-allow-origin'), '*', `${p} gets the transcript read preflight`);
        }

        // Every other method or path under the overlap keeps the tenant preflight.
        for (const [p, method] of [[`/api/v1/clips/${objectId}`, 'DELETE'], ['/api/v1/clips/files', 'GET'],
            [`/api/v1/transcripts/${objectId}`, 'DELETE'], ['/api/v1/transcripts/stats', 'GET']]) {
            const res = await preflight(p, method);
            assert.strictEqual(res.status, 204, `${method} ${p}`);
            assert.strictEqual(res.headers.get('access-control-allow-origin'), null, `${method} ${p} keeps the tenant preflight`);
        }
        console.log('clips CORS boot: the real route order serves the clip create/read and transcript read preflights, tenant paths keep theirs');
    } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', resolve); });
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
