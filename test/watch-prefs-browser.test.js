'use strict';
/**
 * Player preferences on Media's own watch page (M25) in real headless Chrome: the real
 * renderWatchPage output over a short local video — the stored volume/speed apply on mount
 * (before any play), a native mute writes back to prefs, and a prefs change moves the video.
 * Captions are explicitly inert on /v and /c (M25 review): the page emits no captions track
 * (only kind="descriptions" audio description) and loads no captions renderer; the renderer
 * path itself is covered by ov-captions-chrome and MediaHub's video-prefs-chrome.
 *
 * Skips (exit 0) where Chrome/Playwright are unavailable, or where the pin has no
 * player-prefs.js yet (4.464.0). PLAYWRIGHT_MODULE overrides the Playwright path.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

function loadPlaywright() {
    const candidates = [process.env.PLAYWRIGHT_MODULE, 'playwright',
        '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright'].filter(Boolean);
    for (const name of candidates) { try { return require(name); } catch { /* next */ } }
    return null;
}
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

const dataServer = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p === '/v/42') {
        const data = fs.readFileSync(path.join(__dirname, 'fixtures', 'watch-bar.webm'));
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const a = range[1] ? Number(range[1]) : 0;
            const b = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
            res.writeHead(206, { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b}/${data.length}`, 'content-length': b - a + 1 });
            return res.end(data.subarray(a, b + 1));
        }
        res.writeHead(200, { 'content-type': 'video/webm', 'content-length': data.length });
        return res.end(data);
    }
    res.writeHead(404); res.end('');
});

(async () => {
    if (!fs.existsSync(CHROME)) return console.log('◌ watch prefs browser: skipped (no Chrome)');
    const playwright = loadPlaywright();
    if (!playwright) return console.log('◌ watch prefs browser: skipped (no Playwright)');

    await new Promise((r) => dataServer.listen(0, '127.0.0.1', r));
    const dataBase = `http://127.0.0.1:${dataServer.address().port}`;
    process.env.MEDIA_PUBLIC_URL = dataBase;
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const express = require('express');
    const pages = require('../server/public/pages');

    const record = {
        id: 42, app_id: 'live', title: 'Prefs test', description: 'A short recording.',
        file_path: '/x/vod-42.webm', thumbnail_url: null, duration_seconds: 6,
        view_count: 3, is_public: 1, visibility: 'public', created_at: '2026-12-17 10:00:00',
        username: 'maker',
    };
    const html = pages.renderWatchPage('vod', record);
    assert.ok(!html.includes('ov-captions'), 'no captions renderer is loaded on the watch page (explicitly inert)');
    assert.ok(!html.includes('OVCaptions'), 'nothing on the page attaches a captions renderer');
    assert.ok(!html.includes('kind="captions"') && !html.includes('kind="subtitles"'), 'no captions track is emitted');
    assert.ok(html.includes('kind="descriptions"'), 'the audio-description track is still offered (it is not captions)');
    if (!html.includes('/shared/player-prefs.js')) {
        dataServer.close();
        return console.log('◌ watch prefs browser: skipped (the pin has no player-prefs.js yet)');
    }

    const app = express();
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.get('/', (_req, res) => res.type('html').send('<!doctype html><body>seed</body>'));
    app.get('/v/42', (_req, res) => res.type('html').send(html));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    const browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
        const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
        page.on('console', (m) => { if (m.type() === 'error' && !/404|favicon|openvibe\.network|ERR_FAILED/i.test(m.text())) errors.push(m.text()); });
        // Seed this origin's stored choices, then open the watch page.
        await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
        await page.evaluate(() => localStorage.setItem('ov_player_prefs', JSON.stringify({ v: { volume: 0.4, rate: 1.5 }, at: { volume: 1000, rate: 1000 } })));
        await page.goto(`${base}/v/42`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => {
            const v = document.querySelector('video[data-ov-player]');
            return v && v.readyState >= 1 && Math.abs(v.volume - 0.4) < 0.01 && Math.abs(v.playbackRate - 1.5) < 0.01;
        }, null, { timeout: 15000 });
        assert.ok(true, 'the stored volume and speed apply on the watch page');
        const noRenderer = await page.evaluate(() => typeof window.OVCaptions === 'undefined');
        assert.ok(noRenderer, 'no captions renderer is present on the rendered watch page');

        await page.evaluate(() => { const v = document.querySelector('video[data-ov-player]'); v.muted = true; v.dispatchEvent(new Event('volumechange')); });
        await wait(700);
        const mute = await page.evaluate(() => window.OVPlayerPrefs.get('mute'));
        assert.strictEqual(mute, true, 'the native mute persisted to prefs');

        await page.evaluate(() => window.OVPlayerPrefs.set('volume', 0.7));
        await wait(300);
        const vol = await page.evaluate(() => document.querySelector('video[data-ov-player]').volume);
        assert.ok(Math.abs(vol - 0.7) < 0.01, `a prefs change moves the video (${vol})`);

        assert.deepStrictEqual(errors, [], `no page errors (${errors.join('; ')})`);
        console.log('✅ watch prefs browser: stored volume/speed apply, mute writes back, prefs drive the video');
    } finally {
        await browser.close().catch(() => {});
        await new Promise((r) => server.close(r));
        dataServer.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
