'use strict';
/**
 * OpenVibe.Media's public streaming capability discovery (Streaming Core order step 8): GET
 * /api/v1/streaming/capabilities describes what Media serves (direct MP4 always; HLS and H.264/AAC transcode
 * when the runtime flags are on; empty streaming ingest) in streaming.capabilities@1, anonymously and CORS-open,
 * with no keys, secrets or per-object offers; HEAD/OPTIONS follow; unsafe preflights are refused; an
 * unavailable contract registry answers 503 no-store; a real booted Media answers it on the HTTP port.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');
const contracts = require('openvibe-contracts');
const { capabilities, mountPublicCapabilities, PATH, REF } = require('../server/streaming-capabilities');

const valid = (doc) => contracts.validate(REF, doc).valid === true;

function req(base, pathname, { method = 'GET', headers = {} } = {}) {
    return fetch(base + pathname, { method, headers, redirect: 'manual' }).then(async (r) => {
        const text = await r.text();
        return { status: r.status, headers: r.headers, text, json() { return JSON.parse(text); } };
    });
}

const freePort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

(async () => {
    // Pure shape: MP4 and DVR always; HLS only when its runtime flag is on; transcode from either CMAF
    // source transcoding or on-demand renditions (both need HLS); no URL or secret.
    assert.deepStrictEqual(capabilities({ hls: { enabled: false, transcode: false } }), {
        service: 'media', ingest: [],
        egress: [
            { tech: 'mp4', latency_class: 'standard', enabled: true },
            { tech: 'dvr', latency_class: 'standard', enabled: true },
        ],
        transcode: { allowed: false, targets: [] },
    }, 'object HLS off still advertises DVR playlists');
    assert.deepStrictEqual(capabilities({ hls: { enabled: true, transcode: false, renditions: false } }), {
        service: 'media', ingest: [],
        egress: [
            { tech: 'mp4', latency_class: 'standard', enabled: true },
            { tech: 'hls', latency_class: 'standard', enabled: true },
            { tech: 'dvr', latency_class: 'standard', enabled: true },
        ],
        transcode: { allowed: false, targets: [] },
    });
    const renditionOnly = capabilities({ hls: { enabled: true, transcode: false, renditions: true } });
    assert.strictEqual(valid(renditionOnly), true, 'the descriptor validates as streaming.capabilities@1');
    assert.deepStrictEqual(renditionOnly.transcode, { allowed: true, targets: ['h264', 'aac'] },
        'HLS + on-demand renditions can produce H.264/AAC even with CMAF source transcode off');
    assert.deepStrictEqual(capabilities({ hls: { enabled: false, transcode: true, renditions: true } }).transcode,
        { allowed: false, targets: [] }, 'transcode and renditions both require HLS');
    const sourceTranscode = capabilities({ hls: { enabled: true, transcode: true, renditions: false } });
    assert.deepStrictEqual(sourceTranscode.transcode, { allowed: true, targets: ['h264', 'aac'] },
        'HLS + CMAF source transcoding advertises transcode without renditions');
    const both = capabilities({ hls: { enabled: true, transcode: true, renditions: true } });
    assert.strictEqual(valid(both), true, 'the descriptor validates as streaming.capabilities@1');
    assert.deepStrictEqual(both.transcode, { allowed: true, targets: ['h264', 'aac'] });
    assert.ok(!JSON.stringify(both).includes('https://'), 'no endpoint, key or per-object URL in the descriptor');

    // Missing contract registry: 503 no-store, not an unvalidated document.
    const badApp = express();
    mountPublicCapabilities(badApp, { config: { hls: { enabled: false, transcode: false } }, contracts: { resolve() { throw new Error('no registry'); } } });
    const badServer = await new Promise((resolve) => { const s = badApp.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const base = `http://127.0.0.1:${badServer.address().port}`;
        const r = await req(base, PATH);
        assert.strictEqual(r.status, 503);
        assert.match(r.headers.get('cache-control') || '', /^no-store$/);
        assert.deepStrictEqual(r.json(), { error: 'Streaming capabilities unavailable' });
    } finally { await new Promise((resolve) => badServer.close(resolve)); }

    // Real boot with HLS + transcode flags on: the endpoint is mounted before the API and answers publicly.
    // Loopback-only fixture: give the child an explicit minimal environment and the empty temp dir as cwd, so
    // dotenv never loads the checkout's .env and no parent integration credentials reach startup jobs (Events,
    // R2/B2, Network).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-caps-'));
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: dir,
        env: {
            PATH: process.env.PATH || '/usr/bin:/bin',
            PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test', VALKEY_URL: '',
            MEDIA_PGLITE_DIR: path.join(dir, 'pglite'), DATABASE_URL: '', DATABASE_DIRECT_URL: '',
            MEDIA_DATA_DIR: path.join(dir, 'data'),
            VOD_PATH: path.join(dir, 'vods'), CLIPS_PATH: path.join(dir, 'clips'), FILES_PATH: path.join(dir, 'files'),
            THUMBNAILS_PATH: path.join(dir, 'thumbnails'), PASTES_PATH: path.join(dir, 'pastes'), OBJECTS_PATH: path.join(dir, 'objects'),
            ASSETS_PATH: path.join(dir, 'assets'), ATTACHMENTS_PATH: path.join(dir, 'attachments'),
            MEDIA_JOBS_ENABLED: 'off', MEDIA_VERIFY_ENABLED: 'off', MEDIA_OWNER_SUBJECT_SYNC: 'off',
            MEDIA_HLS_ENABLED: '1', MEDIA_CMAF_TRANSCODE: '1', MEDIA_RENDITIONS: '0',
            MEDIA_S3_HOSTS: 's3.openvibe.media', MEDIA_S3_KEY_SECRET: '',
            EVENTS_URL: '', EVENTS_PUBLISH: 'off', OV_OAUTH_CLIENT_SECRET: '', MEDIA_INBOUND_EVENTS_SECRET: '',
            MEDIA_B2_ENDPOINT: '', MEDIA_B2_BUCKET: '', MEDIA_R2_ENDPOINT: '', MEDIA_R2_BUCKET: '',
            MEDIA_R2_ACCESS_KEY_ID: '', MEDIA_R2_SECRET_ACCESS_KEY: '',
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
        assert.ok(up && child.exitCode === null && child.signalCode === null, `Media did not start:\n${stderr}`);

        const r = await req(base, PATH);
        assert.strictEqual(r.status, 200, r.text);
        assert.match(r.headers.get('content-type') || '', /^application\/json/);
        assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60, must-revalidate');
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(r.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.deepStrictEqual(r.json(), {
            service: 'media', ingest: [],
            egress: [
                { tech: 'mp4', latency_class: 'standard', enabled: true },
                { tech: 'hls', latency_class: 'standard', enabled: true },
                { tech: 'dvr', latency_class: 'standard', enabled: true },
            ],
            transcode: { allowed: true, targets: ['h264', 'aac'] },
        });
        assert.strictEqual(valid(r.json()), true);

        const head = await req(base, PATH, { method: 'HEAD' });
        assert.strictEqual(head.status, 200);
        assert.match(head.headers.get('content-type') || '', /^application\/json/);
        assert.strictEqual(head.headers.get('cache-control'), 'public, max-age=60, must-revalidate');
        assert.strictEqual(head.text, '');

        const pre = await req(base, PATH, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'Accept, Content-Type' } });
        assert.strictEqual(pre.status, 204);
        assert.strictEqual(pre.headers.get('cache-control'), 'no-store');
        assert.strictEqual(pre.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
        assert.strictEqual(pre.headers.get('access-control-allow-headers'), 'Accept, Content-Type');
        const badMethod = await req(base, PATH, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST' } });
        assert.strictEqual(badMethod.status, 403);
        const badHeader = await req(base, PATH, { method: 'OPTIONS', headers: { 'Access-Control-Request-Headers': 'X-Evil' } });
        assert.strictEqual(badHeader.status, 403);

        const s3Req = (method) => new Promise((resolve, reject) => {
            const r = http.request({ hostname: '127.0.0.1', port, path: PATH, method, headers: { Host: 's3.openvibe.media' } }, (res) => {
                const chunks = []; res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, type: res.headers['content-type'] || '', text: Buffer.concat(chunks).toString('utf8') }));
            });
            r.on('error', reject); r.end();
        });
        for (const method of ['GET', 'HEAD']) {
            const s3r = await s3Req(method);
            assert.strictEqual(s3r.status, 503, `${method} on the pinned S3 host is answered by the S3 surface (ServiceUnavailable)`);
            assert.match(s3r.headers['x-amz-request-id'] || '', /^[0-9A-F]{16}$/, `${method} S3 response carries its request id`);
            assert.strictEqual(s3r.headers['cache-control'], 'private, no-store', `${method} S3 response is never cached`);
            assert.match(s3r.headers['content-security-policy'] || '', /^sandbox/, `${method} S3 response carries the sandbox CSP`);
            assert.ok(!/\"service\":\"media\"/.test(s3r.text), `${method} on the S3 host does not return capabilities JSON`);
            if (method === 'GET') {
                assert.match(s3r.type, /^application\/xml/, 'GET S3 answer is XML');
                assert.match(s3r.text, /<Code>ServiceUnavailable<\/Code>/, 'GET S3 answer is the S3 error document, not a generic 404');
            } else {
                assert.strictEqual(s3r.text, '', 'HEAD S3 answer has no body');
            }
        }
        const other = await req(base, '/api/v1/streaming/not-a-route');
        assert.strictEqual(other.status, 404, 'control: an unknown path is a plain 404');
        const post = await req(base, PATH, { method: 'POST' });
        assert.ok(post.status >= 400, 'POST does not answer the capability resource');
        console.log('streaming-capabilities: Media advertises MP4/HLS egress and transcode from runtime flags, anonymously, with CORS and safe preflights');
    } finally {
        child.kill('SIGKILL');
        await new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', resolve); });
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
