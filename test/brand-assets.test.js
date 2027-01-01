'use strict';
// Brand assets after the removed platform's banner set was taken out: Media's own
// assets still serve under /assets, the removed asset paths answer 404, and no
// tracked file names the removed platform (in either spelling). The needles are
// assembled from parts so this file does not name it either. CHANGELOG history
// is left alone, and node_modules holds the shared packages' own copies.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

// Loopback stays loopback even where a proxy env is set for outbound traffic.
for (const key of ['NO_PROXY', 'no_proxy']) {
    const existing = (process.env[key] || '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const host of ['127.0.0.1', 'localhost']) if (!existing.includes(host)) existing.push(host);
    process.env[key] = existing.join(',');
}

const ROOT = path.join(__dirname, '..');
const BRAND = path.join(ROOT, 'server', 'brand');
const NAME = ['robot', 'streamer'].join('');
const SPACED = ['robot', ' streamer'].join('');
const PLATFORM_ID = String.fromCharCode(114, 115);
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const SKIP_FILES = new Set(['CHANGELOG.md']);

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

function assertUnnamed() {
    const needles = [NAME, SPACED];
    for (const file of walk(ROOT)) {
        const rel = path.relative(ROOT, file);
        if (SKIP_FILES.has(path.basename(rel))) continue;
        const loweredPath = rel.toLowerCase();
        for (const needle of needles) {
            assert.ok(!loweredPath.includes(needle), `${rel}: path names the removed platform`);
        }
        let bytes;
        try { bytes = fs.readFileSync(file); } catch { continue; }
        if (bytes.includes(0)) continue;
        const text = bytes.toString('utf8').toLowerCase();
        for (const needle of needles) {
            assert.ok(!text.includes(needle), `${rel}: names the removed platform`);
        }
    }
    assert.ok(!fs.existsSync(path.join(BRAND, NAME)), 'the removed platform asset directory is gone');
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
    assertUnnamed();

    // The other platforms still work through the shared brand list.
    const brands = require('openvibe-shared/brands');
    for (const slug of ['kick', 'twitch', 'youtube']) {
        const brand = brands.get(slug);
        assert.ok(brand && brand.title && brand.path, `${slug}: shared brand entry still resolves`);
        assert.ok(brands.svg(slug, { size: 24 }).includes('<svg'), `${slug}: shared brand svg still renders`);
        assert.strictEqual(brands.fromFa(`fa-${slug}`), slug, `${slug}: Font Awesome alias still resolves`);
    }
    const app = express();
    app.use('/assets', express.static(BRAND, { maxAge: '7d' }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        for (const name of ['logo-512.png', 'logo.svg', 'manifest.webmanifest']) {
            const r = await get(base, `/assets/${name}`);
            assert.strictEqual(r.status, 200, `${name} still serves`);
            assert.ok(r.body.length > 0, `${name} is not empty`);
        }
        const logo = await get(base, '/assets/logo-512.png');
        assert.match(logo.type, /^image\/png\b/);
        assert.strictEqual(logo.body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'logo-512.png is still a PNG');
        for (const gone of [`openvibe-${PLATFORM_ID}-left.png`, `openvibe-${PLATFORM_ID}-right.png`, `${PLATFORM_ID}-description.html`]) {
            const r = await get(base, `/assets/${NAME}/${gone}`);
            assert.strictEqual(r.status, 404, `${gone} no longer serves`);
        }
    } finally {
        server.close();
    }
    console.log('brand assets: remaining assets and other platforms serve; removed platform assets are gone and unnamed');
})().catch((e) => { console.error(e); process.exit(1); });
