'use strict';
/**
 * Control parity on Media's own watch page in the one shared player (plan-one-player §5.2, the owner 12-27: one set of
 * media controls for every site). The real renderWatchPage output, minified as production sends it, over a short local
 * video, in real Chrome at 390 (touch, light) and 1280 (mouse, dark), for each preset the page picks by kind:
 *   recording (a VOD), clip (a clip), audio (an audio-only VOD).
 * For each:
 *   - OVPlayer.create mounted the preset's parts; captions (only an item with subtitle tracks) join at the first press;
 *   - before any press (no preload, so the video has said no duration) the seek bar with hover pictures already sits
 *     in the player's bar from the row's duration, and its hover shows a picture;
 *   - every control is there, a 44 px target on touch, and does what it says when pressed for real: seek (to the press,
 *     or to the chapter it snaps to), Play and Pause, Mute, Speed (kept in OVPlayerPrefs), audio description, captions
 *     choices, fullscreen, and the keys (k, m);
 *   - no sideways scroll, no page errors.
 * Plus the bar's remembered place is played from again (the part puts the bar back to zero when it binds).
 * An audio-only item keeps the bar too (the shared audio preset has none; main drew it on every item): its chapter
 * draws and snaps, and its remembered place plays again, with no pictures (Media makes none for audio).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (!h.findChrome()) { console.log('◌ watch player parity: skipped (no Chrome)'); process.exit(0); }

const OID = 'med_' + '0123456789ABCDEFGHJKMNPQRS';
const CLIP_OID = 'med_' + '1123456789ABCDEFGHJKMNPQRS';
const AUDIO_OID = 'med_' + '2123456789ABCDEFGHJKMNPQRS';
const frames = () => ({
    status: 'ready', max_distance_ms: 60000, recent: [],
    sheets: [{ url: 'frames/s0.svg', from_ms: 0, to_ms: 12000, cols: 12, rows: 1, tile_w: 160, tile_h: 90,
        tiles: Array.from({ length: 12 }, (_, i) => ({ index: i, at_ms: i * 1000 })) }],
    frame_url_template: 'frames/image?at_ms={at_ms}',
});
const SNAPSHOTS = {
    [OID]: { ranges: [{ from_ms: 0, to_ms: 6000 }], markers: [{ id: 'ch1', at_ms: 3000, kind: 'chapter', label: 'Part two' }], frames: frames() },
    [CLIP_OID]: { ranges: [{ from_ms: 0, to_ms: 6000 }], frames: frames() },
    [AUDIO_OID]: { ranges: [{ from_ms: 0, to_ms: 6000 }], markers: [{ id: 'ch1', at_ms: 3000, kind: 'chapter', label: 'Part two' }] },
};
const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHello there.\n';
const PARTS = { recording: ['prefs', 'player', 'timeline'], clip: ['prefs', 'player', 'timeline'], audio: ['prefs', 'player', 'timeline'] };

(async () => {
    const server = http.createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    process.env.MEDIA_PUBLIC_URL = base;
    process.env.OV_NETWORK_URL = 'https://openvibe.network';
    const express = require('express');
    const pages = require('../server/public/pages');
    await pages.playerScriptMinified;

    const row = { app_id: 'live', title: 'Parity test', description: 'A short recording.', file_path: '/x/v.webm', thumbnail_url: null,
        duration_seconds: 6, view_count: 3, is_public: 1, visibility: 'public', created_at: '2026-12-17 10:00:00', username: 'maker' };
    const PAGES = {
        recording: { path: '/v/42', html: pages.renderWatchPage('vod', { ...row, id: 42, object_id: OID }, null, [{ lang: 'en', label: 'English' }]) },
        clip: { path: '/c/43', html: pages.renderWatchPage('clip', { ...row, id: 43, object_id: CLIP_OID }) },
        audio: { path: '/v/44', html: pages.renderWatchPage('vod', { ...row, id: 44, object_id: AUDIO_OID, audio_only: 1 }) },
    };
    for (const [preset, pg] of Object.entries(PAGES)) {
        assert.ok(pg.html.includes(`data-ovv-preset="${preset}"`), `${preset}: the page asks for its preset`);
        assert.ok(pg.html.includes('/shared/ov-player-core.js'), `${preset}: the page loads the one player`);
        assert.ok(/<video data-ov-player controls /.test(pg.html), `${preset}: without scripts it is a plain <video controls>`);
        // The page reads its own timeline snapshot with OVSeekPreview.readIndex; the one player loads that reader only
        // for data.framesUrl (openvibe-shared 4.568.0), so the page asks for it itself.
        assert.ok(/<script src="[^"]*\/shared\/ov-seek-preview\.js[^"]*" defer>/.test(pg.html), `${preset}: the page loads the snapshot's reader`);
        assert.ok(!/ovtl|OpenVibeTimeline\.create|OVCaptions/.test(pg.html), `${preset}: no hand wiring of the bar or the captions is left`);
    }
    assert.ok(PAGES.recording.html.includes('data-ovv-captions'), 'an item with subtitle tracks says so');
    assert.ok(!pages.renderWatchPage('vod', { ...row, id: 45 }).includes('ov-seek-preview.js'), 'an item without a snapshot loads no reader');

    const video = fs.readFileSync(path.join(__dirname, 'fixtures', 'watch-bar.webm'));
    const held = [];   // while set, the video's bytes never come: the video never says its duration
    const app = express();
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.get('/', (_req, res) => res.type('html').send('<!doctype html><title>seed</title>'));
    app.get('/:k(v|c)/:id/:f(captions|descriptions).vtt', (_req, res) => res.type('text/vtt').send(VTT));
    app.get('/:k(v|c)/:id', (req, res) => {
        const pg = Object.values(PAGES).find((p) => p.path === `/${req.params.k}/${req.params.id}`);
        if (!pg) return res.status(404).end();
        if (req.query.raw == null) return res.type('html').send(pg.html);
        if (held.on) return held.push(res);
        const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        const a = m && m[1] ? +m[1] : 0, b = m && m[2] ? Math.min(+m[2], video.length - 1) : video.length - 1;
        res.status(m ? 206 : 200).set({ 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': b - a + 1, ...(m ? { 'content-range': `bytes ${a}-${b}/${video.length}` } : {}) });
        res.end(video.subarray(a, b + 1));
    });
    app.get('/v1/timelines/frames/*', (_req, res) => res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="90"><rect width="1920" height="90" fill="#456"/></svg>'));
    app.get('/v1/timelines/:oid', (req, res) => (SNAPSHOTS[req.params.oid] ? res.json(SNAPSHOTS[req.params.oid]) : res.status(404).json({})));
    server.on('request', app);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-parity-'));
    const browser = await h.launch({ tmpDir, args: ['--autoplay-policy=no-user-gesture-required'] });
    try {
        for (const [preset, pg] of Object.entries(PAGES)) {
            for (const [width, mode] of [[390, 'light'], [1280, 'dark']]) await check(browser, base, preset, pg.path, width, mode);
        }
        await resumes(browser, base, '/v/42', OID);
        await resumes(browser, base, '/v/44', AUDIO_OID);
        held.on = true;
        await beforeBytes(browser, base);
        held.on = false;
        held.splice(0).forEach((res) => res.destroy());
        console.log('✅ watch player parity: recording, clip and audio at 390 and 1280: every control there and doing what it says; the bar stands before the bytes; the remembered place plays again');
    } finally {
        await browser.close().catch(() => {});
        fs.rmSync(tmpDir, { recursive: true, force: true });
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });

async function open(browser, url, width) {
    const touch = width < 700;
    const p = await h.openPage(browser, await browser.newContext(), { width, height: touch ? 844 : 800, block: ['*://openvibe.network/*'] });
    await p.goto(url, { quietMs: 25, minMs: 0 });
    return p;
}

async function check(browser, base, preset, pagePath, width, mode) {
    const label = `${preset} at ${width}, ${mode}`;
    const touch = width < 700;
    const p = await open(browser, `${base}${pagePath}`, width);
    const ev = (js) => p.evaluate(js);
    const centre = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2, at = document.elementFromPoint(x, y);
        return { x, y, w: r.width, h: r.height, shown: !e.hidden && r.width > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none', top: !!at && (at === e || e.contains(at)), on: at ? String(at.className || at.tagName) : '' }; })()`);
    const press = async (x, y) => {
        if (touch) {
            await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
            await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
            await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
            // A held click spans a frame. CDP's press and release land about 2 ms apart, before the shared bar's next
            // animation frame (which is where it reads the place pressed), so without this the bar commits no seek.
            await ev('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
            await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        }
    };
    const control = async (sel, what) => {
        // On a phone the row is one line and the rest is behind More (openvibe-shared 4.574.0): a real press on More first.
        if (sel !== '.ov-player-more' && await ev(`!!document.querySelector('.ov-player-more-menu ${sel}') && document.querySelector('.ov-player-more-menu').hidden`)) {
            await control('.ov-player-more', 'More');
            await h.eventually(async () => assert.ok(await ev(`!document.querySelector('.ov-player-more-menu').hidden`), `${label}: More opens, for ${what}`));
        }
        const c = await h.eventually(async () => {
            const at = await centre('.ov-player');
            if (!touch) await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
            const r = await centre(sel);
            assert.ok(r && r.shown, `${label}: ${what} is there (${sel})`);
            assert.ok(r.top, `${label}: nothing covers ${what} (${r.on} is on top)`);
            return r;
        });
        if (touch) assert.ok(c.w >= 44 - 0.5 && c.h >= 44 - 0.5, `${label}: ${what} is a 44 px target on touch (${c.w}×${c.h})`);
        await press(c.x, c.y);
    };
    const key = async (k) => {
        await ev(`document.querySelector('.ov-player').focus()`);
        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k, code: `Key${k.toUpperCase()}` });
        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: `Key${k.toUpperCase()}` });
    };
    try {
        await ev(`document.documentElement.style.colorScheme = '${mode}'`);
        const parts = await h.eventually(async () => {
            assert.ok(await ev(`!!(document.querySelector('.player').ovvPlayer)`), `${label}: the page created its player`);
            return ev(`document.querySelector('.player').ovvPlayer.ready.then((x) => x.parts.slice())`);
        }, { timeout: 15000 });
        assert.deepStrictEqual(parts, PARTS[preset], `${label}: the preset's parts are on`);
        assert.strictEqual(await ev(`typeof window.OVCaptions`), 'undefined', `${label}: no captions file before the first press`);
        const v = 'document.querySelector("video")';

        {   // every preset: the bar
            await h.eventually(async () => assert.ok(await ev(`!!document.querySelector('.ov-player-bar > .ovp-timeline .ovtl-track') && !document.querySelector('.ov-player-scrub')`),
                `${label}: before any press, the seek bar sits in the player's bar from the row's duration`), { timeout: 10000 });
            const tr = await centre('.ovtl-track');
            const hover = async () => {
                if (touch) {
                    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tr.x - 4, y: tr.y }] });
                    await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tr.x, y: tr.y }] });
                } else {
                    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tr.x - 4, y: tr.y });
                    await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tr.x, y: tr.y });
                }
            };
            if (preset !== 'audio') await h.eventually(async () => {
                await hover();
                const got = await ev(`(() => { const pv = document.querySelector('.ovtl-preview'), th = pv.querySelector('.ovtl-thumb'); return { shown: pv.classList.contains('is-show'), picture: !th.classList.contains('is-empty') && /url\\(/.test(th.style.backgroundImage) }; })()`);
                assert.ok(got.shown && got.picture, `${label}: the hover shows a picture (${JSON.stringify(got)})`);
            }, { timeout: 8000 });
            if (preset !== 'audio') {   // an audio item has no pictures: its hover shows the time
                if (touch) await p.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
                else await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 });
            }
            if (preset !== 'clip') assert.ok(await ev(`!!document.querySelector('.ovtl-marker[data-kind="chapter"]')`), `${label}: the chapter draws on the bar`);
        }

        // Seek: pressed three quarters along (4.5 s of 6); a recording's (and an audio item's) bar snaps to its chapter at 3 s.
        const bar = '.ovtl-track';
        const sb = await ev(`(() => { const r = document.querySelector('${bar}').getBoundingClientRect(); return { x: r.left + r.width * 0.75, y: r.top + r.height / 2 }; })()`);
        const want = preset === 'clip' ? 4.5 : 3;
        await h.eventually(async () => {
            await press(sb.x, sb.y);
            const t = await ev(`${v}.currentTime`);
            assert.ok(Math.abs(t - want) < 0.4, `${label}: seek lands at ${want} s (${t})`);
        }, { timeout: 8000 });

        await ev(`${v}.muted = true`);
        await control('.ov-player-play', 'Play');
        await h.eventually(async () => assert.ok(await ev(`!${v}.paused`), `${label}: Play plays`), { timeout: 8000 });
        await control('.ov-player-play', 'Pause');
        await h.eventually(async () => assert.ok(await ev(`${v}.paused`), `${label}: Pause pauses`));
        await key('k');
        await h.eventually(async () => assert.ok(await ev(`!${v}.paused`), `${label}: the k key plays`), { timeout: 8000 });
        await key('k');
        await h.eventually(async () => assert.ok(await ev(`${v}.paused`), `${label}: and pauses`));
        await ev(`${v}.muted = false`);
        await control('.ov-player-mute', 'Mute');
        await h.eventually(async () => assert.ok(await ev(`${v}.muted`), `${label}: Mute mutes`));
        await key('m');
        await h.eventually(async () => assert.ok(await ev(`!${v}.muted`), `${label}: the m key unmutes`));
        await h.eventually(async () => assert.strictEqual(await ev('OVPlayerPrefs.get("mute")'), false, `${label}: the sound is kept in the person's choices`), { timeout: 3000 });
        // A phone's one row (a recording, a clip) has Speed behind More; the audio player's own short row has none there.
        const row = touch && preset !== 'audio';
        assert.strictEqual(await ev(`!!document.querySelector('.ov-player-more-menu .ov-player-speed')`), row, `${label}: Speed is behind More on a phone's one row, else in the row`);
        if (touch && !row) assert.strictEqual(await ev(`getComputedStyle(document.querySelector('.ov-player-speed')).display`), 'none', `${label}: no Speed on a phone's audio row, as in the shared player`);
        else {
            await control('.ov-player-speed', 'Speed');
            await h.eventually(async () => assert.deepStrictEqual(await ev(`[${v}.playbackRate, OVPlayerPrefs.get("rate")]`), [1.25, 1.25], `${label}: Speed changes the speed, and it is kept`));
            await ev(`OVPlayerPrefs.set('rate', 1)`);
        }
        await control('.ov-player-ad', 'Audio description');
        await h.eventually(async () => assert.strictEqual(await ev(`document.querySelector('.ov-player-ad').getAttribute('aria-pressed')`), 'true', `${label}: AD turns audio description on`));
        if (preset === 'recording') {
            assert.deepStrictEqual(await ev(`document.querySelector('.player').ovvCaptions.ready.then((x) => x.parts.slice())`), ['captions'], `${label}: the captions part joined at the first press`);
            const cc = (await ev(`(() => { const b = document.querySelector('.ov-player-cc'); return !!b && !b.hidden; })()`)) ? '.ov-player-cc' : '.ovc-cc';
            await control(cc, 'Captions');
            await h.eventually(async () => assert.ok(await ev(`!!document.querySelector('.ovc-menu') && !document.querySelector('.ovc-menu').hidden`), `${label}: Captions opens the caption choices`));
            await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        } else {
            assert.strictEqual(await ev(`document.querySelector('.player').ovvCaptions || null`), null, `${label}: no captions part without subtitle tracks`);
        }
        if (await ev(`!document.querySelector('.ov-player-full').hidden`)) {
            await control('.ov-player-full', 'Fullscreen');
            await h.eventually(async () => assert.ok(await ev(`document.fullscreenElement === document.querySelector('.ov-player')`), `${label}: Fullscreen fills the screen`));
            await ev('document.exitFullscreen()');
            await h.eventually(async () => assert.ok(await ev('!document.fullscreenElement'), `${label}: and leaves it`));
        }
        assert.ok(await ev('document.documentElement.scrollWidth <= innerWidth'), `${label}: no sideways scroll`);
        const errors = p.state.errors.filter((e) => e.source === 'exception').map((e) => e.text);
        assert.deepStrictEqual(errors, [], `${label}: no page errors`);
    } finally {
        await p.close();
    }
}

/** No byte of the video yet (a slow line keeps preload none; a long fragmented MP4 may never say a duration): the bar
 *  already stands from the row's duration, and its hover shows a picture. */
async function beforeBytes(browser, base) {
    const p = await open(browser, `${base}/v/42`, 1280);
    try {
        await h.eventually(async () => assert.ok(await p.evaluate(`!!document.querySelector('.ov-player-bar > .ovp-timeline .ovtl-track')`), 'the bar stands before the video has a byte'), { timeout: 10000 });
        assert.strictEqual(await p.evaluate(`document.querySelector('video').readyState`), 0, 'the video has said nothing yet');
        const r = await p.evaluate(`(() => { const r = document.querySelector('.ovtl-track').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        await h.eventually(async () => {
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x - 4, y: r.y });
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
            assert.ok(await p.evaluate(`!document.querySelector('.ovtl-thumb').classList.contains('is-empty')`), 'and its hover shows a picture');
        }, { timeout: 8000 });
    } finally {
        await p.close();
    }
}

/** M29: the bar keeps a recording's place under its broadcast id; a fresh page plays from there again. */
async function resumes(browser, base, pagePath, oid) {
    const p = await open(browser, `${base}/`, 1280);
    try {
        await p.evaluate(`localStorage.setItem('ovt-pos:${oid}', '3000')`);
        await p.goto(`${base}${pagePath}`, { quietMs: 25, minMs: 0 });
        await h.eventually(async () => {
            const t = await p.evaluate(`document.querySelector('.player').ovvPlayer ? document.querySelector('.player').ovvPlayer.ready.then(() => [document.querySelector('video').currentTime, document.querySelector('.player').ovvPlayer.part('timeline').timeline.position()]) : [0, 0]`);
            assert.ok(Math.abs(t[0] - 3) < 0.3 && Math.abs(t[1] - 3000) < 300, `${pagePath}: the remembered place (3 s) is where the video and the bar stand (${t})`);
        }, { timeout: 10000 });
    } finally {
        await p.close();
    }
}
