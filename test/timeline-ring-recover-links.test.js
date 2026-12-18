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
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-ring-recover-'));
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
        console.log('timeline ring recover links: orphan hard links charged once across failed cleanups');
    } finally {
        fs.unlink = realUnlink;
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
