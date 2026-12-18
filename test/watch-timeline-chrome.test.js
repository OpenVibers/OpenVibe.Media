'use strict';
/**
 * The shared timeline bar on Media's own watch page (M24) in real headless Chrome: the real
 * renderWatchPage output over a short local video — the bar mounts under the player from the
 * row's duration (long recordings may never report one from metadata), a paused hover paints
 * the 640 px still from the frames template, a playing hover paints the sheet tile (loaded
 * once), and a scrub on the bar seeks the video.
 *
 * Skips (exit 0) where Playwright or Chrome is not installed, or where the pinned
 * openvibe-shared has no ov-timeline.js yet (the page then carries no bar). The frames
 * fixture URLs are path-relative on purpose (22:21): resolution against the frames
 * index base is what a root-relative fixture cannot distinguish from the watch page.
 * PLAYWRIGHT_MODULE overrides the Playwright path, as in share-gate-browser.test.js.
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
const OID = 'med_' + '0123456789ABCDEFGHJKMNPQRS';
assert.ok(/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(OID), 'the test object id matches the med_ shape');

const framesIx = {
    // D17 snapshot fields (M27): ranges split by a restart gap at 1.5-2.5 s, the gap with its
    // reason, and the restart marker where watching resumes.
    ranges: [{ from_ms: 0, to_ms: 1500 }, { from_ms: 2500, to_ms: 6000 }],
    gaps: [{ from_ms: 1500, to_ms: 2500, reason: 'restart' }],
    markers: [{ id: 'restart_e1', at_ms: 2500, kind: 'restart' }],
    frames: {
        status: 'ready',
        max_distance_ms: 60000,
        sheets: [{
            url: 'frames/s0.webp', from_ms: 0, to_ms: 12000, cols: 12, rows: 1, tile_w: 160, tile_h: 90,
            tiles: Array.from({ length: 12 }, (_, i) => ({ index: i, at_ms: i * 1000 })),
        }],
        recent: [],
        frame_url_template: 'frames/image?at_ms={at_ms}',
    },
};
const hits = {};
const fixtureBytes = () => fs.readFileSync(path.join(__dirname, 'fixtures', 'watch-bar.webm'));
const dataServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    hits[p] = (hits[p] || 0) + 1;
    if (p === '/v/42') {
        const data = fixtureBytes();
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const a = range[1] ? Number(range[1]) : 0;
            const b = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
            res.writeHead(206, { 'content-type': 'video/webm', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b}/${data.length}`, 'content-length': b - a + 1 });
            return res.end(data.subarray(a, b + 1));
        }
        res.writeHead(200, { 'content-type': 'video/webm', 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'content-length': data.length });
        return res.end(data);
    }
    if (p === `/v1/timelines/${OID}`) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(framesIx));
    }
    if (p.startsWith('/frames/')) {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
        return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="90"><rect width="1920" height="90" fill="#345"/></svg>');
    }
    res.writeHead(404); res.end('nope');
});

(async () => {
    if (!fs.existsSync(CHROME)) return console.log('◌ watch timeline chrome: skipped (no Chrome)');
    const playwright = loadPlaywright();
    if (!playwright) return console.log('◌ watch timeline chrome: skipped (no Playwright)');

    await new Promise((r) => dataServer.listen(0, '127.0.0.1', r));
    const dataBase = `http://127.0.0.1:${dataServer.address().port}`;
    process.env.MEDIA_PUBLIC_URL = dataBase;
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const express = require('express');
    const pages = require('../server/public/pages');

    const record = {
        id: 42, app_id: 'live', title: 'Timeline bar test', description: 'A short recording.',
        file_path: '/x/vod-42.webm', thumbnail_url: null, duration_seconds: 6, object_id: OID,
        view_count: 3, is_public: 1, visibility: 'public', created_at: '2026-12-17 10:00:00',
        username: 'maker',
    };
    const html = pages.renderWatchPage('vod', record);
    if (!html.includes('/shared/ov-timeline.js')) {
        dataServer.close();
        return console.log('◌ watch timeline chrome: skipped (the pin has no ov-timeline.js yet)');
    }
    assert.ok(html.includes(`data-ovv-frames-url="/v1/timelines/${OID}"`), 'the frames url rides on the mount');
    assert.ok(html.includes('data-ovv-duration-ms="6000"'), 'the row duration rides on the mount');

    const app = express();
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.get('/v/42', (_req, res) => res.type('html').send(html));
    // Production serves page, timelines and frames from one origin; mirror that here.
    app.get('/v1/timelines/:oid', async (req, res) => {
        const r = await fetch(`${dataBase}/v1/timelines/${req.params.oid}`);
        res.status(r.status).type('application/json').send(Buffer.from(await r.arrayBuffer()));
    });
    // Path-relative fixture assets resolve against the index URL (/v1/timelines/<oid>/...):
    // proxy them back to the fixture server's /frames/* so the paint asserts are exact.
    app.get('/v1/timelines/frames/*', async (req, res) => {
        const rest = req.originalUrl.slice('/v1/timelines'.length);
        const r = await fetch(`${dataBase}${rest}`);
        res.status(r.status).type(r.headers.get('content-type') || 'image/svg+xml').send(Buffer.from(await r.arrayBuffer()));
    });
    app.get('/frames/*', async (req, res) => {
        const r = await fetch(`${dataBase}${req.originalUrl}`);
        res.status(r.status).type(r.headers.get('content-type') || 'image/svg+xml').send(Buffer.from(await r.arrayBuffer()));
    });
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    const browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
        const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(String((e && e.message) || e)));
        // The Frame's own calls to openvibe.network fail CORS from 127.0.0.1 in this harness; they are not the bar's errors.
        page.on('console', (m) => { if (m.type() === 'error' && !/404|favicon|openvibe\.network|ERR_FAILED/i.test(m.text())) errors.push(m.text()); });
        await page.goto(`${base}/v/42`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('.ovtl-track', { timeout: 15000 });

        const hover = (frac) => page.evaluate((f) => {
            const t = document.querySelector('.ovtl-track'); const r = t.getBoundingClientRect();
            t.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width * f, clientY: r.top + 10, pointerType: 'mouse', bubbles: true }));
        }, frac);
        const thumb = () => page.evaluate(() => {
            const th = document.querySelector('.ovtl-thumb');
            return { bg: th.style.backgroundImage, empty: th.classList.contains('is-empty'), shown: document.querySelector('.ovtl-preview').classList.contains('is-show'), title: document.querySelector('.ovtl-preview-t b').textContent };
        });

        // Paused (preload=none, never played): the 640 px still at a real frame time.
        await hover(0.45);
        await wait(500);
        let t = await thumb();
        assert.ok(t.shown && !t.empty, 'the paused hover shows a frame');
        assert.ok(/at_ms=\d+/.test(t.bg), `the paused still comes from the template (${t.bg})`);
        assert.ok(/^url\(\"https?:\/\//.test(t.bg), `the still URL is absolute, resolved against the frames index base, not the watch page (${t.bg.slice(0, 110)})`);
        assert.ok(new RegExp(`^url\\("${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/v1/timelines/frames/image\\?at_ms=\\d+"\\)$`).test(t.bg), `the still URL is the index-resolved template path exactly (${t.bg.slice(0, 110)})`);
        assert.ok(/^\d+:\d{2}$/.test(t.title), `the preview title is elapsed (vod mode): ${t.title}`);

        // Playing: the sheet tile, loaded once across repeated hovers.
        await page.evaluate(() => { const v = document.querySelector('video[data-ov-player]'); v.muted = true; v.play(); });
        await page.waitForFunction(() => !document.querySelector('video[data-ov-player]').paused, null, { timeout: 10000 });
        const before = hits['/frames/s0.webp'] || 0;
        for (const f of [0.25, 0.3, 0.25]) { await hover(f); await wait(300); }
        t = await thumb();
        assert.ok(t.bg.includes('/frames/s0.webp'), `the playing hover paints the sheet tile (${t.bg})`);
        // Re-check (exact-head): the tile URL is the index-relative sheet URL resolved against the
        // frames index base — origin + path exactly, never the watch page's own path.
        const tileUrl = (t.bg.match(/url\("([^"]+)"\)/) || [])[1];
        assert.strictEqual(tileUrl, `${base}/v1/timelines/frames/s0.webp`, `the tile paints the exact index-resolved URL (${tileUrl})`);
        assert.ok((hits['/frames/s0.webp'] || 0) <= before + 2, `the sheet loads once per area (${before} -> ${hits['/frames/s0.webp']})`);

        // A scrub on the bar seeks the video (down/move/up across frames, as a finger does).
        const scrubTo = (frac, type) => page.evaluate(([f, ty]) => {
            const t = document.querySelector('.ovtl-track'); const r = t.getBoundingClientRect();
            const x = r.left + r.width * f;
            t.dispatchEvent(new PointerEvent(ty, { clientX: x, clientY: r.top + 10, pointerType: 'mouse', buttons: 1, bubbles: true }));
        }, [frac, type]);
        await scrubTo(0.75, 'pointerdown'); await wait(300);
        await scrubTo(0.75, 'pointermove'); await wait(300);
        await scrubTo(0.75, 'pointerup'); await wait(600);
        const ct = await page.evaluate(() => document.querySelector('video[data-ov-player]').currentTime);
        // The scrub aimed at 4.5 s but snaps to the restart marker at 2.5 s (the bar's 5 s snap
        // radius on a 6 s clip): the landing proves both the seek and the marker snap.
        assert.ok(ct > 2.2 && ct < 3.8, `the bar scrub seeks the video, snapping to the restart marker (${ct.toFixed(2)}s of 6s)`);
        // M27: the restart marker draws on the bar, and a playhead inside the gap raises the
        // reconnecting chip over the last frame (a copied chat link would name it the same way).
        const ticks = await page.evaluate(() => [...document.querySelectorAll('.ovtl-marker')].map((d) => d.dataset.kind || ''));
        assert.ok(ticks.includes('restart'), `the restart tick draws (${ticks.join(',')})`);
        await page.evaluate(() => { const v = document.querySelector('video[data-ov-player]'); v.pause(); v.currentTime = 2; v.dispatchEvent(new Event('timeupdate')); });
        await wait(400);
        const ov = await page.evaluate(() => { const o = document.querySelector('.ovv-reconnecting'); return o ? { hidden: o.hidden, text: o.textContent } : null; });
        assert.ok(ov && !ov.hidden && ov.text.includes('Reconnecting') && ov.text.includes('Stream restarted'), `the reconnecting chip names the gap (${JSON.stringify(ov)})`);
        assert.deepStrictEqual(errors, [], `no page errors (${errors.join('; ')})`);
        console.log('✅ watch timeline browser: bar mounts from the row, paused still, playing sheet once, scrub seeks, M27 gap chip');
    } finally {
        await browser.close().catch(() => {});
        await new Promise((r) => server.close(r));
        dataServer.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
