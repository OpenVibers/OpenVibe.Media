'use strict';
// The one view API (server/views/unified.js, POST /api/v1/views), with two counts (12-16, the owner: "two viewer counts
// kinda like YouTube … Only show real view counts to the creators and admins"):
//   - views (public): every impression, preview, open, play or replay, and bots (one per bot and item an hour); a person
//     adds at most one per gap, a heartbeat none;
//   - real (creator, admin, service): watched from REAL_SECONDS once per 30 minutes, people, engaged (30 s or a third;
//     60 s live or in a room), completed, watch time, by site; at most 3 anonymous people per address, item and day;
//   - a batch is up to 20 events, and no IP address, user agent or raw session id is stored.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-views-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    delete process.env.EVENTS_URL;
    const realLog = console.log;

    const db = require('../server/db/database');
    await db.initDb();
    const views = require('../server/views/unified');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/v1/views', require('../server/views/api'));
    app.use('/internal/views/chat-ownership', require('../server/views/chat-ownership'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/views`;
    const post = async (body, { ua } = {}) => {
        const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', ...(ua ? { 'user-agent': ua } : {}) }, body: JSON.stringify(body) });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const get = async (q) => {
        const res = await fetch(`${base}${q}`);
        return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
    };
    // Tokens: the real numbers go to the creator, an admin or a service (server/views/api.js callerOf).
    const auth = require('../server/auth');
    const SERVICE = 'svc_token_for_tests_0001', CREATOR = 'creator_token_for_tests_01', ADMIN = 'admin_token_for_tests_0001', OTHER = 'other_token_for_tests_0001';
    const CHAT = 'chat_service_token_tests_01', RIVAL = 'rival_creator_token_tests_01';
    const RECORDER = 'recorder_token_for_tests_01', LIVERECORDER = 'live_recorder_token_tests', APPRECORDER = 'app_recorder_token_tests';
    const APPSCOPED = 'app_scoped_token_tests_01', SANDBOX = 'app_sandbox_token_tests_01', MOD = 'mod_token_for_tests_01', WILDSERVICE = 'wildcard_token_for_tests_01';
    const CREATOR_SUB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', RIVAL_SUB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const appPrincipal = { actor_type: 'app', sub: 'app:app_01JAB2C3D4E5F6G7H8J9K0MNPQ', project_id: 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ', cap: ['media.views.record'] };
    const principals = {
        [SERVICE]: { actor_type: 'service', sub: 'svc:live' },
        [CHAT]: { actor_type: 'service', sub: 'svc:chat' },
        [RECORDER]: { actor_type: 'service', sub: 'svc:community', cap: ['media.views.record'], ns: ['community'] },
        [LIVERECORDER]: { actor_type: 'service', sub: 'svc:live', cap: ['media.views.record'], ns: ['live'] },
        [APPRECORDER]: appPrincipal,
        [APPSCOPED]: { ...appPrincipal, ns: ['community'] },
        [MOD]: { actor_type: 'mod', sub: 'mod:mod_01JAB2C3D4E5F6G7H8J9K0MNPQ', cap: ['media.views.record'], ns: ['community'] },
        [WILDSERVICE]: { actor_type: 'service', sub: 'svc:live', cap: ['media.*'] },
    };
    auth.verifyServiceTokenResult = async (t, opts) => {
        assert.notStrictEqual(opts?.acceptSandbox, true, 'the view API never opts in to sandbox credentials');
        if (t === SANDBOX) return { ok: false, code: 'token.sandbox_refused' };
        return principals[t] ? { ok: true, claims: principals[t] } : { ok: false, code: 'token.invalid_claims' };
    };
    auth.viewerOf = async (t) => ({ [CREATOR]: { subject: CREATOR_SUB, admin: false }, [ADMIN]: { subject: 'usr_admin', admin: true },
        [OTHER]: { subject: 'usr_someone_else', admin: false }, [RIVAL]: { subject: RIVAL_SUB, admin: false } })[t] || null;
    auth.viewerSubject = async (t) => ({ [CREATOR]: CREATOR_SUB, [ADMIN]: 'usr_admin', [OTHER]: 'usr_someone_else', [RIVAL]: RIVAL_SUB })[t] || null;   // the actor a person's own post counts as (unified.js actorFor)
    const postOwnership = async (body, token) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/internal/views/chat-ownership`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const getAuthed = async (q, token) => {
        const res = await fetch(`${base}${q}`, { headers: { authorization: `Bearer ${token}` } });
        return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
    };
    const postAuthed = async (body, token) => {
        const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const preview = (id, session, extra = {}) => ({ ref: { service: 'media', kind: 'clip', id: String(id), ...extra }, how: 'preview', seconds: 2, session });
    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ok - ${name}`); }
        catch (e) { failures++; console.log(`  FAIL - ${name}: ${e.message}`); }
    };
    const countsOf = async (service, kind, id) => (await get(`/counts?service=${service}&kind=${kind}&id=${id}`)).json.counts;

    const realCounts = async (service, kind, id) => (await getAuthed(`/counts?service=${service}&kind=${kind}&id=${encodeURIComponent(id)}&real=1`, SERVICE)).json.counts;
    const ev = (service, kind, id, how, seconds, session, extra = {}) => ({ ref: { service, kind, id: String(id) }, how, seconds, session,
        ...(extra.start ? { start: true } : {}), ...(extra.of ? { of_seconds: extra.of } : {}) });

    await check('an impression is a public view, never a real one; one per person per 5 minutes', async () => {
        let r = await post({ events: [ev('media', 'clip', 101, 'impression', 1, 'anon_session_101')] });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted, r.json.results[0].reason], [true, false, 'impression']);
        r = await post({ events: [ev('media', 'clip', 101, 'impression', 1, 'anon_session_101')] });
        assert.strictEqual(r.json.results[0].public, false, 'scrolling back inside 5 minutes');
        const pub = await countsOf('media', 'clip', '101');
        assert.deepStrictEqual(pub, { views: 1, peak_concurrent: null }, 'the public answer is the views and nothing else');
        const real = (await realCounts('media', 'clip', '101')).real;
        assert.deepStrictEqual([real.impressions, real.watched, real.people], [1, 0, 0]);
    });

    await check('a play is public at once and real after 3 s; heartbeats add nothing public; a replay does', async () => {
        let r = await post({ events: [ev('media', 'vod', 201, 'watch', 1, 'anon_session_201', { start: true })] });
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted], [true, false]);
        r = await post({ events: [ev('media', 'vod', 201, 'watch', 3, 'anon_session_201')] });
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted], [false, true], 'a heartbeat at 3 s is the real view');
        r = await post({ events: [ev('media', 'vod', 201, 'watch', 30, 'anon_session_201')] });
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted, r.json.results[0].engaged], [false, false, true], 'engaged at 30 s');
        r = await post({ events: [ev('media', 'vod', 201, 'watch', 31, 'anon_session_201')] });
        assert.strictEqual(r.json.results[0].engaged, false, 'engaged only once');
        const raw = db.getDb();
        await raw.prepare('UPDATE content_view_actors SET last_public_ms = last_public_ms - 11000 WHERE item_id = ?').run('201');
        r = await post({ events: [ev('media', 'vod', 201, 'watch', 31, 'anon_session_201', { start: true })] });
        assert.strictEqual(r.json.results[0].public, true, 'a replay is another public view');
        const c = await realCounts('media', 'vod', '201');
        assert.strictEqual(c.views, 2);
        assert.deepStrictEqual([c.real.plays, c.real.watched, c.real.people, c.real.engaged, c.real.watch_seconds], [2, 1, 1, 1, 31]);
        r = await post({ events: [ev('media', 'vod', 202, 'watch', 15, 'anon_session_202', { of: 45, start: true })] });
        assert.strictEqual(r.json.results[0].engaged, true, 'a third of 45 s is 15 s');
        r = await post({ events: [ev('media', 'vod', 202, 'watch', 41, 'anon_session_202', { of: 45 })] });
        assert.strictEqual((await realCounts('media', 'vod', '202')).real.completed, 1, '90 % of the length is a completion');
    });

    await check('0.5 s of a preview is neither; 10 s of a preview is a real view', async () => {
        let r = await post({ events: [ev('media', 'clip', 102, 'preview', 0.5, 'anon_session_102')] });
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted, r.json.results[0].reason], [false, false, 'too-short']);
        r = await post({ events: [ev('media', 'clip', 102, 'preview', 10, 'anon_session_102')] });
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted], [true, true]);
    });

    await check('the real window passes after 30 minutes and the same session counts again', async () => {
        const raw = db.getDb();
        await raw.prepare('UPDATE content_view_actors SET last_view_ms = last_view_ms - ? WHERE item_id = ?').run(30 * 60 * 1000 + 1, '102');
        const r = await post({ events: [ev('media', 'clip', 102, 'preview', 10, 'anon_session_102')] });
        assert.strictEqual(r.json.results[0].counted, true);
        const c = (await realCounts('media', 'clip', '102')).real;
        assert.deepStrictEqual([c.watched, c.people], [2, 1], 'two real views, one person');
    });

    await check('one address counts at most 3 anonymous people a day on an item', async () => {
        const out = [];
        for (const sid of ['anon_addr_aaaa', 'anon_addr_bbbb', 'anon_addr_cccc', 'anon_addr_dddd']) {
            out.push((await post({ events: [ev('media', 'clip', 103, 'watch', 5, sid, { start: true })] })).json.results[0]);
        }
        assert.deepStrictEqual(out.map((x) => x.counted), [true, true, true, false]);
        assert.strictEqual(out[3].reason, 'address');
        assert.ok(out.every((x) => x.public), 'every one is still a public view');
        const c = await realCounts('media', 'clip', '103');
        assert.deepStrictEqual([c.views, c.real.people], [4, 3]);
    });

    await check('live: 60 s engages and two watchers make a peak of at least 2', async () => {
        let r = await post({ events: [ev('live', 'stream', 301, 'live', 59, 'anon_session_301', { start: true })] });
        assert.strictEqual(r.json.results[0].engaged, false);
        r = await post({ events: [ev('live', 'stream', 301, 'live', 60, 'anon_session_301')] });
        assert.strictEqual(r.json.results[0].engaged, true, 'the same session watches past 60 s');
        await post({ events: [ev('live', 'stream', 301, 'live', 61, 'anon_session_302', { start: true })] });
        const c = await realCounts('live', 'stream', '301');
        assert.strictEqual(c.real.engaged, 2);
        assert.ok(c.peak_concurrent >= 2, `peak ${c.peak_concurrent}`);
        assert.ok((await countsOf('live', 'stream', '301')).peak_concurrent >= 2, 'the live peak is public, like any viewer count');
        const site = (await get('/aggregate?scope=site&id=live&days=7&by_day=1')).json;
        assert.ok(site.totals.peak_concurrent >= 2, 'the delivering site retains the live peak');
        assert.ok(site.daily.some((day) => day.peak_concurrent >= 2), 'the site day retains the live peak');
    });

    await check('a room opened: public at once, real after 5 s, engaged after 60 s', async () => {
        let r = await post({ events: [ev('chat', 'server', 'srv_1', 'open', 0, 'anon_session_room')] });
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted], [true, false]);
        r = await post({ events: [ev('chat', 'server', 'srv_1', 'open', 60, 'anon_session_room')] });
        assert.deepStrictEqual([r.json.results[0].counted, r.json.results[0].engaged], [true, true]);
        assert.strictEqual((await realCounts('chat', 'server', 'srv_1')).real.opens, 1);
    });

    await check('a declared crawler adds to the public views only, once an hour per item', async () => {
        const before = await realCounts('media', 'clip', '101');
        const ua = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
        let r = await post({ events: [ev('media', 'clip', 101, 'preview', 2, 'anon_session_bot')] }, { ua });
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted, r.json.results[0].reason], [true, false, 'bot']);
        r = await post({ events: [ev('media', 'clip', 101, 'preview', 2, 'anon_session_bot')] }, { ua });
        assert.strictEqual(r.json.results[0].public, false, 'the same bot again inside the hour');
        const after = await realCounts('media', 'clip', '101');
        assert.strictEqual(after.views, before.views + 1);
        assert.strictEqual(after.real.bot_views, before.real.bot_views + 1);
        assert.strictEqual(after.real.watched, before.real.watched, 'never a real view');
        const bot = { ref: { service: 'media', kind: 'clip', id: '101' }, how: 'bot', agent: 'GPTBot', seconds: 0 };
        r = await post({ events: [bot] });
        assert.deepStrictEqual([r.json.results[0].accepted, r.json.results[0].reason], [false, 'how'], 'only a service says a bot fetched a page');
        r = await postAuthed({ events: [bot] }, SERVICE);
        assert.strictEqual(r.json.results[0].public, true, 'a site server reports a crawler that fetched the page');
    });

    await check('a later write failure rolls back the crawler count, releases the slot and retries once', async () => {
        const bot = { ref: { service: 'media', kind: 'clip', id: '108' }, how: 'bot', agent: 'Claude-User', seconds: 0 };
        const originalRun = db.run;
        let failedOnce = false;
        db.run = async function (sql, args) {
            // Fail the second counting statement after content_view_counts has already run in the transaction.
            if (!failedOnce && String(sql).includes('INSERT INTO content_view_days') && args && args[2] === '108') {
                failedOnce = true;
                throw new Error('simulated later store failure');
            }
            return await originalRun.call(this, sql, args);
        };
        try {
            const first = await postAuthed({ events: [bot] }, SERVICE);
            assert.deepStrictEqual([first.json.results[0].accepted, first.json.results[0].public, first.json.results[0].reason], [true, false, 'error'], 'the failed write reports no count');
            assert.strictEqual((await countsOf('media', 'clip', '108')).views, 0, 'the item count rolled back with the later failed statement');
            const retry = await postAuthed({ events: [bot] }, SERVICE);
            assert.strictEqual(retry.json.results[0].public, true, 'the retry within the hour is not suppressed by the failed attempt');
            const again = await postAuthed({ events: [bot] }, SERVICE);
            assert.strictEqual(again.json.results[0].public, false, 'once stored, the hourly dedupe still holds');
            assert.strictEqual((await countsOf('media', 'clip', '108')).views, 1, 'exactly one public bot view was stored after the retry');
            assert.strictEqual(failedOnce, true, 'the simulated failure ran');
        } finally { db.run = originalRun; }
    });

    await check('concurrent requests for the same crawler and item count once', async () => {
        const bot = { ref: { service: 'media', kind: 'clip', id: '109' }, how: 'bot', agent: 'Claude-User', seconds: 0 };
        const originalRun = db.run;
        let release = null;
        let started = null;
        const gate = new Promise((resolve) => { release = resolve; });
        const entered = new Promise((resolve) => { started = resolve; });
        db.run = async function (sql, args) {
            if (String(sql).includes('INSERT INTO content_view_counts') && args && args[2] === '109') {
                started();
                await gate;
            }
            return await originalRun.call(this, sql, args);
        };
        try {
            const firstPromise = postAuthed({ events: [bot] }, SERVICE);
            await entered;
            const second = await postAuthed({ events: [bot] }, SERVICE);
            assert.strictEqual(second.json.results[0].public, false, 'the concurrent duplicate sees the held slot');
            assert.strictEqual(second.json.results[0].reason, 'bot');
            release();
            const first = await firstPromise;
            assert.strictEqual(first.json.results[0].public, true, 'only the first request counts');
            assert.strictEqual((await countsOf('media', 'clip', '109')).views, 1, 'one stored public view');
        } finally { db.run = originalRun; }
    });

    await check('which crawlers looked: by name in real answers only, never in public ones', async () => {
        const q = '/aggregate?scope=item&service=media&kind=clip&id=101&days=7&by_agent=1';
        const svc = (await getAuthed(`${q}&real=1`, SERVICE)).json;
        const names = Object.fromEntries((svc.bots || []).map((b) => [b.agent, b.views]));
        assert.strictEqual(names.Googlebot, 1, 'the declared crawler from its user agent');
        assert.strictEqual(names.GPTBot, 1, 'the crawler a site server reported');
        assert.strictEqual((await get(q)).json.bots, undefined, 'a public answer names no crawler');
        assert.strictEqual((await getAuthed(`${q}&real=1`, OTHER)).json.bots, undefined, 'nor one for another person');
        const site = (await getAuthed('/aggregate?scope=site&days=7&by_agent=1&real=1', SERVICE)).json;
        assert.strictEqual(site.bots, undefined, 'never a whole site\'s');
        // The item's own counts name them too (countsFor and the refs batch), real answers only.
        const one = await realCounts('media', 'clip', '101');
        const oneNames = Object.fromEntries((one.real.bots || []).map((b) => [b.agent, b.views]));
        assert.strictEqual(oneNames.Googlebot, 1, 'counts real: the crawler from its user agent');
        assert.strictEqual(oneNames.GPTBot, 1, 'counts real: the crawler a site server reported');
        assert.strictEqual((await countsOf('media', 'clip', '101')).real, undefined, 'public counts name no crawler');
        const refs = encodeURIComponent(JSON.stringify([{ service: 'media', kind: 'clip', id: '101' }]));
        const batch = (await getAuthed(`/counts?refs=${refs}&real=1`, SERVICE)).json.counts['media:clip:101'];
        const batchNames = Object.fromEntries((batch.real.bots || []).map((b) => [b.agent, b.views]));
        assert.strictEqual(batchNames.GPTBot, 1, 'the refs batch names them as well');
        assert.strictEqual((await getAuthed(`/counts?refs=${refs}&real=1`, OTHER)).json.counts['media:clip:101'].real, undefined, 'nor for another person');
    });

    await check('the real numbers: only the creator, an admin or a service', async () => {
        const creator = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        await post({ events: [{ ref: { service: 'network', kind: 'feed', id: 'p:abc', site: 'network', creator }, how: 'preview', seconds: 12, session: 'anon_session_feed' }] });
        await post({ events: [{ ref: { service: 'network', kind: 'feed', id: 'p:abc', site: 'live', creator }, how: 'watch', start: true, seconds: 4, session: 'anon_session_feed2' }] });
        const q = '/counts?service=network&kind=feed&id=p:abc&real=1';
        assert.strictEqual((await get(q)).json.counts.real, undefined, 'a member of the public');
        assert.strictEqual((await getAuthed(q, OTHER)).json.counts.real, undefined, 'another person');
        const mine = (await getAuthed(q, CREATOR)).json.counts;
        assert.deepStrictEqual([mine.views, mine.real.watched, mine.real.people], [2, 2, 2], 'the creator');
        assert.deepStrictEqual(mine.real.by_site.map((x) => [x.site, x.views]).sort(), [['live', 1], ['network', 1]], 'by the site that delivered it');
        assert.ok((await getAuthed(q, ADMIN)).json.counts.real, 'an admin');
        const res = await fetch(`${base}${q}`, { headers: { authorization: `Bearer ${CREATOR}` } });
        assert.match(res.headers.get('cache-control'), /private, no-store/, 'never in a shared cache');

        const agg = `/aggregate?scope=creator&id=${creator}&days=7&real=1`;
        assert.strictEqual((await get(agg)).json.totals.watched, undefined, 'the public aggregate has the views only');
        assert.strictEqual((await getAuthed(agg, OTHER)).json.totals.watched, undefined);
        assert.strictEqual((await getAuthed(agg, CREATOR)).json.totals.watched, 2, "the creator's own");
        const sites = (await get('/aggregate?scope=site&days=7&real=1')).json;
        assert.ok(sites.rows.some((row) => row.id === 'live' && row.watched >= 1), "every site's totals are open stats");

        // Open stats are a site's totals only: any creator, service, kind or item filter needs a service, an admin or
        // the creator (12-16 review).
        const siteItemAnon = (await get('/aggregate?scope=site&item_id=p:abc&real=1')).json;
        assert.strictEqual(siteItemAnon.real, false);
        assert.strictEqual(siteItemAnon.totals.watched, undefined, 'one item by site is never open real');
        assert.ok(siteItemAnon.rows.length >= 1 && siteItemAnon.rows.every((r) => r.watched === undefined));
        const siteFiltered = (await get('/aggregate?scope=site&service=network&real=1')).json;
        assert.strictEqual(siteFiltered.totals.watched, undefined, 'a service filter is not open stats');
        const siteItemOther = (await getAuthed('/aggregate?scope=site&service=network&kind=feed&item_id=p:abc&real=1', OTHER)).json;
        assert.strictEqual(siteItemOther.totals.watched, undefined, 'nor another person');
        const siteItemOwn = (await getAuthed('/aggregate?scope=site&service=network&kind=feed&item_id=p:abc&real=1', CREATOR)).json;
        assert.deepStrictEqual(siteItemOwn.rows.map((r) => [r.id, r.watched]).sort(), [['live', 1], ['network', 1]], "the item's creator by site");

        // Report's creator page reads (12-16): the creator's top items, by site and by day, and true totals over every row.
        const items = (await getAuthed(`/aggregate?scope=item&creator=${creator}&days=7&real=1&limit=1`, SERVICE)).json;
        assert.strictEqual(items.rows.length, 1);
        assert.strictEqual(items.rows[0].id, 'network:feed:p:abc');
        assert.deepStrictEqual([items.rows[0].views, items.rows[0].watched], [2, 2]);
        assert.deepStrictEqual([items.totals.views, items.totals.watched], [2, 2], 'totals cover every row, not the limit');
        const publicItems = (await get(`/aggregate?scope=item&creator=${creator}&days=7`)).json;
        assert.strictEqual(publicItems.rows[0].watched, undefined, 'a creator-filtered item list stays public without real');
        const bySite = (await getAuthed(`/aggregate?scope=site&creator=${creator}&days=7&real=1`, SERVICE)).json;
        assert.deepStrictEqual(bySite.rows.map((r) => [r.id, r.views, r.watched]).sort(), [['live', 1, 1], ['network', 1, 1]]);
        const notOpen = await get(`/aggregate?scope=site&creator=${creator}&days=7&real=1`);
        assert.strictEqual(notOpen.json.totals.watched, undefined, "a creator's site breakdown is not open stats");
        assert.match(notOpen.json && JSON.stringify(notOpen.json), /"real":false/, 'no real numbers to the public');
        const daily = (await getAuthed(`/aggregate?scope=creator&id=${creator}&days=7&real=1&by_day=1`, SERVICE)).json;
        assert.deepStrictEqual(daily.daily.map((d) => [d.views, d.watched]), [[2, 2]]);
        const itemSites = (await getAuthed('/aggregate?scope=site&service=network&kind=feed&item_id=p:abc&days=7&real=1', SERVICE)).json;
        assert.deepStrictEqual(itemSites.rows.map((r) => r.id).sort(), ['live', 'network']);
        const badCreator = await get('/aggregate?scope=item&by_day=1&creator=' + 'x'.repeat(201));
        assert.strictEqual(badCreator.status, 400);

        // The previous window: move these rows eight days back; a 7-day window at offset_days=7 finds them.
        const raw = db.getDb();
        const shifted = new Date(Date.now() - 8 * 86_400_000).toISOString().slice(0, 10);
        await raw.prepare('UPDATE content_view_days SET day = ? WHERE creator_subject = ?').run(shifted, creator);
        await raw.prepare('UPDATE content_view_site_days SET day = ? WHERE creator_subject = ?').run(shifted, creator);
        const nowWindow = (await getAuthed(`/aggregate?scope=creator&id=${creator}&days=7&real=1`, SERVICE)).json;
        assert.strictEqual(nowWindow.totals.views, 0, 'nothing in this window now');
        const before = (await getAuthed(`/aggregate?scope=creator&id=${creator}&days=7&offset_days=7&real=1`, SERVICE)).json;
        assert.deepStrictEqual([before.totals.views, before.totals.watched], [2, 2], 'the period before');
        assert.match(before.from, /^\d{4}-\d{2}-\d{2}$/);
        assert.ok(before.to < nowWindow.from, 'the previous window ends before this one starts');
        // Every creator, for a service or an admin only.
        assert.strictEqual((await get('/aggregate?scope=creator&days=7')).status, 403);
        const allCreators = (await getAuthed('/aggregate?scope=creator&days=30&real=1', SERVICE)).json;
        assert.ok(allCreators.rows.some((r) => r.id === creator && r.watched === 2), 'every creator lists the creator');
    });

    await check('a batch records each event; more than 20 is refused', async () => {
        let r = await post({ events: [ev('media', 'clip', 401, 'watch', 4, 'anon_session_401', { start: true }), ev('media', 'clip', 402, 'watch', 4, 'anon_session_402', { start: true })] });
        assert.strictEqual(r.json.results.length, 2);
        assert.ok(r.json.results.every((x) => x.public));
        const tooMany = Array.from({ length: 21 }, (_, i) => ev('media', 'clip', 500 + i, 'preview', 2, `anon_session_50${i}`));
        r = await post({ events: tooMany });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.json.code, 'views.batch_size');
    });

    await check('the legacy /v /c counter adds to the same total', async () => {
        const before = (await countsOf('media', 'vod', '999')).views;
        await views.addLegacyView('vod', 999);
        assert.strictEqual((await countsOf('media', 'vod', '999')).views, before + 1);
    });

    await check("a Media VOD read carries the public views; the app's ?real=1 adds the real numbers", async () => {
        const raw = db.getDb();
        const row = await raw.prepare("INSERT INTO vods (app_id, title, view_count) VALUES ('live', 'Counted', 0) RETURNING *").get();
        await views.addLegacyView('vod', row.id);
        const out = await require('../server/vod/finalize').vodPublic(row, { counts: true });
        assert.deepStrictEqual(out.counts, { views: 1, peak_concurrent: null });
        const real = await require('../server/vod/finalize').vodPublic(row, { counts: 'real' });
        assert.strictEqual(real.counts.real.watched, 1);
    });

    // Task D (12-16 15:05): views by hour and new vs returning people.
    const HOUR_MS = 3_600_000;
    const recordAt = async (service, kind, id, how, seconds, session, { now = Date.now(), ip = '10.9.0.1', creator = null, start = false } = {}) => {
        const ref = { service, kind, id: String(id), ...(creator ? { creator } : {}) };
        return views.record([{ ref, how, seconds, session, ...(start ? { start: true } : {}) }],
            { req: { ip, get: () => 'Mozilla/5.0 Test' }, now });
    };

    await check('views by hour: a real view and an engagement land in their UTC hour, never an impression', async () => {
        const now = Date.now();
        const curHour = new Date(now).toISOString().slice(0, 13);
        const prevHour = new Date(now - HOUR_MS).toISOString().slice(0, 13);
        let r = await recordAt('test', 'clip', 'h1', 'watch', 5, 'hour_session_a', { now, ip: '10.9.0.1' });
        assert.strictEqual(r.results[0].counted, true);
        r = await recordAt('test', 'clip', 'h1', 'watch', 35, 'hour_session_b', { now: now - HOUR_MS, ip: '10.9.0.2' });
        assert.deepStrictEqual([r.results[0].counted, r.results[0].engaged], [true, true]);
        await recordAt('test', 'clip', 'h1', 'impression', 1, 'hour_session_c', { now, ip: '10.9.0.3' });
        const out = (await getAuthed('/aggregate?scope=item&service=test&kind=clip&id=h1&days=7&real=1&by_hour=1', SERVICE)).json;
        const byHour = Object.fromEntries(out.hours.map((h) => [h.hour, h]));
        assert.deepStrictEqual(byHour[curHour], { hour: curHour, views: 1, engaged: 0 });
        assert.deepStrictEqual(byHour[prevHour], { hour: prevHour, views: 1, engaged: 1 });
        assert.strictEqual(out.hours.reduce((a, h) => a + h.views, 0), 2, 'only the real views');
        assert.strictEqual((await get('/aggregate?scope=item&service=test&kind=clip&id=h1&days=7&by_hour=1')).json.hours, undefined, 'never public');
        assert.strictEqual((await getAuthed('/aggregate?scope=item&service=test&kind=clip&id=h1&days=7&real=1&by_hour=1', OTHER)).json.hours, undefined, 'nor another person');
    });

    await check('views by hour: the last 48 hours zero-filled, oldest first', async () => {
        const now = Date.now();
        const endHour = Math.floor(now / HOUR_MS) * HOUR_MS;
        const out = (await getAuthed('/aggregate?scope=item&service=test&kind=clip&id=h1&days=7&real=1&by_hour=1', SERVICE)).json;
        assert.strictEqual(out.hours.length, 48);
        for (let i = 0; i < out.hours.length; i++) {
            assert.match(out.hours[i].hour, /^\d{4}-\d{2}-\d{2}T\d{2}$/);
            assert.strictEqual(out.hours[i].hour, new Date(endHour - (47 - i) * HOUR_MS).toISOString().slice(0, 13), 'consecutive hours');
        }
        assert.strictEqual(out.hours.filter((h) => h.views > 0).length, 2, 'zero hours are included');
        assert.strictEqual(out.hours.filter((h) => h.views === 0 && h.engaged === 0).length, 46);
    });

    await check('views by hour: bots are excluded', async () => {
        const ua = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
        const r = await post({ events: [ev('test', 'clip', 'h2', 'preview', 2, 'hour_bot_session')] }, { ua });
        assert.deepStrictEqual([r.json.results[0].public, r.json.results[0].counted, r.json.results[0].reason], [true, false, 'bot']);
        const out = (await getAuthed('/aggregate?scope=item&service=test&kind=clip&id=h2&days=7&real=1&by_hour=1', SERVICE)).json;
        assert.strictEqual(out.hours.length, 48);
        assert.ok(out.hours.every((h) => h.views === 0 && h.engaged === 0), 'a bot adds no hour view');
        assert.strictEqual((await countsOf('test', 'clip', 'h2')).views, 1, 'the public count still has it');
    });

    await check('by kind: views split by service and kind, real fields only on real answers', async () => {
        const now = Date.now();
        const maker = 'usr_01JAB2C3D4E5F6G7H8J9K0MNK1';
        await recordAt('test', 'clip', 'k1', 'watch', 5, 'kind_session_a', { now, ip: '10.9.7.1', creator: maker, start: true });
        await recordAt('test', 'clip', 'k2', 'watch', 5, 'kind_session_b', { now, ip: '10.9.7.2', creator: maker, start: true });
        await recordAt('other', 'post', 'k3', 'watch', 5, 'kind_session_c', { now, ip: '10.9.7.3', creator: maker, start: true });
        await recordAt('media', 'vod', 'k4', 'watch', 5, 'kind_session_d', { now, ip: '10.9.7.4', creator: maker, start: true });
        const base = `/aggregate?scope=creator&id=${maker}&days=7&by_kind=1`;
        const real = (await getAuthed(`${base}&real=1`, SERVICE)).json;
        const kinds = Object.fromEntries(real.by_kind.map((r) => [`${r.service}:${r.kind}`, r]));
        assert.deepStrictEqual(Object.keys(kinds).sort(), ['media:vod', 'other:post', 'test:clip']);
        assert.deepStrictEqual([kinds['test:clip'].views, kinds['test:clip'].watched, kinds['test:clip'].people], [2, 2, 2], 'the two clips grouped together');
        assert.strictEqual(kinds['other:post'].views, 1);
        assert.strictEqual(real.by_kind[0].views, 2, 'sorted by views');
        const pub = (await getAuthed(base, SERVICE)).json;
        assert.equal(pub.real, false);
        assert.ok(pub.by_kind.every((r) => r.views >= 1 && r.watched === undefined), 'public by_kind carries views only');
        assert.strictEqual((await get('/aggregate?scope=creator&id=' + maker + '&days=7')).json.by_kind, undefined, 'omitted unless asked');

        // A bare site total is open stats, but by_kind's narrower real fields need a service/admin (or creator) authority.
        const siteQ = '/aggregate?scope=site&days=7&real=1&by_kind=1';
        const anonRes = await get(siteQ);
        const anon = anonRes.json;
        assert.strictEqual(anon.real, true, 'anonymous site totals stay real, unchanged');
        assert.strictEqual(anonRes.headers.get('cache-control'), 'private, no-store', 'a real=1 aggregate is never shared-cached');
        assert.match(anonRes.headers.get('vary') || '', /Authorization/, 'real=1 aggregate varies by Authorization even for an anonymous denial/public fallback');
        assert.ok(anon.totals.watched !== undefined, 'anonymous totals keep real fields');
        assert.ok(anon.by_kind.length && anon.by_kind.every((r) => r.watched === undefined && r.people === undefined), 'anonymous by_kind carries no real fields');
        const otherRes = await getAuthed(siteQ, OTHER);
        const other = otherRes.json;
        assert.ok(other.by_kind.every((r) => r.watched === undefined && r.people === undefined), 'an unrelated viewer gets no by_kind real fields');
        assert.strictEqual(otherRes.headers.get('cache-control'), 'private, no-store', 'an unrelated real=1 answer is never shared-cached');
        assert.match(otherRes.headers.get('vary') || '', /Authorization/, 'even a denied real=1 answer varies by Authorization');
        const svcRes = await getAuthed(siteQ, SERVICE);
        const svc = svcRes.json;
        assert.ok(svc.by_kind.some((r) => typeof r.watched === 'number' && typeof r.people === 'number'), 'a service sees real by_kind fields');
        assert.strictEqual(svcRes.headers.get('cache-control'), 'private, no-store', 'authorized real per-kind response is private');
        assert.match(svcRes.headers.get('vary') || '', /Authorization/, 'authorized response varies by Authorization');
        const adminRes = await getAuthed(siteQ, ADMIN);
        const admin = adminRes.json;
        assert.ok(admin.by_kind.some((r) => typeof r.watched === 'number' && typeof r.people === 'number'), 'an admin sees real by_kind fields');
        assert.strictEqual(adminRes.headers.get('cache-control'), 'private, no-store', 'admin real per-kind response is private');
    });

    await check('new vs returning people at item scope, and the under-5 floor', async () => {
        const now = Date.now();
        const old = now - 10 * 86_400_000;
        let ip = 1;
        for (const s of ['item_session_n1', 'item_session_n2', 'item_session_n3', 'item_session_n4']) {
            await recordAt('test', 'clip', 'p_item', 'watch', 5, s, { now, ip: `10.9.1.${ip++}` });
        }
        for (const s of ['item_session_r1', 'item_session_r2']) {
            await recordAt('test', 'clip', 'p_item', 'watch', 5, s, { now: old, ip: `10.9.1.${ip++}` });
            await recordAt('test', 'clip', 'p_item', 'watch', 5, s, { now, ip: `10.9.1.${ip++}` });
        }
        const q = '/aggregate?scope=item&service=test&kind=clip&id=p_item&days=7&real=1&people=1';
        const out = (await getAuthed(q, SERVICE)).json;
        assert.deepStrictEqual(out.people, { total: 6, new: 4, returning: 2 });
        assert.ok(!JSON.stringify(out.people).includes('item_'), 'never actor ids, only counts');
        assert.strictEqual((await get(q.replace('&real=1', ''))).json.people, undefined, 'never public');
        for (const s of ['small_session_1', 'small_session_2', 'small_session_3', 'small_session_4']) {
            await recordAt('test', 'clip', 'p_small', 'watch', 5, s, { now, ip: `10.9.2.${ip++}` });
        }
        const small = (await getAuthed('/aggregate?scope=item&service=test&kind=clip&id=p_small&days=7&real=1&people=1', SERVICE)).json;
        assert.deepStrictEqual(small.people, { total: 4, hidden: true }, 'below 5 people the split is hidden');
    });

    await check('new vs returning people at creator scope, grouped by actor across their items', async () => {
        const now = Date.now();
        const old = now - 10 * 86_400_000;
        const creator = 'usr_creator_hours_test';
        const at = async (item, session, when, ip) => recordAt('test', 'clip', item, 'watch', 5, session, { now: when, ip, creator });
        await at('creator_c1', 'creator_r1', old, '10.9.3.1');
        await at('creator_c1', 'creator_r1', now, '10.9.3.2');
        await at('creator_c1', 'creator_r2', old, '10.9.3.3');
        await at('creator_c2', 'creator_r2', now, '10.9.3.4');
        await at('creator_c1', 'creator_n1', now, '10.9.3.5');
        await at('creator_c1', 'creator_n2', now, '10.9.3.6');
        await at('creator_c2', 'creator_n2', now, '10.9.3.7');
        await at('creator_c2', 'creator_n3', now, '10.9.3.8');
        await at('creator_c2', 'creator_n4', now, '10.9.3.9');
        const out = (await getAuthed(`/aggregate?scope=creator&id=${creator}&days=7&real=1&people=1`, SERVICE)).json;
        assert.deepStrictEqual(out.people, { total: 6, new: 4, returning: 2 }, 'the same person on two items counts once; earliest first watch decides');
        assert.ok(!JSON.stringify(out.people).includes('creator_'), 'never actor ids, only counts');
    });

    await check('new vs returning people at network scope: every item, service callers only', async () => {
        const now = Date.now();
        const old = now - 10 * 86_400_000;
        const net = async () => (await getAuthed('/aggregate?scope=creator&days=7&real=1&people=1', SERVICE)).json.people;
        const before = await net();
        assert.ok(before && !before.hidden, 'the network total is past the privacy floor');
        await recordAt('test', 'stream', 'net1', 'live', 5, 'network_new_1', { now, ip: '10.9.5.1', start: true });
        await recordAt('other', 'post', 'net2', 'watch', 5, 'network_new_2', { now, ip: '10.9.5.2' });
        await recordAt('test', 'clip', 'net3', 'watch', 5, 'network_returning', { now: old, ip: '10.9.5.3' });
        await recordAt('media', 'vod', 'net4', 'watch', 5, 'network_returning', { now, ip: '10.9.5.4' });
        const after = await net();
        assert.strictEqual(after.total, before.total + 3, 'two new people and one returning person, across three services');
        assert.strictEqual(after.new, before.new + 2);
        assert.strictEqual(after.returning, before.returning + 1, 'first seen ten days ago, back today on another service\'s item: returning, counted once');
        assert.strictEqual((await get('/aggregate?scope=creator&days=7&real=1&people=1')).status, 403, 'network people is a service read, never public');
        assert.strictEqual((await getAuthed('/aggregate?scope=creator&days=7&real=1&people=1', OTHER)).status, 403, 'nor a person\'s');
        assert.strictEqual((await get('/aggregate?scope=site&days=7&people=1')).json.people, undefined, 'site scope does not answer it');
    });

    await check('chat: a post is a chatter, an open-only visit a lurker; a post adds no public view', async () => {
        const now = Date.now();
        const who = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const room = (session, how, seconds, at, ip) => recordAt('chat', 'room', 'room1', how, seconds, session, { now: at, ip, creator: who, start: how === 'open' });
        await room('chat_chatter_1', 'open', 5, now, '10.9.6.2');
        await room('chat_chatter_1', 'chat', 1, now + 1000, '10.9.6.2');
        await room('chat_chatter_1', 'chat', 1, now + 2000, '10.9.6.2');
        for (let i = 1; i <= 4; i++) await room(`chat_lurker_${i}`, 'open', 5, now, `10.9.6.${i}`);
        const item = (await getAuthed('/aggregate?scope=item&service=chat&kind=room&id=room1&days=7&real=1&people=1', SERVICE)).json;
        assert.strictEqual(item.people.total, 5);
        assert.deepStrictEqual(item.people.chat, { chatters: 1, lurkers: 4 }, 'one poster and four open-only visitors');
        const refsQ = (r) => `/counts?refs=${encodeURIComponent(JSON.stringify([r]))}`;
        const real = (await getAuthed(`${refsQ({ service: 'chat', kind: 'room', id: 'room1' })}&real=1`, SERVICE)).json.counts['chat:room:room1'];
        assert.strictEqual(real.real.chats, 1, 'two posts in one visit are one chatter-day');
        assert.strictEqual(real.real.opens, 5, 'the five opens; the posts added no public view or open');
        assert.strictEqual(real.real.engaged, 1, 'the poster engaged at once; open-only visitors stayed under 60 s');
        assert.strictEqual((await get(refsQ({ service: 'chat', kind: 'room', id: 'room1' }))).json.counts['chat:room:room1'].real, undefined, 'chats is a real-only number: no real block publicly');
    });

    await check('chat server audience is a separate rollup and chat rooms stay isolated from site totals', async () => {
        const raw = db.getDb();
        assert.ok(await raw.prepare("SELECT 1 FROM content_view_audience_counts WHERE service = 'chat' AND kind = 'server' AND item_id = 'srv_1'").get(), 'it is recorded in the separate audience rollup');
        assert.ok(await raw.prepare("SELECT 1 FROM content_view_counts WHERE service = 'chat' AND kind = 'server' AND item_id = 'srv_1'").get(), 'new writes dual-write the old table for older Media instances/rollback');
        const before = (await get('/aggregate?scope=site&days=7')).json;
        await post({ events: [ev('chat', 'server', 'srv_audience_only', 'open', 6, 'anon_audience_only', { start: true })] });
        const after = (await get('/aggregate?scope=site&days=7')).json;
        assert.deepStrictEqual(after.totals, before.totals, 'a chat server beacon changes no site totals');
        assert.strictEqual(await raw.prepare("SELECT 1 FROM content_view_milestones WHERE service = 'chat' AND kind = 'server'").get(), undefined, 'nor creates a milestone');
    });

    // Rows that predate migration 0049 (its creator guard did not exist yet): seeded with the guard's bypass.
    const history = (fn) => db.getDb().tx(async () => {
        await db.getDb().prepare("SELECT set_config('ov.views_chat_owner', '1', true)").get();
        await fn(db.getDb());
    });
    // An old Media instance (origin/main before 0049), statement for statement: it decides from an actor window read
    // without a lock (`decision`), upserts the actor row, then bumps counts, days, site days and hours with the
    // browser's creator. Only the SQL an old instance runs; no new-version code.
    const legacyWriter = async (ref, actor, now, decision, { creator = null, seconds = 6 } = {}) => db.getDb().tx(async () => {
        const raw = db.getDb();
        const { pub = false, real = false, newPerson = false } = decision;
        await raw.prepare(`INSERT INTO content_view_actors (service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms,
                    completed_ms, last_seen_ms, watched_seconds, engaged_ms, live, furthest_bucket, chat_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(service, kind, item_id, actor) DO UPDATE SET
                    last_view_ms = COALESCE(excluded.last_view_ms, content_view_actors.last_view_ms),
                    last_public_ms = COALESCE(excluded.last_public_ms, content_view_actors.last_public_ms),
                    people_ms = COALESCE(content_view_actors.people_ms, excluded.people_ms),
                    completed_ms = COALESCE(content_view_actors.completed_ms, excluded.completed_ms),
                    last_seen_ms = excluded.last_seen_ms,
                    watched_seconds = GREATEST(content_view_actors.watched_seconds, excluded.watched_seconds),
                    engaged_ms = COALESCE(content_view_actors.engaged_ms, excluded.engaged_ms),
                    chat_ms = CASE WHEN ? THEN excluded.chat_ms ELSE content_view_actors.chat_ms END,
                    live = CASE WHEN ? THEN true ELSE content_view_actors.live END,
                    furthest_bucket = CASE
                        WHEN excluded.furthest_bucket IS NULL THEN content_view_actors.furthest_bucket
                        WHEN content_view_actors.furthest_bucket IS NULL OR excluded.furthest_bucket > content_view_actors.furthest_bucket
                            THEN excluded.furthest_bucket
                        ELSE content_view_actors.furthest_bucket END`)
            .run(ref.service, ref.kind, ref.id, actor, now, real ? now : null, pub ? now : null, newPerson ? now : null,
                null, now, seconds, null, false, null, null, false, false);
        const COUNTERS = ['views', 'impressions', 'previews', 'opens', 'plays', 'bot_views', 'watched', 'people', 'engaged', 'completed', 'watch_seconds', 'chats'];
        const d = { views: pub ? 1 : 0, opens: pub ? 1 : 0, watched: real ? 1 : 0, people: newPerson ? 1 : 0, watch_seconds: decision.spent || 0 };
        const vals = COUNTERS.map((c) => d[c] || 0);
        const cols = COUNTERS.join(', ');
        const qs = COUNTERS.map(() => '?').join(', ');
        const add = (t) => COUNTERS.map((c) => `${c} = ${t}.${c} + excluded.${c}`).join(', ');
        const dayKey = new Date(now).toISOString().slice(0, 10);
        const hourKey = new Date(now).toISOString().slice(0, 13);
        await raw.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, ${cols}, live_peak) VALUES (?, ?, ?, ?, ?, ${qs}, ?)
                ON CONFLICT(service, kind, item_id) DO UPDATE SET ${add('content_view_counts')}, site = COALESCE(content_view_counts.site, excluded.site),
                    creator_subject = COALESCE(content_view_counts.creator_subject, excluded.creator_subject), updated_at = ov_now()`)
            .run(ref.service, ref.kind, ref.id, 'chat', creator, ...vals, null);
        await raw.prepare(`INSERT INTO content_view_days (service, kind, item_id, day, site, creator_subject, ${cols}, live_peak) VALUES (?, ?, ?, ?, ?, ?, ${qs}, ?)
                ON CONFLICT(service, kind, item_id, day) DO UPDATE SET ${add('content_view_days')}, site = COALESCE(content_view_days.site, excluded.site),
                    creator_subject = COALESCE(content_view_days.creator_subject, excluded.creator_subject)`)
            .run(ref.service, ref.kind, ref.id, dayKey, 'chat', creator, ...vals, null);
        await raw.prepare(`INSERT INTO content_view_site_days (service, kind, item_id, site, day, creator_subject, ${cols}) VALUES (?, ?, ?, ?, ?, ?, ${qs})
                ON CONFLICT(service, kind, item_id, site, day) DO UPDATE SET ${add('content_view_site_days')},
                    creator_subject = COALESCE(content_view_site_days.creator_subject, excluded.creator_subject)`)
            .run(ref.service, ref.kind, ref.id, 'chat', dayKey, creator, ...vals);
        if (real) {
            await raw.prepare(`INSERT INTO content_view_hours (service, kind, item_id, hour, creator_subject, views, engaged) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(service, kind, item_id, hour) DO UPDATE SET views = content_view_hours.views + excluded.views,
                        engaged = content_view_hours.engaged + excluded.engaged,
                        creator_subject = COALESCE(content_view_hours.creator_subject, excluded.creator_subject)`)
                .run(ref.service, ref.kind, ref.id, hourKey, creator, 1, 0);
        }
    });
    const legacyCreator = async (table, kind, id) => {
        const row = await db.getDb().prepare(`SELECT creator_subject FROM ${table} WHERE service = 'chat' AND kind = ? AND item_id = ? ORDER BY 1 LIMIT 1`).get(kind, id);
        return row ? row.creator_subject : undefined;
    };
    const ERASED_SUB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPS';

    await check('staged Chat writes: the owner comes from bindings or stored history, never event data, before activation too', async () => {
        const raw = db.getDb();
        const stage = await raw.prepare('SELECT reads_active FROM content_view_chat_owner_stage WHERE id = 1').get();
        assert.strictEqual(stage.reads_active, false, 'these writes run before Chat activates the trusted reader');
        const beacon = (id, session, creator) => ({ events: [{ ref: { service: 'chat', kind: 'room', id, site: 'chat', creator }, how: 'open', seconds: 6, session, start: true }] });
        // A room Chat already bound: the first beacon names a rival, the binding is stored.
        assert.strictEqual((await postOwnership({ refs: [{ kind: 'room', id: 'w_bound_room', owner: CREATOR_SUB }] }, CHAT)).status, 200);
        await post(beacon('w_bound_room', 'w_bound_s1', RIVAL_SUB));
        for (const table of ['content_view_counts', 'content_view_days', 'content_view_site_days', 'content_view_hours']) {
            assert.strictEqual(await legacyCreator(table, 'room', 'w_bound_room'), CREATOR_SUB, `${table}: a bound room stores its binding, not the beacon's creator`);
        }
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=w_bound_room&real=1', RIVAL)).json.counts.real, undefined, 'the rival gets no real counts');
        assert.strictEqual((await getAuthed('/retention?service=chat&kind=room&id=w_bound_room', RIVAL)).status, 403, 'nor retention');
        assert.ok((await getAuthed('/counts?service=chat&kind=room&id=w_bound_room&real=1', CREATOR)).json.counts.real, 'the bound owner does');
        // An unbound room never seen before: the beacon's creator is not stored at all.
        await post(beacon('w_forged_room', 'w_forged_s1', RIVAL_SUB));
        assert.strictEqual(await legacyCreator('content_view_counts', 'room', 'w_forged_room'), null, 'unverified event data grants no ownership');
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=w_forged_room&real=1', RIVAL)).json.counts.real, undefined);
        // An unbound room with history: a new day row keeps the item's stored attribution, not the beacon's.
        await history(async (h) => {
            await h.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens, watched, people)
                VALUES ('chat', 'room', 'w_hist_room', 'chat', ?, 4, 4, 2, 2)`).run(CREATOR_SUB);
        });
        await post(beacon('w_hist_room', 'w_hist_s1', RIVAL_SUB));
        assert.strictEqual(await legacyCreator('content_view_days', 'room', 'w_hist_room'), CREATOR_SUB, 'a new day row keeps the stored history, not the beacon creator');
        assert.ok((await getAuthed('/counts?service=chat&kind=room&id=w_hist_room&real=1', CREATOR)).json.counts.real, 'historical owner keeps reading before activation');
    });

    await check('a cleared, transferred or erased Chat owner never comes back: in-flight views, old instances, erasure', async () => {
        const raw = db.getDb();
        const beacon = (id, session, creator) => ({ events: [{ ref: { service: 'chat', kind: 'room', id, site: 'chat', creator }, how: 'open', seconds: 6, session, start: true }] });
        // A view in flight when Chat clears the owner: the clearing lands after the view could have read the owner
        // and before its transaction; the view must store the cleared state.
        await postOwnership({ refs: [{ kind: 'room', id: 'w_race_room', owner: CREATOR_SUB }] }, CHAT);
        await post(beacon('w_race_room', 'w_race_s1', CREATOR_SUB));
        assert.strictEqual(await legacyCreator('content_view_counts', 'room', 'w_race_room'), CREATOR_SUB);
        const handle = db.getDb();
        const tx = handle.tx;
        let cleared = false;
        handle.tx = async function (...args) {
            handle.tx = tx;
            await views.setChatOwner('room', 'w_race_room', null);
            cleared = true;
            return tx.apply(handle, args);
        };
        try { await post(beacon('w_race_room', 'w_race_s2', CREATOR_SUB)); } finally { handle.tx = tx; }
        assert.ok(cleared, 'the clearing ran inside the view request');
        for (const table of ['content_view_counts', 'content_view_days', 'content_view_site_days', 'content_view_hours']) {
            assert.strictEqual(await legacyCreator(table, 'room', 'w_race_room'), null, `${table}: an in-flight view does not restore cleared attribution for a rollback`);
        }
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=w_race_room&real=1', CREATOR)).json.counts.real, undefined, 'the cleared owner reads no real counts');
        // An old instance (during the rollout or after a rollback) writes the browser's creator: cleared stays cleared,
        // a transfer stays with the new owner.
        await legacyWriter({ service: 'chat', kind: 'room', id: 'w_race_room' }, 'old_actor_race', Date.now(), { pub: true, real: true, newPerson: true }, { creator: CREATOR_SUB });
        for (const table of ['content_view_counts', 'content_view_days', 'content_view_site_days', 'content_view_hours']) {
            assert.strictEqual(await legacyCreator(table, 'room', 'w_race_room'), null, `${table}: an old-instance write cannot restore cleared attribution`);
        }
        await postOwnership({ refs: [{ kind: 'room', id: 'w_moved_room', owner: CREATOR_SUB }] }, CHAT);
        await postOwnership({ refs: [{ kind: 'room', id: 'w_moved_room', owner: RIVAL_SUB }] }, CHAT);
        await legacyWriter({ service: 'chat', kind: 'room', id: 'w_moved_room' }, 'old_actor_moved', Date.now(), { pub: true, real: true, newPerson: true }, { creator: CREATOR_SUB });
        assert.strictEqual(await legacyCreator('content_view_counts', 'room', 'w_moved_room'), RIVAL_SUB, 'an old-instance write keeps the transferred owner');
        // Erasure: bindings become tombstones and attribution is cleared; neither a new beacon nor an old instance
        // writes the erased person back.
        await postOwnership({ refs: [{ kind: 'room', id: 'w_erase_room', owner: ERASED_SUB }, { kind: 'server', id: 'w_erase_srv', owner: ERASED_SUB }] }, CHAT);
        await post(beacon('w_erase_room', 'w_erase_s1', ERASED_SUB));
        const out = await require('../server/account-data').erase(raw, [ERASED_SUB]);
        assert.strictEqual(out.erased.chat_view_owners, 2, 'both bindings cleared and reported');
        const tomb = await raw.prepare("SELECT COUNT(*) AS n FROM content_view_chat_owners WHERE item_id IN ('w_erase_room', 'w_erase_srv') AND owner_subject IS NULL").get();
        assert.strictEqual(Number(tomb.n), 2, 'erased bindings are tombstones, not missing rows');
        await post(beacon('w_erase_room', 'w_erase_s2', ERASED_SUB));
        await legacyWriter({ service: 'chat', kind: 'room', id: 'w_erase_room' }, 'old_actor_erase', Date.now(), { pub: true, real: true, newPerson: true }, { creator: ERASED_SUB });
        const left = await raw.prepare("SELECT COUNT(*) AS n FROM content_view_counts WHERE service = 'chat' AND creator_subject = ?").get(ERASED_SUB);
        assert.strictEqual(Number(left.n), 0, 'no Chat row names the erased person again');
        for (const table of ['content_view_days', 'content_view_site_days', 'content_view_hours', 'content_view_audience_counts']) {
            const n = await raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE service = 'chat' AND creator_subject = ?`).get(ERASED_SUB);
            assert.strictEqual(Number(n.n), 0, `${table}: no erased attribution`);
        }
    });

    await check('a lifecycle change over 200 refs binds and clears every ref in one request', async () => {
        const raw = db.getDb();
        const refs = [];
        for (let i = 0; i < 450; i++) refs.push({ kind: i % 3 === 0 ? 'channel' : 'room', id: `big_srv/${i}`, owner: CREATOR_SUB });
        refs.push({ kind: 'server', id: 'big_srv', owner: CREATOR_SUB });
        const bound = await postOwnership({ refs }, CHAT);
        assert.strictEqual(bound.status, 200, 'a whole server (451 refs) is accepted');
        assert.strictEqual(bound.json.updated, 451);
        const owned = await raw.prepare("SELECT COUNT(*) AS n FROM content_view_chat_owners WHERE (item_id LIKE 'big_srv/%' OR item_id = 'big_srv') AND owner_subject = ?").get(CREATOR_SUB);
        assert.strictEqual(Number(owned.n), 451, 'every ref is bound');
        const archived = await postOwnership({ refs: refs.map((r) => ({ ...r, owner: null })) }, CHAT);
        assert.strictEqual(archived.status, 200, 'archiving the whole server clears in one request');
        const left = await raw.prepare("SELECT COUNT(*) AS n FROM content_view_chat_owners WHERE (item_id LIKE 'big_srv/%' OR item_id = 'big_srv') AND owner_subject IS NOT NULL").get();
        assert.strictEqual(Number(left.n), 0, 'every ref is cleared');
    });

    await check('staged Chat ownership: historical reads survive before binding, activation switches readers and mirrors rollback columns', async () => {
        const raw = db.getDb();
        const day = new Date().toISOString().slice(0, 10);
        const readCreator = async (table, kind, id) => {
            const row = await raw.prepare(`SELECT creator_subject FROM ${table} WHERE service = 'chat' AND kind = ? AND item_id = ?${table === 'content_view_days' || table === 'content_view_site_days' ? ' LIMIT 1' : ''}`).get(kind, id);
            return row ? row.creator_subject : undefined;
        };
        // The reader switch starts staged off: existing legacy rows and new pre-#942 room writes keep their
        // legitimate lone server-rendered owner attribution, so deploying Media before Chat loses no reads.
        const stage = await raw.prepare('SELECT reads_active FROM content_view_chat_owner_stage WHERE id = 1').get();
        assert.strictEqual(stage && stage.reads_active, false, 'the Chat reader switch starts inactive');
        // room1 got its history (with the creator its page named) before this deploy.
        await history(async (h) => { await h.prepare("UPDATE content_view_counts SET creator_subject = ? WHERE service = 'chat' AND kind = 'room' AND item_id = 'room1'").run(CREATOR_SUB); });
        assert.ok((await getAuthed('/counts?service=chat&kind=room&id=room1&real=1', CREATOR)).json.counts.real, 'legacy owner still reads historical room counts before binding');
        assert.strictEqual((await getAuthed('/retention?service=chat&kind=room&id=room1', CREATOR)).status, 200, 'legacy owner still reads historical retention before binding');
        await post({ events: [{ ref: { service: 'chat', kind: 'room', id: 'forged_room', site: 'chat', creator: RIVAL_SUB }, how: 'open', seconds: 6, session: 'forge_session', start: true }] });
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=forged_room&real=1', RIVAL)).json.counts.real, undefined, 'a new beacon creator is never stored, before activation either');
        // Pre-cutover rows whose creator was supplied by a browser, plus historical server rows from the old path.
        await history(async (h) => {
            await h.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens, watched, people)
                VALUES ('chat', 'room', 'legacy_chat', 'chat', ?, 9, 9, 1, 1)`).run(RIVAL_SUB);
            await h.prepare(`INSERT INTO content_view_days (service, kind, item_id, day, site, creator_subject, views, opens, watched, people)
                VALUES ('chat', 'room', 'legacy_chat', ?, 'chat', ?, 9, 9, 1, 1)`).run(day, RIVAL_SUB);
            await h.prepare(`INSERT INTO content_view_site_days (service, kind, item_id, site, day, creator_subject, views, opens, watched, people)
                VALUES ('chat', 'room', 'legacy_chat', 'chat', ?, ?, 9, 9, 1, 1)`).run(day, RIVAL_SUB);
            await h.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens, watched, people)
                VALUES ('chat', 'server', 'old_srv_pre', 'chat', ?, 3, 3, 1, 1)`).run(RIVAL_SUB);
            await h.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens, watched, people)
                VALUES ('chat', 'server', 'hist_server', 'chat', ?, 2, 2, 1, 1)`).run(RIVAL_SUB);
        });
        assert.ok((await getAuthed('/counts?service=chat&kind=server&id=old_srv_pre&real=1', RIVAL)).json.counts.real, 'historical server audience read keeps legacy owner before activation');
        // Only Chat's service principal may bind trusted ownership; another service and bad subjects are refused.
        assert.strictEqual((await postOwnership({ refs: [{ kind: 'room', id: 'trusted_room', owner: CREATOR_SUB }] }, SERVICE)).status, 403, 'only svc:chat binds ownership');
        assert.strictEqual((await postOwnership({ activate: true }, SERVICE)).status, 403, 'only svc:chat activates the reader switch');
        assert.strictEqual((await postOwnership({ refs: [{ kind: 'room', id: 'trusted_room', owner: 'not-a-subject' }] }, CHAT)).status, 400, 'invalid owner refused');
        // Chat #942 backfill binds legitimate owners; each binding is mirrored into legacy columns for rollback.
        const bound = await postOwnership({ refs: [
            { kind: 'room', id: 'room1', owner: CREATOR_SUB },
            { kind: 'room', id: 'trusted_room', owner: CREATOR_SUB },
            { kind: 'server', id: 'hist_server', owner: CREATOR_SUB },
        ] }, CHAT);
        assert.strictEqual(bound.status, 200);
        assert.strictEqual(bound.json.updated, 3);
        assert.strictEqual(await readCreator('content_view_counts', 'server', 'hist_server'), CREATOR_SUB, 'binding mirrors the trusted owner into legacy counts for rollback');
        // Activate after the complete backfill: trusted table is now the reader; unbound legacy/forged rows lose attribution
        // in both live readers and legacy rollback columns.
        const activated = await postOwnership({ refs: [], activate: true }, CHAT);
        assert.strictEqual(activated.status, 200);
        assert.strictEqual(activated.json.reads_active, true, 'Chat activates the reader switch');
        assert.ok((await getAuthed('/counts?service=chat&kind=room&id=room1&real=1', CREATOR)).json.counts.real, 'bound historical room stays attributed to its legitimate owner');
        assert.ok((await getAuthed('/counts?service=chat&kind=server&id=hist_server&real=1', CREATOR)).json.counts.real, 'bound server row stays attributed after activation');
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=forged_room&real=1', RIVAL)).json.counts.real, undefined, 'unbound browser-supplied room ownership is dropped at activation');
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=legacy_chat&real=1', RIVAL)).json.counts.real, undefined, 'legacy browser-supplied creator does not grant real counts after activation');
        assert.strictEqual((await getAuthed('/retention?service=chat&kind=room&id=legacy_chat', RIVAL)).status, 403, 'nor retention');
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=server&id=old_srv_pre&real=1', RIVAL)).json.counts.real, undefined, 'unbound old server audience row loses attribution at activation');
        const rivalAgg = (await getAuthed(`/aggregate?scope=item&creator=${RIVAL_SUB}&days=7&real=1`, SERVICE)).json;
        assert.ok(!rivalAgg.rows.some((r) => r.id === 'chat:room:legacy_chat' || r.id === 'chat:room:forged_room'), 'nor a legacy/forged Report creator item');
        for (const [table, kind, id] of [['content_view_counts', 'room', 'legacy_chat'], ['content_view_audience_counts', 'server', 'old_srv_pre'], ['content_view_counts', 'room', 'forged_room']]) {
            assert.strictEqual(await readCreator(table, kind, id), null, `${table}: unbound legacy attribution is cleared at activation for rollback`);
        }
        for (const [table, kind, id] of [['content_view_counts', 'room', 'room1'], ['content_view_counts', 'server', 'hist_server'], ['content_view_audience_counts', 'server', 'hist_server']]) {
            assert.strictEqual(await readCreator(table, kind, id), CREATOR_SUB, `${table}: legitimate bound attribution survives activation for rollback`);
        }
        // A new room write with a forged browser creator gets the trusted Chat owner, readable by that owner only.
        await post({ events: [{ ref: { service: 'chat', kind: 'room', id: 'trusted_room', site: 'chat', creator: RIVAL_SUB }, how: 'open', seconds: 6, session: 'trusted_session_1', start: true }] });
        const row = await raw.prepare("SELECT creator_subject FROM content_view_counts WHERE service = 'chat' AND kind = 'room' AND item_id = 'trusted_room'").get();
        assert.strictEqual(row && row.creator_subject, CREATOR_SUB, 'new room write stores the trusted Chat owner, not the forged client creator');
        assert.ok((await getAuthed('/counts?service=chat&kind=room&id=trusted_room&real=1', CREATOR)).json.counts.real, 'trusted owner reads real counts');
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=trusted_room&real=1', RIVAL)).json.counts.real, undefined, 'a different person does not');
        assert.strictEqual((await getAuthed('/retention?service=chat&kind=room&id=trusted_room', CREATOR)).status, 200, 'trusted owner reads retention');
        assert.strictEqual((await getAuthed('/retention?service=chat&kind=room&id=trusted_room', RIVAL)).status, 403, 'a different person does not read retention');
        const ownAgg = (await getAuthed(`/aggregate?scope=item&creator=${CREATOR_SUB}&days=7&real=1`, SERVICE)).json;
        assert.ok(ownAgg.rows.some((r) => r.id === 'chat:room:trusted_room'), 'the trusted owner sees the new room in Report');
        const rivalAfter = (await getAuthed(`/aggregate?scope=item&creator=${RIVAL_SUB}&days=7&real=1`, SERVICE)).json;
        assert.ok(!rivalAfter.rows.some((r) => r.id === 'chat:room:trusted_room'), 'the forged creator still does not');
        assert.ok(!rivalAfter.rows.some((r) => r.id === 'chat:room:legacy_chat'), 'legacy browser-supplied creator still has no Report items');
        // A post-activation write with an unbound client creator is ignored (no attribution).
        await post({ events: [{ ref: { service: 'chat', kind: 'room', id: 'unbound_room', site: 'chat', creator: RIVAL_SUB }, how: 'open', seconds: 6, session: 'unbound_session', start: true }] });
        assert.strictEqual(await readCreator('content_view_counts', 'room', 'unbound_room'), null, 'post-activation new chat writes ignore client creator ownership');
        // Trusted ownership transfer and revocation work end to end and mirror into legacy columns for rollback.
        await postOwnership({ refs: [{ kind: 'room', id: 'trusted_room', owner: RIVAL_SUB }] }, CHAT);
        assert.strictEqual(await readCreator('content_view_counts', 'room', 'trusted_room'), RIVAL_SUB, 'transfer mirrors the new owner into legacy counts for rollback');
        assert.ok((await getAuthed('/counts?service=chat&kind=room&id=trusted_room&real=1', RIVAL)).json.counts.real, 'new trusted owner reads real counts');
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=trusted_room&real=1', CREATOR)).json.counts.real, undefined, 'previous owner loses real counts after transfer');
        assert.strictEqual((await getAuthed('/retention?service=chat&kind=room&id=trusted_room', RIVAL)).status, 200, 'new trusted owner reads retention');
        assert.strictEqual((await getAuthed('/retention?service=chat&kind=room&id=trusted_room', CREATOR)).status, 403, 'previous owner loses retention after transfer');
        const movedAgg = (await getAuthed(`/aggregate?scope=item&creator=${RIVAL_SUB}&days=7&real=1`, SERVICE)).json;
        assert.ok(movedAgg.rows.some((r) => r.id === 'chat:room:trusted_room'), 'Report moves the room to the new owner');
        const oldOwnerAgg = (await getAuthed(`/aggregate?scope=item&creator=${CREATOR_SUB}&days=7&real=1`, SERVICE)).json;
        assert.ok(!oldOwnerAgg.rows.some((r) => r.id === 'chat:room:trusted_room'), 'previous owner no longer has the Report item');
        await postOwnership({ refs: [{ kind: 'room', id: 'trusted_room', owner: null }] }, CHAT);
        assert.strictEqual(await readCreator('content_view_counts', 'room', 'trusted_room'), null, 'revocation clears legacy counts for rollback');
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=room&id=trusted_room&real=1', RIVAL)).json.counts.real, undefined, 'clearing ownership revokes real counts');
        assert.strictEqual((await getAuthed('/retention?service=chat&kind=room&id=trusted_room', RIVAL)).status, 403, 'clearing ownership revokes retention');
        const clearedAgg = (await getAuthed(`/aggregate?scope=item&creator=${RIVAL_SUB}&days=7&real=1`, SERVICE)).json;
        assert.ok(!clearedAgg.rows.some((r) => r.id === 'chat:room:trusted_room'), 'clearing ownership leaves no creator attribution');
        await postOwnership({ refs: [{ kind: 'server', id: 'owned_srv', owner: CREATOR_SUB }, { kind: 'channel', id: 'owned_chan', owner: CREATOR_SUB }] }, CHAT);
        await post({ events: [ev('chat', 'server', 'owned_srv', 'open', 6, 'owned_srv_s1', { start: true }), ev('chat', 'channel', 'owned_chan', 'open', 6, 'owned_chan_s1', { start: true })] });
        assert.ok((await getAuthed('/counts?service=chat&kind=server&id=owned_srv&real=1', CREATOR)).json.counts.real, 'trusted owner reads server audience counts');
        assert.ok((await getAuthed('/counts?service=chat&kind=channel&id=owned_chan&real=1', CREATOR)).json.counts.real, 'trusted owner reads channel audience counts');
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=server&id=owned_srv&real=1', RIVAL)).json.counts.real, undefined, 'another person cannot read the server audience');
        await postOwnership({ refs: [{ kind: 'server', id: 'owned_srv', owner: null }] }, CHAT);
        assert.strictEqual((await getAuthed('/counts?service=chat&kind=server&id=owned_srv&real=1', CREATOR)).json.counts.real, undefined, 'revoking server ownership removes real audience access');
        assert.ok((await getAuthed('/counts?service=chat&kind=channel&id=owned_chan&real=1', CREATOR)).json.counts.real, 'channel ownership remains independent');
    });

    await check('expand coexistence: old writes mirror into the rollup, new writes dual-write, site totals and rooms stay isolated', async () => {
        const raw = db.getDb();
        const day = new Date().toISOString().slice(0, 10);
        const before = (await get('/aggregate?scope=site&days=7')).json;
        // An older Media instance writes content_view_counts/days/site_days directly after the migration.
        await raw.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens, watched, people)
            VALUES ('chat', 'server', 'old_srv', 'chat', ?, 2, 2, 1, 1)`).run(RIVAL_SUB);
        await raw.prepare(`INSERT INTO content_view_days (service, kind, item_id, day, site, creator_subject, views, opens, watched, people)
            VALUES ('chat', 'server', 'old_srv', ?, 'chat', ?, 2, 2, 1, 1)`).run(day, RIVAL_SUB);
        await raw.prepare(`INSERT INTO content_view_site_days (service, kind, item_id, site, day, creator_subject, views, opens, watched, people)
            VALUES ('chat', 'server', 'old_srv', 'chat', ?, ?, 2, 2, 1, 1)`).run(day, RIVAL_SUB);
        await raw.prepare(`UPDATE content_view_counts SET views = views + 3, opens = opens + 3 WHERE service = 'chat' AND kind = 'server' AND item_id = 'old_srv'`).run();
        await raw.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens)
            VALUES ('chat', 'channel', 'old_chan', 'chat', NULL, 4, 4)`).run();
        // New readers see the old writes in the corresponding server/channel totals.
        const oldSrv = (await getAuthed('/counts?service=chat&kind=server&id=old_srv&real=1', SERVICE)).json.counts;
        assert.deepStrictEqual([oldSrv.views, oldSrv.real.opens], [5, 5], 'old-version server insert+update reaches the new rollup totals');
        const oldChan = (await getAuthed('/counts?service=chat&kind=channel&id=old_chan&real=1', SERVICE)).json.counts;
        assert.deepStrictEqual([oldChan.views, oldChan.real.opens], [4, 4], 'old-version channel writes reach the new rollup totals');
        assert.ok(await raw.prepare("SELECT 1 FROM content_view_counts WHERE service = 'chat' AND kind = 'server' AND item_id = 'old_srv'").get(), 'the old row remains for rollback');
        assert.ok(await raw.prepare("SELECT 1 FROM content_view_days WHERE service = 'chat' AND kind = 'server' AND item_id = 'old_srv'").get(), 'legacy day rows remain for rollback');
        const afterOld = (await get('/aggregate?scope=site&days=7')).json;
        assert.deepStrictEqual(afterOld.totals, before.totals, 'old-version server/channel rows do not inflate the new site totals');
        const serverAgg = (await getAuthed('/aggregate?scope=item&service=chat&kind=server&id=old_srv&days=7&real=1', SERVICE)).json;
        assert.strictEqual(serverAgg.rows.length, 0, 'server/channel stay out of the ordinary day/creator rollups');
        // A new-version audience write advances both the rollup and the old tables (rollback compatibility), not site totals.
        await post({ events: [ev('chat', 'server', 'new_dual', 'open', 6, 'dual_session_1', { start: true })] });
        const aud = await raw.prepare("SELECT views FROM content_view_audience_counts WHERE service = 'chat' AND kind = 'server' AND item_id = 'new_dual'").get();
        const old = await raw.prepare("SELECT views FROM content_view_counts WHERE service = 'chat' AND kind = 'server' AND item_id = 'new_dual'").get();
        assert.strictEqual(aud && aud.views, 1, 'the new rollup gets one view');
        assert.strictEqual(old && old.views, 1, 'the old count row is dual-written once (no trigger double)');
        assert.ok(await raw.prepare("SELECT 1 FROM content_view_actors WHERE service = 'chat' AND kind = 'server' AND item_id = 'new_dual'").get(), 'old actor rows are dual-written for rollback');
        const afterNew = (await get('/aggregate?scope=site&days=7')).json;
        assert.deepStrictEqual(afterNew.totals, afterOld.totals, 'a new server beacon changes no site totals either');
        // A chat:room row stays an ordinary item in the old rollups and site totals when written by the old path.
        await raw.prepare(`INSERT INTO content_view_site_days (service, kind, item_id, site, day, creator_subject, views, opens)
            VALUES ('chat', 'room', 'room_isolated', 'chat', ?, NULL, 7, 7)`).run(day);
        const afterRoom = (await get('/aggregate?scope=site&days=7')).json;
        assert.strictEqual(afterRoom.totals.views, afterNew.totals.views + 7, 'room rows still count in site totals (isolation from audience kinds)');
        assert.ok(!(await raw.prepare("SELECT 1 FROM content_view_audience_counts WHERE service = 'chat' AND item_id = 'room_isolated'").get()), 'rooms never enter the audience rollup');
    });

    await check('mixed old/new writers: migration order, both completion orders, shared pre-count dedup and room isolation', async () => {
        const raw = db.getDb();
        const migration = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0049_chat_audience_rollup.sql'), 'utf8');
        const countTrigger = migration.indexOf('CREATE TRIGGER trg_content_view_audience_counts');
        const actorTrigger = migration.indexOf('CREATE TRIGGER trg_content_view_audience_actors');
        const backfill = migration.indexOf('-- Backfill the audience rollup');
        assert.ok(countTrigger >= 0 && actorTrigger >= 0 && backfill >= 0 && countTrigger < backfill && actorTrigger < backfill,
            'old-write mirror triggers are created before the legacy backfill commits, so no old write falls in between');
        assert.ok(/pg_advisory_xact_lock\(hashtext\('media\.views:'/.test(migration), 'old-write actor trigger takes the shared pre-count advisory lock');
        // Simulate one old-version Media writer (before the rollout) directly on the old tables: its triggers mirror
        // into the audience rollup exactly as an old instance's writes do during coexistence / rollback.
        const oldWriter = async (kind, id, actor, countUpdate) => raw.tx(async () => {
            await raw.prepare(`INSERT INTO content_view_actors (service, kind, item_id, actor, first_ms, last_view_ms, last_public_ms, people_ms, last_seen_ms, watched_seconds)
                    VALUES ('chat', ?, ?, ?, ?, ?, ?, ?, ?, 6)
                    ON CONFLICT(service, kind, item_id, actor) DO UPDATE SET
                        last_view_ms = excluded.last_view_ms, last_public_ms = excluded.last_public_ms,
                        last_seen_ms = excluded.last_seen_ms, watched_seconds = GREATEST(content_view_actors.watched_seconds, excluded.watched_seconds)`)
                .run(kind, id, actor, Date.now(), Date.now(), Date.now(), Date.now(), Date.now());
            if (countUpdate) {
                await raw.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens, watched, people)
                        VALUES ('chat', ?, ?, 'chat', ?, 1, 1, 1, 1)
                        ON CONFLICT(service, kind, item_id) DO UPDATE SET
                            views = content_view_counts.views + 1, opens = content_view_counts.opens + 1,
                            watched = content_view_counts.watched + 1, people = content_view_counts.people + 1`)
                    .run(kind, id, RIVAL_SUB);
            } else {
                await raw.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens, watched, people)
                        VALUES ('chat', ?, ?, 'chat', ?, 1, 1, 1, 1)`).run(kind, id, RIVAL_SUB);
            }
        });
        const bothCounts = async (kind, id) => {
            const aud = await raw.prepare("SELECT views, opens FROM content_view_audience_counts WHERE service = 'chat' AND kind = ? AND item_id = ?").get(kind, id);
            const old = await raw.prepare("SELECT views, opens FROM content_view_counts WHERE service = 'chat' AND kind = ? AND item_id = ?").get(kind, id);
            return { aud: aud && { views: Number(aud.views), opens: Number(aud.opens) }, old: old && { views: Number(old.views), opens: Number(old.opens) } };
        };
        // Completion order 1: old writer commits first, then the new writer.
        const kind1 = 'server', id1 = 'mixed_old_first';
        await oldWriter(kind1, id1, await views._internals.actorHash('session', 'mixed_old_first_session'), false);
        await post({ events: [ev('chat', kind1, id1, 'open', 6, 'mixed_old_first_new', { start: true })] });
        assert.deepStrictEqual(await bothCounts(kind1, id1), { aud: { views: 2, opens: 2 }, old: { views: 2, opens: 2 } }, 'old-then-new writes reach both rollups once each');
        // Completion order 2: new writer commits first, then the old writer.
        const kind2 = 'channel', id2 = 'mixed_new_first';
        await post({ events: [ev('chat', kind2, id2, 'open', 6, 'mixed_new_first_new', { start: true })] });
        await oldWriter(kind2, id2, await views._internals.actorHash('session', 'mixed_new_first_session'), true);
        assert.deepStrictEqual(await bothCounts(kind2, id2), { aud: { views: 2, opens: 2 }, old: { views: 2, opens: 2 } }, 'new-then-old writes reach both rollups once each');
        // Shared pre-count window: an old writer opens the actor, then the new writer sees that committed window and
        // does not count the same open again in either rollup.
        const kind3 = 'server', id3 = 'mixed_dedup';
        const dedupActor = await views._internals.actorHash('session', 'mixed_dedup_session');
        await oldWriter(kind3, id3, dedupActor, false);
        const dedup = await post({ events: [ev('chat', kind3, id3, 'open', 6, 'mixed_dedup_session', { start: true })] });
        assert.strictEqual(dedup.status, 200);
        assert.deepStrictEqual(await bothCounts(kind3, id3), { aud: { views: 1, opens: 1 }, old: { views: 1, opens: 1 } }, 'mixed writers share the actor pre-count window: one open');
        // A room written by the old path stays an ordinary item outside the audience rollup and site totals.
        const beforeRoom = (await get('/aggregate?scope=site&days=7')).json;
        const roomDay = new Date().toISOString().slice(0, 10);
        await raw.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views, opens)
                VALUES ('chat', 'room', 'mixed_room', 'chat', NULL, 5, 5)`).run();
        await raw.prepare(`INSERT INTO content_view_site_days (service, kind, item_id, site, day, creator_subject, views, opens)
                VALUES ('chat', 'room', 'mixed_room', 'chat', ?, NULL, 5, 5)`).run(roomDay);
        const afterRoom = (await get('/aggregate?scope=site&days=7')).json;
        assert.strictEqual(afterRoom.totals.views, beforeRoom.totals.views + 5, 'a room write still reaches site totals (rooms are not audience rollups)');
        assert.strictEqual(await raw.prepare("SELECT 1 FROM content_view_audience_counts WHERE service = 'chat' AND kind = 'room' AND item_id = 'mixed_room'").get(), undefined, 'a room never enters the audience rollup');
    });

    await check('mixed writers: the migration locks in the old writer order and a stale old-instance decision counts once', async () => {
        const raw = db.getDb();
        const migration = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0049_chat_audience_rollup.sql'), 'utf8');
        const firstDdl = migration.search(/^CREATE /m);
        const lockAt = (t) => migration.indexOf(`LOCK TABLE ${t} IN SHARE ROW EXCLUSIVE MODE;`);
        const order = ['content_view_actors', 'content_view_counts', 'content_view_days', 'content_view_site_days', 'content_view_hours', 'content_view_bot_days'].map(lockAt);
        assert.ok(order.every((at) => at >= 0 && at < firstDdl), 'every table the triggers go on is locked before any DDL');
        assert.deepStrictEqual([...order].sort((a, b) => a - b), order, 'in an old writer\'s order: actors first, then counts, days, site days, hours');
        assert.ok(!/DROP TRIGGER/.test(migration), 'no later statement upgrades a lock (DROP TRIGGER takes ACCESS EXCLUSIVE)');
        const both = async (kind, id) => {
            const read = async (table) => {
                const r = await raw.prepare(`SELECT views, opens, watched, people, watch_seconds FROM ${table} WHERE service = 'chat' AND kind = ? AND item_id = ?`).get(kind, id);
                return r && [Number(r.views), Number(r.opens), Number(r.watched), Number(r.people), Number(r.watch_seconds)];
            };
            const day = await raw.prepare("SELECT SUM(views) AS views, SUM(watched) AS watched, SUM(people) AS people FROM content_view_days WHERE service = 'chat' AND kind = ? AND item_id = ?").get(kind, id);
            const hours = await raw.prepare("SELECT SUM(views) AS views FROM content_view_hours WHERE service = 'chat' AND kind = ? AND item_id = ?").get(kind, id);
            return { audience: await read('content_view_audience_counts'), legacy: await read('content_view_counts'),
                days: [Number(day.views), Number(day.watched), Number(day.people)], hours: Number(hours.views) };
        };
        for (const [kind, id] of [['server', 'stale_srv'], ['channel', 'stale_srv/general']]) {
            const session = `stale_${kind}_session`;
            const actor = await views._internals.actorHash('session', session);
            const now = Date.now();
            // The old instance read this actor's window (empty) and decided a public, real, new-person open; before it
            // writes, a new instance records the same open and commits.
            const decided = { pub: true, real: true, newPerson: true, spent: 6 };
            await post({ events: [ev('chat', kind, id, 'open', 6, session, { start: true })] });
            await legacyWriter({ service: 'chat', kind, id }, actor, now, decided);
            assert.deepStrictEqual(await both(kind, id), { audience: [1, 1, 1, 1, 6], legacy: [1, 1, 1, 1, 6], days: [1, 1, 1], hours: 1 },
                `${kind}: new-then-stale-old is one open in both rollups, days and hours`);
            // Its next open after the 30-minute window is a real view again (nothing legitimate is dropped).
            await legacyWriter({ service: 'chat', kind, id }, actor, now + 31 * 60_000, { pub: true, real: true, newPerson: false, spent: 0 });
            const later = await both(kind, id);
            assert.deepStrictEqual([later.audience, later.legacy], [[2, 2, 2, 1, 6], [2, 2, 2, 1, 6]], `${kind}: a later old-instance open still counts once more`);
        }
    });

    await check('mixed-writer-order-and-gap: a suppressed old-instance measurement never moves the accepted window', async () => {
        const raw = db.getDb();
        const MIN = 60_000;
        const day = new Date().toISOString().slice(0, 10);
        const T2 = Date.parse(`${day}T06:00:00.000Z`);   // the newer, accepted measurement (mid-day: no day boundary)
        const totals = async (kind, id) => {
            const read = async (table) => {
                const r = await raw.prepare(`SELECT views, opens, plays, watched, people FROM ${table} WHERE service = 'chat' AND kind = ? AND item_id = ?`).get(kind, id);
                return r && [Number(r.views), Number(r.opens), Number(r.plays), Number(r.watched), Number(r.people)];
            };
            return { audience: await read('content_view_audience_counts'), legacy: await read('content_view_counts') };
        };
        const windowOf = async (kind, id, actor) => {
            const read = async (table) => {
                const r = await raw.prepare(`SELECT last_view_ms, last_public_ms, people_ms, last_seen_ms FROM ${table} WHERE service = 'chat' AND kind = ? AND item_id = ? AND actor = ?`).get(kind, id, actor);
                return r && { view: Number(r.last_view_ms), public: Number(r.last_public_ms), person: Number(r.people_ms), seen: Number(r.last_seen_ms) };
            };
            return { audience: await read('content_view_audience_actors'), legacy: await read('content_view_actors') };
        };
        const same = (w) => ({ audience: w, legacy: w });
        const at = (kind, id, how, session, ms, ip, start = false) => recordAt('chat', kind, id, how, 6, session, { now: ms, ip, start })
            .then((r) => { const o = r.results[0]; return [o.public, o.counted]; });
        for (const kind of ['server', 'channel']) {
            // 1. An older measurement arrives after a newer accepted one (an old instance read the window before the
            //    new writer committed): its counts are dropped and the accepted timestamps stay. The next interval is
            //    measured from them: a continuation within WINDOW_MS of the accepted view counts nothing (it would
            //    count from the older one), an explicit start counts publicly after its gap, the real view once.
            const idA = `gap_${kind}_older`, sA = `gap_${kind}_older_s`, ipA = `10.77.${kind === 'server' ? 1 : 2}.1`;
            const actorA = await views._internals.actorHash('session', sA);
            assert.deepStrictEqual(await at(kind, idA, 'open', sA, T2, ipA, true), [true, true], `${kind}: the newer open is accepted`);
            await legacyWriter({ service: 'chat', kind, id: idA }, actorA, T2 - 10 * MIN, { pub: true, real: true, newPerson: true, spent: 6 });
            assert.deepStrictEqual(await totals(kind, idA), same([1, 1, 0, 1, 1]), `${kind}: the older stale open adds nothing`);
            assert.deepStrictEqual(await windowOf(kind, idA, actorA), same({ view: T2, public: T2, person: T2, seen: T2 }),
                `${kind}: the accepted timestamps stay authoritative in both actor tables`);
            assert.deepStrictEqual(await at(kind, idA, 'watch', sA, T2 + 21 * MIN, ipA), [false, false],
                `${kind}: a continuation 21 min after the accepted view (31 min after the older one) counts nothing`);
            assert.deepStrictEqual(await at(kind, idA, 'watch', sA, T2 + 22 * MIN, ipA, true), [true, false],
                `${kind}: an explicit start after its gap is a public play, not a second real view`);
            assert.deepStrictEqual(await at(kind, idA, 'watch', sA, T2 + 31 * MIN, ipA), [false, true],
                `${kind}: the continuation past WINDOW_MS of the accepted view is the next real view`);
            assert.deepStrictEqual(await at(kind, idA, 'watch', sA, T2 + 32 * MIN, ipA), [false, false], `${kind}: and it is counted once`);
            assert.deepStrictEqual(await totals(kind, idA), same([2, 1, 1, 2, 1]), `${kind}: two public views, two real views, one person`);

            // 2. A newer old-instance measurement whose real view the window drops but whose public open it allows:
            //    the public timestamp moves, the real view timestamp stays at the accepted one.
            const idB = `gap_${kind}_newer`, sB = `gap_${kind}_newer_s`, ipB = `10.77.${kind === 'server' ? 1 : 2}.2`;
            const actorB = await views._internals.actorHash('session', sB);
            assert.deepStrictEqual(await at(kind, idB, 'open', sB, T2, ipB, true), [true, true]);
            await legacyWriter({ service: 'chat', kind, id: idB }, actorB, T2 + 5 * MIN, { pub: true, real: true, newPerson: true, spent: 0 });
            assert.deepStrictEqual(await totals(kind, idB), same([2, 2, 0, 1, 1]), `${kind}: its public open counts, its real view does not`);
            assert.deepStrictEqual(await windowOf(kind, idB, actorB), same({ view: T2, public: T2 + 5 * MIN, person: T2, seen: T2 + 5 * MIN }),
                `${kind}: the dropped real view does not restart the real window`);
            assert.deepStrictEqual(await at(kind, idB, 'open', sB, T2 + 31 * MIN, ipB, true), [true, true],
                `${kind}: 31 min after the accepted view is a real view again (26 min after the dropped one)`);
            assert.deepStrictEqual(await totals(kind, idB), same([3, 3, 0, 2, 1]));

            // 3. A newer old-instance public open inside the accepted open's gap: dropped, and it does not restart the gap.
            const idC = `gap_${kind}_public`, sC = `gap_${kind}_public_s`, ipC = `10.77.${kind === 'server' ? 1 : 2}.3`;
            const actorC = await views._internals.actorHash('session', sC);
            assert.deepStrictEqual(await at(kind, idC, 'open', sC, T2, ipC, true), [true, true]);
            await legacyWriter({ service: 'chat', kind, id: idC }, actorC, T2 + 30_000, { pub: true });
            assert.deepStrictEqual(await totals(kind, idC), same([1, 1, 0, 1, 1]), `${kind}: an open 30 s after the accepted one adds nothing`);
            assert.deepStrictEqual(await windowOf(kind, idC, actorC), same({ view: T2, public: T2, person: T2, seen: T2 + 30_000 }),
                `${kind}: the dropped public open leaves the accepted public timestamp`);
            assert.deepStrictEqual(await at(kind, idC, 'open', sC, T2 + 70_000, ipC, true), [true, false],
                `${kind}: 70 s after the accepted open is the next public open (40 s after the dropped one)`);
            assert.deepStrictEqual(await totals(kind, idC), same([2, 2, 0, 1, 1]));
        }
    });

    await check('two concurrent opens by one viewer count once in server and channel audience totals', async () => {
        for (const [kind, id] of [['server', 'srv_conc'], ['channel', 'chan_conc']]) {
            const evt = { events: [ev('chat', kind, id, 'open', 6, `conc_${kind}_session`, { start: true })] };
            const out = await Promise.all([post(evt), post(evt)]);
            assert.ok(out.every((r) => r.status === 200));
            const counts = (await getAuthed(`/counts?service=chat&kind=${kind}&id=${id}&real=1`, SERVICE)).json.counts;
            assert.strictEqual(counts.views, 1, `${kind}: one public open`);
            assert.strictEqual(counts.real.opens, 1, `${kind}: one real open`);
            assert.strictEqual(counts.real.people, 1, `${kind}: one person`);
        }
    });

    await check('prune clears expired audience actors and legacy login pruning stays intact', async () => {
        const raw = db.getDb();
        await post({ events: [ev('chat', 'server', 'srv_prune', 'open', 6, 'prune_session_1', { start: true })] });
        assert.ok(await raw.prepare("SELECT 1 FROM content_view_audience_actors WHERE service = 'chat' AND kind = 'server' AND item_id = 'srv_prune'").get(), 'audience actor is stored');
        await raw.prepare("UPDATE content_view_audience_actors SET first_ms = ? WHERE service = 'chat' AND kind = 'server' AND item_id = 'srv_prune'").run(Date.now() - 40 * 86_400_000);
        await views.prune(30);
        assert.strictEqual(await raw.prepare("SELECT 1 FROM content_view_audience_actors WHERE service = 'chat' AND kind = 'server' AND item_id = 'srv_prune'").get(), undefined, 'old audience actor history is pruned');
    });

    await check('network profiles: stable subject keys correct all five rollups; legacy handles are never reassigned', async () => {
        const raw = db.getDb();
        const A = 'usr_01JZ0000000000000000000AAA';
        const B = 'usr_01JZ0000000000000000000BBB';
        const C = 'usr_01JZ0000000000000000000CCC';
        const day = new Date().toISOString().slice(0, 10);
        const hour = new Date().toISOString().slice(0, 13);
        const human = (id, session, creator = B) => ({ events: [{ ref: { service: 'network', kind: 'profile', id, site: 'network', creator }, how: 'watch', seconds: 30, of_seconds: 40, session, start: true }] });
        const crawler = async (id, ua) => {
            const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': ua }, body: JSON.stringify({ events: [{ ref: { service: 'network', kind: 'profile', id, site: 'network', creator: B }, how: 'open', seconds: 6, session: `crawl_${id}`, start: true }] }) });
            return res.status;
        };
        const readCreator = async (table, id) => {
            const row = table === 'content_view_bot_days'
                ? await raw.prepare("SELECT creator_subject FROM content_view_bot_days WHERE service = 'network' AND kind = 'profile' AND item_id = ? ORDER BY day DESC LIMIT 1").get(id)
                : table === 'content_view_hours'
                    ? await raw.prepare("SELECT creator_subject FROM content_view_hours WHERE service = 'network' AND kind = 'profile' AND item_id = ? ORDER BY hour DESC LIMIT 1").get(id)
                    : await raw.prepare(`SELECT creator_subject FROM ${table} WHERE service = 'network' AND kind = 'profile' AND item_id = ?${table === 'content_view_days' || table === 'content_view_site_days' ? " ORDER BY day DESC LIMIT 1" : ''}`).get(id);
            return row ? row.creator_subject : undefined;
        };
        // Fresh human and crawler visits: creator is the stable subject key, not the forged client creator.
        await post(human(A, 'profile_fresh_human'));
        assert.strictEqual(await crawler(A, 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 200);
        for (const table of ['content_view_counts', 'content_view_days', 'content_view_site_days', 'content_view_hours', 'content_view_bot_days']) {
            assert.strictEqual(await readCreator(table, A), A, `${table}: fresh stable subject owner, never the client creator`);
        }
        // Historical rows keyed by a stable subject but carrying an old/null/mismatched owner are corrected by writes.
        for (const id of [B, C]) {
            for (const [table, cols, vals] of [
                ['content_view_counts', 'service, kind, item_id, site, creator_subject, views', ['network', 'profile', id, 'network', A, 3]],
                ['content_view_days', 'service, kind, item_id, day, site, creator_subject, views', ['network', 'profile', id, day, 'network', null, 3]],
                ['content_view_site_days', 'service, kind, item_id, site, day, creator_subject, views', ['network', 'profile', id, 'network', day, A, 3]],
                ['content_view_hours', 'service, kind, item_id, hour, creator_subject, views, engaged', ['network', 'profile', id, hour, A, 2, 1]],
                ['content_view_bot_days', 'service, kind, item_id, day, agent, creator_subject, views', ['network', 'profile', id, day, 'OldBot', A, 2]],
            ]) await raw.prepare(`INSERT INTO ${table} (${cols}) VALUES (${vals.map(() => '?').join(', ')})`).run(...vals);
        }
        // Current reads already trust the stable key even before a write corrects the stored row.
        const before = (await getAuthed(`/aggregate?scope=item&service=network&kind=profile&id=${C}&days=7&real=1`, SERVICE)).json.rows[0];
        assert.strictEqual(before.creator, C, 'Report derives a stable-subject profile owner from its item key');
        assert.ok((await getAuthed(`/counts?service=network&kind=profile&id=${C}&real=1`, SERVICE)).json.counts.real, 'real counts answer for a stable subject key');
        assert.strictEqual((await getAuthed(`/retention?service=network&kind=profile&id=${C}`, SERVICE)).status, 200, 'retention reads a stable subject key');
        // Human visit updates counts/days/site_days/hours; crawler visit updates counts/days/site_days/bot_days.
        await post(human(B, 'profile_fix_human'));
        assert.strictEqual(await crawler(B, 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 200);
        for (const table of ['content_view_counts', 'content_view_days', 'content_view_site_days', 'content_view_hours', 'content_view_bot_days']) {
            assert.strictEqual(await readCreator(table, B), B, `${table}: historical mismatched/null owner corrected to the stable subject`);
        }
        const after = await raw.prepare(`SELECT creator_subject FROM content_view_counts WHERE service = 'network' AND kind = 'profile' AND item_id = ?`).get(B);
        assert.strictEqual(after.creator_subject, B);
        // Anonymous bare site totals are aggregate-only: they never disclose the stable subject owner (for example a
        // profile that is no longer public) while authorized site rows and every total stay unchanged.
        const anonSite = (await get('/aggregate?scope=site&id=network&days=7&real=1')).json;
        assert.strictEqual(anonSite.real, true);
        const anonNet = anonSite.rows.find((r) => r.id === 'network');
        assert.ok(anonNet && anonNet.watched >= 1, 'open stats still carry the real totals');
        assert.ok(anonSite.rows.every((r) => r.creator === null), 'anonymous site rows omit creator attribution');
        assert.ok(!/usr_/.test(JSON.stringify(anonSite)), 'anonymous site answer exposes no stable subject');
        const svcSite = (await getAuthed('/aggregate?scope=site&id=network&days=7&real=1', SERVICE)).json;
        const svcNet = svcSite.rows.find((r) => r.id === 'network');
        assert.ok(svcNet && /^usr_/.test(svcNet.creator || ''), 'authorized service site rows keep owner attribution');
        assert.deepStrictEqual(anonNet, { ...svcNet, creator: null }, 'anonymous site row matches the authorized row minus creator');
        assert.deepStrictEqual(anonSite.totals, svcSite.totals, 'anonymous site totals are unchanged');
        const report = (await getAuthed(`/aggregate?scope=item&service=network&kind=profile&id=${B}&days=7&real=1`, SERVICE)).json.rows[0];
        assert.strictEqual(report.creator, B, 'Report shows the corrected stable subject owner');
        // Legacy handle-keyed rows stay untouched: a new write never reassigns them to today's owner.
        await raw.prepare(`INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, views) VALUES ('network', 'profile', 'legacy_handle', 'network', ?, 4)`).run(A);
        await post(human('legacy_handle', 'profile_legacy_human', B));
        const legacy = await raw.prepare("SELECT creator_subject FROM content_view_counts WHERE service = 'network' AND kind = 'profile' AND item_id = 'legacy_handle'").get();
        assert.strictEqual(legacy.creator_subject, A, 'a legacy handle row keeps its historical owner and is not reassigned to the current subject');
        await post(human('not-a-subject', 'profile_bad_id', B));
        const bogus = await raw.prepare("SELECT creator_subject FROM content_view_counts WHERE service = 'network' AND kind = 'profile' AND item_id = 'not-a-subject'").get();
        assert.strictEqual(bogus.creator_subject, null, 'a non-subject profile key gets no creator');
    });

    await check('watching now: live heartbeats inside 90 seconds, distinct people, busiest item named', async () => {
        const raw = db.getDb();
        const now = Date.now();
        await recordAt('test', 'stream', 'n1', 'live', 5, 'now_session_a1', { now, ip: '10.9.4.1', start: true });
        await recordAt('test', 'stream', 'n1', 'live', 5, 'now_session_a2', { now, ip: '10.9.4.2', start: true });
        await recordAt('test', 'stream', 'n1', 'live', 5, 'now_session_stale', { now: now - 120000, ip: '10.9.4.3', start: true });
        await recordAt('test', 'stream', 'n2', 'live', 5, 'now_session_b1', { now, ip: '10.9.4.4', start: true });
        await recordAt('test', 'stream', 'n1', 'watch', 5, 'now_session_watch', { now, ip: '10.9.4.5', start: true });
        // Ordinary traffic from an expired live viewer must not refresh live freshness without a new live heartbeat.
        await recordAt('test', 'stream', 'n1', 'watch', 5, 'now_session_stale', { now, ip: '10.9.4.3', start: true });
        const item = (await getAuthed('/aggregate?scope=item&service=test&kind=stream&id=n1&days=7&real=1&now=1', SERVICE)).json;
        assert.strictEqual(item.totals.live_now, 2, 'two fresh live viewers; the stale heartbeat (even after ordinary traffic) and the VOD watch are not watching live');
        assert.deepStrictEqual(item.live_busiest, { service: 'test', kind: 'stream', item_id: 'n1', live_now: 2 });
        assert.strictEqual((await get('/aggregate?scope=item&service=test&kind=stream&id=n1&days=7&now=1')).json.totals.live_now, undefined, 'a narrower now is never public');
        const site = (await get('/aggregate?scope=site&days=7&now=1')).json;
        assert.ok(site.totals.live_now >= 3, 'the bare site total is public open stats');
        assert.ok(site.live_busiest && site.live_busiest.live_now >= 2, 'and it names the busiest live item, never a person');
        assert.ok(!JSON.stringify(site.live_busiest).includes('now_session'), 'never actor ids, only counts');

        // A viewer who watched for 20 minutes before and reloads starts at 5 s again: a real start renews
        // watching-now even though 5 s is far below their all-time watched_seconds (600).
        const restartedAt = Date.now();
        await recordAt('test', 'stream', 'n_restart', 'live', 600, 'restart_session', { now: restartedAt - 120000, ip: '10.9.4.10', start: true });
        await recordAt('test', 'stream', 'n_restart', 'live', 5, 'restart_session', { now: restartedAt, ip: '10.9.4.10', start: true });
        const restarted = (await getAuthed('/aggregate?scope=item&service=test&kind=stream&id=n_restart&days=7&real=1&now=1', SERVICE)).json;
        assert.strictEqual(restarted.totals.live_now, 1, 'a new play at 5 s renews a viewer with 600 s of past watch time');
        // The baseline follows this page load: a later heartbeat at 20 s renews after an earlier start at 5 s,
        // even when the stored all-time max is 600. Before the fix both the start and the beat were ignored.
        const beatAt = restartedAt - 100000;
        await recordAt('test', 'stream', 'n_renew', 'live', 600, 'renew_session', { now: restartedAt - 120000, ip: '10.9.4.11', start: true });
        await recordAt('test', 'stream', 'n_renew', 'live', 5, 'renew_session', { now: beatAt, ip: '10.9.4.11', start: true });
        await recordAt('test', 'stream', 'n_renew', 'live', 20, 'renew_session', { now: restartedAt - 70000, ip: '10.9.4.11' });
        const renewed = (await getAuthed('/aggregate?scope=item&service=test&kind=stream&id=n_renew&days=7&real=1&now=1', SERVICE)).json;
        assert.strictEqual(renewed.totals.live_now, 1, 'live heartbeat progress renews within the 90 s window');

        const ooo = Date.now();
        await recordAt('test', 'stream', 'n_ooo', 'live', 5, 'ooo_session', { now: ooo, ip: '10.9.4.6', start: true });
        await recordAt('test', 'stream', 'n_ooo', 'live', 6, 'ooo_session', { now: ooo - 5000, ip: '10.9.4.6', start: true });
        const oooRow = await raw.prepare("SELECT last_seen_ms, watched_seconds FROM content_view_actors WHERE service = 'test' AND kind = 'stream' AND item_id = 'n_ooo'").get();
        assert.strictEqual(Number(oooRow.last_seen_ms), ooo, 'a delayed heartbeat cannot pull the newest timestamp back');
        assert.strictEqual(Number(oooRow.watched_seconds), 6, 'newer watched seconds still advance');

        const stall = Date.now();
        await recordAt('test', 'stream', 'n_stall', 'live', 5, 'stall_session', { now: stall, ip: '10.9.4.7', start: true });
        await recordAt('test', 'stream', 'n_stall', 'live', 5, 'stall_session', { now: stall + 15000, ip: '10.9.4.7' });
        const stallRow = await raw.prepare("SELECT last_seen_ms FROM content_view_actors WHERE service = 'test' AND kind = 'stream' AND item_id = 'n_stall'").get();
        assert.strictEqual(Number(stallRow.last_seen_ms), stall, 'a non-progress beat or terminal does not renew watching-now');

        const fut = Date.now();
        await recordAt('test', 'stream', 'future_peak', 'live', 5, 'future_session', { now: fut, ip: '10.9.4.8', start: true });
        await raw.prepare("UPDATE content_view_actors SET last_seen_ms = ? WHERE service = 'test' AND kind = 'stream' AND item_id = 'future_peak'").run(fut + 600000);
        await recordAt('test', 'stream', 'future_peak', 'live', 5, 'fresh_future', { now: fut, ip: '10.9.4.9', start: true });
        const future = (await getAuthed('/aggregate?scope=item&service=test&kind=stream&id=future_peak&days=7&real=1&now=1', SERVICE)).json;
        assert.strictEqual(future.totals.live_now, 1, 'a future-skewed heartbeat is not watching now');
        assert.strictEqual(future.totals.peak_concurrent, 1, 'and cannot bake into the permanent peak');

        // Chat audience refs dual-write the old and the audience actor tables (0049): both follow the same
        // live-heartbeat rule, so a stalled beat renews neither and live progress renews both.
        const aud = Date.now();
        const audStart = await recordAt('chat', 'server', 'live_srv', 'live', 5, 'aud_live_session', { now: aud, ip: '10.9.4.12', start: true });
        assert.ok(!audStart.results[0].reason, `the audience live heartbeat is recorded (${audStart.results[0].reason})`);
        await recordAt('chat', 'server', 'live_srv', 'live', 5, 'aud_live_session', { now: aud + 15000, ip: '10.9.4.12' });
        const audSeen = async () => Promise.all(['content_view_actors', 'content_view_audience_actors'].map(async (t) => {
            const r = await raw.prepare(`SELECT last_seen_ms, live_seconds FROM ${t} WHERE service = 'chat' AND kind = 'server' AND item_id = 'live_srv'`).get();
            return [Number(r.last_seen_ms), Number(r.live_seconds)];
        }));
        assert.deepStrictEqual(await audSeen(), [[aud, 5], [aud, 5]], 'a stalled audience beat renews neither actor table');
        await recordAt('chat', 'server', 'live_srv', 'live', 20, 'aud_live_session', { now: aud + 30000, ip: '10.9.4.12' });
        assert.deepStrictEqual(await audSeen(), [[aud + 30000, 20], [aud + 30000, 20]], 'audience live progress renews both actor tables');
    });

    await check('initial-non-progress: a first live observation without playback or a start is not watching now and raises no peak', async () => {
        const raw = db.getDb();
        const liveNow = async (service, kind, id) => (await getAuthed(`/aggregate?scope=item&service=${service}&kind=${kind}&id=${id}&days=7&real=1&now=1`, SERVICE)).json.totals;
        const t = Date.now() - 60000;   // every beat below lands in the past 90 s (a future beat is never watching now)
        // 1. The very first live heartbeat at 0 s and no confirmed start: a row is born, but nobody is watching yet.
        await recordAt('test', 'stream', 'inp_first', 'live', 0, 'inp_first_s', { now: t, ip: '10.9.5.1' });
        let totals = await liveNow('test', 'stream', 'inp_first');
        assert.strictEqual(totals.live_now, 0, 'no watching-now before real playback');
        assert.strictEqual(totals.peak_concurrent, null, 'and no live peak before real playback');
        const firstRow = await raw.prepare("SELECT live, last_seen_ms FROM content_view_actors WHERE service = 'test' AND kind = 'stream' AND item_id = 'inp_first'").get();
        assert.deepStrictEqual([firstRow.live, firstRow.last_seen_ms], [false, null], 'the born row carries no live freshness');
        // A repeat at 0 s is still no playback.
        await recordAt('test', 'stream', 'inp_first', 'live', 0, 'inp_first_s', { now: t + 15000, ip: '10.9.5.1' });
        totals = await liveNow('test', 'stream', 'inp_first');
        assert.deepStrictEqual([totals.live_now, totals.peak_concurrent], [0, null], 'a non-progress repeat changes nothing');
        // Real playback then counts at once, from its own time.
        await recordAt('test', 'stream', 'inp_first', 'live', 5, 'inp_first_s', { now: t + 30000, ip: '10.9.5.1' });
        totals = await liveNow('test', 'stream', 'inp_first');
        assert.deepStrictEqual([totals.live_now, totals.peak_concurrent], [1, 1], 'the first progress makes the viewer watching now and the peak 1');

        // 2. A fresh non-live row (a VOD watch) followed by a non-progress live beat must not turn into a live viewer.
        await recordAt('test', 'stream', 'inp_watch', 'watch', 5, 'inp_watch_s', { now: t, ip: '10.9.5.2', start: true });
        await recordAt('test', 'stream', 'inp_watch', 'live', 0, 'inp_watch_s', { now: t + 1000, ip: '10.9.5.2' });
        totals = await liveNow('test', 'stream', 'inp_watch');
        assert.deepStrictEqual([totals.live_now, totals.peak_concurrent], [0, null], 'a watch row is not made live by a non-progress beat');

        // 3. A confirmed start is real playback even at 0 s.
        await recordAt('test', 'stream', 'inp_start', 'live', 0, 'inp_start_s', { now: t, ip: '10.9.5.3', start: true });
        totals = await liveNow('test', 'stream', 'inp_start');
        assert.deepStrictEqual([totals.live_now, totals.peak_concurrent], [1, 1], 'a confirmed start counts');

        // 4. Chat audience refs write both actor tables and the audience rollup: the same rule holds in each.
        await recordAt('chat', 'server', 'inp_srv', 'live', 0, 'inp_srv_s', { now: t, ip: '10.9.5.4' });
        for (const table of ['content_view_actors', 'content_view_audience_actors']) {
            const r = await raw.prepare(`SELECT live, last_seen_ms FROM ${table} WHERE service = 'chat' AND kind = 'server' AND item_id = 'inp_srv'`).get();
            assert.deepStrictEqual([r.live, r.last_seen_ms], [false, null], `${table}: no live freshness before real playback`);
        }
        for (const table of ['content_view_counts', 'content_view_audience_counts']) {
            const r = await raw.prepare(`SELECT live_peak FROM ${table} WHERE service = 'chat' AND kind = 'server' AND item_id = 'inp_srv'`).get();
            assert.strictEqual(r ? r.live_peak : null, null, `${table}: no live peak before real playback`);
        }
    });

    await check('anonymous site live summary never names profile activity (stable, legacy or withdrawn)', async () => {
        const now = Date.now();
        let ip = 0;
        const liveProfile = (id, count) => Promise.all(Array.from({ length: count }, (_, i) =>
            recordAt('network', 'profile', id, 'live', 5, `live_profile_${id}_${i}`, { now, ip: `10.9.8.${++ip}`, start: true })));
        const stable = 'usr_01JZ0000000000000000000DDD';
        const legacy = 'legacy_live_profile';
        const withdrawn = 'usr_01JZ0000000000000000000EEE';
        const site = async () => (await get('/aggregate?scope=site&days=7&real=1&now=1')).json;
        const authorized = async () => (await getAuthed('/aggregate?scope=site&days=7&real=1&now=1', SERVICE)).json;
        const baseline = await site();
        const checkHidden = async (id, count, prior = null) => {
            if (prior) await db.run('DELETE FROM content_view_actors WHERE service = ? AND kind = ? AND item_id = ?', ['network', 'profile', prior]);
            await liveProfile(id, count);
            const anon = await site();
            const svc = await authorized();
            assert.deepStrictEqual(anon.totals, svc.totals, 'totals include profile viewers and match the authorized summary');
            assert.deepStrictEqual(svc.live_busiest, { service: 'network', kind: 'profile', item_id: id, live_now: count }, 'authorized attribution keeps the profile item');
            assert.ok(anon.live_busiest && anon.live_busiest.service !== 'network' && anon.live_busiest.kind !== 'profile', 'anonymous summary hides profile activity');
            assert.ok(!JSON.stringify(anon).includes(id), 'the anonymous response never contains the profile identifier');
            assert.ok(!JSON.stringify(anon.live_busiest).includes('usr_'), 'anonymous live summary exposes no stable subject');
        };
        await checkHidden(stable, 4);
        await checkHidden(legacy, 5, stable);
        await checkHidden(withdrawn, 6, legacy);
        const anon = await site();
        assert.deepStrictEqual(anon.live_busiest, baseline.live_busiest, 'ordinary stream summary is unchanged');
        assert.ok(anon.totals.live_now >= baseline.totals.live_now + 6, 'profile viewers still count in the anonymous total');
        const svc = await authorized();
        assert.deepStrictEqual(svc.live_busiest, { service: 'network', kind: 'profile', item_id: withdrawn, live_now: 6 });
    });

    await check('a service with media.views.record records for the person it acted for; without the cap the subject is ignored', async () => {
        const sub = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPZ';
        // The real Community reply payload (media-views.js recordChat): one chat event under the thread ref.
        const asSubject = (id, subject) => ({ ref: { service: 'community', kind: 'thread', id: String(id) }, how: 'chat', seconds: 0, subject });
        let r = await postAuthed({ events: [asSubject(707, sub)] }, RECORDER);
        assert.deepStrictEqual([r.json.results[0].accepted, r.json.results[0].counted, r.json.results[0].engaged], [true, true, true], 'the person counts, engaged, on the service\'s word');
        const real707 = (await realCounts('community', 'thread', '707')).real;
        assert.strictEqual(real707.people, 1, 'one person: the asserted subject');
        assert.strictEqual(real707.engaged, 1);
        r = await postAuthed({ events: [asSubject(707, sub)] }, RECORDER);
        assert.strictEqual(r.json.results[0].counted, false, 'the same subject inside the window is the same actor');
        r = await postAuthed({ events: [asSubject(708, sub)] }, SERVICE);
        assert.strictEqual(r.json.results[0].accepted, false, 'a service without the cap cannot assert a subject');
        assert.ok(!(await realCounts('community', 'thread', '708')).real.people, 'and nobody was counted on item 708');
        r = await postAuthed({ events: [asSubject(709, 'usr_nope')] }, RECORDER);
        assert.deepStrictEqual([r.json.results[0].accepted, r.json.results[0].reason], [false, 'subject'], 'a subject that is not a subject is refused');
        r = await post({ events: [asSubject(710, sub)] });
        assert.strictEqual(r.json.results[0].accepted, false, 'an anonymous caller cannot assert one either');
        // A person's own token: the asserted subject is ignored and the caller counts as themself, so the
        // same subject asserted afterwards by a real recorder is a second person, not a duplicate.
        r = await postAuthed({ events: [asSubject(711, sub)] }, CREATOR);
        assert.strictEqual(r.json.results[0].counted, true, 'the person counts — as themself');
        r = await postAuthed({ events: [asSubject(711, sub)] }, RECORDER);
        assert.strictEqual(r.json.results[0].counted, true, 'the asserted subject was not registered by the person token');
        assert.strictEqual((await realCounts('community', 'thread', '711')).real.people, 2, 'two people on 711: the creator and the subject');
        // A developer-app token is not a first-party service, wildcard or not.
        r = await postAuthed({ events: [asSubject(712, sub)] }, APPRECORDER);
        assert.strictEqual(r.json.results[0].accepted, false, 'an app token holding the cap still cannot assert a subject');
        r = await postAuthed({ events: [asSubject(712, sub)] }, RECORDER);
        assert.strictEqual(r.json.results[0].counted, true, 'the app token registered nobody on 712');
        r = await postAuthed({ events: [asSubject(713, sub)] }, WILDSERVICE);
        assert.strictEqual(r.json.results[0].accepted, false, 'a media.* wildcard does not hold media.views.record exactly');
        r = await postAuthed({ events: [asSubject(713, sub)] }, RECORDER);
        assert.strictEqual(r.json.results[0].counted, true, 'the wildcard service registered nobody on 713');
        // Namespace scope is per event: Community's grant (ns ['community']) asserts nobody on a Live
        // ref, and a live-scoped recorder conversely asserts on Live refs but not Community's (D19 review).
        r = await postAuthed({ events: [{ ref: { service: 'live', kind: 'vod', id: '714' }, how: 'chat', seconds: 0, subject: sub }] }, RECORDER);
        assert.strictEqual(r.json.results[0].accepted, false, 'a community-scoped recorder cannot assert a person on a live ref');
        assert.ok(!(await realCounts('live', 'vod', '714')).real.people, 'and nobody was counted on the live ref');
        r = await postAuthed({ events: [{ ref: { service: 'live', kind: 'vod', id: '715' }, how: 'chat', seconds: 0, subject: sub }] }, LIVERECORDER);
        assert.strictEqual(r.json.results[0].counted, true, 'a live-scoped recorder asserts on its own namespace');
        assert.strictEqual((await realCounts('live', 'vod', '715')).real.people, 1);
        r = await postAuthed({ events: [asSubject(716, sub)] }, LIVERECORDER);
        assert.strictEqual(r.json.results[0].accepted, false, 'nor on a community ref');
    });

    await check('non-service principals can read public views but cannot record or read private counts', async () => {
        const own = ev('community', 'post', 801, 'impression', 1, 'beacon_session_801');
        const foreign = ev('live', 'stream', 802, 'impression', 1, 'beacon_session_802');
        const bot = { ref: { service: 'community', kind: 'post', id: '803' }, how: 'bot', seconds: 1, agent: 'TestBot' };
        for (const [role, token] of [['app', APPRECORDER], ['scoped app', APPSCOPED], ['sandbox', SANDBOX], ['moderator', MOD]]) {
            const r = await postAuthed({ events: [own, foreign, bot] }, token);
            assert.strictEqual(r.status, 200, role);
            assert.deepStrictEqual(r.json.results, Array.from({ length: 3 }, () => ({
                accepted: false, counted: false, engaged: false, public: false, reason: 'principal',
            })), role);
        }
        for (const ref of [own.ref, foreign.ref, bot.ref]) {
            const publicCounts = await countsOf(ref.service, ref.kind, ref.id);
            assert.ok(!publicCounts || publicCounts.views === 0, 'refused batches did not record anything');
        }
        // Public browser beacons and signed-in people retain their existing recording path.
        assert.strictEqual((await post({ events: [own] })).json.results[0].public, true);
        assert.strictEqual((await postAuthed({ events: [foreign] }, CREATOR)).json.results[0].public, true);
        for (const token of [APPRECORDER, APPSCOPED, SANDBOX, MOD]) {
            const c = await getAuthed('/counts?service=community&kind=post&id=801&real=1', token);
            assert.ok(c.json.counts.views >= 1, 'public views are still readable');
            assert.strictEqual(c.json.counts.real, undefined);
            assert.strictEqual(c.headers.get('cache-control'), 'private, no-store');
            assert.match(c.headers.get('vary') || '', /Authorization/);
            const agg = await getAuthed('/aggregate?scope=item&service=community&kind=post&id=801&real=1', token);
            assert.strictEqual(agg.json.real, false);
            assert.strictEqual(agg.json.totals.watched, undefined);
            assert.strictEqual(agg.headers.get('cache-control'), 'private, no-store');
            assert.match(agg.headers.get('vary') || '', /Authorization/);
            const ret = await getAuthed('/retention?service=community&kind=post&id=801', token);
            assert.strictEqual(ret.status, 403);
        }
        assert.ok((await realCounts('community', 'post', '801')).real, 'first-party service still reads real numbers');
    });

    await check('the network-wide creator listing is private and varies by Authorization even without real=1', async () => {
        const listing = '/aggregate?scope=creator&days=7';
        for (const [name, token, status] of [['anonymous', null, 403], ['a person', CREATOR, 403], ['a scoped app', APPSCOPED, 403], ['a moderator', MOD, 403], ['service', SERVICE, 200]]) {
            const r = token ? await getAuthed(listing, token) : await get(listing);
            assert.strictEqual(r.status, status, `${name}: ${status}`);
            assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', `${name}: never a shared cache`);
            assert.match(r.headers.get('vary') || '', /Authorization/, `${name}: varies by Authorization`);
        }
        const before = await get('/aggregate?scope=site&days=7');
        assert.strictEqual(before.headers.get('cache-control'), 'public, max-age=60', 'public open site totals stay shareable');
        const withReal = await get('/aggregate?scope=creator&days=7&real=1', SERVICE);
        assert.strictEqual(withReal.headers.get('cache-control'), 'private, no-store');
        assert.match(withReal.headers.get('vary') || '', /Authorization/);
    });

    await check('privacy: no IP, user agent or raw session id is stored', async () => {
        const raw = db.getDb();
        const rows = [
            ...await raw.prepare('SELECT * FROM content_view_actors').all(),
            ...await raw.prepare('SELECT * FROM content_view_counts').all(),
            ...await raw.prepare('SELECT * FROM content_view_days').all(),
            ...await raw.prepare('SELECT * FROM content_view_site_days').all(),
            ...await raw.prepare('SELECT * FROM content_view_addr_days').all(),
            ...await raw.prepare('SELECT * FROM content_view_hours').all(),
        ];
        const text = JSON.stringify(rows);
        assert.ok(!text.includes('anon_session_101'), 'a raw anonymous session id');
        assert.ok(!text.includes('127.0.0.1'), 'an IP address');
        assert.ok(!text.toLowerCase().includes('googlebot'), 'a user agent');
    });

    server.close();
    await db.close();
    console.log = realLog;
    if (failures) { console.error(`${failures} view check(s) failed`); process.exit(1); }
    console.log('views: ok');
})().catch((error) => { console.error(error); process.exit(1); });
