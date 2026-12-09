'use strict';
// openvibe.media's browse cards end with one action row (UI note #105, Codex 12-08: the Source link's icon drew at its
// default SVG size, a black file shape in a blank band under the title, beside tiny "view · source" links). The icon has
// a size, Open and Source are two pills with no text separator, and on a touch screen they are 44 px tall. Measured with
// this CSS on openvibe.media/?tab=videos: the icon 13 px, a card 262 px tall at 1280.
//   node test/browse-card-actions.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'browse.js'), 'utf8');
assert.match(src, /<span class="links"><a href="\$\{esc\(c\.view\)\}">Open<\/a>\$\{c\.source \? `<a href="\$\{esc\(c\.source\)\}"[^`]*>Source \$\{kit\.icon\('open'\)\}<\/a>` : ''\}<\/span>/, 'Open and Source, no text separator');
assert.match(src, /\.card \.foot \.ovk-i\{width:13px;height:13px;/, 'the Source icon has a size');
assert.match(src, /\.card \.foot \.links a\{display:inline-flex;[^}]*min-height:28px;/, 'the links are pills');
assert.match(src, /@media \(pointer:coarse\)\{\.card \.foot \.links a\{min-height:44px;/, '44 px on a touch screen');
console.log('browse-card-actions: the icon sized, Open and Source as pills, 44 px on touch: passed');
