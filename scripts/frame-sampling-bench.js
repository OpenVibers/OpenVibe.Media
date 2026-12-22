#!/usr/bin/env node
'use strict';

/* Offline D15 measurement. Synthetic pixels/signals only; this never opens a recording or a network connection. */
const { performance } = require('node:perf_hooks');

const WIDTH = 64, HEIGHT = 36;
const PIXELS = WIDTH * HEIGHT;
const TILE = { width: 160, height: 90 };
const SECOND = 1000;
const SHEET_SIZE = 4, MAX_SHEET_SPAN = 42000;
const POLICIES = Object.freeze([
    { name: 'fixed-5s' },
    { name: 'adaptive-0.40', threshold: 0.40, dedupe: true },
    { name: 'adaptive-0.60', threshold: 0.60, dedupe: true },
]);

const BACKGROUND = [23, 35, 48], RECOLOR = [139, 55, 28], ACCENT = [145, 170, 194], BADGE_COLOR = [240, 220, 50];
const BADGE = Object.freeze({ x: 49, y: 0, width: 8, height: 5 });

function pixels({ background = BACKGROUND, x = 20, accent = ACCENT, marker = false } = {}) {
    const out = Buffer.alloc(PIXELS * 3);
    for (let y = 0; y < HEIGHT; y++) for (let col = 0; col < WIDTH; col++) {
        const stripe = y >= 7 && y < 27 && col >= x && col < x + 16;
        const badge = marker && y >= BADGE.y && y < BADGE.y + BADGE.height && col >= BADGE.x && col < BADGE.x + BADGE.width;
        out.set(badge ? BADGE_COLOR : stripe ? accent : background, (y * WIDTH + col) * 3);
    }
    return out;
}

/**
 * Whether a still shows what a labelled moment introduced: the given color on every pixel of every region
 * (`every`), or on at least one pixel of one region. Judged on the pixels a pick would actually encode.
 */
function shows(image, { regions, color, every = true }) {
    if (!Buffer.isBuffer(image) || image.length !== PIXELS * 3) return false;
    const hits = (i) => image[i] === color[0] && image[i + 1] === color[1] && image[i + 2] === color[2];
    for (const { x, y, width, height } of regions) for (let row = y; row < y + height; row++) for (let col = x; col < x + width; col++) {
        const hit = hits((row * WIDTH + col) * 3);
        if (every && !hit) return false;
        if (!every && hit) return true;
    }
    return every;
}

function differenceHash(image) {
    let result = 0n;
    const luma = (x, y) => {
        const i = (y * WIDTH + x) * 3;
        return 299 * image[i] + 587 * image[i + 1] + 114 * image[i + 2];
    };
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        result = (result << 1n) | BigInt(luma(x * 7, y * 5) > luma((x + 1) * 7, y * 5));
    }
    return result;
}

function comparePixels(a, b) {
    let changed = 0, sum = 0;
    if (a === b) return { mean: 0, changed: 0 };
    for (let i = 0; i < a.length; i += 3) {
        const r = Math.abs(a[i] - b[i]), g = Math.abs(a[i + 1] - b[i + 1]), blue = Math.abs(a[i + 2] - b[i + 2]);
        sum += r + g + blue;
        if (Math.max(r, g, blue) >= 24) changed++;
    }
    return { mean: sum / (PIXELS * 3 * 255), changed: changed / PIXELS };
}

function hamming(a, b) {
    let bits = a ^ b, count = 0;
    while (bits) { count++; bits &= bits - 1n; }
    return count;
}

function visuallySame(a, b, hashA = differenceHash(a), hashB = differenceHash(b)) {
    if (hamming(hashA, hashB) > 2) return false;
    // The gradient hash alone misses recolors and flat fields; an independent color/local-change check is intentional.
    const d = comparePixels(a, b);
    return d.mean <= 0.012 && d.changed <= 0.01;
}

function unit(n) { return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0; }
function activity(row, last) {
    const d = last ? comparePixels(last.image, row.image) : { mean: 0, changed: 0 };
    const signals = {
        scene: unit(d.mean * 4 + d.changed * 0.7),
        chat: unit(row.chat) * 0.55,
        audio: unit(row.audio) * 0.85,
        viewers: unit(row.viewers) * 0.55,
    };
    const score = 1 - Object.values(signals).reduce((left, value) => left * (1 - value), 1);
    return { score, reasons: Object.entries(signals).filter(([, value]) => value >= 0.2).map(([kind]) => kind) };
}

/**
 * One stream's ordered observations. A row is an existing synthetic low-res observation, not an instruction
 * to decode. Only eligible presentation boundaries can supply a frame. Reuse here is a pixel/size estimate;
 * even a visually duplicate row still has its own time and would need its own production source witness.
 */
function plan(rows, policy) {
    let lastAt = -Infinity, lastRow = null, lastPick = null, lastDistinct = null;
    let quietSince = 0, busyUntil = -Infinity;
    const picks = [];
    for (const row of rows) {
        if (!Number.isSafeInteger(row.at) || row.at < 0 || row.at <= lastAt || !Buffer.isBuffer(row.image) || row.image.length !== PIXELS * 3) {
            throw new Error('Expected strictly ordered nonnegative millisecond observations and 64×36 RGB pixels');
        }
        lastAt = row.at;
        if (!lastRow || lastRow.epoch !== row.epoch) {
            lastRow = lastPick = lastDistinct = null;
            quietSince = row.at;
            busyUntil = -Infinity;
        }
        const { score, reasons } = activity(row, lastRow);
        lastRow = row;
        if (score >= 0.08) quietSince = row.at;
        if (score >= (policy.threshold ?? Infinity)) busyUntil = row.at + 4 * SECOND;
        const quiet = row.at - quietSince;
        const intervalMs = policy.threshold == null ? 5 * SECOND
            : row.at <= busyUntil ? SECOND
                : quiet >= 30 * SECOND ? 30 * SECOND
                    : quiet >= 15 * SECOND ? 15 * SECOND : 5 * SECOND;
        if (!row.eligible || (lastPick && row.at - lastPick.at < intervalMs)) continue;
        const hash = differenceHash(row.image);
        const same = policy.dedupe && lastDistinct && visuallySame(lastDistinct.row.image, row.image, lastDistinct.hash, hash);
        // `image` is what this pick would encode: the earlier still's pixels when it reuses them.
        lastPick = { at: row.at, epoch: row.epoch, score, reasons, intervalMs, row, pixelsAt: same ? lastDistinct.at : row.at,
            image: same ? lastDistinct.image : row.image, hash };
        if (!same) lastDistinct = lastPick;
        picks.push(lastPick);
    }
    return picks;
}

// Know the moment labels independently of the policy; a four-second keyframe pattern remains explicitly unselectable in between.
// Each visual moment says what a still must show to count; the small mark is the only change at its moment.
function fixtures(gopSeconds) {
    if (!Number.isInteger(gopSeconds) || gopSeconds < 1) throw new Error('GOP must be a positive number of seconds');
    const still = pixels();
    const recolored = pixels({ background: RECOLOR });
    const marked = pixels({ background: RECOLOR, marker: true });
    const rows = (seconds, at) => Array.from({ length: seconds + 1 }, (_, i) => ({
        at: i * SECOND, epoch: 0, eligible: i % gopSeconds === 0, ...at(i),
    }));
    const band = (x, width) => ({ x, y: 7, width, height: 20 });
    const visual = [
        // the stripe has left its resting columns 20–35
        { at: 17, look: { regions: [band(0, 20), band(36, WIDTH - 36)], color: ACCENT, every: false } },
        // the background below the stripe has turned
        { at: 32, look: { regions: [{ x: 0, y: 27, width: WIDTH, height: HEIGHT - 27 }], color: RECOLOR } },
        // the 8×5 mark is on screen
        { at: 41, look: { regions: [BADGE], color: BADGE_COLOR } },
    ];
    return [
        { name: 'static', moments: [], rows: rows(90, () => ({ image: still })) },
        { name: 'visual', moments: visual.map(({ at, look }) => ({ at: at * SECOND, epoch: 0, kind: 'visual', look })), rows: rows(55, (i) => ({
            image: i >= 41 ? marked : i >= 32 ? recolored : i >= 17 ? pixels({ x: (i * 7) % 43 }) : still,
        })) },
        { name: 'activity', moments: [33, 47, 61].map((at) => ({ at: at * SECOND, epoch: 0, kind: 'activity' })), rows: rows(75, (i) => ({
            image: still, chat: i === 33 ? 1 : 0, audio: i === 47 ? 1 : 0, viewers: i === 61 ? 1 : 0,
        })) },
    ];
}

const REACH_MS = 4 * SECOND;

/**
 * A pick reaches a moment only from the moment's own source (epoch), at or after it and within REACH_MS.
 * For a visual moment the pixels it would encode must also come from that window and show the change.
 */
function reaches(p, moment) {
    if (p.epoch !== moment.epoch || !(p.at >= moment.at) || p.at - moment.at > REACH_MS) return false;
    if (moment.kind !== 'visual') return true;
    return p.pixelsAt >= moment.at && p.pixelsAt <= p.at && shows(p.image, moment.look);
}

function metrics(rows, picks, moments) {
    for (const m of moments) {
        if (!Number.isSafeInteger(m.at) || !Number.isSafeInteger(m.epoch) || (m.kind === 'visual' && !m.look?.regions?.length)) {
            throw new Error('A moment needs a millisecond time, its source epoch and, if visual, what a still must show');
        }
    }
    const delays = moments.map((m) => {
        const hit = picks.find((p) => reaches(p, m));
        return hit ? hit.at - m.at : Infinity;
    });
    const covered = delays.filter((d) => d <= REACH_MS);
    return {
        probes: rows.length, eligible: rows.filter((r) => r.eligible).length,
        selected: picks.length, uniqueStills: picks.filter((p) => p.at === p.pixelsAt).length,
        reusedStills: picks.filter((p) => p.at !== p.pixelsAt).length,
        peakSelectedActivityScore: Number(Math.max(0, ...picks.map((p) => p.score || 0)).toFixed(4)),
        selectedReasons: picks.reduce((counts, p) => {
            for (const reason of p.reasons || []) counts[reason] = (counts[reason] || 0) + 1;
            return counts;
        }, {}),
        selectedIntervalsMs: [...new Set(picks.map((p) => p.intervalMs))].sort((a, b) => a - b),
        moments: moments.length, coveredWithin4s: covered.length, missedWithin4s: moments.length - covered.length,
        worstCoveredDelayMs: covered.length ? Math.max(...covered) : null,
    };
}

function spriteBatches(picks) {
    const sheets = [];
    let group = [];
    for (const p of picks) {
        if (group.length && (group[0].epoch !== p.epoch || p.at - group[0].at > MAX_SHEET_SPAN)) group = [];
        group.push(p);
        if (group.length === SHEET_SIZE) { sheets.push(group); group = []; }
    }
    return sheets; // a partial/expired batch is served as recent stills, not as a short sheet
}

async function codecSizes(picks, sharp = require('sharp')) {
    const raw = { width: WIDTH, height: HEIGHT, channels: 3 };
    const unique = new Map();
    let stillBytes = 0, spriteBytes = 0;
    const start = performance.now();
    for (const p of picks) {
        if (p.at !== p.pixelsAt) continue;
        const image = await sharp(p.row.image, { raw }).resize(640, 360).webp({ quality: 72 }).toBuffer();
        stillBytes += image.length;
        unique.set(p.at, image);
    }
    const sheets = spriteBatches(picks);
    for (const group of sheets) {
        const pieces = await Promise.all(group.map(async (p, i) => ({
            input: await sharp(unique.get(p.pixelsAt)).resize(TILE.width, TILE.height, { fit: 'contain', background: '#000' }).png().toBuffer(),
            left: i * TILE.width, top: 0,
        })));
        const bytes = await sharp({ create: {
            width: group.length * TILE.width, height: TILE.height, channels: 3, background: '#000',
        } }).composite(pieces).webp({ quality: 72 }).toBuffer();
        spriteBytes += bytes.length;
    }
    return { stillBytes, spriteBytes, sheets: sheets.length, codecWallMs: Math.round(performance.now() - start) };
}

async function main(argv) {
    if (argv.some((v) => v !== '--policy-only')) throw new Error('Usage: node scripts/frame-sampling-bench.js [--policy-only]');
    const codec = !argv.includes('--policy-only');
    const results = [];
    for (const gopSeconds of [1, 4]) for (const trace of fixtures(gopSeconds)) for (const policy of POLICIES) {
        const picks = plan(trace.rows, policy);
        results.push({ gopSeconds, trace: trace.name, policy: policy.name, ...metrics(trace.rows, picks, trace.moments),
            ...(codec ? await codecSizes(picks) : {}) });
    }
    console.log(JSON.stringify({ syntheticOnly: true, codec, results }, null, 2));
}

if (require.main === module) main(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exitCode = 1; });
module.exports = { POLICIES, BADGE, pixels, shows, differenceHash, visuallySame, plan, fixtures, reaches, metrics, spriteBatches, codecSizes };
