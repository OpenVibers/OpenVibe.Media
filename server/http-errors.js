'use strict';

const isMalformedJson = (err) => Boolean(err) && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400));

function errorHandler() {
    return (err, req, res, next) => {
        if (isMalformedJson(err)) {
            console.error('[HTTP] Malformed JSON body rejected');
            if (!res.headersSent) return res.status(400).json({ error: 'Malformed JSON request body' });
            return;
        }
        console.error('[HTTP] Unhandled error:', err.message);
        if (!res.headersSent) res.status(err.status || 500).json({ error: err.message || 'Internal error' });
    };
}

module.exports = { isMalformedJson, errorHandler };
