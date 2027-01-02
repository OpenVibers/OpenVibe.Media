'use strict';
// Only fabricated sessions, item references and aggregate counts in the
// disposable test database. No application boot or requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-view-lifetime-'));
    process.env.VOD_PATH = tmp;
    process.env.VIEW_HASH_SECRET = 'synthetic-view-lifetime-test';
    delete process.env.EVENTS_URL;
    const db = require('../server/db/database');
    await db.initDb();
    const views = require('../server/views/unified');
    const events = require('../server/events');
    const realRecordView = events.recordView;
    const notices = [];
    events.recordView = async type => { notices.push(type); };
    const now = Date.now();
    const before = now - 31 * 86_400_000;
    const item = { service: 'fixture', kind: 'clip', id: 'first' };
    const other = { ...item, id: 'second' };
    const session = 'fixture_session_one';
    const little = 'fixture_session_two';
    const req = { ip: '192.0.2.1', get: () => '' };
    const watch = async (ref, session, seconds, at) => (await views.record(
        [{ ref, session, how: 'watch', start: true, seconds, of_seconds: 60 }], { req, now: at })
    ).results[0];
    const count = async ref => {
        const { real } = await views.countsFor(ref, { realFor: () => true });
        return [real.people, real.engaged, real.completed, real.watched];
    };
    try {
        assert.equal((await watch(item, session, 60, before)).counted, true);
        assert.equal((await watch(item, little, 3, before)).counted, true);
        assert.equal((await watch(other, session, 60, before)).counted, true);
        assert.deepEqual(await count(item), [2, 1, 1, 2], 'two people, only one stayed and completed');
        assert.deepEqual(await count(other), [1, 1, 1, 1], 'the same session is separate on another item');
        assert.equal(await views.prune(30), 3, 'all three old detailed windows are pruned');
        assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM content_view_actors')).n), 0);
        assert.equal((await watch(item, session, 60, now)).counted, true, 'a later watching session still counts as a real view');
        assert.deepEqual(await count(item), [2, 1, 1, 3], 'the returning person is not new, engaged or completed again');
        assert.equal((await watch(item, little, 60, now)).counted, true);
        assert.deepEqual(await count(item), [2, 2, 2, 4], 'the earlier short viewer can qualify for two new milestones');
        assert.equal((await watch(item, 'fixture_session_three', 60, now)).counted, true);
        assert.deepEqual(await count(item), [3, 3, 3, 5], 'a genuinely new session counts for all three');
        assert.equal((await watch(other, session, 60, now)).counted, true);
        assert.deepEqual(await count(other), [1, 1, 1, 2]);
        assert.equal(notices.filter(type => type === 'media.engaged').length, 4, 'only first engagements are announced');
        // The detailed row is fresh again, as required for the 30-day new/returning definition.
        const actor = await views._internals.actorHash('session', session);
        const detail = await db.get('SELECT first_ms, people_ms FROM content_view_actors WHERE service = ? AND kind = ? AND item_id = ? AND actor = ?', [item.service,item.kind,item.id,actor]);
        assert.deepEqual([Number(detail.first_ms),Number(detail.people_ms)], [now,now]);
        const members = await db.all('SELECT * FROM content_view_lifetime_membership ORDER BY item_id,member_key');
        assert.equal(members.length,4);
        for (const member of members) {
            assert.deepEqual(Object.keys(member).sort(), ['completed','engaged','item_id','kind','member_key','people','service']);
            assert.match(member.member_key,/^[0-9a-f]{64}$/);
            assert.equal(member.member_key.includes(actor),false);
        }
        assert.equal(new Set(members.map(m=>m.member_key)).size,4,'no reused member key across item scopes');
        // A synthetic signed-in actor's qualification from an older writer is captured, too.
        const subject = 'usr_01J0000000000000000000TEST';
        const signedActor = await views._internals.actorHash('person', subject);
        for (const ref of [item,other]) {
            await db.run('INSERT INTO content_view_actors (service,kind,item_id,actor,first_ms,people_ms) VALUES (?,?,?,?,?,?)',
                [ref.service,ref.kind,ref.id,signedActor,now,now]);
        }
        assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM content_view_lifetime_membership')).n),6);
        assert.equal(await views.eraseViewerMembership([subject]),2,'only the fictional actor’s durable markers are removed');
        assert.equal(await views.eraseViewerMembership([subject]),0,'erasure is idempotent');
        assert.deepEqual(await count(item),[3,3,3,5],'erasure does not rewrite anonymous aggregate totals');
        assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM content_view_lifetime_membership')).n),4,'other markers stay');
        // Removal of the aggregate itself retires its item membership, not another item's.
        await db.run('DELETE FROM content_view_counts WHERE service=? AND kind=? AND item_id=?',[other.service,other.kind,other.id]);
        assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM content_view_lifetime_membership')).n),3);
        assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM content_view_lifetime_membership WHERE item_id=?',[other.id])).n),0);
        // The ordinary 30-minute window stays separate from lifetime qualifiers.
        assert.equal((await watch(item, session, 60, now+views.WINDOW_MS-1)).counted,false);
        assert.equal((await watch(item, session, 60, now+views.WINDOW_MS)).counted,true);
        assert.deepEqual(await count(item),[3,3,3,6]);
        // A fictional audience rollup also uses the same membership as its canonical detailed row.
        const room = {service:'chat',kind:'channel',id:'fixture_room'};
        const open = at => views.record([{ref:room,session:'fixture_room_session',how:'open',seconds:60}],{req,now:at});
        assert.equal((await open(before)).results[0].counted,true);
        assert.deepEqual(await count(room),[1,1,0,1]);
        assert.equal(await views.prune(30),1,'canonical prune also removes its audience mirror');
        for (const table of ['content_view_actors','content_view_audience_actors']) {
            assert.equal(Number((await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE item_id=?`,[room.id])).n),0,'detailed audience history expires');
        }
        assert.equal((await open(now)).results[0].counted,true);
        assert.deepEqual(await count(room),[1,1,0,2],'audience lifetime qualifiers stay distinct');
        console.log('views-lifetime-after-prune: ordinary metric counts remain distinct across pruned windows');
    } finally {
        events.recordView = realRecordView;
        fs.rmSync(tmp, { recursive:true, force:true });
        await globalThis.__ovMediaTestDbClose?.();
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
