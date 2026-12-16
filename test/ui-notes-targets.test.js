'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const limits = fs.readFileSync(path.join(__dirname, '..', 'server', 'limits.js'), 'utf8');
assert.match(limits, /Stored bytes \(across your storage namespaces\)/, 'the storage limit names the shared namespace scope');
console.log('ui-notes-targets: Media storage limit wording: passed');
