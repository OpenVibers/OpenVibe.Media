'use strict';
// Real VOD routes and migrated fixture. Recorder starts are counters only: no sockets to a media source or writes.
const assert = require('node:assert/strict');
const express = require('express');
const db = require('../server/db/database');
const recorder = require('../server/vod/recorder');
const finalize = require('../server/vod/finalize');

(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    const routes = [['rtmp', 'startRtmp', 202], ['mpegts', 'startMpegts', 202], ['rtp/start', 'startRtp', 200]];
    const calls = [];
    const originals = new Map(routes.map(([, fn]) => [fn, recorder[fn]]));
    const wasFinalizing = finalize.isFinalizing;
    const key = require('node:crypto').randomUUID();
    let server;
    try {
        await db.upsertApp({ app_id: 'live', api_key: key });
        const create = async title => Number((await db.createVod({ app_id: 'live', title })).lastInsertRowid);
        const ready = await create('new');
        const busy = await create('finalizing');
        const done = await create('finished');
        await db.run('UPDATE vods SET is_recording = 0, file_path = ? WHERE id = ?', ['finished.mp4', done]);
        finalize.isFinalizing = id => Number(id) === busy;
        for (const [, fn] of routes) recorder[fn] = async vod => {
            calls.push([fn, Number(vod.id)]);
            return { ok: true, videoPort: 1234 };
        };
        server = await new Promise(resolve => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        for (const [path, fn, ok] of routes) {
            const start = id => fetch('http://127.0.0.1:' + server.address().port + '/api/v1/live/vods/' + id + '/ingest/' + path,
                { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: '{}' });
            calls.length = 0;
            for (const [id, why] of [[busy, 'VOD is being finalized'], [done, 'VOD is already finished']]) {
                const result = await start(id);
                assert.equal(result.status, 409, path + ': ' + why);
                assert.equal((await result.json()).error, why);
                assert.deepEqual(calls, [], path + ' must refuse before recorder start');
            }
            assert.equal((await start(ready)).status, ok, path + ': a new VOD still starts');
            assert.deepEqual(calls, [[fn, ready]]);
        }
        console.log('ingest lifecycle: all three starts refused finalizing and finished VODs and accepted a fresh VOD');
    } finally {
        for (const [fn, original] of originals) recorder[fn] = original;
        finalize.isFinalizing = wasFinalizing;
        if (server) server.close();
        await db.close();
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
