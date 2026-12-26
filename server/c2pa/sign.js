'use strict';

/** Signs the exact JPEG snapshot handed to c2patool and atomically installs it if still current. */
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const SIGN_TIMEOUT_MS = 30_000;
const MAX_CLAIM_BYTES = 1024 * 1024;
const SYSTEM_LIBRARIES = ['/lib', '/lib64', '/usr/lib', '/usr/lib64'];
const proxy = path.join(__dirname, 'sign-proxy.js');

function manifestFor({ title, generator, certPath, action }) {
    const manifest = {
        claim_generator: generator,
        assertions: [{ label: 'stds.creator-tool', data: generator }],
        ingredients: [],
        sign_cert: certPath,
        alg: 'es256',
    };
    if (action === 'c2pa.created') {
        manifest.assertions.push({
            label: 'c2pa.actions',
            data: { actions: [{
                action,
                digitalSourceType: 'http://cv.iptc.org/newscodes/digitalsourcetype/softwareImage',
                softwareAgent: { name: generator },
            }] },
        });
    }
    if (title) manifest.title = String(title);
    return manifest;
}

function revision(stat) {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function readJPEGHeader(file) {
    const fd = fs.openSync(file, 'r');
    try {
        const header = Buffer.alloc(2);
        return fs.readSync(fd, header, 0, 2, 0) === 2 && header[0] === 0xff && header[1] === 0xd8;
    } finally {
        fs.closeSync(fd);
    }
}

async function startBroker(socketPath, key, signer) {
    const sockets = new Set();
    let used = false;
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        if (used) return socket.destroy();
        used = true;
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        let size = 0;
        const chunks = [];
        socket.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_CLAIM_BYTES) socket.destroy();
            else chunks.push(chunk);
        });
        socket.on('end', () => {
            if (!size || socket.destroyed) return socket.destroy();
            const child = execFile(process.execPath, [signer], {
                env: { MEDIA_C2PA_SIGN_KEY: key },
                timeout: SIGN_TIMEOUT_MS,
                maxBuffer: 4096,
                encoding: 'buffer',
            }, (err, signature) => {
                if (err || signature.length !== 64) socket.destroy();
                else socket.end(signature);
            });
            child.stdin.on('error', () => {});
            socket.once('close', () => { if (child.exitCode === null) child.kill('SIGKILL'); });
            child.stdin.end(Buffer.concat(chunks));
        });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
    });
    return () => {
        for (const socket of sockets) socket.destroy();
        server.close();
    };
}

function runTool({ sandbox, tool, cert, settings, work }) {
    return new Promise((resolve) => {
        // The image parser has a private network and PID namespace. It can read its runtime, the
        // image and the public certificate, and write only this job's directory. The key is outside.
        const args = [
            '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
            '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'XDG_CONFIG_HOME', '/work',
            '--dev', '/dev', '--proc', '/proc',
            ...SYSTEM_LIBRARIES.flatMap((dir) => ['--ro-bind-try', dir, dir]),
            '--ro-bind', '/usr/bin/env', '/usr/bin/env',
            '--ro-bind', process.execPath, '/usr/bin/node',
            '--ro-bind', tool, '/tool',
            '--ro-bind', cert, '/chain.pem',
            '--ro-bind', proxy, '/sign-proxy.js',
            '--bind', work, '/work', '--ro-bind', path.join(work, 'passwd'), '/etc/passwd', '--chdir', '/work',
        ];
        if (settings) args.push('--ro-bind', settings, '/settings.json');
        args.push('--', '/tool', '-m', '/work/manifest.json', '-o', '/work/signed.jpg',
            '--force', '--signer-path', '/usr/bin/node /sign-proxy.js');
        if (settings) args.push('--settings', '/settings.json');
        args.push('/work/source.jpg');
        const child = spawn(sandbox, args, { env: {}, stdio: 'ignore' });
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve({ signed: false, reason: 'signing timed out' });
        }, SIGN_TIMEOUT_MS);
        child.once('error', () => {
            clearTimeout(timer);
            resolve({ signed: false, reason: 'signing sandbox unavailable' });
        });
        child.once('close', (code) => {
            clearTimeout(timer);
            resolve(code === 0 ? { signed: true } : { signed: false, reason: 'signing sandbox or tool failed' });
        });
    });
}

function createSigner({ tool = '', cert = '', key = '', signer = path.join(__dirname, 'signer.js'),
    generator = 'OpenVibe Media pipeline', settings = '', sandbox = '/usr/bin/bwrap', log = console } = {}) {
    function usable(file) {
        try { return file && fs.realpathSync(file); } catch { return ''; }
    }
    tool = usable(tool);
    cert = usable(cert);
    key = usable(key);
    signer = usable(signer || path.join(__dirname, 'signer.js'));
    settings = settings ? path.resolve(settings) : '';
    const libraries = SYSTEM_LIBRARIES.map(usable).filter(Boolean);
    const isolatedKey = key && ![tool, cert, settings, proxy, process.execPath, '/usr/bin/env'].includes(key)
        && !libraries.some((dir) => key.startsWith(dir + path.sep))
        && (!settings || key !== usable(settings));
    const configured = Boolean(tool && cert && isolatedKey && signer);
    const inflight = new Map();

    function report(reason) {
        log.warn(`[C2PA] ${reason}; serving unsigned`);
        return { signed: false, reason };
    }

    async function signJpeg(file, { title, action } = {}) {
        if (!configured) return { signed: false, reason: 'not configured' };
        let work;
        let install;
        let stopBroker;
        try {
            const before = fs.statSync(file, { bigint: true });
            if (!before.isFile() || !readJPEGHeader(file)) return { signed: false, reason: 'not a JPEG' };
            work = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-'));
            fs.copyFileSync(file, path.join(work, 'source.jpg'));
            fs.writeFileSync(path.join(work, 'passwd'), `c2pa:x:${process.getuid()}:${process.getgid()}::/work:/bin/false\n`);
            fs.writeFileSync(path.join(work, 'manifest.json'), JSON.stringify(manifestFor({
                title, action, generator, certPath: '/chain.pem',
            })));
            stopBroker = await startBroker(path.join(work, 'sign.sock'), key, signer);
            const result = await runTool({ sandbox, tool, cert, settings, work });
            if (!result.signed) return report(result.reason);

            const signed = path.join(work, 'signed.jpg');
            if (!fs.lstatSync(signed).isFile() || !readJPEGHeader(signed)) return report('invalid signed JPEG');
            if (revision(fs.statSync(file, { bigint: true })) !== revision(before)) {
                return { signed: false, reason: 'thumbnail replaced' };
            }
            install = fs.mkdtempSync(path.join(path.dirname(file), '.c2pa-'));
            const output = path.join(install, 'signed.jpg');
            fs.copyFileSync(signed, output);
            fs.chmodSync(output, Number(before.mode & 0o777n));
            fs.utimesSync(output, Number(before.atimeMs) / 1000, Number(before.mtimeMs) / 1000);
            fs.renameSync(output, file);
            return { signed: true };
        } catch {
            return report('unable to sign thumbnail');
        } finally {
            if (stopBroker) stopBroker();
            for (const done of [work, install]) {
                if (done) {
                    try { fs.rmSync(done, { recursive: true, force: true }); } catch { /* already removed */ }
                }
            }
        }
    }

    function signSoon(file, opts) {
        if (!configured || !file) return Promise.resolve({ signed: false, reason: 'not configured' });
        let identity;
        try { identity = JSON.stringify([file, revision(fs.statSync(file, { bigint: true }))]); }
        catch { return Promise.resolve({ signed: false, reason: 'thumbnail unavailable' }); }
        const existing = inflight.get(identity);
        if (existing) return existing;
        const pending = signJpeg(file, opts).finally(() => inflight.delete(identity));
        inflight.set(identity, pending);
        return pending;
    }

    return { configured, signJpeg, signSoon };
}

let defaultSigner;
function signJpegFile(file, opts) {
    defaultSigner ||= createSigner(require('../config').c2pa);
    return defaultSigner.signSoon(file, opts);
}

module.exports = { createSigner, manifestFor, signJpegFile, SIGN_TIMEOUT_MS };
