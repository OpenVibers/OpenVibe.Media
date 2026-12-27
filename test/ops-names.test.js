'use strict';
const assert = require('node:assert/strict');
const express = require('express');
const { ids } = require('openvibe-contracts');
const db = require('../server/db/database');
const model = require('../server/objects/model');
const { namesFor, key } = require('../server/me/ops-names');
const { createMeRoutes } = require('../server/me/routes');

(async () => {
    const owner = 'usr_' + ids.ulid(), stranger = 'usr_' + ids.ulid(), project = 'prj_' + ids.ulid();
    const otherProject = 'prj_' + ids.ulid();
    await db.upsertApp({ app_id: 'live', name: 'OpenVibe.Live', api_key: 'fixture' });
    await db.ensureProjectTenant(project, 'production', 1000);
    await db.ensureProjectTenant(project, 'sandbox', 1000);
    const put = async (app, visibility, subject, label, state = 'ready') => model.createObject({ app_id: app,
        kind: 'file', owner_subject: subject, visibility, lifecycle_status: state, mime_type: 'image/png', size_bytes: 120, metadata: { title: label } });
    const pub = await put('live','public',stranger,'Picture <Example>');
    const priv = await put('live','private',stranger,'Private title must not be shown');
    const mine = await put('live','private',owner,'My picture');
    const deleted = await put('live','private',owner,'Erased title','deleted');
    const proj = await put(project,'public',stranger,'Project object title must not be shown');
    const review = await put('live','public',stranger,'Held title must not be shown');
    await db.run("UPDATE media_objects SET review_status='pending' WHERE id=?", [review]);
    const vod = await db.get("INSERT INTO vods (app_id,title,is_public,visibility) VALUES ('live','Recording <Public>',1,'public') RETURNING id");
    const gone = await db.get("INSERT INTO vods (app_id,title,is_public,visibility) VALUES ('live','Recording now private',0,'private') RETURNING id");
    // A public-looking projection cannot supply a title after the current legacy row is private.
    const projected = await put('live','public',stranger,'Stale projected title');
    await db.run("UPDATE media_objects SET kind='vod',legacy_ref=? WHERE id=?", [model.legacyRef('live','vod',gone.id),projected]);
    await db.run("UPDATE vods SET object_id=? WHERE id=?", [projected,gone.id]);
    const listed = [pub,priv,mine,deleted,proj,review,projected].map(id=>({app_id:id===proj?project:'live',object_id:id}));
    const report = {
        tenants: ['live',project,project+'-sandbox'],
        jobs: { failed: { recent: [...listed, { app_id: project, object_id: pub }, { app_id: 'live', object_id: pub }] } },
        missing: { no_good_copy: { objects: [] }, locations: { missing_or_corrupt: [] }, layout_left:{vods:[{app_id:'live',id:vod.id},{app_id:'live',id:gone.id}]} },
        tiering: { recent_problems: [] },
    };
    let calls = 0, batches = 0, allowed = true;
    const projects = async token => {
        assert.equal(token, 'fixture-person');
        calls++;
        if (!allowed) throw new Error('lookup failed');
        return [{ id: project, name: 'Project <Demo>' }, { id: otherProject, name: 'Unrelated project' }];
    };
    const query = (sql, args) => { batches++; return db.all(sql,args); };
    const names = await namesFor(report,{subject:owner,token:'fixture-person',projects,query});
    assert.equal(calls,1); assert.equal(batches,1,'one deduplicated media batch');
    assert.equal(names.apps.get(project).name,'Project <Demo>');
    assert.equal(names.apps.get(project+'-sandbox').name,'Project <Demo> (sandbox)');
    assert.equal(names.apps.has(otherProject),false);
    assert.equal(names.objects.get(key('live',pub)),'Picture <Example>');
    assert.equal(names.objects.has(key(project,pub)),false,'mismatched tenant not named');
    assert.equal(names.objects.has(key('live',priv)),false);
    assert.equal(names.objects.get(key('live',mine)),'My picture');
    assert.equal(names.objects.get(key('live',deleted)),'a deleted file');
    assert.equal(names.objects.has(key(project,proj)),false);
    assert.equal(names.objects.has(key('live',review)),false);
    assert.equal(names.objects.has(key('live',projected)),false);
    assert.equal(names.vods.get(key('live',vod.id)),'Recording <Public>');
    assert.equal(names.vods.has(key('live',gone.id)),false);
    // A slow project answer cannot repaint a title that became private while it waited.
    allowed = false;
    const delayed = async token => {
        await db.run("UPDATE media_objects SET visibility='private' WHERE id=?", [pub]);
        await db.run("UPDATE vods SET is_public=0,visibility='private' WHERE id=?", [vod.id]);
        return projects(token);
    };
    const next = await namesFor(report,{subject:owner,token:'fixture-person',projects:delayed,query});
    assert.equal(calls,2); assert.equal(batches,2);
    assert.equal(next.apps.size,0); assert.equal(next.objects.has(key('live',pub)),false);
    assert.equal(next.vods.has(key('live',vod.id)),false);
    const failed = await namesFor(report,{subject:owner,token:'fixture-person',projects,query:async()=>{throw Error('fixture db unavailable')}});
    assert.equal(failed.objects.size,0); assert.equal(failed.vods.size,0);

    // Real route: no lookup for an unauthorized person or the unchanged JSON endpoint.
    await db.run("INSERT INTO media_jobs (id,app_id,object_id,job_type,status,error,attempts,max_attempts,finished_at) VALUES ('mjob_FIXTURE_OPS',?,?,'object.sprite','failed','fixture error',1,3,ov_now())",[project,proj]);
    const app = express();
    const auth = { verify: async token => ({ sub: 1, subject_id: owner, username: 'fixture', role: token==='fixture-person'?'admin':'user', aud: ['openvibe.media'] }) };
    const routes = createMeRoutes({auth,opsProjects:projects});
    app.use('/me',routes.pages); app.use('/api/v2/me',routes.api);
    const server = await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    const get = (p,token='fixture-person')=>fetch('http://127.0.0.1:'+server.address().port+p,{headers:{authorization:'Bearer '+token}});
    try {
        const before = calls;
        assert.equal((await get('/me/ops','ordinary-person')).status,403);
        assert.equal(calls,before);
        const json = await get('/api/v2/me/ops');
        assert.equal(json.status,200); assert.equal(calls,before);
        const body = await json.json(); assert.ok(body.jobs.failed.recent.some(j=>j.id==='mjob_FIXTURE_OPS'));
        assert.equal(Object.hasOwn(body,'names'),false);
        allowed=true;
        const named = await get('/me/ops'); const html = await named.text();
        assert.equal(named.status,200); assert.equal(calls,before+1); assert.match(named.headers.get('cache-control'),/no-store/);
        assert.ok(html.includes('Project &lt;Demo&gt;') && html.includes('a private file') && html.includes('data-copy-id="mjob_FIXTURE_OPS"'));
        assert.ok(!html.includes('Project object title must not be shown'));
        allowed=false;
        const unavailable = await get('/me/ops'); const fallback = await unavailable.text();
        assert.equal(unavailable.status,200); assert.equal(calls,before+2);
        assert.ok(fallback.includes('a private project') && !fallback.includes('Project &lt;Demo&gt;'));
    } finally { await new Promise(resolve=>server.close(resolve)); }
    console.log('ops names: one batch each, exact tenant/owner/current visibility, stale/failed fallback, protected route and unchanged JSON');
})().catch(e=>{console.error(e);process.exit(1)});
