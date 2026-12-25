'use strict';
// A VOD delete removes only the related items its owner chose (server/vod/related-delete.js, plan 16): the chosen
// clips go with their files, the chosen transcript/analysis text leaves the clips that stay, everything else stays, and
// the answer says what happened to each clip. A wrong list, a clip of another VOD, someone else's clip, pictures of a
// clip that stays, a hold, a delete running at the same time and a clip cut in between all change nothing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-related-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    Object.assign(process.env, {
        VOD_PATH: dir('vods'), CLIPS_PATH: dir('clips'), FILES_PATH: dir('files'),
        OBJECTS_PATH: dir('objects'), THUMBNAILS_PATH: dir('thumbnails'), PASTES_PATH: dir('pastes'),
        MEDIA_PUBLIC_URL: 'https://media.test', OV_NETWORK_URL: 'https://openvibe.network',
    });
    for (const k of Object.keys(process.env)) if (/^MEDIA_(B2|R2)_/.test(k)) delete process.env[k];

    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const related = require('../server/vod/related-delete');
    await db.upsertApp({ app_id: 'live', api_key: 'live-key' });
    const raw = () => db.getDb();
    const file = (d, name) => { const p = path.join(d, name); fs.writeFileSync(p, Buffer.alloc(32, 3)); return p; };
    const insVod = async (id, userId = 7) => {
        await raw().prepare(`INSERT INTO vods (id, app_id, user_id, title, file_path, file_size, is_public, visibility, duration_seconds, storage_provider) OVERRIDING SYSTEM VALUE
            VALUES (?, 'live', ?, ?, ?, 32, 1, 'public', 60, 'local')`).run(id, userId, `vod ${id}`, file(process.env.VOD_PATH, `vod-${id}.webm`));
        await model.sync('vod', id);
    };
    const insClip = async (id, vodId, { userId = 7, visibility = 'public', transcript = null, overview = null } = {}) => {
        await raw().prepare(`INSERT INTO clips (id, app_id, vod_id, user_id, title, file_path, is_public, visibility, status, duration_seconds, ai_transcript, ai_overview, ai_analyzed_at) OVERRIDING SYSTEM VALUE
            VALUES (?, 'live', ?, ?, ?, ?, ?, ?, 'ready', 5, ?, ?, ?)`).run(id, vodId, userId, `clip ${id}`, file(process.env.CLIPS_PATH, `clip-${id}.webm`),
            visibility === 'private' ? 0 : 1, visibility, transcript, overview, overview ? '2026-12-01T00:00:00Z' : null);
        await model.sync('clip', id);
    };
    const vod = async (id) => await db.get('SELECT * FROM vods WHERE id = ?', [id]);
    const clip = async (id) => await db.get('SELECT * FROM clips WHERE id = ?', [id]);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/:app/vods', require('../server/vod/routes'));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const call = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : '';
        const rq = http.request({ host: '127.0.0.1', port: server.address().port, path: p, method,
            headers: { authorization: 'Bearer live-key', 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } },
        (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : {} })); });
        rq.on('error', reject);
        rq.end(data);
    });

    // ── Chosen clip and transcript go; the rest stays ──
    await insVod(1);
    await insClip(11, 1, { transcript: 'hello there', overview: 'a greeting' });
    await insClip(12, 1, { transcript: 'cut me' });
    await insClip(13, 1);
    let r = await call('DELETE', '/api/v1/live/vods/1', { also_delete: ['clip:12', 'transcript'] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.message, 'VOD deleted');
    // The answer also says what happened to each stored copy of the VOD (#799), as the delete without a list does.
    assert.deepStrictEqual(r.body.deletion, { state: 'deleted', copies: [{ where: 'local', primary: true, result: 'deleted' }] });
    assert.ok(!fs.existsSync(path.join(process.env.VOD_PATH, 'vod-1.webm')), "the VOD's own file is gone");
    assert.deepStrictEqual(r.body.related, { chosen: ['clip:12', 'transcript'], clips: [
        { id: 11, result: 'kept', transcript: 'removed' },
        { id: 12, result: 'deleted' },
        { id: 13, result: 'kept', transcript: 'none' },
    ] });
    assert.strictEqual(await vod(1), undefined, 'the VOD is gone');
    assert.strictEqual(await clip(12), undefined, 'the chosen clip is gone');
    assert.ok(!fs.existsSync(path.join(process.env.CLIPS_PATH, 'clip-12.webm')), 'and its file');
    const c11 = await clip(11);
    assert.deepStrictEqual([c11.ai_transcript, c11.ai_overview], [null, 'a greeting'], 'the transcript left the kept clip; its analysis was not chosen');
    assert.ok(await clip(13) && fs.existsSync(path.join(process.env.CLIPS_PATH, 'clip-13.webm')), 'the clip not chosen stays with its file');
    const o12 = await db.get("SELECT lifecycle_status FROM media_objects WHERE legacy_ref = 'legacy:live:vod:1'");
    assert.strictEqual(o12.lifecycle_status, 'deleted', "the VOD's object is deleted with it");
    console.log('✅ chosen clip and transcript removed, the rest kept, each clip says what happened');

    // ── No list: the delete is what it was; every clip and its text stay ──
    await insVod(2);
    await insClip(21, 2, { transcript: 't', overview: 'o' });
    r = await call('DELETE', '/api/v1/live/vods/2');
    assert.deepStrictEqual([r.status, r.body], [200, { message: 'VOD deleted', deletion: { state: 'deleted', copies: [{ where: 'local', primary: true, result: 'deleted' }] } }]);
    const c21 = await clip(21);
    assert.deepStrictEqual([c21.ai_transcript, c21.ai_overview], ['t', 'o']);
    console.log('✅ without a list nothing related is removed');

    // ── Every refusal changes nothing ──
    await insVod(3);
    await insClip(31, 3, { transcript: 't', overview: 'o' });
    await insClip(32, 3);
    for (const [body, status, code] of [
        [{ also_delete: ['clips', 'pastes'] }, 400, 'media.delete.unknown_related'],
        [{ also_delete: 'clips' }, 400, 'media.delete.bad_related'],
        [{ also_delete: ['clip:21'] }, 400, 'media.delete.not_related'],
        [{ also_delete: ['clip:31', 'thumbnails'] }, 422, 'media.delete.thumbnails_of_kept_clips'],
    ]) {
        r = await call('DELETE', '/api/v1/live/vods/3', body);
        assert.deepStrictEqual([r.status, r.body.code], [status, code], JSON.stringify(r.body));
        assert.ok(await vod(3) && await clip(31) && await clip(32) && await clip(21), `${code}: nothing deleted`);
        assert.strictEqual((await clip(31)).ai_transcript, 't');
        assert.ok(fs.existsSync(path.join(process.env.VOD_PATH, 'vod-3.webm')), `${code}: the VOD keeps its file`);
    }
    console.log('✅ an unknown word, a clip of another VOD and pictures of a kept clip are refused before anything changes');

    // ── The query form; every clip plus pictures and analysis ──
    r = await call('DELETE', '/api/v1/live/vods/3?also_delete=clips,thumbnails,analysis');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.related, { chosen: ['clips', 'thumbnails', 'analysis'], clips: [{ id: 31, result: 'deleted' }, { id: 32, result: 'deleted' }], thumbnails: 'removed_with_vod' });
    assert.ok(!await vod(3) && !await clip(31) && !await clip(32));
    console.log('✅ ?also_delete=clips,thumbnails,analysis removes every clip of the VOD');

    // ── A held clip stays and the answer says so ──
    await insVod(4);
    await insClip(41, 4, { overview: 'o' });
    await insClip(42, 4);
    await model.placeHold({ object_id: (await clip(41)).object_id, kind: 'evidence', reason: 'test' });
    r = await call('DELETE', '/api/v1/live/vods/4', { also_delete: ['clips', 'analysis'] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.message, 'VOD deleted; 2 chosen items kept (see related)');
    assert.deepStrictEqual(r.body.related.clips, [{ id: 41, result: 'kept_held', analysis: 'kept_held' }, { id: 42, result: 'deleted' }]);
    assert.ok(await clip(41) && !await clip(42) && !await vod(4));
    assert.strictEqual((await clip(41)).ai_overview, 'o', 'a held clip is not changed at all');
    console.log('✅ a held clip is kept and named as kept');

    // ── Acting for a user: only that user's clips ──
    await insVod(5, 7);
    await insClip(51, 5, { userId: 7, transcript: 'mine' });
    await insClip(52, 5, { userId: 8, transcript: 'theirs' });
    await insClip(53, 5, { userId: 8, visibility: 'private' });
    const as7 = { 'x-ov-user-id': '7' };
    r = await call('DELETE', '/api/v1/live/vods/5', { also_delete: ['clip:52'] }, as7);
    assert.deepStrictEqual([r.status, r.body.code], [403, 'media.delete.not_your_clip']);
    r = await call('DELETE', '/api/v1/live/vods/5', { also_delete: ['clip:53'] }, as7);
    assert.deepStrictEqual([r.status, r.body.code], [400, 'media.delete.not_related'], "someone else's private clip answers as a missing one");
    r = await call('DELETE', '/api/v1/live/vods/5', { also_delete: ['clips', 'thumbnails'] }, as7);
    assert.strictEqual(r.status, 422, 'their clips stay, so pictures cannot all go');
    assert.deepStrictEqual(r.body.clips, [52], "the private clip is not named");
    assert.ok(await vod(5) && await clip(51));
    r = await call('DELETE', '/api/v1/live/vods/5', { also_delete: ['clips', 'transcript'] }, as7);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.related.clips, [{ id: 51, result: 'deleted' }, { id: 52, result: 'kept_not_yours', transcript: 'kept_not_yours' }]);
    assert.strictEqual(r.body.message, 'VOD deleted; 2 chosen items kept (see related)');
    assert.strictEqual((await clip(52)).ai_transcript, 'theirs', "another user's transcript is not touched");
    assert.ok(await clip(53) && !await clip(51));
    console.log("✅ acting for a user removes only that user's clips and text; others' are kept and private ones not named");

    // ── Two deletes at once: one does it, the other finds it gone ──
    await insVod(6);
    await insClip(61, 6);
    const both = await Promise.all([1, 2].map(() => call('DELETE', '/api/v1/live/vods/6', { also_delete: ['clips'] })));
    assert.deepStrictEqual(both.map((x) => x.status).sort(), [200, 404], JSON.stringify(both.map((x) => x.body)));
    assert.ok(!await vod(6) && !await clip(61));
    console.log('✅ the same delete twice at once: one 200, one 404');

    // ── Changed while it waited: a clip cut, or a hold placed, after the plan was read ──
    await insVod(7);
    await insClip(71, 7, { transcript: 't' });
    const choice = related.parse({ body: { also_delete: ['clips', 'transcript'] }, query: {} }).choice;
    const req = { authType: 'app' };
    let p = await related.plan(req, await vod(7), choice);
    await insClip(72, 7);
    assert.deepStrictEqual(await related.apply(await vod(7), choice, p), { changed: true });
    assert.ok(await vod(7) && await clip(71) && await clip(72), 'a clip cut in between stops it, nothing removed');
    p = await related.plan(req, await vod(7), choice);
    await model.placeHold({ object_id: (await vod(7)).object_id, kind: 'evidence', reason: 'test' });
    assert.deepStrictEqual(await related.apply(await vod(7), choice, p), { held: true });
    assert.ok(await vod(7) && await clip(71) && (await clip(71)).ai_transcript === 't', 'a hold placed in between: nothing removed');
    await insVod(8);
    await insClip(81, 8);
    p = await related.plan(req, await vod(8), choice);
    const v8 = await vod(8);
    await db.run('DELETE FROM vods WHERE id = 8');
    assert.strictEqual(await related.apply(v8, choice, p), null, 'the VOD went in between: this delete did nothing');
    assert.ok(await clip(81), 'and its chosen clip was not removed by it');
    console.log('✅ a clip cut, a hold placed or the VOD deleted after the plan stops the delete with nothing changed');

    // ── A hold placed on a clip that stays, after the plan: its text is not cleared (no trigger guards an UPDATE) ──
    await insVod(9);
    await insClip(91, 9, { transcript: 'evidence', overview: 'o' });
    await insClip(92, 9, { userId: 7, transcript: 'given away' });
    const text = related.parse({ body: { also_delete: ['transcript', 'analysis'] }, query: {} }).choice;
    p = await related.plan({ authType: 'user', userId: '7' }, await vod(9), text);
    await model.placeHold({ object_id: (await clip(91)).object_id, kind: 'evidence', reason: 'test' });
    await db.run('UPDATE clips SET user_id = 8 WHERE id = 92');
    const done = await related.apply(await vod(9), text, p);
    assert.deepStrictEqual(done.related.clips, [
        { id: 91, result: 'kept', transcript: 'kept_held', analysis: 'kept_held' },
        { id: 92, result: 'kept', transcript: 'kept_not_yours', analysis: 'none' },
    ]);
    assert.strictEqual(done.notDone, 3);
    const c91 = await clip(91);
    assert.deepStrictEqual([c91.ai_transcript, c91.ai_overview], ['evidence', 'o'], 'a clip held after the plan keeps its text');
    assert.strictEqual((await clip(92)).ai_transcript, 'given away');
    console.log('✅ a hold placed on a kept clip after the plan keeps its text, and the answer says why');

    // ── A refused delete leaves a recording running; a committed one stops it ──
    const recorder = require('../server/vod/recorder');
    const { isRecording, stopRecording } = recorder;
    const stopped = [];
    recorder.isRecording = () => true;
    recorder.stopRecording = (id) => { stopped.push(Number(id)); return true; };
    try {
        await insVod(10);
        await insClip(101, 10);
        const realPlan = related.plan;
        related.plan = async (...a) => { const out = await realPlan(...a); await insClip(102, 10); return out; };   // a viewer clips the live recording
        try { r = await call('DELETE', '/api/v1/live/vods/10', { also_delete: ['clips'] }); } finally { related.plan = realPlan; }
        assert.deepStrictEqual([r.status, r.body.code], [409, 'media.delete.related_changed']);
        assert.ok(await vod(10) && await clip(101) && await clip(102));
        assert.deepStrictEqual(stopped, [], 'the 409 changed nothing: the recording goes on');
        assert.ok(fs.existsSync(path.join(process.env.VOD_PATH, 'vod-10.webm')), 'and the VOD keeps its file');
        const master = path.join(process.env.VOD_PATH, 'vod-10.master.webm');
        fs.writeFileSync(master, Buffer.alloc(8));
        await db.run('UPDATE vods SET master_file_path = ? WHERE id = 10', [master]);
        r = await call('DELETE', '/api/v1/live/vods/10', { also_delete: ['clips'] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(stopped, [10], 'the committed delete stops it');
        assert.deepStrictEqual(r.body.deletion, { state: 'deleted', copies: [
            { where: 'local', primary: true, result: 'deleted' },
            { where: 'local', file: 'master', primary: false, result: 'deleted' },
        ] }, 'the committed delete reports each stored copy, its master too');
        assert.ok(!fs.existsSync(path.join(process.env.VOD_PATH, 'vod-10.webm')) && !fs.existsSync(master), 'and both files are gone');
    } finally { Object.assign(recorder, { isRecording, stopRecording }); }
    console.log('✅ a delete refused after the plan does not stop the recording; the one that commits does');

    // ── A chosen clip whose hold cannot be read is not "not held" (#903): nothing goes, the VOD included ──
    {
        await insVod(20);
        await insClip(201, 20, { transcript: 't' });
        await insClip(202, 20);
        const unreadable = (await clip(201)).object_id;
        const realGet = db.get;
        // Only this clip's lookup fails: the VOD's own hold check reads fine, so the plan's check is the one that stops it.
        db.get = async (sql, params, ...rest) => {
            if (/media_holds/.test(String(sql)) && params && params.id === unreadable) throw new Error('statement timeout');
            return await realGet(sql, params, ...rest);
        };
        try { r = await call('DELETE', '/api/v1/live/vods/20', { also_delete: ['clips', 'transcript'] }); } finally { db.get = realGet; }
        assert.strictEqual(r.status, 500, JSON.stringify(r.body));
        assert.ok(await vod(20) && await clip(201) && await clip(202), 'the VOD and both clips stay');
        assert.strictEqual((await clip(201)).ai_transcript, 't', 'and the text');
        assert.deepStrictEqual(['vods/vod-20.webm', 'clips/clip-201.webm', 'clips/clip-202.webm'].map((f) => fs.existsSync(path.join(tmp, f))), [true, true, true], 'and every file');
        r = await call('DELETE', '/api/v1/live/vods/20', { also_delete: ['clips'] });
        assert.strictEqual(r.status, 200, 'the next try, with the hold readable, deletes');
        assert.deepStrictEqual(r.body.related.clips.map((c) => c.result), ['deleted', 'deleted']);
    }
    console.log('✅ a chosen clip whose hold cannot be read stops the whole delete before anything changes');

    server.close();
    await db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('VOD delete with chosen related items: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
