'use strict';
// "Use my public posts for AI training" (OpenVibe.Network) on Media (server/ai-training.js): an uploader who turned it
// off gets noai, noimageai on their watch page (header and robots meta, and its Markdown twin), on the raw file
// (/o/<id>) and the /v bytes, and is left out of /llms-full.txt; an uploader with it on, and an item with no person as
// owner, change nothing. Raw files use only the answer already kept: many requests at once make one Network call,
// a kept answer makes none. A network.ai_training.changed event applies at once, a late or repeated one changes
// nothing, a failed check is off, and with MEDIA_AI_TRAINING_SIGNALS unset nothing changes at all.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

(async () => {
    const OFF = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
    const ON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A2';
    const LATE = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3';   // first seen while Network fails

    // Network: the token endpoint and POST /internal/ai-training/check, counted.
    const network = { switches: { [OFF]: { use_for_training: false, revision: 1 }, [ON]: { use_for_training: true, revision: 1 } }, checks: 0, asked: [], fail: false, hold: null };
    const net = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', async () => {
            if (req.url === '/oauth/token') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 3600 })); }
            if (req.url !== '/internal/ai-training/check' || req.headers.authorization !== 'Bearer tok') { res.statusCode = 404; return res.end(); }
            network.checks++;
            const { subjects } = JSON.parse(body);
            network.asked.push(...subjects);
            if (network.hold) await network.hold;
            if (network.fail) { res.statusCode = 503; return res.end(); }
            const out = {};
            for (const s of subjects) if (network.switches[s]) out[s] = network.switches[s];
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ subjects: out, checked_at: new Date().toISOString() }));
        });
    });
    await new Promise((r) => net.listen(0, '127.0.0.1', r));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-ai-training-'));
    Object.assign(process.env, {
        MEDIA_PUBLIC_URL: 'https://media.test', VOD_PATH: path.join(tmp, 'vods'), CLIPS_PATH: path.join(tmp, 'clips'),
        OBJECTS_PATH: path.join(tmp, 'objects'), THUMBNAILS_PATH: path.join(tmp, 'thumbs'), FILES_PATH: path.join(tmp, 'files'),
        OV_NETWORK_INTERNAL_URL: `http://127.0.0.1:${net.address().port}`, OV_OAUTH_CLIENT_SECRET: 's'.repeat(40),
        MEDIA_INBOUND_EVENTS_SECRET: 'm'.repeat(40), MEDIA_AI_TRAINING_SIGNALS: '1',
    });
    const db = require('../server/db/database');
    const model = require('../server/objects/model');
    const aiTraining = require('../server/ai-training');
    const { signDeliveryHeaders } = require('openvibe-sdk/events');

    await db.upsertApp({ app_id: 'games', api_key: 'k-games-ai-training' });
    const raw = db.getDb();
    fs.mkdirSync(process.env.VOD_PATH, { recursive: true });
    const vod = raw.prepare(`INSERT INTO vods (id, app_id, title, file_path, is_public, visibility, health_status, created_at, duration_seconds) OVERRIDING SYSTEM VALUE
        VALUES (?, 'games', ?, ?, 1, 'public', 'ok', ?, 60) RETURNING id`);
    const owners = { 1: OFF, 2: ON, 3: null, 4: LATE };
    const objectOf = {};
    for (const [id, owner] of Object.entries(owners)) {
        const file = path.join(process.env.VOD_PATH, `v${id}.mp4`);
        fs.writeFileSync(file, `video bytes ${id}`);
        await vod.run(Number(id), `Video ${id}`, file, `2026-12-2${id} 10:00:00`);
        await model.sync('vod', Number(id));
        objectOf[id] = (await db.get('SELECT object_id FROM vods WHERE id = ?', [Number(id)])).object_id;
        await db.run('UPDATE media_objects SET owner_subject = ? WHERE id = ?', [owner, objectOf[id]]);
    }

    const app = express();
    app.post('/internal/events', ...require('../server/revocations').handler());
    app.use('/o', require('../server/objects/routes').publicRouter);
    const publicRoutes = require('../server/public/routes');
    const agentRouter = express.Router();
    require('openvibe-shared/agent-layer').mount(agentRouter, {
        descriptor: require('../server/agent-descriptor'),
        render: require('../server/agent-pages').createAgentPages({ router: publicRoutes, host: 'media.test', app }).renderPublicPage,
    });
    app.use((req, res, next) => (req.path.endsWith('.md') ? agentRouter(req, res, next) : next()));
    app.use('/', publicRoutes);
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const nav = { accept: 'text/html', 'sec-fetch-dest': 'document' };
    const get = async (p, headers = {}) => {
        const r = await fetch(base + p, { headers, redirect: 'manual' });
        return { status: r.status, robots: r.headers.get('x-robots-tag'), signal: r.headers.get('content-signal'), text: await r.text() };
    };
    const meta = (html) => (String(html).match(/<meta name="robots" content="([^"]*)">/) || [])[1];
    const event = (subject, use, revision) => {
        const body = JSON.stringify({ event: { event_id: `evt_${revision}${subject.slice(-4)}`, event_type: 'network.ai_training.changed', version: 1, source: 'network',
            subject: { type: 'user', id: subject }, payload: { subject_id: subject, revision, use_for_training: use } }, seq: 1 });
        return fetch(`${base}/internal/events`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, process.env.MEDIA_INBOUND_EVENTS_SECRET) } })
            .then((r) => r.json()).then((j) => j.outcome);
    };
    const NOAI = 'noindex, noai, noimageai';

    try {
        // ── Raw file, nobody known yet: two requests at once make ONE check, and answer off while it runs ──
        let gate;
        network.hold = new Promise((r) => { gate = r; });
        const first = await Promise.all([get(`/o/${objectOf[1]}`), get(`/o/${objectOf[1]}`)]);
        assert.deepStrictEqual(first.map((r) => [r.status, r.robots]), [[200, NOAI], [200, NOAI]], 'unknown is off, and the file still serves');
        gate(); network.hold = null;
        assert.strictEqual(await aiTraining.mayTrain(OFF), false, 'the check on its way settles: off');
        assert.strictEqual(network.checks, 1, 'one check for both requests (and this read shared it)');

        // ── The uploader turned it off: the page (header + meta) and the raw file say noai; still public and indexable ──
        let r = await get('/v/1', nav);
        assert.strictEqual(r.status, 200);
        assert.match(r.robots || '', /^noai, noimageai$/, 'the watch page sends the header');
        assert.strictEqual(meta(r.text), 'index, follow, noai, noimageai', 'its robots meta says so, and the page stays indexable');
        r = await get(`/o/${objectOf[1]}`);
        assert.strictEqual(r.robots, NOAI, 'the raw file says noai');
        r = await get('/v/1?raw=1');
        assert.strictEqual(r.robots, NOAI, 'the /v bytes too');
        r = await get('/v/1.md');
        assert.strictEqual(r.status, 200);
        assert.match(r.signal || '', /ai-train=no/, 'the Markdown twin says ai-train=no');

        // ── Turned on: nothing changes ──
        r = await get('/v/2', nav);
        assert.strictEqual(r.robots, null, 'no X-Robots-Tag on the page');
        assert.strictEqual(meta(r.text), 'index, follow');
        r = await get(`/o/${objectOf[2]}`);
        assert.strictEqual(r.robots, 'noindex', 'the raw file keeps its own header only');
        assert.match((await get('/v/2.md')).signal || '', /ai-train=yes/);

        // ── No person as owner: nothing changes, and Network is not asked ──
        const asked = network.asked.length;
        assert.strictEqual((await get(`/o/${objectOf[3]}`)).robots, 'noindex');
        assert.strictEqual(meta((await get('/v/3', nav)).text), 'index, follow');
        assert.strictEqual(network.asked.length, asked);

        // ── Kept answers: twenty raw requests at once make no Network call ──
        const checks = network.checks;
        const many = await Promise.all(Array.from({ length: 20 }, (_, i) => get(`/o/${objectOf[1 + (i % 2)]}`)));
        assert.deepStrictEqual([...new Set(many.map((x) => x.robots))].sort(), ['noindex', NOAI]);
        assert.strictEqual(network.checks, checks, 'no call per file request');

        // ── /llms-full.txt leaves the off uploader out ──
        const crawl = require('../server/public/crawl');
        let full = await crawl.llmsFullTxt();
        assert.ok(!full.includes('Video 1') && full.includes('Video 2') && full.includes('Video 3'), 'off left out, on and ownerless kept');

        // ── An event turns ON off at once; a repeated or older one changes nothing ──
        assert.strictEqual(await event(ON, false, 2), 'applied');
        const before = network.checks;
        assert.strictEqual((await get(`/o/${objectOf[2]}`)).robots, NOAI, 'the raw file says noai at once');
        assert.match((await get('/v/2', nav)).robots || '', /noai/, 'and the page');
        assert.strictEqual(network.checks, before, 'from the event, no call');
        assert.strictEqual(await event(ON, false, 2), 'stale', 'a repeated event');
        assert.strictEqual(await event(ON, true, 1), 'stale', 'a late, older "on"');
        assert.strictEqual((await get(`/o/${objectOf[2]}`)).robots, NOAI);
        full = await crawl.llmsFullTxt();
        assert.ok(!full.includes('Video 2'), 'the kept /llms-full.txt was dropped on the change');

        // ── A newer "on" event over a Network answer turns it back on ──
        assert.strictEqual(await event(ON, true, 3), 'applied');
        network.switches[ON] = { use_for_training: true, revision: 3 };
        assert.strictEqual(await aiTraining.mayTrain(ON, { wait: true }), true, 'Network confirms the on');
        assert.strictEqual((await get(`/o/${objectOf[2]}`)).robots, 'noindex', 'on again: nothing changes');

        // ── The clock moves past the 5-minute recheck: while that check is on its way, raw files keep the last answer ──
        const realNow = Date.now;
        Date.now = () => realNow() + 6 * 60_000;
        try {
            let open;
            network.hold = new Promise((resolve) => { open = resolve; });
            const due = network.checks;
            const during = await Promise.all([get(`/o/${objectOf[2]}`), get(`/o/${objectOf[1]}`), get(`/o/${objectOf[2]}`)]);
            assert.deepStrictEqual(during.map((x) => x.robots), ['noindex', NOAI, 'noindex'], 'on stays on, off stays off, nobody waits');
            open(); network.hold = null;
            await Promise.all([aiTraining.mayTrain(ON), aiTraining.mayTrain(OFF)]);
            assert.strictEqual(network.checks - due, 2, 'one recheck per person, shared by the requests');
        } finally {
            Date.now = realNow;
        }

        // ── Network fails: a person it has no answer for is off, on the page too ──
        network.fail = true;
        r = await get('/v/4', nav);
        assert.strictEqual(r.status, 200, 'the page still serves');
        assert.match(r.robots || '', /noai/, 'a failed check is off');
        assert.match(meta(r.text) || '', /noai, noimageai/);
        assert.strictEqual((await get(`/o/${objectOf[4]}`)).robots, NOAI);
        network.fail = false;

        // ── The Events subscription includes the topic while the switch is on ──
        process.env.EVENTS_URL = 'http://events.test';
        const subs = [];
        const fake = async (u, init = {}) => {
            if (/\/oauth\/token$/.test(u)) return Response.json({ access_token: 't', token_type: 'Bearer', expires_in: 300 });
            if (init.method === 'POST') { subs.push(JSON.parse(init.body)); return Response.json({ id: 'sub' }, { status: 201 }); }
            return Response.json({ subscriptions: [] });
        };
        await require('../server/revocations').ensureSubscription({ fetchImpl: fake, log: {} });
        assert.ok(subs.some((s) => s.topic_pattern === 'network.ai_training.changed'), 'subscribed to network.ai_training.changed');

        // ── Switch off (the default): nothing changes and Network is never asked ──
        delete process.env.MEDIA_AI_TRAINING_SIGNALS;
        aiTraining._reset();
        const quiet = network.checks;
        assert.strictEqual((await get(`/o/${objectOf[1]}`)).robots, 'noindex');
        r = await get('/v/1', nav);
        assert.strictEqual(r.robots, null);
        assert.strictEqual(meta(r.text), 'index, follow');
        assert.strictEqual(await event(OFF, false, 9), 'off');
        assert.strictEqual(network.checks, quiet, 'off: no Network call');
        subs.length = 0;
        await require('../server/revocations').ensureSubscription({ fetchImpl: fake, log: {} });
        assert.ok(!subs.some((s) => s.topic_pattern === 'network.ai_training.changed'), 'off: no new subscription');
    } finally {
        srv.close();
        net.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('ai-training signals: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
