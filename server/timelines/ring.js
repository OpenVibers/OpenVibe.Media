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
    }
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
    /** Reconcile files that survived a restart so they count toward the cap and eviction (metadata recovered from disk). */
    async reconcile(state) {
        if (!this.root || !state?.block) return;
        const seen = new Set();
        let epochs = [];
        try { epochs = await fs.readdir(this.root, { withFileTypes: true }); } catch { epochs = []; }
        for (const dir of epochs) {
            if (!dir.isDirectory() || !EPOCH.test(dir.name)) continue;
            const folder = path.join(this.root, dir.name);
            let files = [];
            try { files = await fs.readdir(folder, { withFileTypes: true }); } catch { files = []; }
            for (const f of files) {
                if (!f.isFile() || !NAME.test(f.name)) continue;
                const file = path.join(folder, f.name);
                seen.add(file);
                if (this.entries.has(file)) continue;
                try {
                    const st = await fs.lstat(file);
                    const digest = await hashFile(file);
                    const charged = Math.ceil(st.size / state.block) * state.block;
                    const at = Number(st.mtimeMs) || this.now();
                    this.entries.set(file, { digest, bytes: st.size, charged, at, lastAccess: at, viewers: 0, reads: [], seq: ++this.seq });
                    this.used += charged;
                } catch { /* gone or unreadable */ }
            }
        }
        for (const [file, entry] of [...this.entries]) {
            if (seen.has(file)) continue;
            let alive = false;
            try { const st = await fs.lstat(file); alive = st.isFile() && st.size === entry.bytes; } catch { alive = false; }
            if (!alive) { this.entries.delete(file); this.used -= entry.charged; }
        }
    }
    async evict(file, entry) {
        try { await fs.unlink(file); } catch (e) { if (e.code !== 'ENOENT') return false; }
        this.entries.delete(file);
        this.used -= entry.charged;
        return true;
    }
    async prune() {
        return this.run(async () => {
            const state = await this.inspect(this.root).catch(() => null);
            if (state) await this.reconcile(state);
            for (const [file, entry] of [...this.entries]) if (this.now() - entry.at >= this.retentionMs) await this.evict(file, entry);
        });
    }
    async put(epoch, name, bytes, digest) {
        return this.run(async () => {
            const final = this.pathOf(epoch, name);
            if (!Buffer.isBuffer(bytes) || !bytes.length || sha256(bytes) !== digest) return false;
            let state = await this.inspect(this.root).catch(() => null);
            if (!state?.block || !state.inodes) return false;
            await this.reconcile(state);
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
            try {
                await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o640 });
                await fs.link(temp, final);
                const now = this.now();
                this.entries.set(final, { digest, bytes: bytes.length, charged, at: now, lastAccess: now, viewers: 0, reads: [], seq: ++this.seq });
                this.used += charged;
                return true;
            } finally { await fs.unlink(temp).catch(() => {}); }
        });
    }
    async has(epoch, name, digest, length) {
        try {
            const file = this.pathOf(epoch, name), e = this.entries.get(file);
            if (!e || e.digest !== digest || e.bytes !== length || this.now() - e.at >= this.retentionMs) return false;
            const st = await fs.lstat(file);
            return st.isFile() && st.size === length;
        } catch { return false; }
    }
    async read(epoch, name, digest, { viewers } = {}) {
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
