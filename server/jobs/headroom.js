/**
 * OpenVibe.Media — ask the host whether batch work may run now (plan card 75, OPS-02).
 *
 * The host decides from today's measurements (disk free, 15-minute CPU, the worst event-loop p99, firing disk and
 * memory alerts), not from a nominal budget: `ovhost headroom --json` (OpenVibe.Host lib/headroom.js) answers
 *   batch    run | defer (with each reason)
 *   storage  offload | keep | unknown
 * Media asks it before it takes batch work: the worker's heavy lane (split, remux, CMAF, pack, renditions) and the R2
 * promotions of the tiering sweep wait while it says defer, and so do routine VOD offloads to B2 (vod-storage.js
 * hostOffloadPlan; its disk-pressure drain never waits). Storage offload moves finished recordings to B2 sooner. Critical work keeps its own lanes and never asks:
 * thumbnails and hashes (light), finalize, clip cuts, the composer's playback copy, and a thumbnail a request runs now.
 *
 * Off by default: with MEDIA_HEADROOM_CMD empty nothing is run and batch work goes on exactly as before. On, the
 * command runs without a shell, at most once per MEDIA_HEADROOM_CACHE_S; concurrent askers share one run. An answer
 * the command cannot give (it fails, times out, prints no decision, or Prometheus did not answer) defers batch work,
 * as the host's own exit code does: a missing reading is never counted as headroom.
 *
 * On /metrics (bind(), from observability.js), so a long run of defer shows in Report:
 *   media_headroom_answers_total{batch,storage,answered}  each command run (answered="false": it gave no decision)
 *   media_headroom_batch{action}                        1 on the latest answer's action (run | defer), 0 on the other
 *   media_headroom_defer_seconds                        how long batch work has been deferred, up to the latest answer
 *   media_headroom_held_total{work}                     each job held back while deferred, once per defer run
 *                                                       (heavy_job: the worker's heavy lane; r2_promotion: tiering;
 *                                                       vod_offload / vod_r2_promotion: the VOD sweep, vod-storage.js)
 * With MEDIA_HEADROOM_CMD empty or before the first answer the two gauges have no series: never a made-up value.
 */
'use strict';

const { execFile } = require('child_process');
const config = require('../config');

const TIMEOUT_MS = 10000;
const cfg = () => config.jobs;

let cached = null;        // { answer, atMs }
let pending = null;
let lastBatch = null;     // the batch action logged last, so a change is logged once
let runner = defaultRunner;
let deferSinceMs = null;  // the first answer of the current defer run
let lastAtMs = null;      // the latest answer
let counters = null;      // { answers, held } once bind() has a registry
const HELD_WORK = ['heavy_job', 'r2_promotion', 'vod_offload', 'vod_r2_promotion'];
const MAX_SEEN = 10000;
const heldSeen = Object.fromEntries(HELD_WORK.map((w) => [w, new Set()]));   // ids counted in this defer run

/** Run the command; resolves { code, stdout } (exit 1 = defer still prints its decision). Never rejects. */
function defaultRunner(argv) {
    return new Promise((resolve) => {
        execFile(argv[0], argv.slice(1), { timeout: TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout) => {
            resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, stdout: String(stdout || ''), error: err && typeof err.code !== 'number' ? err.message : null });
        });
    });
}

const unknown = (why) => ({ gate: 'on', batch: 'defer', storage: 'unknown', reasons: [`no headroom answer: ${why}`], answered: false });

/** The command's output → the answer Media acts on. Pure. */
function parse({ code, stdout, error }) {
    if (error) return unknown(String(error).slice(0, 200));
    let j;
    try { j = JSON.parse(stdout); } catch { return unknown(`exit ${code}, no JSON decision`); }
    if (j && j.ok === false) return unknown('Prometheus did not answer');
    const d = j && (j.decision || j);
    const batch = d && d.batch && d.batch.action;
    if (batch !== 'run' && batch !== 'defer') return unknown(`exit ${code}, no batch decision`);
    const storage = d.storage && ['offload', 'keep', 'unknown'].includes(d.storage.action) ? d.storage.action : 'unknown';
    const reasons = Array.isArray(d.batch.reasons) ? d.batch.reasons.map((r) => String(r).slice(0, 200)).slice(0, 10) : [];
    return { gate: 'on', batch, storage, reasons, answered: true };
}

function argvOf(cmd) {
    return String(cmd || '').trim().split(/\s+/).filter(Boolean);
}

/** The current decision: { gate: 'off'|'on', batch: 'run'|'defer', storage, reasons, asked_at }. Never throws. */
async function ask({ now = Date.now() } = {}) {
    const argv = argvOf(cfg().headroomCmd);
    if (!argv.length) return { gate: 'off', batch: 'run', storage: 'unknown', reasons: [], asked_at: null };
    if (cached && now - cached.atMs < cfg().headroomCacheS * 1000) return cached.answer;
    if (!pending) {
        pending = (async () => {
            let answer;
            try { answer = parse(await runner(argv)); } catch (err) { answer = unknown(err.message); }
            answer.asked_at = new Date(now).toISOString();
            cached = { answer, atMs: now };
            lastAtMs = now;
            if (answer.batch === 'defer') { if (deferSinceMs == null) deferSinceMs = now; }
            else { deferSinceMs = null; for (const seen of Object.values(heldSeen)) seen.clear(); }
            if (counters) counters.answers.inc({ batch: answer.batch, storage: answer.storage, answered: String(answer.answered) });
            if (answer.batch !== lastBatch) {
                lastBatch = answer.batch;
                if (answer.batch === 'defer') console.warn(`[Jobs] batch work waits for headroom: ${answer.reasons.join('; ') || 'defer'}`);
                else console.log('[Jobs] headroom: batch work may run');
            }
            return answer;
        })().finally(() => { pending = null; });
    }
    return pending;
}

/** The last answer (worker status), or null before the first ask. */
function last() { return cached ? cached.answer : null; }

/**
 * Count the jobs `work` leaves waiting because the latest answer defers: each id once per defer run, so a job the
 * worker passes over on every poll counts once. Nothing while the gate is off or the latest answer says run. → n new.
 * `all`: `ids` is every id this work holds right now (the worker's heavy lane, queue.dueIds with no limit). Past
 * MAX_SEEN remembered ids, those not in the list (claimed, cancelled, not due) are forgotten, never one still held: clearing
 * them all counted every still-held job again at the next poll. Other callers pass the few a pass held (bounded by
 * their own limits); past MAX_SEEN the oldest remembered are forgotten first.
 */
function held(work, ids, { all = false } = {}) {
    const seen = heldSeen[work];
    if (!seen || !argvOf(cfg().headroomCmd).length || !cached || cached.answer.batch !== 'defer') return 0;
    const list = (ids || []).map(String);
    let n = 0;
    for (const k of list) {
        if (seen.has(k)) continue;
        seen.add(k);
        n++;
    }
    if (seen.size > MAX_SEEN) {
        if (all) { const now = new Set(list); for (const k of seen) if (!now.has(k)) seen.delete(k); }
        else for (const k of seen) { if (seen.size <= MAX_SEEN) break; seen.delete(k); }
    }
    if (n && counters) counters.held.inc({ work }, n);
    return n;
}

/** Register the headroom metrics on the /metrics registry (observability.domainMetrics). */
function bind(registry) {
    const gateOn = () => argvOf(cfg().headroomCmd).length > 0 && !!cached;
    counters = {
        answers: registry.counter({ name: 'media_headroom_answers_total', help: "The host's headroom answers Media asked for batch work, by batch action, storage action and whether the command gave a decision (answered false: no decision, which defers too)", labelNames: ['batch', 'storage', 'answered'] }),
        held: registry.counter({ name: 'media_headroom_held_total', help: 'Batch jobs held back while the host said defer, each once per defer run: heavy_job (worker heavy lane), r2_promotion (tiering sweep), vod_offload or vod_r2_promotion (VOD sweep)', labelNames: ['work'] }),
    };
    for (const work of HELD_WORK) counters.held.inc({ work }, 0);
    registry.gauge({
        name: 'media_headroom_batch', help: "1 on the latest headroom answer's batch action (run or defer), 0 on the other; no series while MEDIA_HEADROOM_CMD is empty", labelNames: ['action'],
        collect: () => (gateOn() ? ['run', 'defer'].map((action) => ({ labels: { action }, value: cached.answer.batch === action ? 1 : 0 })) : null),
    });
    registry.gauge({
        name: 'media_headroom_defer_seconds', help: 'How long batch work has been deferred without a run answer, up to the latest answer (0 while it may run)',
        collect: () => (gateOn() ? (deferSinceMs == null ? 0 : Math.max(0, lastAtMs - deferSinceMs) / 1000) : null),
    });
}

/** Tests: replace the command runner (null = the real one) and forget the cached answer. */
function _setRunner(fn) {
    runner = fn || defaultRunner; cached = null; pending = null; lastBatch = null; deferSinceMs = null; lastAtMs = null;
    for (const seen of Object.values(heldSeen)) seen.clear();
}

module.exports = { ask, last, parse, held, bind, MAX_SEEN, _setRunner };
