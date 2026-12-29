'use strict';
// ADR-024 (WS-E task 1): Media's pages define the default theme's tokens themselves, so they paint with the
// default theme when openvibe.network (the theme loader) is unreachable. The browser check's --network-down
// run found --accent undefined here on 2026-09-26 (the styles used fallbacks, shared components did not).
const assert = require('assert');
(async () => {
    const { baseCss } = require('../server/public/page-frame');
    const { DEFAULT_VARS } = require('openvibe-shared/builtin-themes');

    const css = baseCss();
    for (const k of ['--accent', '--bg-primary', '--text-primary']) {
        assert.ok(DEFAULT_VARS[k], `openvibe-shared has a default ${k}`);
        assert.ok(css.includes(`${k}:${DEFAULT_VARS[k]}`), `the page defines ${k} as the default theme does`);
    }
    assert.ok(!/url\(|;\s*}/.test(css.split('\n').find((l) => l.includes('--accent:')) || ''), 'only plain token values');
    // A filled button is white on the strong accent (AA); white on --accent is 3.7:1 (axe color-contrast on /v/:id).
    assert.ok(/\.btn \{[^}]*background: var\(--accent-strong, #2563eb\); color: var\(--on-accent-strong, #fff\)/.test(css), 'buttons use the strong accent');
    // The watch page's Share is a <button class="btn ghost"> in .actions beside <a class="btn ghost"> links (pages.js):
    // it must take the links' font and pointer, and the row must name the colours Shared's share button reads.
    const buttonBtn = (css.match(/button\.btn \{([^}]*)\}/) || [])[1] || '';
    assert.ok(/font: inherit;/.test(buttonBtn) && /cursor: pointer;/.test(buttonBtn), 'button.btn inherits the font and shows a pointer');
    const actions = (css.match(/\.actions \{([^}]*)\}/) || [])[1] || '';
    for (const k of ['--ov-row-paper', '--ov-row-ink', '--ov-row-line']) {
        assert.ok(new RegExp(`${k}: var\\(--[a-z-]+\\)`).test(actions), `.actions sets ${k} for the Share button`);
    }
    // The index page (browse.js) is composed by page-frame too, so it carries the same tokens.
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'public', 'browse.js'), 'utf8');
    assert.ok(/pageFrame\.page\(/.test(src) && !/<!DOCTYPE/i.test(src), 'browse.js renders through page-frame, not its own document');
    console.log('theme default: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
