'use strict';
const assert = require('node:assert');
const { errorHandler, isMalformedJson } = require('../server/http-errors');

(async () => {
    const logs = [];
    const old = console.error;
    console.error = (...args) => logs.push(args.join(' '));
    try {
        const err = Object.assign(new SyntaxError('Unexpected token " in JSON at position 2: {"q":"private search words"}'), { status: 400, type: 'entity.parse.failed' });
        assert.equal(isMalformedJson(err), true);
        let status = null, body = null;
        const res = { headersSent: false, status(code) { status = code; return this; }, json(payload) { body = payload; return this; } };
        let nextCalled = false;
        errorHandler()(err, {}, res, () => { nextCalled = true; });
        assert.equal(nextCalled, false);
        assert.equal(status, 400);
        assert.deepStrictEqual(body, { error: 'Malformed JSON request body' });
        assert.equal(logs.some((line) => /private search words|Unexpected token/.test(line)), false, 'malformed body text must not be logged');
        assert.equal(logs.some((line) => /Malformed JSON body rejected/.test(line)), true);

        // Other errors keep the existing status/message path.
        status = null; body = null;
        const res2 = { headersSent: false, status(code) { status = code; return this; }, json(payload) { body = payload; return this; } };
        const err2 = Object.assign(new Error('other failure'), { status: 418 });
        errorHandler()(err2, {}, res2, () => {});
        assert.equal(status, 418);
        assert.deepEqual(body, { error: 'other failure' });
    } finally { console.error = old; }
    console.log('http-errors: OK');
})().catch((err) => { console.error(err); process.exit(1); });
