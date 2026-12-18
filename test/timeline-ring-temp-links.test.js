'use strict';
/**
 * Runtime temporary-file cleanup in the timeline RAM ring:
 *   - a leftover temp hard link shares its final entry's inode, so both links are charged once (two 4 KiB parts fit
 *     an 8 KiB cap), and if the final is evicted the charge transfers to the surviving temp link;
 *   - a failed-write temp on a different inode gets its own charge until reconcile removes it.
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
const high = () => ({ block: 4096, free: 100_000_000, hostFree: 100_000_000, cgroupFree: 100_000_000, inodes: 1000 });
const exists = (p) => fs.stat(p).then(() => true, () => false);

(async () => {
    const roots = [];
    const freshRoot = async () => { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-ring-tmp-')); roots.push(d); return d; };
    const realUnlink = fs.unlink;
    const realLink = fs.link;
    let failTemp = null;
    let failLink = null;
    fs.unlink = async function (file, ...rest) {
        if (failTemp && String(file).endsWith('.tmp') && String(file).includes(failTemp)) {
            throw Object.assign(new Error('temporary file busy'), { code: 'EBUSY' });
        }
        return await realUnlink.call(this, file, ...rest);
    };
    fs.link = async function (existing, target) {
        if (failLink && String(existing).includes(failLink)) throw Object.assign(new Error('link failed'), { code: 'EIO' });
        return await realLink.call(this, existing, target);
    };
    try {
        let now = 1_000_000;
        // A stuck temp hard link and its final link charge one inode: 8 KiB cap holds two 4 KiB parts.
        {
            const root = await freshRoot();
            const ring = new Ring({ root, cap: 8192, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring.ready();
            failTemp = ep(1);
            assert.strictEqual(await ring.put(ep(1), 'part-1.m4s', bytesOf(1), sha256(bytesOf(1))), true);
            const leftover = path.join(root, ep(1), `part-1.m4s.${process.pid}.tmp`);
            assert.ok(await exists(leftover), 'the failed temp unlink left a temp hard link');
            assert.strictEqual(ring.used, 4096, 'the temp hard link does not double-charge the final inode');
            assert.strictEqual(await ring.put(ep(2), 'part-1.m4s', bytesOf(2), sha256(bytesOf(2))), true);
            assert.strictEqual(ring.used, 8192);
            assert.strictEqual(await ring.has(ep(1), 'part-1.m4s', sha256(bytesOf(1)), 4096), true, 'both parts fit the 8 KiB cap');
            assert.strictEqual(await ring.has(ep(2), 'part-1.m4s', sha256(bytesOf(2)), 4096), true);
            // Evicting part 1 leaves only its temp link: the one charge stays with the surviving inode.
            const final1 = path.join(root, ep(1), 'part-1.m4s');
            assert.strictEqual(await ring.evict(final1, ring.entries.get(final1)), true);
            assert.ok(!await exists(final1), 'part 1 final link was evicted');
            assert.ok(await exists(leftover), 'its temp hard link survived');
            assert.ok(await exists(path.join(root, ep(2), 'part-1.m4s')), 'the playable part 2 was not evicted');
            assert.strictEqual(ring.used, 8192, 'one charge for the surviving temp link plus part 2');
            failTemp = null;
            await ring.prune();
            assert.ok(!await exists(leftover), 'reconcile removes the surviving temp link');
            assert.strictEqual(ring.used, 4096, 'reconcile releases the transferred charge');
            assert.strictEqual(await ring.put(ep(3), 'part-1.m4s', bytesOf(3), sha256(bytesOf(3))), true);
            assert.strictEqual(ring.used, 8192, 'both parts now fill the 8 KiB cap');
            assert.strictEqual(await ring.has(ep(2), 'part-1.m4s', sha256(bytesOf(2)), 4096), true);
            assert.strictEqual(await ring.has(ep(3), 'part-1.m4s', sha256(bytesOf(3)), 4096), true);
        }

        // A failed-write temp is a different inode and gets its own charge until reconciled.
        {
            const root = await freshRoot();
            const ring = new Ring({ root, cap: 8192, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring.ready();
            failTemp = ep(10);
            failLink = ep(10);
            await assert.rejects(ring.put(ep(10), 'part-1.m4s', bytesOf(10), sha256(bytesOf(10))), /link failed/);
            const leftover = path.join(root, ep(10), `part-1.m4s.${process.pid}.tmp`);
            assert.ok(await exists(leftover), 'the failed link left a standalone temp file');
            assert.ok(!await exists(path.join(root, ep(10), 'part-1.m4s')), 'no final file was linked');
            assert.strictEqual(ring.used, 4096, 'the standalone temp inode is charged separately');
            failTemp = null;
            failLink = null;
            await ring.prune();
            assert.ok(!await exists(leftover), 'reconcile removes the standalone temp file');
            assert.strictEqual(ring.used, 0);
            assert.strictEqual(await ring.put(ep(10), 'part-1.m4s', bytesOf(10), sha256(bytesOf(10))), true);
        }
        console.log('timeline ring temp links: shared inode charged once and standalone temp charged separately');
    } finally {
        fs.unlink = realUnlink;
        fs.link = realLink;
        for (const r of roots) await fs.rm(r, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
