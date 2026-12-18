'use strict';

// Synthetic native Media objects, PG/PGlite test stores and loopback-only
// existing handlers. No external service or dedicated route is mounted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-d17-qualified-'));
const dir = (name) => fs.mkdirSync(path.join(scratch, name)) || path.join(scratch, name);
const vodDir = dir('legacy-vods');
const spool = dir('private-recorder-sibling');
const old = new Date('2026-09-01T00:00:00Z');
for (const k of Object.keys(process.env)) if (/^MEDIA_(R2|B2)_|^AWS_/.test(k)) delete process.env[k];
Object.assign(process.env, {
    VOD_PATH:vodDir, MEDIA_DATA_DIR:dir('legacy-data'), CLIPS_PATH:dir('legacy-clips'),
    OBJECTS_PATH:dir('legacy-objects'), THUMBNAILS_PATH:dir('legacy-thumbnails'),
});

const db = require('../server/db/database');
const model = require('../server/objects/model');
const events = require('../server/events');
const account = require('../server/account-data');
const health = require('../server/vod/health-job');
const cleanup = require('../server/vod/recording-cleanup');
const protection = require('../server/broadcasts/legacy-protection');
const { createBroadcastAuthority } = require('../server/broadcasts/authority');
const owner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNA1';
const other = 'usr_01JAB2C3D4E5F6G7H8J9K0MNB2';
const appKey = 'disposable-qualified-source-test-app';
const cred = () => randomBytes(32).toString('hex');
const id = () => 'src_' + randomBytes(16).toString('hex');
const digest = (v) => createHash('sha256').update(v).digest('hex');
const approval = async (r) => r.actor === owner;
const bytes = {sequence:1,fromTick:0,toTick:90000,length:5,timescale:90000,digest:'a'.repeat(64)};
const dbError = (e) => e?.cause?.code || e?.code;

async function main() {
    const raw = db.getDb();
    let now = Date.UTC(2026,11,17,11);
    const opts = { authorize:approval, verifyDurable:async () => true, clock:async () => now };
    const dark = createBroadcastAuthority(opts);
    const live = createBroadcastAuthority({ ...opts, allowDedicatedSources:true });
    let web;
    try {
        await db.upsertApp({app_id:'live',api_key:appKey});
        await events.initWriter();
        const newObject = (subject=owner) => model.createObject({
            app_id:'live',kind:'asset',owner_subject:subject,lifecycle_status:'ready',visibility:'private',
        });
        const newVod = async (liveRow,visibility='private') => Number((await db.createVod({
            app_id:'live',stream_id:liveRow,visibility,title:'Synthetic legacy control',
        })).lastInsertRowid);
        const first = {actor:owner,objectId:await newObject(),sourceKind:'dedicated',sourceId:id(),
            liveStreamId:7710,sourceKey:'synthetic-dedicated-input',fromMs:0,generation:1,visibility:'private',
            key:'fixture-qualified-open',writerToken:cred(),sourceReservation:cred()};
        await assert.rejects(dark.open(first),{status:404});
        const attachedBeforeProvisioning = await db.get("SELECT to_regnamespace('media_recorder_private') AS n");
        assert.equal(attachedBeforeProvisioning.n,null);
        await assert.rejects(live.open(first),{status:503});
        assert.equal(await db.get('SELECT 1 FROM media_broadcasts WHERE object_id=?',[first.objectId]),undefined);

        // OpenVibe.SDK's normal native test role is DML-only in its own
        // schema. Test that install remains compatible without trying to
        // acquire DBA privileges. The full native standalone receipt uses
        // an explicitly disposable fresh database with public schema.
        const { schema } = await db.get('SELECT current_schema() AS schema');
        if (schema !== 'public') {
            console.log('qualified source: standard named-schema fixture remains default-off without private owner provisioning');
            return;
        }

        await raw.exec(fs.readFileSync(path.join(__dirname,'../deploy/sql/qualified-recorder-source-schema.sql'),'utf8'));
        async function source(r, values={}) {
            const binding={...r,...values};
            await db.run(`INSERT INTO media_recorder_private.sources (source_id,object_id,owner_subject,live_stream_id,source_key,
                canonical_visibility,retired) VALUES (?,?,?,?,?,?,?)`,[binding.sourceId,binding.objectId,binding.actor,binding.liveStreamId,
                binding.sourceKey,binding.visibility,binding.retired===true]);
        }
        async function reserve(r, values={}) {
            const binding={...r,...values};
            const expires = new Date(now + 60_000).toISOString();
            if (binding.sourceKind === 'dedicated') {
                await db.run(`INSERT INTO media_recorder_private.reservations (reservation_digest,source_id,expires_at)
                    VALUES (?,?,?)`,[digest(binding.sourceReservation),binding.sourceId,expires]);
            } else {
                await db.run(`INSERT INTO media_broadcast_source_reservations
                    (reservation_digest,object_id,owner_subject,live_stream_id,legacy_vod_id,source_key,visibility,expires_at)
                    VALUES (?,?,?,?,?,?,?,?)`,[digest(binding.sourceReservation),binding.objectId,binding.actor,binding.liveStreamId,
                    binding.vodId,binding.sourceKey,binding.visibility,expires]);
            }
        }
        const checkSource=(sourceId)=>db.get('SELECT * FROM media_recorder_private.sources WHERE source_id=?',[sourceId]);
        const checkReceipt=(r)=>db.get('SELECT * FROM media_recorder_private.reservations WHERE reservation_digest=?',[digest(r.sourceReservation)]);
        const checkPart=(r)=>db.get('SELECT * FROM media_broadcast_parts WHERE part_id=?',[r.part_id]);

        const mismatched={...first,sourceId:id(),sourceReservation:cred()};
        await source(mismatched,{actor:other});
        await reserve(mismatched);
        await assert.rejects(live.open(mismatched),{status:404});
        const retired={...first,sourceId:id(),sourceReservation:cred()};
        await source(retired,{retired:true});
        await reserve(retired);
        await assert.rejects(live.open(retired),{status:404});
        const legacyGuess=await newVod(first.liveStreamId);
        await assert.rejects(live.open({...first,vodId:legacyGuess}),{status:400});
        await assert.rejects(live.open({...first,sourceKind:'legacy-vod'}),{status:400});
        await source(first);
        await reserve({...first,sourceKind:'legacy-vod',sourceId:undefined,vodId:legacyGuess});
        await assert.rejects(live.open(first),{status:404},'a matching legacy receipt never authorizes dedicated storage');
        await reserve(first);
        const failed=createBroadcastAuthority({...opts,allowDedicatedSources:true,async publish(envelope) {
            await events.publish(envelope); throw Error('fixture outbox refused');
        }});
        await assert.rejects(failed.open(first), /fixture outbox refused/);
        assert.equal((await checkSource(first.sourceId)).claimed_at,null);
        assert.equal((await checkReceipt(first)).consumed_at,null);
        const admitted=await live.open(first);
        const row=await checkPart(admitted);
        assert.deepEqual([row.legacy_vod_id,row.dedicated_source_id],[null,first.sourceId]);
        assert.equal(await protection.isProtected(legacyGuess),false,'legacy rows are not protected by colliding Live history');
        assert.equal(Number((await checkSource(first.sourceId)).generation),1);
        assert.ok((await checkReceipt(first)).consumed_at);
        assert.equal((await db.get('SELECT consumed_at FROM media_broadcast_source_reservations WHERE reservation_digest=?',
            [digest(first.sourceReservation)])).consumed_at,null,'dedicated success did not consume the legacy receipt');
        assert.deepEqual(await live.open(first),admitted);
        assert.equal((await live.resolveLiveAlias({actor:owner,liveStreamId:7710})).object_id,first.objectId);
        assert.equal((await db.all('SELECT key FROM media_locations WHERE object_id=?',[first.objectId])).length,0);
        assert.ok((await db.all("SELECT envelope FROM event_outbox WHERE envelope #>> '{payload,object_id}'=?",[first.objectId]))
            .every(({envelope})=>!JSON.stringify(envelope).includes(first.sourceId)));

        const writer={...first,partId:admitted.part_id};
        const stored=await live.append({...writer,fragment:bytes});
        const sealed=await live.seal({...writer,expectedRevision:1,key:'fixture-qualified-seal',sequence:1,manifestDigest:stored.digest});
        const loss=await live.interrupt({...writer,expectedRevision:sealed.revision,key:'fixture-qualified-loss',reason:'restart'});
        const legacyRetry={...first,sourceKind:'legacy-vod',sourceId:undefined,vodId:legacyGuess,
            sourceReservation:cred(),writerToken:cred(),generation:2,fromMs:1200,expectedRevision:loss.revision,key:'fixture-kind-change'};
        await reserve(legacyRetry);
        await assert.rejects(live.resume(legacyRetry),{status:409});
        const renewed={...first,sourceId:id(),sourceReservation:cred(),writerToken:cred(),
            liveStreamId:7711,generation:2,fromMs:1200,expectedRevision:loss.revision,key:'fixture-dedicated-resume'};
        await source(renewed); await reserve(renewed);
        now+=50;
        const second=await live.resume(renewed);
        assert.equal(second.broadcast.object_id,admitted.broadcast.object_id);
        assert.deepEqual([(await checkPart(second)).legacy_vod_id,(await checkPart(second)).dedicated_source_id],[null,renewed.sourceId]);
        const secondWriter={...renewed,partId:second.part_id};
        assert.equal(await live.heartbeat(secondWriter),true);

        // Actual namespace grants are not installed by the provisioner. A
        // disposable PG legacy role can access normal VOD IDs, but not
        // resolve or delete the dedicated relation.
        if (process.env.D17_TEST_PG) {
            await raw.exec(`CREATE ROLE d17_source_legacy_test NOLOGIN;
                GRANT USAGE ON SCHEMA public TO d17_source_legacy_test;
                GRANT SELECT(id), DELETE ON vods TO d17_source_legacy_test`);
            for (const sql of ['SELECT source_id FROM media_recorder_private.sources','DELETE FROM media_recorder_private.sources WHERE false',
                "INSERT INTO media_recorder_private.reservations (reservation_digest,source_id,expires_at) SELECT '', '', clock_timestamp() WHERE false"]) {
                await assert.rejects(raw.tx(async (t)=>{
                    await t.exec('SET LOCAL ROLE d17_source_legacy_test');
                    assert.ok(await t.prepare('SELECT id FROM vods WHERE id=?').get(legacyGuess));
                    await t.exec(sql);
                }),e=>dbError(e)==='42501');
            }
        }

        // Existing boot/admin/tenant/cleanup all work on legacy controls.
        // Same filename in a different spool directory is outside legacy
        // storage. OS permission and dedicated bucket ACL proof is separate.
        const publicJunk=await newVod(first.liveStreamId,'public');
        const tenantControl=await newVod(first.liveStreamId);
        const fixtureName='vod-77191-1758000000000.webm';
        const legacyPath=path.join(vodDir,fixtureName), spoolPath=path.join(spool,fixtureName);
        fs.writeFileSync(legacyPath,'legacy fixture'); fs.writeFileSync(spoolPath,'isolated bytes');
        fs.utimesSync(legacyPath,old,old); fs.utimesSync(spoolPath,old,old);
        await health.start(); health.stop();
        assert.equal(await db.getVodById(publicJunk,'live'),undefined);
        const ex=require('express'), app=ex();
        app.use(ex.json());
        app.use('/api/v1/:app/vods',require('../server/vod/routes'));
        app.use('/api/v1/:app/admin/storage',require('../server/admin/routes'));
        web=app.listen(0,'127.0.0.1'); await once(web,'listening');
        const base='http://127.0.0.1:'+web.address().port;
        const send=(route,ids)=>fetch(base+route,{
            method:'DELETE',redirect:'error',headers:{authorization:'Bearer '+appKey,'content-type':'application/json'},
            ...(ids?{body:JSON.stringify({ids})}:{}),
        });
        const admin=await send('/api/v1/live/admin/storage/vods/bulk',[legacyGuess,renewed.sourceId]);
        assert.equal(admin.status,200,await admin.clone().text());
        assert.equal((await admin.json()).deleted,1);
        assert.equal((await send('/api/v1/live/vods/'+tenantControl)).status,200);
        assert.ok([400,404].includes((await send('/api/v1/live/vods/'+renewed.sourceId)).status));
        assert.equal(await db.getVodById(legacyGuess,'live'),undefined);
        assert.equal(await db.getVodById(tenantControl,'live'),undefined);
        assert.ok((await cleanup.run({graceDays:0})).items.some(x=>x.where==='local'&&x.key===legacyPath));
        assert.equal(fs.existsSync(legacyPath),false);
        assert.equal(fs.readFileSync(spoolPath,'utf8'),'isolated bytes');
        assert.equal((await live.read(first)).object_id,first.objectId);
        assert.ok(await checkSource(first.sourceId));

        // Legacy account erasure MUST revoke the canonical object and D17
        // writes. It must not claim private byte erasure or remove the
        // recorder-owned source through generic storage logic.
        const alreadyDeleted={...first,objectId:await newObject(),sourceId:id(),sourceReservation:cred(),
            writerToken:cred(),liveStreamId:7722,key:'fixture-tombstoned-before-account'};
        await source(alreadyDeleted); await reserve(alreadyDeleted); await live.open(alreadyDeleted);
        const former=await model.softDelete(await model.getObject(alreadyDeleted.objectId),{by:'fixture-ordinary-delete'});
        assert.equal((await db.get('SELECT dedicated_revoked_at FROM media_broadcasts WHERE object_id=?',
            [alreadyDeleted.objectId])).dedicated_revoked_at,null);
        const deletion={source:'network',event_type:'network.account.deleted',payload:{
            subject:owner,deletion_id:'del_01J8Z3Q4R5S6T7V8W9X0Y1Z2G1',
        }};
        let delivered=0;
        const messages={db:raw,async send(){ delivered++; return {ok:true}; }};
        await assert.rejects(account.apply(deletion,messages),/recorder erasure is pending/);
        await assert.rejects(account.apply(deletion,messages),/recorder erasure is pending/);
        assert.equal(delivered,0);
        assert.equal(await model.restore(former),null,'already-tombstoned dedicated objects are also revoked');
        assert.ok((await db.get('SELECT dedicated_revoked_at FROM media_broadcasts WHERE object_id=?',
            [alreadyDeleted.objectId])).dedicated_revoked_at);
        assert.equal(await db.get('SELECT 1 FROM account_data_events WHERE id=?',[deletion.payload.deletion_id]),undefined);
        const removed=await model.getObject(first.objectId);
        assert.equal(removed.lifecycle_status,'deleted');
        assert.equal(await model.purgeOne(removed),false);
        assert.equal(await model.restore(removed),null,'old native restore cannot lift authoritative recorder revocation');
        const fence=await db.get('SELECT dedicated_revoked_at,state FROM media_broadcasts WHERE object_id=?',[first.objectId]);
        assert.ok(fence.dedicated_revoked_at);
        assert.equal(fence.state,'live', 'storage revocation does not imply logical End');
        // Simulate a later stale native projection, not an authorized erase
        // or restore. It still cannot revive the dedicated writer fence.
        await db.run("UPDATE media_objects SET lifecycle_status='ready' WHERE id=?",[first.objectId]);
        assert.equal(await live.read(first).catch(e=>e.status),404);
        assert.equal(await live.heartbeat(secondWriter).catch(e=>e.status),404);
        assert.equal(await live.append({...secondWriter,fragment:bytes}).catch(e=>e.status),404);
        assert.ok(await checkSource(renewed.sourceId));
        assert.equal(fs.readFileSync(spoolPath,'utf8'),'isolated bytes');
        assert.ok(await checkPart(second));
        console.log('PASS qualified source: no legacy VOD dependency; rollback, typed resume, scope/envelope and default-off checks');
        console.log('PASS legacy boot/admin/tenant/cleanup limited to controls; account revoke closes D17, withholds erasure confirmation and preserves private metadata/spool for its authorized eraser');
    } finally {
        if(web?.listening) await new Promise(resolve=>web.close(resolve));
        health.stop();
        events._reset();
        await db.close();
        fs.rmSync(scratch,{recursive:true,force:true});
    }
}

main().catch(err=>{console.error(err.stack||err);process.exitCode=1;});
