'use strict';
/**
 * The shared timeline bar on Media's own watch page (M24) in real headless Chrome: the real
 * renderWatchPage output over a short local video — the bar mounts under the player from the
 * row's duration (long recordings may never report one from metadata), a paused hover paints
 * the 640 px still from the frames template, a playing hover paints the sheet tile (loaded
 * once), and a scrub on the bar seeks the video.
 *
 * Runs on the strict browser harness (openvibe-shared/browser-harness, as in
 * browse-card-focus-chrome): the old Playwright-guarded form skipped silently in
 * environments without that Games checkout, and the runner counted the skip as a
 * pass. The frames fixture URLs are path-relative on purpose (22:21): resolution
 * against the frames index base is what a root-relative fixture cannot distinguish
 * from the watch page.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

const h = require('openvibe-shared/browser-harness');
const OID = 'med_' + '0123456789ABCDEFGHJKMNPQRS';
assert.ok(/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(OID), 'the test object id matches the med_ shape');

const START = Date.parse('2026-12-17T10:00:00.000Z');
const isoAt = (ms) => new Date(START + ms).toISOString();
const framesIx = {
    // D17 snapshot fields (M27): ranges split by a restart gap at 1.5-2.5 s, the gap with its
    // reason, and the restart marker where watching resumes. The verified UTC anchors and
    // started_at carry plan-dvr §1 wall-clock links and Share.
    started_at: new Date(START).toISOString(),
    ranges: [
        { from: isoAt(0), to: isoAt(1500), from_ms: 0, to_ms: 1500 },
        { from: isoAt(2500), to: isoAt(6000), from_ms: 2500, to_ms: 6000 },
    ],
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
    if (!h.findChrome()) return console.log('◌ watch timeline chrome: skipped (no Chrome)');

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
    assert.ok(html.includes('/shared/ov-player-core.js'), 'the pinned openvibe-shared carries the one player, which brings ov-timeline.js (no silent skip)');
    assert.ok(html.includes('data-ovv-preset="recording"'), 'a recording plays in the recording preset');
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
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    const os = require('os');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-timeline-'));
    const browser = await h.launch({ tmpDir, args: ['--autoplay-policy=no-user-gesture-required'] });
    try {
        const page = await h.openPage(browser, await browser.newContext(), { width: 1100, height: 800,
            block: ['*://openvibe.network/*'] });
        const gotoWatch = async (query = '') => {
            // The timed readiness checks below, not a network-idle delay, own the assertion.
            await page.goto(`${base}/v/42${query}`, { quietMs: 25, minMs: 0 });
            await h.eventually(async () => {
                assert.ok(await page.evaluate(`!!document.querySelector('.ovtl-track')`), 'the timeline track mounts');
            }, { timeout: 15000 });
        };
        await gotoWatch();

        const hover = (frac) => page.evaluate(`(() => { const f = ${JSON.stringify(frac)}; const t = document.querySelector('.ovtl-track'); const r = t.getBoundingClientRect();
            t.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width * f, clientY: r.top + 10, pointerType: 'mouse', bubbles: true }));
            // The component paints on its next animation frame; don't coalesce the repeated hovers.
            return new Promise((resolve) => requestAnimationFrame(() => resolve())); })()`);
        const thumb = () => page.evaluate(`(() => {
            const th = document.querySelector('.ovtl-thumb');
            return { bg: th.style.backgroundImage, empty: th.classList.contains('is-empty'), shown: document.querySelector('.ovtl-preview').classList.contains('is-show'), title: document.querySelector('.ovtl-preview-t b').textContent };
        })()`);

        // Paused (preload=none, never played): the 640 px still at a real frame time.
        // The track initially renders before the asynchronous index has populated its frames.
        // Keep the same paused hover until its actual index-backed paint is visible.
        let t = await h.eventually(async () => {
            await hover(0.45);
            const drawn = await thumb();
            assert.ok(drawn.shown && !drawn.empty && /at_ms=\d+/.test(drawn.bg), 'the paused hover waits for its template frame');
            return drawn;
        });
        assert.ok(t.shown && !t.empty, 'the paused hover shows a frame');
        assert.ok(/at_ms=\d+/.test(t.bg), `the paused still comes from the template (${t.bg})`);
        assert.ok(/^url\(\"https?:\/\//.test(t.bg), `the still URL is absolute, resolved against the frames index base, not the watch page (${t.bg.slice(0, 110)})`);
        assert.ok(new RegExp(`^url\\("${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/v1/timelines/frames/image\\?at_ms=\\d+"\\)$`).test(t.bg), `the still URL is the index-resolved template path exactly (${t.bg.slice(0, 110)})`);
        assert.ok(/^\d+:\d{2}$/.test(t.title), `the preview title is elapsed (vod mode): ${t.title}`);

        // Playing: the sheet tile, loaded once across repeated hovers.
        await page.evaluate(`(() => { const v = document.querySelector('video[data-ov-player]'); v.muted = true; v.play(); })()`);
        await h.eventually(async () => {
            assert.ok(await page.evaluate(`!document.querySelector('video[data-ov-player]').paused`), 'the video is playing');
        }, { timeout: 10000 });
        const before = hits['/frames/s0.webp'] || 0;
        for (const f of [0.25, 0.3, 0.25]) await hover(f);
        t = await thumb();
        assert.ok(t.bg.includes('/frames/s0.webp'), `the playing hover paints the sheet tile (${t.bg})`);
        // Re-check (exact-head): the tile URL is the index-relative sheet URL resolved against the
        // frames index base — origin + path exactly, never the watch page's own path.
        const tileUrl = (t.bg.match(/url\("([^"]+)"\)/) || [])[1];
        assert.strictEqual(tileUrl, `${base}/v1/timelines/frames/s0.webp`, `the tile paints the exact index-resolved URL (${tileUrl})`);
        assert.ok((hits['/frames/s0.webp'] || 0) <= before + 2, `the sheet loads once per area (${before} -> ${hits['/frames/s0.webp']})`);

        // A scrub on the bar seeks the video (down/move/up across frames, as a finger does).
        const scrubTo = (frac, type) => page.evaluate(`(() => { const [f, ty] = ${JSON.stringify([frac, type])}; const t = document.querySelector('.ovtl-track'); const r = t.getBoundingClientRect();
            const x = r.left + r.width * f;
            t.dispatchEvent(new PointerEvent(ty, { clientX: x, clientY: r.top + 10, pointerType: 'mouse', buttons: 1, bubbles: true }));
            return new Promise((resolve) => requestAnimationFrame(() => resolve())); })()`);
        // The video keeps playing after the scrub, so the landing is read in the page at the scrub's own
        // 'seeked' (the first one after the pointer is let go: a gap-skip seek before it is not the scrub's),
        // not by a later poll that a stalled runner can deliver after playback has run on to the end.
        await page.evaluate(`(() => {
            const v = document.querySelector('video[data-ov-player]');
            window.__watchTestLanded = null;
            let released = false;
            window.addEventListener('pointerup', () => { released = true; }, { capture: true, once: true });
            const onSeeked = () => {
                if (!released) return;
                v.removeEventListener('seeked', onSeeked);
                window.__watchTestLanded = v.currentTime;
            };
            v.addEventListener('seeked', onSeeked);
        })()`);
        await scrubTo(0.75, 'pointerdown');
        await scrubTo(0.75, 'pointermove');
        await scrubTo(0.75, 'pointerup');
        const ct = await h.eventually(async () => {
            const landed = await page.evaluate(`window.__watchTestLanded`);
            assert.ok(landed != null, 'the scrub seek finished');
            return landed;
        });
        assert.ok(ct > 2.2 && ct < 3.8, `the video finished the snapped seek (${ct})`);
        // The scrub aimed at 4.5 s but snaps to the restart marker at 2.5 s (the bar's 5 s snap
        // radius on a 6 s clip): the landing proves both the seek and the marker snap.
        assert.ok(ct > 2.2 && ct < 3.8, `the bar scrub seeks the video, snapping to the restart marker (${ct.toFixed(2)}s of 6s)`);
        // M27: the restart marker draws on the bar, and a playhead inside the gap raises the
        // reconnecting chip over the last frame (a copied chat link would name it the same way).
        const ticks = await page.evaluate(`[...document.querySelectorAll('.ovtl-marker')].map((d) => d.dataset.kind || '')`);
        assert.ok(ticks.includes('restart'), `the restart tick draws (${ticks.join(',')})`);
        await page.evaluate(`(() => { const v = document.querySelector('video[data-ov-player]'); v.pause(); v.currentTime = 2; v.dispatchEvent(new Event('timeupdate')); })()`);
        const ov = await h.eventually(async () => {
            const badge = await page.evaluate(`(() => { const o = document.querySelector('.ovv-reconnecting'); return o ? { hidden: o.hidden, text: o.textContent } : null; })()`);
            assert.ok(badge && !badge.hidden, 'the gap chip becomes visible');
            return badge;
        });
        assert.ok(ov && !ov.hidden && ov.text.includes('Reconnecting') && ov.text.includes('Stream restarted'), `the reconnecting chip names the gap (${JSON.stringify(ov)})`);
        // The page's own calls to openvibe.network fail CORS from 127.0.0.1 in this harness; they are not the bar's errors.
        const errors = page.state.errors
            .filter(({ url, text }) => !/^https?:\/\/openvibe\.network\//i.test(url) && !/404|favicon|openvibe\.network|ERR_FAILED/i.test(text))
            .map((e) => e.text);
        assert.deepStrictEqual(errors, [], `no page errors (${errors.join('; ')})`);
        // A shared ?t= link seeks on landing (02:37): fresh page at t=4 of the 6 s fixture.
        await gotoWatch('?t=4');
        await h.eventually(async () => { const ct = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`); if (!(ct > 3.5 && ct < 5.5)) throw new Error(`currentTime ${ct}`); }, { timeout: 10000 });
        const landed = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`);
        assert.ok(landed > 3.5 && landed < 5.5, `the ?t=4 landing seeks to about 4 s (${landed.toFixed(2)}s)`);

        // Plan-dvr §1: a wall-clock ?t=<ISO> link lands on the same elapsed moment through the snapshot's
        // verified UTC range anchors (07:40 form, second range starts at 10:00:02.5 for elapsed 2.5 s).
        await page.goto(`${base}/v/42?t=2026-12-17T10:00:04Z`);
        await h.eventually(async () => { const ct = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`); if (!(ct > 3.5 && ct < 4.5)) throw new Error(`currentTime ${ct}`); }, { timeout: 10000 });
        const wallLanded = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`);
        assert.ok(wallLanded > 3.5 && wallLanded < 4.5, `the wall-clock ?t= landing seeks to about 4 s (${wallLanded.toFixed(2)}s)`);

        // With verified ranges, an ISO ?t= in a capture gap or after the ranges is refused (no started_at extrapolation).
        await page.goto(`${base}/v/42?t=2026-12-17T10:00:02Z`);
        await h.eventually(async () => { assert.ok(await page.evaluate(`!!document.querySelector('.ovtl-track')`), 'gap page track'); }, { timeout: 15000 });
        await wait(600);
        const gapLanded = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`);
        assert.ok(gapLanded < 0.5, `an ISO link inside a gap does not fabricate a seek (${gapLanded.toFixed(2)}s)`);
        await page.goto(`${base}/v/42?t=2026-12-17T10:00:20Z`);
        await h.eventually(async () => { assert.ok(await page.evaluate(`!!document.querySelector('.ovtl-track')`), 'post-gap page track'); }, { timeout: 15000 });
        await wait(600);
        const afterLanded = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`);
        assert.ok(afterLanded < 0.5, `an ISO link after the verified ranges does not fabricate a seek (${afterLanded.toFixed(2)}s)`);

        // A relative ?t=-2s counts back from the end of the completed timeline (6 s - 2 s = 4 s).
        await page.goto(`${base}/v/42?t=-2s`);
        await h.eventually(async () => { const ct = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`); if (!(ct > 3.5 && ct < 4.5)) throw new Error(`currentTime ${ct}`); }, { timeout: 10000 });
        const relLanded = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`);
        assert.ok(relLanded > 3.5 && relLanded < 4.5, `the relative ?t=-2s landing seeks to about 4 s (${relLanded.toFixed(2)}s)`);

        // Manual elapsed-seconds links the old parseFloat accepted still land (a trailing s and exponent notation).
        for (const [label, query] of [['trailing s', '?t=4s'], ['exponent', '?t=4e0']]) {
            await page.goto(`${base}/v/42${query}`);
            await h.eventually(async () => { const ct = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`); if (!(ct > 3.5 && ct < 4.5)) throw new Error(`currentTime ${ct}`); }, { timeout: 10000 });
            const manualLanded = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`);
            assert.ok(manualLanded > 3.5 && manualLanded < 4.5, `the manual ${label} ?t link seeks to about 4 s (${manualLanded.toFixed(2)}s)`);
        }

        // Share at this moment writes the wall-clock ?t=<ISO> link, not elapsed seconds, once UTC is verified.
        await page.goto(`${base}/v/42?t=2026-12-17T10:00:04Z`);
        await h.eventually(async () => { const ct = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`); if (!(ct > 3.5 && ct < 4.5)) throw new Error(`currentTime ${ct}`); }, { timeout: 10000 });
        await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (u) => { window.__ovSharedMoment = u; } } })`);
        await page.evaluate(`(() => { const v = document.querySelector('video[data-ov-player]'); v.currentTime = 4; v.dispatchEvent(new Event('timeupdate')); })()`);
        await wait(250);
        await page.evaluate(`(() => { const b = Array.from(document.querySelectorAll('.ovtl-btn')).find((x) => /Share/.test(x.textContent)); if (!b) throw new Error('no share button'); b.click(); })()`);
        await h.eventually(async () => page.evaluate(`!!window.__ovSharedMoment`), { timeout: 5000 });
        const shared = await page.evaluate(`window.__ovSharedMoment`);
        assert.ok(shared.includes('t=2026-12-17T10:00:04Z'), `Share writes the wall-clock ISO link (${shared})`);
        // Share exactly at the restart range start (elapsed 2.5 s): keep the milliseconds and land back at 2.5 s.
        await page.goto(`${base}/v/42`);
        await h.eventually(async () => { assert.ok(await page.evaluate(`!!document.querySelector('.ovtl-track')`), 'range-start Share page track'); }, { timeout: 15000 });
        await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (u) => { window.__ovSharedMoment = u; } } })`);
        await page.evaluate(`(() => { const v = document.querySelector('video[data-ov-player]'); v.currentTime = 2.5; v.dispatchEvent(new Event('timeupdate')); })()`);
        await wait(250);
        await page.evaluate(`(() => { const b = Array.from(document.querySelectorAll('.ovtl-btn')).find((x) => /Share/.test(x.textContent)); if (!b) throw new Error('no share button'); b.click(); })()`);
        await h.eventually(async () => page.evaluate(`!!window.__ovSharedMoment`), { timeout: 5000 });
        const rangeStartShared = await page.evaluate(`window.__ovSharedMoment`);
        assert.strictEqual(new URL(rangeStartShared).searchParams.get('t'), '2026-12-17T10:00:02.500Z',
            `Share at the range start keeps the milliseconds (${rangeStartShared})`);
        await page.goto(rangeStartShared);
        await h.eventually(async () => { const ct = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`); if (!(ct > 2.2 && ct < 2.8)) throw new Error(`currentTime ${ct}`); }, { timeout: 10000 });
        const rangeStartLanded = await page.evaluate(`document.querySelector('video[data-ov-player]').currentTime`);
        assert.ok(rangeStartLanded > 2.2 && rangeStartLanded < 2.8,
            `the range-start shared link lands back at the 2.5 s moment (${rangeStartLanded.toFixed(2)}s)`);
        // In a gap (elapsed 2 s, no matching verified range), Share falls back to elapsed seconds instead of
        // fabricating a started_at ISO timestamp.
        await gotoWatch();
        await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (u) => { window.__ovSharedMoment = u; } } })`);
        await page.evaluate(`(() => { const v = document.querySelector('video[data-ov-player]'); v.currentTime = 2; v.dispatchEvent(new Event('timeupdate')); })()`);
        await wait(250);
        await page.evaluate(`(() => { const b = Array.from(document.querySelectorAll('.ovtl-btn')).find((x) => /Share/.test(x.textContent)); if (!b) throw new Error('no share button'); b.click(); })()`);
        await h.eventually(async () => page.evaluate(`!!window.__ovSharedMoment && window.__ovSharedMoment.includes('t=2')`), { timeout: 5000 });
        const gapShared = await page.evaluate(`window.__ovSharedMoment`);
        assert.strictEqual(new URL(gapShared).searchParams.get('t'), '2', `Share in an uncalibrated gap uses elapsed seconds (${gapShared})`);

        // Explicit ranges: [] stays empty (04:20/04:25): a six-second gap must not paint
        // as six seekable seconds. Absent ranges still fall back to the full paint.
        const rangeWidth = () => page.evaluate(`(() => { const t = document.querySelector('.ovtl-track'); const tw = t.getBoundingClientRect().width;
            // The restart marker is from the index response, not the initial duration-only bar.
            if (!t.querySelector('.ovtl-marker[data-kind="restart"]')) return -1;
            let w = 0; for (const d of t.querySelectorAll('.ovtl-seg.is-range')) w += d.getBoundingClientRect().width; return tw ? w / tw : -1; })()`);
        framesIx.ranges = [];
        framesIx.gaps = [{ from_ms: 0, to_ms: 6000, reason: 'restart' }];
        await gotoWatch();
        await h.eventually(async () => { const w = await rangeWidth(); if (!(w >= 0 && w < 0.02)) throw new Error(`seekable width ${w}`); }, { timeout: 10000 });
        delete framesIx.ranges;
        await gotoWatch();
        await h.eventually(async () => { const w = await rangeWidth(); if (!(w > 0.9)) throw new Error(`fallback width ${w}`); }, { timeout: 10000 });
        console.log('✅ watch timeline browser: bar mounts from the row, paused still, playing sheet once, scrub seeks, M27 gap chip, explicit empty ranges stay empty');
    } finally {
        await browser.close().catch(() => {});
        fs.rmSync(tmpDir, { recursive: true, force: true });
        await new Promise((r) => server.close(r));
        dataServer.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
