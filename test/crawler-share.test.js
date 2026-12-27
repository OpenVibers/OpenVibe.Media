'use strict';
// Each crawler's daily share of the store that charges for downloads (server/placement/crawler-share.js).
const assert = require('assert');
const share = require('../server/placement/crawler-share');

for (const [ua, name] of [
    ['Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)', 'claudebot'],
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/159.0.0.0 (compatible; meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))', 'meta-externalagent'],
    ['Mozilla/5.0 (compatible; meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))', 'meta-webindexer'],
    ['Amazonbot-Video/0.1', 'amazonbot-video'], ['Mozilla/5.0 (compatible; Baiduspider/2.0)', 'baiduspider'],
    ['Mozilla/5.0 (X11; Linux x86_64) Chrome/159.0.0.0 Safari/537.36', null], ['Lavf/61.7.100', null], ['OpenVibe.AI/0.1 (+https://openvibe.ai/bot)', null], ['', null],
]) assert.strictEqual(share.crawlerOf(ua), name, ua);

const req = (ua, range, method = 'GET') => ({ method, headers: { 'user-agent': ua, ...(range ? { range } : {}) } });
assert.deepStrictEqual([share.askedBytes(req('x'), 1000), share.askedBytes(req('x', 'bytes=0-99'), 1000), share.askedBytes(req('x', 'bytes=900-'), 1000), share.askedBytes(req('x', 'bytes=-50'), 1000),
    share.askedBytes(req('x', 'bytes=0-999999'), 1000), share.askedBytes(req('x', null, 'HEAD'), 1000), share.askedBytes(req('x', 'bytes=2000-'), 1000)], [1000, 100, 100, 50, 1000, 0, 0]);

process.env.MEDIA_CRAWLER_DAILY_GB = '10'; process.env.MEDIA_CRAWLERS_DAILY_GB = '25';
const noon = Date.parse('2026-12-23T12:00:00Z'), take = (ua, extra = {}) => share.take(req(ua), { provider: 'b2', size: 6e9, now: noon, ...extra });
assert.deepStrictEqual([take('ABot').ok, take('ABot').ok], [true, true]);
assert.deepStrictEqual(take('ABot'), { ok: false, crawler: 'abot', retryAfter: 12 * 3600 }, 'its share is used: back at midnight UTC');
assert.strictEqual(take('ABot', { provider: 'r2' }).ok, true, 'a store with free downloads has no share');
assert.strictEqual(take('Mozilla/5.0 Safari').ok, true, 'people have no share');
assert.strictEqual(take('BBot', { count: false }).ok, true);
assert.deepStrictEqual([take('BBot').ok, take('BBot').ok, take('CBot').ok], [true, true, true]);
assert.strictEqual(take('DBot').ok, false, 'all of them together have a share too');
assert.deepStrictEqual(share.snapshot(), { day: '2026-12-23', total_gb: 30, crawlers: { abot: 12, bbot: 12, cbot: 6 } });
assert.strictEqual(take('ABot', { now: noon + 86400e3 }).ok, true, 'a new day, a new share');
console.log('crawler share: all checks passed');
