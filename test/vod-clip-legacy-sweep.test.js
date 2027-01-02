'use strict';
// One-time defensive reconciliation of invented legacy metadata. Uses the migrated local database;
// no media bytes, remote service, account, or delivery is involved.
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const caps = require('../server/vod/vod-clip-caps');
const { syncShareAudience } = require('../server/sharing');
const events = require('../server/events');
const search = require('../server/public/search-documents');
const pictures = require('../server/thumbnails/private-pictures');
const log = { warn() {} };
const key = 'clips.vod_caps_swept';

(async () => {
    await db.initDb();
    global.fetch = async () => { throw Error('No external calls in this metadata fixture'); };
    const raw = db.getDb(), app = 'fixture';
    await db.upsertApp({ app_id: app, api_key: 'fixture-only' });
    const makeVod = async visibility => (await db.createVod({ app_id: app, title: 'Fixture VOD', visibility })).lastInsertRowid;
    const makeClip = async (vod_id, visibility) => {
        const c = (await db.createClip({ app_id: app, vod_id, title: 'Fixture clip', visibility, status: 'ready' })).lastInsertRowid;
        await db.run('INSERT INTO shares(service, kind, resource_id, owner_subject, audience) VALUES (?, ?, ?, ?::jsonb, ?)',
            ['media','clip',String(c),JSON.stringify({type:'user',id:'fixture-owner'}),visibility==='unlisted'?'link':visibility]);
        return c;
    };
    const closed = await makeVod('private'), link = await makeVod('unlisted'), open = await makeVod('public');
    const a = await makeClip(closed,'public'), b = await makeClip(link,'public'), c = await makeClip(open,'public');
    const d = await makeClip(link,'private'), e = await makeClip(null,'public');
    const synced = [], renamed = [];
    let recorded = 0, kicks = 0;
    search.syncNow = async (kind, ids) => { assert.equal(raw.inTransaction(),false); synced.push([kind, ...ids]); };
    pictures.rename = async (kind, id) => { renamed.push([kind,id]); };
    events.recordObjectChanges = async () => { assert.equal(raw.inTransaction(),true); recorded++; };
    events.kick = () => { kicks++; };
    const sharing = { syncAudience: (kind,id,vis) => syncShareAudience(raw,kind,id,vis) };
    const broken = { syncAudience: async (kind,id,vis) => {
        if (id === b) throw new Error('fixture metadata write unavailable');
        return sharing.syncAudience(kind,id,vis);
    }};
    async function state(id) {
        const row = await db.getClipById(id,app);
        const object = await db.get('SELECT visibility FROM media_objects WHERE id = ?', [row.object_id]);
        const share = await db.get('SELECT audience FROM shares WHERE service = ? AND kind = ? AND resource_id = ?', ['media','clip',String(id)]);
        return [row.visibility,object.visibility,share.audience];
    }
    // On an unchanged checkout there is no sweep; the same seeded row remains inconsistent.
    const first = typeof caps.sweep === 'function' ? await caps.sweep({sharing:broken,log}) : null;
    assert.deepEqual(await state(a), ['private','private','private'], 'the legacy metadata is reconciled');
    assert.deepEqual(await state(b), ['public','public','public'], 'a failed change remains intact for retry');
    assert.equal(await db.getSetting(key),null, 'failure cannot mark the reconciliation complete');
    assert.equal(first.checked,2);
    assert.equal(first.failed,1);
    assert.equal(first.capped,1);
    const second = await caps.sweep({sharing,log});
    assert.equal(second.checked,1); assert.equal(second.capped,1); assert.equal(second.failed,0);
    assert.deepEqual(await state(b), ['unlisted','unlisted','link']);
    assert.deepEqual(await state(c), ['public','public','public']);
    assert.deepEqual(await state(d), ['private','private','private']);
    assert.deepEqual(await state(e), ['public','public','public']);
    assert.deepEqual(synced.flatMap(x=>x.slice(1)).sort((x,y)=>x-y), [a,b].sort((x,y)=>x-y));
    assert.deepEqual(renamed, [['clip',a]]);
    assert.equal(recorded,2); assert.equal(kicks,2);
    assert.ok(await db.getSetting(key));
    assert.equal((await caps.sweep({sharing,log})).skipped,true);
    assert.equal(recorded,2);
    console.log('vod-clip-legacy-sweep: local metadata reconciled, retained controls; failed change retried, then skipped');
})().catch(e => { console.error(e); process.exitCode=1; });
