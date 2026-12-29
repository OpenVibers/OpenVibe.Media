'use strict';

// c2patool's subprocess adapter runs inside the same sandbox as c2patool.
// A private, per-job socket is its only connection to the process that holds the key.
const fs = require('node:fs');
const net = require('node:net');

if (process.argv.includes('--signer-info')) {
    process.stdout.write(JSON.stringify({ alg: 'es256', sign_cert: fs.readFileSync('/chain.pem', 'utf8') }));
} else {
    const socket = net.createConnection('/work/sign.sock', { allowHalfOpen: true });
    socket.on('error', () => { process.exitCode = 1; });
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
}
