// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Franklin Softworks LLC
// Part of the Franklin Softworks document conversion engine. Licensed under the
// GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
// Franklin Softworks LLC may also license this file under separate terms.
'use strict';
// FF-7 route (b): the website's CSV/TSV → PDF layout (the release's js/csv_fast_path.js with its jsPDF), run unmodified
// in this child, which src/engine/fast-path.js starts for one conversion with the same read-only file permissions as the
// engine child (plus worker threads).
// The layout runs in a worker thread with a heap limit: at the limit the worker is stopped (ERR_WORKER_OUT_OF_MEMORY)
// and this process says so. A process that reaches V8's own heap limit aborts instead, and the system may write a core
// file, which would hold the document, into the folder the server was started from: that never happens here.
// The page's browser globals are provided in the worker, from verified release files only:
// - window/self, window.ConversionProtocol and window.jspdf (the page loads jsPDF with a <script> tag);
// - fetch, for the fast path's fonts (fonts/<name>.ttf): asked of the parent, which serves them from the verified cache
//   (downloading one the first time it is needed); nothing else, and no network from here;
// - CustomEvent/dispatchEvent (its warnings also arrive in the result's stats.warnings, which is what is used);
// - the MCP's own paper size, locale and conversion time, pinned with the documented
//   ConversionProtocol.pinBrowserConversionSettings (as the page pins a queued file's settings).
// Messages with the parent: START { tree, input, fileName, options, settings, heapMiB } → PROGRESS*, FETCH* (FETCHED
// back), then DONE or ERROR. The worker uses the same messages with this process, which passes them on.

const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
// BEGIN BUG121-SHARED
// The BUG-121 lockdown (closeDoors, scrubEnv, makeEngineRequire) and the verified-file reads (validateDigestMap, readVerified, installRequireHook), IDENTICAL in child.js,
// js-worker.js and fast-path-child.js (a unit test and the gate compare the three copies byte for byte). They are inlined, not required from a file of their own, because
// installed MCP clients (<= 1.1.4) stage only the host files on their own list (child, analysis, js-worker, parent-watch, user-fonts, fast-path-child): a new required
// file would be a forced update. Edit one copy, then copy it to the other two (tests/unit/test_mcp_host_lockdown.js fails when they differ).
const BUG121 = (() => {
const L = (() => {
// BUG-121: what the engine's own JavaScript (the Emscripten glue, the served worker) can reach inside the engine child.
//
// HONEST LIMIT (owner/orch decision, 10 Dec): this is DEFENCE IN DEPTH, NOT A NETWORK SANDBOX. Node 22's permission model has no network
// scope: `--permission` stops file writes, child processes and native addons, but not sockets. What this file does is close every way we
// measured from the engine's context to a socket, and the gate `mcp_host_lockdown` crawls the reachable object graph so the next Node's new
// global fails a test instead of passing silently. Code that already runs arbitrary JavaScript in this process may still find a door this
// file and the crawl do not know. NOTHING may claim "no network access" for the engine child until Node enforces it (a network permission)
// or the install is confined by the operating system.

const path = require('path');

/** The modules the engine glue asks for (measured over a real conversion on every module: `fs` and `path`, nothing else). */
const ENGINE_REQUIRE_ALLOWED = Object.freeze(['fs', 'path']);

/** What the engine's context may read of the process environment: locale and temp-folder names only (never a key, token or licence). */
const ENV_ALLOWED = Object.freeze(['TZ', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_TIME', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT']);

/**
 * The `require` the engine glue gets: `path` and a READ-ONLY `fs` (readFile, readFileSync, existsSync), each file read through `readFile*` below
 * (the host's verified read inside the release tree). Any other id throws. Frozen.
 * @param {{ readFile: Function, readFileSync: Function, existsSync: Function }} readOnlyFs
 */
function makeEngineRequire(readOnlyFs) {
    const fsPart = Object.freeze({ readFile: readOnlyFs.readFile, readFileSync: readOnlyFs.readFileSync, existsSync: readOnlyFs.existsSync });
    const table = Object.freeze({ __proto__: null, fs: fsPart, path });
    return Object.freeze(function require(id) {
        const k = typeof id === 'string' ? id.replace(/^node:/, '') : '';
        if (!ENGINE_REQUIRE_ALLOWED.includes(k)) throw new Error('engine host: require(' + JSON.stringify(String(id)) + ') is not available to the engine');
        return table[k];
    });
}

// `replaceable` (the globals the host re-installs itself, i.e. fetch) stay configurable; the process members are closed for good.
const closed = (target, key, value, replaceable = false) => {
    try { Object.defineProperty(target, key, { value, writable: replaceable, configurable: replaceable, enumerable: false }); return true; } catch (e) { return false; }
};
// A null sink with the full stream surface (Node pipes a worker thread's stderr into it, and calls setMaxListeners on it); not a socket, so no connect.
const { Writable } = require('stream');
const inertStream = () => { const w = new Writable({ write(chunk, enc, cb) { cb(); } }); w.isTTY = false; return w; };

/**
 * Close the ways from the engine's context to a socket or to the parent's channel, measured on Node 22.24 under `--permission`:
 * process.getBuiltinModule / mainModule (a module's `require('net')`), the global WebSocket and EventSource, `process.binding`, the stdio
 * streams (a pipe is a `net.Socket`, whose constructor connects), and the IPC handles (`process.send`, `process._getActiveHandles`: a Pipe handle).
 * `process.channel` is NOT closed: Node needs it to keep delivering the parent's messages (measured: closing it stops them). It is the IPC `Control` object
 * (ref, unref, fd; the handle is a private field), measured to give the engine's context no way to write to the channel. The host's own code keeps what it captured before this call (its `send`, its `require`).
 * @param {{stdio?: boolean}} opts stdio: false in a worker thread (see below)
 * @returns {string[]} the names that were closed (for the debug log and the tests)
 */
function closeDoors(proc, glob, { stdio = true } = {}) {
    const done = [];
    for (const k of ['getBuiltinModule', 'mainModule', 'binding', '_linkedBinding', 'dlopen', 'send',
        '_getActiveHandles', '_getActiveRequests', 'getActiveResourcesInfo', '_rawDebug', 'openStdin', 'execve']) {
        if (closed(proc, k, undefined)) done.push('process.' + k);
    }
    // The main thread's stdio is a net.Socket when it is a pipe (its constructor connects), and the global console keeps its own reference to it (found by the gate's
    // reachability crawl: console._stderr). A worker thread's stdio is Node's own worker pipe (no socket) and Node calls into it, so a worker keeps it: { stdio: false }.
    if (stdio) {
        for (const k of ['stdin', 'stdout', 'stderr']) if (closed(proc, k, inertStream())) done.push('process.' + k);
        for (const k of ['_stdout', '_stderr']) {
            try { if (glob.console && closed(glob.console, k, inertStream())) done.push('console.' + k); } catch (e) { /* no console */ }
        }
    }
    // fetch: undici reaches the network. The host installs its own fetch (release files only) AFTER this call; the engine gets that one.
    for (const k of ['WebSocket', 'EventSource', 'fetch']) if (closed(glob, k, undefined, true)) done.push('globalThis.' + k);
    // undici keeps its global dispatcher (an Agent that opens sockets) under a SYMBOL key on globalThis, present in a forked child (WAF MUST-3, measured:
    // globalThis[Symbol.for('undici.globalDispatcher.1')].dispatch(...) connected). Remove that symbol and any other undici.* symbol, for good (non-writable,
    // non-configurable): the host's own fetch reads release files and never goes through undici.
    const undiciKeys = new Set([Symbol.for('undici.globalDispatcher.1')]);
    try { for (const k of Object.getOwnPropertySymbols(glob)) if (/^undici\./.test(String(k.description))) undiciKeys.add(k); } catch (e) { /* none */ }
    // The IPC channel's native Pipe handle is kept on `process` under the symbol kChannelHandle (found by the gate's crawl once it walked symbol keys): a Pipe has
    // connect(), so engine code could reach a unix socket through it. Node delivers messages and sends through its own closure, not this property (measured: both still work).
    try { for (const k of Object.getOwnPropertySymbols(proc)) if (/^kChannelHandle$/.test(String(k.description)) && closed(proc, k, undefined)) done.push('process[kChannelHandle]'); } catch (e) { /* none */ }
    for (const k of undiciKeys) if (closed(glob, k, undefined)) done.push('globalThis[' + String(k.description) + ']');
    return done;
}

/** Remove every environment variable the engine's context has no use for; returns the names removed. */
function scrubEnv(env, allowed = ENV_ALLOWED) {
    const removed = [];
    for (const k of Object.keys(env)) if (!allowed.includes(k)) { delete env[k]; removed.push(k); }
    return removed;
}
return { makeEngineRequire, closeDoors, scrubEnv, ENGINE_REQUIRE_ALLOWED, ENV_ALLOWED };
})();
const V = (() => {
// BUG-121 (mirror of BUG-50): every file the engine child loads from the release tree is checked against a digest the PARENT supplies, not just the .wasm.
// The parent verified the whole tree against the signed manifest; it passes `fileSha256` = { "<tree-relative path>": { sha256, size } } in ENGINE_START.
// The trust root is that map, never the tree's own modules.json (an attacker who can change a file can change modules.json too).
//
// readVerified() reads a file ONCE (one open descriptor, its size checked BEFORE the bytes are read, never more than that size read) and hashes THOSE bytes;
// what it returns is what was hashed, so there is no check-then-use gap (a path swapped after the check changes nothing). A file that is not in the map, whose
// size or digest differs, or that is longer than the map says is REFUSED (a coded error), never read as unchecked.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Bounds on the map the parent sends (a fonts tree is about 500 files; a release a few thousand).
const MAX_ENTRIES = 20000;
const MAX_KEY_CHARS = 512;
const MAX_KEYS_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 512 * 1024 * 1024;   // the largest engine .wasm is under 100 MB; nothing in a release is near this

const SENTENCE = "The converter's engine file didn't pass its integrity check, so it wasn't run. Reload the page to try again.";   // the website's approved sentence (BUG-50)

function mismatch(reason, rel) {
    const e = new Error(SENTENCE);
    e.code = 'ENGINE_FILE_MISMATCH';
    e.reason = reason;   // 'not-in-map' | 'size' | 'sha256' | 'too-large' | 'unreadable'
    e.what = String(rel || '').slice(0, 120);
    return e;
}

/**
 * Check the shape and size of the parent's map and return a frozen, prototype-free copy. Throws (code 'HOST_BAD_DIGEST_MAP') on anything else:
 * paths are tree-relative, forward-slash, normalised, with no '..', no empty or '.' segment, no NUL and no drive or root; each entry is { sha256: 64 lower hex, size: integer }.
 */
function validateDigestMap(map) {
    const bad = (m) => Object.assign(new Error('engine host: the file digest map is not acceptable: ' + m), { code: 'HOST_BAD_DIGEST_MAP' });
    if (!map || typeof map !== 'object' || Array.isArray(map)) throw bad('not an object');
    const keys = Object.keys(map);
    if (keys.length === 0) throw bad('empty');
    if (keys.length > MAX_ENTRIES) throw bad('more than ' + MAX_ENTRIES + ' entries');
    const out = Object.create(null);
    let bytes = 0;
    for (const k of keys) {
        bytes += k.length;
        if (bytes > MAX_KEYS_BYTES) throw bad('paths longer than ' + MAX_KEYS_BYTES + ' bytes in all');
        if (typeof k !== 'string' || k.length === 0 || k.length > MAX_KEY_CHARS) throw bad('a path of unacceptable length');
        if (k.includes('\0') || k.includes('\\') || k.startsWith('/') || /^[A-Za-z]:/.test(k)) throw bad('an absolute or non-portable path');
        if (path.posix.normalize(k) !== k || k.split('/').some((s) => s === '' || s === '.' || s === '..')) throw bad('a path that is not normalised or leaves the tree');
        const v = map[k];
        if (!v || typeof v !== 'object' || typeof v.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(v.sha256)) throw bad('an entry without a SHA-256');
        if (!Number.isInteger(v.size) || v.size < 0 || v.size > MAX_FILE_BYTES) throw bad('an entry without a usable size');
        out[k] = Object.freeze({ sha256: v.sha256, size: v.size });
    }
    return Object.freeze(out);
}

/** The tree-relative, forward-slash name of an absolute path inside root, or null when it is outside. */
function relativeKey(root, abs) {
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join('/');
}

/**
 * Read `abs` (inside `root`) and return its bytes only when they are exactly what `map` names for it.
 * @returns {Buffer|null} null when the file does not exist (as before); throws ENGINE_FILE_MISMATCH otherwise
 */
function readVerified(root, map, abs) {
    const rel = relativeKey(root, abs);
    if (rel === null) throw mismatch('not-in-map', abs);
    let fd;
    try { fd = fs.openSync(abs, 'r'); } catch (e) { if (e && e.code === 'ENOENT') return null; throw mismatch('unreadable', rel); }
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) return null;
        const want = map[rel];
        if (!want) throw mismatch('not-in-map', rel);
        // a link inside the tree must not lead out of it (the bytes are hashed anyway; this names the cause)
        let real; try { real = fs.realpathSync(abs); } catch (e) { throw mismatch('unreadable', rel); }
        if (relativeKey(fs.realpathSync(root), real) === null) throw mismatch('symlink', rel);
        if (st.size !== want.size) throw mismatch('size', rel);
        const buf = Buffer.allocUnsafe(want.size);
        let got = 0;
        while (got < want.size) {
            const n = fs.readSync(fd, buf, got, want.size - got, got);
            if (n === 0) break;
            got += n;
        }
        if (got !== want.size) throw mismatch('size', rel);
        const extra = Buffer.allocUnsafe(1);
        if (fs.readSync(fd, extra, 0, 1, want.size) !== 0) throw mismatch('size', rel);   // grew after the fstat: longer than the map says
        if (crypto.createHash('sha256').update(buf).digest('hex') !== want.sha256) throw mismatch('sha256', rel);
        return buf;
    } finally {
        try { fs.closeSync(fd); } catch (e) { /* closed */ }
    }
}

/**
 * Make every `require` of a .js file INSIDE the tree (this thread) read its source through readVerified(), so a helper script, jszip, jsPDF or the host's own
 * modules loaded later are the bytes the parent's map names. Files outside the tree are left to Node (the permission model denies them anyway).
 * @returns {Function} undo (for tests)
 */
function installRequireHook(root, map) {
    const Module = require('module');
    const orig = Module._extensions['.js'];
    Module._extensions['.js'] = function (module, filename) {
        if (relativeKey(root, filename) === null) return orig(module, filename);
        const buf = readVerified(root, map, filename);
        if (buf === null) throw Object.assign(new Error('ENOENT: ' + filename), { code: 'ENOENT' });
        return module._compile(buf.toString('utf8'), filename);
    };
    return () => { Module._extensions['.js'] = orig; };
}
return { readVerified, installRequireHook, validateDigestMap, relativeKey, MAX_ENTRIES, MAX_KEY_CHARS, MAX_KEYS_BYTES, SENTENCE };
})();
return Object.freeze(Object.assign({}, L, V));
})();
// END BUG121-SHARED
const lockdown = BUG121;
const verified = BUG121;

if (isMainThread) {
    // BUG-75: never outlive the server (its IPC channel closed, or this process re-parented): exit, with the document.
    const PARENT = process.ppid;
    process.on('disconnect', () => process.exit(0));
    setInterval(() => { if (process.ppid !== PARENT) process.exit(0); }, 1000).unref();
    // BUG-121: captured before the doors close; the worker (the code that parses the document) never sees process.send.
    const rawSend = process.send.bind(process);
    const send = (m) => { if (process.connected) rawSend(m); };
    lockdown.closeDoors(process, globalThis);
    lockdown.scrubEnv(process.env);
    let worker = null;
    process.on('message', (m) => {
        if (m && m.type === 'FETCHED') {
            if (worker) worker.postMessage(m);
        } else if (m && m.type === 'START') {
            const { heapMiB, ...data } = m;
            // strict (contract 2): the parent's digest map must be usable, else the CSV layout does not start
            if (data.parentContract === 2) {
                try { verified.validateDigestMap(data.fileSha256); } catch (e) { send({ type: 'ERROR', code: 'HOST_BAD_DIGEST_MAP', message: e.message }); return; }
            }
            worker = new Worker(__filename, { workerData: data, resourceLimits: { maxOldGenerationSizeMb: heapMiB }, stdout: true, stderr: true });
            worker.on('message', send);
            worker.on('error', (e) => send(e && e.code === 'ERR_WORKER_OUT_OF_MEMORY'
                ? { type: 'ERROR', code: 'FAST_PATH_MEMORY', message: 'the CSV layout needed more memory than its limit' }
                : { type: 'ERROR', code: (e && e.code) || 'FAST_PATH_FAILED', message: String((e && e.message) || e) }));
            worker.on('exit', (code) => { if (code !== 0) send({ type: 'ERROR', code: 'FAST_PATH_FAILED', message: `the CSV layout stopped (exit ${code})` }); });
        }
    });
} else {
    for (const l of ['log', 'info', 'warn', 'debug']) console[l] = () => {};   // the fast path's diagnostics stay here
    lockdown.closeDoors(process, globalThis, { stdio: false });
    let fetchId = 0;
    const fetches = new Map();
    parentPort.on('message', (m) => {
        const done = m && m.type === 'FETCHED' && fetches.get(m.id);
        if (done) { fetches.delete(m.id); done(m.bytes ? Buffer.from(m.bytes) : null); }
    });
    const run = async ({ tree, input, fileName, options, settings, parentContract, fileSha256 }) => {
        const send = (m) => parentPort.postMessage(m);
        // contract 2: every script this thread loads from the tree is hashed against the parent's map (jsPDF, the protocol, the layout)
        if (parentContract === 2) verified.installRequireHook(tree, verified.validateDigestMap(fileSha256));
        globalThis.window = globalThis;
        globalThis.self = globalThis;
        globalThis.ConversionProtocol = require(path.join(tree, 'js', 'conversion_protocol.js'));
        globalThis.jspdf = require(path.join(tree, 'js', 'vendor', 'jspdf.umd.min.js'));
        globalThis.CustomEvent = class { constructor(type, o) { this.type = type; this.detail = o && o.detail; } };
        globalThis.dispatchEvent = () => true;
        globalThis.fetch = (url) => new Promise((resolve) => {
            const id = ++fetchId;
            fetches.set(id, (bytes) => resolve(bytes
                ? { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }
                : { ok: false, status: 404, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) }));
            send({ type: 'FETCH', id, url: String(url) });
        });
        const P = globalThis.ConversionProtocol;
        P.pinBrowserConversionSettings(settings);
        const FP = require(path.join(tree, 'js', 'csv_fast_path.js'));

        const bytes = Buffer.from(input);
        // The release decides whether this file is one for the fast path: its extension, its size (CSV_FAST_PATH_MAX_BYTES),
        // and, from BUG-73's estimate of its rows and cells (estimateSize), CSV_FAST_PATH_MAX_ROWS / _CELLS.
        const estimateSize = typeof FP.estimateSize === 'function' ? FP.estimateSize : typeof P.estimateSize === 'function' ? P.estimateSize : null;
        const estimate = estimateSize ? estimateSize(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length)) : undefined;
        if (!FP.shouldUseFastPath(fileName, bytes.length, estimate)) {
            send({ type: 'ERROR', code: 'NOT_FAST_PATH', message: 'the fast path does not take this file' });
            return;
        }
        const file = { name: fileName, size: bytes.length, type: 'text/csv', arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
        const r = await FP.convert(file, (p) => send({ type: 'PROGRESS', stage: p && p.stage, percent: p && p.percent }), options);
        const output = Buffer.from(await r.blob.arrayBuffer());
        const stats = r.stats || {};
        send({ type: 'DONE', hostContract: parentContract === 2 ? 2 : 1, output, conversionTime: r.conversionTime || null, conversionTimeFallback: r.conversionTimeFallback === true,
            conversionTimeOffsetChanged: r.conversionTimeOffsetChanged === true,
            // Plain data only (the warnings' code, count and fact-only message, as the PDF's notice states them).
            stats: JSON.parse(JSON.stringify({ ...stats, warnings: undefined })),
            warnings: (stats.warnings || []).map((w) => ({ code: String(w.code), count: w.count, message: String(w.message || w.code) })) });
    };
    run(workerData).then(() => parentPort.close(),
        (e) => { parentPort.postMessage({ type: 'ERROR', code: (e && e.code) || 'FAST_PATH_FAILED', message: String((e && e.message) || e) }); parentPort.close(); });
}
