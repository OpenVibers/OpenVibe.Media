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
    // Pure shape: always MP4; HLS/transcode only when their runtime flags are on; no URL or secret.
    assert.deepStrictEqual(capabilities({ hls: { enabled: false, transcode: false } }), {
        service: 'media', ingest: [],
        egress: [{ tech: 'mp4', latency_class: 'standard', enabled: true }],
        transcode: { allowed: false, targets: [] },
    });
    assert.deepStrictEqual(capabilities({ hls: { enabled: true, transcode: false } }), {
        service: 'media', ingest: [],
        egress: [{ tech: 'mp4', latency_class: 'standard', enabled: true }, { tech: 'hls', latency_class: 'standard', enabled: true }],
        transcode: { allowed: false, targets: [] },
    });
    const both = capabilities({ hls: { enabled: true, transcode: true } });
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-caps-'));
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        cwd: path.join(__dirname, '..'),
        env: {
            ...process.env,
            PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test', VALKEY_URL: '',
            MEDIA_PGLITE_DIR: path.join(dir, 'pglite'), DATABASE_URL: '', DATABASE_DIRECT_URL: '',
            VOD_PATH: path.join(dir, 'vods'), CLIPS_PATH: path.join(dir, 'clips'), FILES_PATH: path.join(dir, 'files'),
            THUMBNAILS_PATH: path.join(dir, 'thumbnails'), PASTES_PATH: path.join(dir, 'pastes'), OBJECTS_PATH: path.join(dir, 'objects'),
            MEDIA_JOBS_ENABLED: 'off', MEDIA_HLS_ENABLED: '1', MEDIA_CMAF_TRANSCODE: '1',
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
                res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] || '', text: Buffer.concat(chunks).toString('utf8') }));
            });
            r.on('error', reject); r.end();
        });
        for (const method of ['GET', 'HEAD']) {
            const s3r = await s3Req(method);
            assert.notStrictEqual(s3r.status, 200, `${method} on the S3 host reaches the S3 handler, not the capabilities route`);
            assert.ok(!/\"service\":\"media\"/.test(s3r.text), `${method} on the S3 host does not return capabilities JSON`);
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
