'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'pages.js'), 'utf8');
const labels = pages.match(/Watch on OpenVibe\.Live/g) || [];
assert.strictEqual(labels.length, 1, 'Watch on Live is a single next-step card, not a player CTA too');
assert.match(pages, /what: 'Watch on OpenVibe\.Live'[\s\S]*?href: canonical/, 'the card points at the Live canonical');
console.log('ui-notes-targets: pass');
