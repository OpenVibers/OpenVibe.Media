'use strict';
/**
 * Thumbnail variants (Media Fabric F4, docs/media-fabric.md §5): GET /t/:id?w=<width>&fmt=<format> answers the
 * thumbnail resized to a width on a fixed ladder and re-encoded, so a grid of cards downloads what it shows (a 640 px
 * JPEG of about 24 KB is about 13 KB as a 480 px WebP). A variant is a rebuildable derivative: made on its first
 * request, kept in a bounded local cache, and dropped least recently used when the cache is over its budget.
 *
 *   parse(query)  → null (no variant asked: the original), { w, fmt }, or { error }
 *                   w snaps up to the ladder (64, 96, 160, 320, 480, 640; never wider than the source); fmt is webp (the
 *                   default once w is given), avif, jpeg, or png up to 96 px. The format is named in the URL, never
 *                   negotiated from Accept: Cloudflare caches by URL and ignores Vary.
 *                   png is lossless, so its pixels are exactly what Media decoded and resized: a reader with only zlib
 *                   (Network's brand readback compares a stored picture with the approved mark) can read them. It is
 *                   kept to avatar sizes, where a PNG stays small (a 96 px square is at most its raw 37 KB); a source so
 *                   tall that its copy would pass four such squares gets no png (the original answers).
 *   createVariants({ dir, maxBytes, concurrency, sharp }) → { get(srcPath, spec) → { file, size, type } | null }
 *                   null when the cache is busy (more than `queueMax` waiting): the caller serves the original.
 *
 * The cache key holds the source's name and modification time, so a live thumbnail that is rewritten gets a fresh
 * variant (the old one ages out). Each variant is written to a temporary name and renamed, so a reader never sees a
 * partial file. The decoder refuses images over 40 megapixels.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { applyExifOrientation } = require('../images/orientation');

// 64 and 96 are avatar sizes (a 32 or 48 px avatar on a 2x screen); 320–640 are card thumbnails.
const LADDER = [64, 96, 160, 320, 480, 640];
const FORMATS = Object.freeze({ webp: 'image/webp', avif: 'image/avif', jpeg: 'image/jpeg', png: 'image/png' });
/** The widest png variant: past avatar sizes a lossless copy is many times the size of the others. */
const PNG_MAX_W = 96;
/** A png's most pixels: four 96 px squares (a tall picture's 96 px wide copy, at most 147 KB raw). The width alone does
 *  not bound it: a 100 × 390 000 strip asked at w=96 was a 51 MB png after 15 s of a variant slot, where WebP and JPEG
 *  refuse that height at once. Past this the png is not made and the original answers, as for any unmakeable variant. */
const PNG_MAX_PIXELS = PNG_MAX_W * PNG_MAX_W * 4;

/** The largest SVG drawn to pixels (a drawing is text; past this it is a bomb, not a picture). */
const SVG_MAX_BYTES = 2 * 1024 * 1024;

function parse(query = {}) {
    const hasW = query.w !== undefined && query.w !== '';
    const hasFmt = query.fmt !== undefined && query.fmt !== '';
    if (!hasW && !hasFmt) return null;
    const fmt = hasFmt ? String(query.fmt).toLowerCase() : 'webp';
    if (!FORMATS[fmt]) return { error: 'fmt must be webp, avif, jpeg or png' };
    let w = LADDER[LADDER.length - 1];
    if (hasW) {
        const n = Number(query.w);
        if (!Number.isInteger(n) || n < 1 || n > 4096) return { error: 'w must be a whole number of pixels from 1 to 4096' };
        w = LADDER.find((x) => x >= n) || LADDER[LADDER.length - 1];
    }
    if (fmt === 'png' && w > PNG_MAX_W) return { error: `fmt=png needs a w of ${PNG_MAX_W} or less` };
    return { w, fmt };
}

function createVariants({ dir, maxBytes = 512 * 1024 * 1024, concurrency = 2, queueMax = 64, sharp = null, log = console } = {}) {
    const inflight = new Map();   // key → promise of the made variant
    const waiting = [];
    let running = 0;
    let total = null;             // bytes in the cache, counted on first use

    const lib = () => sharp || require('sharp');
    const ensureDir = () => fs.mkdirSync(dir, { recursive: true });
    function count() {
        if (total !== null) return;
        ensureDir();
        total = 0;
        for (const f of fs.readdirSync(dir)) {
            try { total += fs.statSync(path.join(dir, f)).size; } catch { /* gone */ }
        }
    }
    async function slot(fn) {
        if (running >= concurrency) await new Promise((resolve) => waiting.push(resolve));
        running++;
        try { return await fn(); } finally {
            running--;
            const next = waiting.shift();
            if (next) next();
        }
    }
    /** Drop the least recently used variants until the cache is under 90 % of its budget. */
    function evict() {
        if (total <= maxBytes) return;
        const files = [];
        for (const f of fs.readdirSync(dir)) {
            if (f.endsWith('.tmp')) continue;
            try { const st = fs.statSync(path.join(dir, f)); files.push({ f, size: st.size, at: st.mtimeMs }); } catch { /* gone */ }
        }
        files.sort((a, b) => a.at - b.at);
        for (const x of files) {
            if (total <= maxBytes * 0.9) break;
            try { fs.unlinkSync(path.join(dir, x.f)); total -= x.size; } catch { /* gone */ }
        }
    }
    async function make(srcPath, key, spec, readImage = null) {
        const file = path.join(dir, key);
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        // An SVG is drawn from its bytes, never its path: from a path, librsvg resolves the drawing's relative references
        // against the store's directory (another object's file). Drawn at a density that covers the widest rung of the
        // ladder, then sized down; a drawing over SVG_MAX_BYTES is not drawn (the original answers).
        let img;
        if (spec.svg) {
            if (!readImage && fs.statSync(srcPath).size > SVG_MAX_BYTES) throw new Error(`an SVG over ${SVG_MAX_BYTES} bytes is not drawn`);
            const bytes = readImage ? await readImage() : fs.readFileSync(srcPath);
            if (!bytes) return null;
            if (!Buffer.isBuffer(bytes) || bytes.length > SVG_MAX_BYTES) throw new Error('Invalid SVG input');
            img = lib()(svgForDrawing(bytes), { density: 384, limitInputPixels: 40_000_000, failOn: 'error' });
        } else {
            img = applyExifOrientation(lib()(readImage ? await readImage() : srcPath, { limitInputPixels: 40_000_000, failOn: 'error' }));
        }
        if (spec.fmt === 'png') await refuseLargePng(img, spec.w);
        img = img.resize({ width: spec.w, withoutEnlargement: true });
        img = spec.fmt === 'avif' ? img.avif({ quality: 50, effort: 2 }) : spec.fmt === 'jpeg' ? img.jpeg({ quality: 80, mozjpeg: true })
            : spec.fmt === 'png' ? img.png({ compressionLevel: 9, palette: false }) : img.webp({ quality: 75 });
        await img.toFile(tmp);
        fs.renameSync(tmp, file);
        const size = fs.statSync(file).size;
        total += size;
        evict();
        return { file, size, type: FORMATS[spec.fmt] };
    }

    async function getOrMake(key, spec, create) {
        count();
        const file = path.join(dir, key);
        try {
            const hit = fs.statSync(file);
            const now = new Date();
            try { fs.utimesSync(file, now, now); } catch { /* evicted meanwhile */ }
            return { file, size: hit.size, type: FORMATS[spec.fmt], hit: true };
        } catch { /* not made yet */ }
        if (inflight.has(key)) return await inflight.get(key);
        if (running >= concurrency && waiting.length >= queueMax) return null;
        const p = slot(create).finally(() => inflight.delete(key));
        inflight.set(key, p);
        try { return await p; } catch (err) {
            log.warn(`[Thumbnails] variant ${key}: ${err.message}`);
            throw err;
        }
    }

    return {
        LADDER, FORMATS,
        stats: () => ({ bytes: total, running, waiting: waiting.length }),
        async get(srcPath, spec) {
            const st = fs.statSync(srcPath);
            const key = `${path.basename(srcPath)}.${Math.floor(st.mtimeMs)}.${spec.w}.${spec.fmt}${spec.svg ? '.svg' : ''}`;
            return getOrMake(key, spec, () => make(srcPath, key, spec));
        },
        async getThumbnail(name, st, spec, readImage) {
            // Same-time replacements must not reuse the old variant or put newer bytes under its key.
            const revision = `${st.dev}-${st.ino}-${st.mtimeNs}-${st.ctimeNs}-${st.size}`;
            const key = `${name}.${revision}.${spec.w}.${spec.fmt}`;
            return getOrMake(key, spec, () => make(null, key, spec, readImage));
        },
        async getRemoteSvg(objectId, contentHash, spec, readSvg) {
            // Object IDs are immutable, and the verified hash versions the bytes, not a URL or token.
            const version = crypto.createHash('sha256').update(objectId).update('\0').update(contentHash).digest('hex');
            const key = `remote-svg.${version}.${spec.w}.${spec.fmt}`;
            return getOrMake(key, spec, () => make(null, key, { ...spec, svg: true }, readSvg));
        },
    };
}

/** Throw before any pixel is decoded when the png of `img` at width `w` would hold more than PNG_MAX_PIXELS (its
 *  size from the header, turned for an EXIF orientation of 5 to 8, which swaps width and height). */
async function refuseLargePng(img, w) {
    const meta = await img.metadata();
    const turned = (meta.orientation || 1) >= 5;
    const sw = turned ? meta.height : meta.width, sh = turned ? meta.width : meta.height;
    if (!sw || !sh) throw new Error('a png variant needs the source size');
    const ow = Math.min(w, sw), oh = Math.max(1, Math.round((sh * ow) / sw));
    if (ow * oh > PNG_MAX_PIXELS) throw new Error(`a ${ow} x ${oh} png is past ${PNG_MAX_PIXELS} pixels`);
}

/**
 * The drawing's bytes as librsvg will take them. It refuses an element that names an attribute twice ("Attribute xmlns
 * redefined"): 11-18, Inventory's 120 item pictures say xmlns twice on <svg>, and none of their variants could be made.
 * On the root start tag each attribute keeps its first value; nothing else in the drawing changes.
 */
function svgForDrawing(buf) {
    const text = buf.toString('utf8');
    const m = /<svg\b[^>]*>/i.exec(text);
    if (!m) return buf;
    const seen = new Set();
    const tag = m[0].replace(/\s([A-Za-z_][\w:.-]*)\s*=\s*("[^"]*"|'[^']*')/g, (all, name) => {
        const k = name.toLowerCase();
        if (seen.has(k)) return '';
        seen.add(k);
        return all;
    });
    return tag === m[0] ? buf : Buffer.from(text.slice(0, m.index) + tag + text.slice(m.index + m[0].length), 'utf8');
}

module.exports = { parse, createVariants, LADDER, FORMATS, PNG_MAX_W, PNG_MAX_PIXELS, SVG_MAX_BYTES, svgForDrawing };
