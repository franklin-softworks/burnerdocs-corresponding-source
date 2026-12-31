// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Franklin Softworks LLC
// Part of the Franklin Softworks document conversion engine. Licensed under the
// GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
// Franklin Softworks LLC may also license this file under separate terms.
'use strict';
// Engine child process: one process = one conversion (PLAN.md §3.1).
//
// Phases, each started by a message from the parent:
//   HOST_START   {tree, debugLog}          → HOST_READY
//   ANALYZE      {bytes, fileName, ...}    → ANALYSIS     (website driver helpers)
//   ENGINE_START {module, wasmFile, ...}   → ENGINE_LOADED, then worker messages
//   INIT / CONVERT                          → forwarded to the served worker
//
// Everything that parses untrusted document bytes runs here, so a pathological
// file is stopped by the parent's timeout and kill, never inside the server.
// Web Worker surface for the served conversion_worker.js: self, location,
// postMessage, addEventListener, importScripts, XMLHttpRequest, fetch. All file
// reads are confined to the verified release tree; there is no network access.
// Nothing is written to stdout; console output goes to a debug log only when set.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const v8 = require('v8');
const vm = require('vm');
const { Worker } = require('worker_threads');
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

// BUG-75: analysis and HTML sanitising run in heap-limited worker threads (host/js-worker.js).
const JS_WORKER = path.join(__dirname, 'js-worker.js');
// The child <-> parent message contract of this file set (the MCP checks it; it is not the converter's CONTRACT_VERSION).
// BUG-121: contract 1 is what every installed MCP parent checks (=== 1); a parent that sends the file digest map in HOST_START (`parentContract: 2`) gets a
// child that is STRICT: every file it loads is read once and hashed against that map, and no map means no engine. The child answers HOST_READY with the contract
// the parent DECLARED, so an old parent sees 1 and keeps working (it keeps today's .wasm re-hash only; the doors are closed for both).
const MCP_HOST_CONTRACT = 1;
const MCP_HOST_CONTRACT_STRICT = 2;
const OUT_OF_MEMORY_MESSAGE = 'Reading this file needed more memory than the converter allows, so nothing was converted.';

// BUG-75 (orch 2026-11-08): this process never outlives the server. When the server is gone (its IPC channel closed, or
// this process re-parented), it exits at once, so the document it holds goes with it. The channel closing is seen when
// the event loop is free; during the engine's synchronous conversion call, the check in send() sees it, because the
// engine reports its progress through send() while that call runs.
const PARENT = process.ppid;
const parentGone = () => !process.connected || process.ppid !== PARENT;
process.on('disconnect', () => process.exit(0));
// ...and when its main thread is stuck without reporting progress: a watchdog thread (host/parent-watch.js).
require('./parent-watch').watchParent({ parent: PARENT });
// BUG-121: the IPC send is captured HERE, before the engine's code runs; the engine's context gets no process.send / process.channel, so it cannot forge a
// message to the parent (CONVERT_DONE, HOST_READY, notices). The parent treats every message from this process as untrusted data regardless.
const rawSend = process.send.bind(process);
let refused = false;   // an engine file failed its digest check: nothing more is sent but the refusal
const send = (msg) => {
    if (parentGone()) process.exit(0);
    if (refused) return;
    rawSend(msg);
};
/** An engine file did not match the parent's map: say so once (the website's sentence), send nothing else, end the process. */
function refuse(e) {
    if (refused) return;
    refused = true;
    rawSend({ type: 'HOST_FATAL', code: 'ENGINE_FILE_MISMATCH', reason: e.reason, what: e.what, error: e.message }, () => process.exit(1));
    setTimeout(() => process.exit(1), 2000).unref();
}
const state = {
    root: null,
    fetchBase: null,         // directory that relative URLs resolve against
    languages: null,
    debugLog: null,
    jsHeapMiB: null,         // the workers' heap limit
    contract: MCP_HOST_CONTRACT,   // the contract the parent declared (1 unless it sent parentContract: 2)
    digestMap: null,         // contract 2: { "<tree-relative path>": { sha256, size } } from the parent's verified manifest
    listeners: { message: [], error: [], unhandledrejection: [] },
    engineStarted: false,
    refused: false,
    wasmBinary: null,
    userFonts: new Map(),   // fileId -> bytes (USER_FONTS)
    sanitize: false,
    countUnsafe: false,
};

process.on('message', (msg) => {
    try {
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'HOST_START') return hostStart(msg);
        if (msg.type === 'ANALYZE') return void runAnalysis(msg);
        if (msg.type === 'ENGINE_START') return engineStart(msg);
        // The user's chosen font files (fontDirs), read by the MCP process: served to the worker's fetch
        // at /user-fonts/<id> (they are never on disk here, and this process cannot read those folders).
        if (msg.type === 'USER_FONTS') { for (const f of msg.fonts || []) state.userFonts.set(String(f.id), Buffer.from(f.bytes)); return; }
        if (!state.engineStarted) throw new Error(`message ${msg.type} before the engine started`);
        if (msg.type === 'INIT') msg = { ...msg, wasmBinary: state.wasmBinary };
        if (msg.type === 'CONVERT') {
            state.sanitize = msg.targetFormat === 'html' && !!(msg.options && msg.options.html && msg.options.html.sanitizeLinks);
            // html.sanitize_links false (FEAT-22): the output is left exactly as converted, but its unsafe links are counted, so
            // the caller is told how many were kept.
            state.countUnsafe = msg.targetFormat === 'html' && !!(msg.options && msg.options.html) && msg.options.html.sanitizeLinks === false;
        }
        for (const fn of state.listeners.message) fn({ data: msg });
    } catch (e) {
        send({ type: 'HOST_FATAL', error: String(e && e.stack || e) });
    }
});

const toForwardSlashes = (p) => (path.sep === '\\' ? p.split('\\').join('/') : p);

function resolveLocal(url, base = state.fetchBase) {
    let p = String(url).replace(/[?#].*$/, '');
    if (p.startsWith('file://')) p = new URL(p).pathname;
    p = path.isAbsolute(p) ? path.normalize(p) : path.resolve(base, p);
    if (p !== state.root && !p.startsWith(state.root + path.sep)) {
        throw new Error('engine host: access outside the release tree refused: ' + url);
    }
    return p;
}
/** One file of the release tree: verified against the parent's map when it sent one (contract 2), else read as before. null = no such file. */
function readTree(p) {
    if (state.refused) return null;
    if (!state.digestMap) return fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p) : null;
    try { return verified.readVerified(state.root, state.digestMap, p); } catch (e) {
        if (e && e.code === 'ENGINE_FILE_MISMATCH') { state.refused = true; refuse(e); return null; }
        throw e;
    }
}
function readLocal(url) {
    const p = resolveLocal(url);
    const buf = readTree(p);
    // The worker only logs a font or fonts.conf it could not load; report it so
    // the caller is told (no silent failures).
    if (!buf && state.engineStarted && /(^|\/)fonts\/[^/]+$/.test(String(url).replace(/[?#].*$/, ''))) {
        send({ type: 'RESOURCE_MISSING', path: path.relative(state.root, p) });
    }
    return buf;
}

// The only fs the engine glue sees: read-only, inside the release tree, through readTree() (verified under contract 2: this is how soffice.data is read).
const enoent = (p) => Object.assign(new Error("ENOENT: no such file or directory, open '" + p + "'"), { code: 'ENOENT', errno: -2, syscall: 'open', path: p });
const engineFs = {
    readFileSync(p, opt) {
        const buf = readTree(resolveLocal(p));
        if (!buf) throw enoent(String(p));
        const enc = typeof opt === 'string' ? opt : opt && opt.encoding;
        return enc ? buf.toString(enc) : buf;
    },
    readFile(p, opt, cb) {
        if (typeof opt === 'function') { cb = opt; opt = undefined; }
        setImmediate(() => { let r; try { r = engineFs.readFileSync(p, opt); } catch (e) { return cb(e); } cb(null, r); });
    },
    existsSync(p) { try { const r = resolveLocal(p); return fs.existsSync(r) && fs.statSync(r).isFile(); } catch (e) { return false; } },
};

function hostStart({ tree, languages, debugLog, jsHeapMiB, parentContract, fileSha256 }) {
    // The parent always sends an absolute path; this process runs in a temporary folder of its own (BUG-75).
    if (!path.isAbsolute(String(tree))) throw new Error('engine host: the release tree must be an absolute path');
    state.root = path.normalize(tree);
    // The contract the parent declares BEFORE HOST_READY. Anything but 2 is the old contract (an old parent sends no field).
    state.contract = parentContract === MCP_HOST_CONTRACT_STRICT ? MCP_HOST_CONTRACT_STRICT : MCP_HOST_CONTRACT;
    if (state.contract === MCP_HOST_CONTRACT_STRICT) {
        // strict: no usable map, no engine (a bad map is HOST_BAD_DIGEST_MAP, never "check nothing")
        state.digestMap = verified.validateDigestMap(fileSha256);
    }
    state.languages = Array.isArray(languages) ? languages : null;
    state.debugLog = debugLog || null;
    // The heap a worker may use: what this process itself would have (so no file fails that converted before), unless
    // a test sets a smaller one.
    state.jsHeapMiB = Number.isFinite(jsHeapMiB) && jsHeapMiB > 0 ? jsHeapMiB : Math.floor(v8.getHeapStatistics().heap_size_limit / (1024 * 1024));

    // The format locale of this conversion. The Emscripten loader derives its default LANG
    // from navigator.languages[0] once at start-up; the worker then sets ENV.LANG from
    // INIT.formatLocale (contract 2), so both are the same.
    if (Array.isArray(languages) && languages.length) {
        Object.defineProperty(navigator, 'languages', { value: Object.freeze([...languages]), configurable: true });
        Object.defineProperty(navigator, 'language', { value: languages[0], configurable: true });
    }
    state.fetchBase = state.root;   // the website page lives at the site root

    const fmt = (a) => a.map((x) => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ');
    for (const lvl of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
        console[lvl] = debugLog ? (...a) => fs.appendFileSync(debugLog, `[${lvl}] ${fmt(a)}\n`) : () => {};
    }

    // Whether Node's permission model confines this process (R-10); the parent refuses to hand it a document otherwise (read before the environment goes).
    const sandboxed = typeof process.permission === 'object' && process.permission !== null && !process.permission.has('fs.read', require('os').homedir());
    // BUG-121: close the ways from the engine's context to a socket or to the parent's channel, then give it only what it needs (see the BUG121-SHARED block; this is defence in
    // depth, NOT a network sandbox). The environment is cut to locale names: the engine has no use for anything else.
    const closedDoors = lockdown.closeDoors(process, globalThis);
    const envRemoved = lockdown.scrubEnv(process.env);
    console.info('engine host: lockdown: closed ' + closedDoors.length + ' ways, removed ' + envRemoved.length + ' environment variables, contract ' + state.contract);

    globalThis.self = globalThis;
    // The Emscripten loader's Node branch uses require('fs'/'path') and nothing else: an allow-list, a read-only fs confined to the release tree (and verified, contract 2).
    globalThis.require = lockdown.makeEngineRequire(engineFs);
    globalThis.fetch = async (url) => {
        let buf = null;
        const u = String(typeof url === 'string' ? url : url.url).replace(/[?#].*$/, '');
        const user = /\/user-fonts\/([0-9a-f]{24})$/.exec(u);
        if (user) {
            buf = state.userFonts.get(user[1]) || null;
            if (!buf) send({ type: 'RESOURCE_MISSING', path: `user-fonts/${user[1]}` });
            return buf ? new Response(buf, { status: 200 }) : new Response(null, { status: 404, statusText: 'Not Found' });
        }
        try { buf = readLocal(typeof url === 'string' ? url : url.url); } catch (e) { console.error(e.message); }
        return buf ? new Response(buf, { status: 200 }) : new Response(null, { status: 404, statusText: 'Not Found' });
    };
    globalThis.addEventListener = (type, fn) => { (state.listeners[type] ||= []).push(fn); };
    process.on('uncaughtException', (err) => {
        for (const fn of state.listeners.error) fn({ message: (err && err.message) || String(err), error: err });
        send({ type: 'HOST_FATAL', error: String(err && err.stack || err) });
    });
    process.on('unhandledRejection', (reason) => {
        for (const fn of state.listeners.unhandledrejection) fn({ reason });
        if (!state.engineStarted) send({ type: 'HOST_FATAL', error: String(reason && reason.stack || reason) });
    });
    send({ type: 'HOST_READY', hostContract: state.contract, sandboxed });
}

/** Run a task of host/js-worker.js in a heap-limited worker thread; its out-of-memory error keeps its code. */
function inWorker(task, data) {
    return new Promise((resolve, reject) => {
        const w = new Worker(JS_WORKER, { workerData: { task, root: state.root, languages: state.languages, debugLog: state.debugLog, data, fileSha256: state.digestMap },
            resourceLimits: { maxOldGenerationSizeMb: state.jsHeapMiB }, stdout: true });
        let done = false;
        w.once('message', (m) => { done = true; if (m.error) reject(new Error(m.error)); else resolve(m.result); });
        w.once('error', (e) => { if (!done) { done = true; reject(e); } });
        w.once('exit', (code) => { if (!done) { done = true; reject(new Error(`the analysis worker stopped (exit ${code})`)); } });
    });
}
/**
 * FEAT-42: the Markdown step for the served worker (self.__markdownRunner): pandoc runs in a worker thread that is TERMINATED when the time cap passes (C3), with the
 * same heap limit as the other helpers; a stopped, trapped or out-of-memory thread is MARKDOWN_TOO_COMPLEX, never a hang and never the process's own abort.
 */
function markdownInWorker(text, opt, limitMs, wasmFile) {
    const fail = (code, message, reason) => Object.assign(new Error(message), { code, reason });
    const outDir = !!(opt && opt.direction === 'out');
    const TOO_COMPLEX = outDir ? 'This document is too complex to turn into Markdown safely: it took longer or needed more memory than one conversion is allowed, so it was stopped and no file was made.'
        : 'This Markdown file is too complex to convert safely: it took longer or needed more memory than one conversion is allowed, so it was stopped and no file was made. Try splitting it into smaller parts.';
    const FAILED = outDir ? "The converter couldn't make a Markdown file from this document. Try another output format." : "The converter couldn't convert this Markdown file. Check that it is a text file and try again.";
    return new Promise((resolve, reject) => {
        let done = false, timer = null;
        const w = new Worker(JS_WORKER, { workerData: { task: 'markdown', root: state.root, languages: state.languages, debugLog: state.debugLog, data: { text, opt, wasmFile }, fileSha256: state.digestMap },
            resourceLimits: { maxOldGenerationSizeMb: state.jsHeapMiB }, stdout: true });
        const end = (fn, v) => { if (done) return; done = true; clearTimeout(timer); w.terminate().catch(() => {}); fn(v); };
        timer = setTimeout(() => end(reject, fail('MARKDOWN_TOO_COMPLEX', TOO_COMPLEX, 'time')), limitMs);
        w.once('message', (m) => {
            if (m.error && String(m.error).includes(verified.SENTENCE)) { end(reject, fail('MARKDOWN_FAILED', FAILED, 'worker')); return refuse(Object.assign(new Error(verified.SENTENCE), { code: 'ENGINE_FILE_MISMATCH', reason: 'markdown', what: '' })); }
            if (m.error) return end(reject, fail('MARKDOWN_FAILED', FAILED, 'worker'));
            const r = m.result;
            if (r && r.failed) return end(reject, fail(r.failed.code, r.failed.message, r.failed.reason));
            end(resolve, { docx: r.docx, markdown: r.markdown, report: r.report, warnings: r.warnings });
        });
        w.once('error', (e) => end(reject, fail('MARKDOWN_TOO_COMPLEX', TOO_COMPLEX, e && e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'memory' : 'error')));
        w.once('exit', () => end(reject, fail('MARKDOWN_TOO_COMPLEX', TOO_COMPLEX, 'exit')));
    });
}
const asBuffer = (b) => (b && !Buffer.isBuffer(b) && ArrayBuffer.isView(b) ? Buffer.from(b.buffer, b.byteOffset, b.byteLength) : b);

async function runAnalysis(msg) {
    try {
        const result = await inWorker('analyze', {
            bytes: msg.bytes, fileName: msg.fileName, targetFormat: msg.targetFormat,
            formatMap: msg.formatMap, pdfInputKind: msg.pdfInputKind, csvSourceEncoding: msg.csvSourceEncoding,
            userFonts: Array.isArray(msg.userFonts) ? msg.userFonts : null,
        });
        if (result && result.bytes) result.bytes = asBuffer(result.bytes);
        send({ type: 'ANALYSIS', result });
    } catch (e) {
        if (e && e.code === 'ERR_WORKER_OUT_OF_MEMORY') return send({ type: 'ANALYSIS', result: { ok: false, error: { code: 'OUT_OF_MEMORY', message: OUT_OF_MEMORY_MESSAGE } } });
        // a helper script of the tree failed its digest check in the analysis thread: the same refusal as in this thread
        if (String(e && e.message).includes(verified.SENTENCE)) return refuse(Object.assign(new Error(verified.SENTENCE), { code: 'ENGINE_FILE_MISMATCH', reason: 'analysis', what: '' }));
        send({ type: 'HOST_FATAL', error: 'analysis failed: ' + String(e && e.stack || e) });
    }
}

function engineStart({ module, wasmFile, wasmSha256 }) {
    // The website's helpers never load on this thread (they run in workers), so the served worker starts from the
    // scope it has on the website.

    const workerFile = path.join(state.root, 'modules', module, 'conversion_worker.js');
    state.fetchBase = path.dirname(workerFile);
    const search = '?module=' + encodeURIComponent(module);
    // The worker finds its directory by cutting location.href at the last "/",
    // so it must see forward slashes on Windows too (Node accepts them there).
    const href = toForwardSlashes(workerFile);
    globalThis.location = { href: href + search, search, pathname: href };

    // While CONVERT_DONE waits for its sanitising worker, the worker's later messages wait behind it: the parent sees them
    // in the order they were posted (WAF review of #223).
    let queue = null;
    globalThis.postMessage = (m) => {
        if (queue) { queue = queue.then(() => send(m)); return; }
        if (m && m.type === 'CONVERT_DONE' && state.countUnsafe) {
            queue = inWorker('sanitizeHtml', { bytes: m.outputData }).then(
                (r) => send({ ...m, unsafeLinksKept: { removed: r.removed } }),
                (e) => send({ ...m, unsafeLinksKept: { failed: true } }));
            return;
        }
        if (m && m.type === 'CONVERT_DONE' && state.sanitize) {
            queue = inWorker('sanitizeHtml', { bytes: m.outputData }).then(
                (r) => send({ ...m, outputData: asBuffer(r.bytes), sanitized: { removed: r.removed, message: r.message, ...(r.protocolRelative ? { protocolRelative: r.protocolRelative } : {}) } }),
                // Ship the converted output (as the website does), but never silently.
                (e) => send({ ...m, sanitized: { failed: true, error: e && e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'it needed more memory than the converter allows' : String(e && e.message || e) } }));
            return;
        }
        send(m);
    };
    globalThis.__markdownRunner = markdownInWorker;   // FEAT-42: the worker's Markdown step uses it (it cannot start a Worker of its own here)
    globalThis.importScripts = (...urls) => {
        for (const u of urls) {
            const p = resolveLocal(u);
            const buf = readTree(p);
            if (!buf) throw enoent(p);
            vm.runInThisContext(buf.toString('utf8'), { filename: p });
        }
    };
    globalThis.XMLHttpRequest = class XMLHttpRequest {
        constructor() { this.readyState = 0; this.status = 0; this.responseType = ''; this.response = null; this.responseText = ''; }
        open(method, url, async = true) { this._url = url; this._async = async !== false; this.readyState = 1; }
        overrideMimeType() {}
        setRequestHeader() {}
        send() {
            const done = () => {
                let buf = null;
                try { buf = readLocal(this._url); } catch (e) { console.error(e.message); }
                this.readyState = 4;
                this.responseURL = this._url;
                if (buf) {
                    this.status = 200;
                    if (this.responseType === 'arraybuffer') this.response = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
                    else { this.responseText = buf.toString('utf8'); this.response = this.responseText; }
                } else {
                    this.status = 404;
                }
                if (this.onreadystatechange) this.onreadystatechange();
                const cb = buf ? this.onload : this.onerror;
                if (cb) cb.call(this, {});
            };
            if (this._async) setImmediate(done); else done();
        }
    };

    // The verified engine binary, re-hashed at load and handed to the worker in INIT.
    // Contract 2: read once through the map, and the parent's own wasmSha256 must be the map's entry (two statements of one fact). Contract 1: re-hashed as before.
    const wasmPath = resolveLocal(path.join(state.root, wasmFile));
    const wasm = state.digestMap ? readTree(wasmPath) : fs.readFileSync(wasmPath);
    if (state.refused) return;
    if (!wasm) throw new Error(`engine binary ${wasmFile} is missing`);
    if (state.digestMap) {
        const entry = state.digestMap[verified.relativeKey(state.root, wasmPath)];
        if (!entry || entry.sha256 !== wasmSha256) throw new Error(`engine binary ${wasmFile} does not match its signed hash`);
    } else if (crypto.createHash('sha256').update(wasm).digest('hex') !== wasmSha256) {
        throw new Error(`engine binary ${wasmFile} does not match its signed hash`);
    }
    state.wasmBinary = wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.length);

    state.engineStarted = true;
    const workerSrc = readTree(workerFile);
    if (state.refused) return;
    if (!workerSrc) throw enoent(workerFile);
    vm.runInThisContext(workerSrc.toString('utf8'), { filename: workerFile });
    send({ type: 'ENGINE_LOADED' });
}
