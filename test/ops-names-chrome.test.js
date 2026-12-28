'use strict';
// Real mounted SSR page with made-up records, no external providers or accounts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const harness = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');
const pages = require('../server/me/pages');
const jobId = 'mjob_FIXTURE_LONG_000000001';
const objectId = 'med_FIXTURE_LONG_000000001';
const hiddenId = 'med_PRIVATE_FIXTURE_000002';
const nativeId = 'med_OTHER_FIXTURE_000003';
const project = 'prj_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const now = '2026-12-27T01:00:00Z';
const report = {
    generated_at: now, scope: 'all', tenants: ['live', project],
    jobs: { by_status: { failed: 2 }, failed: { total: 2, last_7_days: [{ type: 'object.sprite', error_code: 'no_video', count: 2 }],
        recent: [{ id: jobId, object_id: objectId, app_id: 'live', type: 'object.sprite', attempts: 1, max_attempts: 3, error: 'Unfinished ' + objectId, error_code: 'no_video', finished_at: now },
            { id: 'mjob_OTHER_000000002', object_id: hiddenId, app_id: project, type: 'object.remux', attempts: 2, max_attempts: 3, finished_at: now }] } },
    namespaces: [{ app_id: project, namespace: 'app.' + project, quota: { bytes: 1000000, objects: 10 }, usage: { used_bytes: 120, used_objects: 1, reserved_bytes: 0, reserved_objects: 0 } }],
    missing: { note: 'Synthetic', no_good_copy: { total: 1, objects: [{ id: objectId, app_id: 'live', kind: 'vod', size_bytes: 120, legacy_ref: 'live:vod:12345678' }] },
        locations: { missing_or_corrupt: Array.from({length:2},()=>({object_id:objectId,app_id:'live',kind:'vod',provider:'b2',state:'missing',verified_at:now})), by_provider_state: [] }, vods_quarantined: {}, verification: { statuses: {}, last_run: null },
        layout_left: { total: 1, vods: [{ id: 12345678, app_id: 'live', file_size: 120, tries: 2 }] } },
    projection: { unprojected: {}, owner_subject: { missing: 1, by_app: [{ app_id: project, count: 1 }] }, namespace_reservations_seeded: true, note: 'Synthetic' },
    tiering: { note: 'Synthetic', providers: {}, policy: {}, sweep: {}, pending_offload: 0, decisions_24h: {}, vods: {}, objects: [],
        recent_problems: [{ app_id: 'live', vod_id: 12345678, decided_at: now, action: 'promote', outcome: 'failed', error: 'Could not read ' + objectId }],
        native_objects: { gate: { active: false, source: 'fixture' }, policy: { promoteMaxSizeMb: 2, promoteMinSizeMb: 1 },
            r2_copies: { count: 1, bytes: 120 }, eligible_to_promote: 0, decisions_24h: {}, sweep: {},
            oversize_blocked: { count: 1, bytes: 120, by_work: {'object.split':1,'object.remux':0,none:0},
                objects:[{app_id:'live',object_id:nativeId,size_bytes:120,unique_viewers_7d:1,work:{type:'object.split',parts:2,part_bytes:60}}]},
            receipts_24h: { promote:{},demote:{},backoff:{promote:1,demote:0,hours:6,objects:[{app_id:'live',object_id:nativeId,action:'promote',failed_at:now,retry_after:now,error:'fixture '+nativeId}]} },
            origin_7d: { totals:{objects:1,misses:3,bytes:120,usd:0.02},objects:[{app_id:'live',object_id:nativeId,kind:'asset',size_bytes:120,misses:3,bytes:120,usd:0.02}]},
            recent:[{ app_id:'live',object_id:nativeId,decided_at:now,action:'promote',outcome:'failed',reason:'fixture '+nativeId }] } },
};
const labels = { apps: new Map([[project, { name: 'Project <Example>' }]]), objects: new Map([[JSON.stringify(['live',objectId]), 'Recording <Test>'],[JSON.stringify(['live',nativeId]), 'Picture ' + 'longlabel'.repeat(20)]]), vods: new Map([[JSON.stringify(['live','12345678']), 'Recording <Test>']]) };
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('ops-names-chrome: skipped (Chrome unavailable)'); process.exit(0); }
(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-ops-names-'));
    const app = express();
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.get('/me/app.js', (_q, r) => r.type('js').send(pages.CLIENT_SOURCE));
    app.get('/me/ops', (q, r) => {
        const t = BUILTIN_THEMES.find(x => x.name === q.query.theme) || BUILTIN_THEMES[0];
        const vars = deriveTokens(t.variables);
        const html = pages.renderOps({ person: { subject: 'fixture', display_name: 'Fixture person' }, report, canRecompute: false, names: q.query.failed ? null : labels });
        r.type('html').send(html.replace('</head>', '<style>:root{' + Object.entries(vars).filter(x => x[0].startsWith('--')).map(([k,v])=>k+':'+v+'!important').join(';') + '}</style></head>'));
    });
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const browser = await harness.launch({ tmpDir: tmp });
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        for (const width of [390,1280]) for (const theme of ['Paper','Vibe']) for (const failed of [false,true]) {
            const context = await browser.newContext();
            const page = await harness.openPage(browser, context, { width, height: 844, block: ['https://*'] });
            try {
                await page.goto(base + '/me/ops?theme=' + theme + (failed ? '&failed=1' : ''),{maxMs:3500});
                const got = await page.evaluate(`(()=>{const texts=[...document.querySelectorAll('main table')].map(t=>t.innerText).join(' ');const copyTable=[...document.querySelectorAll('main table')].find(t=>t.querySelector('caption').textContent==='Copies recorded missing or corrupt');const copies=[...copyTable.querySelectorAll('tbody tr')];return { texts, width:document.documentElement.scrollWidth, view:innerWidth, markup:!!document.querySelector('main table example,main table test'), copyCount:copies.length, count:copies[0].lastElementChild.innerText };})()`);
                if (process.env.OV_OPS_SHOTS && !failed && ((width === 390 && theme === 'Paper') || (width === 1280 && theme === 'Vibe'))) {
                    await page.evaluate("document.querySelector('#jobs-h').scrollIntoView()");
                    const shot = await page.send('Page.captureScreenshot',{format:'png'});
                    fs.writeFileSync(path.join(process.env.OV_OPS_SHOTS, (process.env.OV_OPS_BEFORE ? 'before' : 'after') + '-' + width + '.png'), Buffer.from(shot.data,'base64'));
                }
                assert.ok(![jobId, objectId, hiddenId, nativeId, project, '12345678'].some(id=>got.texts.includes(id)), 'visible internal id at ' + width + '/' + theme + ': ' + got.texts.slice(0,300));
                assert.ok(got.width <= got.view + 1, 'phone must not overflow: ' + JSON.stringify([got.width,got.view]));
                assert.ok(!got.markup, 'name rendered as markup');
                assert.deepEqual([got.copyCount,got.count],[1,'2'],'indistinguishable copy rows grouped, original count retained');
                assert.ok(got.texts.includes('OpenVibe.Live') && got.texts.includes('1 of 3') && got.texts.includes('2 of 3'));
                assert.ok(failed ? got.texts.includes('a private project') && got.texts.includes('a private file') : got.texts.includes('Project <Example>') && got.texts.includes('Recording <Test>'), 'labels or fallback missing');
                const controls = await page.evaluate(`(()=>{const d=document.querySelector('button[data-copy-id="mjob_FIXTURE_LONG_000000001"]').closest('details');if(!d)return null;const s=d.querySelector('summary');s.focus();return {closed:!d.open,focus:document.activeElement===s,h:s.getBoundingClientRect().height};})()`);
                assert.ok(controls && controls.closed && controls.focus && controls.h >= 44, 'row details accessible to finger and keyboard');
                await page.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,nativeVirtualKeyCode:32});
                await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32,nativeVirtualKeyCode:32});
                await new Promise(r=>setTimeout(r,100));
                const opened = await page.evaluate(`(()=>{const b=document.querySelector('button[data-copy-id="mjob_FIXTURE_LONG_000000001"]'),d=b.closest('details');return {opened:d.open,active:document.activeElement?.tagName,h:b?.getBoundingClientRect().height,id:!!b?.getAttribute('data-copy-id'),width:document.documentElement.scrollWidth,view:innerWidth};})()`);
                assert.ok(opened.opened && opened.h >= 44 && opened.id && opened.width <= opened.view + 1,'keyboard opens details and copy control: '+JSON.stringify(opened));
                const press = await page.evaluate(`(()=>{const b=document.querySelector('button[data-copy-id="mjob_FIXTURE_LONG_000000001"]');b.scrollIntoView({block:'center'});Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.__fixtureCopied=value}}});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,width:r.width};})()`);
                assert.ok(press.width>=44);
                if (width<700) {
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:press.x,y:press.y}]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await page.send('Input.dispatchMouseEvent',{type:'mousePressed',x:press.x,y:press.y,button:'left',clickCount:1});
                    await page.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:press.x,y:press.y,button:'left',clickCount:1});
                }
                await new Promise(r=>setTimeout(r,100));
                assert.deepEqual(await page.evaluate(`[window.__fixtureCopied,document.querySelector('button[data-copy-id="mjob_FIXTURE_LONG_000000001"]').nextElementSibling.textContent]`),[jobId,'Copied.'],'copy uses exact disclosed id');
                console.log('ops names mounted',width,theme,failed?'failed lookup':'named',got.width+'/'+got.view);
            } finally { await page.close(); await context.dispose(); }
        }
    } finally { await browser.close(); server.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
})().catch(e=>{console.error(e);process.exit(1)});
