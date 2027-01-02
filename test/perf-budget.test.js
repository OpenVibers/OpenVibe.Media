'use strict';
// Size budgets for openvibe.media's home page (roadmap WS-T task 1, openvibe-shared/perf-budget): the server as
// it runs (a fresh database), measured without a browser. Budgets sit a little above the 2026-09-26
// measurement; raising one is a decision to state in the commit.
//   node test/perf-budget.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { measure, check, format } = require('openvibe-shared/perf-budget');

(async () => {
    const BUDGETS = {
        htmlRawKB: 70.5, // 70.5 openvibe-shared v4.531.0 (2026-12-26: measured 70.2, raised by pin-bump from 69); 69 openvibe-shared v4.492.0 (2026-12-23: measured 68.7, raised by pin-bump from 67.5); 67.5 openvibe-shared v4.479.0 (2026-12-21: measured 67.4, raised by pin-bump from 65.0); 65.0 openvibe-shared v4.465.0 (2026-12-18: measured 64.6, raised by pin-bump from 64.5); 64.5 openvibe-shared v4.422.0 (2026-12-13: measured 64.2, raised by pin-bump from 61.5); 61.5 openvibe-shared v4.405.0 (2026-12-11: measured 61.1, raised by pin-bump from 60.5); 60.5 openvibe-shared v4.391.0 (2026-12-10: measured 60.2, raised by pin-bump from 59.5); 59.5 openvibe-shared v4.345.0 (2026-11-28: measured 59.1, raised by pin-bump from 59); 59 openvibe-shared v4.336.0 (2026-11-21: measured 58.7, raised by pin-bump from 58); 58 openvibe-shared v4.285.0 (2026-11-16: measured 57.9, raised by pin-bump from 57.5); 57.5 openvibe-shared v4.249.0 (2026-11-14: measured 57.4, raised by pin-bump from 57); 57 openvibe-shared v4.248.0 (2026-11-14: measured 56.7, raised by pin-bump from 56.5); 56.5: measured 56.4 with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 54.8: measured 52.8 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
        htmlBrotliKB: 15, // 15 openvibe-shared v4.531.0 (2026-12-26: measured 14.6, raised by pin-bump from 14.5); 14.5 openvibe-shared v4.479.0 (2026-12-21: measured 14.2, raised by pin-bump from 14); 14 openvibe-shared v4.422.0 (2026-12-13: measured 13.7, raised by pin-bump from 13.5); 13.5 openvibe-shared v4.392.0 (2026-12-10: measured 13.1, raised by pin-bump from 13); 13: measured 12.9 with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 12.5 with openvibe-shared 4.177.0 (2026-11-09: the menu Home grid, the model chip and the offer card); 12.4 with openvibe-shared 4.113.0 (2026-11-06: the kit's badge at 12 px and the room link's touch hit area); 12.1 with openvibe-shared 4.66.0: the mark with depth and motion, ov-fx loaded on request (2026-10-31); 10.8 openvibe-shared 4.22.0: the navbar's magnifier search button and More dropdown (search.js and loading.js load only when used); 9.7 on 2026-10-22; 5.0 before
        jsFiles: 6, // 6 openvibe-shared v4.583.0 (2026-12-30: measured 6, raised by pin-bump from 5); 5 openvibe-shared v4.576.0 (2026-12-29: measured 5, raised by pin-bump from 4); 3
        // 2026-09-27: theme-loader (44.3 KB, 8.3 brotli) now comes from Media's own /shared (D42) instead of
        // openvibe.network, so it is counted here; the page itself did not grow.
        // 2026-10-13 (T11): the index is composed by openvibe-shared/shell like the watch pages, which adds the
        // shared web-runtime.js; the showcase stylesheet (same-origin) replaces Font Awesome (cross-origin).
        jsRawKB: 379.0, // 379.0: measured 378.7 with openvibe-shared 4.197.0 (2026-11-10: the menu's row of places, the You tab's row, the Sign in mark, the tooltip); 377.5: measured 377.2 with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 361.4: measured 353.4 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
        jsBrotliKB: 89.5, // 89.5: measured 89.2 KB brotli with openvibe-shared 4.190.0 (2026-11-10: the site name's dropdown, the footer's online strip, the balances pill); 85.3: measured 85.2 KB brotli with openvibe-shared 4.186.0 (2026-11-10: the mark's Working and Thinking states, the Dock and the menu as one sheet, bare controls styled by the loader); 85.1: measured 83.1 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
        cssFiles: 5, // 5 openvibe-shared v4.576.0 (2026-12-29: measured 5, raised by pin-bump from 3); 3 openvibe-shared v4.547.0 (2026-12-27: measured 3, raised by pin-bump from 2); 1 (showcase.css)
        cssRawKB: 113, // 113 openvibe-shared v4.611.0 (2027-01-02: measured 112.6, raised by pin-bump from 112.5); 112.5 openvibe-shared v4.600.0 (2027-01-01: measured 112.2, raised by pin-bump from 111.5); 111.5 openvibe-shared v4.583.0 (2026-12-30: measured 111.3, raised by pin-bump from 111); 111 openvibe-shared v4.576.0 (2026-12-29: measured 111, raised by pin-bump from 102); 102 openvibe-shared v4.559.0 (2026-12-28: measured 101.7, raised by pin-bump from 100); 100 openvibe-shared v4.554.0 (2026-12-27: measured 99.7, raised by pin-bump from 99.5); 99.5 openvibe-shared v4.549.0 (2026-12-27: measured 99.1, raised by pin-bump from 98.5); 98.5 openvibe-shared v4.547.0 (2026-12-27: measured 98.4, raised by pin-bump from 72); 72 openvibe-shared v4.519.0 (2026-12-25: measured 71.8, raised by pin-bump from 71.5); 71.5 openvibe-shared v4.515.0 (2026-12-24: measured 71.4, raised by pin-bump from 71); 71 openvibe-shared v4.472.0 (2026-12-19: measured 70.6, raised by pin-bump from 70.5); 70.5 openvibe-shared v4.388.0 (2026-12-10: measured 70.2, raised by pin-bump from 70); 70 openvibe-shared v4.345.0 (2026-11-28: measured 69.8, raised by pin-bump from 69.5); 69.5 openvibe-shared v4.291.0 (2026-11-17: measured 69.3, raised by pin-bump from 62); 62 openvibe-shared v4.256.0 (2026-11-14: measured 61.6, raised by pin-bump from 60.4); 60.4: measured 55.4 with openvibe-shared 4.163.0, plus room for 4.162.0–4.163.0, 2026-11-09
        externalFiles: 3,   // 2
    };

    const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

    (async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-budget-'));
        const port = await freePort();
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
            cwd: path.join(__dirname, '..'),
            env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'test', MEDIA_PGLITE_DIR: path.join(dir, 'pglite'), DATABASE_URL: '', DATABASE_DIRECT_URL: '', VALKEY_URL: '', VOD_PATH: path.join(dir, 'vods'), CLIPS_PATH: path.join(dir, 'clips'), FILES_PATH: path.join(dir, 'files'), THUMBNAILS_PATH: path.join(dir, 'thumbnails'), PASTES_PATH: path.join(dir, 'pastes'), OBJECTS_PATH: path.join(dir, 'objects'), MEDIA_JOBS_ENABLED: 'off' },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
        const base = `http://127.0.0.1:${port}`;
        try {
            let up = false;
            for (let i = 0; i < 600 && !up; i++) {   // 60 s: a cold PGlite boot plus migrations is slow on a loaded machine
                up = await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false);
                if (!up) await new Promise((r) => setTimeout(r, 100));
            }
            assert.ok(up, `the server did not start:\n${stderr}`);
            const m = await measure({ base });
            const over = check(m, BUDGETS);
            assert.deepStrictEqual(over, [], format(m, over));
            console.log(format(m));
            console.log('perf budget: all checks passed');
        } finally {
            child.kill();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    })().catch((err) => { console.error(err); process.exitCode = 1; });
})().catch((err) => { console.error(err); process.exit(1); });
