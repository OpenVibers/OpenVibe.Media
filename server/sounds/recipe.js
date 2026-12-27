/**
 * OpenVibe.Media — the sound recipe (`media.sound-recipe@1`, docs/sounds.md): validate, canonicalise, hash, and work out
 * the output duration and the cut map. Pure: no database and no ffmpeg.
 *
 * This release renders parts (cut), joins (plain, crossfade, gap), fades and `out` (loudness, channels). The other
 * recipe fields of the plan (bleep/mute, take, speed, bed, clean) answer 422 sound.not_yet. Pitch or formant shifting,
 * reversing, voice conversion and parts under 250 ms are refused for good (422 sound.refused): cuts are always shown,
 * and very short parts are how words get spliced into sentences nobody said.
 */
'use strict';

const crypto = require('crypto');
const { canonical } = require('../jobs/queue');

const RENDERER_VERSION = 'r1';
const MAX_BODY_BYTES = 32 * 1024;
const MAX_PARTS = 64;
const MAX_SOURCES = 16;
const MIN_PART_MS = 250;
const MAX_PART_MS = 30 * 60 * 1000;
const MAX_OUTPUT_MS = 60 * 60 * 1000;            // anyone's sources
const MAX_OWN_OUTPUT_MS = 4 * 3600 * 1000;       // every source is the maker's own
const MAX_CROSSFADE_MS = 5000;
const MAX_GAP_MS = 10000;
const MAX_FADE_MS = 10000;
const LOUDNESS_TARGETS = [-16, -14, -23];
const FORMATS = { m4a: 'audio/mp4', opus: 'audio/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac' };
const PLAYBACK_FORMAT = 'm4a';
const OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;

const NOT_YET = new Set(['mute', 'take', 'speed', 'bed', 'clean']);
const REFUSED = new Set(['pitch', 'formant', 'reverse', 'voice', 'tts']);
const TOP = new Set(['v', 'parts', 'out']);
const PART = new Set(['src', 'from_ms', 'to_ms', 'fade_in_ms', 'fade_out_ms', 'join']);

class SoundError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const invalid = (msg) => new SoundError(400, 'media.sound.invalid', msg);

function int(v, name, min, max) {
    if (!Number.isInteger(v) || v < min || v > max) throw invalid(`${name} must be a whole number from ${min} to ${max}`);
    return v;
}

function keysOf(obj, allowed, where) {
    for (const k of Object.keys(obj)) {
        if (REFUSED.has(k)) throw new SoundError(422, 'sound.refused', `${where}${k} is refused: OpenVibe never changes how someone's voice sounds or plays it backwards`);
        if (NOT_YET.has(k)) throw new SoundError(422, 'sound.not_yet', `${where}${k} is not available yet`);
        if (!allowed.has(k)) throw invalid(`${where}${k} is not a recipe field`);
    }
}

/** A recipe as sent → the normalised recipe (defaults filled in, only known fields), or a SoundError. */
function validate(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('recipe must be an object');
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_BODY_BYTES) throw invalid(`recipe must be at most ${MAX_BODY_BYTES / 1024} KB`);
    keysOf(raw, TOP, '');
    if (raw.v !== 1) throw invalid('recipe.v must be 1');
    if (!Array.isArray(raw.parts) || raw.parts.length < 1 || raw.parts.length > MAX_PARTS) throw invalid(`recipe.parts must hold 1 to ${MAX_PARTS} parts`);
    const parts = raw.parts.map((p, i) => {
        const where = `parts[${i}].`;
        if (!p || typeof p !== 'object' || Array.isArray(p)) throw invalid(`parts[${i}] must be an object`);
        keysOf(p, PART, where);
        if (!OBJECT_ID.test(String(p.src || ''))) throw invalid(`${where}src must be a Media object id (med_…)`);
        const from = int(p.from_ms, `${where}from_ms`, 0, Number.MAX_SAFE_INTEGER);
        const to = int(p.to_ms, `${where}to_ms`, 1, Number.MAX_SAFE_INTEGER);
        if (to <= from) throw invalid(`${where}to_ms must be after from_ms`);
        const len = to - from;
        if (len < MIN_PART_MS) throw new SoundError(422, 'sound.refused', `${where} is ${len} ms: a part is at least ${MIN_PART_MS} ms`);
        if (len > MAX_PART_MS) throw invalid(`${where} is longer than ${MAX_PART_MS / 60000} minutes`);
        const out = { src: p.src, from_ms: from, to_ms: to };
        for (const f of ['fade_in_ms', 'fade_out_ms']) {
            if (p[f] != null && p[f] !== 0) out[f] = int(p[f], where + f, 0, Math.min(MAX_FADE_MS, len));
        }
        if (p.join != null) {
            if (i === 0) throw invalid('parts[0] has nothing to join to');
            const j = p.join;
            if (!j || typeof j !== 'object' || Array.isArray(j) || Object.keys(j).some((k) => !['crossfade_ms', 'gap_ms'].includes(k))) {
                throw invalid(`${where}join is { crossfade_ms } or { gap_ms }`);
            }
            if (j.crossfade_ms != null && j.gap_ms != null) throw invalid(`${where}join is a crossfade or a gap, not both`);
            if (j.crossfade_ms != null) {
                const prev = raw.parts[i - 1];
                const most = Math.min(MAX_CROSSFADE_MS, len - 1, Number(prev.to_ms) - Number(prev.from_ms) - 1);
                out.join = { crossfade_ms: int(j.crossfade_ms, `${where}join.crossfade_ms`, 1, Math.max(1, most)) };
            } else if (j.gap_ms != null) {
                out.join = { gap_ms: int(j.gap_ms, `${where}join.gap_ms`, 1, MAX_GAP_MS) };
            }
        }
        return out;
    });
    if (new Set(parts.map((p) => p.src)).size > MAX_SOURCES) throw invalid(`a recipe quotes at most ${MAX_SOURCES} sources`);
    const o = raw.out == null ? {} : raw.out;
    if (typeof o !== 'object' || Array.isArray(o)) throw invalid('recipe.out must be an object');
    keysOf(o, new Set(['loudness_lufs', 'channels']), 'out.');
    if (o.loudness_lufs !== undefined && o.loudness_lufs !== null && !LOUDNESS_TARGETS.includes(o.loudness_lufs)) {
        throw invalid(`out.loudness_lufs is one of ${LOUDNESS_TARGETS.join(', ')}, or null to leave the loudness as it is`);
    }
    if (o.channels !== undefined && ![1, 2].includes(o.channels)) throw invalid('out.channels is 1 or 2');
    const recipe = { v: 1, parts, out: { loudness_lufs: o.loudness_lufs === undefined ? -16 : o.loudness_lufs, channels: o.channels || 1 } };
    const { duration_ms: total } = timeline(recipe);
    if (total > MAX_OWN_OUTPUT_MS) throw invalid(`a sound is at most ${MAX_OWN_OUTPUT_MS / 3600000} hours long`);
    return recipe;
}

/**
 * The output's length and where its cuts are, from the recipe's arithmetic: each part adds its length, a crossfade
 * overlaps the two parts by its length, a gap adds silence. A cut sits where the next part starts to be heard (a
 * crossfade) or where the previous one ends (a gap or a plain join). One part with no edits has no cuts.
 */
function timeline(recipe) {
    let cursor = 0;
    const cuts = [];
    recipe.parts.forEach((p, i) => {
        const len = p.to_ms - p.from_ms;
        if (i === 0) { cursor = len; return; }
        const xf = (p.join && p.join.crossfade_ms) || 0;
        const gap = (p.join && p.join.gap_ms) || 0;
        const at = cursor - xf;
        cuts.push({ at_ms: at, kind: xf ? 'crossfade' : gap ? 'gap' : 'join', from: `${p.src}:${p.from_ms}` });
        cursor = at + gap + len;
    });
    return { duration_ms: cursor, cuts, moments: recipe.parts.map((p) => `${p.src}:${p.from_ms}-${p.to_ms}`) };
}

/** Which bytes an object holds now: a re-cut clip, a replaced upload or a new content hash is a new generation. */
function generation(obj, fileVersion = null) {
    return crypto.createHash('sha256').update([obj.id, obj.content_hash || '', fileVersion || '', obj.size_bytes || 0].join('|')).digest('hex').slice(0, 16);
}

/** sha256("sound.render@1\n" + renderer + "\n" + canonical(recipe with each src as {id, generation}) + "\n" + format). */
function renderKey(recipe, generations, format) {
    const pinned = { ...recipe, parts: recipe.parts.map((p) => ({ ...p, src: { id: p.src, generation: generations[p.src] } })) };
    return crypto.createHash('sha256').update(`sound.render@1\n${RENDERER_VERSION}\n${canonical(pinned)}\n${format}`).digest('hex');
}

function bodyHash(recipe) {
    return crypto.createHash('sha256').update(canonical(recipe)).digest('hex');
}

module.exports = {
    RENDERER_VERSION, MAX_PARTS, MAX_SOURCES, MIN_PART_MS, MAX_PART_MS, MAX_OUTPUT_MS, MAX_OWN_OUTPUT_MS, FORMATS, PLAYBACK_FORMAT,
    SoundError, validate, timeline, generation, renderKey, bodyHash,
};
