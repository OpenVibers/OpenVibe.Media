'use strict';
/**
 * C2PA content credentials for the thumbnails Media publishes (plan-agent-web-1220 §Open 11): a stored thumbnail
 * JPEG gains a signed manifest (creator tool + `c2pa.edited` action by the Media pipeline) so a viewer can tell
 * where the picture came from. Signing is delegated to a configured c2patool binary (never hand-rolled crypto);
 * the bundled signer.js signs the claim bytes with the deployment's key.
 *
 * Everything is env-gated through config.c2pa (MEDIA_C2PA_TOOL / _CERT / _KEY, optional _SIGNER / _GENERATOR /
 * _SETTINGS). Unconfigured — the CI and dev default — is a silent no-op: thumbnails stay unsigned and servable,
 * exactly as before. A configured-but-failing sign also leaves the original bytes untouched and servable; it only
 * warns. The signed file replaces the original by rename, so a reader never sees a partial JPEG.
 *
 *   createSigner({ tool, cert, key, signer?, generator?, settings?, log? })
 *     → { configured, signJpeg(file, { title? }) → { signed, reason? }, signSoon(file, opts) }
 *   signSoon      fire-and-forget twin for synchronous callers, deduped per path while a sign is in flight.
 *   signJpegFile  the config-driven default signer's signSoon, for the thumbnail write points.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SIGN_TIMEOUT_MS = 30 * 1000;

function manifestFor({ title, generator, certPath }) {
    const manifest = {
        claim_generator: generator,
        assertions: [
            { label: 'stds.creator-tool', data: generator },
            {
                label: 'c2pa.actions',
                data: { actions: [{ action: 'c2pa.edited', softwareAgent: { name: generator } }] },
            },
        ],
        ingredients: [],
        sign_cert: certPath,
        alg: 'es256',
    };
    if (title) manifest.title = String(title);
    return manifest;
}

function createSigner({ tool = '', cert = '', key = '', signer = '', generator = 'OpenVibe Media pipeline', settings = '', log = console } = {}) {
    const signerPath = signer || path.join(__dirname, 'signer.js');
    const usable = (p) => !!p && fs.existsSync(p);
    const configured = usable(tool) && usable(cert) && usable(key) && usable(signerPath);
    const inflight = new Map();   // file → promise, so a burst of writes to one path signs once

    function runTool(manifestFile, input, output) {
        return new Promise((resolve) => {
            const args = ['-m', manifestFile, '-o', output, '--force', '--signer-path', `node ${signerPath}`];
            if (settings) args.push('--settings', settings);
            args.push(input);
            let child;
            try {
                child = spawn(tool, args, { env: { ...process.env, MEDIA_C2PA_SIGN_KEY: key }, stdio: ['ignore', 'pipe', 'pipe'] });
            } catch (err) {
                return resolve({ ok: false, reason: err.message });
            }
            let stderr = '';
            const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, SIGN_TIMEOUT_MS);
            child.stderr.on('data', (d) => { stderr = String(d).slice(-2000); });
            child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, reason: err.message }); });
            child.on('close', (code) => {
                clearTimeout(timer);
                resolve(code === 0 ? { ok: true } : { ok: false, reason: `c2patool exited ${code}${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}` });
            });
        });
    }

    async function signJpeg(file, { title } = {}) {
        if (!configured) return { signed: false, reason: 'not configured' };
        let head;
        try { head = fs.readFileSync(file).subarray(0, 2); } catch (err) { return { signed: false, reason: err.message }; }
        if (head[0] !== 0xFF || head[1] !== 0xD8) return { signed: false, reason: 'not a JPEG' };
        const stamp = `${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e9)}`;
        const manifestFile = `${file}.c2pa-manifest-${stamp}.json`;
        const output = `${file}.c2pa-${stamp}.tmp.jpg`;
        try {
            fs.writeFileSync(manifestFile, JSON.stringify(manifestFor({ title, generator, certPath: path.resolve(cert) })));
            const ran = await runTool(manifestFile, file, output);
            if (!ran.ok) {
                log.warn(`[C2PA] signing ${path.basename(file)} failed (${ran.reason}); serving unsigned`);
                return { signed: false, reason: ran.reason };
            }
            fs.renameSync(output, file);
            return { signed: true };
        } catch (err) {
            log.warn(`[C2PA] signing ${path.basename(file)} failed (${err.message}); serving unsigned`);
            return { signed: false, reason: err.message };
        } finally {
            for (const p of [manifestFile, output]) { try { fs.unlinkSync(p); } catch { /* already renamed or never made */ } }
        }
    }

    function signSoon(file, opts) {
        if (!configured || !file) return Promise.resolve({ signed: false, reason: 'not configured' });
        const existing = inflight.get(file);
        if (existing) return existing;
        const p = signJpeg(file, opts).finally(() => inflight.delete(file));
        inflight.set(file, p);
        return p;
    }

    return { configured, signJpeg, signSoon };
}

let _default = null;
/** The signer from server/config.js (`c2pa`), built on first use so tests can set env before requiring. */
function defaultSigner() {
    if (!_default) {
        let cfg = {};
        try { cfg = require('../config').c2pa || {}; } catch { /* no config (a test): unconfigured */ }
        _default = createSigner(cfg);
    }
    return _default;
}

function signJpegFile(file, opts) {
    const s = defaultSigner();
    return s.configured ? s.signSoon(file, opts) : Promise.resolve({ signed: false, reason: 'not configured' });
}

module.exports = { createSigner, manifestFor, signJpegFile, SIGN_TIMEOUT_MS };
