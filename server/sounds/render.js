/**
 * OpenVibe.Media — a sound recipe → one ffmpeg -filter_complex (docs/sounds.md).
 *
 * Each part is its own input, seeked to its range (-ss/-t before -i: decoded from the nearest earlier packet and cut
 * exactly), resampled to 48 kHz in the recipe's channel layout, trimmed (atrim/asetpts) and faded (afade). Parts are
 * joined in order: concat, acrossfade for a crossfade, apad for a gap. Loudness is EBU R128 `loudnorm` in two passes
 * (measure, then a linear gain to the target); an output over 20 minutes takes one pass (about 1 LU less exact) so a
 * long render does not decode twice. The sources are only read.
 */
'use strict';

const { timeline } = require('./recipe');

const TWO_PASS_MAX_MS = 20 * 60 * 1000;
const TRUE_PEAK = -1.5;
const LRA = 11;
const s = (ms) => (ms / 1000).toFixed(3);

const ENCODE = {
    m4a: (ch) => ['-c:a', 'aac', '-b:a', ch === 1 ? '96k' : '128k', '-movflags', '+faststart', '-f', 'mp4'],
    opus: (ch) => ['-c:a', 'libopus', '-b:a', ch === 1 ? '64k' : '96k', '-f', 'ogg'],
    mp3: () => ['-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3'],
    wav: () => ['-c:a', 'pcm_s16le', '-f', 'wav'],
    flac: () => ['-c:a', 'flac', '-f', 'flac'],
};

/** The graph without its loudness step: `[mix]` is the joined audio. */
function graph(recipe) {
    const layout = recipe.out.channels === 2 ? 'stereo' : 'mono';
    const chains = recipe.parts.map((p, i) => {
        const len = p.to_ms - p.from_ms;
        const fades = [
            p.fade_in_ms ? `afade=t=in:st=0:d=${s(p.fade_in_ms)}` : null,
            p.fade_out_ms ? `afade=t=out:st=${s(len - p.fade_out_ms)}:d=${s(p.fade_out_ms)}` : null,
        ].filter(Boolean);
        return `[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=${layout},`
            + `atrim=duration=${s(len)},asetpts=N/SR/TB${fades.length ? `,${fades.join(',')}` : ''}[p${i}]`;
    });
    let cur = 'p0';
    recipe.parts.forEach((p, i) => {
        if (i === 0) return;
        const next = `j${i}`;
        if (p.join && p.join.crossfade_ms) chains.push(`[${cur}][p${i}]acrossfade=d=${s(p.join.crossfade_ms)}:c1=tri:c2=tri[${next}]`);
        else if (p.join && p.join.gap_ms) chains.push(`[${cur}]apad=pad_dur=${s(p.join.gap_ms)}[g${i}];[g${i}][p${i}]concat=n=2:v=0:a=1[${next}]`);
        else chains.push(`[${cur}][p${i}]concat=n=2:v=0:a=1[${next}]`);
        cur = next;
    });
    chains.push(`[${cur}]anull[mix]`);
    return chains.join(';');
}

/** The input arguments: one seeked input per part. `inputs[i]` = { input, remote } for part i. */
function inputArgs(recipe, inputs) {
    return recipe.parts.flatMap((p, i) => [
        ...(inputs[i].remote ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '10'] : []),
        '-ss', s(p.from_ms), '-t', s(p.to_ms - p.from_ms), '-i', inputs[i].input,
    ]);
}

function loudnormFilter(target, measured) {
    const base = `loudnorm=I=${target}:TP=${TRUE_PEAK}:LRA=${LRA}`;
    if (!measured) return `${base}:print_format=json`;
    return `${base}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}`
        + `:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true:print_format=json`;
}

/** The last JSON object loudnorm printed, or null. */
function parseLoudnorm(stderr) {
    const all = [...String(stderr || '').matchAll(/\{[^{}]*"input_i"[^{}]*\}/g)];
    if (!all.length) return null;
    try {
        const j = JSON.parse(all[all.length - 1][0]);
        return Number.isFinite(Number(j.input_i)) ? j : null;
    } catch { return null; }
}

/**
 * Render `recipe` to `out` in `format`. `ffmpeg(args, opts)` is jobs/derive.js's runner. → { loudness } or throws.
 * loudness: { target, passes, measured_i } (null when the recipe keeps the loudness as it is).
 */
async function render({ recipe, inputs, format, out, comment, ffmpeg, signal, timeoutMs }) {
    if (!ENCODE[format]) throw new Error(`unknown format ${format}`);
    const base = graph(recipe);
    const ins = inputArgs(recipe, inputs);
    const target = recipe.out.loudness_lufs;
    const fail = (r, what) => {
        const err = new Error(`${what}: ffmpeg exited ${r.code}: ${String(r.stderr).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
        err.code = 'ffmpeg_failed';
        return err;
    };
    let measured = null;
    let passes = 0;
    if (target != null && timeline(recipe).duration_ms <= TWO_PASS_MAX_MS) {
        const r = await ffmpeg(['-y', '-nostdin', '-hide_banner', '-nostats', '-v', 'info', ...ins,
            '-filter_complex', `${base};[mix]${loudnormFilter(target, null)}[out]`, '-map', '[out]', '-f', 'null', '-'], { signal, timeoutMs });
        if (!r.ok) throw fail(r, 'loudness pass');
        measured = parseLoudnorm(r.stderr);
        passes = 1;
    }
    // Silence measures as -inf: there is nothing to make even, so it is left as it is.
    const level = target == null || (passes && !measured) ? 'anull' : loudnormFilter(target, measured);
    const r = await ffmpeg(['-y', '-nostdin', '-hide_banner', '-nostats', '-v', 'error', ...ins,
        '-filter_complex', `${base};[mix]${level},aresample=48000,asetpts=N/SR/TB,atrim=duration=${s(timeline(recipe).duration_ms)}[out]`, '-map', '[out]', '-map_metadata', '-1',
        '-ar', '48000', '-ac', String(recipe.out.channels), '-metadata', `comment=${comment}`, ...ENCODE[format](recipe.out.channels), out],
    { signal, timeoutMs });
    if (!r.ok) throw fail(r, 'render');
    return { loudness: target == null ? null : { target, passes: level === 'anull' ? 0 : passes + 1, measured_i: measured ? Number(measured.input_i) : null } };
}

module.exports = { graph, inputArgs, loudnormFilter, parseLoudnorm, render, ENCODE, TWO_PASS_MAX_MS };
