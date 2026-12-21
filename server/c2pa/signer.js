#!/usr/bin/env node
'use strict';
/**
 * The signing half of a C2PA signer-path command (c2patool `--signer-path "node signer.js"`): c2patool writes the
 * claim bytes to stdin and expects the raw signature on stdout. ES256 here, so the signature is the IEEE-P1363
 * encoding (r || s), which is what `crypto.sign` with `dsaEncoding: 'ieee-p1363'` returns. The key path arrives in
 * MEDIA_C2PA_SIGN_KEY, set by the private signer broker for this process; keys never ride in the manifest.
 */
const fs = require('fs');
const crypto = require('crypto');

const chunks = [];
process.stdin.on('data', (d) => chunks.push(d));
process.stdin.on('end', () => {
    const keyPath = process.env.MEDIA_C2PA_SIGN_KEY || '';
    const key = fs.readFileSync(keyPath);
    const sig = crypto.sign('sha256', Buffer.concat(chunks), { key, dsaEncoding: 'ieee-p1363' });
    process.stdout.write(sig);
});
