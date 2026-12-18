'use strict';
// Browse cards on OpenVibe.Media carry their view-store ref (data-ov-view for the shared views client, so card
// impressions sent to /api/v1/views count) and show the public view count from the one store, for recordings, clips,
// files and assets (media pictures/files, plan-views-analytics-1216 step 5).
//   node --import ./test/helpers/pg-preload.mjs test/browse-views.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-browse-views-'));
    Object.assign(process.env, { MEDIA_PUBLIC_URL: 'https://media.test', VOD_PATH: path.join(tmp, 'vods'), CLIPS_PATH: path.join(tmp, 'clips') });
    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'games', api_key: 'k1-games-browse' });
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO vods (id, app_id, title, file_path, is_public, visibility, is_recording, health_status, thumbnail_url, created_at, duration_seconds) OVERRIDING SYSTEM VALUE
        VALUES (1, 'games', 'Games public', '/x.mp4', 1, 'public', 0, 'ok', '/t/g1.jpg', '2026-09-20 10:00:00', 60)`).run();
    await raw.prepare(`INSERT INTO clips (id, app_id, vod_id, title, file_path, is_public, visibility, auto_generated, status, created_at) OVERRIDING SYSTEM VALUE
        VALUES (11, 'games', 1, 'Games clip', '/c.webm', 1, 'public', 0, 'ready', '2026-09-22 10:00:00')`).run();
    await raw.prepare(`INSERT INTO files (key, app_id, original_name, size, mime) VALUES ('file-key-1', 'games', 'shot.png', 1234, 'image/png')`).run();
    await raw.prepare(`INSERT INTO assets (id, app_id, kind, name, file_path, mime, username, channel_username) OVERRIDING SYSTEM VALUE
        VALUES (501, 'games', 'emote', 'Party', '/tmp/party.png', 'image/png', 'alice', 'alice')`).run();
    await raw.prepare(`INSERT INTO assets (id, app_id, kind, name, file_path, mime, username, channel_username) OVERRIDING SYSTEM VALUE
        VALUES (502, 'games', 'sound', 'Bell', '/tmp/bell.mp3', 'audio/mpeg', 'alice', 'alice')`).run();

    const views = require('../server/views/unified');
    const reqStub = { get: () => '', headers: {}, socket: { remoteAddress: '127.0.0.1' }, ip: '127.0.0.1' };
    const rec = await views.record([
        { ref: { service: 'media', kind: 'vod', id: '1' }, how: 'impression', seconds: 1, session: 'browse-view-session-0123456789' },
        // A real watch from a different session on the same VOD: distinct real watched count, same public item.
        { ref: { service: 'media', kind: 'vod', id: '1', creator: 'alice' }, how: 'watch', seconds: 30, of_seconds: 60, session: 'browse-watch-session-9876543210' },
        { ref: { service: 'media', kind: 'file', id: 'file-key-1' }, how: 'impression', seconds: 1, session: 'browse-view-session-0123456789' },
    ], { req: reqStub });
    assert.ok(rec.results.every((r) => r.public && r.accepted), 'fixture views were counted publicly: ' + JSON.stringify(rec));
    assert.strictEqual(rec.results[1].counted, true, 'the real watch is counted in the real numbers too');
    // The store has public views 2, watched 1: the public index must show only the public number.
    const realCounts = await views.countsFor({ service: 'media', kind: 'vod', id: '1' }, { realFor: () => true });
    assert.strictEqual(realCounts.views, 2, 'public views: impression + watch from distinct sessions');
    assert.strictEqual(realCounts.real && realCounts.real.watched, 1, 'real watched count is distinct from public views');

    const app = express();
    app.use('/', require('../server/public/routes'));
    const server = app.listen(0, '127.0.0.1');
    const get = (p, headers = {}) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: p, headers }, (res) => {
            let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject);
    });
    await new Promise((res) => (server.listening ? res() : server.once('listening', res)));
    try {
        let r = await get('/?tab=videos');
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.includes('data-ov-view="media:vod:1"'), 'VOD card sends its view ref');
        assert.ok(r.body.includes('data-ov-view-site="media"'), 'delivery site is media');
        const gridCard = r.body.slice(r.body.indexOf('data-ov-view="media:vod:1"'), r.body.indexOf('data-ov-view="media:vod:1"') + 1600);
        assert.ok(gridCard.includes('2 views'), 'VOD card shows its public view count (2), not the watched count');
        assert.ok(!/watched|people|engaged|data-ov-views-real/.test(gridCard), 'the public grid card exposes no real watch data');
        assert.ok(!/data-ov-views-real/.test(r.body), 'no real numbers on the public index');
        assert.ok(!r.body.includes('browse-watch-session-9876543210'), 'the seeded real watch session id is absent from the complete public grid response');

        r = await get('/?tab=clips');
        assert.ok(r.body.includes('data-ov-view="media:clip:11"'), 'clip card ref');
        assert.ok(r.body.includes('0 views'), 'zero is shown honestly');

        r = await get('/?tab=files');
        assert.ok(r.body.includes('data-ov-view="media:file:file-key-1"'), 'file card ref');
        assert.ok(r.body.includes('1 view'), 'file card public view count');

        r = await get('/?tab=emotes');
        assert.ok(r.body.includes('data-ov-view="media:emote:501"'), 'emote (picture) card ref');
        r = await get('/?tab=sounds');
        assert.ok(r.body.includes('data-ov-view="media:sound:502"'), 'sound card ref');

        r = await get('/');
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.includes('data-ov-view="media:vod:1"'), 'home rail cards carry the view ref too');
        const railAt = r.body.indexOf('data-ov-view="media:vod:1"');
        const railCard = r.body.slice(railAt, r.body.indexOf('</article>', railAt) + '</article>'.length);
        assert.ok(railCard.includes('2 views'), 'home rail card shows the public count (2)');
        assert.ok(!/watched|people|engaged|data-ov-views-real/.test(railCard), 'home rail exposes no real watch data');
        assert.ok(!/data-ov-views-real/.test(r.body), 'home rail has no real attributes');
        assert.ok(!r.body.includes('browse-watch-session-9876543210'), 'the seeded real watch session id is absent from the complete home rail response');
        console.log('browse-views: cards send view refs and show public counts (videos, clips, files, assets), home rail included');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
