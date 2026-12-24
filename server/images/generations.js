'use strict';
/**
 * The names of a turned picture's generation files (server/images/rotate.js).
 *
 * Every committed turn writes a fresh immutable file beside the stored copy. Its name is the object's generation
 * root plus one `.turn-<uuid>` segment, so a name never grows with the number of turns. The uploader's file is
 * kept as `<generation>.original` (hard links), and a turn writes through `.<generation>.tmp`.
 *
 * familyFiles() lists every such file on disk for one stored key, so a purge can erase the retired generations,
 * their original links and any staging left by an interrupted turn, not only the current location.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TURN = '\\.turn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TURN_SEGMENTS = new RegExp(TURN, 'g');
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The key with every turn segment removed: the first stored copy's path. */
function rootOf(key) {
    return path.join(path.dirname(key), path.basename(key).replace(TURN_SEGMENTS, ''));
}

function split(key) {
    const root = rootOf(key);
    const name = path.basename(root);
    const ext = path.extname(name);
    return { dir: path.dirname(root), base: ext ? name.slice(0, -ext.length) : name, ext };
}

/** A fresh generation key for the next turn of `key`: always one segment past the root. */
function nextKey(key) {
    const { dir, base, ext } = split(key);
    return path.join(dir, `${base}.turn-${crypto.randomUUID()}${ext}`);
}

/** Every file on disk in `key`'s generation family (the root, its generations, original links and staging). */
function familyFiles(key) {
    const { dir, base, ext } = split(key);
    const own = new RegExp(`^${escape(base)}(?:${TURN})*${escape(ext)}(?:\\.original)?$`);
    const staged = new RegExp(`^\\.${escape(base)}(?:${TURN})*${escape(ext)}\\.(?:tmp|.+\\.rotate\\.previous)$`);
    let names;
    try { names = fs.readdirSync(dir); } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
    return names.filter((n) => own.test(n) || staged.test(n)).map((n) => path.join(dir, n));
}

/**
 * The tag of one committed generation of a picture (`<content_hash>.<16 hex>`), from its object id and the local
 * key the database points at: every committed turn writes a new key, so the tag changes with every turn even when
 * the bytes come back to what they were (right then left, or a square of one colour). It names no path.
 */
function turnTagOf(objectId, contentHash, key) {
    if (!objectId || !contentHash || !key) return null;
    const generation = crypto.createHash('sha256').update(`${objectId}\n${key}`).digest('hex').slice(0, 16);
    return `${contentHash}.${generation}`;
}

module.exports = { rootOf, nextKey, familyFiles, turnTagOf };
