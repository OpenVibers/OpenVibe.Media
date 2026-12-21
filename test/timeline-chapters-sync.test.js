'use strict';
/**
 * S2 acceptance proof (Media half): the chapter list is synchronized across a recording's parts.
 * Part 1 plays 0-8000 ms; part 2's source rows start at its own 2000 ms and play 2000-9500 ms.
 * On the joined recording (gaps removed, parts end to end) a part-2 chapter at part time T sits at
 * recording time T - 2000 + 8000, on the joined segment built from that very part row — and the
 * exact join instant belongs to part 2, never to part 1's tail. Pure joinRows test (no database):
 * `node test/timeline-chapters-sync.test.js`
 */
const assert = require('assert');
const timeline = require('../server/objects/timeline');

const row = (seq, start, end, extra = {}) => ({ seq, name: timeline.segmentName(seq), start_ms: start, end_ms: end,
    keyframe_ms: seq > 0 ? start : null, key: `x/source/${timeline.segmentName(seq)}`, local_path: null,
    durable_provider: null, packed_object_id: null, byte_offset: null, byte_length: 1000,
    sha256: String(Math.abs(seq) % 10).repeat(64), durability: 'local', init_name: null, ...extra });

const part1 = [row(0, 0, 0), row(1, 0, 4000), row(2, 4000, 8000)];
const part2 = [row(0, 0, 0), row(1, 2000, 6000), row(2, 6000, 9500)];
const joined = timeline.joinRows([part1, part2]);
assert.ok(joined.length, 'the join is playable');
const media = joined.filter((r) => Number(r.seq) > 0);
assert.deepStrictEqual(media.map((r) => [r.name, r.start_ms, r.end_ms]), [
    ['p1-000001.m4s', 0, 4000],
    ['p1-000002.m4s', 4000, 8000],
    ['p2-000001.m4s', 8000, 12000],
    ['p2-000002.m4s', 12000, 15500],
], 'part 2 shifted by part 1 length, its own 2000 ms source start normalized away');

// The segment a recording-time chapter lands on (the same half-open rule the timeline service uses).
const at = (t) => media.find((r) => t >= r.start_ms && t < r.end_ms) || null;
assert.strictEqual(at(4000).name, 'p1-000002.m4s', 'part-1 chapter at its part time');
assert.strictEqual(at(7999).name, 'p1-000002.m4s');
assert.strictEqual(at(8000).name, 'p2-000001.m4s', 'the exact join belongs to part 2');
assert.strictEqual(at(13000).name, 'p2-000002.m4s', 'part-2 chapter at 7000 part time = 13000 recording time');
assert.strictEqual(at(15500), null, 'the exact end is outside the recording');

// Every part-relative chapter agrees with its recording-time placement, segment for segment.
for (const [partTime, partName] of [[4000, 'p1-000002.m4s'], [2000, 'p2-000001.m4s'], [7000, 'p2-000002.m4s']]) {
    const recTime = partName.startsWith('p1-') ? partTime : partTime - 2000 + 8000;
    assert.strictEqual(at(recTime).name, partName, `${partName} chapter ${partTime} -> recording ${recTime}`);
}
console.log('timeline chapter sync: part chapters land on their joined segments');
