'use strict';
/**
 * The timeline RAM ring's eviction policy (plan-dvr: LRU by last access, current demand, free-memory cap above the
 * floor, restart reconciliation). Checks recency on byte reads (not playlist checks), current demand that decays or
 * falls, cap enforcement with fresh free-space measurements, reconciliation of surviving files and retention prune.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Ring, DEMAND_WINDOW_MS } = require('../server/timelines/ring');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ep = (n) => 'e' + String(n).padStart(32, '0');
const bytesOf = (n) => Buffer.alloc(4096, n);
const high = () => ({ block: 4096, free: 100_000_000, hostFree: 100_000_000, cgroupFree: 100_000_000, inodes: 1000 });

(async () => {
    const roots = [];
    const freshRoot = async () => { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-ring-')); roots.push(d); return d; };
    try {
        // Playlist checks (has) do not refresh recency; byte reads (read) do.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            const ring = new Ring({ root, cap: 3 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring.ready();
            for (const n of [1, 2, 3]) {
                assert.strictEqual(await ring.put(ep(n), 'part-1.m4s', bytesOf(n), sha256(bytesOf(n))), true);
                now += 1000;
            }
            assert.strictEqual(await ring.has(ep(1), 'part-1.m4s', sha256(bytesOf(1)), 4096), true, 'playlist check finds A');
            now += 1000;
            assert.strictEqual(await ring.put(ep(4), 'part-1.m4s', bytesOf(4), sha256(bytesOf(4))), true, 'D admitted by evicting the least recently read');
            assert.strictEqual(await ring.has(ep(1), 'part-1.m4s', sha256(bytesOf(1)), 4096), false, 'has() did not refresh A; it is evicted');
            assert.strictEqual(await ring.has(ep(2), 'part-1.m4s', sha256(bytesOf(2)), 4096), true);
            assert.strictEqual(await ring.has(ep(3), 'part-1.m4s', sha256(bytesOf(3)), 4096), true);
            assert.strictEqual(await ring.has(ep(4), 'part-1.m4s', sha256(bytesOf(4)), 4096), true);
        }

        // Current demand: byte reads create demand that protects a part, and old reads decay after the demand window.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            const ring = new Ring({ root, cap: 2 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring.ready();
            assert.strictEqual(await ring.put(ep(11), 'part-1.m4s', bytesOf(11), sha256(bytesOf(11))), true);
            now += 1000;
            assert.strictEqual(await ring.put(ep(12), 'part-1.m4s', bytesOf(12), sha256(bytesOf(12))), true);
            now += 1000;
            for (let i = 0; i < 5; i++) assert.ok(await ring.read(ep(11), 'part-1.m4s', sha256(bytesOf(11))), 'byte read of A');
            now += 1000;
            assert.strictEqual(await ring.put(ep(13), 'part-1.m4s', bytesOf(13), sha256(bytesOf(13))), true);
            assert.strictEqual(await ring.has(ep(12), 'part-1.m4s', sha256(bytesOf(12)), 4096), false, 'B was the least recently read');
            assert.strictEqual(await ring.has(ep(11), 'part-1.m4s', sha256(bytesOf(11)), 4096), true, 'current byte demand kept A');
            // More than the demand window later those reads are no longer current demand: A (read earlier than C) goes.
            now += DEMAND_WINDOW_MS + 1000;
            assert.strictEqual(await ring.put(ep(14), 'part-1.m4s', bytesOf(14), sha256(bytesOf(14))), true);
            assert.strictEqual(await ring.has(ep(11), 'part-1.m4s', sha256(bytesOf(11)), 4096), false, 'expired demand did not protect A forever');
            assert.strictEqual(await ring.has(ep(13), 'part-1.m4s', sha256(bytesOf(13)), 4096), true);
            assert.strictEqual(await ring.has(ep(14), 'part-1.m4s', sha256(bytesOf(14)), 4096), true);
        }

        // Supplied viewer demand is current demand, not monotonic: lowering viewers lowers its protection.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            const ring = new Ring({ root, cap: 2 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring.ready();
            assert.strictEqual(await ring.put(ep(21), 'part-1.m4s', bytesOf(21), sha256(bytesOf(21))), true);
            assert.strictEqual(ring.touch(ep(21), 'part-1.m4s', 5), true);
            const entry = ring.entries.get(ring.pathOf(ep(21), 'part-1.m4s'));
            const highPriority = ring.priority(entry);
            assert.strictEqual(entry.viewers, 5);
            ring.touch(ep(21), 'part-1.m4s', 1);
            assert.strictEqual(entry.viewers, 1, 'supplied demand fell to the current count');
            assert.ok(ring.priority(entry) < highPriority, 'lower current demand lowers eviction protection');
        }

        // Global cap from free memory: fresh measurements after eviction admit only what actually fits.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            let ring;
            const totalFree = 2 * 4096;
            const state = high();
            const measure = async () => ({ ...state, free: Math.max(0, totalFree - ring.used) });
            ring = new Ring({ root, cap: 10 * 4096, retentionMs: 3600_000, now: () => now, measure });
            await ring.ready();
            assert.strictEqual(await ring.put(ep(31), 'part-1.m4s', bytesOf(31), sha256(bytesOf(31))), true);
            now += 1000;
            assert.strictEqual(await ring.put(ep(32), 'part-1.m4s', bytesOf(32), sha256(bytesOf(32))), true);
            now += 1000;
            assert.strictEqual(await ring.put(ep(33), 'part-1.m4s', bytesOf(33), sha256(bytesOf(33))), true, 'evicts one to remain inside free memory');
            assert.strictEqual(ring.used, 2 * 4096, 'ring stays inside the free-memory budget');
            assert.strictEqual(await ring.has(ep(31), 'part-1.m4s', sha256(bytesOf(31)), 4096), false, 'least recently readable 31 was evicted');
            assert.strictEqual(await ring.has(ep(32), 'part-1.m4s', sha256(bytesOf(32)), 4096), true);
            assert.strictEqual(await ring.has(ep(33), 'part-1.m4s', sha256(bytesOf(33)), 4096), true);
        }

        // An unlink that does not immediately free space is remeasured and refused, never over-admitted.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            const state = high();
            state.free = 4096;
            const ring = new Ring({ root, cap: 10 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => ({ ...state }) });
            await ring.ready();
            assert.strictEqual(await ring.put(ep(41), 'part-1.m4s', bytesOf(41), sha256(bytesOf(41))), true);
            state.free = 0; // deletion of 41 does not free room in this observation
            now += 1000;
            assert.strictEqual(await ring.put(ep(42), 'part-1.m4s', bytesOf(42), sha256(bytesOf(42))), false, 'no admission without measured free room');
            assert.strictEqual(ring.used, 0);
            assert.strictEqual(await ring.has(ep(42), 'part-1.m4s', sha256(bytesOf(42)), 4096), false);
        }

        // Files surviving a restart are reconciled into usage/digests and count against the cap.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            const ring1 = new Ring({ root, cap: 2 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring1.ready();
            assert.strictEqual(await ring1.put(ep(51), 'part-1.m4s', bytesOf(51), sha256(bytesOf(51))), true);
            assert.strictEqual(await ring1.put(ep(52), 'part-1.m4s', bytesOf(52), sha256(bytesOf(52))), true);
            // Distinct mtimes define which reconciled part is older (512 older than 52).
            await fs.utimes(ring1.pathOf(ep(51), 'part-1.m4s'), new Date(1_000_000_000), new Date(1_000_000_000));
            await fs.utimes(ring1.pathOf(ep(52), 'part-1.m4s'), new Date(1_000_100_000), new Date(1_000_100_000));
            now += 2000;
            const ring2 = new Ring({ root, cap: 2 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring2.ready();
            assert.strictEqual(ring2.used, 2 * 4096, 'recovered existing files count toward usage');
            assert.strictEqual(await ring2.put(ep(53), 'part-1.m4s', bytesOf(53), sha256(bytesOf(53))), true, 'reconciles old files and evicts the oldest to fit the cap');
            assert.strictEqual(ring2.used, 2 * 4096, 'two parts, never 12 KiB against an 8 KiB cap');
            const files = await fs.readdir(path.join(root, ep(51)));
            assert.deepStrictEqual(files, [], 'old reconciled 51 was evicted');
            assert.strictEqual(await ring2.has(ep(52), 'part-1.m4s', sha256(bytesOf(52)), 4096), true);
            assert.strictEqual(await ring2.has(ep(53), 'part-1.m4s', sha256(bytesOf(53)), 4096), true);
            const back = await ring2.read(ep(52), 'part-1.m4s', sha256(bytesOf(52)));
            assert.deepStrictEqual(back, bytesOf(52), 'the reconciled digest reads the surviving part');
        }

        // Recovery runs off the publish path: while accounting is untrusted a put falls back to disk instead of
        // waiting on the scan; once ready, recovery is complete and new parts are admitted.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            const old = bytesOf(71);
            await fs.mkdir(path.join(root, ep(71)), { recursive: true });
            await fs.writeFile(path.join(root, ep(71), 'part-1.m4s'), old);
            const ring = new Ring({ root, cap: 2 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            const immediate = await ring.put(ep(72), 'part-1.m4s', bytesOf(72), sha256(bytesOf(72)));
            assert.strictEqual(immediate, false, 'publish falls back to disk while recovery is untrusted');
            await ring.ready();
            assert.strictEqual(ring.trusted, true);
            assert.strictEqual(ring.used, 4096, 'the old file was reconciled off the publish path');
            assert.strictEqual(await ring.put(ep(72), 'part-1.m4s', bytesOf(72), sha256(bytesOf(72))), true, 'admission resumes after recovery');
            assert.strictEqual(await ring.has(ep(71), 'part-1.m4s', sha256(old), 4096), true);
        }

        // Crash-left temporary files are cleaned and accounted (never silently consuming RAM outside the cap).
        {
            let now = 1_000_000;
            const root = await freshRoot();
            await fs.mkdir(path.join(root, ep(81)), { recursive: true });
            await fs.writeFile(path.join(root, ep(81), 'part-1.m4s'), bytesOf(81));
            await fs.utimes(path.join(root, ep(81), 'part-1.m4s'), new Date(500_000), new Date(500_000));
            const temp = path.join(root, ep(81), 'part-1.m4s.12345.tmp');
            await fs.writeFile(temp, Buffer.alloc(8192, 81));
            const ring = new Ring({ root, cap: 2 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring.ready();
            await assert.rejects(fs.stat(temp), /ENOENT/, 'the orphaned temporary file was removed');
            assert.strictEqual(ring.used, 4096, 'only the valid surviving part counts after cleanup');
            assert.strictEqual(await ring.put(ep(82), 'part-1.m4s', bytesOf(82), sha256(bytesOf(82))), true, 'the cap remains honest after cleanup');
            assert.strictEqual(await ring.put(ep(83), 'part-1.m4s', bytesOf(83), sha256(bytesOf(83))), true, 'evicts the old LRU part within the cap');
            assert.strictEqual(ring.used, 2 * 4096);
            assert.strictEqual(await ring.has(ep(81), 'part-1.m4s', sha256(bytesOf(81)), 4096), false);
        }

        // An unreadable surviving part is counted by its known size before hashing, keeps admission off, and a retry
        // succeeds without double counting.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            await fs.mkdir(path.join(root, ep(91)), { recursive: true });
            const file = path.join(root, ep(91), 'part-1.m4s');
            const large = Buffer.alloc(8192, 91);
            await fs.writeFile(file, large);
            await fs.chmod(file, 0o000);
            const ring = new Ring({ root, cap: 2 * 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring.ready();
            assert.strictEqual(ring.trusted, false, 'an unreadable file keeps accounting untrusted');
            assert.strictEqual(ring.used, 2 * 4096, 'the known file size is counted before hashing');
            assert.strictEqual(await ring.put(ep(92), 'part-1.m4s', bytesOf(92), sha256(bytesOf(92))), false, 'admission stays off while occupancy is unknown');
            await fs.chmod(file, 0o644);
            await ring.ready();
            assert.strictEqual(ring.trusted, true, 'a retry recovers once the file is readable');
            assert.strictEqual(ring.used, 2 * 4096, 'the retry does not double count the known file');
            assert.strictEqual(await ring.has(ep(91), 'part-1.m4s', sha256(large), 8192), true);
            assert.strictEqual(await ring.put(ep(92), 'part-1.m4s', bytesOf(92), sha256(bytesOf(92))), true, 'admission resumes within the cap');
            assert.strictEqual(ring.used, 4096, 'the 8 KiB part was evicted to admit the 4 KiB part under an 8 KiB cap');
            assert.strictEqual(await ring.has(ep(91), 'part-1.m4s', sha256(large), 8192), false);
            assert.strictEqual(await ring.has(ep(92), 'part-1.m4s', sha256(bytesOf(92)), 4096), true);
        }

        // Retention prune drops old parts regardless of recent access.
        {
            let now = 1_000_000;
            const root = await freshRoot();
            const ring = new Ring({ root, cap: 2 * 4096, retentionMs: 5000, now: () => now, measure: async () => high() });
            await ring.ready();
            assert.strictEqual(await ring.put(ep(61), 'part-1.m4s', bytesOf(61), sha256(bytesOf(61))), true);
            now += 2000;
            await ring.read(ep(61), 'part-1.m4s', sha256(bytesOf(61)));
            now += 3000;
            await ring.prune();
            assert.strictEqual(await ring.has(ep(61), 'part-1.m4s', sha256(bytesOf(61)), 4096), false, 'retention is by age, not access');
            assert.strictEqual(ring.used, 0);
        }
        console.log('timeline ring: byte-read LRU, decaying current demand, free-memory cap remeasure, restart reconcile and retention prune');
    } finally {
        for (const r of roots) await fs.rm(r, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
