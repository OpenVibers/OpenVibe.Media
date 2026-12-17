'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),http=require('http');
const h=require('openvibe-shared/browser-harness');
if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){console.log('browse-card-focus-chrome: skipped');process.exit(0)}
(async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'media-focus-'));
 process.env.MEDIA_PUBLIC_URL='https://media.test'; process.env.MEDIA_PGLITE_DIR=path.join(tmp,'pg');
 const db=require('../server/db/database'); await db.initDb();
 const id='med_focus_fixture_00000000000001'; const key='objects/focus-card.png';
 await db.run(`INSERT INTO media_objects (id, app_id, namespace, kind, lifecycle_status, visibility, mime_type, size_bytes, canonical_provider, canonical_key, created_at) VALUES (?, 'live', 'media', 'asset', 'ready', 'public', 'image/png', 1024, 'b2', ?, ov_now())`,[id,key]);
 await db.run(`INSERT INTO media_locations (object_id, provider, state, key, size_bytes, verified_at) VALUES (?, 'b2', 'present', ?, 1024, ov_now())`,[id,key]);
 const express=require('express'); const app=express(); app.use('/',require('../server/public/routes'));
 const server=await new Promise(r=>{const s=app.listen(0,()=>r(s))}); const base=`http://127.0.0.1:${server.address().port}`;
 const b=await h.launch({tmpDir:tmp}); try{
  const p=await h.openPage(b,await b.newContext(),{width:900,height:600}); await p.goto(base+'/');
  let hit=null;
  for(let i=0;i<20&&!hit;i++){await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
   hit=await p.evaluate(`(()=>{const a=document.activeElement;if(!a||!a.matches('a.sc-card'))return null;const s=getComputedStyle(a);return {style:s.outlineStyle,width:s.outlineWidth,color:s.outlineColor}})()`);}
  assert.ok(hit,'Tab reaches the real public S3 card'); assert.strictEqual(hit.style,'solid'); assert.ok(parseFloat(hit.width)>=2);
  console.log(`browse-card-focus-chrome: real / S3 card focused by Tab, outline ${hit.width} ${hit.style} ${hit.color}`);
 }finally{await b.close();server.close();fs.rmSync(tmp,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exit(1)});
