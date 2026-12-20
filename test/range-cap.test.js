'use strict';
/** Range caps on Media's byte serving (plan-agent-web item 15, first slice): one Range request can
 * carry at most MAX_RANGE_BYTES — players re-request the next chunk, a flood cannot pull a whole
 * recording in a single 206. Both serving paths (HLS slices in objects/routes, files in
 * public/routes) clamp through the same helper.
 *   node test/range-cap.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { MAX_RANGE_BYTES, clampRangeEnd } = require('../server/range-cap');

const MB = 1024 * 1024;
assert.strictEqual(MAX_RANGE_BYTES, 32 * MB, 'the per-request cap is 32 MiB');

// A whole-file range over a 4 GiB recording clamps to one capped chunk.
assert.strictEqual(clampRangeEnd(0, 4 * 1024 * MB - 1, 4 * 1024 * MB), MAX_RANGE_BYTES - 1);
// A mid-file scrub range clamps its end, keeping its start.
assert.strictEqual(clampRangeEnd(100 * MB, 4 * 1024 * MB - 1, 4 * 1024 * MB), 100 * MB + MAX_RANGE_BYTES - 1);
// A range inside the cap is untouched.
assert.strictEqual(clampRangeEnd(1000, 1999, 5000), 1999);
// A small file is untouched even when asked whole.
assert.strictEqual(clampRangeEnd(0, 499, 500), 499);
// The end never passes the body, cap or not.
assert.strictEqual(clampRangeEnd(4000, 999_999, 5000), 4999);

// Both serving paths clamp through the helper.
const objectsRoutes = fs.readFileSync(path.join(__dirname, '..', 'server', 'objects', 'routes.js'), 'utf8');
assert.ok(objectsRoutes.includes('clampRangeEnd(start, end, length)'), 'HLS slices clamp in sliceRange');
const publicRoutes = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'routes.js'), 'utf8');
assert.ok(publicRoutes.includes('clampRangeEnd(start, end, stat.size)'), 'file streaming clamps in streamFileWithRange');

console.log('range-cap: per-request clamp + both serving paths passed');
