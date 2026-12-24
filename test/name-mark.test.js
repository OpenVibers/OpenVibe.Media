'use strict';
// 12-16, the owner: names wear their inventory items everywhere. Media's rendered names carry data-ov-subject when
// the Network subject is valid, else data-ov-user; AI, anonymous and invalid names stay unmarked.
const assert = require('assert');
const { nameAttr, markAttr, subjectOf, usernameOf } = require('../server/name-mark');
const pages = require('../server/public/pages');
const S = 'usr_01JZ0000000000000000000AAA';
assert.strictEqual(nameAttr({ subject: S, username: 'ana' }), ` data-ov-subject="${S}"`);
assert.strictEqual(nameAttr({ owner_subject: S, username: 'ana' }), ` data-ov-subject="${S}"`);
assert.strictEqual(nameAttr({ username: 'ana' }), ' data-ov-user="ana"');
assert.strictEqual(nameAttr({ subject: 'bad', username: 'ana' }), ' data-ov-user="ana"');
assert.strictEqual(nameAttr({ username: 'not a user' }), '');
assert.strictEqual(nameAttr({ subject: S, username: 'ana', is_ai: true }), '');
assert.strictEqual(nameAttr({ subject: S, username: 'ana', origin: 'ai' }), '');
assert.strictEqual(nameAttr({ subject: S, username: 'ana', is_relay: true }), '');
assert.strictEqual(nameAttr({ subject: S, username: 'ana', is_system: true }), '');
assert.strictEqual(nameAttr({ username: 'ana', is_anon: true }), '');
assert.strictEqual(nameAttr({}), '');
assert.strictEqual(markAttr({ username: 'ana' }), ' data-ov-user="ana"');
assert.strictEqual(subjectOf({ subject: S }), S);
assert.strictEqual(usernameOf({ username: 'ana' }), 'ana');

// The watch page's byline marks the creator (subject when present, else username); an AI clip is attributed to no person.
const base = {
    id: 42, app_id: 'games', title: 'A clip', description: 'x', file_path: '/x/vod-42.mp4', duration_seconds: 60,
    view_count: 7, is_public: 1, visibility: 'public', created_at: '2026-09-10 20:15:00', username: 'maker',
};
const byline = (extra) => {
    const html = pages.renderWatchPage('clip', { ...base, ...extra });
    return (/<p class="meta">([\s\S]*?)<\/p>/.exec(html) || [''])[0];
};
assert.ok(byline({ owner_subject: S }).includes(`<a href="https://openvibe.games/@maker" data-ov-subject="${S}">maker</a>`), 'subject first');
assert.ok(byline({}).includes('<a href="https://openvibe.games/@maker" data-ov-user="maker">maker</a>'), 'username fallback');
assert.ok(!byline({}).includes('data-ov-subject'), 'no invalid subject');
const html2 = require('fs').readFileSync(require.resolve('../server/me/pages'), 'utf8');
assert.match(html2, /Signed in as <strong\$\{nameAttr\(\{ subject: person\.subject, username: person\.username \}\)\}>/, 'the account lines mark the signed-in name');
const read = (rel) => require('fs').readFileSync(require('path').join(__dirname, '..', rel), 'utf8');
assert.match(read('server/public/pages.js'), /nameAttr\(\{ subject: record\.owner_subject \|\| record\.creator_subject \|\| record\.subject, username: record\.username, is_ai: ai \}\)/, 'the watch byline keeps the AI attribution flag');
// The browse card uploader/channel names, mixed validity included, are checked on the rendered page: test/browse-names.test.js.
assert.match(read('server/public/browse.js'), /const mark = nameAttr\(\{ username: n \}\)/, 'the browse card names are marked');
console.log('name-mark passed');
