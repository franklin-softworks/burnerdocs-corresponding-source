// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Franklin Softworks LLC
// Part of the Franklin Softworks document conversion engine. Licensed under the
// GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
// Franklin Softworks LLC may also license this file under separate terms.
'use strict';
// BUG-75: the engine child's JavaScript work on a document (the website driver's analysis, and HTML link sanitising), in
// a worker thread with a heap limit (host/child.js inWorker). Out of memory, this worker is stopped
// (ERR_WORKER_OUT_OF_MEMORY) instead of the process aborting, which could leave a core file with the document. It sees
// what the child's main thread would: the verified release's helpers, the conversion's format locale, the debug log.

const fs = require('fs');
const path = require('path');
const { parentPort, workerData } = require('worker_threads');
const analysis = require('./analysis');

const { task, root, languages, debugLog, data } = workerData;
const fmt = (a) => a.map((x) => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ');
for (const lvl of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
    console[lvl] = debugLog ? (...a) => fs.appendFileSync(debugLog, `[${lvl}] ${fmt(a)}\n`) : () => {};
}
// The page's scope, as the child's main thread gives it before the engine starts (host/child.js hostStart): `self`,
// and `fetch` of the release's own files (fonts/fonts.json, ...), relative to the site root, never outside the tree.
globalThis.self = globalThis;
globalThis.fetch = async (url) => {
    let p = String(typeof url === 'string' ? url : url.url).replace(/[?#].*$/, '');
    if (p.startsWith('file://')) p = new URL(p).pathname;
    p = path.isAbsolute(p) ? path.normalize(p) : path.resolve(root, p);
    let buf = null;
    if (p === root || p.startsWith(root + path.sep)) {
        try { buf = fs.statSync(p).isFile() ? fs.readFileSync(p) : null; } catch { buf = null; }
    } else {
        console.error('engine host: access outside the release tree refused: ' + url);
    }
    return buf ? new Response(buf, { status: 200 }) : new Response(null, { status: 404, statusText: 'Not Found' });
};
if (Array.isArray(languages) && languages.length) {
    Object.defineProperty(navigator, 'languages', { value: Object.freeze([...languages]), configurable: true });
    Object.defineProperty(navigator, 'language', { value: languages[0], configurable: true });
}

(async () => {
    const h = analysis.loadHelpers(root);
    if (task === 'analyze') return analysis.analyze(h, data);
    if (task === 'sanitizeHtml') return analysis.sanitizeHtml({ ConversionProtocol: h.ConversionProtocol }, data.bytes);
    // FEAT-42: the Markdown step (pandoc, gfm only). It runs HERE so the parent can terminate it at the hard time cap (the worker thread is killed, never asked) and a
    // trap, an exit or an out-of-memory ends this thread only. The module is read from the verified release tree; nothing else is readable by pandoc (its WASI layer
    // holds an in-memory directory only) and nothing is fetched. A failure comes back as data ({failed}) with a coded sentence, never a raw text.
    if (task === 'markdown') {
        const P = h.ConversionProtocol;
        try {
            // the release carries a content-hashed name (markdown.<hash>.wasm); the host's INIT may name it (data.wasmFile), else the one file of the directory is used
            const dir = path.join(root, 'modules', 'markdown');
            let name = typeof data.wasmFile === 'string' && /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.wasm$/.test(data.wasmFile) ? data.wasmFile : null;
            if (!name) {
                const have = fs.readdirSync(dir).filter((f) => /^markdown(\.[0-9a-f]{8,64})?\.wasm$/.test(f));
                name = have.includes('markdown.wasm') ? 'markdown.wasm' : (have.length === 1 ? have[0] : null);   // none or several: never a guess
            }
            if (!name) throw Object.assign(new Error('no markdown module'), { code: 'ENOENT' });
            const wasm = fs.readFileSync(path.join(dir, name));
            if (data.opt && data.opt.direction === 'out') {
                const o = await P.markdownExport(wasm, data.text, data.opt);
                return { markdown: o.markdown, report: o.report, warnings: o.warnings };
            }
            const r = await P.markdownConvert(wasm, data.text, data.opt || {});
            return { docx: r.docx, report: r.report, warnings: r.warnings };
        } catch (e) {
            const se = P.markdownStepError(e && e.code === 'ENOENT' ? P.markdownError(P.USER_TEXT_MARKDOWN_UNAVAILABLE, 'MARKDOWN_UNAVAILABLE', { reason: 'missing' }) : e, !!(data.opt && data.opt.direction === 'out'));
            return { failed: { code: se.code, message: se.message, reason: se.reason } };
        }
    }
    throw new Error(`unknown task ${task}`);
})().then((result) => parentPort.postMessage({ result }), (e) => parentPort.postMessage({ error: String((e && e.stack) || e) }));
