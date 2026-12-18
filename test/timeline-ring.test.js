'use strict';
/**
 * The timeline RAM ring's eviction policy (plan-dvr: LRU by last access, weighted by viewers, under a global cap
 * set from free memory while keeping the floor). Checks access recency, viewer weight, dynamic memory budget and
 * retention pruning directly against the Ring.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Ring } = require('../server/timelines/ring');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ep = (n) => 'e' + String(n).padStart(32, '0');
const bytesOf = (n) => Buffer.alloc(4096, n);

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-ring-'));
    try {
        // LRU by last access: a read refreshes the entry, so the unread newest entry is evicted first.
        {
            let now = 1_000_000;
            const state = { block: 4096, free: 100_000_000, hostFree: 100_000_000, cgroupFree: 100_000_000, inodes: 1000 };
            const ring = new Ring({ root, cap: 3 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => state });
            for (const [n, label] of [[1, 'A'], [2, 'B'], [3, 'C']]) {
                assert.strictEqual(await ring.put(ep(n), 'part-1.m4s', bytesOf(n), sha256(bytesOf(n))), true, `${label} stored`);
                now += 1000;
            }
            // Touch A after B/C: A becomes the most recently used, B the least recently used.
            assert.ok(await ring.read(ep(1), 'part-1.m4s', sha256(bytesOf(1))));
            now += 1000;
            assert.strictEqual(await ring.put(ep(4), 'part-1.m4s', bytesOf(4), sha256(bytesOf(4))), true, 'D stored by evicting LRU');
            assert.strictEqual(await ring.has(ep(2), 'part-1.m4s', sha256(bytesOf(2)), 4096), false, 'unread B was evicted, not recently read A');
            assert.strictEqual(await ring.has(ep(1), 'part-1.m4s', sha256(bytesOf(1)), 4096), true);
            assert.strictEqual(await ring.has(ep(3), 'part-1.m4s', sha256(bytesOf(3)), 4096), true);
            assert.strictEqual(await ring.has(ep(4), 'part-1.m4s', sha256(bytesOf(4)), 4096), true);
        }

        // Viewer weight protects a part from eviction: five viewers keep A over a newer single-viewer B.
        {
            let now = 1_000_000;
            const state = { block: 4096, free: 100_000_000, hostFree: 100_000_000, cgroupFree: 100_000_000, inodes: 1000 };
            const ring = new Ring({ root, cap: 2 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => state });
            assert.strictEqual(await ring.put(ep(11), 'part-1.m4s', bytesOf(11), sha256(bytesOf(11))), true);
            assert.strictEqual(ring.touch(ep(11), 'part-1.m4s', 5), true, 'weighted access recorded');
            now += 10_000;
            assert.strictEqual(await ring.put(ep(12), 'part-1.m4s', bytesOf(12), sha256(bytesOf(12))), true);
            now += 10_000;
            assert.strictEqual(await ring.put(ep(13), 'part-1.m4s', bytesOf(13), sha256(bytesOf(13))), true);
            assert.strictEqual(await ring.has(ep(11), 'part-1.m4s', sha256(bytesOf(11)), 4096), true, 'the heavily viewed A survived');
            assert.strictEqual(await ring.has(ep(12), 'part-1.m4s', sha256(bytesOf(12)), 4096), false, 'the less viewed B was evicted');
            assert.strictEqual(await ring.has(ep(13), 'part-1.m4s', sha256(bytesOf(13)), 4096), true);
            // read() can carry the same viewer weight too.
            now += 10_000;
            await ring.read(ep(13), 'part-1.m4s', sha256(bytesOf(13)), { viewers: 5 });
            now += 10_000;
            assert.strictEqual(await ring.put(ep(14), 'part-1.m4s', bytesOf(14), sha256(bytesOf(14))), true);
            assert.strictEqual(await ring.has(ep(13), 'part-1.m4s', sha256(bytesOf(13)), 4096), true, 'viewer-weighted read kept the recent part');
            assert.strictEqual(await ring.has(ep(11), 'part-1.m4s', sha256(bytesOf(11)), 4096), false, 'the older weighted part was evicted next');
        }

        // The global cap follows free memory: when free room shrinks, the least valuable entry is evicted to fit.
        {
            let now = 1_000_000;
            const state = { block: 4096, free: 2 * 4096, hostFree: 100_000_000, cgroupFree: 100_000_000, inodes: 1000 };
            const ring = new Ring({ root, cap: 10 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => ({ ...state }) });
            assert.strictEqual(await ring.put(ep(21), 'part-1.m4s', bytesOf(21), sha256(bytesOf(21))), true);
            state.free = 4096;
            now += 1000;
            assert.strictEqual(await ring.put(ep(22), 'part-1.m4s', bytesOf(22), sha256(bytesOf(22))), true);
            state.free = 0;   // memory pressure: the ring may keep only the room it already holds
            now += 1000;
            assert.strictEqual(await ring.put(ep(23), 'part-1.m4s', bytesOf(23), sha256(bytesOf(23))), true, 'evicts within held room');
            assert.strictEqual(ring.used, 2 * 4096, 'ring stays inside the free-memory budget');
            assert.strictEqual(await ring.has(ep(21), 'part-1.m4s', sha256(bytesOf(21)), 4096), false, 'least recently accessed 21 was evicted');
            assert.strictEqual(await ring.has(ep(22), 'part-1.m4s', sha256(bytesOf(22)), 4096), true);
            assert.strictEqual(await ring.has(ep(23), 'part-1.m4s', sha256(bytesOf(23)), 4096), true);
        }

        // Retention prune drops old parts regardless of recent access.
        {
            let now = 1_000_000;
            const state = { block: 4096, free: 100_000_000, hostFree: 100_000_000, cgroupFree: 100_000_000, inodes: 1000 };
            const ring = new Ring({ root, cap: 2 * 4096, retentionMs: 5000, now: () => now, measure: async () => state });
            assert.strictEqual(await ring.put(ep(31), 'part-1.m4s', bytesOf(31), sha256(bytesOf(31))), true);
            now += 2000;
            await ring.read(ep(31), 'part-1.m4s', sha256(bytesOf(31)));
            now += 3000;   // 5 s since insertion, but only 3 s since access
            await ring.prune();
            assert.strictEqual(await ring.has(ep(31), 'part-1.m4s', sha256(bytesOf(31)), 4096), false, 'retention is by age, not access');
            assert.strictEqual(ring.used, 0);
        }
        console.log('timeline ring: LRU access order, viewer-weighted eviction, free-memory cap and retention prune');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
