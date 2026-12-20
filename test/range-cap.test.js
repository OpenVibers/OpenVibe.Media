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
const { MAX_RANGE_BYTES, EOF_TOLERANCE_BYTES, clampRangeEnd, parseRangeHeader, matchesUpstreamRange } = require('../server/range-cap');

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

// One parser for every byte-serving path: whole-file streaming, /f/:key, and HLS slices
// (local file and proxied URL both go through sendSlice → sliceRange).
const BIG = 4 * 1024 * MB;
assert.deepEqual(parseRangeHeader('bytes=0-', BIG), { start: 0, end: MAX_RANGE_BYTES - 1 }, 'open range clamps to one capped chunk');
assert.deepEqual(parseRangeHeader(`bytes=${100 * MB}-`, BIG), { start: 100 * MB, end: 100 * MB + MAX_RANGE_BYTES - 1 }, 'mid-file open range keeps its start');
assert.deepEqual(parseRangeHeader('bytes=10-19', 1000), { start: 10, end: 19 });
assert.deepEqual(parseRangeHeader('BYTES=10-19', 1000), { start: 10, end: 19 }, 'the unit is case-insensitive');
assert.deepEqual(parseRangeHeader('Bytes=990-', 1000), { start: 990, end: 999 });
assert.deepEqual(parseRangeHeader('bytes=-100', 1000), { start: 900, end: 999 }, 'suffix serves the tail, not the head');
assert.deepEqual(parseRangeHeader('bytes=-2000', 1000), { start: 0, end: 999 }, 'a suffix longer than the body serves the body');
assert.deepEqual(parseRangeHeader(`bytes=-${BIG}`, BIG), { start: BIG - MAX_RANGE_BYTES, end: BIG - 1 }, 'a capped suffix slides to EOF: last MAX bytes, EOF kept');
assert.deepEqual(parseRangeHeader(`bytes=-${MAX_RANGE_BYTES + 1}`, BIG), { start: BIG - MAX_RANGE_BYTES - 1, end: BIG - 1 }, 'a suffix one byte over the cap is inside the EOF tolerance and keeps its tail');
assert.strictEqual(parseRangeHeader('bytes=-0', 1000), false, 'a zero suffix is unsatisfiable');
assert.strictEqual(parseRangeHeader('bytes=1000-', 1000), false, 'start at EOF is unsatisfiable');
assert.strictEqual(parseRangeHeader('bytes=50-40', 1000), false, 'end before start is unsatisfiable');
assert.strictEqual(parseRangeHeader('bytes=0-', 0), false, 'any range on an empty body is unsatisfiable');
assert.strictEqual(parseRangeHeader('bytes=-5', 0), false);
assert.strictEqual(parseRangeHeader('bytes=abc', 1000), null, 'malformed is ignored (whole body), not 206/416');
assert.strictEqual(parseRangeHeader('items=0-9', 1000), null, 'an unknown unit is ignored');
assert.strictEqual(parseRangeHeader('bytes=0-1,5-9', 1000), null, 'multi-range is ignored whole');
assert.strictEqual(parseRangeHeader('bytes=-', 1000), null, 'a bare dash is malformed, ignored');
assert.strictEqual(parseRangeHeader('', 1000), null);
assert.strictEqual(parseRangeHeader(undefined, 1000), null);
// Repeat/seek determinism: the same header parses the same window every time.
assert.deepEqual(parseRangeHeader('bytes=200-', BIG), parseRangeHeader('bytes=200-', BIG));

// Resume to EOF (12-20 review of #768): a remainder just over the cap must not end cleanly
// 40 bytes short. Below/at the cap the window reaches EOF; just over, the EOF tolerance serves
// the tail whole; far over, the chunk caps with honest bounds (EOF not claimed).
{
    const L = MAX_RANGE_BYTES + 5000;
    assert.deepEqual(parseRangeHeader(`bytes=${L - MAX_RANGE_BYTES + 40}-`, L), { start: L - MAX_RANGE_BYTES + 40, end: L - 1 }, 'resume with cap+40 remaining reaches EOF');
    assert.deepEqual(parseRangeHeader(`bytes=${L - MAX_RANGE_BYTES}-`, L), { start: L - MAX_RANGE_BYTES, end: L - 1 }, 'resume with exactly cap remaining reaches EOF');
    assert.deepEqual(parseRangeHeader(`bytes=${L - 100}-`, L), { start: L - 100, end: L - 1 });
    const L2 = MAX_RANGE_BYTES + 2 * 1024 * 1024 + 5000;
    const farStart = L2 - MAX_RANGE_BYTES - 2 * 1024 * 1024;
    assert.deepEqual(parseRangeHeader(`bytes=${farStart}-`, L2), { start: farStart, end: farStart + MAX_RANGE_BYTES - 1 }, 'far over the cap still caps with correct bounds');
    assert.deepEqual(parseRangeHeader(`bytes=-${MAX_RANGE_BYTES + 40}`, L), { start: L - MAX_RANGE_BYTES - 40, end: L - 1 }, 'a suffix just over the cap keeps its tail whole');
    assert.deepEqual(parseRangeHeader(`bytes=-${MAX_RANGE_BYTES + 2 * 1024 * 1024}`, L2), { start: L2 - MAX_RANGE_BYTES, end: L2 - 1 }, 'a suffix far over the cap slides to the last MAX bytes');
    assert.equal(clampRangeEnd(L - MAX_RANGE_BYTES - 40, L - 1, L), L - 1);
    assert.equal(clampRangeEnd(0, L - 1, L), MAX_RANGE_BYTES + EOF_TOLERANCE_BYTES - 1 > L - 1 ? L - 1 : MAX_RANGE_BYTES - 1);
}

// Upstream verification before relabeling proxied HLS bytes.
assert.ok(matchesUpstreamRange('bytes 100-199/1000', 100, 199, 1000));
assert.ok(!matchesUpstreamRange('bytes 0-999/1000', 100, 199, 1000), 'a shifted window is not relabeled');
assert.ok(!matchesUpstreamRange('bytes 100-199/999', 100, 199, 1000), 'a wrong total is not relabeled');
assert.ok(!matchesUpstreamRange(null, 100, 199, 1000));
assert.ok(!matchesUpstreamRange('bytes */1000', 100, 199, 1000));

const objectsRoutes = fs.readFileSync(path.join(__dirname, '..', 'server', 'objects', 'routes.js'), 'utf8');
assert.ok(objectsRoutes.includes('parseRangeHeader(header, length)'), 'HLS slices parse through the shared parser in sliceRange');
assert.ok(objectsRoutes.includes('matchesUpstreamRange(up.headers.get(\'content-range\')'), 'proxied HLS bytes are verified against the upstream Content-Range before relabeling');
const publicRoutes = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'routes.js'), 'utf8');
assert.strictEqual(publicRoutes.split('parseRangeHeader(range, stat.size)').length - 1, 2, 'whole-file streaming and /f/:key both parse through the shared parser (no uncapped 206 path left)');

console.log('range-cap: per-request clamp + shared range parser (closed/open/suffix, invalid vs unsatisfiable) passed');
