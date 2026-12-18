'use strict';
/**
 * The timeline RAM ring accounts a runtime temporary file whose unlink fails, so evicting the final hard link cannot
 * silently free its bytes while the temp link still holds the inode; reconcile removes the leftover once possible.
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

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-ring-tmp-'));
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
        const ring = new Ring({ root, cap: 4096, retentionMs: 3600_000, now: () => now, measure: async () => high() });
        await ring.ready();
        assert.strictEqual(await ring.put(ep(1), 'part-1.m4s', bytesOf(1), sha256(bytesOf(1))), true);
        assert.strictEqual(ring.used, 4096);
        failTemp = ep(2);
        assert.strictEqual(await ring.put(ep(2), 'part-1.m4s', bytesOf(2), sha256(bytesOf(2))), true);
        const leftover = path.join(root, ep(2), `part-1.m4s.${process.pid}.tmp`);
        assert.ok(await fs.stat(leftover).then(() => true, () => false), 'the failed temp unlink left a temporary file');
        assert.strictEqual(ring.used, 2 * 4096, 'the final part and its leftover temp link are both accounted');
        // Admitting part 3 evicts part 2's final link, but the leftover temp link still holds the inode and the cap.
        assert.strictEqual(await ring.put(ep(3), 'part-1.m4s', bytesOf(3), sha256(bytesOf(3))), false, 'a leftover temp link holds the cap until reconciled');
        assert.strictEqual(ring.used, 4096, 'the temp link keeps accounting for the bytes after its final link was evicted');
        assert.ok(!await fs.stat(path.join(root, ep(2), 'part-1.m4s')).then(() => true, () => false), 'the final link was evicted');
        failTemp = null;
        await ring.prune();
        assert.ok(!await fs.stat(leftover).then(() => true, () => false), 'reconcile removes the leftover temp file');
        assert.strictEqual(ring.used, 0, 'reconcile releases the temp accounting after the file is gone');
        assert.strictEqual(await ring.put(ep(3), 'part-1.m4s', bytesOf(3), sha256(bytesOf(3))), true, 'admission resumes after reconciliation');
        console.log('timeline ring temp links: failed unlink is tracked and reconciled');
    } finally {
        fs.unlink = realUnlink;
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
