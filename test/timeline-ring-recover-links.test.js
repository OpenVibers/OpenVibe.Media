'use strict';
/**
 * Restart recovery of an orphan temp hard link whose cleanup fails again: the final entry and the temp link are the
 * same inode (charged once), and a retried recovery must not add an extra pending-temp charge. Standalone temp files
 * still get their own charge.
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
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-ring-recover-'));
    roots.push(root);
    const realUnlink = fs.unlink;
    let failTemp = null;
    fs.unlink = async function (file, ...rest) {
        if (failTemp && String(file).endsWith('.tmp') && String(file).includes(failTemp)) {
            throw Object.assign(new Error('temporary file busy'), { code: 'EBUSY' });
        }
        return await realUnlink.call(this, file, ...rest);
    };
    try {
        let now = 1_000_000;
        const folder = path.join(root, ep(20));
        await fs.mkdir(folder, { recursive: true });
        const finalFile = path.join(folder, 'part-1.m4s');
        const tempFile = path.join(folder, `part-1.m4s.${process.pid}.tmp`);
        await fs.writeFile(finalFile, bytesOf(20));
        await fs.link(finalFile, tempFile);
        failTemp = ep(20);
        const ring = new Ring({ root, cap: 8192, retentionMs: 3600_000, now: () => now, measure: async () => high() });
        await ring.ready();
        assert.strictEqual(ring.used, 4096, 'recovery charges the final and its hard-linked orphan temp once');
        assert.strictEqual(await ring.has(ep(20), 'part-1.m4s', sha256(bytesOf(20)), 4096), true);
        assert.ok(await exists(tempFile), 'the failed temp cleanup left the hard link');
        await ring.recover();
        assert.strictEqual(ring.used, 4096, 'a repeated failed recovery still does not double-count the inode');
        assert.ok(await exists(tempFile));
        failTemp = null;
        await ring.recover();
        assert.ok(!await exists(tempFile), 'the next recovery removes the orphan hard link');
        assert.strictEqual(ring.used, 4096, 'the surviving final keeps its single charge');

        // A standalone temp file on a different inode still gets its own recovery charge.
        const standalone = path.join(folder, `part-2.m4s.${process.pid}.tmp`);
        await fs.writeFile(standalone, Buffer.alloc(4096, 21));
        const ring2 = new Ring({ root, cap: 8192, retentionMs: 3600_000, now: () => now, measure: async () => high() });
        await ring2.ready();
        assert.ok(!await exists(standalone), 'standalone crash-left temps are removed during recovery');

        // Recovery through eviction under cap pressure: the surviving temp link keeps the charge when the final link
        // is evicted, so admission stays honest until reconcile removes it.
        {
            const root2 = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-ring-recover-evict-'));
            roots.push(root2);
            const folder2 = path.join(root2, ep(21));
            await fs.mkdir(folder2, { recursive: true });
            const final2 = path.join(folder2, 'part-1.m4s');
            const temp2 = path.join(folder2, `part-1.m4s.${process.pid}.tmp`);
            await fs.writeFile(final2, bytesOf(21));
            await fs.link(final2, temp2);
            failTemp = ep(21);
            const ring3 = new Ring({ root: root2, cap: 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring3.ready();
            assert.strictEqual(ring3.used, 4096, 'recovered hard link charged once');
            assert.strictEqual(await ring3.put(ep(22), 'part-1.m4s', bytesOf(22), sha256(bytesOf(22))), false, 'eviction cannot admit while the surviving temp link holds the inode');
            assert.ok(!await exists(final2), 'the final link was evicted under pressure');
            assert.ok(await exists(temp2), 'the temp hard link still holds the inode');
            assert.strictEqual(ring3.used, 4096, 'the transferred charge keeps the cap honest after eviction');
            failTemp = null;
            await ring3.prune();
            assert.ok(!await exists(temp2), 'reconcile removes the surviving temp link');
            assert.strictEqual(ring3.used, 0, 'the charge is released only after the temp link is gone');
            assert.strictEqual(await ring3.put(ep(22), 'part-1.m4s', bytesOf(22), sha256(bytesOf(22))), true, 'admission resumes after reconciliation');
        }
        // If the final file disappears while its temp hard link survives, recovery removes the stale final entry and
        // keeps charging the surviving temp until it can be deleted; the cap cannot admit extra data meanwhile.
        {
            const root3 = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-ring-recover-gone-'));
            roots.push(root3);
            const folder3 = path.join(root3, ep(23));
            await fs.mkdir(folder3, { recursive: true });
            const final3 = path.join(folder3, 'part-1.m4s');
            const temp3 = path.join(folder3, `part-1.m4s.${process.pid}.tmp`);
            await fs.writeFile(final3, bytesOf(23));
            await fs.link(final3, temp3);
            failTemp = ep(23);
            const ring4 = new Ring({ root: root3, cap: 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
            await ring4.ready();
            assert.strictEqual(ring4.used, 4096);
            await fs.unlink(final3);
            await ring4.recover();
            assert.ok(!ring4.entries.has(final3), 'the stale final entry is removed when its final file disappeared');
            assert.ok(await exists(temp3), 'the surviving temp hard link remains');
            assert.strictEqual(ring4.used, 4096, 'the surviving temp link keeps the charge');
            assert.strictEqual(await ring4.put(ep(24), 'part-1.m4s', bytesOf(24), sha256(bytesOf(24))), false, 'the cap still accounts for the surviving temp link');
            failTemp = null;
            await ring4.prune();
            assert.ok(!await exists(temp3), 'reconcile removes the surviving temp link');
            assert.strictEqual(ring4.used, 0);
            assert.strictEqual(await ring4.put(ep(24), 'part-1.m4s', bytesOf(24), sha256(bytesOf(24))), true);
        }
        console.log('timeline ring recover links: orphan hard links charged once across failed cleanups');
    } finally {
        fs.unlink = realUnlink;
        for (const r of roots) await fs.rm(r, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
