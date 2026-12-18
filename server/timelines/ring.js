'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { sha256 } = require('./store');

const CAP = 40_000_000_000;
const HORIZON = 4 * 3600_000;
const FLOOR = 256 * 1024 * 1024;
// Current demand: a byte read counts as demand for this window (playback calls publisher.bytes -> ring.read); each
// unit of current demand protects a part as if it had been accessed this much more recently.
const DEMAND_WINDOW_MS = 60_000;
const VIEWER_RECENCY_MS = 60_000;
const MAX_WEIGHT = 100;
const EPOCH = /^e[a-f0-9]{32}$/;
const NAME = /^(?:init\.mp4|part-[0-9]{1,16}\.m4s)$/;

async function measure(root) {
    const st = await fs.statfs(root);
    if (st.type !== 0x01021994) return null; // only a real tmpfs, never use the recording volume as RAM
    const m = await fs.readFile('/proc/meminfo', 'utf8').catch(() => '');
    const hostFree = Number(/^MemAvailable:\s*([0-9]+)\s+kB/m.exec(m)?.[1]) * 1024;
    const group = await fs.readFile('/proc/self/cgroup', 'utf8').catch(() => '');
    const dir = /^0::(\/.*)$/m.exec(group)?.[1];
    let cgroupFree = Infinity;
    if (dir) {
        const base = path.join('/sys/fs/cgroup', dir);
        const limit = (await fs.readFile(path.join(base, 'memory.max'), 'utf8').catch(() => '')).trim();
        if (!limit) return null;
        if (limit !== 'max') {
            const usage = await fs.readFile(path.join(base, 'memory.current'), 'utf8').catch(() => '');
            if (!usage.trim()) return null;
            cgroupFree = Number(limit) - Number(usage);
        }
    }
    return { block: st.bsize, used: (st.blocks - st.bfree) * st.bsize, free: st.bavail * st.bsize, hostFree, cgroupFree, inodes: st.ffree };
}

async function hashFile(file) {
    const hash = crypto.createHash('sha256');
    const fh = await fs.open(file, 'r');
    try {
        const buf = Buffer.allocUnsafe(1 << 20);
        for (;;) {
            const { bytesRead } = await fh.read(buf, 0, buf.length, null);
            if (!bytesRead) break;
            hash.update(buf.subarray(0, bytesRead));
        }
    } finally { await fh.close(); }
    return hash.digest('hex');
}

class Ring {
    constructor({ root, cap = CAP, retentionMs = HORIZON, floor = FLOOR, now = Date.now, measure: inspect = measure } = {}) {
        Object.assign(this, { root, cap: Math.min(cap, CAP), retentionMs: Math.min(retentionMs, HORIZON), floor, now, inspect });
        this.entries = new Map();
        this.used = 0;
        this.seq = 0;
        this.queue = Promise.resolve();
        this.trusted = false;
        this.readyPromise = null;
        this.pendingTemps = new Map();   // standalone leftover temp paths -> charged bytes (different inode)
        this.linkedTemps = new Map();    // final path -> leftover temp hard link to the same inode (charged by the entry)
    }
    /** Start the one-time recovery off the publish path; while it runs (or after a failure) accounting is untrusted
     * and ring operations fall back to the disk DVR instead of blocking fresh parts. */
    beginRecovery() {
        if (this.trusted) return Promise.resolve();
        if (!this.readyPromise) {
            this.readyPromise = this.recover().then(() => { this.trusted = true; })
                .catch(() => { this.readyPromise = null; });
        }
        return this.readyPromise;
    }
    /** Wait for recovery explicitly (tests and background maintenance; never called on the publish path). */
    async ready() { await this.beginRecovery(); return this; }
    /** Current demand: recent byte reads plus the latest explicitly supplied viewer count (which may fall). */
    weightOf(entry) {
        const at = this.now();
        const recent = (entry.reads || []).filter((t) => at - t <= DEMAND_WINDOW_MS).length;
        return Math.max(1, Math.min(MAX_WEIGHT, Math.max(recent, Number(entry.viewers) || 0)));
    }
    /** LRU score: last byte-read access plus current-demand protection (bounded so stale data still ages out). */
    priority(entry) {
        return Number(entry.lastAccess) + (this.weightOf(entry) - 1) * VIEWER_RECENCY_MS;
    }
    /** Replace current explicit viewer demand (it can rise or fall); recency updates only on byte reads or this touch. */
    touchEntry(entry, viewers) {
        entry.lastAccess = this.now();
        if (viewers !== undefined) {
            const n = Math.floor(Number(viewers));
            entry.viewers = Number.isFinite(n) ? Math.min(MAX_WEIGHT, Math.max(1, n)) : 1;
        }
    }
    recordRead(entry) {
        const at = this.now();
        entry.lastAccess = at;
        if (!Array.isArray(entry.reads)) entry.reads = [];
        entry.reads.push(at);
        if (entry.reads.length > MAX_WEIGHT * 4) entry.reads = entry.reads.filter((t) => at - t <= DEMAND_WINDOW_MS).slice(-MAX_WEIGHT);
    }
    /** The least valuable member: lowest LRU score, then oldest age. */
    victim() {
        let chosen = null, chosenKey = null, chosenScore = Infinity;
        for (const [file, entry] of this.entries) {
            const score = this.priority(entry);
            if (chosen == null || score < chosenScore || (score === chosenScore && Number(entry.at) < Number(chosen.at))) {
                chosen = entry; chosenKey = file; chosenScore = score;
            }
        }
        return chosenKey == null ? null : [chosenKey, chosen];
    }
    touch(epoch, name, viewers = 1) {
        this.beginRecovery();
        if (!this.trusted) return false;
        try {
            const file = this.pathOf(epoch, name);
            const entry = this.entries.get(file);
            if (!entry) return false;
            this.touchEntry(entry, viewers);
            return true;
        } catch { return false; }
    }
    pathOf(epoch, name) {
        if (!this.root || !EPOCH.test(epoch) || !NAME.test(name)) throw new Error('Invalid ring member');
        return path.join(this.root, epoch, name);
    }
    run(fn) {
        const next = this.queue.catch(() => {}).then(fn);
        this.queue = next;
        return next;
    }
    /** Account a leftover temporary file whose unlink failed: its bytes still occupy RAM even if the final link is
     * evicted, so track them in pendingTemps until a reconcile unlinks the file. */
    async trackTemp(file, block, fallback = 0) {
        if (this.pendingTemps.has(file)) return;
        let charged = 0;
        try {
            const st = await fs.lstat(file);
            charged = Math.ceil(st.size / block) * block;
        } catch (e) {
            if (e.code === 'ENOENT') return;
            charged = fallback;
        }
        if (!(charged > 0)) return;
        this.pendingTemps.set(file, charged);
        this.used += charged;
    }
    /** Remove tracked leftover temporary files and release their bytes once they are really gone. A linked temp hard
     * link shares its inode's charge with the final entry, so removing it frees no accounting while the final exists. */
    async reconcileTemps() {
        for (const [file, charged] of [...this.pendingTemps]) {
            try { await fs.unlink(file); }
            catch (e) { if (e.code !== 'ENOENT') continue; }
            this.pendingTemps.delete(file);
            this.used -= charged;
        }
        for (const [final, temp] of [...this.linkedTemps]) {
            if (!this.entries.has(final)) { this.linkedTemps.delete(final); continue; }
            try { await fs.unlink(temp); }
            catch (e) { if (e.code !== 'ENOENT') continue; }
            this.linkedTemps.delete(final);
        }
    }
    /** Recover files that survived a restart off the publish path: reconcile valid parts (size, age, digest) and
     * account/clean crash-left temporary files so they cannot consume RAM outside the cap. Every known file size is
     * counted before hashing; an unreadable file or listing keeps accounting untrusted (admission off) for a retry,
     * never marking partial occupancy trusted. */
    async recover() {
        if (!this.root) return;
        if (!this.linkedTemps) this.linkedTemps = new Map();   // initialized in the constructor once #694 lands
        let epochDirs;
        try { epochDirs = await fs.readdir(this.root, { withFileTypes: true }); }
        catch (e) { if (e.code === 'ENOENT') return; throw e; }
        const hasAny = epochDirs.some((d) => d.isDirectory() && EPOCH.test(d.name));
        if (!hasAny) {
            for (const [file, charged] of [...this.pendingTemps]) {
                this.pendingTemps.delete(file); this.used -= charged;
            }
            return;
        }
        const state = await this.inspect(this.root).catch(() => null);
        if (!state?.block || !state.inodes) throw new Error('ring measurement unavailable');
        const seenTemps = new Set();
        const seenFinals = new Set();
        const tempFiles = [];
        for (const dir of epochDirs) {
            if (!dir.isDirectory() || !EPOCH.test(dir.name)) continue;
            const folder = path.join(this.root, dir.name);
            let files;
            try { files = await fs.readdir(folder, { withFileTypes: true }); }
            catch (e) { if (e.code === 'ENOENT') continue; throw e; }
            for (const f of files) {
                if (!f.isFile()) continue;
                const file = path.join(folder, f.name);
                if (NAME.test(f.name)) {
                    seenFinals.add(file);
                    let entry = this.entries.get(file);
                    if (entry && entry.digest) continue;
                    let st;
                    try { st = await fs.lstat(file); }
                    catch (e) {
                        if (e.code === 'ENOENT') {
                            if (entry) { this.entries.delete(file); this.used -= entry.charged; }
                            continue;
                        }
                        throw e;
                    }
                    const charged = Math.ceil(st.size / state.block) * state.block;
                    if (!entry) {
                        const at = Number(st.mtimeMs) || this.now();
                        entry = { digest: null, bytes: st.size, charged, at, lastAccess: at, viewers: 0, reads: [], seq: ++this.seq };
                        this.entries.set(file, entry);
                        this.used += charged;
                    } else if (entry.charged !== charged) {
                        this.used += charged - entry.charged;
                        entry.charged = charged; entry.bytes = st.size;
                        entry.at = Number(st.mtimeMs) || entry.at;
                        entry.lastAccess = Math.max(entry.lastAccess, entry.at);
                    }
                    // The known size is counted before hashing. If reading the contents fails, the entry stays
                    // counted with no digest and recovery rejects so admission remains off until a retry succeeds.
                    try { entry.digest = await hashFile(file); }
                    catch (e) {
                        if (e.code === 'ENOENT') { this.entries.delete(file); this.used -= entry.charged; continue; }
                        throw e;
                    }
                    continue;
                }
                if (f.name.endsWith('.tmp')) tempFiles.push({ folder, name: f.name, file });
            }
        }
        // Remove stale final entries whose file disappeared while its temporary hard link may survive; the temp path
        // below then receives and keeps the single charge until it can be unlinked.
        for (const [file, entry] of [...this.entries]) {
            if (seenFinals.has(file)) continue;
            try { await fs.lstat(file); continue; }
            catch (e) { if (e.code !== 'ENOENT') throw e; }
            this.entries.delete(file);
            this.linkedTemps.delete(file);
            this.used -= entry.charged;
        }
        // Process leftover temporary files after all final entries are reconciled: a temp hard link that shares a
        // surviving final file's inode is charged once by that entry (tracked in linkedTemps), never as an extra
        // pending temp charge; only standalone temp inodes get their own charge.
        for (const { folder, name, file } of tempFiles) {
            seenTemps.add(file);
            let linkedFinal = null;
            let tempSt;
            try { tempSt = await fs.lstat(file); }
            catch (e) { if (e.code === 'ENOENT') continue; throw e; }
            const m = /^(.*)\.\d+\.tmp$/.exec(name);
            if (m && NAME.test(m[1])) {
                const candidate = path.join(folder, m[1]);
                if (this.entries.has(candidate)) {
                    let finalSt = null;
                    try { finalSt = await fs.lstat(candidate); }
                    catch (e) {
                        if (e.code !== 'ENOENT') throw e;
                        // The final link vanished but this temp hard link survives: drop the stale entry and let the
                        // standalone path below keep the surviving temp charged until it is deleted.
                        const stale = this.entries.get(candidate);
                        if (stale) { this.entries.delete(candidate); this.used -= stale.charged; }
                        this.linkedTemps.delete(candidate);
                    }
                    if (finalSt && tempSt.dev === finalSt.dev && tempSt.ino === finalSt.ino) linkedFinal = candidate;
                }
            }
            if (linkedFinal) {
                try { await fs.unlink(file); this.linkedTemps.delete(linkedFinal); }
                catch (e) {
                    if (e.code === 'ENOENT') this.linkedTemps.delete(linkedFinal);
                    else this.linkedTemps.set(linkedFinal, file);
                }
                continue;
            }
            // A crash-left temporary file consumes RAM outside the entries map: account for it and remove it;
            // if it cannot be removed it stays counted (tracked across retries) so the cap remains honest.
            let charged = this.pendingTemps.get(file);
            if (charged === undefined) {
                let st;
                try { st = await fs.lstat(file); }
                catch (e) { if (e.code === 'ENOENT') continue; throw e; }
                charged = Math.ceil(st.size / state.block) * state.block;
                this.used += charged;
                this.pendingTemps.set(file, charged);
            }
            try {
                await fs.unlink(file);
                this.used -= charged;
                this.pendingTemps.delete(file);
            } catch (e) {
                if (e.code === 'ENOENT') { this.used -= charged; this.pendingTemps.delete(file); }
                // any other unlink failure leaves its bytes counted until a later recovery retries it
            }
        }
        // Pending temporary files that vanished between recovery attempts are no longer occupying RAM.
        for (const [file, charged] of [...this.pendingTemps]) {
            if (seenTemps.has(file)) continue;
            try { await fs.unlink(file); this.used -= charged; this.pendingTemps.delete(file); }
            catch (e) { if (e.code === 'ENOENT') { this.used -= charged; this.pendingTemps.delete(file); } }
        }
    }
    async evict(file, entry) {
        try { await fs.unlink(file); } catch (e) { if (e.code !== 'ENOENT') return false; }
        let surviving = null;
        const temp = this.linkedTemps.get(file);
        if (temp) {
            this.linkedTemps.delete(file);
            try { await fs.unlink(temp); }
            catch (e) { if (e.code !== 'ENOENT') surviving = temp; }
        }
        this.entries.delete(file);
        if (surviving && !this.pendingTemps.has(surviving)) {
            // Only the temp hard link holds the inode now: transfer the one charge to it instead of counting twice.
            this.pendingTemps.set(surviving, entry.charged);
        } else {
            this.used -= entry.charged;
        }
        if (this.pendingTemps.size || this.linkedTemps.size) await this.reconcileTemps();
        return true;
    }
    async prune() {
        this.beginRecovery();
        if (!this.trusted) return;
        return this.run(async () => {
            if (!this.trusted) return;
            if (this.pendingTemps.size || this.linkedTemps.size) await this.reconcileTemps();
            for (const [file, entry] of [...this.entries]) if (this.now() - entry.at >= this.retentionMs) await this.evict(file, entry);
            if (this.pendingTemps.size || this.linkedTemps.size) await this.reconcileTemps();
        });
    }
    async put(epoch, name, bytes, digest) {
        this.beginRecovery();
        if (!this.trusted) return false;   // accounting untrusted: fall back to the disk DVR, never block publish
        return this.run(async () => {
            if (!this.trusted) return false;
            if (this.pendingTemps.size || this.linkedTemps.size) await this.reconcileTemps();
            const final = this.pathOf(epoch, name);
            if (!Buffer.isBuffer(bytes) || !bytes.length || sha256(bytes) !== digest) return false;
            let state = await this.inspect(this.root).catch(() => null);
            if (!state?.block || !state.inodes) return false;
            if (this.entries.has(final)) return false;
            const charged = Math.ceil(bytes.length / state.block) * state.block;
            const floor = this.inspect === measure ? this.floor : 0; // injected fixture readings are already budget-adjusted
            if (charged > this.cap) return false;
            for (;;) {
                const room = Math.min(state.free, state.hostFree || os.freemem(), state.cgroupFree);
                if (!Number.isFinite(room)) return false;
                if (this.used + charged <= this.cap && room >= charged + floor) break;
                const next = this.victim();
                if (!next || !await this.evict(next[0], next[1])) return false;
                // Re-measure actual usage/free space after the unlink: tmpfs pages can be freed asynchronously.
                state = await this.inspect(this.root).catch(() => null);
                if (!state?.block || !state.inodes) return false;
            }
            await fs.mkdir(path.dirname(final), { mode: 0o750, recursive: true });
            // No other process should write this private RAM directory. Files
            // are linked into place exclusively, never served mid-write.
            const temp = final + '.' + process.pid + '.tmp';
            let linkedFinal = false;
            try {
                await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o640 });
                await fs.link(temp, final);
                linkedFinal = true;
                const now = this.now();
                this.entries.set(final, { digest, bytes: bytes.length, charged, at: now, lastAccess: now, viewers: 0, reads: [], seq: ++this.seq });
                this.used += charged;
                return true;
            } finally {
                let removed = false;
                try { await fs.unlink(temp); removed = true; }
                catch (e) { removed = e.code === 'ENOENT'; }
                if (!removed) {
                    if (linkedFinal) this.linkedTemps.set(final, temp);       // same inode: charged once by the final entry
                    else await this.trackTemp(temp, state.block, charged);   // standalone temp inode: separate charge
                }
                if (this.pendingTemps.size || this.linkedTemps.size) await this.reconcileTemps();
            }
        });
    }
    async has(epoch, name, digest, length) {
        this.beginRecovery();
        if (!this.trusted) return false;
        try {
            const file = this.pathOf(epoch, name), e = this.entries.get(file);
            if (!e || e.digest !== digest || e.bytes !== length || this.now() - e.at >= this.retentionMs) return false;
            const st = await fs.lstat(file);
            return st.isFile() && st.size === length;
        } catch { return false; }
    }
    async read(epoch, name, digest, { viewers } = {}) {
        this.beginRecovery();
        if (!this.trusted) return null;
        const file = this.pathOf(epoch, name);
        const e = this.entries.get(file);
        if (!e || !await this.has(epoch, name, digest, e.bytes)) return null;
        const bytes = await fs.readFile(file);
        if (bytes.length !== e.bytes || sha256(bytes) !== digest) return null;
        this.recordRead(e);
        if (viewers !== undefined) {
            const n = Math.floor(Number(viewers));
            if (Number.isFinite(n)) e.viewers = Math.min(MAX_WEIGHT, Math.max(1, n));
        }
        return bytes;
    }
}

module.exports = { Ring, CAP, HORIZON, FLOOR, DEMAND_WINDOW_MS, VIEWER_RECENCY_MS, EPOCH, NAME };
