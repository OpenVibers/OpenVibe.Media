'use strict';
// View milestones (Task 9, 12-16): when a new person makes an item's real people total reach 10, 100, 1,000 or 10,000,
// recordOne queues one views.milestone event for the item's creator in the same transaction and records the item and
// milestone once, ever. Items without a creator get none, and no viewer is named.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-milestones-'));
    const dir = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
    process.env.VOD_PATH = dir('vods');
    process.env.CLIPS_PATH = dir('clips');
    process.env.FILES_PATH = dir('files');
    process.env.OBJECTS_PATH = dir('objects');
    process.env.THUMBNAILS_PATH = dir('thumbnails');
    process.env.MEDIA_PUBLIC_URL = 'https://media.test';
    delete process.env.EVENTS_URL;

    const db = require('../server/db/database');
    await db.initDb();
    const events = require('../server/events');
    const recorded = [];
    let failMilestones = false;
    events.recordView = async (eventType, subject, payload) => {
        if (failMilestones && eventType === 'views.milestone') throw new Error('outbox down');
        recorded.push({ eventType, subject, payload });
        return null;
    };
    const express = require('express');
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(express.json());
    app.use('/api/v1/views', require('../server/views/api'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/views`;
    const CREATOR = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const raw = db.getDb();

    const watch = (id, n, creator = CREATOR) => ({
        events: [{ ref: { service: 'media', kind: 'clip', id: String(id), ...(creator ? { creator } : {}) }, how: 'watch', seconds: 4, start: true, session: `anon_milestones_${id}_${n}` }],
    });
    const post = async (body, ip) => {
        const res = await fetch(base, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(ip ? { 'x-forwarded-for': ip } : {}) },
            body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json().catch(() => null) };
    };
    const ipFor = (id, n) => `198.51.${((Number(id) || 7) % 200) + 1}.${n + 1}`;
    const milestonesFor = (id) => recorded.filter((e) => e.eventType === 'views.milestone' && e.payload.ref.id === String(id));
    const milestoneRows = async (id) => (await raw.prepare('SELECT milestone FROM content_view_milestones WHERE service = ? AND kind = ? AND item_id = ? ORDER BY milestone').all('media', 'clip', String(id))).map((r) => Number(r.milestone));
    const peopleOf = async (id) => Number(((await raw.prepare('SELECT people FROM content_view_counts WHERE service = ? AND kind = ? AND item_id = ?').get('media', 'clip', String(id))) || {}).people || 0);

    let failures = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ok - ${name}`); }
        catch (e) { failures++; console.log(`  FAIL - ${name}: ${e.message}`); }
    };

    await check('a new person crossing 10 queues one views.milestone for the creator, once ever', async () => {
        for (let n = 1; n <= 9; n++) {
            const r = await post(watch('m10', n), ipFor(1, n));
            assert.ok(r.json.results[0].counted, `person ${n} is a real view`);
        }
        assert.strictEqual(await peopleOf('m10'), 9);
        assert.deepStrictEqual(milestonesFor('m10'), []);
        assert.deepStrictEqual(await milestoneRows('m10'), []);
        const tenth = await post(watch('m10', 10), ipFor(1, 10));
        assert.strictEqual(tenth.json.results[0].counted, true);
        assert.strictEqual(await peopleOf('m10'), 10);
        const evs = milestonesFor('m10');
        assert.strictEqual(evs.length, 1);
        const e = evs[0];
        assert.deepStrictEqual(e.subject, { type: 'clip', id: 'm10' });
        assert.deepStrictEqual(e.payload.ref, { service: 'media', kind: 'clip', id: 'm10', site: 'media', creator: CREATOR });
        assert.deepStrictEqual([e.payload.people, e.payload.milestone], [10, 10]);
        assert.match(e.payload.occurred_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
        assert.ok(!('viewer' in e.payload) && !JSON.stringify(e.payload).includes('anon_'), 'no viewer is named');
        assert.deepStrictEqual(await milestoneRows('m10'), [10]);
        for (const n of [11, 12, 13]) await post(watch('m10', n), ipFor(1, n));
        assert.strictEqual(await peopleOf('m10'), 13);
        assert.strictEqual(milestonesFor('m10').length, 1, 'no second event for the same milestone');
        assert.deepStrictEqual(await milestoneRows('m10'), [10]);
    });

    await check('100, 1,000 and 10,000 cross when a new person reaches them', async () => {
        for (const [id, before] of [['m100', 99], ['m1000', 999], ['m10000', 9999]]) {
            await raw.prepare("INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, people) VALUES ('media', 'clip', ?, 'media', ?, ?)").run(String(id), CREATOR, before);
            const r = await post(watch(id, 1), ipFor(String(id).length + before, 1));
            assert.strictEqual(r.json.results[0].counted, true, id);
            const evs = milestonesFor(id);
            assert.strictEqual(evs.length, 1, `${id}: one event`);
            assert.strictEqual(evs[0].payload.milestone, before + 1);
            assert.strictEqual(evs[0].payload.people, before + 1);
            assert.deepStrictEqual(await milestoneRows(id), [before + 1]);
        }
    });

    await check('an item with no creator gets no milestone', async () => {
        for (let n = 1; n <= 10; n++) await post(watch('nocreator', n, null), ipFor(200, n));
        assert.strictEqual(await peopleOf('nocreator'), 10);
        assert.strictEqual(milestonesFor('nocreator').length, 0);
        assert.deepStrictEqual(await milestoneRows('nocreator'), []);
    });

    await check('the milestone row and its event are one transaction, and an existing row means once ever', async () => {
        for (let n = 1; n <= 9; n++) await post(watch('tx10', n), ipFor(10, n));
        failMilestones = true;
        const failed = await post(watch('tx10', 10), ipFor(10, 10));
        failMilestones = false;
        assert.strictEqual(failed.status, 200);
        assert.deepStrictEqual([failed.json.results[0].counted, failed.json.results[0].reason], [false, 'error'], 'the whole change rolled back');
        assert.strictEqual(await peopleOf('tx10'), 9, 'people stays 9');
        assert.deepStrictEqual(await milestoneRows('tx10'), [], 'no milestone row survived');
        assert.strictEqual(milestonesFor('tx10').length, 0, 'no event survived');
        const retried = await post(watch('tx10', 10), ipFor(10, 10));
        assert.strictEqual(retried.json.results[0].counted, true);
        assert.strictEqual(await peopleOf('tx10'), 10);
        assert.deepStrictEqual(await milestoneRows('tx10'), [10]);
        assert.strictEqual(milestonesFor('tx10').length, 1);

        await raw.prepare("INSERT INTO content_view_counts (service, kind, item_id, site, creator_subject, people) VALUES ('media', 'clip', 'seen', 'media', ?, 9)").run(CREATOR);
        await raw.prepare("INSERT INTO content_view_milestones (service, kind, item_id, milestone) VALUES ('media', 'clip', 'seen', 10)").run();
        await post(watch('seen', 1), ipFor(11, 1));
        assert.strictEqual(await peopleOf('seen'), 10);
        assert.strictEqual(milestonesFor('seen').length, 0, 'no second views.milestone for an item and milestone already recorded');
    });

    server.close();
    await db.close();
    if (failures) { console.error(`${failures} milestone check(s) failed`); process.exit(1); }
    console.log('views milestones: ok');
})().catch((err) => { console.error(err); process.exit(1); });
