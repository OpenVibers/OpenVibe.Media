'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'pages.js'), 'utf8');
assert.ok(!/what:\s*'Watch on OpenVibe\.Live'/.test(pages), 'Watch on Live appears only as the player CTA');
console.log('ui-notes-targets: pass');
