'use strict';
// Emote and sound cards on the OpenVibe.Media index name the uploader and the channel. Each valid name is marked
// (data-ov-user) for the shared items.js to dress; a name that is not a valid username still shows, as plain escaped
// text, instead of turning into "unknown" or vanishing (plan 185: the mixed-validity fallback of Media #628).
//   node --import ./test/helpers/pg-preload.mjs test/browse-names.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-browse-names-'));
    Object.assign(process.env, { MEDIA_PUBLIC_URL: 'https://media.test', VOD_PATH: path.join(tmp, 'vods'), CLIPS_PATH: path.join(tmp, 'clips') });
    const db = require('../server/db/database');
    await db.upsertApp({ app_id: 'games', api_key: 'k1-games-names' });
    const raw = db.getDb();
    const rows = [
        [701, 'emote', 'Both', 'alice', 'alice'],
        [702, 'emote', 'BadUploader', 'Bad Name!', 'goodchan'],
        [703, 'emote', 'BadChannel', 'bob', 'bad chan'],
        [704, 'emote', 'NoUploader', '', 'carol'],
        [705, 'emote', 'BothBad', '<b>x</b>', '<i>y</i>'],
        [706, 'sound', 'Horn', 'Bad Name!', 'goodchan'],
        // Blanks, as POST /api/v1/:app/assets stores them: no name, not an empty one.
        [707, 'emote', 'BlankUploader', '   ', 'dave'],
        [708, 'emote', 'BlankChannel', 'erin', '   '],
    ];
    for (const [id, kind, name, username, channel] of rows) {
        await raw.prepare(`INSERT INTO assets (id, app_id, kind, name, file_path, mime, username, channel_username, created_at) OVERRIDING SYSTEM VALUE
            VALUES (?, 'games', ?, ?, ?, ?, ?, ?, ?)`).run(id, kind, name, `/tmp/${id}`, kind === 'emote' ? 'image/png' : 'audio/mpeg', username, channel, `2026-12-0${id - 700} 10:00:00`);
    }

    const app = express();
    app.use('/', require('../server/public/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((res) => (server.listening ? res() : server.once('listening', res)));
    const get = (p) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (res) => {
            let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
    // The attribution line of the card for one asset.
    const desc = (body, kind, id) => {
        const at = body.indexOf(`data-ov-view="media:${kind}:${id}"`);
        assert.ok(at >= 0, `card ${kind}:${id} is listed`);
        const m = /<div class="desc">([\s\S]*?)<\/div>/.exec(body.slice(at));
        assert.ok(m, `card ${kind}:${id} has an attribution line`);
        return m[1];
    };
    try {
        for (const tab of ['emotes', 'all']) {
            const r = await get(`/?tab=${tab}`);
            assert.strictEqual(r.status, 200, tab);
            assert.strictEqual(desc(r.body, 'emote', 701),
                'uploaded by <span data-ov-user="alice">alice</span> · channel <span data-ov-user="alice">@alice</span>', `${tab}: both valid, both marked`);
            assert.strictEqual(desc(r.body, 'emote', 702),
                'uploaded by Bad Name! · channel <span data-ov-user="goodchan">@goodchan</span>', `${tab}: an invalid uploader still shows, unmarked`);
            assert.strictEqual(desc(r.body, 'emote', 703),
                'uploaded by <span data-ov-user="bob">bob</span> · channel @bad chan', `${tab}: an invalid channel still shows, unmarked`);
            assert.strictEqual(desc(r.body, 'emote', 704),
                'uploaded by unknown · channel <span data-ov-user="carol">@carol</span>', `${tab}: no uploader is "unknown"`);
            assert.strictEqual(desc(r.body, 'emote', 705),
                'uploaded by &lt;b&gt;x&lt;/b&gt; · channel @&lt;i&gt;y&lt;/i&gt;', `${tab}: both invalid, escaped, unmarked`);
            assert.strictEqual(desc(r.body, 'emote', 707),
                'uploaded by unknown · channel <span data-ov-user="dave">@dave</span>', `${tab}: a blank uploader is "unknown"`);
            assert.strictEqual(desc(r.body, 'emote', 708),
                'uploaded by <span data-ov-user="erin">erin</span>', `${tab}: a blank channel is left out`);
            assert.ok(!r.body.includes('<b>x</b>') && !r.body.includes('<i>y</i>'), `${tab}: no name markup gets through`);
        }
        const s = await get('/?tab=sounds');
        assert.strictEqual(desc(s.body, 'sound', 706),
            'uploaded by Bad Name! · channel <span data-ov-user="goodchan">@goodchan</span>', 'sounds: the same rule');
        console.log('browse-names: uploader and channel names are marked when valid and kept as plain text when not');
    } finally {
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
