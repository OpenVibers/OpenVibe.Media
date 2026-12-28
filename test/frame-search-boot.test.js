'use strict';
// Actual server/index.js route order: the tenant OPTIONS handler mounted before the frames router must not swallow
// the /api/v1 frames search and batch alias preflights or the frame read preflights (the frame at a time, /image, /strip,
// /assets/:leaf) and transcript/caption/translation/audio-event read preflights, and both mounts must answer the
// route-scoped OPTIONS the same way.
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-frame-search-boot-'));
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test', VALKEY_URL: '',
            MEDIA_PGLITE_DIR: path.join(dir, 'pglite'), DATABASE_URL: '', DATABASE_DIRECT_URL: '',
            VOD_PATH: path.join(dir, 'vods'), CLIPS_PATH: path.join(dir, 'clips'), FILES_PATH: path.join(dir, 'files'),
            THUMBNAILS_PATH: path.join(dir, 'thumbnails'), PASTES_PATH: path.join(dir, 'pastes'), OBJECTS_PATH: path.join(dir, 'objects'),
            MEDIA_JOBS_ENABLED: 'off', MEDIA_VERIFY_ENABLED: '0', MEDIA_OWNER_SUBJECT_SYNC: '0', MEDIA_LINEAGE: 'off',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const base = `http://127.0.0.1:${port}`;
    const objectId = 'med_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    try {
        let up = false;
        for (let i = 0; i < 600 && !up; i++) {
            if (child.exitCode !== null || child.signalCode !== null) break;
            up = await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false);
            if (!up) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(up && child.exitCode === null && child.signalCode === null, `Media did not start:\n${stderr}`);
        // The batch is the same kind of anonymous cross-origin POST read: its /api/v1 alias preflight must not be
        // swallowed by the tenant preflight either.
        for (const p of [`/api/v1/frames/${objectId}/search`, `/v1/frames/${objectId}/search`,
            `/api/v1/frames/${objectId}/batch`, `/v1/frames/${objectId}/batch`]) {
            const res = await fetch(base + p, {
                method: 'OPTIONS',
                headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
            });
            assert.strictEqual(res.status, 204, `OPTIONS ${p} through the real route order\n${stderr}`);
            assert.strictEqual(res.headers.get('allow'), 'OPTIONS, POST', p);
            assert.strictEqual(res.headers.get('access-control-allow-origin'), '*', p);
            assert.strictEqual(res.headers.get('access-control-allow-methods'), 'POST, OPTIONS', p);
            assert.match(res.headers.get('access-control-allow-headers') || '', /Authorization/i, p);
            assert.match(res.headers.get('access-control-allow-headers') || '', /Content-Type/i, p);
            assert.strictEqual(res.headers.get('cache-control'), 'private, no-store', p);
        }
        const reads = [`/${objectId}`, `/${objectId}/image`, `/${objectId}/strip`, `/${objectId}/assets/fabc123def456-${'0'.repeat(32)}.webp`];
        for (const prefix of ['/api/v1/frames', '/v1/frames']) {
            for (const r of reads) {
                const p = prefix + r;
                const res = await fetch(base + p, {
                    method: 'OPTIONS',
                    headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,traceparent,x-openvibe-request-id' },
                });
                assert.strictEqual(res.status, 204, `OPTIONS ${p} through the real route order\n${stderr}`);
                assert.strictEqual(res.headers.get('allow'), 'OPTIONS, GET', p);
                assert.strictEqual(res.headers.get('access-control-allow-origin'), '*', p);
                assert.strictEqual(res.headers.get('access-control-allow-methods'), 'GET, OPTIONS', p);
                for (const h of [/Authorization/i, /traceparent/i, /X-OpenVibe-Request-Id/i]) assert.match(res.headers.get('access-control-allow-headers') || '', h, p);
                assert.strictEqual(res.headers.get('cache-control'), 'private, no-store', p);
            }
        }
        // Only a GET preflight on a canonical Media ID leaves the tenant preflight: another method, or a path that is
        // not a frame read, still gets the tenant answer (no wildcard origin).
        for (const [p, method] of [[`/api/v1/frames/${objectId}`, 'DELETE'], ['/api/v1/frames/stats', 'GET'], [`/api/v1/frames/${objectId}/unknown`, 'GET'],
            [`/api/v1/frames/${objectId}/batch`, 'GET'], [`/api/v1/frames/${objectId}/batch`, 'DELETE'], ['/api/v1/frames/med_short/batch', 'POST']]) {
            const res = await fetch(base + p, { method: 'OPTIONS', headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': method } });
            assert.strictEqual(res.status, 204, `${method} ${p}`);
            assert.strictEqual(res.headers.get('access-control-allow-origin'), null, `${method} ${p} keeps the tenant preflight`);
        }
        // Transcript, caption, translation and audio-event reads answer the same route-scoped GET preflight on both
        // mounts, and keep the tenant answer for other methods and tenant overlap paths.
        const transcriptReads = [`/transcripts/${objectId}`, `/transcripts/${objectId}.vtt`, `/transcripts/${objectId}.srt`,
            `/transcripts/${objectId}/translations/es`, `/transcripts/${objectId}/translations/pt-BR.vtt`, `/audio-events/${objectId}`];
        for (const prefix of ['/api/v1', '/v1']) {
            for (const r of transcriptReads) {
                const p = prefix + r;
                const res = await fetch(base + p, {
                    method: 'OPTIONS',
                    headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,traceparent,x-openvibe-request-id' },
                });
                assert.strictEqual(res.status, 204, `OPTIONS ${p} through the real route order\n${stderr}`);
                assert.strictEqual(res.headers.get('allow'), 'OPTIONS, GET', p);
                assert.strictEqual(res.headers.get('access-control-allow-origin'), '*', p);
                assert.strictEqual(res.headers.get('access-control-allow-methods'), 'GET, OPTIONS', p);
                for (const h of [/Authorization/i, /traceparent/i, /X-OpenVibe-Request-Id/i]) assert.match(res.headers.get('access-control-allow-headers') || '', h, p);
                assert.strictEqual(res.headers.get('cache-control'), 'private, no-store', p);
            }
        }
        for (const [p, method] of [[`/api/v1/transcripts/${objectId}`, 'DELETE'], ['/api/v1/transcripts/stats', 'GET'],
            [`/api/v1/transcripts/${objectId}/unknown`, 'GET'], ['/api/v1/audio-events/stats', 'GET'], [`/api/v1/audio-events/${objectId}`, 'POST']]) {
            const res = await fetch(base + p, { method: 'OPTIONS', headers: { Origin: 'https://openvibe.live', 'Access-Control-Request-Method': method } });
            assert.strictEqual(res.status, 204, `${method} ${p}`);
            assert.strictEqual(res.headers.get('access-control-allow-origin'), null, `${method} ${p} keeps the tenant preflight`);
        }
        const post = await fetch(`${base}/api/v1/frames/${objectId}/search`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.strictEqual(post.status, 400, 'the /api/v1 alias reaches the frame search route, not a tenant 404');
        assert.strictEqual((await post.json()).code, 'frames.invalid_request');
        const batch = await fetch(`${base}/api/v1/frames/${objectId}/batch`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.strictEqual(batch.status, 400, 'the /api/v1 alias reaches the frame batch route, not a tenant 404');
        assert.strictEqual((await batch.json()).code, 'frames.invalid_request');
        console.log('frame-search boot: real route order serves the /api/v1 alias search, batch, frame, transcript and audio-event read preflights and POST');
    } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', resolve); });
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
