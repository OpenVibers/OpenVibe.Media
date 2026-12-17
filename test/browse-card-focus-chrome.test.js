'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const h=require('openvibe-shared/browser-harness');
if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){console.log('browse-card-focus-chrome: skipped');process.exit(0)}
const src=fs.readFileSync(path.join(__dirname,'../server/public/browse.js'),'utf8');
const css=/const BROWSE_CSS = `([\s\S]*?)`;/.exec(src)[1];
(async()=>{const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'media-focus-'));const b=await h.launch({tmpDir:tmp});try{const p=await h.openPage(b,await b.newContext(),{width:900,height:600});const html='<meta name="viewport" content="width=device-width"><style>'+css+'</style><a class="sc-card" href="/x">Card</a>';await p.goto('data:text/html,'+encodeURIComponent(html));const r=await p.evaluate(`(()=>{const a=document.querySelector('.sc-card');a.focus();const s=getComputedStyle(a);return {style:s.outlineStyle,width:s.outlineWidth,color:s.outlineColor,active:document.activeElement===a}})()`);assert.ok(r.active,'card is focused');assert.strictEqual(r.style,'solid');assert.ok(parseFloat(r.width)>=2,'outline '+r.width);console.log(`browse-card-focus-chrome: public S3 card focus ${r.width} ${r.style} ${r.color}`)}finally{await b.close();fs.rmSync(tmp,{recursive:true,force:true})}})().catch(e=>{console.error(e);process.exit(1)});
