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

/** Run the command; resolves { code, stdout } (exit 1 = defer still prints its decision). Never rejects. */
function defaultRunner(argv) {
    return new Promise((resolve) => {
        execFile(argv[0], argv.slice(1), { timeout: TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout) => {
            resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, stdout: String(stdout || ''), error: err && typeof err.code !== 'number' ? err.message : null });
        });
    });
}

const unknown = (why) => ({ gate: 'on', batch: 'defer', storage: 'unknown', reasons: [`no headroom answer: ${why}`] });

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
    return { gate: 'on', batch, storage, reasons };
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

/** Tests: replace the command runner (null = the real one) and forget the cached answer. */
function _setRunner(fn) { runner = fn || defaultRunner; cached = null; pending = null; lastBatch = null; }

module.exports = { ask, last, parse, _setRunner };
