'use strict';
/**
 * OpenVibe.Media — how long the event loop stood still, and what was under way then.
 *
 * On 2026-12-30 /api/ready went unanswered three times; at the last one `SELECT 1` took 5,136 ms by its own log on an
 * idle database: the process itself had stopped. A timer every INTERVAL_MS measures how late it fires; that lateness is
 * a pause in which no request, no query answer and no other timer ran. The longest pause of the last minute is in
 * /api/ready's details (`event_loop`), and a pause of LOG_MS or more is logged with the work that ran meanwhile: the jobs
 * of this process and the timed sweeps, each named through during().
 *
 *   start() / stop()       the timer (unref'd: it never keeps the process alive)
 *   during(name, fn)       run fn with `name` counted as under way
 *   status()               { longest_pause_ms_1m, at, during } (nulls before the first minute's pause)
 */
const { performance } = require('perf_hooks');

const INTERVAL_MS = 100;
const WINDOW_MS = 60 * 1000;
const LOG_MS = 1000;
const KEEP_MS = 20;            // shorter lateness is timer jitter: not kept

const active = new Map();      // token → name, the work under way now
let since = new Set();         // names under way at some point since the last beat
let pauses = [];               // { at (epoch ms), ms, during } of the last WINDOW_MS, oldest first
let timer = null;
let last = 0;
let next = 0;

function beat() {
    const now = performance.now();
    const ms = Math.round(now - last - INTERVAL_MS);
    last = now;
    const names = [...new Set([...since, ...active.values()])];
    since = new Set(active.values());
    if (ms >= KEEP_MS) record(ms, names);
}

function record(ms, names, at = Date.now()) {
    // Dropped here as well as in status(): /api/ready is read at a deploy, and the list must not grow between two.
    while (pauses.length && at - pauses[0].at >= WINDOW_MS) pauses.shift();
    pauses.push({ at, ms, during: names });
    if (ms >= LOG_MS) console.warn(`[Loop] the event loop stood still ${ms} ms, during: ${names.length ? names.join(', ') : 'no named work'}`);
}

function start() {
    if (timer) return;
    last = performance.now();
    timer = setInterval(beat, INTERVAL_MS);
    if (timer.unref) timer.unref();
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
}

async function during(name, fn) {
    const token = ++next;
    active.set(token, String(name));
    since.add(String(name));
    try { return await fn(); } finally { active.delete(token); }
}

function status(now = Date.now()) {
    pauses = pauses.filter((p) => now - p.at < WINDOW_MS);
    const top = pauses.reduce((m, p) => (!m || p.ms > m.ms ? p : m), null);
    return { longest_pause_ms_1m: top ? top.ms : timer ? 0 : null, at: top ? new Date(top.at).toISOString() : null, during: top ? top.during : [] };
}

module.exports = { start, stop, during, status, record, LOG_MS };
