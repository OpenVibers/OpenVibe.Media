'use strict';
// The real /me renderer, mounted with fictional display rows only. Form submissions
// are stopped in the page; this fixture has no withdrawal handler or account backend.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const harness = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');
const pages = require('../server/me/pages');

const person = { subject: 'usr_FIXTURE', display_name: 'Fixture person' };
const rows = [
    { id: 'snd_FIXTURE_1', app_id: 'live', title: 'Example <title>', status: 'active', moments: [{ from_ms: 1000, to_ms: 2500 }] },
    { id: 'snd_FIXTURE_2', app_id: 'live', title: null, visibility: 'private', status: 'active', moments: [{ from_ms: 0, to_ms: 1200 }, { from_ms: 4000, to_ms: 5000 }] },
    { id: 'snd_FIXTURE_3', app_id: 'live', title: 'Former sound', status: 'withdrawn', moments: [] },
];
const fixture = { person, filters: {}, list: { objects: [] }, usage: { note: 'Fixture only', tenants: [] } };
const rendered = opts => pages.renderExplorer({ ...fixture, ...opts });

(async () => {
    // Fail first on the actual printed explorer, before launching Chrome.
    const html = rendered({ sounds: rows, nextSound: 'snd_FIXTURE_NEXT' });
    assert.match(html, /Made from my moments/);
    assert.match(html, /Example &lt;title&gt;/);
    assert.match(rendered({ sounds: [] }), /No sounds made from your moments/);
    assert.match(rendered({ sounds: null }), /Could not load sounds/);
    assert.doesNotMatch(pages.renderSignIn(), /Made from my moments/);
    if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
        console.log('me-made-from-my-moments-chrome: skipped (Chrome unavailable)');
        return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-me-moments-'));
    const app = express();
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.get('/me/app.js', (_q, r) => r.type('js').send(pages.CLIENT_SOURCE));
    app.get('/me', (q, r) => {
        const t = BUILTIN_THEMES.find(x => x.name === q.query.theme) || BUILTIN_THEMES[0];
        const vars = deriveTokens(t.variables);
        const css = Object.entries(vars).filter(x => x[0].startsWith('--')).map(([k,v])=>k+':'+v+'!important').join(';');
        r.type('html').send(html.replace('</head>', '<style>:root{' + css + '}</style></head>'));
    });
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    let browser;
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        browser = await harness.launch({ tmpDir: tmp });
        for (const width of [390, 1280]) for (const theme of ['Paper', 'Vibe']) {
            const context = await browser.newContext();
            const page = await harness.openPage(browser, context, { width, height: 844, block: ['https://*'] });
            try {
                await page.goto(base + '/me?theme=' + theme, { maxMs: 3500 });
                const got = await page.evaluate(`(() => {
                    const section = document.querySelector('#made-from-me');
                    const controls = [...section.querySelectorAll('button, a, label')].map(e => {
                        const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)];
                    });
                    const forms = [...section.querySelectorAll('form')];
                    const first = forms[0];
                    first.querySelector('input[type=checkbox]').focus();
                    document.addEventListener('submit', e => {e.preventDefault(); window.submitted = (window.submitted || 0) + 1;});
                    first.requestSubmit();
                    return {text: section.innerText, width: document.documentElement.scrollWidth,
                        forms: forms.length, controls, focused: document.activeElement === first.querySelector('input[type=checkbox]'),
                        invalid: !first.checkValidity(), submitted: window.submitted || 0,
                        next: section.querySelector('a[rel=next]').getAttribute('href'),
                        titleMarkup: !!section.querySelector('title')};
                })()`);
                assert.equal(got.forms, 2);
                assert.ok(got.text.includes('Example <title>') && got.text.includes('Private sound') && got.text.includes('Taken back'));
                assert.ok(got.width <= width + 1 && !got.titleMarkup);
                assert.ok(got.controls.every(([w,h]) => w >= 44 && h >= 44), JSON.stringify(got.controls));
                assert.ok(got.focused && got.invalid && got.submitted === 0, 'confirmation required before native submission');
                assert.equal(got.next, '/me?sounds_before=snd_FIXTURE_NEXT#made-from-me');
                await page.send('Input.dispatchKeyEvent', {type:'rawKeyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,nativeVirtualKeyCode:32});
                await page.send('Input.dispatchKeyEvent', {type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32,nativeVirtualKeyCode:32});
                const geometry = await page.evaluate(`(() => {
                    const f = document.querySelector('#made-from-me form'), c = f.querySelector('input[type=checkbox]');
                    const b = f.querySelector('button'); b.scrollIntoView({block:'center'});
                    const r = b.getBoundingClientRect();
                    return { checked: c.checked, valid: f.checkValidity(), x: r.x + r.width/2, y: r.y + r.height/2 };
                })()`);
                assert.ok(geometry.checked && geometry.valid, 'native keyboard confirms');
                if (width < 700) {
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:geometry.x,y:geometry.y}]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await page.send('Input.dispatchMouseEvent',{type:'mousePressed',x:geometry.x,y:geometry.y,button:'left',clickCount:1});
                    await page.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:geometry.x,y:geometry.y,button:'left',clickCount:1});
                }
                await new Promise(r => setTimeout(r, 100));
                assert.equal(await page.evaluate('window.submitted || 0'), 1, 'one native submission event, intercepted in fixture');
                console.log('made from my moments mounted', width, theme, got.controls);
            } finally { await page.close(); await context.dispose(); }
        }
    } finally { server.close(); if (browser) await browser.close(); fs.rmSync(tmp, {recursive:true,force:true}); }
})().catch(e=>{console.error(e);process.exitCode=1;});
