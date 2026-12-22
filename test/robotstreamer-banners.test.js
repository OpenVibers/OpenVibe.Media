'use strict';
// RobotStreamer banner set (Open Plan 12-21 #1): the transparent 1212×1500 PNG banners live
// under Media's brand assets (`/assets/robotstreamer/...`) and the paste-ready description
// points at those exact URLs, so RobotStreamer hotlinks the copies Media serves.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const BRAND = path.join(__dirname, '..', 'server', 'brand');
const DIR = path.join(BRAND, 'robotstreamer');
const BASE = 'https://openvibe.media/assets/robotstreamer/';
const BANNERS = ['openvibe-rs-left.png', 'openvibe-rs-right.png'];

function pngInfo(file) {
    const bytes = fs.readFileSync(file);
    assert.strictEqual(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${file}: PNG signature`);
    assert.strictEqual(bytes.subarray(12, 16).toString('ascii'), 'IHDR', `${file}: IHDR first`);
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bitDepth: bytes[24], colorType: bytes[25] };
}

function get(base, route) {
    return new Promise((resolve, reject) => {
        http.get(base + route, (res) => {
            const chunks = [];
            res.on('data', (d) => chunks.push(d));
            res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] || '', body: Buffer.concat(chunks) }));
        }).on('error', reject);
    });
}

(async () => {
    const description = fs.readFileSync(path.join(DIR, 'rs-description.html'), 'utf8');
    for (const name of BANNERS) {
        const info = pngInfo(path.join(DIR, name));
        assert.deepStrictEqual([info.width, info.height, info.bitDepth, info.colorType], [1212, 1500, 8, 6],
            `${name} is a 1212×1500 RGBA transparent PNG with room for the shadow`);
        assert.ok(description.includes(`src="${BASE}${name}"`), `the description uses ${BASE}${name}`);
    }
    assert.ok(description.includes('href="https://openvibe.blog/@openvibe/not-so-supreme-my-g-i-had-an-agent-analyzed-it"'), 'left banner links to the blog post');
    assert.ok(description.includes('href="https://openvibe.network/how-it-works"'), 'right banner links to How OpenVibe works');
    assert.ok(!/LEFT_IMAGE_URL|RIGHT_IMAGE_URL/.test(description), 'no placeholder URLs remain');
    assert.strictEqual((description.match(/<img /g) || []).length, 2);

    const app = express();
    app.use('/assets', express.static(BRAND, { maxAge: '7d' }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        for (const name of BANNERS) {
            const r = await get(base, `/assets/robotstreamer/${name}`);
            assert.strictEqual(r.status, 200, name);
            assert.match(r.type, /^image\/png\b/);
            assert.strictEqual(r.body.length, fs.statSync(path.join(DIR, name)).size);
            assert.strictEqual(r.body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        }
        const d = await get(base, '/assets/robotstreamer/rs-description.html');
        assert.strictEqual(d.status, 200);
        assert.match(d.type, /^text\/html\b/);
        assert.strictEqual(d.body.toString('utf8'), description);
    } finally {
        server.close();
    }
    console.log('robotstreamer banners: both RGBA PNGs and description served under /assets/robotstreamer/');
})().catch((e) => { console.error(e); process.exit(1); });
