// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Franklin Softworks LLC
// Part of the Franklin Softworks document conversion engine. Licensed under the
// GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
// Franklin Softworks LLC may also license this file under separate terms.
/**
 * conversion_protocol.js
 * Shared driver <-> worker message protocol: the single definition of every
 * message-type constant exchanged between conversion_driver.js (main thread)
 * and conversion_worker.js (Web Worker), plus pure helpers used by both sides
 * and by node unit tests.
 *
 * Loading it in both contexts (and a conformance unit test) prevents the class
 * of bug in finding H2, where the worker posted `CONVERSION_ERROR` but the
 * driver only handled `CONVERT_ERROR`, silently dropping init failures.
 *
 * Dual environment: attaches to `self` (page + worker) and `module.exports`
 * (node unit tests). No ES modules, matching project style.
 */

const ConversionProtocol = (function() {
    'use strict';

    // Every message `type` exchanged between driver and worker. Keys and values
    // are identical strings so `MSG.CONVERT_ERROR === 'CONVERT_ERROR'`.
    // Note: the sheet-info request/reply round trip was removed (finding M12) —
    // it had no driver-side sender/handler and its C++ backend is now
    // WASM_DEBUG-only. No dead protocol constants remain.
    const MSG = {
        // Driver -> worker
        INIT: 'INIT',
        CONVERT: 'CONVERT',
        SHUTDOWN: 'SHUTDOWN',
        // Worker -> driver
        LOK_READY: 'LOK_READY',
        ERROR: 'ERROR',
        PROGRESS: 'PROGRESS',
        CONVERSION_PROGRESS: 'CONVERSION_PROGRESS',
        CONVERT_DONE: 'CONVERT_DONE',
        CONVERT_ERROR: 'CONVERT_ERROR',
        SHUTDOWN_COMPLETE: 'SHUTDOWN_COMPLETE'
    };

    // ------------------------------------------------------------------
    // Shared helpers — STUBS filled in by later plans in the WP4 protocol
    // group. They are intentionally not wired to any caller yet; each throws
    // loudly (no silent success) so accidental early use is caught. The plan
    // that adds a caller fills the corresponding stub in the same change.
    // ------------------------------------------------------------------

    /**
     * Produce a VFS-safe, ASCII-only extension token from a user file name (H1).
     * Used to stage inputs/outputs at fixed paths (/tmp/input.<ext>) so non-ASCII
     * / special-character filenames (Résumé.docx, budget 50%.docx, notes#1.docx)
     * can never break the VFS write or the C++ file:// URL.
     *
     * Behavior: take the substring after the last '.', lowercase it, keep only
     * [a-z0-9]; if the result is empty or longer than 8 chars, return 'bin'
     * (a >8-char "extension" is almost always a dotted filename with no real
     * extension). Examples: Résumé.docx->docx, archive.tar.gz->gz, noext->bin,
     * .gitignore->bin (gitignore is 9 chars), weird.名前->bin.
     * @param {string} nameOrExt
     * @returns {string}
     */
    function sanitizeExtension(nameOrExt) {
        const s = String(nameOrExt == null ? '' : nameOrExt);
        const dot = s.lastIndexOf('.');
        // No dot => no real extension (e.g. 'noext') => safe default.
        if (dot < 0) return 'bin';
        const cleaned = s.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
        if (cleaned.length === 0 || cleaned.length > 8) return 'bin';
        return cleaned;
    }

    /**
     * Produce a VFS-safe, ASCII-only base name (no directory, no extension) from
     * a user file name, for staging the input under the user's own name (FG-161).
     *
     * LibreOffice computes a document's FILENAME field (DOC/DOCX FILENAME, ODT
     * text:file-name) from the URL it loaded the document from. Staging every
     * input at /tmp/input.<ext> made that field print "input.doc" or
     * "/tmp/input.doc" in the converted output instead of the user's name.
     *
     * The H1 safety idea with a deliberately wider set than sanitizeExtension's
     * [a-z0-9] (a base name needs case, '.', '_' and '-'): only [A-Za-z0-9._-] survive, so a
     * name can never break the VFS write or the C++ file:// URL. Accents are
     * decomposed first (Résumé -> Resume); every other run of characters becomes
     * one '_'; leading/trailing '.', '_', '-' are trimmed; at most 64 characters.
     * A name with no ASCII letter or digit left (e.g. all-Arabic) -> 'document'.
     * Examples: 'Q3 report.docx' -> 'Q3_report', 'Résumé.docx' -> 'Resume',
     * 'C:\\docs\\a.b.doc' -> 'a.b', '名前.docx' -> 'document', '.docx' -> 'document'.
     * @param {string} fileName
     * @returns {string}
     */
    function sanitizeBaseName(fileName) {
        let s = String(fileName == null ? '' : fileName);
        s = s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1);
        const dot = s.lastIndexOf('.');
        if (dot > 0) s = s.slice(0, dot);
        else if (dot === 0) s = '';
        s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
        s = s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
        if (!/[A-Za-z0-9]/.test(s)) return 'document';
        return s.slice(0, 64).replace(/[._-]+$/, '');
    }

    /**
     * Decide whether a progress event should reset the conversion stall timer
     * (finding M3). Both `libreoffice-progress` (module/lazy-init phases) and
     * `libreoffice-conversion-progress` (C++ phases) count as liveness, so a slow
     * first-conversion font/init phase no longer trips the 30s stall timeout.
     * A progress event tagged with a *different* module (e.g. a background
     * pre-warm) must NOT mask a real stall for the active module.
     * @param {Object} detail - Event detail (may include `module`)
     * @param {string} activeModuleName - Module of the active conversion
     * @returns {boolean} True if the stall timer should be reset
     */
    function shouldResetStallTimer(detail, activeModuleName) {
        if (!detail) return false;
        if (detail.module && activeModuleName && detail.module !== activeModuleName) return false;
        return true;
    }

    /**
     * Input formats that cannot carry document fonts (#594 WAF F3; owner guidance
     * 2026-10-23: a font that comes from a document lives only for that document's
     * conversion). The engine keeps every font a document registers for the engine's
     * lifetime, so a worker that converted any other input is never reused: an ALLOWLIST,
     * so a new input format defaults to a fresh worker.
     */
    const INPUTS_WITHOUT_DOCUMENT_FONTS = Object.freeze(['txt', 'csv', 'tsv']);

    /**
     * May this input carry fonts of its own (embedded in a PDF, an Office or an ODF file)?
     * True for every format not on the allowlist. An allowlisted extension is believed only
     * when its bytes are plain text, because the engine detects txt/csv/tsv input by CONTENT
     * (a renamed DOCX, RTF, HTML or PDF is opened as what it is). Plain text here means the
     * first 4 KB (the WAF's rule asks for 1 KB; the type detectors read up to 1 KB) are valid
     * UTF-8 with no NUL, carry no BOM other than UTF-8's, and contain none of "<" (HTML, XML,
     * flat ODF), "{\\rtf" or "%PDF". No bytes, or a detached buffer, counts as "may carry".
     * @param {string} extension - input extension, with or without the leading dot
     * @param {Uint8Array|ArrayBuffer} [bytes] - the input (only the first 4 KB are read)
     * @returns {boolean}
     */
    function inputMayCarryDocumentFonts(extension, bytes) {
        const ext = String(extension || '').toLowerCase().replace(/^\./, '');
        if (!INPUTS_WITHOUT_DOCUMENT_FONTS.includes(ext)) return true;
        const SNIFF = 4096;
        const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, SNIFF))
            : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes, 0, Math.min(bytes.byteLength, SNIFF))
                : null;
        if (!u8 || !u8.length) return true;                                 // no bytes (or detached): assume it may
        if ((u8[0] === 0xfe && u8[1] === 0xff) || (u8[0] === 0xff && u8[1] === 0xfe)) return true;   // UTF-16/32 BOM
        if (u8[0] === 0x00 && u8[1] === 0x00 && u8[2] === 0xfe && u8[3] === 0xff) return true;      // UTF-32 BE BOM
        if (u8.includes(0x00)) return true;                                 // NUL: UTF-16/32 or binary (ZIP, OLE)
        // Valid UTF-8. Only when the file runs past the window may its last 1-3 bytes be the
        // start of a character the window cut; a whole file gets no such allowance.
        const truncated = bytes.byteLength > SNIFF;
        let valid = isValidUtf8(u8);
        for (let cut = 1; !valid && truncated && cut <= 3; cut++) valid = isValidUtf8(u8.subarray(0, u8.length - cut));
        if (!valid) return true;
        if (u8.includes(0x3c)) return true;                                 // '<'
        if (indexOfBytes(u8, asciiBytes('{\\rtf'), 0, u8.length) >= 0) return true;
        if (indexOfBytes(u8, asciiBytes('%PDF'), 0, u8.length) >= 0) return true;
        return false;
    }

    // ------------------------------------------------------------------
    // Size-deadline extension (BUG-38; owner decision 2026-10-23, option (a):
    // "Extend the limit while the engine keeps reporting real progress").
    //
    // The size deadline (calculateTimeout + font allowance) still applies. When
    // it is reached, the conversion continues only while REAL engine progress
    // keeps arriving. The rule, exactly: past the size deadline, the conversion
    // is stopped if (phase, position) has not advanced for the no-progress
    // watchdog's interval (30 s for documents), and it is always stopped at the
    // input's existing overall maximum (maxTimeout 600 s; pdfMaxTimeout 1800 s
    // for PDF inputs), which stays a hard cap.
    //
    // Only the engine's own CONVERSION_PROGRESS counts (the bridge's import,
    // layout and export reporting, engine/bridge/wasm_bridge.cpp). Repeated
    // identical ticks do not advance; module-load, lazy-init and per-font
    // progress never extend anything; no timer in the worker or the page does.
    // The no-progress watchdog itself is unchanged.
    // ------------------------------------------------------------------

    const ENGINE_PHASE_ORDER = Object.freeze({ import: 1, layout: 2, export: 3 });
    const ENGINE_STAGE_ORDER = Object.freeze({ LOADING: 1, LOADED: 2, EXPORTING: 3 });

    /**
     * The comparable progress key of one engine CONVERSION_PROGRESS detail, or
     * null when it carries none. Positioned messages (BUG-38 engines) give
     * `{ kind: 'position', major: phase order, minor: position }`; older engines
     * and other modules give `{ kind: 'percent', major: stage order, minor: percent }`.
     * @param {Object} detail - libreoffice-conversion-progress event detail
     * @returns {{kind: string, major: number, minor: number}|null}
     */
    function engineProgressKey(detail) {
        if (!detail) return null;
        const phase = ENGINE_PHASE_ORDER[detail.phase];
        const position = Number(detail.position);
        if (phase && Number.isFinite(position)) {
            return { kind: 'position', major: phase, minor: position };
        }
        const stage = ENGINE_STAGE_ORDER[detail.stage];
        const percent = Number(detail.percent);
        if (stage && Number.isFinite(percent)) {
            return { kind: 'percent', major: stage, minor: percent };
        }
        return null;
    }

    /**
     * Tracks whether engine progress advances, and decides what happens once the
     * size deadline has passed. Pure: the caller passes the clock.
     * @param {Object} cfg
     * @param {number} cfg.startTime - when the conversion started (ms)
     * @param {number} cfg.stallMs - the no-progress watchdog's interval (ms)
     * @param {number} cfg.capMs - the hard cap, from startTime (ms)
     */
    function createDeadlineExtension(cfg) {
        const startTime = Number(cfg.startTime);
        const stallMs = Number(cfg.stallMs);
        const capMs = Number(cfg.capMs);
        const best = { position: null, percent: null };
        let lastAdvance = startTime;

        return {
            /**
             * Record one engine progress detail.
             * @returns {boolean} true if (phase, position) advanced
             */
            noteEngineProgress(detail, now) {
                const key = engineProgressKey(detail);
                if (!key) return false;
                const prev = best[key.kind];
                const advanced = !prev || key.major > prev.major ||
                    (key.major === prev.major && key.minor > prev.minor);
                if (advanced) {
                    best[key.kind] = { major: key.major, minor: key.minor };
                    lastAdvance = now;
                }
                return advanced;
            },
            /**
             * What to do at `now`, once the size deadline has passed:
             * 'continue', 'stalled' (no advance for stallMs) or 'cap' (hard cap reached).
             */
            decide(now) {
                if (now - startTime >= capMs) return 'cap';
                if (now - lastAdvance >= stallMs) return 'stalled';
                return 'continue';
            },
            /** Milliseconds until decide() can next change its answer (>= 1). */
            nextCheckIn(now) {
                const untilStall = lastAdvance + stallMs - now;
                const untilCap = startTime + capMs - now;
                return Math.max(1, Math.min(untilStall, untilCap));
            },
            lastAdvanceTime() { return lastAdvance; }
        };
    }

    /**
     * Is this error a WebAssembly memory-safety trap (BUG-28)?
     *
     * MITIGATION SUPPORT, NOT A FIX. BUG-28 is an unfixed, layout-sensitive memory
     * corruption in PDF-import-into-Writer: a stray write damages linear memory and
     * the trap surfaces wherever the damaged value is next used. It is stochastic —
     * the same file on the same build succeeds on one attempt and traps on the next
     * — so a fresh WASM instance is a genuinely independent try. See
     * `bugs/BUG-28-pdf-import-parser-handoff-crash.md`.
     *
     * The three strings are the complete observed set across ~150 measured runs.
     * They are the WASM runtime's own wording for "an indirect call went through a
     * damaged function-table entry" and "a load/store left linear memory", i.e.
     * conditions that CANNOT be produced by a malformed input document — the engine
     * reports those as ordinary conversion errors. That is what makes retrying safe
     * here and wrong in general.
     *
     * DELIBERATELY NARROW. Retrying an ordinary conversion failure would burn a
     * ~25 MB module load and up to a minute per attempt to fail identically, and
     * would hide real defects behind a slow "sometimes it works". Matching is on
     * the message only; `unreachable` is NOT included, because that is a plain
     * C++ abort (LibreOffice's own assertion path) and is reproducible, not
     * stochastic.
     *
     * @param {Error|{message?:string}|string|null} error
     * @returns {boolean} True if a fresh-instance retry is worth attempting
     */
    var WASM_TRAP_SIGNATURES = [
        'table index is out of bounds',
        'function signature mismatch',
        'memory access out of bounds',
    ];
    function isWasmMemoryTrap(error) {
        if (!error) return false;
        // BUG-76: the worker codes every trapped attempt ENGINE_TRAP (it cannot know whether a retry follows); a host retries on the code
        // exactly as on the raw text (a fresh engine, the BUG-28 policy), so the retry does not depend on the message.
        if (typeof error === 'object' && error.code === 'ENGINE_TRAP') return true;
        var msg = typeof error === 'string' ? error : (error && error.message);
        if (typeof msg !== 'string' || !msg) return false;
        var lower = msg.toLowerCase();
        for (var i = 0; i < WASM_TRAP_SIGNATURES.length; i++) {
            if (lower.indexOf(WASM_TRAP_SIGNATURES[i]) !== -1) return true;
        }
        return false;
    }

    /**
     * Map UI CSV options to the arguments for the C++ convert_csv_with_options()
     * (finding H7). Pure and node-testable.
     *  - delimiter: 'auto'/null -> 0 (auto-detect); else the ASCII code
     *    ('44'|'9'|'59'|'124'); garbage -> 0 (NaN guard).
     *  - encoding: 'UTF-8' (default) | 'ISO-8859-1' | 'Windows-1252'.
     *  - startRow: ALWAYS 1 — the header row is NEVER skipped (project principle:
     *    complete conversions only). The "Header row" checkbox is a fast-path
     *    rendering feature (styled/repeated header, plan C4); LibreOffice CSV
     *    import cannot style a header without dropping it, so the WASM path always
     *    renders the header as the first data row regardless of hasHeader. Setting
     *    startRow=2 would DELETE the header (data loss) — hence it stays 1.
     * @param {Object} csvOpts
     * @returns {{delimiter:number, encoding:string, startRow:number}}
     */
    /**
     * Target format for the staged Advanced-Options convert.
     *
     * Lives here, not in ui-v2.js, because ui-v2 self-initialises against a real
     * DOM and cannot be required in a unit test — which is precisely how the bug
     * this guards survived. ui-v2 hardcoded `startConversion(file, 'pdf')`, so
     * the Advanced format grid tracked a selection that nothing ever read:
     * choosing DOCX produced a PDF, silently.
     *
     * A null/empty/non-string selection means the user picked nothing, and PDF is
     * both the documented default and the previous behaviour for that case.
     * Non-strings are coerced too because startConversion() calls
     * `targetFormat.toUpperCase()` for its progress label.
     * @param {string|null} selected - FormatSelector.getSelectedFormat()
     * @returns {string}
     */
    function resolveStagedTargetFormat(selected) {
        return (typeof selected === 'string' && selected) ? selected : 'pdf';
    }

    /**
     * Option-attachment policy (H6/H-2/FF-1 3b-full): decide whether a set of
     * UI-read options is "non-default" and therefore must be attached to the
     * conversion request, or is untouched and should be omitted so the request
     * stays on the plain/fast conversion route (byte-identical to no options at
     * all). Moved out of ui-v2.js's buildConversionOptions so the CONTRACT —
     * which fields count as "touched" — is pinned by a node test instead of
     * only by reading the DOM-coupled function that also decides panel
     * visibility. ui-v2.js still owns reading values out of the DOM panels and
     * validating free text (isValidPageRange/isValidPrintArea); these functions
     * only answer "given already-read values, is this default or not".
     *
     * All three intentionally return a boolean, not the options object itself:
     * the caller already has the (possibly just-sanitized, e.g. an invalid page
     * range blanked to '') values in hand and knows what shape to attach.
     */

    /**
     * @param {{pageRange?: string, quality?: number, maxImageResolution?: number}} pdfOpts
     * @returns {boolean} true if ANY field is non-default (attach `options.pdf`)
     */
    function isNonDefaultPdfOptions(pdfOpts) {
        const o = pdfOpts || {};
        return !!(o.pageRange || o.quality || o.maxImageResolution);
    }

    /**
     * @param {{sheetIndex?: number, printArea?: string}} sheetOpts
     * @returns {boolean} true if a specific sheet or a print area was chosen
     *   (attach `options.sheetIndex`/`options.printArea`); sheetIndex -1 means
     *   "all sheets", the default.
     */
    function isNonDefaultSheetOptions(sheetOpts) {
        const o = sheetOpts || {};
        return o.sheetIndex !== -1 || !!o.printArea;
    }

    /**
     * @param {{delimiter?: string, encoding?: string, hasHeader?: boolean}} csvOpts
     * @returns {boolean} true if any field is non-default (attach `options.csv`).
     *   hasHeader is TRI-STATE: 'auto'/undefined (untouched) stays on the
     *   auto-detect path; an EXPLICIT boolean — true OR false — is a deliberate
     *   choice and must be honored, so `typeof hasHeader === 'boolean'` is the
     *   test, not `hasHeader === true` (H-2).
     */
    function isNonDefaultCsvOptions(csvOpts) {
        const o = csvOpts || {};
        return o.delimiter !== 'auto' || o.encoding !== 'UTF-8'
            || typeof o.hasHeader === 'boolean';
    }

    function csvOptionsToBridgeArgs(csvOpts) {
        const o = csvOpts || {};
        const delimiter = (o.delimiter === 'auto' || o.delimiter == null)
            ? 0
            : parseInt(o.delimiter, 10);
        const encoding = o.encoding || 'UTF-8';
        const startRow = 1; // header preserved; see note above
        return { delimiter: Number.isNaN(delimiter) ? 0 : delimiter, encoding, startRow };
    }

    // ------------------------------------------------------------------------
    // PERF-04: the text of a legacy Office file (.doc / .xls / .ppt), so its SCRIPTS can be detected instead of assumed.
    //
    // FontResolver used to ASSUME the CJK font (4 MB) for every OLE2 file, because decoding the raw container as text hits every
    // script on binary noise (measured: han 100% of 87 legacy fixtures). A STRUCTURED read decodes only the places text lives, so
    // the same detector the ZIP formats use can run on it: DOC by its piece table, PPT by its text atoms, XLS by its string
    // records. Every failure, every unknown and every thing not parsed means "unreadable", and the caller keeps today's assumption:
    // this code can only ever REMOVE a download, and only when it read the text.
    //
    // Input is hostile binary. Bounds: a byte cap (OLE_TEXT_MAX_BYTES), a total-text cap, a work budget counted in records,
    // pieces, strings and Escher records, a depth limit, and every offset and length checked against the stream it points into.
    // Nothing throws out of oleTextSample.
    // ------------------------------------------------------------------------
    const OLE_TEXT_MAX_BYTES = 32 * 1024 * 1024;     // a larger file keeps the assumption
    const OLE_TEXT_MAX_CHARS = 16 * 1024 * 1024;
    const OLE_TEXT_MAX_STEPS = 4000000;
    const OLE_STREAM_LIMIT = 32 * 1024 * 1024;

    function oleFail(reason) { const e = new Error('OLE text: ' + reason); e.oleReason = reason; return e; }

    function oleBudget() {
        const b = { steps: 0, chars: 0, parts: [] };
        b.step = (n) => { b.steps += (n === undefined ? 1 : n); if (b.steps > OLE_TEXT_MAX_STEPS) throw oleFail('work-budget'); };
        b.add = (str) => { if (!str) return; b.chars += str.length; if (b.chars > OLE_TEXT_MAX_CHARS) throw oleFail('text-cap'); b.parts.push(str); };
        return b;
    }

    function oleStream(cfb, entries, name) {
        const e = entries.find((x) => x.type === 2 && x.name === name);
        if (!e) return null;
        if (e.size > OLE_STREAM_LIMIT) throw oleFail('stream-too-large');
        return cfbStreamPrefix(cfb, e, OLE_STREAM_LIMIT);
    }

    // The OfficeArt blip headers of an EMF / WMF / PICT picture (recVer 0 + instance, then recType 0xF01A / 0xF01B / 0xF01C):
    // a vector picture can carry text that is not parsed here.
    function oleHasVectorPicture(u8) {
        for (let i = 3; i < u8.length; i++) {
            if (u8[i] !== 0xf0) continue;
            const t = u8[i - 1], lo = u8[i - 3], hi = u8[i - 2];
            if (t === 0x1a && (lo === 0x40 || lo === 0x50) && hi === 0x3d) return true;     // EMF  (instance 0x3D4 / 0x3D5)
            if (t === 0x1b && (lo === 0x60 || lo === 0x70) && hi === 0x21) return true;     // WMF  (instance 0x216 / 0x217)
            if (t === 0x1c && (lo === 0x20 || lo === 0x30) && hi === 0x54) return true;     // PICT (instance 0x542 / 0x543)
        }
        return false;
    }

    // OfficeArt shape text (WordArt, text on a shape): property 0xC0 "gtextUNICODE" is a complex UTF-16 string inside an OPT
    // record (recType 0xF00B, 0xF121 or 0xF122). Found by scanning the stream for OPT headers, whatever container holds them.
    function oleEscherText(stream, b) {
        const n = stream.length;
        for (let i = 3; i + 8 <= n; i++) {
            const t = stream[i];
            if (!(stream[i - 1] === 0xf0 && (t === 0x0b || t === 0x21 || t === 0x22))) {
                if (!(t === 0xf0 && (stream[i - 1] === 0x0b || stream[i - 1] === 0x21 || stream[i - 1] === 0x22))) continue;
            }
            // the header is [verInstLo, verInstHi, typeLo, 0xF0]; find where it starts
            const h = (stream[i] === 0xf0) ? i - 3 : null;
            if (h === null || h < 0) continue;
            const verLo = stream[h], typeLo = stream[h + 2];
            if (!(typeLo === 0x0b || typeLo === 0x21 || typeLo === 0x22) || (verLo & 0x0f) !== 3) continue;
            const inst = (verLo >> 4) | (stream[h + 1] << 4);
            const len = (stream[h + 4] | (stream[h + 5] << 8) | (stream[h + 6] << 16) | (stream[h + 7] << 24)) >>> 0;
            const body = h + 8;
            if (inst === 0 || inst > 1000 || len < inst * 6 || body + len > n) continue;
            b.step(inst + 1);
            let complexAt = body + inst * 6;
            for (let k = 0; k < inst; k++) {
                const o = body + k * 6;
                const opid = stream[o] | (stream[o + 1] << 8);
                const op = (stream[o + 2] | (stream[o + 3] << 8) | (stream[o + 4] << 16) | (stream[o + 5] << 24)) >>> 0;
                if (!(opid & 0x8000)) continue;                                   // not a complex property
                if (complexAt + op > body + len) break;                           // sizes run past the record: stop with this one
                if ((opid & 0x3fff) === 0xc0 && op >= 2 && op <= OLE_TEXT_MAX_CHARS) b.add(new TextDecoder('utf-16le').decode(stream.subarray(complexAt, complexAt + (op & ~1))));
                complexAt += op;
            }
        }
    }

    function oleU16(b, o) { return b[o] | (b[o + 1] << 8); }
    function oleU32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

    // ---- DOC (Word 97 and later): the piece table (Clx) says where every character of every story lives
    function oleDocText(cfb, entries, b) {
        const wd = oleStream(cfb, entries, 'WordDocument');
        if (!wd || wd.length < 0x1aa) throw oleFail('no-worddocument');
        if (oleU16(wd, 0) !== 0xa5ec) throw oleFail('not-a-word-fib');
        if (oleU16(wd, 2) < 0xc1) throw oleFail('pre-word97');
        const flags = oleU16(wd, 0x0a);
        if (flags & 0x0100) throw oleFail('encrypted');
        const tbl = oleStream(cfb, entries, flags & 0x0200 ? '1Table' : '0Table');
        if (!tbl) throw oleFail('no-table-stream');
        const fcClx = oleU32(wd, 0x1a2), lcbClx = oleU32(wd, 0x1a6);
        if (!lcbClx || fcClx > tbl.length || lcbClx > tbl.length - fcClx) throw oleFail('no-clx');
        const end = fcClx + lcbClx;
        let p = fcClx;
        while (p < end && tbl[p] === 1) { b.step(); if (p + 3 > end) throw oleFail('bad-prc'); p += 3 + oleU16(tbl, p + 1); }
        if (p + 5 > end || tbl[p] !== 2) throw oleFail('no-pcdt');
        const lcb = oleU32(tbl, p + 1); p += 5;
        if (p + lcb > end || lcb < 16 || (lcb - 4) % 12 !== 0) throw oleFail('bad-plcpcd');
        const n = (lcb - 4) / 12;
        b.step(n);
        const cpAt = (i) => oleU32(tbl, p + 4 * i);
        const pcd = p + 4 * (n + 1);
        const dec8 = new TextDecoder('windows-1252'), dec16 = new TextDecoder('utf-16le');
        for (let i = 0; i < n; i++) {
            const cch = cpAt(i + 1) - cpAt(i);
            if (cch < 0 || cch > OLE_TEXT_MAX_CHARS) throw oleFail('bad-cp');
            if (cch === 0) continue;
            const fc = oleU32(tbl, pcd + 8 * i + 2);
            if (fc & 0x40000000) {
                const off = (fc & 0x3fffffff) >>> 1;
                if (off + cch > wd.length) throw oleFail('piece-outside');
                b.add(dec8.decode(wd.subarray(off, off + cch)));
            } else {
                if (fc + 2 * cch > wd.length) throw oleFail('piece-outside');
                b.add(dec16.decode(wd.subarray(fc, fc + 2 * cch)));
            }
        }
        oleEscherText(tbl, b);
    }

    // ---- PPT (PowerPoint 97 and later): text atoms anywhere in the record tree
    function olePptText(cfb, entries, b) {
        const pd = oleStream(cfb, entries, 'PowerPoint Document');
        if (!pd) throw oleFail('no-powerpoint-document');
        const dec8 = new TextDecoder('windows-1252'), dec16 = new TextDecoder('utf-16le');
        const walk = (s, e, depth) => {
            let p = s;
            while (p + 8 <= e) {
                b.step();
                const ver = pd[p] & 0x0f, type = oleU16(pd, p + 2), len = oleU32(pd, p + 4), body = p + 8;
                if (len > e - body) throw oleFail('record-outside');
                if (type === 0x0fa0 || type === 0x0fba) b.add(dec16.decode(pd.subarray(body, body + (len & ~1))) + '\n');
                else if (type === 0x0fa8) b.add(dec8.decode(pd.subarray(body, body + len)) + '\n');
                else if (type === 0x0fc3 || type === 0x1011) throw oleFail('embedded-object');   // ExOleObjAtom / ExOleObjStg
                else if (ver === 0x0f) { if (depth >= 32) throw oleFail('too-deep'); walk(body, body + len, depth + 1); }
                p = body + len;
            }
        };
        walk(0, pd.length, 0);
        oleEscherText(pd, b);
    }

    // ---- XLS (BIFF8): the string-bearing records that are drawn (cells, formula results, text boxes, headers and footers, number
    // formats, sheet names, font names). Charts are not parsed: a workbook with one keeps the assumption.
    function oleXlsText(cfb, entries, b) {
        const wb = oleStream(cfb, entries, 'Workbook');
        if (!wb) throw oleFail(oleStream(cfb, entries, 'Book') ? 'pre-biff8' : 'no-workbook');
        const dec8 = new TextDecoder('windows-1252'), dec16 = new TextDecoder('utf-16le');
        // Records are streamed, never collected: a hostile 32 MB workbook of empty 4-byte records would otherwise become ~8M small JS
        // arrays (hundreds of MB of garbage on the main thread) before the work budget could stop it. R is one reused cursor; `rec(q)`
        // fills it for the record at q, or returns false at a truncated tail (what exists is read).
        const R = { id: 0, o: 0, len: 0, end: 0 };
        const rec = (q) => {
            if (q + 4 > wb.length) return false;
            const len = oleU16(wb, q + 2);
            if (q + 4 + len > wb.length) return false;
            R.id = oleU16(wb, q); R.o = q + 4; R.len = len; R.end = q + 4 + len;
            return true;
        };
        if (!rec(0) || R.id !== 0x0809) throw oleFail('no-bof');
        if (oleU16(wb, R.o) < 0x0600) throw oleFail('pre-biff8');
        // an XLUnicodeString-like run: `cch` characters starting at the flags byte `o` (high byte = bit 0), inside [o, limit)
        const str = (o, cch, limit) => {
            if (o >= limit) return null;
            const high = !!(wb[o] & 1), nb = high ? 2 * cch : cch;
            if (cch > OLE_TEXT_MAX_CHARS || o + 1 + nb > limit) return null;
            return (high ? dec16 : dec8).decode(wb.subarray(o + 1, o + 1 + nb));
        };
        for (let q = 0; rec(q);) {
            const id = R.id, o = R.o, len = R.len, end = R.end;
            b.step();
            q = end;                                                          // where the next record starts (an SST moves it past its CONTINUEs)
            if (id === 0x0809 && len >= 4 && oleU16(wb, o + 2) === 0x0020) throw oleFail('chart');          // a chart sheet
            if (id === 0x1033 || id === 0x1002) throw oleFail('chart');                                     // chart records
            if (id === 0x00fc) {                                                                             // SST + its CONTINUE records
                if (len < 8) throw oleFail('bad-sst');
                const unique = Math.min(oleU32(wb, o + 4), OLE_TEXT_MAX_STEPS);
                let nq = end;                                                  // the next CONTINUE of the chain starts here
                let pos = o + 8, pend = end;
                const nextPart = () => {
                    b.step();
                    if (!rec(nq) || R.id !== 0x003c) return false;
                    pos = R.o; pend = R.end; nq = R.end; return true;
                };
                for (let k = 0; k < unique; k++) {
                    b.step();
                    if (pos + 3 > pend && !nextPart()) break;
                    const cch = oleU16(wb, pos), fl = wb[pos + 2]; pos += 3;
                    let cRun = 0, cbExt = 0;
                    if (fl & 8) { cRun = oleU16(wb, pos); pos += 2; }
                    if (fl & 4) { cbExt = oleU32(wb, pos); pos += 4; }
                    let high = !!(fl & 1), left = cch, out = '';
                    while (left > 0) {
                        if (pos >= pend) { if (!nextPart()) throw oleFail('sst-truncated'); high = !!(wb[pos] & 1); pos++; continue; }   // a continuation starts with its own flags byte
                        const take = Math.min(left, Math.floor((pend - pos) / (high ? 2 : 1)));
                        if (take <= 0) { pos = pend; continue; }
                        const nb = take * (high ? 2 : 1);
                        out += (high ? dec16 : dec8).decode(wb.subarray(pos, pos + nb));
                        pos += nb; left -= take;
                    }
                    let skip = cRun * 4 + cbExt;
                    while (skip > 0) { const here = Math.min(skip, pend - pos); pos += here; skip -= here; if (skip > 0 && !nextPart()) break; }
                    b.add(out + '\n');
                }
                while (rec(nq) && R.id === 0x003c) { b.step(); nq = R.end; }   // the rest of the chain is not records of their own
                q = nq;
            } else if (id === 0x0204 || id === 0x00d6) { if (len >= 9) { const t = str(o + 8, oleU16(wb, o + 6), end); if (t) b.add(t + '\n'); } }      // LABEL, RSTRING
            else if (id === 0x0207) { if (len >= 3) { const t = str(o + 2, oleU16(wb, o), end); if (t) b.add(t + '\n'); } }                           // STRING (a formula's text result)
            else if (id === 0x041e) { if (len >= 5) { const t = str(o + 4, oleU16(wb, o + 2), end); if (t) b.add(t + '\n'); } }                      // FORMAT
            else if (id === 0x0014 || id === 0x0015) { if (len >= 3) { const t = str(o + 2, oleU16(wb, o), end); if (t) b.add(t + '\n'); } }         // HEADER, FOOTER
            else if (id === 0x0085) { if (len >= 8) { const t = str(o + 7, wb[o + 6], end); if (t) b.add(t + '\n'); } }                              // BOUNDSHEET name
            else if (id === 0x0031) { if (len >= 16) { const t = str(o + 15, wb[o + 14], end); if (t) b.add(t + '\n'); } }                           // FONT name
            else if (id === 0x01b6) {                                                                                                                // TXO: its text is in the CONTINUE after it
                const cchText = len >= 12 ? oleU16(wb, o + 10) : 0;
                if (cchText > 0 && rec(end) && R.id === 0x003c) { const t = str(R.o, cchText, R.end); if (t) b.add(t + '\n'); }
            }
        }
        oleEscherText(wb, b);
    }

    /**
     * The text of a legacy Office file, for script detection only (never shown, never converted).
     * @param {Uint8Array|ArrayBuffer} bytes
     * @param {string} ext - 'doc', 'xls' or 'ppt' (or a name ending in one)
     * @returns {{text: string, reason: null} | {text: null, reason: string}} `reason` says why nothing was read (the caller then
     *   keeps its assumption): 'too-large', 'not-cfb', 'format', 'vector-picture', 'embedded-object', 'chart', 'pre-word97',
     *   'pre-biff8', 'encrypted', 'work-budget', 'text-cap', ... or 'error' for anything unforeseen. Never throws.
     */
    function oleTextSample(bytes, ext) {
        const none = (reason) => ({ text: null, reason });
        try {
            const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
            // pps (slide show) and pot (template) are the same binary PowerPoint format as ppt: the text lives in the same 'PowerPoint Document' stream
            if (e !== 'doc' && e !== 'xls' && e !== 'ppt' && e !== 'pps' && e !== 'pot') return none('format');
            const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes) : null;
            if (!u8) return none('no-bytes');
            if (u8.length > OLE_TEXT_MAX_BYTES) return none('too-large');
            if (u8.length < 512 || !CFB_MAGIC.every((m, i) => u8[i] === m)) return none('not-cfb');
            if (oleHasVectorPicture(u8)) return none('vector-picture');
            const cfb = cfbOpen(u8);
            const entries = cfbRootEntries(cfb);
            if (entries.some((x) => x.type === 1 && /^(ObjectPool|MBD[0-9A-F]*)$/.test(x.name))) return none('embedded-object');
            const b = oleBudget();
            if (e === 'doc') oleDocText(cfb, entries, b);
            else if (e === 'ppt' || e === 'pps' || e === 'pot') olePptText(cfb, entries, b);
            else oleXlsText(cfb, entries, b);
            return { text: b.parts.join(''), reason: null };
        } catch (err) {
            return none((err && err.oleReason) || 'error');
        }
    }

    // ------------------------------------------------------------------------
    // Plain sentences for engine refusals: raw engine text never reaches a user.
    //
    // A file the engine cannot read used to show the user "Error: LOAD_FAILED: Failed to load document (LOK:
    // loadComponentFromURL returned an empty reference)", "RuntimeError: null function" or "[object
    // WebAssembly.Exception]". The machine code stays in the protocol (err.code, err.message are untouched, for the MCP and
    // the console); the page asks userMessageFor() for the text it shows. A message that is not engine text (every sentence
    // this code base writes for a user) passes through exactly as it was.
    // ------------------------------------------------------------------------
    // one contraction style throughout (the code base's user sentences use them: "can't", "isn't"); each sentence has a next step
    const USER_TEXT_LOAD_FAILED = "The converter couldn't open this file. It may be damaged, or it may not be the kind of file its name says. " +
        'Check that it opens in the app that made it, then save a fresh copy and try again.';
    const USER_TEXT_EXPORT_FAILED = "The converter opened this file but couldn't create the result. Try a different output format, or save a fresh copy of the file and try again.";
    // A trap is not necessarily a bad file: it can be our own defect (BUG-28 on valid PDFs), so this never says the file is damaged.
    const USER_TEXT_ENGINE_STOPPED = 'The converter stopped unexpectedly while processing this file. Please try again. If it happens again, save a fresh copy of the file and try that.';
    // BUG-76: the CONVERT_ERROR code the worker puts on any WebAssembly.RuntimeError of a conversion (additive; CONTRACT_VERSION unchanged).
    // The reply keeps its raw `error` text (hosts detect a trap by it, to retry on a fresh engine: isWasmMemoryTrap) and gains
    // `userMessage`, the one sentence for a user. A host shows userMessage (or this constant), never the raw text.
    const ENGINE_TRAP_CODE = 'ENGINE_TRAP';
    const ENGINE_TRAP_TEXT = USER_TEXT_ENGINE_STOPPED;
    // BUG-202: the engine recurses once per level of nesting, and a file nested deeply enough overflows the call stack. It is no trap (a JS
    // RangeError, the same file fails the same way again), so it has its own CONVERT_ERROR code and sentence, and is not retried.
    const NESTING_TOO_DEEP_CODE = 'NESTING_TOO_DEEP';
    const NESTING_TOO_DEEP_TEXT = "The converter couldn't convert this file: its content is nested too deeply. Save a copy with a simpler layout and try again.";
    const RAW_STACK_OVERFLOW = /Maximum call stack size exceeded|too much recursion/;
    // true: a stack overflow with engine (wasm) frames. A script's own overflow (a huge argument list) says nothing about the file.
    function isEngineStackOverflow(err) {
        return !!err && typeof err === 'object' && RAW_STACK_OVERFLOW.test(String(err.message)) && /wasm/.test(String(err.stack));
    }
    const USER_TEXT_BAD_REQUEST = "The converter couldn't process this file with these settings. Please check the options and try again.";
    const USER_TEXT_INTERNAL = "The converter couldn't process this file. Please reload the page and try again.";
    const CONVERSION_FAILED_TEXT = 'Conversion failed. Please try again.';
    // The note the driver appends to an engine refusal of a PDF that has an /Encrypt entry. ONE constant: the driver appends it and
    // userMessageFor recognises it by the same text.
    const ENCRYPTED_PDF_HINT = "This PDF is encrypted and may need a password, which the converter can't use yet: " +
        'if it asks for one when you open it, save a copy without a password and drop that copy here.';
    const RAW_TRAP = /RuntimeError|WebAssembly\.|\[object [A-Za-z.]*Exception\]|\bnull function\b|memory access out of bounds|function signature mismatch|table index is out of bounds|Aborted\(/;
    const RAW_CODE_PREFIX = /^(?:[A-Za-z]*Error: )?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+):/;

    /**
     * The sentence to show a user for a conversion error. Pure.
     * @param {Error|string|null} err - an error (or its message) from a conversion
     * @returns {string}
     */
    function userMessageFor(err) {
        // BUG-76: a trap the worker has coded (ENGINE_TRAP) is the one sentence whatever its message holds
        if (err && typeof err === 'object' && err.code === ENGINE_TRAP_CODE) return USER_TEXT_ENGINE_STOPPED;
        if (err && typeof err === 'object' && err.code === NESTING_TOO_DEEP_CODE) return NESTING_TOO_DEEP_TEXT;   // BUG-202
        if (err && typeof err === 'object' && err.code === 'LOAD_STALLED') return USER_TEXT_LOAD_STALLED;   // BUG-107
        if (err && typeof err === 'object' && err.code === 'ENGINE_FILE_MISMATCH') return USER_TEXT_ENGINE_FILE_MISMATCH;   // BUG-50
        if (err && typeof err === 'object' && err.code === 'MACRO_CARRY_FAILED') return err.userMessage || USER_TEXT_MACRO_FAILED;   // FEAT-28: one sentence, whatever the reason
        const msg = typeof err === 'string' ? err : String((err && err.message) || '');
        if (!msg) return CONVERSION_FAILED_TEXT;
        // the authored encrypted-PDF note appended to an engine refusal is a sentence for the user: keep it (one shared constant)
        const tail = msg.indexOf(ENCRYPTED_PDF_HINT) >= 0 ? ' ' + ENCRYPTED_PDF_HINT : '';
        const m = RAW_CODE_PREFIX.exec(msg);
        const code = m ? m[1] : null;
        if (/LOAD_FAILED/.test(msg)) return USER_TEXT_LOAD_FAILED + tail;
        if (/EXPORT_FAILED/.test(msg)) return USER_TEXT_EXPORT_FAILED + tail;
        if (RAW_TRAP.test(msg) || RAW_STACK_OVERFLOW.test(msg)) return USER_TEXT_ENGINE_STOPPED + tail;
        if (code === 'INVALID_PARAM') return USER_TEXT_BAD_REQUEST;
        if (code === 'INPUT_MISSING' || code === 'INIT_FAILED' || code === 'INTERNAL_ERROR') return USER_TEXT_INTERNAL;
        return msg;
    }

    // ------------------------------------------------------------------------
    // BUG-65 phase 2: a PDF that converts to an EMPTY DOCX / PPTX.
    //
    // Measured (real engine): the 63 corpus PDFs give 0 empty outputs in 124 conversions, but a PDF with a damaged cross-reference table
    // (cut by as little as 0.1%, or bit-flipped) converts "successfully" to a file with nothing in it in most cases: no error, a silent
    // lie. No input marker predicts it (a PDF cut by its last 20 bytes converts in full), so the OUTPUT is checked: no text, no picture or
    // media, no table, and no shape other than an empty placeholder. Positive evidence only: any doubt (a part this cannot read, a large
    // part, media, a chart) means "not empty", so the check can only ever turn a file that holds nothing into an error or a notice.
    // ------------------------------------------------------------------------
    const EMPTY_OUTPUT_MIN_INPUT_BYTES = 4096;       // at or above: an error; below: a notice (a tiny PDF may really be blank)
    const EMPTY_OUTPUT_SCAN_BYTES = 64 * 1024;       // an empty document is a few KB of XML; a part bigger than this holds something
    const EMPTY_OUTPUT_ERROR_TEXT = 'This PDF converted to an empty file. It may be damaged: open it in a PDF reader, save a copy, and try again.';
    const EMPTY_OUTPUT_NOTICE_TEXT = "The converted file is empty. If this PDF should have content, it may be damaged: open it in a PDF reader, save a copy, and try again.";

    // BUG-163: U+FFFE and U+FFFF cannot be written into XML at all. A link address holding one made the engine stop writing a Word or PowerPoint package half way, and
    // the half file was delivered as a success. Two defences: the character is dropped from link addresses of HTML and Markdown inputs BEFORE anything judges them
    // (so `java&#xFFFE;script:` is judged as `javascript:`), and every Office/OpenDocument output is checked for missing parts (missingPackagePart).
    // the raw UTF-8 bytes as the scan sees them, one character each: only on a page that IS UTF-8 (in Shift-JIS the same bytes are ordinary characters)
    const UTF8_NONCHAR_BYTES_RE = /\xEF\xBF[\xBE\xBF]/g;
    const XML_NONCHAR_RE = /[\uFFFE\uFFFF]|&#(?:[xX]0*[fF]{3}[eEfF](?![0-9a-fA-F])|0*6553[45](?![0-9]));?|%[eE][fF]%[bB][fF]%[bB][eEfF]/g;
    function stripXmlNonCharacters(value, utf8Bytes) {
        let v = String(value);
        for (let i = 0; i < 8; i++) { let next = v.replace(XML_NONCHAR_RE, ''); if (utf8Bytes) next = next.replace(UTF8_NONCHAR_BYTES_RE, ''); if (next === v) break; v = next; }
        return v;
    }
    // the parts that hold content: one of these named by the package and absent from it means the file is cut short (pictures and web links are not among them)
    const PACKAGE_CONTENT_RELS = new Set(['officedocument', 'worksheet', 'sharedstrings', 'slide', 'slidelayout', 'slidemaster', 'theme', 'header', 'footer', 'footnotes',
        'endnotes', 'comments', 'styles', 'numbering', 'chart', 'drawing', 'notesslide']);
    const PACKAGE_MAIN_PART = { docx: 'word/document.xml', docm: 'word/document.xml', dotm: 'word/document.xml', xlsx: 'xl/workbook.xml', xlsm: 'xl/workbook.xml', xltm: 'xl/workbook.xml',
        pptx: 'ppt/presentation.xml', pptm: 'ppt/presentation.xml', potm: 'ppt/presentation.xml', ppsm: 'ppt/presentation.xml', odt: 'content.xml', ods: 'content.xml', odp: 'content.xml' };
    const PACKAGE_RELS_BYTES = 64 * 1024 * 1024;
    // BUG-163: the package inside OUR OWN password-protected OOXML output (ECMA-376 "agile": a compound file holding EncryptionInfo and EncryptedPackage), decrypted only
    // to read which parts it has. Read with the worker's compound-file reader and WebCrypto; anything else than agile AES-CBC throws.
    const OOXML_HASHES = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA384: 'SHA-384', SHA512: 'SHA-512' };
    const OOXML_KEY_VALUE_BLOCK = [0x14, 0x6e, 0x0b, 0xe7, 0xab, 0xac, 0xd0, 0xd6];
    async function ooxmlDecryptPackage(u8, password) {
        const subtle = (typeof crypto !== 'undefined' && crypto.subtle) || null;
        if (!subtle) throw new Error('OOXML: no WebCrypto');
        const cfb = cfbOpen(u8);
        const streams = new Map(cfbRootEntries(cfb).filter((x) => x.type === 2).map((x) => [x.name, x]));
        const stream = (name) => { const e = streams.get(name); if (!e) throw new Error('OOXML: no ' + name); return cfbStreamPrefix(cfb, e, e.size, true); };
        const info = stream('EncryptionInfo');
        if (info.length < 8 || u16le(info, 0) !== 4 || u16le(info, 2) !== 4) throw new Error('OOXML: not an agile EncryptionInfo');
        const xml = new TextDecoder().decode(info.subarray(8));
        const element = (name) => {
            const m = new RegExp('<(?:\\w+:)?' + name + '\\s[^>]*>').exec(xml);
            return (attr) => { const a = m && new RegExp('\\s' + attr + '="([^"]*)"').exec(m[0]); if (!a) throw new Error('OOXML: no ' + name + '/' + attr); return a[1]; };
        };
        const bytesOf = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const join = (a, b) => { const out = new Uint8Array(a.length + b.length); out.set(a, 0); out.set(b, a.length); return out; };
        const le32 = (n) => new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
        const fit = (a, n) => { const out = new Uint8Array(n).fill(0x36); out.set(a.subarray(0, n)); return out; };
        const data = element('keyData'), key = element('encryptedKey');
        const hashOf = (el) => { const h = OOXML_HASHES[el('hashAlgorithm')]; if (!h || el('cipherAlgorithm') !== 'AES' || el('cipherChaining') !== 'ChainingModeCBC') throw new Error('OOXML: unsupported cipher'); return h; };
        const digest = async (alg, b) => new Uint8Array(await subtle.digest(alg, b));
        // AES-CBC without padding: WebCrypto insists on PKCS#7, so one encrypted block of padding is put behind the data
        const decrypt = async (keyBytes, iv, cipher) => {
            const k = await subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
            const pad = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: cipher.slice(cipher.length - 16) }, k, new Uint8Array(0)));
            return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv }, k, join(cipher, pad)));
        };
        const keyHash = hashOf(key), spin = Number(key('spinCount')), salt = bytesOf(key('saltValue'));
        if (!(spin >= 0 && spin <= 1000000)) throw new Error('OOXML: unsupported spin count');
        const pw = new Uint8Array(password.length * 2);
        for (let i = 0; i < password.length; i++) { pw[2 * i] = password.charCodeAt(i) & 255; pw[2 * i + 1] = password.charCodeAt(i) >> 8; }
        let h = await digest(keyHash, join(salt, pw));
        for (let i = 0; i < spin; i++) h = await digest(keyHash, join(le32(i), h));
        h = await digest(keyHash, join(h, new Uint8Array(OOXML_KEY_VALUE_BLOCK)));
        const packageKey = (await decrypt(fit(h, Number(key('keyBits')) / 8), fit(salt, Number(key('blockSize'))), bytesOf(key('encryptedKeyValue')))).slice(0, Number(data('keyBits')) / 8);
        const dataHash = hashOf(data), dataSalt = bytesOf(data('saltValue')), block = Number(data('blockSize'));
        const enc = stream('EncryptedPackage');
        const size = u32le(enc, 0) + u32le(enc, 4) * 0x100000000;
        const cipher = enc.subarray(8);
        if (size > cipher.length || cipher.length % 16 !== 0) throw new Error('OOXML: bad EncryptedPackage');
        const out = new Uint8Array(cipher.length);
        for (let i = 0, off = 0; off < cipher.length; i++, off += 4096) {
            out.set(await decrypt(packageKey, fit(await digest(dataHash, join(dataSalt, le32(i))), block), cipher.subarray(off, off + 4096)), off);
        }
        return out.subarray(0, size);
    }

    /**
     * The first part an Office or OpenDocument output lacks, or null when it is whole (or the target is not such a package). An encrypted OOXML file is opened with
     * `password` (throws when it cannot be read); without one, and for an encrypted OpenDocument file, it is not judged. Only the zip directory and the .rels parts are read.
     */
    async function missingPackagePart(bytes, target, password) {
        const t = String(target == null ? '' : target).toLowerCase();
        const main = Object.prototype.hasOwnProperty.call(PACKAGE_MAIN_PART, t) ? PACKAGE_MAIN_PART[t] : null;
        if (!main) return null;
        let u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes || 0);
        if (u8.length >= 8 && u8[0] === 0xD0 && u8[1] === 0xCF && u8[2] === 0x11 && u8[3] === 0xE0) {
            if (typeof password !== 'string') return null;
            u8 = await ooxmlDecryptPackage(u8, password);
        }
        let dir;
        try { dir = zipDirectory(u8); } catch (e) { return 'the package itself'; }
        // a password-protected OpenDocument file is one `encrypted-package` entry (the engine's own encryption): its parts cannot be read, so it is not judged
        if (main === 'content.xml' && dir.has('encrypted-package')) return null;
        if (!dir.has(main)) return main;
        if (main === 'content.xml') return null;
        for (const name of ['[content_types].xml', '_rels/.rels']) if (!dir.has(name)) return name;
        for (const [key, entry] of dir) {
            const m = /^(.*?)_rels\/([^\/]*)\.rels$/.exec(key);
            if (!m) continue;
            let xml;
            try { xml = await zipEntryText(u8, entry, PACKAGE_RELS_BYTES); } catch (e) { return key; }
            for (const rel of xml.match(/<Relationship\b[^>]*>/g) || []) {
                const attr = (n) => { const a = new RegExp('\\s' + n + '="([^"]*)"').exec(rel); return a ? a[1] : ''; };
                if (/^external$/i.test(attr('TargetMode')) || !PACKAGE_CONTENT_RELS.has(attr('Type').split('/').pop().toLowerCase())) continue;
                let target2 = attr('Target').replace(/&amp;/g, '&');
                try { target2 = decodeURIComponent(target2); } catch (e) { /* not percent-encoded */ }
                const path = [];
                for (const seg of (target2.startsWith('/') ? target2 : m[1] + target2).split('/')) { if (seg === '..') path.pop(); else if (seg && seg !== '.') path.push(seg); }
                const want = path.join('/').toLowerCase();
                if (want && !dir.has(want)) return want;
            }
        }
        return null;
    }
    const OUTPUT_KIND_NAME = { docx: 'Word', docm: 'Word', dotm: 'Word', xlsx: 'Excel', xlsm: 'Excel', xltm: 'Excel', pptx: 'PowerPoint', pptm: 'PowerPoint', potm: 'PowerPoint', ppsm: 'PowerPoint', md: 'Markdown' };
    const USER_TEXT_OUTPUT_UNCHECKED = 'The password-protected file could not be checked, so it was not kept. Try again, or convert without a password.';
    function outputIncompleteText(target) {
        const kind = OUTPUT_KIND_NAME[String(target).toLowerCase()] || 'OpenDocument';
        return 'The ' + kind + ' file came out with parts missing, so it was not kept. The likely cause is a link in your document that holds an invalid character. ' +
            'Remove or retype that link, or convert to PDF.';
    }

    /**
     * Is this DOCX / PPTX, as the engine wrote it, empty? true only on positive evidence; false for anything else, including every
     * other format and every failure.
     * @param {Uint8Array|ArrayBuffer} bytes - the converted file
     * @param {string} ext - 'docx' or 'pptx'
     * @returns {Promise<boolean>}
     */
    async function outputIsEmpty(bytes, ext) {
        try {
            const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
            if (e !== 'docx' && e !== 'pptx') return false;
            const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes) : null;
            if (!u8 || u8.length < 22) return false;
            const dir = zipDirectory(u8);
            const chars = (x) => x.replace(/<[^>]+>/g, '').replace(/[\t\n\v\f\r ]+/g, '').length;
            if (e === 'docx') {
                // Every part that can hold what a reader sees, not only the body: headers, footers, footnotes, endnotes, comments and the
                // glossary (a text box or a table there is content too), and an altChunk (embedded HTML / RTF / text) or a media / embedding
                // / chart part. Content found in any of them means "not empty".
                const parts = [];
                for (const [k, v] of dir) {
                    if (/^word\/(?:.*\/)?(?:media|embeddings|charts|diagrams)\//.test(k) || k.startsWith('word/afchunk')) return false;
                    if (k === 'word/document.xml' || /^word\/(?:header|footer)\d*\.xml$/.test(k) || k === 'word/footnotes.xml' || k === 'word/endnotes.xml'
                        || /^word\/comments(?:Extended|Ids|Extensible)?\.xml$/.test(k) || /^word\/glossary\/.*\.xml$/.test(k)) parts.push([k, v]);
                }
                const main = parts.find(([k]) => k === 'word/document.xml');
                if (!main) return false;
                let total = 0;
                for (const [, v] of parts) total += v.size;
                if (total > EMPTY_OUTPUT_SCAN_BYTES) return false;
                for (const [, v] of parts) {
                    const x = await zipEntryText(u8, v);
                    if (chars((x.match(/<w:t(?: [^>]*)?>[^<]*<\/w:t>/g) || []).join(' ')) > 0) return false;
                    if (/<w:drawing|<w:pict|<w:object|<w:tbl[ >\/]|<w:sdt[ >\/]|<w:fldSimple|<w:instrText/.test(x)) return false;
                }
                return true;
            }
            const slides = [];
            for (const [k, v] of dir) {
                if (/^ppt\/slides\/slide\d+\.xml$/.test(k)) slides.push(v);
                else if (k.startsWith('ppt/media/') || k.startsWith('ppt/embeddings/') || k.startsWith('ppt/charts/') || k.startsWith('ppt/diagrams/')) return false;
            }
            if (!slides.length || slides.length > 5000) return false;
            let total = 0;
            for (const v of slides) total += v.size;
            if (total > EMPTY_OUTPUT_SCAN_BYTES) return false;
            for (const v of slides) {
                const x = await zipEntryText(u8, v);
                if (chars((x.match(/<a:t(?: [^>]*)?>[^<]*<\/a:t>/g) || []).join(' ')) > 0) return false;
                if (/<p:pic[ >\/]|<a:blip[ >\/]|<p:cxnSp[ >\/]|<p:graphicFrame[ >\/]|<p:grpSp[ >\/]|<p:oleObj/.test(x)) return false;
                for (const sp of (x.match(/<p:sp[ >][\s\S]*?<\/p:sp>/g) || [])) if (!/<p:ph[ \/>]/.test(sp)) return false;   // a drawn shape that is not an empty placeholder
            }
            return true;
        } catch (err) {
            return false;
        }
    }

    /**
     * What to do with the converted file of a PDF input: null (nothing to say), or {kind: 'error' | 'notice', message}. An error for an
     * input of at least EMPTY_OUTPUT_MIN_INPUT_BYTES, a notice for a smaller one.
     */
    // BUG-117: a PDF with no text layer (a scan: the pages are pictures) converted to plain text gave a 0-byte file, and the page said only
    // "Conversion returned empty result". Word and the other editable targets keep the pages as pictures; plain text cannot, so it says so.
    const PDF_NO_TEXT_LAYER_TEXT = "This PDF has no text in it (it may be a scan), so there's no text to save. Convert it to Word to keep its pages as pictures.";
    /** True when a text output holds nothing a reader could see: no bytes, or only whitespace, NULs, form feeds and byte-order marks. */
    function textOutputIsBlank(bytes) {
        if (!bytes || typeof bytes.length !== 'number') return false;
        for (let i = 0; i < bytes.length; i++) {
            const b = bytes[i];
            if (b <= 0x20) continue;                                                     // whitespace, NUL (UTF-16), form feed
            if ((b === 0xEF && bytes[i + 1] === 0xBB && bytes[i + 2] === 0xBF)) { i += 2; continue; }   // UTF-8 BOM
            if ((b === 0xFF && bytes[i + 1] === 0xFE) || (b === 0xFE && bytes[i + 1] === 0xFF)) { i += 1; continue; }   // UTF-16 BOM
            if (b === 0xC2 && bytes[i + 1] === 0xA0) { i += 1; continue; }               // no-break space
            return false;
        }
        return true;
    }

    async function emptyOutputVerdict(outputBytes, targetFormat, inputByteLength) {
        if (!(await outputIsEmpty(outputBytes, targetFormat))) return null;
        return inputByteLength >= EMPTY_OUTPUT_MIN_INPUT_BYTES
            ? { kind: 'error', message: EMPTY_OUTPUT_ERROR_TEXT } : { kind: 'notice', message: EMPTY_OUTPUT_NOTICE_TEXT };
    }

    // ------------------------------------------------------------------------
    // BUG-73: how large a CSV/TSV the in-page fast path (csv_fast_path.js, jsPDF) may be handed.
    //
    // jsPDF keeps the whole document in memory, so the tab's memory follows the number of rows (cells) drawn, not the
    // bytes: measured in the real page (headless Chrome, 2026-11-07, flat 5-column CSV of about 38 bytes a row; the
    // browser alone is about 1 GiB of that): 5 MB (133k rows) peaked at 1.9 GiB with 690 MB of JS heap; 10 MB at 2.9 GiB;
    // 15 MB at 4.3 GiB; 20 MB at 6.1 GiB. A tab is killed far below that on most machines. The engine path (Calc) is
    // lean: 20 MB flat 2.2 GiB, 30 MB flat 2.5 GiB (slower: 72 s and 116 s). So a file over this size goes to the
    // engine, on the website and in the MCP, which read this ONE constant. 4 MiB is about 105k flat rows: about 550 MB
    // of JS heap. (A CSV over 1,048,576 rows cannot be converted by the engine either and is refused cleanly
    // (ROW_LIMIT, BUG-70) instead of killing the tab.) It rises again when the fast path stops holding the document.
    // ------------------------------------------------------------------------
    const CSV_FAST_PATH_MAX_BYTES = 4 * 1024 * 1024;
    // The line in bytes is not enough: a narrow file packs several times more rows into the same bytes. Measured (real page, whole browser
    // tree; the browser alone is about 1 GiB): the cost follows ROWS, about 5.6-7 KB of tab memory per row whatever the column count: the
    // flat 5-column file at 4 MiB (108k rows, 540k cells) peaks at 1.77 GiB, and a ONE-column file of 590,000 rows (3.4 MB, 590k cells)
    // peaks at 4.36 GiB. Each cell adds a few hundred bytes more. So a file ALSO goes to the engine when its estimated ROW count passes
    // CSV_FAST_PATH_MAX_ROWS or its estimated CELL count passes CSV_FAST_PATH_MAX_CELLS. The estimates (CSVFastPath.estimateSize) count
    // every line break and every delimiter byte, quotes ignored, so they can only over-count, and an over-count only errs toward the
    // engine. The engine takes up to 1,048,576 rows and refuses more cleanly (ROW_LIMIT).
    const CSV_FAST_PATH_MAX_ROWS = 110000;
    const CSV_FAST_PATH_MAX_CELLS = 600000;

    // FG-149 / BUG-41: a CSV/TSV declares no page setup, and a table of more than this many columns is printed landscape. ONE number for both
    // renderers: csv_fast_path.js reads it, and the worker asks the engine for landscape (a file in the engine's file system) for the files the
    // fast path does not take, so the orientation no longer depends on the file's size.
    const CSV_LANDSCAPE_ABOVE_COLUMNS = 6;
    const CSV_LANDSCAPE_FLAG_FILE = '/tmp/lo_csv_landscape';   // read by the spreadsheets engine's CSV import (sc-csv-landscape patch)
    const FONTWORK_TEXT_OFF_FILE = '/tmp/lo_fontwork_text_off';   // FG-160: present = the presentations engine does NOT add an invisible text layer under Fontwork (WordArt) in a PDF
    const FOOTER_FIELD_WRAP_OFF_FILE = '/tmp/lo_footer_field_wrap_off';   // BUG-83 (p-3f0e): present = a header/footer field is NOT word-wrapped and aligned by the presentations engine
    const CSV_NOWRAP_FLAG_FILE = '/tmp/lo_csv_nowrap';   // BUG-108: present = the bridge does not wrap long CSV values

    // ------------------------------------------------------------------------
    // BUG-65: a file that is not a document must not "convert successfully".
    //
    // Given a typed filter it cannot satisfy, LibreOfficeKit quietly falls back to its TEXT importer for the Writer family and
    // for PDF, so random bytes, a zero-byte file, one byte and plain text named .odt/.docx/.doc/.rtf/.pdf came out as a PDF or
    // DOCX (noise as hundreds of KB of garbled text, a zero-byte file as a blank page). The worker checks the bytes BEFORE the
    // engine and refuses with NOT_A_DOCUMENT. The rule looks at the container only, never at the content, so a damaged but real
    // document still goes to the engine (which recovers what it can). Measured on the corpus and the 256-case matrix in
    // bugs/not_a_document_converts.md. Nothing is decided for txt, csv, tsv, html (any bytes are text there).
    // ------------------------------------------------------------------------
    const SANITY_NAMES = {
        docx: 'a Word document', docm: 'a Word document', dotx: 'a Word template', dotm: 'a Word template', doc: 'a Word 97-2003 document', rtf: 'an RTF document',
        odt: 'an OpenDocument text file', xlsx: 'an Excel workbook', xlsm: 'an Excel workbook', xltx: 'an Excel template', xltm: 'an Excel template',
        xls: 'an Excel 97-2003 workbook', ods: 'an OpenDocument spreadsheet', pptx: 'a PowerPoint presentation',
        ppt: 'a PowerPoint 97-2003 presentation', pps: 'a PowerPoint 97-2003 slide show', pot: 'a PowerPoint 97-2003 template', ppsx: 'a PowerPoint slide show', pptm: 'a PowerPoint presentation', potm: 'a PowerPoint template', ppsm: 'a PowerPoint slide show', odp: 'an OpenDocument presentation', pdf: 'a PDF',
        wks: 'an MS Works spreadsheet', wdb: 'an MS Works database',
        jpg: 'a JPEG picture', jpeg: 'a JPEG picture', png: 'a PNG picture', tif: 'a TIFF picture', tiff: 'a TIFF picture', gif: 'a GIF picture', bmp: 'a BMP picture', webp: 'a WebP picture',
        awp: 'an AppleWorks word-processor document'
    };
    // Every other covered type (the zip-based formats, ppt, pdf) must be a recognised container: plain text and noise are refused.
    // These formats' Office application also opens plain text (Word: .doc/.rtf; Excel: .xls as text/CSV/HTML):
    const SANITY_TEXT_OK = new Set(['doc', 'rtf', 'xls']);
    const PDF_UNDER_OTHER_NAME_TEXT = "This file is a PDF, but its name says it is {label} (.{ext}). Rename it to .pdf and add it again to convert it.";

    function leadIndex(u8) {
        let i = 0;
        if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) i = 3;
        while (i < u8.length && i < 1024 && (u8[i] === 0x20 || u8[i] === 0x09 || u8[i] === 0x0a || u8[i] === 0x0d)) i++;
        return i;
    }

    /**
     * Old word processors whose files are still named .doc and are real documents: Word 2.0 for Windows (0xDB 0xA5), Word for
     * DOS and Word 1.x-5.x (0x31 0xBE and 0x32 0xBE) and WordPerfect (0xFF 'WPC'). Whether or not the engine imports them, it
     * gets to try, as before, and fails with its own code if it cannot: the sanity check must never call a genuine document
     * "not a document". (Other old word processors: FF-6.)
     */
    function isLegacyWordProcessor(u8) {
        if (u8.length >= 2 && u8[0] === 0xdb && u8[1] === 0xa5) return true;                                           // Word 2.0
        if (u8.length >= 2 && (u8[0] === 0x31 || u8[0] === 0x32) && u8[1] === 0xbe) return true;                      // Word for DOS, Word 1.x-5.x
        if (u8.length >= 4 && u8[0] === 0xff && u8[1] === 0x57 && u8[2] === 0x50 && u8[3] === 0x43) return true;      // WordPerfect
        return false;
    }

    /**
     * FF-6 step C: the file's own magic for an MS Works spreadsheet (.wks) or database (.wdb), as libwps's header detection reads it
     * (WPSHeader.cpp): the DOS spreadsheet (FF 00 02), the Lotus-style spreadsheet header (00 00 02, 00 00 1A), the DOS database (FF 54 or
     * 20 54), and the OLE2 container that Works for Windows uses for both. Never guessed: anything else is refused before the engine.
     */
    /**
     * FF-6: the header STRUCTURE of an Apple II AppleWorks word-processor file (FTN.1A), the same test as the legacy bridge's awp_detect (engine/legacy/awp.cpp):
     * at least 302 bytes, 0x4F at offset 4, at least 76 of the 80 tab-stop bytes at 5..84 one of "=<^>.|" and any other one 0x00 or 0x01, and the minimum-version
     * byte at 183 0 or 30. These files have no magic; a random file passes with probability far below 10^-100, a text file never (byte 183, the 0x00/0x01 rule).
     */
    function isAppleWorksWpHeader(u8) {
        if (!u8 || u8.length < 302 || u8[4] !== 0x4f) return false;
        let inSet = 0;
        for (let i = 5; i <= 84; i++) {
            const c = u8[i];
            if (c === 0x3d || c === 0x3c || c === 0x5e || c === 0x3e || c === 0x2e || c === 0x7c) inSet++;
            else if (c > 1) return false;
        }
        return inSet >= 76 && (u8[183] === 0 || u8[183] === 30);
    }
    function isWorksSheetMagic(u8, e) {
        if (u8.length >= 8 && CFB_MAGIC.every((b, i) => u8[i] === b)) return true;                                    // Works for Windows
        if (e === 'wks') {
            if (u8.length >= 3 && u8[0] === 0xff && u8[1] === 0x00 && u8[2] === 0x02) return true;                    // Works for DOS
            if (u8.length >= 3 && u8[0] === 0x00 && u8[1] === 0x00 && (u8[2] === 0x02 || u8[2] === 0x1a)) return true; // Lotus-style header
            return false;
        }
        // Works DOS database. WEAK on purpose: libwps itself recognises it by these two bytes (0xff or 0x20, then 0x54), so a text
        // file that starts with a space and a capital T ("The ...") and is named .wdb passes this check and reaches libwps, which
        // refuses it (a coded failure, not a trap). Tightening it here would refuse real databases libwps reads (WAF review, #747).
        return u8.length >= 2 && (u8[0] === 0xff || u8[0] === 0x20) && u8[1] === 0x54;
    }

    /** ZIP, OLE2, RTF, PDF or XML/HTML: a container the engine reads by its content, whatever the file is called. */
    function isRecognisedContainer(u8) {
        if (u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04) return true;      // ZIP
        if (u8.length >= 8 && CFB_MAGIC.every((b, i) => u8[i] === b)) return true;                                    // OLE2
        if (indexOfBytes(u8, asciiBytes('%PDF-'), 0, Math.min(u8.length, 1024)) >= 0) return true;                   // PDF
        const lead = leadIndex(u8);
        if (matchesAt(u8, asciiBytes('{\\rtf'), lead)) return true;                                                     // RTF
        if (u8[lead] === 0x3c) return isTextLike(u8);                                                                  // '<': XML, HTML, flat ODF (and it must be text: random bytes start with '<' 1 time in 256)
        return false;
    }

    /** Is this plain text (UTF-16, or fewer than 2% control bytes in the first 4 KB)? Random bytes are over 10%. */
    function isTextLike(u8) {
        const bom = sniffBOM(u8);
        if (bom === 'utf-16le' || bom === 'utf-16be') return true;
        if (sniffUtf16WithoutBom(u8, { allowValidUtf8: true })) return true;
        const n = Math.min(u8.length, 4096);
        if (n === 0) return true;
        let ctl = 0;
        for (let i = 0; i < n; i++) {
            const c = u8[i];
            if (c === 0 || (c < 32 && c !== 9 && c !== 10 && c !== 12 && c !== 13) || c === 127) ctl++;
        }
        return ctl / n < 0.02;
    }

    /**
     * BUG-65: is this input obviously not the kind of file its name says? null when the engine should be asked, else
     * {code: 'NOT_A_DOCUMENT', reason: 'empty' | 'not-this-type' | 'is-pdf', ext, message} (the message is the sentence to show the user;
     * it names the type and never any content of the file). Reads the first 1 KB and a 4 KB sample only.
     * @param {Uint8Array|ArrayBuffer} bytes
     * @param {string} ext - the declared extension ('docx', '.docx' or a file name)
     */
    function inputSanityError(bytes, ext) {
        const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
        const label = SANITY_NAMES[e];
        if (!label) return null;                                           // txt, csv, tsv, html and anything else: no opinion
        const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes) : null;
        if (!u8) return null;
        if (u8.length === 0) {
            return { code: 'NOT_A_DOCUMENT', reason: 'empty', ext: e, message: 'This file is empty (0 bytes), so there is nothing to convert.' };
        }
        // BUG-120: a real PDF under another document name. The engine would open it by its content and print its pages as garbled text with no error:
        // say so instead, in a sentence that tells the visitor what to do. (A PDF header later than the first line is not "a PDF named .docx".)
        if (e !== 'pdf' && matchesAt(u8, asciiBytes('%PDF-'), leadIndex(u8))) {
            return { code: 'NOT_A_DOCUMENT', reason: 'is-pdf', ext: e, message: PDF_UNDER_OTHER_NAME_TEXT.replace('{label}', label).replace('{ext}', e) };
        }
        let ok;
        if (e === 'pdf') ok = indexOfBytes(u8, asciiBytes('%PDF-'), 0, Math.min(u8.length, 1024)) >= 0;
        else if (e === 'ppt' || e === 'pps' || e === 'pot') ok = (u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04)
            || (u8.length >= 8 && CFB_MAGIC.every((b, i) => u8[i] === b));
        else if (IMAGE_EXTENSIONS.indexOf(e) >= 0) ok = imageKindByContent(u8) !== null;   // FEAT-30: by content, never by name alone
        else if (e === 'wks' || e === 'wdb') ok = isWorksSheetMagic(u8, e);   // FF-6 step C: by content, never by name alone
        else if (e === 'awp') ok = isAppleWorksWpHeader(u8);                  // FF-6: an Apple II AppleWorks word processor has no magic: its header's structure
        else if (isRecognisedContainer(u8)) ok = true;
        else if (e === 'doc' && isLegacyWordProcessor(u8)) ok = true;
        else if (e === 'xls' && u8.length >= 2 && u8[0] === 0x09 && (u8[1] === 0x00 || u8[1] === 0x02 || u8[1] === 0x04 || u8[1] === 0x08)) ok = true;   // BIFF2-4
        else ok = SANITY_TEXT_OK.has(e) && isTextLike(u8);
        if (ok) return null;
        if (IMAGE_EXTENSIONS.indexOf(e) >= 0) {
            const other = imageOtherKindLabel(u8);   // FEAT-30: a photo saved under a picture name but in a format the converter cannot read says what it is
            if (other) return { code: 'NOT_A_DOCUMENT', reason: 'other-picture', ext: e, message: 'This file is ' + other + ' (named .' + e + '), a kind of picture the converter cannot read yet. Save or export it as a JPEG or PNG and try again.' };
        }
        return {
            code: 'NOT_A_DOCUMENT', reason: 'not-this-type', ext: e,
            message: "This file isn't " + label + " (." + e + "): it doesn't start the way one does, so it may be damaged or have the wrong file name. " +
                "If it's plain text, rename it to .txt."
        };
    }

    // ------------------------------------------------------------------------
    // BUG-68: a zip whose directory points outside the file is refused before the engine.
    //
    // Measured (real engine): flipping ONE byte, the top byte of an entry's local-header offset in the zip central directory
    // (offset ~4 GB in a 24 KB file), makes the SPREADSHEETS engine allocate a buffer sized from that offset: its heap went from
    // 256 MB to 2.13 GiB in a single step and the browser's RSS rose by 1.4-1.7 GB, then the load failed anyway
    // (LOAD_FAILED, ~1.3 s). The size follows the offset (0x10 -> 51 MB, 0x40 -> 805 MB, >= 0x7f -> 1.83 GB). 62 of 62 such
    // flips on xlsx and ods did it; the documents and presentations engines do not. The engine recovered NONE of the 200 flipped
    // files we tried, so refusing them loses nothing. A valid zip cannot trip this: an entry's local header must lie inside the
    // file (zip64's 0xFFFFFFFF marker is resolved by zipDirectory from the zip64 extra field; a prefixed or self-extracting
    // zip only has SMALLER offsets than the file length). A zip with no readable directory (truncated) is not judged: the
    // engine decides, as before. Container only, never content.
    // ------------------------------------------------------------------------
    // ------------------------------------------------------------------------
    // BUG-68 (B): a per-worker MEMORY CEILING, the backstop behind the zip check above.
    //
    // The engine's heap only grows (WebAssembly.Memory.grow, asked for by the Emscripten glue's emscripten_resize_heap). A refused growth
    // makes the glue return false, so the engine sees an ordinary failed allocation and the conversion fails; the worker then answers
    // MEMORY_LIMIT with one plain sentence instead of a raw engine error. Ceilings by module family, from measured peaks of legitimate files
    // (docs: bugs/zip_offset_makes_engine_allocate_2gib.md, PERF-01): documents, spreadsheets and presentations 1.5 GiB (the largest measured
    // legitimate heap is 807 MB, the 2,181 MB the hostile zip asks for is above), the two PDF modules 3 GiB (the largest legitimate PDF
    // import is 1,782 MB). INIT carries an optional `memoryCeilingMB` (absent = these defaults, so a host that sends none, the MCP, is
    // covered; 0 = no ceiling; a number from 256 to 8192 = that ceiling). The website sends 0 while the release flag `memoryCeiling` is off.
    // Honest limit: this bounds the damage, it does not remove it (a bogus request below the ceiling still goes through), and a legitimate
    // input that needs more than the ceiling (about 140 MB of XLSX) is refused where it used to work on a large desktop.
    // ------------------------------------------------------------------------
    const MEMORY_CEILING_MB_DEFAULT = Object.freeze({ small: 1536, pdf: 3072 });
    const MEMORY_CEILING_MB_MIN = 256;
    const MEMORY_CEILING_MB_MAX = 8192;
    const MEMORY_LIMIT_TEXT = 'This file needs more memory than one conversion is allowed here, so it was stopped before it could freeze your browser. If it is very large, try a smaller part of it; if it is not, it may be damaged.';
    /** The ceiling in MB for a module: the requested one when it is valid, 0 when it is 0 (off), else the family default. */
    function memoryCeilingMB(moduleName, requested) {
        if (requested === 0) return 0;
        if (typeof requested === 'number' && Number.isFinite(requested) && requested >= MEMORY_CEILING_MB_MIN && requested <= MEMORY_CEILING_MB_MAX) {
            return Math.floor(requested);
        }
        return /^pdf-/.test(String(moduleName || '')) ? MEMORY_CEILING_MB_DEFAULT.pdf : MEMORY_CEILING_MB_DEFAULT.small;
    }
    /**
     * Wrap WebAssembly.Memory.prototype.grow: a growth that would take the memory past the ceiling is refused with a RangeError (what the
     * glue already catches when the browser refuses) and reported to `onRefuse({requestedBytes, currentBytes, ceilingBytes})`.
     * `getCeilingBytes()` is read on every call, so the ceiling can be set after the wrapper is installed (0 = no limit).
     */
    function guardMemoryGrow(origGrow, getCeilingBytes, onRefuse, onGrow) {
        return function grow(delta) {
            const ceilingBytes = getCeilingBytes();
            if (ceilingBytes > 0) {
                const currentBytes = this.buffer.byteLength;
                const requestedBytes = currentBytes + Number(delta) * 65536;
                if (requestedBytes > ceilingBytes) {
                    if (onRefuse) onRefuse({ requestedBytes, currentBytes, ceilingBytes });
                    throw new RangeError('WebAssembly.Memory.grow(): the memory ceiling of this converter was reached');
                }
            }
            const previousPages = origGrow.apply(this, arguments);
            // FEAT-44 prerequisite (optional, additive): after a growth that happened, say how big this memory is now. A refused growth
            // never reaches here; a hook that throws never changes the growth.
            if (onGrow) { try { onGrow(this.buffer.byteLength, this); } catch (e) { /* measuring never changes a conversion */ } }
            return previousPages;
        };
    }

    const DAMAGED_ZIP_EXTS = new Set(['docx', 'docm', 'dotx', 'dotm', 'odt', 'ott', 'xlsx', 'xlsm', 'xltx', 'xltm', 'ods', 'ots', 'pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm', 'odp', 'otp']);
    const DAMAGED_FILE_TEXT = 'This file looks damaged: its internal index points outside the file. Save or download a fresh copy of it and try again.';

    /**
     * Does this zip-based document have a directory entry whose local header lies outside the file? null when the engine should be
     * asked, else {code: 'DAMAGED_FILE', reason: 'zip-offset', ext, count, message} (the message is the sentence for the user; no
     * content, no byte values, no entry names).
     * @param {Uint8Array|ArrayBuffer} bytes
     * @param {string} ext - the declared extension ('docx', '.docx' or a file name)
     */
    function damagedZipError(bytes, ext) {
        try {
            const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
            if (!DAMAGED_ZIP_EXTS.has(e)) return null;
            const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes) : null;
            if (!u8 || u8.length < 22) return null;
            if (!(u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04)) return null;   // not a zip by name or by magic: someone else's business
            const dir = zipDirectory(u8);
            if (dir.outsideFile > 0) return { code: 'DAMAGED_FILE', reason: 'zip-offset', ext: e, count: dir.outsideFile, message: DAMAGED_FILE_TEXT };
            return null;
        } catch (err) {
            return null;   // no readable directory (cut short, not a zip): the engine decides, as before
        }
    }

    // ------------------------------------------------------------------------
    // BUG-70: the engine path must not silently drop rows or columns.
    //
    // Calc holds at most 1,048,576 rows and 16,384 columns per sheet. A CSV/TSV with more is read up to the limit and the
    // rest is DROPPED with no error (a 1,100,000-row file came out with 1,048,576 rows, 51,425 rows lost). "Complete
    // conversions only": the worker counts the rows and the widest row BEFORE the file reaches the engine and refuses, with
    // a specific code, when either limit would be passed. Splitting across sheets is a future feature, not this.
    // The same count runs in the MCP (it runs this worker), so both surfaces refuse the same files.
    // ------------------------------------------------------------------------
    /**
     * The target format as the engine bridge compares it. The bridge keys on exact lower-case names ("pdf", "xlsx", ...), so a
     * host that sends "PDF" (the MCP builds its own CONVERT) used to get the WRONG branch silently: the exact-text CSV import
     * and the PDF-only choices all key on "pdf" (WAF nit on #715). Lower-cases a string; anything else is returned as it came.
     */
    function normalizeTargetFormat(targetFormat) {
        return typeof targetFormat === 'string' ? targetFormat.toLowerCase() : targetFormat;
    }

    const ENGINE_MAX_ROWS = 1048576;
    const ENGINE_MAX_COLS = 16384;

    /**
     * Count the records (rows) and the widest record (fields) of delimited text, as Calc's CSV import reads them. Works on the
     * BYTES (the delimiter, the quote and the line ends are ASCII in every encoding offered, and in UTF-16 each is still found
     * as its own byte), so no decoding and no byte-as-string hazards.
     *  - a record ends at LF, CR or CRLF outside quotes; a blank line is a record (Calc keeps it as an empty row);
     *    a final line end does not start another record
     *  - a quote opens a quoted field only at the START of a field; "" inside quotes is one literal quote
     *  - a delimiter or a line end inside a quoted field is content
     * @param {Uint8Array} bytes
     * @param {number} delimiter - the field separator's byte
     * @param {number} [quote=34]
     * @returns {{rows: number, maxCols: number}}
     */
    function delimitedExtent(bytes, delimiter, quote) {
        const D = delimiter, Q = quote === undefined ? 34 : quote;
        const n = bytes.length;
        let rows = 0, maxCols = 0, cols = 1, i = 0;
        let atFieldStart = true, inQuote = false, openRecord = false;
        while (i < n) {
            const b = bytes[i];
            if (inQuote) {
                if (b === Q) {
                    if (i + 1 < n && bytes[i + 1] === Q) { i += 2; continue; }
                    inQuote = false;
                }
                i++;
                continue;
            }
            if (b === 10 || b === 13) {
                rows++;
                if (cols > maxCols) maxCols = cols;
                cols = 1; atFieldStart = true; openRecord = false;
                if (b === 13 && i + 1 < n && bytes[i + 1] === 10) i++;
                i++;
                continue;
            }
            openRecord = true;
            if (b === D) { cols++; atFieldStart = true; i++; continue; }
            if (atFieldStart && b === Q) { inQuote = true; atFieldStart = false; i++; continue; }
            atFieldStart = false;
            i++;
        }
        if (openRecord) { rows++; if (cols > maxCols) maxCols = cols; }
        return { rows, maxCols };
    }

    /**
     * The bytes a delimiter or limit scan reads: a UTF-8 or UTF-16 byte-order mark dropped, and UTF-16 (by its BOM, or by the
     * parity of its NUL bytes) folded to one byte per character, so a character above U+00FF becomes a filler (1) that is none
     * of the special bytes. The scans only have to keep the delimiter, the quote, the line ends and the field starts where they
     * were. Anything else is returned as it came.
     * `maxUnits` (optional): fold at most this many characters. A scan that only samples a prefix (the delimiter detector reads
     * 64 KB) passes it, so a large UTF-16 file is not copied twice on the engine path (WAF review of #717); the full-file limit
     * check is the one that folds everything, once.
     */
    function scanBytesOf(bytes, maxUnits) {
        const bom = sniffBOM(bytes);
        if (bom === 'utf-8') return bytes.subarray(3);
        let u16 = bom === 'utf-16le' || bom === 'utf-16be' ? bom : null;
        if (!u16) {
            const g = sniffUtf16WithoutBom(bytes, { allowValidUtf8: true });
            u16 = g === 'utf-16le' || g === 'utf-16be' ? g : null;
        }
        if (!u16) return bytes;
        const le = u16 === 'utf-16le';
        const first = bom ? 1 : 0;                       // the BOM is one unit
        let n = (bytes.length >> 1) - first;
        if (maxUnits !== undefined && n > maxUnits) n = maxUnits;
        const folded = new Uint8Array(Math.max(0, n));
        for (let i = 0; i < n; i++) {
            const at = 2 * (i + first);
            const lo = le ? bytes[at] : bytes[at + 1], hi = le ? bytes[at + 1] : bytes[at];
            folded[i] = hi === 0 ? lo : 1;
        }
        return folded;
    }

    /**
     * CB-012: THE delimiter detector for the engine path. The bridge's "auto" (delimiter 0) is an EMPTY separator that Calc
     * does not resolve: every row comes out as one column. The website's driver resolved it before the worker (FG-171), but a
     * host that calls the worker directly (the MCP) never did. So the worker resolves it, here, with the fast path's own rule
     * (csv_fast_path.js detectDelimiter), on bytes: parse the first 10 non-blank rows of a 64 KB sample with each of
     * , TAB ; | (quote-aware), score by how consistent the field counts are (dominant), then column count, minus a penalty
     * for quote trouble; ties go in that order; a .tsv is a tab; no delimiter at all is a comma.
     * @param {Uint8Array} bytes
     * @param {string} ext - 'csv' or 'tsv'
     * @returns {number} a delimiter byte (44, 9, 59 or 124), never 0
     */
    function detectCsvDelimiterCode(bytes, ext) {
        if (String(ext || '').toLowerCase() === 'tsv') return 9;
        // the detector samples 64 KB: fold one character more than that (so "was it cut" stays true for a longer file), not the file
        return detectDelimiterOnScanBytes(scanBytesOf(bytes, DETECT_SAMPLE_LIMIT + 1));
    }

    const DETECT_SAMPLE_LIMIT = 65536;

    function detectDelimiterOnScanBytes(all) {
        const LIMIT = DETECT_SAMPLE_LIMIT;
        const truncated = all.length > LIMIT;
        const sample = truncated ? all.subarray(0, LIMIT) : all;
        let best = 44, bestScore = -Infinity, bestCols = 0;
        for (const cand of [44, 9, 59, 124]) {
            const res = sampleFieldCounts(sample, cand, 10);
            if (truncated && res.lastRowEndedAtEOF && res.counts.length > 1) res.counts.pop();
            const score = scoreFieldCounts(res.counts, res.warnings);
            if (score > bestScore) {
                bestScore = score;
                best = cand;
                bestCols = modeOf(res.counts);
            }
        }
        return bestCols < 2 ? 44 : best;
    }

    function modeOf(counts) {
        const freq = new Map();
        for (const n of counts) freq.set(n, (freq.get(n) || 0) + 1);
        let mode = 0, modeFreq = 0;
        // ascending field count, the first to reach the top frequency wins (an object's integer keys, as the fast path iterates)
        for (const k of [...freq.keys()].sort((x, y) => x - y)) if (freq.get(k) > modeFreq) { modeFreq = freq.get(k); mode = k; }
        return mode;
    }

    function scoreFieldCounts(counts, warnings) {
        if (counts.length === 0) return -Infinity;
        const freq = new Map();
        for (const n of counts) freq.set(n, (freq.get(n) || 0) + 1);
        let modeFreq = 0;
        for (const v of freq.values()) if (v > modeFreq) modeFreq = v;
        const cols = modeOf(counts);
        return (modeFreq / counts.length) * 10 + Math.min(cols, 20) * 0.5 - (cols < 2 ? 4 : 0) - 2 * warnings;
    }

    /**
     * The field count of each of the first `maxRows` non-blank records, read the way the fast path's parser reads them: a quote
     * opens a quoted field only at a field start; "" is a literal quote; after the closing quote any text up to the next
     * delimiter or line end belongs to the field (a warning); an unterminated quote swallows the rest (a warning); a record
     * that is one empty or white-space field is skipped.
     * @returns {{counts: number[], warnings: number, lastRowEndedAtEOF: boolean}} warnings = DISTINCT kinds, as the fast path counts
     */
    function sampleFieldCounts(b, D, maxRows) {
        const len = b.length;
        const counts = [];
        const warned = new Set();
        let pos = 0, lastRowEndedAtEOF = false, hitEofInQuote = false;
        const isWs = (c) => c === 32 || (c >= 9 && c <= 13);
        while (pos < len) {
            let count = 0, firstBlank = false, rowDone = false, rowEndedAtEOF = false;
            while (!rowDone) {
                let nonWs = false;
                if (b[pos] === 34) {
                    pos++;
                    for (;;) {
                        let q = pos;
                        while (q < len && b[q] !== 34) { if (!isWs(b[q])) nonWs = true; q++; }
                        if (q >= len) { pos = len; warned.add('unterminated-quote'); hitEofInQuote = true; break; }
                        if (q + 1 < len && b[q + 1] === 34) { nonWs = true; pos = q + 2; }
                        else { pos = q + 1; break; }
                    }
                    if (!hitEofInQuote) {
                        const extraStart = pos;
                        while (pos < len && b[pos] !== D && b[pos] !== 13 && b[pos] !== 10) { if (!isWs(b[pos])) nonWs = true; pos++; }
                        if (pos > extraStart) warned.add('text-after-closing-quote');
                    }
                } else {
                    while (pos < len && b[pos] !== D && b[pos] !== 13 && b[pos] !== 10) { if (!isWs(b[pos])) nonWs = true; pos++; }
                }
                count++;
                if (count === 1) firstBlank = !nonWs;
                if (hitEofInQuote || pos >= len) { rowDone = true; rowEndedAtEOF = true; }
                else if (b[pos] === D) pos++;
                else if (b[pos] === 13) { pos++; if (pos < len && b[pos] === 10) pos++; rowDone = true; }
                else { pos++; rowDone = true; }
            }
            if (!(count === 1 && firstBlank)) {
                counts.push(count);
                lastRowEndedAtEOF = rowEndedAtEOF;
                if (counts.length >= maxRows) break;
            }
            if (hitEofInQuote) break;
        }
        return { counts, warnings: warned.size, lastRowEndedAtEOF };
    }

    /**
     * Which separator will the engine split this CSV/TSV on? The bridge is told one (csvOptionsToBridgeArgs); with none
     * chosen, the worker resolves it with detectCsvDelimiterCode before the bridge (CB-012), so the limit check and the
     * conversion agree. Without any CSV options: the extension's (comma for csv, tab for tsv).
     */
    function engineCsvDelimiter(bytes, ext, csvOpts) {
        const lower = String(ext || '').toLowerCase();
        const dflt = lower === 'tsv' ? 9 : 44;
        if (!csvOpts) return dflt;
        const { delimiter } = csvOptionsToBridgeArgs(csvOpts);
        if (delimiter > 0) return delimiter;
        return detectCsvDelimiterCode(bytes, lower);
    }

    /**
     * CB-012: the CSV options the worker hands the bridge, with a missing or "auto" delimiter resolved to a real code (never
     * 0). Returns `options` itself when nothing changes: an explicit delimiter is respected, and a CSV/TSV with no CSV options
     * whose detected separator is the extension's own (comma for csv, tab for tsv) stays on the plain route, byte for byte.
     * @param {Uint8Array} bytes - the input as the engine will get it
     * @param {string} ext - 'csv' or 'tsv'
     * @param {Object|null|undefined} options - the CONVERT options
     */
    function resolveCsvDelimiterOptions(bytes, ext, options) {
        const csv = options && options.csv;
        const chosen = csv && csv.delimiter;
        if (csv && chosen != null && chosen !== 'auto') return options;
        const code = detectCsvDelimiterCode(bytes, ext);
        if (csv) return Object.assign({}, options, { csv: Object.assign({}, csv, { delimiter: String(code) }) });
        const dflt = String(ext || '').toLowerCase() === 'tsv' ? 9 : 44;
        if (code === dflt) return options;
        return Object.assign({}, options, { csv: { delimiter: String(code), encoding: 'UTF-8', hasHeader: 'auto' } });
    }

    function groupThousands(n) {
        return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }

    /**
     * BUG-70: does this CSV/TSV pass the engine's row or column limit? null when it fits; else
     * {code: 'ROW_LIMIT' | 'COLUMN_LIMIT', rows, cols, limit, message} (the message is the sentence to show the user).
     * Pure and synchronous; ~0.5 s per 100 MB.
     * @param {Uint8Array} bytes
     * @param {string} ext - the file's extension (csv or tsv)
     * @param {Object} [csvOpts] - options.csv as the worker received it
     */
    function engineTableLimitError(bytes, ext, csvOpts) {
        if (!bytes || !bytes.length) return null;
        bytes = scanBytesOf(bytes);
        const { rows, maxCols } = delimitedExtent(bytes, engineCsvDelimiter(bytes, ext, csvOpts));
        if (rows > ENGINE_MAX_ROWS) {
            return {
                code: 'ROW_LIMIT', rows, cols: maxCols, limit: ENGINE_MAX_ROWS,
                message: 'This file has ' + groupThousands(rows) + ' rows, and the spreadsheet engine can hold at most ' +
                    groupThousands(ENGINE_MAX_ROWS) + ' rows in one sheet. Nothing was converted, because a file with rows missing ' +
                    'would not be your file. Split it into files of at most ' + groupThousands(ENGINE_MAX_ROWS) + ' rows and convert each.'
            };
        }
        if (maxCols > ENGINE_MAX_COLS) {
            return {
                code: 'COLUMN_LIMIT', rows, cols: maxCols, limit: ENGINE_MAX_COLS,
                message: 'This file has a row with ' + groupThousands(maxCols) + ' columns, and the spreadsheet engine can hold at most ' +
                    groupThousands(ENGINE_MAX_COLS) + ' columns in one sheet. Nothing was converted, because a file with columns missing ' +
                    'would not be your file. Split it into files of at most ' + groupThousands(ENGINE_MAX_COLS) + ' columns and convert each.'
            };
        }
        return null;
    }

    /**
     * BUG-41: should the engine print this CSV/TSV landscape? The fast path's rule (more than CSV_LANDSCAPE_ABOVE_COLUMNS columns in the widest
     * row), counted on the separator the engine will split on. Never throws: any trouble means portrait, the engine's own default.
     * @param {Uint8Array} bytes
     * @param {string} ext - csv or tsv
     * @param {Object} [csvOpts] - options.csv as the worker received it
     */
    function engineCsvLandscape(bytes, ext, csvOpts) {
        try {
            if (!bytes || !bytes.length) return false;
            const scan = scanBytesOf(bytes);
            return delimitedExtent(scan, engineCsvDelimiter(scan, ext, csvOpts)).maxCols > CSV_LANDSCAPE_ABOVE_COLUMNS;
        } catch (e) {
            return false;
        }
    }

    /**
     * Read the categorized last-error string exported by the C++ bridge (H11).
     * Returns the "<CATEGORY>: <message>" text (INIT_FAILED | INPUT_MISSING |
     * LOAD_FAILED | EXPORT_FAILED | INVALID_PARAM | INTERNAL_ERROR) or null when
     * unavailable. Feature-detected: on an OLD WASM build without the export it
     * returns null and callers fall back to the generic message (byte-identical
     * to pre-H11 behavior). Never throws.
     * @param {Object} mod - the Emscripten Module
     * @returns {string|null}
     */
    function readBridgeError(mod) {
        try {
            if (mod && typeof mod._get_last_error === 'function' &&
                typeof mod.ccall === 'function') {
                const msg = mod.ccall('get_last_error', 'string', [], []);
                if (msg && msg.length > 0) return msg;
            }
        } catch (e) {
            // Old build (export absent) or call failure — degrade to generic.
        }
        return null;
    }

    // ------------------------------------------------------------------
    // M14 JS mirror validators (defense-in-depth). The C++ bridge is the trust
    // boundary for the positional CSV option string and the comma-joined saveAs
    // options; these mirror its rules so the worker can fail fast with the same
    // INVALID_PARAM category before a bridge round-trip. Keep in sync with
    // canonicalEncoding / isValidPageRange / isValidPrintArea in wasm_bridge.cpp.
    // ------------------------------------------------------------------

    const CSV_ENCODINGS = ['UTF-8', 'ISO-8859-1', 'Windows-1252'];

    /**
     * @returns {string|null} the canonical encoding token, or null if not allowed.
     */
    function canonicalEncoding(enc) {
        if (enc == null) return 'UTF-8';
        const lower = String(enc).toLowerCase();
        for (const e of CSV_ENCODINGS) {
            if (e.toLowerCase() === lower) return e;
        }
        return null;
    }

    /** Page range like "1-5" or "1,3,5": first char a digit, then only [0-9,-]; len<=64. */
    function isValidPageRange(s) {
        if (typeof s !== 'string' || s.length === 0 || s.length > 64) return false;
        return /^[0-9][0-9,\-]*$/.test(s);
    }

    /**
     * BUG-66: a PDF page range that names no page of the document. The engine keeps the pages
     * that exist ("5-9" on six pages gives 5 and 6) and fails the export only when NONE does
     * ("7-12", "50", "0"), with a raw EXPORT_FAILED. The worker then converts once more without
     * the range: when that works, the range was the cause, and this is what the user is told,
     * with the document's real page count. Code PAGE_RANGE_OUTSIDE (CONVERT_ERROR, additive).
     */
    const PAGE_RANGE_OUTSIDE = 'PAGE_RANGE_OUTSIDE';
    function pageRangeOutsideMessage(range, pageCount) {
        const n = Number.isInteger(pageCount) && pageCount > 0 ? pageCount : null;
        return n
            ? `The page range "${range}" names no page of this document, which has ${n} ${n === 1 ? 'page' : 'pages'} (1${n > 1 ? `-${n}` : ''}). `
              + (n > 1 ? `Enter a range within 1-${n}.` : 'Enter page 1.')
            : `The page range "${range}" names no page of this document.`;
    }

    /**
     * The number of pages in a PDF, counted from its page objects (/Type /Page, not /Pages).
     * For the engine's own output, which writes them uncompressed; null when it finds none.
     */
    function countPdfPages(bytes) {
        if (!bytes || !bytes.length) return null;
        let text = '';
        for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        const n = (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
        return n > 0 ? n : null;
    }

    /**
     * Print area: a cell range (A1:M50 / $A$1:$M$50), optionally sheet-qualified
     * (Sheet1!A1:B2), or a page range; len<=64.
     *
     * MUST STAY IN LOCKSTEP WITH isValidPrintArea() in engine/bridge/wasm_bridge.cpp.
     * They diverged once and it cost users their conversion: the UI's own
     * (third, looser) copy of this rule accepted `Sheet1!A1:B2`, this one
     * rejected it, and the worker then threw INVALID_PARAM after the user had
     * already committed to the conversion. `!` is now accepted on BOTH sides.
     *
     * Quotes and spaces are deliberately still rejected, so sheet names
     * containing spaces ('My Sheet'!A1:B2) are unsupported — but they are now
     * rejected UP FRONT with a message rather than mid-conversion.
     */
    function isValidPrintArea(s) {
        if (typeof s !== 'string' || s.length === 0 || s.length > 64) return false;
        return /^[A-Za-z0-9:$.!]{1,64}$/.test(s) || isValidPageRange(s);
    }

    // ------------------------------------------------------------------
    // F-7: opt-in HTML export link sanitization (default OFF).
    //
    // HTML export passes hyperlink href/src/action schemes through exactly as
    // authored (security finding F-7) -- a `javascript:`/`vbscript:`/`data:`
    // link in the source document survives into the exported HTML, so opening
    // the file can execute script. The OWNER'S DECISION is that this stays an
    // opt-in option (default OFF): existing behavior must be byte-identical
    // unless the caller explicitly asks for sanitization. See CLAUDE.md.
    //
    // Scope is intentionally narrow: this is NOT a general HTML sanitizer. It
    // only inspects the URL scheme of href/src/action attributes and removes
    // the WHOLE attribute (never rewrites the value, e.g. to "#") when the
    // scheme is dangerous, so link TEXT always survives ("complete
    // conversions only").
    // ------------------------------------------------------------------

    // BUG-101 (owner 2026-12-03): THE UNSAFE SET. javascript:, vbscript: and data: (F-7), and now file:, smb:, ms-msdt:, ms-officecmd:, search-ms: and a UNC path
    // (\\server\share; for an HTML INPUT also //server/share, which the engine resolves against its own file: base). Clicking a file: or
    // UNC link in a DOCX makes Windows open a connection to that host (the user's NTLM hash leaves); ms-msdt: is Follina; search-ms: is
    // the other abused Windows handler. `data:` stays unsafe EXCEPT an embedded raster picture (see urlVerdict).
    const DANGEROUS_URL_SCHEMES = ['javascript', 'vbscript', 'data', 'file', 'smb', 'ms-msdt', 'ms-officecmd', 'search-ms'];
    const UNC_LABEL = 'unc';

    // BUG-152 (orch 2026-12-21): a drive path (`S:\x`, `S:/x`, `S:x`, `C|/x`, `/S:/x`) counts as a file: link. The engine writes it as file:///S:/... (RTF) and no URL
    // scheme has one letter, so no web link is caught. Read after the same clean-up as a scheme, with %XX decoded (`S%3A/x`); leading slashes are skipped.
    // `a/S:/x`, `#S:` and `ab:x` are not drive paths.
    const DRIVE_PATH_RE = /^[\\/]*[A-Za-z](?::|\|(?=[\\/?#]|$))/;
    const DOT_SEGMENT_RE = /(?:^|[\\/])\.\.?(?=[\\/]|$)/;
    function percentDecoded(s) {
        return s.replace(/%([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
    }
    function isDrivePath(cleaned) {
        return DRIVE_PATH_RE.test(percentDecoded(cleaned));
    }
    // The first non-empty path segment left once `.` and `..` are resolved. `keepEmpty`: whether the empty segment of `//` is one that `..` takes away.
    function firstSegmentAfterDots(path, keepEmpty) {
        const separator = /[\\/]/g;
        let depth = 0, first = '', firstAt = -1;
        for (let start = 0; start <= path.length;) {
            separator.lastIndex = start;
            const m = separator.exec(path);
            const end = m ? m.index : path.length;
            const segment = path.slice(start, end);
            start = end + 1;
            if (segment === '.' || (segment === '' && !keepEmpty)) continue;
            if (segment === '..') {
                if (depth > 0) depth--;
                if (firstAt >= depth) firstAt = -1;
                continue;
            }
            if (segment !== '' && firstAt < 0) { first = segment; firstAt = depth; }
            depth++;
        }
        return firstAt < 0 ? '' : first;
    }
    // BUG-152 (WAF F1): the engine resolves a relative address's `.` and `..` (backslashes and the query included), so `/a/../S:/x` comes out as `/S:/x`. The
    // decision is taken on what is left too. Both readings of an empty segment are checked, and there is no length limit that padding could pass.
    // A path has two readings here and unsafe in EITHER is unsafe: every %XX decoded, and one where %2F and %5C stay part of a name, as a URL parser reads
    // them (`/a%2Fb/..//h` loses ONE segment and is `//h`). \u0001 stands for that kept separator.
    const CODED_SEPARATOR_RE = /%(?:2f|5c)/gi;
    function pathReadings(cleaned) {
        const hash = cleaned.indexOf('#');
        const path = hash < 0 ? cleaned : cleaned.slice(0, hash);
        const readings = [percentDecoded(path)];
        const kept = path.replace(CODED_SEPARATOR_RE, '\u0001');
        if (kept !== path) readings.push(percentDecoded(kept));
        return readings;
    }
    function headsAfterDots(cleaned) {
        const heads = [];
        for (const path of pathReadings(cleaned)) {
            if (!DOT_SEGMENT_RE.test(path)) continue;
            for (const keepEmpty of [true, false]) heads.push(firstSegmentAfterDots(path, keepEmpty).replace(/\u0001/g, '/'));
        }
        return heads;
    }

    // BUG-152 (WAF F2): a rooted address whose `.` and `..` resolve to `//…` or `/\…` (`/a/..//host/x`, `/.//host/x`) names a share once resolved: the engine
    // does the resolving, and the root marker's removal then left `//host/x`. Both readings of an empty segment and of the path, as above. An address whose
    // leading separators are coded (`%2F%2Fhost/x`) is rooted in the decoded reading.
    // The segments left once `.` and `..` are resolved, and how many `..` found nothing to take away. `keepEmpty`: as in firstSegmentAfterDots.
    function resolveSegments(segments, keepEmpty) {
        const kept = [];
        let climbed = 0;
        for (const segment of segments) {
            if (segment === '.') continue;
            if (segment !== '..') { kept.push(segment); continue; }
            if (!keepEmpty) while (kept.length && kept[kept.length - 1] === '') kept.pop();
            if (kept.length) kept.pop(); else climbed++;
        }
        return { kept, climbed };
    }
    function rootedBecomesShare(cleaned) {
        return pathReadings(cleaned).some((path) => {
            if (!/^[\\/]/.test(path)) return false;
            const segments = path.split(/[\\/]/).slice(1);
            return [true, false].some((keepEmpty) => /^\/{2,}[^/]/.test(('/' + resolveSegments(segments, keepEmpty).kept.join('/')).replace(/\u0001/g, '/')));
        });
    }
    // BUG-157: a RELATIVE address that climbs above where it starts and then meets an empty segment (`../..//host/x`) is `//host/x` once the climb reaches the
    // root, and the engine writes it so (RTF: file:////host/x). How deep the reader's folder is cannot be known here, so any climb counts.
    function climbsIntoShare(cleaned) {
        return pathReadings(cleaned).some((path) => {
            if (/^[\\/]/.test(path)) return false;
            const segments = path.split(/[\\/]/);
            return [true, false].some((keepEmpty) => {
                const { kept, climbed } = resolveSegments(segments, keepEmpty);
                return climbed > 0 && kept[0] === '' && kept.some((segment) => segment !== '');
            });
        });
    }
    // The backstop for the repair of the output: what is left when the root marker is taken off is never a network path or a drive path.
    function safeRootTarget(rest) {
        let t = rest.replace(/^(?:[\\/]|%5C|%2F)+(?:(?:\.|%2E){1,2}(?:[\\/]|%5C|%2F)+)*/i, '/');
        // WAF: an inner `..` can still resolve to `//h` (`/a/..//h/x`): with every run of separators one `/`, there is no empty segment left to become the second
        if (rootedBecomesShare(t)) {
            const hash = t.indexOf('#');
            const path = hash < 0 ? t : t.slice(0, hash);
            t = path.replace(/(?:[\\/]|%5C|%2F)+/gi, '/') + (hash < 0 ? '' : t.slice(hash));
        }
        return isDrivePath(t) ? '.' + t : t;
    }

    // Minimal HTML character-reference decoder used ONLY to defeat the evasions this project actually tests for: numeric refs (&#106; / &#x6A;,
    // with or without the closing semicolon, as a browser reads them) and the named refs that hide a scheme: &Tab; &NewLine; &colon; &sol;
    // &bsol; (and &quot; &apos; &amp; &lt; &gt; for the attribute as a whole). It is deliberately NOT the ~2000-entry HTML5 table.
    function decodeHtmlAttrEntities(value) {
        let s = String(value);
        s = s.replace(/&#(x[0-9a-fA-F]+|\d+);?/gi, (m, n) => {
            const isHex = n[0] === 'x' || n[0] === 'X';
            const cp = isHex ? parseInt(n.slice(1), 16) : parseInt(n, 10);
            if (Number.isNaN(cp) || cp < 0 || cp > 0x10FFFF) return m;
            try { return String.fromCodePoint(cp); } catch (e) { return m; }
        });
        const NAMED = { tab: '\t', newline: '\n', colon: ':', sol: '/', bsol: '\\', quot: '"', apos: "'", lt: '<', gt: '>' };
        s = s.replace(/&(Tab|NewLine|colon|sol|bsol|quot|apos|lt|gt);/gi, (m, name) => NAMED[name.toLowerCase()]);
        return s.replace(/&amp;/gi, '&');
    }

    /**
     * Clean an attribute value down to the substring used for scheme detection: decode the limited entity set above, then strip ASCII
     * tab/CR/LF WHEREVER they occur (WHATWG URL spec: this is what defeats `java\tscript:`), then trim leading/trailing whitespace and C0
     * controls/DEL (this defeats ` javascript:`).
     * @param {string} raw
     * @returns {string}
     */
    function cleanUrlForSchemeCheck(raw) {
        let s = decodeHtmlAttrEntities(raw);
        // BUG-101 (WAF N2): every C0 control and DEL is dropped wherever it sits (browsers drop tab/CR/LF; a NUL or other control inside
        // `java\0script:` is dropped here too, because the scan must never read a target as safe that a reader could read as unsafe).
        s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\t\r\n]/g, '');
        return s.trim();      // trim(), not /\s+$/: that pattern is quadratic on a long inner run of blanks, and the whole value is read
    }

    /**
     * Extract the lowercased URL scheme (the part before the first ':'), or null if the cleaned value doesn't start with a valid scheme token.
     * @param {string} cleaned
     * @returns {string|null}
     */
    function extractUrlScheme(cleaned) {
        const m = /^([a-zA-Z][a-zA-Z0-9+\-.]*):/.exec(cleaned);
        return m ? m[1].toLowerCase() : null;
    }

    // The first bytes of a base64 payload, enough to read a picture's magic (8 characters = 6 bytes). null when it is not base64.
    function base64Head(payload) {
        const m = /^([A-Za-z0-9+/]{8})/.exec(payload);
        if (!m) return null;
        const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        const out = [];
        for (let i = 0; i < 8; i += 4) {
            const v = (A.indexOf(m[1][i]) << 18) | (A.indexOf(m[1][i + 1]) << 12) | (A.indexOf(m[1][i + 2]) << 6) | A.indexOf(m[1][i + 3]);
            out.push((v >> 16) & 255, (v >> 8) & 255, v & 255);
        }
        return out;
    }
    /** BUG-101 (owner): an embedded raster picture is exempt: data:image/png|jpeg|gif;base64 whose bytes really start with that kind's magic. Never SVG. */
    function isInertDataImage(cleaned) {
        const m = /^data:image\/(png|jpeg|gif);base64,/i.exec(cleaned);
        if (!m) return false;
        const b = base64Head(cleaned.slice(m[0].length));
        if (!b) return false;
        const kind = m[1].toLowerCase();
        if (kind === 'png') return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47;
        if (kind === 'jpeg') return b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
        return b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;
    }
    /**
     * The one decision, for every sink: null (leave it) or the label of what makes this target unsafe (a scheme, or 'unc').
     * @param {string} raw the attribute value as written
     * @param {{picture?: boolean}} ctx picture: an <img src>, where an inert embedded picture is exempt
     */
    // BUG-163 (WAF): the engine drops U+FFFE / U+FFFF from an address, so EVERY address is judged twice: as written, and with every form of the character removed
    // (the raw UTF-8 bytes too, whatever the page's charset). Unsafe in either reading is unsafe; so is an address where the character is nested too deep to remove.
    function urlVerdict(raw, ctx) {
        const written = urlVerdictAsWritten(raw, ctx);
        if (written) return written;
        const v = String(raw);
        const bare = stripXmlNonCharacters(v, true);
        if (bare === v) return null;
        if (bare.search(XML_NONCHAR_RE) >= 0) return UNC_LABEL;
        return urlVerdictAsWritten(bare, ctx);
    }
    function urlVerdictAsWritten(raw, ctx) {
        const c = cleanUrlForSchemeCheck(String(raw));
        // BUG-161: ONE rule for every direction (HTML and Markdown inputs, HTML and Markdown outputs), so they cannot drift apart. A plain public //host.tld is a web
        // link: whoever acts on the verdict writes it https:// first (isPlainProtocolRelative).
        if (/^[\\/]{2}/.test(c)) return UNC_LABEL;
        if (isDrivePath(c)) return 'file';
        if (rootedBecomesShare(c)) return UNC_LABEL;
        const scheme = extractUrlScheme(c);
        if (!scheme) {
            if (climbsIntoShare(c)) return UNC_LABEL;
            for (const head of headsAfterDots(c)) {
                if (isDrivePath(head)) return 'file';
                const found = extractUrlScheme(head);
                if (found && DANGEROUS_URL_SCHEMES.includes(found)) return found;
            }
            return null;
        }
        if (!DANGEROUS_URL_SCHEMES.includes(scheme)) return null;
        if (scheme === 'data' && ctx && ctx.picture && isInertDataImage(c)) return null;
        // A web font a page carries in its own CSS (@font-face src: url(data:font/woff2;...)) is not a link; NTH-13 reads it separately.
        if (scheme === 'data' && ctx && ctx.css && /^data:(font\/|application\/(x-)?font|application\/vnd\.ms-fontobject)/i.test(c)) return null;
        return scheme;
    }

    // BUG-134 (orch 2026-12-18; VERIF-7 scan of 213,376 GovDocs pages: ~51.5k ordinary web links `//host.tld/...` in ~865 pages were removed as network shares).
    // In a page or a Markdown file a protocol-relative link means the page's own scheme, never a share: it is written as `https:` + the value, before the engine reads it
    // (the engine would resolve it against its file: base). BUG-161: an HTML or Markdown OUTPUT is written the same way, because opened from disk it is read against file: too. ONLY a plain ASCII host (letters, digits, dot, hyphen, an optional port) followed by / ? # or the end, taken
    // from the RAW attribute text with nothing decoded and nothing trimmed. Everything else (`///x`, `//\\x`, userinfo, brackets, an entity or a space inside, a leading
    // space) keeps the old decision (removed as UNC), and so does a real UNC path or file: link.
    // BUG-134 follow-up (WAF + orch 2026-12-18, security): ONLY a host that is plainly a public name. A name with no dot (`//host/share`, `//fileserver/x`) is a Windows
    // Local Intranet name, and a client that opens it sends the user's credentials on its own (NTLM / Kerberos); `localhost` and an IP address are the machine or the
    // local network. All of them keep the old decision (removed as a network share). So the host needs a dot, no empty label, a LAST label that is not a number (no IPv4
    // literal, nor its short forms `127.1` and `0x7f.0.0.1`), and is not `localhost` or under `.localhost`. (`[::1]` and userinfo never matched the pattern.)
    const PROTOCOL_RELATIVE_RE = /^\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::\d{1,5})?(?:[\/?#]|$)/;
    function isPlainProtocolRelative(raw) {
        if (typeof raw !== 'string') return false;
        const m = PROTOCOL_RELATIVE_RE.exec(raw);
        if (!m) return false;
        const labels = m[1].toLowerCase().split('.');
        if (labels.length < 2 || labels.some((l) => l === '')) return false;
        const last = labels[labels.length - 1];
        if (!/[a-z]/.test(last) || /^0x[0-9a-f]*$/.test(last)) return false;
        if (last === 'localhost') return false;
        return true;
    }

    // BUG-153 (orch 2026-12-21): with "Remove unsafe links" UNTICKED the engine still writes `//host.tld/x.png` as file://host.tld/x.png, and Word then contacts that host
    // as a network share when the file is opened. So with the option off (sanitizeLinks === false, never when it is absent) a plain public `//host` is written https:// in
    // EVERY place, by the same isPlainProtocolRelative test, on the RAW text. What does not match stays as written and stays counted as a network share.
    // Only the host is read: it ends at / ? #, a quote (also written as an entity), a bracket, a space or the end.
    const PR_ARG_RE = /^\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?=$|[\/?#\s"'()<>;]|&quot;|&apos;|&#0*3[49];|&#[xX]0*2[27];)/;
    function prefixHttps(raw, at) {
        const m = PR_ARG_RE.exec(raw.slice(at, at + 4096));
        return !!m && isPlainProtocolRelative(m[0]);
    }
    /** CSS text (a <style> body, or a style attribute as written): every url( / @import argument that is a plain `//host` gets `https:`. */
    function httpsCssText(raw) {
        const find = /(?:url\(|@import\s)[ \t\r\n\f]*(?:url\([ \t\r\n\f]*)?(?:["']|&quot;|&apos;|&#0*3[49];|&#[xX]0*2[27];)?/gi;
        let out = '', last = 0, count = 0, m;
        while ((m = find.exec(raw)) !== null) {
            const at = m.index + m[0].length;
            if (!prefixHttps(raw, at)) continue;
            out += raw.slice(last, at) + 'https:';
            last = at;
            count++;
        }
        return { text: out + raw.slice(last), count };
    }
    /** A srcset as written: each candidate that is a plain `//host` gets `https:` (candidates read by the same srcsetUrls as the verdict). */
    function httpsSrcset(raw) {
        let out = '', last = 0, from = 0, count = 0;
        for (const u of srcsetUrls(raw)) {
            const at = raw.indexOf(u, from);
            if (at < 0) continue;
            from = at + u.length;
            if (!isPlainProtocolRelative(u)) continue;
            out += raw.slice(last, at) + 'https:';
            last = at;
            count++;
        }
        return { text: out + raw.slice(last), count };
    }
    /** A meta refresh content as written: a plain `//host` address gets `https:`. */
    function httpsRefresh(raw) {
        const m = /^[\s\d.]*[;,]?\s*(?:url\s*=\s*)?["']?/i.exec(raw);
        const at = m ? m[0].length : 0;
        return prefixHttps(raw, at) ? { text: raw.slice(0, at) + 'https:' + raw.slice(at), count: 1 } : { text: raw, count: 0 };
    }

    // CSS: url(...) and @import in a style attribute or a <style> element. CSS escapes (\6a avascript:) are decoded for the decision.
    function cssUnescape(s) {
        return s.replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\n])/g, (m, hex, ch) => {
            if (hex) { const cp = parseInt(hex, 16); try { return String.fromCodePoint(cp > 0x10FFFF ? 0xFFFD : cp); } catch (e) { return ''; } }
            return ch;
        });
    }
    /** Unsafe url()/@import tokens of a CSS text: [[start, end, label]]; positions are in `css`. */
    function cssUnsafeTokens(css, ctx) {
        // A hand-written scan, linear by construction: a regex with a lazy or backtracking argument went quadratic on `url(url(url(...`
        // (measured 80 KB: 1.3 s). Each argument is read once; an argument that never closes is charged to a work budget, and past the budget
        // the rest is reported (`out.budget`), never read quadratically and never silently passed.
        const out = [];
        const n = css.length;
        const limit = 16 * n + 4096;
        let work = 0;
        const find = /url\s*\(|@import\s/gi;
        let m;
        while ((m = find.exec(css)) !== null) {
            if (work > limit) { out.budget = true; break; }
            const start = m.index;
            let i = find.lastIndex;
            const isImport = m[0][0] === '@';
            while (i < n && isMarkupWs(css[i])) i++;
            let arg = null, end = -1;
            const q = css[i];
            if (q === '"' || q === "'") {
                let j = i + 1;
                while (j < n && css[j] !== q) { if (css[j] === '\\') j++; j++; }
                work += Math.min(j, n) - i;
                if (j >= n) continue;                                   // never closes: not a token (the scan resumes after the opener)
                arg = css.slice(i + 1, j);
                end = j + 1;
                if (!isImport) { while (end < n && isMarkupWs(css[end])) end++; if (css[end] !== ')') continue; end++; }
            } else if (!isImport) {
                let j = i;
                while (j < n && css[j] !== ')' && !isMarkupWs(css[j])) { if (css[j] === '\\' && j + 1 < n) { const hex = /^\\[0-9a-fA-F]{1,6}[ \t\r\n\f]?/.exec(css.slice(j, j + 8)); j += hex ? hex[0].length : 2; } else j++; }
                work += j - i;
                arg = css.slice(i, j);
                end = j;
                while (end < n && isMarkupWs(css[end])) end++;
                if (css[end] !== ')') { find.lastIndex = Math.max(find.lastIndex, j); continue; }   // no ")" before the stop: nothing before it can close either
                end++;
            } else continue;
            const v = urlVerdict(cssUnescape(arg), Object.assign({ picture: true, css: true }, ctx));
            if (v) out.push([start, end, v]);
            find.lastIndex = Math.max(find.lastIndex, end);
        }
        return out;
    }
    // srcset / imagesrcset: the candidate URLs (a comma may be part of a data: URL, so this follows the spec's reading, not a split on commas).
    function srcsetUrls(value) {
        const urls = [];
        let i = 0;
        const n = value.length;
        while (i < n) {
            while (i < n && /[\s,]/.test(value[i])) i++;
            let j = i;
            while (j < n && !/\s/.test(value[j])) j++;
            let url = value.slice(i, j);
            i = j;
            if (!url) break;
            if (/,$/.test(url)) url = url.replace(/,+$/, '');
            else { let depth = 0; while (i < n && !(value[i] === ',' && depth === 0)) { if (value[i] === '(') depth++; else if (value[i] === ')') depth--; i++; } }
            if (url) urls.push(url);
        }
        return urls;
    }

    const MARKUP_SCAN_MAX = 200 * 1024 * 1024;
    /**
     * BUG-137: a link target as a BROWSER reads it: a leading or trailing C0 control or space is not part of the address (WHATWG URL: the
     * input is stripped of leading and trailing C0 control or space, and TAB, LF and CR inside it are removed), and a character reference
     * that stands for one of those at an edge (`&#32;`, `&#x20;`, `&#9;`, `&Tab;`, `&NewLine;`) is the same character. A no-break space is NOT
     * stripped (a browser keeps it). Works on the RAW attribute text and returns the raw text without those characters; anything else, an
     * entity included, stays as written. Returns the value itself when nothing is to be removed, and never an empty string for a non-empty value.
     */
    function trimUrlValue(raw) {
        const v = String(raw);
        const ENT_LEAD = /^&(?:#[xX]0*([0-9a-fA-F]{1,6})|#0*(\d{1,7})|(Tab|NewLine));/;
        const ENT_TAIL = /&(?:#[xX]0*([0-9a-fA-F]{1,6})|#0*(\d{1,7})|(Tab|NewLine));$/;
        const isWs = (m) => {
            const cp = m[3] ? (m[3] === 'Tab' ? 9 : 10) : (m[1] !== undefined ? parseInt(m[1], 16) : parseInt(m[2], 10));
            return cp >= 1 && cp <= 0x20;
        };
        let a = 0, b = v.length;
        for (;;) {
            if (a < b && v.charCodeAt(a) <= 0x20) { a++; continue; }
            if (a < b && v[a] === '&') {
                const m = ENT_LEAD.exec(v.slice(a, Math.min(b, a + 16)));
                if (m && isWs(m)) { a += m[0].length; continue; }
            }
            break;
        }
        for (;;) {
            if (b > a && v.charCodeAt(b - 1) <= 0x20) { b--; continue; }
            if (b > a && v[b - 1] === ';') {
                const m = ENT_TAIL.exec(v.slice(Math.max(a, b - 16), b));
                if (m && isWs(m)) { b -= m[0].length; continue; }
            }
            break;
        }
        let t = v.slice(a, b).replace(/[\t\n\r]/g, '');
        if (t === '' ) return v;
        return t === v ? v : t;
    }

    const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'background', 'poster', 'codebase', 'xlink:href', 'lowsrc', 'dynsrc', 'archive', 'ping', 'cite', 'longdesc']);
    // BUG-101 (WAF F1): elements whose body a reader may take as text, not markup (and comments / bogus comments). A tag-like thing inside is still
    // scanned (over-removal is harmless), but only up to the end of that body, so a quote opened inside can never swallow a real tag after it.
    const RAW_BODY_ELEMENTS = new Set(['textarea', 'xmp', 'listing', 'title', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);
    const SRCDOC_MAX_DEPTH = 3;
    const isMarkupWs = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';

        /** BUG-146: the folder name put in front of a root-absolute link while the engine reads it (see sanitizeHtmlMarkup, restoreRelativeQueries). */
    const ROOT_LINK_MARK = '__bd_root__';
    const ROOT_MARK_ANY = new RegExp(ROOT_LINK_MARK, 'i');
    // what a character outside ASCII looks like in RTF (`\u233\'e9`): part of an address, not the end of it
    // WAF F2: every character has ONE reading (digits are never given back; what follows `\u233` is read on its own), or a long address with no end would be
    // tried exponentially many ways.
    const RTF_ESCAPE = "\\\\u-?\\d+(?!\\d)|\\\\uc\\d+(?!\\d)|\\\\'[0-9a-fA-F]{2}|\\\\[~_{}\\-]|\\\\\\\\";
    // the text without what the engine drops (controls, and U+FFFE / U+FFFF, also as their UTF-8 bytes on a page read byte by byte)
    const asEngineKeeps = (t) => t.replace(/[\x00-\x1F\x7F\uFFFE\uFFFF]|\xEF\xBF[\xBE\xBF]/g, '');

    // BUG-166: the engine resolves the dot segments of the marked address, and one that climbs above the root would take the marker with it
    // (`/x/../../y` came out as `y`). Such a path, and only such a path, is written resolved, as a browser reads it.
    function rootDotsResolved(v) {
        const cut = v.search(/[?#]/);
        const path = cut < 0 ? v : v.slice(0, cut);
        const out = [];
        let above = false;
        for (const seg of path.slice(1).split('/')) {
            if (/^(?:\.|%2e){2}$/i.test(seg)) { if (out.length) out.pop(); else above = true; }
            else if (!/^(?:\.|%2e)$/i.test(seg)) out.push(seg);
        }
        if (!above) return v;
        return '/' + out.join('/').replace(/^\/+/, '') + (cut < 0 ? '' : v.slice(cut));
    }
    // BUG-156: the engine's DOCX export makes a file: or network link relative to its own work folder and DROPS THE HOST (`file://host/s/x` came out as `../../s/x`, another
    // place); its ODT export does the same to `file:///C:/x` and `file:////host/x` (the latter became the climbing share form `../../..//host/x`). For a KEPT link of that kind
    // only the `file://host` PREFIX is stood in by a web address (never fetched: a conversion fetches nothing) and put back afterwards. The PATH stays in the page as
    // written, so the engine reads it with the page's own charset and entities, as it does for any link (WAF F1: decoding it here garbled non-ASCII names).
    const KEPT_LINK_HOST = 'bd-kept-link-';
    const KEPT_LINK_RE = /^http:\/\/bd-kept-link-(\d{1,6})\.invalid(?=$|[\/?#])/;
    // `file:` + two slashes + an ASCII host (or none), or a bare `//host` / `\\host`, followed by the path or nothing. Anything else (an entity or a non-ASCII letter in the
    // prefix, userinfo, a port, `file:/C:`) is not stood in and is written as before.
    const KEPT_PREFIX_RE = /^(?:(file:)[\\/]{2}([A-Za-z0-9.\-]*)|[\\/]{2}([A-Za-z0-9.\-]+))(?=$|[\\/?#])/i;
    // WAF F3: a character XML does not allow (U+FFFE, U+FFFF, a lone surrogate, a control) in the address makes the part the engine writes malformed: not stood in
    function keptRestIsXmlSafe(rest) {
        const legal = (c) => c === 9 || c === 10 || c === 13 || (c >= 0x20 && c <= 0xD7FF) || (c >= 0xE000 && c <= 0xFFFD) || (c >= 0x10000 && c <= 0x10FFFF);
        for (const m of rest.matchAll(/&#(?:x([0-9a-f]+)|([0-9]+))/gi)) if (!legal(m[1] !== undefined ? parseInt(m[1], 16) : parseInt(m[2], 10))) return false;
        // the scan's text is the page's bytes one per character (or decoded UTF-16): both spellings of the same characters
        return !/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]|\xEF\xBF[\xBE\xBF]|\xED[\xA0-\xBF]/.test(rest);
    }
    /** {prefix: what ODT and RTF write before the path, rest: the path as written} for an address that needs a stand-in, or null. */
    // `decoded`: the page's text is known character by character (UTF-8 or UTF-16). WAF F4: in Shift-JIS, Big5 and GBK the byte 0x5C can be the second half of a character,
    // so on any other page a backslash after a byte of 0x80 or above is not rewritten: the link is not stood in (written as before).
    function keptLinkForm(raw, decoded) {
        const v = trimUrlValue(raw);
        const m = KEPT_PREFIX_RE.exec(v);
        if (!m) return null;
        const rest = v.slice(m[0].length);
        if (!keptRestIsXmlSafe(rest) || (!decoded && /[^\x00-\x7F]\\/.test(rest))) return null;
        return { prefix: 'file://' + (m[2] !== undefined ? m[2] : m[3]), rest: rest.replace(/\\/g, '/') };
    }

    /**
     * The one pure scanner behind "Remove unsafe links" (BUG-101). A real tag tokenizer (not a regex over the text): `<a/href=...>`, a
     * `>` inside a quoted value, an unterminated quote and a tag that spans lines are read as a browser's tokenizer reads them. Every
     * attribute and sink the engine turns into a link or a fetch is decided by the same urlVerdict: href, src, action, formaction,
     * background, poster, codebase, xlink:href, lowsrc, dynsrc, <object data>, srcset/imagesrcset, CSS url() and @import (style
     * attribute and <style>), <meta http-equiv=refresh>, <base href>. An unsafe ATTRIBUTE is removed whole (link text survives; never
     * rewritten), except an unsafe CSS url() inside a <style> element, which becomes `none` (the rest of the rule keeps its meaning).
     * Everything else is copied byte for byte.
     *
     * @param {string} src markup (for bytes, one char per byte: see sanitizeHtmlInput)
     * @param {{input?: boolean}} [opts] input: the markup is an HTML input (see urlVerdict)
     * @returns {{html: string, removed: Array<{scheme:string,count:number}>, internetImages: number, unchecked: (string|null)}}
     *   `unchecked` is set when the scan could not finish ('too-large' or 'budget'); what was scanned is still returned.
     */
    function sanitizeHtmlMarkup(src, opts, depth) {
        const s = String(src == null ? '' : src);
        depth = depth | 0;
        const keepLinks = !!(opts && opts.keepLinks);                  // count unsafe targets, change nothing (the option is off, or only images are asked for)
        const dropImages = !!(opts && opts.removeInternetImages);     // FEAT-43: http(s) images become their alt text
        const cleanNonChars = !!(opts && opts.cleanNonChars);          // BUG-163: a pass that only drops U+FFFE/U+FFFF from addresses (used with keepLinks)
        const httpsRewrite = keepLinks && !!(opts && opts.httpsRewrite);   // BUG-153: the option is OFF (not absent): plain `//host` is still written https://
        const onTag = opts && typeof opts.onTag === 'function' ? opts.onTag : null;   // VERIF-7: a pure OBSERVER of every start tag (see below); it never changes a decision
        const trimUrls = !!(opts && opts.trimUrls);                  // BUG-137 (an HTML INPUT): a link's address is read as a browser reads it (see trimUrlValue)
        // BUG-146: a root-absolute link (`/abs/e.htm`) is written with a marker folder in front so the engine keeps it a plain relative address; the worker removes
        // the marker from the output (restoreRelativeQueries, option roots). Never when a URL attribute of the page already holds the marker (it could not be told from ours).
        // BUG-166: the engine reads a page whose first non-blank character is not `<` as PLAIN TEXT (measured): there are no links, and a mark would be visible.
        const rootLinks = !!(opts && opts.rootLinks) && trimUrls && /^(?:\xEF\xBB\xBF)?\s*</.test(s);
        const findMark = rootLinks || !!(opts && opts.findMark);
        let asTextUntil = 0;                    // BUG-166: inside a comment (a Word comment in the output) and an xmp, noembed or title element the engine shows a tag as text
        let rootLinked = 0;
        const rootEdits = [];                   // [edit, the value without the marker]
        const MARK_ATTRS = ['data', 'srcset', 'imagesrcset', 'style', 'content'];     // with URL_ATTRS: every attribute an address is read from
        // BUG-154: what the repair of the output has to know about the page, read from the link targets that are KEPT (never from the page's text).
        const ownLinks = { workFolder: false, encodedQuery: false, rootMark: false, encodedPicture: false, ownPictures: [], rootPictures: [] };
        const keptTokens = [];   // BUG-156: what each stand-in stands for
        const standIn = !!(opts && opts.standInLinks) && src.indexOf(KEPT_LINK_HOST) < 0;
        const noteOwnLink = (value) => {
            const v = cleanUrlForSchemeCheck(String(value));
            const scheme = extractUrlScheme(v);
            if (scheme === 'file' && /tmp/i.test(v.replace(/%([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))))) ownLinks.workFolder = true;
            if (!scheme && /%3f/i.test(v)) ownLinks.encodedQuery = true;
            // BUG-171: how many `..` segments a relative link holds. More than it really climbs is harmless (the RTF page folder is only deeper than needed).
            if (!scheme && !/^[\\/]/.test(v)) {
                const ups = v.split(/[?#]/)[0].split(/[\\/]/).filter((seg) => /^(?:\.|%2e){2}$/i.test(seg)).length;
                if (ups) (ownLinks.climbs || (ownLinks.climbs = [])).push(ups);
            }
        };
        const n = s.length;
        const counts = new Map();
        const edits = [];                       // [start, end, replacement]
        let internetImages = 0;
        let imagesRemoved = 0;
        let trimmedLinks = 0;                   // BUG-137: link targets written without their padding
        let rewritten = 0;                      // BUG-134: protocol-relative links written as https: (an HTML input, option on)
        let unchecked = null;
        if (n > MARKUP_SCAN_MAX) return { html: s, removed: [], internetImages: 0, imagesRemoved: 0, unchecked: 'too-large' };
        const note = (label) => counts.set(label, (counts.get(label) || 0) + 1);
        // BUG-172 (an HTML INPUT, "Remove unsafe links" on): a picture whose address is removed gives its place to its alt text. A kept link that held only such
        // pictures, none with alt text, gets its own address as text: the engine drops a link with nothing in it, and a good link went with the picture.
        const altForUnsafe = !!(opts && opts.altForUnsafe) && !keepLinks;
        let openLink = null;        // the <a> being read: {pos: text is read up to here, shown: its written address or null, content, bare: where the first such picture with no alt ends, or -1}
        const linkText = (upTo, next) => {
            if (!openLink) return;
            if (!openLink.content && upTo > openLink.pos && /[^ \t\r\n\f]/.test(s.slice(openLink.pos, upTo))) openLink.content = true;
            if (next > openLink.pos) openLink.pos = next;
        };
        const closeLink = () => {
            const k = openLink;
            openLink = null;
            if (k && !k.content && k.shown && k.bare >= 0) edits.push([k.bare, k.bare, k.shown.replace(/</g, '&lt;').replace(/>/g, '&gt;')]);
        };
        const limit = 16 * n + 4096;
        let work = 0;
        let i = 0;
        const bounds = [];                      // ends of the comments / raw-text bodies being scanned (see RAW_BODY_ELEMENTS)
        const boundSet = new Set();             // the same ends: a page of comments behind each other must not be searched end by end
        let boundMax = 0;                       // the highest end ever stored: none is above a position that this is not above
        const findMemo = new Map();             // needle -> {from, at}: repeats of a search that found nothing (or the same hit) cost nothing
        const findFrom = (needle, from) => {
            const m = findMemo.get(needle);
            if (m && m.from <= from && (m.at < 0 || m.at >= from)) return m.at;
            const at = s.indexOf(needle, from);
            findMemo.set(needle, { from, at });
            return at;
        };
        let commentEnd = 0;                     // BUG-177: a <script> or <style> named inside a comment does not reach past the comment
        // BUG-177: in a page in plain form the engine shows nothing of a comment, and an edit inside one could move where it ends: nothing is changed there
        const quietComments = !!(opts && opts.plainForm);
        let quietUntil = 0;
        const spans = new Map();                // VERIF-7 (read-only help for the observer): end position -> the innermost TERMINATED comment or raw-text body that ends there: {from, el (null = a comment)}; kept only when an observer is given, one entry per end (linear)
        const closeMemo = new Map();            // raw element name -> {from, at}: the last search for its end tag, so repeats stay linear
        while (i < n) {
            const lt = s.indexOf('<', i);
            if (lt < 0) break;
            const c1 = s[lt + 1];
            if (c1 === '!' || c1 === '?') {
                // A comment ends at the first `-->` or `--!>` (`<!-->` and `<!--->` end at once); any other `<!...>` / `<?...>` at the first `>`;
                // an unclosed one runs to the end. What is inside is still scanned, bounded to that end.
                let end;
                if (s.startsWith('<!--', lt)) {
                    if (s.startsWith('<!-->', lt)) end = lt + 5;
                    else if (s.startsWith('<!--->', lt)) end = lt + 6;
                    else {
                        const e1 = findFrom('-->', lt + 4), e2 = findFrom('--!>', lt + 4);
                        end = e1 < 0 && e2 < 0 ? n : (e1 < 0 ? e2 + 4 : (e2 < 0 ? e1 + 3 : Math.min(e1 + 3, e2 + 4)));
                    }
                } else {
                    const gt = findFrom('>', lt + 2);
                    end = gt < 0 ? n : gt + 1;
                }
                linkText(lt, end);
                if (end < n && !boundSet.has(end)) { boundSet.add(end); bounds.push(end); if (end > boundMax) boundMax = end; }
                asTextUntil = Math.max(asTextUntil, end);
                commentEnd = Math.max(commentEnd, end);
                if (quietComments && s.startsWith('<!--', lt)) quietUntil = Math.max(quietUntil, end);
                if (onTag && (end < n || /(-->|--!>|<!-->|<!--->)$/.test(s.slice(Math.max(lt, end - 4), end)) || (!s.startsWith('<!--', lt) && s[end - 1] === '>'))) spans.set(end, { from: lt, el: null });
                work += 4;
                i = lt + 2;
                continue;
            }
            if (openLink && c1 === '/' && /[A-Za-z]/.test(s[lt + 2] || '')) {
                // an end tag is no content; `</a>` ends the link
                const gt = findFrom('>', lt + 2);
                linkText(lt, gt < 0 ? n : gt + 1);
                if (/^a[ \t\r\n\f\/>]/i.test(s.slice(lt + 2, lt + 4)) && boundMax <= lt) closeLink();
            }
            if (!c1 || !/[A-Za-z]/.test(c1)) { i = lt + 1; continue; }
            // the bound in force at this tag: the nearest end of a comment or raw-text body that still contains it
            let lim = n;
            for (let b = bounds.length - 1; b >= 0; b--) { if (bounds[b] <= lt) { spans.delete(bounds[b]); boundSet.delete(bounds[b]); bounds.splice(b, 1); } else if (bounds[b] < lim) lim = bounds[b]; }
            let p = lt + 1;
            while (p < lim && !isMarkupWs(s[p]) && s[p] !== '/' && s[p] !== '>') p++;
            const tag = s.slice(lt + 1, p).toLowerCase();
            const attrs = [];
            let tagEnd = lim;
            while (p < lim) {
                while (p < lim && (isMarkupWs(s[p]) || s[p] === '/')) p++;
                if (p >= lim) break;
                if (s[p] === '>') { tagEnd = p + 1; break; }
                const start = p;
                let q = p;
                if (s[q] === '=') q++;
                while (q < lim && !isMarkupWs(s[q]) && s[q] !== '/' && s[q] !== '>' && s[q] !== '=') q++;
                const name = s.slice(p, q).toLowerCase();
                let r = q;
                while (r < lim && isMarkupWs(s[r])) r++;
                let value = null;
                let end = q;
                if (s[r] === '=') {
                    r++;
                    while (r < lim && isMarkupWs(s[r])) r++;
                    const quote = s[r];
                    if (quote === '"' || quote === "'") {
                        let close = s.indexOf(quote, r + 1);
                        if (close >= lim) close = -1;
                        const ve = close < 0 ? lim : close;
                        value = s.slice(r + 1, ve);
                        end = close < 0 ? lim : close + 1;
                    } else {
                        let ve = r;
                        while (ve < lim && !isMarkupWs(s[ve]) && s[ve] !== '>') ve++;
                        value = s.slice(r, ve);
                        end = ve;
                    }
                }
                attrs.push({ name, value, start, end });
                p = end > p ? end : p + 1;
                if (p >= lim) { tagEnd = lim; }
            }
            work += tagEnd - lt;
            if (work > limit) { unchecked = 'budget'; break; }
            i = tagEnd > lt ? tagEnd : lt + 1;
            linkText(lt, i);
            if (tag === 'a' && lim === n) closeLink();
            let shownHref;                        // BUG-172: the first href of an <a>, as written, when it stays
            let pictureGone = false;              // BUG-172: this tag's own picture address is removed
            if (RAW_BODY_ELEMENTS.has(tag) && tagEnd <= n) {
                // The body may be text to a reader: what looks like a tag inside is scanned only up to the element's end tag (plaintext: no end).
                let at = n;
                if (tag !== 'plaintext') {
                    const memo = closeMemo.get(tag);
                    if (memo && memo.at < 0 && memo.from <= tagEnd) at = n;
                    else if (memo && memo.at >= tagEnd && memo.from <= tagEnd) at = memo.at;
                    else {
                        const re = new RegExp('</' + tag, 'gi');
                        re.lastIndex = tagEnd;
                        const mm = re.exec(s);
                        at = mm ? mm.index : n;
                        closeMemo.set(tag, { from: tagEnd, at: mm ? mm.index : -1 });
                    }
                }
                if (at > tagEnd && at < n && !boundSet.has(at)) { boundSet.add(at); bounds.push(at); if (at > boundMax) boundMax = at; }
                if (tag === 'xmp' || tag === 'noembed' || tag === 'title') asTextUntil = Math.max(asTextUntil, Math.min(at, lim));
                if (onTag && at > tagEnd && at < n) spans.set(at, { from: tagEnd, el: tag });
            }

            // VERIF-7 (link lists for the verification pack): the tokenizer's own view of this start tag, so a second parser is never written.
            // `bounded`: the tag lies inside a comment or a raw-text body; `within`: '#comment', or the name of the raw-text element, when the tag lies in the body of a TERMINATED comment / raw-text element (null otherwise); `closed`: the tag ends with `>`.
            // `src` is the string being scanned (sanitizeHtmlInput adds `bytes8`: true when the string is one char per byte, false for decoded UTF-16). Read-only: the attribute list handed over is a COPY, and edits, counts and
            // verdicts below are the same with or without an observer.
            // `within`: null (the tag is in the page's own markup, or in a comment or raw-text body that never ends: the sanitiser bounds nothing there), '#comment', or the name of the raw-text element whose body holds the tag.
            const withinOf = () => {
                const sp = spans.get(lim);
                return sp && sp.from <= lt ? (sp.el || '#comment') : null;
            };
            if (onTag) onTag({ tag, attrs: attrs.map((x) => ({ name: x.name, value: x.value, start: x.start, end: x.end })), start: lt, end: tagEnd, bounded: lim < n, within: withinOf(), closed: tagEnd > lt && s[tagEnd - 1] === '>', src: s, depth });
            if (lt < quietUntil) continue;
            const get = (nm) => { const a = attrs.find((x) => x.name === nm && x.value !== null); return a ? a.value : null; };
            const drop = (a, label) => {
                let from = a.start;
                while (from > lt + 1 && isMarkupWs(s[from - 1])) from--;
                const next = s[a.end] || '';
                // BUG-177: never glue what stood on both sides, nor leave `x/>`, which closes the element
                edits.push([from, a.end, next === '' || isMarkupWs(next) || (next === '>' && !(s[from - 1] === '/' && from - 1 > lt + 1 + tag.length)) ? '' : ' ']);
                note(label);
            };
            // BUG-153: replace an attribute's value text in place (only where it lines up with the source); returns the number of addresses rewritten
            const editRaw = (a, fn) => {
                const m = /^[^=]*=\s*["']?/.exec(s.slice(a.start, a.end));
                const at = m ? a.start + m[0].length : -1;
                if (at < 0 || s.substr(at, a.value.length) !== a.value) return 0;
                const r = fn(a.value);
                if (r.count) edits.push([at, at + a.value.length, r.text]);
                return r.count;
            };
            const isImg = tag === 'img' || (tag === 'input' && /^\s*image\s*$/i.test(get('type') || ''));
            let sawInternetImage = false;
            let rewrittenTag = 0;
            const rewrittenAttrs = new Set();     // the attributes written as https: (they read as http(s) for the picture rules)
            const editsBefore = edits.length;
            for (const a of attrs) {
                if (a.value === null) continue;
                if (cleanNonChars) {
                    if (URL_ATTRS.has(a.name) || (a.name === 'data' && tag === 'object')) editRaw(a, (v) => { const c = stripXmlNonCharacters(v, opts.cleanNonChars === 'utf8'); return { text: c, count: c === v ? 0 : 1 }; });
                    continue;
                }
                if (findMark && (URL_ATTRS.has(a.name) || MARK_ATTRS.includes(a.name)) && asEngineKeeps(decodeHtmlAttrEntities(a.value)).indexOf(ROOT_LINK_MARK) >= 0) ownLinks.rootMark = true;
                let label = null;
                if (URL_ATTRS.has(a.name) || (a.name === 'data' && tag === 'object')) {
                    label = urlVerdict(a.value, { picture: tag === 'img' && a.name === 'src' });
                    // BUG-137 (WAF F1): what is WRITTEN is judged too. Removing a TAB/LF/CR inside a character reference (`&#\n106;`) makes it a real one, so a
                    // value that is safe as written in the page can be unsafe after the trim; it then takes the normal path for an unsafe link (removed with the
                    // option on, counted with it off) and the trimmed text is never written.
                    if (!label && trimUrls && a.name === 'href' && (tag === 'a' || tag === 'area')) {
                        const tv0 = trimUrlValue(a.value);
                        if (tv0 !== a.value) label = urlVerdict(tv0, {});
                    }
                    let asWritten = a.value;
                    if (label === UNC_LABEL && (!keepLinks || httpsRewrite) && isPlainProtocolRelative(a.value)) {
                        // BUG-134: where the value sits in the source (after `name=` and an optional quote); anything that does not line up keeps the old decision
                        const m = /^[^=]*=\s*["']?/.exec(s.slice(a.start, a.end));
                        const at = m ? a.start + m[0].length : -1;
                        if (at >= 0 && s.substr(at, a.value.length) === a.value) {
                            const tv = trimUrls ? trimUrlValue(a.value) : a.value;
                            if (tv !== a.value) { edits.push([at, at + a.value.length, 'https:' + tv]); trimmedLinks++; }
                            else edits.push([at, at, 'https:']);
                            rewrittenTag++;
                            rewrittenAttrs.add(a);
                            label = null;
                            asWritten = 'https:' + a.value;
                        }
                    }
                    if (!label && ((isImg && a.name === 'src') || a.name === 'background') && /^https?:/i.test(cleanUrlForSchemeCheck(asWritten.slice(0, 64)))) sawInternetImage = true;
                    if (tag === 'a' && a.name === 'href' && shownHref === undefined) shownHref = label ? null : trimUrlValue(asWritten);
                    if (isImg && a.name === 'src' && label) pictureGone = true;
                } else if (a.name === 'srcset' || a.name === 'imagesrcset') {
                    let raw = a.value;
                    if (httpsRewrite) rewrittenTag += editRaw(a, (v) => { const r = httpsSrcset(v); raw = r.text; return r; });
                    for (const u of srcsetUrls(decodeHtmlAttrEntities(raw))) {
                        const v = urlVerdict(u, { picture: true });
                        if (v) { label = label || v; continue; }
                        if (/^https?:/i.test(u.trim())) sawInternetImage = true;
                    }
                } else if (a.name === 'srcdoc') {
                    // BUG-101 (WAF): an <iframe srcdoc> holds a whole page. It is decoded and scanned by the same function (depth-capped);
                    // what it changes is written back re-escaped; past the depth cap the attribute goes and is counted.
                    if (depth >= SRCDOC_MAX_DEPTH) label = 'srcdoc';
                    else {
                        const inner = decodeHtmlAttrEntities(a.value);
                        const r = sanitizeHtmlMarkup(inner, { keepLinks, removeInternetImages: dropImages, httpsRewrite, findMark: rootLinks, altForUnsafe }, depth + 1);
                        if (r.unchecked) unchecked = unchecked || r.unchecked;
                        if (r.ownLinks) { for (const k of Object.keys(ownLinks)) ownLinks[k] = Array.isArray(ownLinks[k]) ? ownLinks[k].concat(r.ownLinks[k]) : ownLinks[k] || r.ownLinks[k]; }
                        for (const x of r.removed) counts.set(x.scheme, (counts.get(x.scheme) || 0) + x.count);
                        internetImages += r.internetImages;
                        imagesRemoved += r.imagesRemoved;
                        rewritten += r.protocolRelative || 0;
                        if (r.html !== inner) edits.push([a.start, a.end, 'srcdoc="' + r.html.replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '"']);
                    }
                } else if (a.name === 'style') {
                    let raw = a.value;
                    if (httpsRewrite) rewrittenTag += editRaw(a, (v) => { const r = httpsCssText(v); raw = r.text; return r; });
                    const t = cssUnsafeTokens(decodeHtmlAttrEntities(raw), {});
                    if (t.budget) unchecked = unchecked || 'budget';
                    if (t.length) label = t[0][2];
                } else if (a.name === 'content' && tag === 'meta' && /^\s*refresh\s*$/i.test(decodeHtmlAttrEntities(get('http-equiv') || ''))) {
                    let raw = a.value;
                    if (httpsRewrite) rewrittenTag += editRaw(a, (v) => { const r = httpsRefresh(v); raw = r.text; return r; });
                    const m = /^[\s\d.]*[;,]?\s*(?:url\s*=\s*)?(.*)$/is.exec(decodeHtmlAttrEntities(raw).replace(/^\s+/, ''));
                    if (m) label = urlVerdict(m[1].replace(/^["']/, ''), {});
                }
                if (a.name === 'href' && (tag === 'a' || tag === 'area' || tag === 'base') && (!label || keepLinks) && !rewrittenAttrs.has(a)) noteOwnLink(a.value);
                // BUG-155: what the page itself wrote as a PICTURE address: its own file, drive or share addresses, and its root-absolute ones
                else if ((!label || keepLinks) && (URL_ATTRS.has(a.name) || a.name === 'srcset')) {
                    const v = cleanUrlForSchemeCheck(String(a.value));
                    const scheme = extractUrlScheme(v);
                    const share = /^[\\/]{2}/.test(v) && !isPlainProtocolRelative(v);
                    if (scheme === 'file' || (scheme && scheme.length === 1) || /^[\\/]*[a-z]\|/i.test(v) || share) ownLinks.ownPictures.push(pictureAddressKey(v));
                    else if (!scheme && /^\/(?![\/\\])/.test(v)) ownLinks.rootPictures.push(pictureAddressKey(v));
                    if (!scheme && /%3f/i.test(v)) ownLinks.encodedPicture = true;
                }
                // BUG-156: a KEPT file: or network link of a page going to DOCX or ODT (label set and counted, nothing removed); its #fragment stays where it is. A plain public
                // `//host.tld` is left alone: with the option off it is already https (BUG-153), and with no option it must not become a file: share it was not before.
                if (standIn && keepLinks && label && lt >= asTextUntil && a.name === 'href' && (tag === 'a' || tag === 'area') && !rewrittenAttrs.has(a) && !isPlainProtocolRelative(a.value)) {
                    const k = keptLinkForm(a.value, !!(opts && opts.decodedText));
                    const m = k ? /^[^=]*=\s*["']?/.exec(s.slice(a.start, a.end)) : null;
                    const at = m ? a.start + m[0].length : -1;
                    if (at >= 0 && s.substr(at, a.value.length) === a.value) {
                        edits.push([at, at + a.value.length, 'http://' + KEPT_LINK_HOST + keptTokens.length + '.invalid' + k.rest]);
                        keptTokens.push(k.prefix);
                    }
                }
                if (trimUrls && !label && a.name === 'href' && (tag === 'a' || tag === 'area') && !rewrittenAttrs.has(a)) {
                    let tv = trimUrlValue(a.value);
                    const root = rootLinks && lt >= asTextUntil && /^\/(?![\/\\])/.test(tv);     // BUG-146: `/x`, never `//host` (BUG-134) or `/\host`
                    if (root) tv = rootDotsResolved(tv);
                    if (tv !== a.value || root) {
                        const m = /^[^=]*=\s*["']?/.exec(s.slice(a.start, a.end));
                        const at = m ? a.start + m[0].length : -1;
                        if (at >= 0 && s.substr(at, a.value.length) === a.value) {
                            const edit = [at, at + a.value.length, (root ? ROOT_LINK_MARK : '') + tv];
                            edits.push(edit);
                            if (tv !== a.value) trimmedLinks++;
                            if (root) { rootLinked++; rootEdits.push([edit, tv]); }
                        }
                    }
                }
                // BUG-168: a <base> with no scheme and no host (relative, root-relative, empty) is one the engine cannot apply: `rel/y.htm` behind it was written
                // `http://rel/y.htm`, a web address the page never named. Its address is taken out before the engine reads the page, so a link keeps its written
                // form, as a picture behind such a base already does. Nothing is counted: no link is removed.
                if (trimUrls && !label && tag === 'base' && a.name === 'href') {
                    const v = cleanUrlForSchemeCheck(String(a.value));
                    if (!extractUrlScheme(v) && !/^[\\/]{2}/.test(v)) {
                        let from = a.start;
                        while (from > lt + 1 && isMarkupWs(s[from - 1])) from--;
                        edits.push([from, a.end, '']);
                    }
                }
                if (label) { if (keepLinks) note(label); else drop(a, label); }
            }
            if (sawInternetImage) {
                if (!dropImages) internetImages++;
                else if (isImg && tagEnd > lt && s[tagEnd - 1] === '>') {
                    // The picture becomes its alt text (raw source text, markup-escaped; never decoded, so a character the byte view cannot hold
                    // is never introduced). Edits made inside this tag (an unsafe attribute dropped from it) are replaced by the whole-tag edit.
                    const alt = attrs.find((x) => x.name === 'alt' && x.value !== null);
                    edits.length = editsBefore;
                    rewrittenTag = 0;
                    const lead = /<[\/!?%]?$/.test(s.slice(Math.max(0, lt - 2), lt)) ? '<!---->' : '';     // BUG-177
                    edits.push([lt, tagEnd, lead + (alt ? alt.value.replace(/</g, '&lt;').replace(/>/g, '&gt;') : '')]);
                    imagesRemoved++;
                    if (openLink && alt && decodeHtmlAttrEntities(alt.value).trim()) openLink.content = true;     // BUG-172: the link holds its alt text
                } else {
                    // a background picture (table, cell, body): no alt text to show, the attribute goes
                    const bg = attrs.find((x) => x.name === 'background' && x.value !== null && /^https?:/i.test(cleanUrlForSchemeCheck(((rewrittenAttrs.has(x) ? 'https:' : '') + x.value).slice(0, 64))));
                    if (bg && !edits.some((e) => e[0] <= bg.start && e[1] >= bg.end && e[0] !== e[1])) {
                        if (rewrittenAttrs.has(bg)) { rewrittenTag--; for (let k = edits.length - 1; k >= 0; k--) if (edits[k][0] === edits[k][1] && edits[k][0] > bg.start && edits[k][0] < bg.end) { edits.splice(k, 1); break; } }
                        drop(bg, 'internet-image'); imagesRemoved++; counts.delete('internet-image');
                    }
                    else internetImages++;
                }
            }

            if (altForUnsafe && !(sawInternetImage && dropImages)) {
                if (pictureGone && tagEnd > lt && s[tagEnd - 1] === '>') {
                    // as the internet-picture branch above: the alt text's source text, markup-escaped; the whole tag's edit replaces any made inside it
                    const alt = attrs.find((x) => x.name === 'alt' && x.value !== null);
                    const text = alt && decodeHtmlAttrEntities(alt.value).trim() ? alt.value.replace(/</g, '&lt;').replace(/>/g, '&gt;') : '';
                    if (text) {
                        edits.length = editsBefore;
                        rewrittenTag = 0;
                        const lead = /<[\/!?%]?$/.test(s.slice(Math.max(0, lt - 2), lt)) ? '<!---->' : '';     // BUG-177
                        edits.push([lt, tagEnd, lead + text]);
                        if (openLink) openLink.content = true;
                    } else if (openLink && openLink.bare < 0) openLink.bare = tagEnd;
                } else if (openLink && isImg && !pictureGone && attrs.some((x) => x.name === 'src' && x.value)) openLink.content = true;
            }
            if (altForUnsafe && tag === 'a' && lim === n) openLink = { pos: i, shown: shownHref || null, content: false, bare: -1 };

            rewritten += rewrittenTag;

            if (tag === 'style' || tag === 'script') {
                // Raw text: no tags inside. A <style>'s unsafe url()/@import tokens become `none`; a script is skipped whole (the engine drops it).
                let close = n;
                const re = tag === 'style' ? /<\/style/gi : /<\/script/gi;
                re.lastIndex = i;
                const mm = re.exec(s);
                if (mm) close = mm.index;
                if (lt < commentEnd && close > commentEnd) close = Math.max(i, commentEnd);
                work += close - i;
                if (tag === 'style' && close > i) {
                    let css = s.slice(i, close);
                    if (httpsRewrite) {
                        const r = httpsCssText(css);
                        if (r.count) { edits.push([i, close, r.text]); css = r.text; rewritten += r.count; }
                    }
                    const toks = cssUnsafeTokens(css, {});
                    if (toks.budget) unchecked = unchecked || 'budget';
                    for (const [a, b, label] of toks) { if (!keepLinks) edits.push([i + a, i + b, 'none']); note(label); }
                }
                i = close;
                if (openLink) openLink.pos = Math.max(openLink.pos, close);
            }
        }
        linkText(n, n);
        closeLink();
        const removed = Array.from(counts, ([scheme, count]) => ({ scheme, count }));
        // BUG-166: the repair takes the marker out of EVERY part of the output, text included; a page whose own words hold it keeps them (only its links are repaired)
        if (findMark && ROOT_MARK_ANY.test(asEngineKeeps(s.indexOf('&') >= 0 ? decodeHtmlAttrEntities(s) : s))) ownLinks.markInText = true;
        if (ownLinks.rootMark) { for (const [edit, tv] of rootEdits) edit[2] = tv; rootLinked = 0; }
        if (!edits.length) return { html: s, removed, internetImages, imagesRemoved, protocolRelative: rewritten, rootLinks: 0, ownLinks, keptTokens, unchecked };
        edits.sort((x, y) => x[0] - y[0]);
        const parts = [];
        let at = 0;
        for (const [a, b, rep] of edits) {
            if (a < at) continue;               // an overlap (never produced): the first edit wins
            parts.push(s.slice(at, a), rep);
            at = b;
        }
        parts.push(s.slice(at));
        return { html: parts.join(''), removed, internetImages, imagesRemoved, protocolRelative: rewritten, trimmedLinks, rootLinks: rootLinked, ownLinks, keptTokens, unchecked };
    }

    /**
     * Neutralize unsafe URL targets (see the set above) in the HTML OUTPUT of a conversion, by REMOVING the whole attribute (never
     * rewriting the value: a rewritten target is worse than a dead anchor, and the link TEXT survives). Pure and node-testable. The
     * same scan, with the same decisions, runs on an HTML INPUT before the engine (sanitizeHtmlInput).
     *
     * Covered evasions: case variation, tab/newline/CR anywhere in the scheme, leading/trailing whitespace or C0 controls, numeric
     * character references (with or without the semicolon), &Tab; &NewLine; &colon; &sol; &bsol;, `<a/href=...>`, CSS escapes in url().
     * NOT covered, stated honestly: the full HTML5 named-reference table, percent-encoding (%6A for 'j'), Unicode look-alikes, and
     * everything that is not a URL (event handlers, <script>, SVG payloads): this is not a general HTML sanitizer.
     *
     * @param {string} html
     * @returns {{ html: string, removed: Array<{scheme: string, count: number}> }}
     */
    function sanitizeHtmlLinks(html) {
        const r = sanitizeHtmlMarkup(html, {});
        // BUG-161: protocolRelative (only when not 0): //host.tld links written https://, so that a file opened from disk does not read them as a share
        return r.protocolRelative ? { html: r.html, removed: r.removed, protocolRelative: r.protocolRelative } : { html: r.html, removed: r.removed };
    }

    // One char per byte, back again: byte-preserving outside the removed spans (the same trick as flattenHtmlFormControls).
    function bytesToLatin1(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        return s;
    }
    function latin1ToBytes(str) {
        const out = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
        return out;
    }
    /**
     * BUG-101: "Remove unsafe links" for an HTML INPUT: the same scan as the output, run on the page's bytes BEFORE the engine reads them
     * (the engine writes a javascript:/file: target into a DOCX relationship or an ODT xlink:href as-authored). The worker calls it, so
     * the website and the MCP get the same bytes. UTF-16 input (BOM, or NULs in the first bytes) is decoded, scanned and written back
     * as UTF-16; a page that declares UTF-7 is not read by this scan and is reported as `unchecked: 'utf7'` (never silently passed).
     * @param {Uint8Array|ArrayBuffer} input
     * @returns {{bytes: Uint8Array, changed: boolean, removed: Array<{scheme:string,count:number}>, internetImages: number, unchecked: (string|null)}}
     */
    // what a later pass over a page changed is part of the result: the notice counts it, and the repair of the output must know a marker or stand-in it wrote
    // (a later pass writes no stand-in where an earlier one did: the page then holds the stand-in host)
    function takeLaterPass(r, next) {
        for (const x of next.removed) {
            const have = r.removed.find((y) => y.scheme === x.scheme);
            if (have) have.count += x.count; else r.removed.push({ scheme: x.scheme, count: x.count });
        }
        for (const k of ['imagesRemoved', 'protocolRelative', 'trimmedLinks', 'rootLinks']) if (next[k]) r[k] = (r[k] || 0) + next[k];
        if (next.keptTokens && next.keptTokens.length && !(r.keptTokens && r.keptTokens.length)) r.keptTokens = next.keptTokens;
    }
    function sanitizeHtmlInput(input, opts) {
        if (!(opts && opts.decoded) || !(input instanceof Uint8Array)) return scanHtmlInput(input, opts);
        // BUG-177: a page from decodeHtmlInput. The scan's own changes must not change how the rest of the page reads, so its result is put through
        // the plain form and the scan again until neither changes anything (more than once only where something went wrong); if it never settles, say so.
        const before = plainHtmlPage(input);
        const r = scanHtmlInput(input, Object.assign({}, opts, { plainForm: !before.changed && !before.unchecked }));
        if (!r.changed || r.unchecked) return r;
        const again = Object.assign({}, opts, { onTag: null, plainForm: true });
        for (let pass = 0; pass < 3; pass++) {
            const plain = plainHtmlPage(r.bytes);
            const next = scanHtmlInput(plain.bytes, again);
            if (plain.unchecked || next.unchecked) return Object.assign(r, { unchecked: plain.unchecked || next.unchecked });
            if (!plain.changed && !next.changed) return r;
            if (next.changed) takeLaterPass(r, next);
            r.bytes = next.bytes;
        }
        return Object.assign(r, { unchecked: 'budget' });
    }
    function scanHtmlInput(input, opts) {
        const bytes = input instanceof Uint8Array ? input : (input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(0));
        const none = (unchecked) => ({ bytes, changed: false, removed: [], internetImages: 0, imagesRemoved: 0, unchecked: unchecked || null });
        const so = { altForUnsafe: true, plainForm: !!(opts && opts.plainForm), cleanNonChars: !!(opts && opts.cleanNonChars), removeInternetImages: !!(opts && opts.removeInternetImages), keepLinks: !!(opts && opts.keepLinks), httpsRewrite: !!(opts && opts.httpsRewrite), trimUrls: !!(opts && opts.trimUrls), rootLinks: !!(opts && opts.rootLinks), standInLinks: !!(opts && opts.standInLinks) };
        if (bytes.length === 0) return none();
        if (bytes.length > MARKUP_SCAN_MAX) return none('too-large');
        let utf16 = null;     // null | 'le' | 'be'
        let bom = 0;
        if (bytes[0] === 0xFF && bytes[1] === 0xFE) { utf16 = 'le'; bom = 2; }
        else if (bytes[0] === 0xFE && bytes[1] === 0xFF) { utf16 = 'be'; bom = 2; }
        // No BOM: the engine reads the page as 8-bit text (measured: a NUL in the first bytes does not make it UTF-16). So the 8-bit reading is
        // the one that is scanned and rewritten; when a NUL makes UTF-16 a possible reading too, that reading is scanned for counting only,
        // and anything unsafe in it is reported as `unchecked: 'encoding'` (never silently passed).
        let altUtf16 = null;
        if (!utf16) {
            let odd = 0, even = 0;
            for (let i = 0, m = Math.min(bytes.length, 64); i < m; i++) if (bytes[i] === 0) { if (i & 1) odd++; else even++; }
            if (odd + even > 0) altUtf16 = even > odd ? 'be' : 'le';
        }
        const observer = opts && typeof opts.onTag === 'function' ? opts.onTag : null;   // VERIF-7: see sanitizeHtmlMarkup; the second (counting) reading below is never observed
        if (observer) so.onTag = (info) => observer(Object.assign(info, { bytes8: !utf16 }));
        if (so.cleanNonChars && !utf16 && isValidUtf8(bytes)) so.cleanNonChars = 'utf8';
        if (so.standInLinks) so.decodedText = !!utf16 || isValidUtf8(bytes);   // WAF F4 (BUG-156)
        if (utf16) {
            let text;
            try {
                const body = bytes.subarray(bom, bytes.length - ((bytes.length - bom) & 1));
                text = new TextDecoder(utf16 === 'le' ? 'utf-16le' : 'utf-16be').decode(body);
            } catch (e) { return none('utf16'); }
            const r = sanitizeHtmlMarkup(text, so);
            if (r.html === text) return { bytes, changed: false, removed: r.removed, internetImages: r.internetImages, imagesRemoved: r.imagesRemoved, ownLinks: r.ownLinks, keptTokens: r.keptTokens, unchecked: r.unchecked };
            const out = new Uint8Array(bom + r.html.length * 2);
            if (bom) { out[0] = utf16 === 'le' ? 0xFF : 0xFE; out[1] = utf16 === 'le' ? 0xFE : 0xFF; }
            for (let i = 0; i < r.html.length; i++) {
                const cu = r.html.charCodeAt(i);
                const hi = cu >> 8, lo = cu & 255;
                out[bom + 2 * i] = utf16 === 'le' ? lo : hi;
                out[bom + 2 * i + 1] = utf16 === 'le' ? hi : lo;
            }
            return { bytes: out, changed: true, removed: r.removed, internetImages: r.internetImages, imagesRemoved: r.imagesRemoved, protocolRelative: r.protocolRelative || 0, trimmedLinks: r.trimmedLinks || 0, rootLinks: r.rootLinks || 0, ownLinks: r.ownLinks, keptTokens: r.keptTokens, unchecked: r.unchecked };
        }
        const s = bytesToLatin1(bytes);
        // (not for a page from decodeHtmlInput, BUG-173)
        if (!(opts && opts.decoded) && /charset\s*=[\s"']*utf-?7\b/i.test(s)) return none('utf7');
        const r = sanitizeHtmlMarkup(s, so);
        if (altUtf16 && !r.unchecked) {
            try {
                const body = bytes.subarray(0, bytes.length - (bytes.length & 1));
                const alt = sanitizeHtmlMarkup(new TextDecoder(altUtf16 === 'le' ? 'utf-16le' : 'utf-16be').decode(body), { keepLinks: true, removeInternetImages: false });
                if (alt.removed.length > 0 || alt.unchecked) r.unchecked = 'encoding';
            } catch (e) { r.unchecked = 'encoding'; }
        }
        if (r.html === s) return { bytes, changed: false, removed: r.removed, internetImages: r.internetImages, imagesRemoved: r.imagesRemoved, ownLinks: r.ownLinks, keptTokens: r.keptTokens, unchecked: r.unchecked };
        return { bytes: latin1ToBytes(r.html), changed: true, removed: r.removed, internetImages: r.internetImages, imagesRemoved: r.imagesRemoved, protocolRelative: r.protocolRelative || 0, trimmedLinks: r.trimmedLinks || 0, rootLinks: r.rootLinks || 0, ownLinks: r.ownLinks, keptTokens: r.keptTokens, unchecked: r.unchecked };
    }

    // BUG-173: one decoding for the scan and the engine. An 8-bit page is decoded HERE, once: every step reads those characters as UTF-8
    // (decodeHtmlInput), and the engine is handed the same characters with a UTF-16 byte-order mark (engineHtmlBytes).
    const HTML_OTHER_FORMAT = /^(?:%PDF-|PK\x03\x04|\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1)/;    // read by the engine as that format, not as a page
    const hasUtf16Bom = (b) => b.length > 1 && ((b[0] === 0xFF && b[1] === 0xFE) || (b[0] === 0xFE && b[1] === 0xFF));
    // BUG-173: not part of a page's text (NUL, control characters, and a few code points above U+FFFF); left out when the page is decoded.
    const HTML_NOT_KEPT = new RegExp('[\\u0000-\\u0008\\u000B\\u000E-\\u001F\\uFFFF' + Array.from({ length: 16 }, (_, i) => {
        const first = (i + 1) * 0x10000;
        return '\\u{' + first.toString(16) + '}-\\u{' + (first + 0x1F).toString(16) + '}';
    }).join('') + ']', 'gu');
    // the first character set a <meta> names, outside comments and raw text, or null
    function htmlDeclaredCharset(latin1) {
        let found = null;
        sanitizeHtmlMarkup(latin1, { keepLinks: true, onTag: (info) => {
            if (found !== null || info.within !== null || info.tag !== 'meta') return;
            const get = (name) => { const a = info.attrs.find((x) => x.name === name && x.value !== null); return a ? decodeHtmlAttrEntities(a.value) : null; };
            const direct = get('charset');
            if (direct !== null && direct.trim()) { found = direct.trim(); return; }
            if (!/^\s*content-type\s*$/i.test(get('http-equiv') || '')) return;
            const m = /charset\s*=[\s"']*([^\s"';>]+)/i.exec(get('content') || '');
            if (m) found = m[1];
        } });
        return found;
    }
    /**
     * @param {Uint8Array} bytes an input the engine reads as HTML
     * @returns {{bytes: Uint8Array, decoded: boolean, unsettled: boolean}} `bytes`: the page as UTF-8 (the same array where nothing changes); `decoded` false:
     *   left to the engine as it is (UTF-16 with a byte-order mark, or another format); `unsettled`: it names a character set nobody here can read
     */
    function decodeHtmlInput(bytes) {
        const left = { bytes, decoded: false, unsettled: false };
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) return left;
        const wide = hasUtf16Bom(bytes) ? (bytes[0] === 0xFF ? 'utf-16le' : 'utf-16be') : null;
        const latin1 = wide ? '' : bytesToLatin1(bytes);
        if (HTML_OTHER_FORMAT.test(latin1.slice(0, 8))) return left;
        const bom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF;
        let label = wide ? null : bom ? 'utf-8' : htmlDeclaredCharset(latin1);
        let decoder = null;
        let unsettled = false;
        if (label !== null) {
            if (/^(?:utf-?16(?:le|be)?|ucs-?2|unicode(?:feff|fffe)?|csunicode|iso-10646-ucs-2)$/i.test(label)) label = 'utf-8';       // said by a page that is plainly 8-bit: as a browser, UTF-8
            try { decoder = new TextDecoder(label, { ignoreBOM: true }); } catch (e) { unsettled = true; }
        }
        if (!decoder) decoder = new TextDecoder(wide || (isValidUtf8(bytes) ? 'utf-8' : 'windows-1252'), { ignoreBOM: !wide });
        // a UTF-16 page: without its mark, and without an odd last byte
        const body = wide ? bytes.subarray(2, bytes.length - (bytes.length & 1)) : bytes;
        const out = new TextEncoder().encode(decoder.decode(body).replace(HTML_NOT_KEPT, ''));
        let same = out.length === bytes.length;
        for (let i = 0; same && i < out.length; i++) same = out[i] === bytes[i];
        return { bytes: same ? bytes : out, decoded: true, unsettled };
    }
    /** @param {Uint8Array} utf8 a page as decodeHtmlInput wrote it, after the scan @returns {Uint8Array} the same characters, UTF-16LE with its mark */
    function engineHtmlBytes(utf8) {
        const text = new TextDecoder('utf-8').decode(utf8);
        const out = new Uint8Array(2 + text.length * 2);
        out[0] = 0xFF;
        out[1] = 0xFE;
        for (let i = 0; i < text.length; i++) {
            const unit = text.charCodeAt(i);
            out[2 + 2 * i] = unit & 0xFF;
            out[3 + 2 * i] = unit >> 8;
        }
        return out;
    }

    // BUG-167: the engine picks its HTML reader by the first thing in the file. A page that starts with words, or with a tag it does not know (main, section,
    // article, nav ...), was imported as literal text (measured, real engine). A .html/.htm file is HTML: such a page gets an <html> head in front that names
    // its character set. The names below are the ones the engine was seen to recognise; a name missing here only means the head is added, which changes nothing.
    const HTML_START_KNOWN = /^<(?:!|(?:html|head|body|title|meta|link|base|style|script|div|span|p|a|h[1-6]|ul|ol|li|dl|dt|dd|table|tr|td|th|pre|b|i|u|s|em|strong|br|hr|img|form|input|select|center|font|blockquote|code|sup|sub|address|small|big|tt|q|cite|nobr|object|embed|map|area|noscript|frameset|iframe|marquee)(?![A-Za-z0-9:\-]))/i;
    // another kind of file under an .html name: left exactly as it was (PDF, zip, OLE, RTF, gzip, PNG, JPEG, GIF, a saved mail or web archive)
    const HTML_NOT_A_PAGE = /^(?:%PDF|PK\x03\x04|\xD0\xCF\x11\xE0|\{\\rtf|\x1F\x8B|\x89PNG|\xFF\xD8\xFF|GIF8|MIME-Version:)/i;
    // the engine's own rule for the start of a file: `<?...>` lines are passed over, then `<!` or a tag it knows. A file that fails it is read as TEXT.
    function htmlStartIsKnown(head) {
        let s = head.replace(/^\s+/, '');
        while (s.startsWith('<?')) {
            const end = s.indexOf('>');
            if (end < 0) return false;
            s = s.slice(end + 1).replace(/^\s+/, '');
        }
        return HTML_START_KNOWN.test(s);
    }
    /**
     * BUG-176: whether the engine will read these bytes as an HTML page. False is the careful answer: a caller then puts nothing into the page that it
     * would have to take out of the output again (in a page read as text it would stay in sight).
     * @param {Uint8Array} bytes
     * @returns {boolean}
     */
    function engineReadsAsHtml(bytes) {
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) return false;
        if (bytes.length > 1 && ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF))) {
            return htmlStartIsKnown(new TextDecoder(bytes[0] === 0xFF ? 'utf-16le' : 'utf-16be').decode(bytes.subarray(2, 8194)));
        }
        const bom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 3 : 0;
        return htmlStartIsKnown(bytesToLatin1(bytes.subarray(bom, bom + 4096)));
    }
    /**
     * @param {Uint8Array} bytes a .html or .htm file
     * @returns {Uint8Array} the same array where the engine already reads it as HTML, or where it is not a page
     */
    function declareHtmlInput(bytes) {
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) return bytes;
        let bom = 0, utf16 = '';
        if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) bom = 3;
        else if (bytes[0] === 0xFF && bytes[1] === 0xFE) { bom = 2; utf16 = 'le'; }
        else if (bytes[0] === 0xFE && bytes[1] === 0xFF) { bom = 2; utf16 = 'be'; }
        const head = utf16 ? new TextDecoder('utf-16' + utf16).decode(bytes.subarray(bom, bom + 8192)) : bytesToLatin1(bytes.subarray(bom, bom + 4096));
        if (!utf16 && (HTML_NOT_A_PAGE.test(head) || head.indexOf('\0') >= 0)) return bytes;
        const start = head.replace(/^\s+/, '');
        if (!start || htmlStartIsKnown(start)) return bytes;
        let prefix = '<html>';
        if (!utf16) {
            // never UTF-7: a page that names it stays as it was (literal text, nothing in it is read as markup)
            if (/charset\s*=[\s"']*utf-?7\b/i.test(bytesToLatin1(bytes))) return bytes;
            const declared = /<meta\b[^>]{0,512}?charset\s*=[\s"']*([A-Za-z0-9_:.\-]{1,40})/i.exec(head);
            const charset = declared && !/^utf-?16/i.test(declared[1]) ? declared[1] : (isValidUtf8(bytes) ? 'utf-8' : 'windows-1252');
            prefix = '<html><head><meta http-equiv="content-type" content="text/html; charset=' + charset + '"></head>';
        }
        const width = utf16 ? 2 : 1;
        const out = new Uint8Array(bytes.length + prefix.length * width);
        out.set(bytes.subarray(0, bom), 0);
        for (let i = 0; i < prefix.length; i++) out[bom + i * width + (utf16 === 'be' ? 1 : 0)] = prefix.charCodeAt(i);
        out.set(bytes.subarray(bom), bom + prefix.length * width);
        return out;
    }

    // BUG-177: the engine and the link scan must split a page the same way. This reads the markup as the engine's HTML tokenizer does (svtools parhtml.cxx) and
    // writes every tag, comment and declaration that is not in the plain form back in the plain form, from that reading. Plain markup keeps its bytes. The
    // engine reads the same thing before and after; the scan then has nothing left to read differently.
    const PLAIN_NAME = /^[A-Za-z][A-Za-z0-9:_.\-]*$/;
    const PLAIN_TAG = /<[A-Za-z][A-Za-z0-9:_.\-]*(?:(?=>)|[ \t\r\n\f/]+(?:[A-Za-z][A-Za-z0-9:_.\-]*(?:[ \t\r\n\f]*=[ \t\r\n\f]*(?:(?:"[^"<]*"|'[^'<]*')[ \t\r\n\f/]*|[^ \t\r\n\f"'=<>\x60\x7f]+(?:[ \t\r\n\f][ \t\r\n\f/]*|(?=>)))|[ \t\r\n\f/]+|(?=>)))*)>/y;
    // references inside a tag that the scan's decoder reads differently from the engine
    const TAG_ODD_REFERENCE = /&shy|&#(?![0-9x])|&#0*[1-9][0-9]{7,}|&#x0*[1-9a-fA-F][0-9a-fA-F]{6,}/;
    const ENGINE_NAMES = { nbsp: 32, shy: 45, amp: 38, lt: 60, gt: 62, quot: 34, apos: 39 };    // the character names that stand for an ASCII character in a tag
    const ENGINE_NOT_REFERENCES = /^(?:href|src|background|data|name|id)(?![A-Za-z0-9;])/i;    // `<a &href=..>`: the `&` stays, the name is read
    const ENGINE_UNPAIRED = new Set(['area', 'base', 'br', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'option', 'param', 'spacer']);
    const isEngineSpace = (c) => c === ' ' || (c >= '\t' && c <= '\r');
    const referenceText = (cp) => (cp === 38 ? '&amp;' : cp === 34 ? '&quot;' : cp === 60 ? '&lt;' : cp === 62 ? '&gt;'
        : (cp < 32 || cp === 127 || cp === 0xFFFF) ? '&#' + cp + ';' : String.fromCodePoint(cp));
    // one `&...` inside a tag, at s[i]: hands the characters the engine puts in its place to put(code, written) and returns where it reads on
    function engineReference(s, i, put) {
        const give = (cp, written) => {
            if (cp === 92 || cp === 39 || cp === 34 || cp === 32) put(92, '');        // the engine's own backslash in front of these
            put(cp > 0xFFFF ? 0xD800 : cp, written);
        };
        const next = s[i + 1] || '';
        if (next === '#') {
            let j = i + 2;
            let value = 0;
            const hex = s[j] === 'x';
            if (hex || /[0-9]/.test(s[j] || '')) {
                if (hex) j++;
                const digit = hex ? /[0-9a-fA-F]/ : /[0-9]/;
                while (j < s.length && digit.test(s[j])) value = (value * (hex ? 16 : 10) + parseInt(s[j++], 16)) >>> 0;     // it wraps at 32 bits
            } else {
                j += s.codePointAt(j) > 0xFFFF ? 2 : 1;                                   // the character after `&#` is lost
                give(63, '?');
                return j;
            }
            let cp = value;
            if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF) || ((cp & 0xFFFF) < 32 && cp !== 9 && cp !== 10 && cp !== 13)) cp = 63;
            give(cp, referenceText(cp));
            return s[j] === ';' ? j + 1 : j;
        }
        if (/[A-Za-z]/.test(next) && !ENGINE_NOT_REFERENCES.test(s.slice(i + 1, i + 12))) {
            let j = i + 1;
            while (j < i + 9 && j < s.length && /[A-Za-z0-9]/.test(s[j])) j++;
            let run = s.slice(i + 1, j);
            const has = (name) => Object.prototype.hasOwnProperty.call(ENGINE_NAMES, name);
            if (!has(run) && s[j] !== ';') {
                for (let k = run.length - 1; k >= 2; k--) if (has(run.slice(0, k))) { run = run.slice(0, k); j = i + 1 + k; break; }
            }
            if (s[j] === ';' && j === i + 1 + run.length) j++;
            if (has(run)) {
                const cp = ENGINE_NAMES[run];
                give(cp, run === 'nbsp' ? '&nbsp;' : referenceText(cp));
            } else put(0xC0, s.slice(i, j));      // another name: a letter outside ASCII, or the text as it stands; either way it reads the same again
            return j;
        }
        put(38, '&amp;');
        return i + 1;
    }
    // the inside of a tag from s[from] to its `>`, as the engine collects it (a quote opens only after `=`); end < 0: the tag is never closed
    function engineTagArea(s, from) {
        const codes = [];
        const written = [];
        const put = (code, text) => { codes.push(code); written.push(text); };
        let eq = false;
        let quote = '';
        let i = from;
        while (i < s.length) {
            const c = s[i];
            if (c === '&') { eq = false; i = engineReference(s, i, put); continue; }
            if (c === '=') { if (!quote) eq = true; put(61, '='); } else if (c === '\\') { put(92, ''); put(92, '\\'); } else if (c === '"' || c === "'") {
                if (eq) quote = c; else if (quote === c) quote = '';
                put(c.charCodeAt(0), c === '"' ? '&quot;' : c);
                eq = false;
            } else if (c === '<') { eq = false; put(60, '&lt;'); } else if (c === '\f' || c === '\t' || c === ' ') put(32, ' ');
            else if (c === '\r' || c === '\n') put(c.charCodeAt(0), c);
            else if (c !== '\uFFFF') {
                eq = false;
                if (c === '>' && !quote) return { end: i, codes, written };
                if (c >= ' ') put(c.charCodeAt(0), c === '>' ? '&gt;' : c);
            }
            i++;
        }
        return { end: -1, codes, written };
    }
    // the engine's reading of a tag's attributes (GetOptions): [[name, value | null]], values as they are to be written between double quotes
    function engineOptions({ codes, written }) {
        const out = [];
        const n = codes.length;
        const alpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
        const printable = (c) => c >= 32 && c !== 127;
        const space = (c) => c === 32 || (c >= 9 && c <= 13);
        let p = 0;
        while (p < n) {
            if (!alpha(codes[p])) { p++; continue; }
            let name = '';
            let c = 0;
            while (p < n) { c = codes[p]; if (c === 61 || !printable(c) || space(c)) break; name += String.fromCharCode(c); p++; }
            while (p < n) { c = codes[p]; if (printable(c) && !space(c)) break; p++; }
            let value = null;
            if (p !== n && c === 61) {
                p++;
                while (p < n) { c = codes[p]; if (printable(c) && c !== 32 && c !== 9 && c !== 13 && c !== 10) break; p++; }
                if (p !== n) {
                    const end = c === 34 || c === 39 ? c : 0;
                    const stripBreaks = !/^on/i.test(name);
                    let escaped = false;
                    value = '';
                    if (end) p++;
                    while (p < n) {
                        const was = escaped;
                        escaped = false;
                        c = codes[p];
                        if (c === 92 && !was) { escaped = true; p++; continue; }
                        if (end) {
                            if (c === end && !was) break;
                            if ((c === 13 || c === 10) && stripBreaks) { p++; continue; }
                        } else if ((c === 32 && !was) || c === 9 || c === 13 || c === 10 || !printable(c)) break;
                        value += written[p];
                        p++;
                    }
                    if (end && p !== n) p++;
                }
            }
            out.push([name, value]);
        }
        return out;
    }
    // where the engine stops reading the body of `element` (script, style, noembed) as raw text: the index of that `<`, or the end
    function engineRawEnd(s, from, element) {
        const find = /<|-+>?/g;          // a whole run of `-` at once (`--+>` would try every start in a run with no `>`)
        const letters = /[A-Za-z\-]*/y;
        let comment = false, scriptInComment = false;
        let m;
        find.lastIndex = from;
        while ((m = find.exec(s)) !== null) {
            if (m[0] !== '<') { if (m[0].length > 2 && m[0].endsWith('>')) comment = false; continue; }
            let j = m.index + 1;
            let token = '';
            let off = false;
            if (s[j] === '/') { off = true; j++; } else if (s[j] === '!') { token = '!'; j++; }
            letters.lastIndex = j;
            token = (token + letters.exec(s)[0]).toLowerCase();
            const after = letters.lastIndex;
            if (element !== 'style') {
                // BUG-204: "</script" ends a script also inside its comment; only a "<script" in that comment takes the next one
                if (comment && element === 'script' && token === element && /^[>\/\t\n\v\f\r ]/.test(s.charAt(after))) {
                    if (!off) scriptInComment = true;
                    else if (scriptInComment) scriptInComment = false;
                    else comment = false;
                }
                if (!comment) {
                    if (token.startsWith('!--')) { comment = true; scriptInComment = false; }
                    else if (off && token === element) return m.index;
                }
                if (comment && s[after] === '>' && token.endsWith('--')) comment = false;
            } else if (off ? (token === 'style' || token === 'head') : token === 'body') return m.index;
            find.lastIndex = after;
        }
        return s.length;
    }
    // With `refsOnly` (BUG-191, mapHtmlReferences) no markup is changed: the same walk, and only the references the engine decodes are rewritten.
    function plainHtmlMarkup(s, refsOnly) {
        const n = s.length;
        const out = [];
        let kept = 0;                 // s is copied up to here
        const apply = (from, to, text) => { out.push(s.slice(kept, from), text); kept = to; };
        const put = refsOnly ? () => {} : apply;
        let xmp = false;              // the engine shows a reference inside <xmp> as written
        const lastGt = s.lastIndexOf('>');
        const limit = 16 * n + 4096;
        let work = 0;
        let textarea = false;
        const memo = new Map();       // search -> its last hit, so a search that finds nothing is made once
        const search = (re, from) => {
            const m = memo.get(re);
            if (m && m.from <= from && (m.at < 0 || m.at >= from)) return m;
            re.lastIndex = from;
            const hit = re.exec(s);
            const found = { from, at: hit ? hit.index : -1, length: hit ? hit[0].length : 0 };
            memo.set(re, found);
            return found;
        };
        const commentClose = /-\f*-\f*>/g, scanClose = /--!?>/g, cdataClose = /\][\t\r\n\f]*\][\t\r\n\f]*>/g, anyClose = />/g, percentClose = /%>/g;
        // the `>` that ends a tag or declaration read from s[from], or -1
        const area = (from) => {
            if (from > lastGt) return { end: -1 };
            const gt = s.indexOf('>', from);
            const quick = s.slice(from, gt);
            if (!/["'&]/.test(quick)) return { end: gt, codes: null };
            const a = engineTagArea(s, from);
            work += (a.end < 0 ? n : a.end) - from;
            return a;
        };
        // does the end tag whose name ends at s[k] have its `>`? Without one its `<` is written `&lt;` below, and it ends nothing any more
        const endTagStays = (k) => {
            let p = k;
            while (p < n && isEngineSpace(s[p])) p++;
            return p <= lastGt && (s[p] === '>' || area(p).end >= 0);
        };
        const find = /<|&#/g;
        let m;
        while ((m = find.exec(s)) !== null) {
            if (work > limit) return { text: out.join('') + s.slice(kept), changed: out.length > 0, unchecked: 'budget' };
            const lt = m.index;
            if (m[0] === '&#') {
                const c = s[lt + 2] || '';
                if (c === 'x' || /[0-9]/.test(c) || c === '') {
                    if (refsOnly && !xmp && c !== '') {
                        C1_REFERENCE.lastIndex = lt;
                        const ref = C1_REFERENCE.exec(s);
                        const text = ref ? c1Text(ref[0]) : null;
                        if (ref && text !== ref[0]) apply(lt, lt + ref[0].length, text);
                        if (ref) find.lastIndex = lt + ref[0].length;
                    }
                    continue;
                }
                if (c === '<') put(lt, lt + 3, '&#63;');      // the engine reads `?` and loses this `<`
                find.lastIndex = lt + 3;
                continue;
            }
            const slash = s[lt + 1] === '/';
            const j = slash ? lt + 2 : lt + 1;
            const first = s[j] || '';
            const unclosed = () => { put(lt, lt + 1, '&lt;'); };       // the engine reads this `<` as text and goes on behind it
            const inside = (to) => { const at = s.indexOf('<', lt + 1); return at >= 0 && at < to; };
            if (lt > lastGt) { if (slash || /[A-Za-z!?%]/.test(first)) unclosed(); continue; }
            if (!/[A-Za-z!?]/.test(first)) {
                if (slash) {
                    const a = area(j);
                    if (a.end < 0) unclosed();
                    else { if (inside(a.end)) put(lt, a.end + 1, '<!---->'); find.lastIndex = a.end + 1; }
                } else if (first === '%') {
                    const close = search(percentClose, lt + 1).at;
                    if (close >= 0) { if (inside(close)) put(lt, close + 2, '<!---->'); find.lastIndex = close + 2; }
                    else put(lt, lt + 1, '&lt;');        // text; a `%>` written later in the page would make it more
                }
                continue;
            }
            let k = j + 1;
            if (s.startsWith('![CDATA[', j)) k = j + 8;
            else while (k < n && s[k] !== '>' && s[k] !== '/' && s[k] > ' ') k++;
            const name = s.slice(j, k);
            const lower = name.toLowerCase();
            let p = k;
            while (p < n && isEngineSpace(s[p])) p++;
            work += p - lt;
            if (!slash && lower.startsWith('!--')) {
                let end = -1;
                let closed = true;        // by `-->`; without one the engine stops at the first `>`, and a `-->` written later in the page would move that
                if (s[p] === '>' && name.endsWith('--')) end = p;
                else { const c = search(commentClose, p); closed = c.at >= 0; end = closed ? c.at + c.length - 1 : search(anyClose, p).at; }
                if (end < 0) { unclosed(); continue; }
                let scanEnd;
                if (s.startsWith('<!-->', lt)) scanEnd = lt + 4;
                else if (s.startsWith('<!--->', lt)) scanEnd = lt + 5;
                else { const c = search(scanClose, lt + 4); scanEnd = c.at < 0 ? n : c.at + c.length - 1; }
                if (!closed || end !== scanEnd) put(lt, end + 1, '<!--' + s.slice(lt + 4, end).replace(/--!?$/, '').replace(/>/g, '&gt;') + '-->');
                find.lastIndex = end + 1;
                continue;
            }
            if (!slash && lower === '![cdata[') {
                const c = search(cdataClose, p);
                if (c.at < 0) { unclosed(); continue; }
                const end = c.at + c.length - 1;
                // (the empty comment keeps a `<` that stands in front as text)
                if (end !== s.indexOf('>', lt + 2) || inside(end)) put(lt, end + 1, '<!---->' + s.slice(p, c.at).replace(/[\t\r\n\f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
                find.lastIndex = end + 1;
                continue;
            }
            const declaration = !slash && (first === '!' || first === '?');
            let end;
            let written = null;
            PLAIN_TAG.lastIndex = lt;
            const plain = !slash && !declaration ? PLAIN_TAG.exec(s) : null;
            if (plain && !TAG_ODD_REFERENCE.test(plain[0])) end = lt + plain[0].length - 1;
            else {
                const a = s[p] === '>' ? { end: p, codes: null } : area(p);
                end = a.end;
                if (end < 0) { unclosed(); continue; }
                if (declaration) {
                    // the scan looks inside these, so one that holds a `<` goes: what is in it is nothing to the engine
                    if (end !== s.indexOf('>', lt + 2) || inside(end)) written = '<!---->';
                } else if (slash) {
                    if (inside(end)) written = PLAIN_NAME.test(name) ? '</' + name + '>' : '<!---->';
                } else if (!PLAIN_NAME.test(name)) written = '<!---->';          // an element nobody knows: the engine passes over it
                else {
                    const tag = a.codes ? a : engineTagArea(s, p);
                    const closes = !ENGINE_UNPAIRED.has(lower) && tag.codes.length > 0 && tag.codes[tag.codes.length - 1] === 47;
                    if (closes) { tag.codes.pop(); tag.written.pop(); }
                    written = '<' + name + engineOptions(tag).filter(([key]) => PLAIN_NAME.test(key))
                        .map(([key, value]) => ' ' + key + (value === null ? '' : '="' + value + '"')).join('') + (closes ? ' />' : '>');
                }
                if (written !== null && written !== s.slice(lt, end + 1)) put(lt, end + 1, written);
            }
            find.lastIndex = end + 1;
            if (declaration) continue;
            if (lower === 'textarea') textarea = !slash;
            if (lower === 'xmp') xmp = !slash && s[end - 1] !== '/';
            else if (slash && (lower === 'body' || lower === 'html')) xmp = false;
            if (refsOnly && !xmp) {
                const tag = s.slice(lt, end + 1);
                const text = c1Text(tag);
                if (text !== tag) apply(lt, end + 1, text);       // in an attribute value, a title and the like
            }
            if (!slash && (lower === 'script' || lower === 'style' || lower === 'noembed')) {
                const from = end + 1;
                const to = engineRawEnd(s, from, lower);
                const body = s.slice(from, to);
                // script: the scan ends the body at the first end tag it finds, so none may stand before the engine's; a `<script` goes too, or it would
                // take an end tag for itself once the one that closed it is gone (BUG-204). Inside a textarea the engine reads a
                // script as markup. noembed: the importer reads it raw, but not in every state; with no `<` in it both readings are the same text.
                let fixed = lower === 'noembed' ? body.replace(/</g, '&lt;') : body.replace(lower === 'style' ? /<(?=\/style)/gi : textarea ? /</g : /<(?=\/?script)/gi, ' ');
                // what ends the raw text must still end it after this rewriting: </head> or <body> end a style, and `</script<x>` ends a script
                if (to < n && !(new RegExp('^</' + lower + '[ \\t\\r\\n\\f/>]', 'i').test(s.slice(to, to + lower.length + 3)) && endTagStays(to + lower.length + 2))) fixed += '</' + lower + '>';
                if (fixed !== body) put(from, to, fixed);
                find.lastIndex = to;
            }
        }
        if (!out.length) return { text: s, changed: false, unchecked: null };
        out.push(s.slice(kept));
        return { text: out.join(''), changed: true, unchecked: null };
    }
    // BUG-191: the HTML standard's characters for the numeric references 128 to 159 (the windows-1252 ones, whatever the page's character set); ''
    // = no entry, the reference stays. The engine converts such a number only in a page it reads in an 8-bit set, and since BUG-173 it gets UTF-16.
    const HTML_C1 = ['\u20AC', '', '\u201A', '\u0192', '\u201E', '\u2026', '\u2020', '\u2021', '\u02C6', '\u2030', '\u0160', '\u2039', '\u0152', '', '\u017D', '',
        '', '\u2018', '\u2019', '\u201C', '\u201D', '\u2022', '\u2013', '\u2014', '\u02DC', '\u2122', '\u0161', '\u203A', '\u0153', '', '\u017E', '\u0178'];
    // a numeric reference with its `;`, read as the engine reads it (engineReference); `&#` before anything else takes that one character with it
    const C1_REFERENCE = /&#(?:x([0-9A-Fa-f]*)(;?)|([0-9]+)(;?)|[\s\S])/y;
    const C1_REFERENCES = new RegExp(C1_REFERENCE.source, 'g');
    function c1Text(text) {
        return text.replace(C1_REFERENCES, (all, hex, semi1, dec) => {
            const digits = hex !== undefined ? hex : dec;
            if (digits === undefined) return all;
            let value = 0;
            for (const d of digits) value = (value * (hex !== undefined ? 16 : 10) + parseInt(d, 16)) >>> 0;     // it wraps at 32 bits
            return (value >= 128 && value <= 159 && HTML_C1[value - 128]) || all;
        });
    }
    /**
     * BUG-191: `&#150;` and its like read as the HTML standard reads them, before the plain form and the scan, so every step reads the same
     * characters. The character itself is written, so nothing that follows can join it. Where the engine shows a reference as text (a comment,
     * script, style, noembed, xmp, CDATA) nothing changes.
     * @param {Uint8Array} utf8 a page as decodeHtmlInput wrote it, one the engine reads as HTML
     * @returns {Uint8Array} the same buffer when there is nothing to change
     */
    function mapHtmlReferences(utf8) {
        if (!(utf8 instanceof Uint8Array) || utf8.length === 0) return utf8;
        const s = new TextDecoder('utf-8', { ignoreBOM: true }).decode(utf8);
        if (!s.includes('&#')) return utf8;
        const r = plainHtmlMarkup(s, true);
        return r.changed ? new TextEncoder().encode(r.text) : utf8;
    }
    /** @param {Uint8Array} utf8 a page as decodeHtmlInput wrote it @returns {{bytes: Uint8Array, changed: boolean, unchecked: (string|null)}} BUG-177: its markup in plain form */
    function plainHtmlPage(utf8) {
        if (!(utf8 instanceof Uint8Array) || utf8.length === 0) return { bytes: utf8, changed: false, unchecked: null };
        if (utf8.length > MARKUP_SCAN_MAX) return { bytes: utf8, changed: false, unchecked: 'too-large' };
        const r = plainHtmlMarkup(new TextDecoder('utf-8', { ignoreBOM: true }).decode(utf8));
        return { bytes: r.changed ? new TextEncoder().encode(r.text) : utf8, changed: r.changed, unchecked: r.unchecked };
    }
    /**
     * BUG-101: which inputs the HTML-input scan reads. A page named .html/.htm, and (measured, real engine) a page named .doc or .rtf: the
     * engine detects HTML by content and imports it as HTML whatever the name says, so a javascript: or file: link in such a file reached
     * the DOCX the same way. A name that the engine imports as text (txt, csv, tsv, md) is never scanned (its angle brackets are content),
     * and neither is anything that is not markup (a zip, an OLE file, a PDF, RTF's own `{\rtf`): the file must START like markup.
     * @param {string} ext the input's extension
     * @param {Uint8Array} bytes
     */
    function htmlInputScanApplies(ext, bytes) {
        const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
        if (e === 'html' || e === 'htm') return true;
        if (['txt', 'text', 'csv', 'tsv', 'md', 'markdown', 'pdf'].includes(e)) return false;
        if (!(bytes instanceof Uint8Array) || bytes.length < 2) return false;
        let i = 0;
        if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) i = 3;
        else if ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF)) i = 2;
        const lim = Math.min(bytes.length, i + 4096);
        while (i < lim && (bytes[i] === 0 || bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0A || bytes[i] === 0x0D)) i++;
        const next = (k) => { let j = i + k; while (j < lim && bytes[j] === 0) j++; return j < bytes.length ? bytes[j] : 0; };
        return bytes[i] === 0x3C && /[A-Za-z!?]/.test(String.fromCharCode(next(1)));
    }

    // FEAT-22 (owner rule: loud warnings for settings that weaken security). With "Remove unsafe links" unticked the document keeps its
    // javascript:, data:, vbscript:, file:, smb:, ms-msdt:, ms-officecmd: and search-ms: links, network-share paths and drive paths as written. The page says so beside
    // the box, and after the conversion says how many were kept. One wording for both (and for a host).
    const UNSAFE_LINKS_KEPT_NOTICE = 'Warning: with this box unticked, javascript:, data:, vbscript:, file:, smb:, ms-msdt:, ms-officecmd: and search-ms: links, network-share paths and drive paths (such as C:\\) in the document ' +
        'stay in the converted file as written. A link like that can run code or reach into your computer or network when someone opens it. ' +
        'Opening the converted file can also contact a computer on your network by itself. (A web address that starts with two slashes is still changed to start with https.)';
    function unsafeLinksKeptText(count) {
        const n = Number(count);
        if (!Number.isInteger(n) || n < 1) return '';
        return n === 1
            ? '1 unsafe link was kept in the converted file (javascript:, data:, vbscript:, file:, smb:, ms-msdt:, ms-officecmd:, search-ms:, a drive path or a network share), because "Remove unsafe links" was unticked.'
            : `${n} unsafe links were kept in the converted file (javascript:, data:, vbscript:, file:, smb:, ms-msdt:, ms-officecmd:, search-ms:, a drive path or a network share), because "Remove unsafe links" was unticked.`;
    }
    /** "2 javascript:, 1 network share" for the notice that says what "Remove unsafe links" removed. */
    function removedLinksBreakdown(removed) {
        return (Array.isArray(removed) ? removed : []).map((r) => `${r.count} ${r.scheme === UNC_LABEL ? 'network share' : r.scheme + ':'}`).join(', ');
    }
    /** BUG-101 (owner): http(s) images are KEPT; the user is told. The converter itself fetches nothing. */
    function internetImagesText(count) {
        const n = Number(count);
        if (!Number.isInteger(n) || n < 1) return '';
        return n === 1
            ? '1 image in this file loads from the internet when it\'s opened.'
            : `${n} images in this file load from the internet when it's opened.`;
    }
    /** FEAT-43 (owner): "Remove internet images" ticked: each http(s) picture became its alt text. INFO. */
    function internetImagesRemovedText(count) {
        const n = Number(count);
        if (!Number.isInteger(n) || n < 1) return '';
        return n === 1
            ? '1 internet image was removed; its alt text is shown instead.'
            : `${n} internet images were removed; their alt text is shown instead.`;
    }
    /** BUG-101: the scan of an HTML input could not read the page (UTF-7, too large, too long to scan): said, never silent. */
    function inputLinksUncheckedText(reason) {
        if (reason === 'charset') return 'This HTML file names a text encoding the converter does not know, so some characters may be wrong. Its links were checked as the converter read them.';
        return 'The links in this HTML file could not be checked' +
            (reason === 'utf7' ? ' (it is written in UTF-7)' : reason === 'too-large' ? ' (it is too large)' : reason === 'encoding' ? ' (its text encoding is unclear)' : '') +
            ', so unsafe links in it were not removed.';
    }
    /** Output targets that carry a picture as an external link (docx, odt) or as written (html): where "N images load from the internet" is true. */
    const INTERNET_IMAGE_TARGETS = Object.freeze(['docx', 'odt', 'html']);
    // FEAT-27: the engine's hidden-text capability is live when this release's FEATURES lists 'pdf-hidden-text' (it does since 14 Dec 2026: the owner switched the
    // WARNING on). With the entry the worker asks the import to count, reads its report and returns hiddenTextNotice / the notice; the converted file is the same
    // byte for byte either way. Covered lines are dropped only when a host also sends options.pdfImport.dropHiddenText (the website's option is behind the release
    // flag hiddenTextRemoval, OFF). options.hiddenTextNotice === false (the page's kill switch, rule 9) turns the whole path off per call. options.forceFeatures
    // (local hosts only, never decided from the document) switches it on where FEATURES lacks the entry.
    const LOCAL_OVERRIDE_HOSTS = Object.freeze(['localhost', '127.0.0.1']);
    function hiddenTextEnabled(options, host) {
        const o = options && typeof options === 'object' ? options : {};
        if (o.hiddenTextNotice === false) return false;
        if (FEATURES.includes('pdf-hidden-text')) return true;
        const h = host !== undefined ? host : (typeof location !== 'undefined' && location && typeof location.hostname === 'string' ? location.hostname : '');
        return Array.isArray(o.forceFeatures) && o.forceFeatures.includes('pdf-hidden-text') && LOCAL_OVERRIDE_HOSTS.includes(h);
    }
    // FEAT-27: text a LATER opaque shape or picture covers in a PDF input. The engine (sdext pdfimport) counts, per page, the text lines a graphic drawn after them covers (at least half of
    // the line's glyph centres) and writes {"lines":N,"dropped":D,"pages":[[page,lines],...],"undecided":[page,...]}; the worker passes it here. Not a claim of redaction analysis: it
    // says "hidden under", never "redacted". With the opt-in "Remove text hidden under shapes" (options.pdfImport.dropHiddenText) the covered lines are not emitted and the sentence says so.
    function hiddenTextPagesPhrase(pages, total) {
        const list = pages.map((p) => String(p));
        const n = Number.isInteger(total) && total >= list.length ? total : list.length;   // the report lists at most 200 pages; the total is exact
        if (n === 1) return 'page ' + list[0];
        if (n <= 5) return 'pages ' + list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1];
        const shown = Math.min(5, list.length);   // a list shorter than five with a larger total (never from the engine) still counts what it does not show
        return 'pages ' + list.slice(0, shown).join(', ') + ' and ' + (n - shown) + ' more';
    }
    /**
     * @param {object|null} report - what the engine wrote (see above); anything else gives null
     * @returns {null | {lines:number, dropped:number, pages:number[], undecidedPages:number[], text:string, notice:object}}
     */
    function hiddenTextNotice(report) {
        if (!report || typeof report !== 'object') return null;
        const lines = Number.isInteger(report.lines) ? report.lines : 0;
        if (lines < 1) return null;
        const dropped = Number.isInteger(report.dropped) && report.dropped > 0 ? Math.min(report.dropped, lines) : 0;
        const pages = [];
        for (const e of Array.isArray(report.pages) ? report.pages : []) {
            if (Array.isArray(e) && Number.isInteger(e[0]) && e[0] > 0 && !pages.includes(e[0])) pages.push(e[0]);
        }
        const undecidedPages = (Array.isArray(report.undecided) ? report.undecided : []).filter((p) => Number.isInteger(p) && p > 0);
        const pagesTotal = Number.isInteger(report.pagesTotal) && report.pagesTotal >= pages.length ? report.pagesTotal : pages.length;
        const where = pages.length ? ' on ' + hiddenTextPagesPhrase(pages, pagesTotal) : '';
        const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
        let text;
        if (dropped > 0) {
            text = `${plural(dropped, 'line')} of text hidden under shapes or pictures${where} ${dropped === 1 ? 'was' : 'were'} removed from the converted file, as you asked.`;
        } else {
            text = `This PDF has text that is hidden under shapes or pictures${where} (${plural(lines, 'line')}). It is still in the converted file: search and copy-paste will find it. ` +
                'If it was meant to be removed (for example a covered-up name), it was not.';
        }
        if (undecidedPages.length) {
            text += ` The check was cut short on ${hiddenTextPagesPhrase(undecidedPages, report.undecidedTotal)} (a very busy page), so more text may be hidden there.`;
        }
        const undecidedTotal = Number.isInteger(report.undecidedTotal) && report.undecidedTotal >= undecidedPages.length ? report.undecidedTotal : undecidedPages.length;
        return {
            lines, dropped, pages, pagesTotal, undecidedPages, undecidedTotal, text,
            notice: { id: dropped > 0 ? 'hidden-text-removed' : 'hidden-text', severity: 'warning', text, count: lines, pages, importance: 70 }
        };
    }
    /** FEAT-27: the user ASKED for hidden text to be removed and no report came back from the engine, so nothing was checked (the engine always writes one when it is asked to count, lines 0 for a clean file). Never silent. */
    function hiddenTextNotCheckedNotice() {
        const text = 'You asked for text hidden under shapes to be removed, but the check did not finish, so we cannot say whether any text was removed. Check the converted file.';
        return { id: 'hidden-text-not-checked', severity: 'warning', text, importance: 70 };
    }
    /** FEAT-27: the user TICKED "remove hidden text" and the engine saw pages whose text sits under a full-page picture (a scan): that text was neither checked nor removed. One info line, so the opt-in does not suggest everything hidden was dealt with. Without the opt-in a scan says nothing. */
    function hiddenTextScanNotice(pages) {
        const n = Number.isInteger(pages) && pages > 0 ? pages : 0;
        if (!n) return null;
        const text = `Text under full-page pictures (as on scanned pages) was not checked or removed, on ${n} ${n === 1 ? 'page' : 'pages'}.`;
        return { id: 'hidden-text-scan-not-checked', severity: 'info', text, count: n, importance: 60 };
    }
    /**
     * BUG-102: a picture the engine could not decode (a damaged PNG) is drawn as a grey box with a red cross of its own size and the
     * conversion goes on. The engine appends one line per damaged picture (its size and a checksum, so a picture decoded twice counts once)
     * to DAMAGED_PICTURES_FILE; this counts the distinct lines. Anything that is not a line of that shape is ignored.
     */
    const DAMAGED_PICTURES_FILE = '/tmp/lo_damaged_pictures';
    function countDamagedPictures(text) {
        if (typeof text !== 'string') return 0;
        const seen = new Set();
        for (const line of text.split('\n')) if (/^[0-9]{1,15}:[0-9a-f]{8}$/.test(line)) seen.add(line);
        return Math.min(seen.size, 100000);
    }
    /** BUG-102: the notice for N damaged pictures (null for none). The text is ours; nothing from the document is in it. */
    function damagedPicturesNotice(count) {
        const n = Number.isInteger(count) && count > 0 ? count : 0;
        if (!n) return null;
        const text = n === 1
            ? 'A picture in this file is damaged and could not be read. It is shown as a grey box with a red cross, in its own size.'
            : `${n} pictures in this file are damaged and could not be read. They are shown as grey boxes with red crosses, in their own sizes.`;
        return { id: 'picture-damaged', severity: 'warning', text, count: n, importance: 65 };
    }
    /**
     * BUG-110: the bridge's report of CSV/TSV values the PDF may be missing (engine path): `unwrapped=N` long columns that were not
     * wrapped, `tall_rows=N` rows taller than a page, `unfitted=1` columns never sized, `long_last=N` very long values in the last column
     * (printed over further pages, where their end can be lost). null when there is nothing to say.
     */
    const CSV_CUT_REPORT_FILE = '/tmp/lo_csv_cut';
    function parseCsvCutReport(text) {
        if (typeof text !== 'string') return null;
        const read = (name) => {
            const m = new RegExp('^' + name + '=([0-9]{1,9})$', 'm').exec(text);
            return m ? Number(m[1]) : 0;
        };
        const report = { unwrapped: read('unwrapped'), tallRows: read('tall_rows'), unfitted: read('unfitted') > 0, longLast: read('long_last'), checkFailed: read('check_failed') > 0 };
        return report.unwrapped || report.tallRows || report.unfitted || report.longLast || report.checkFailed ? report : null;
    }
    /**
     * BUG-119: how many distinct pages a page range names ("1-3,5" is 4; "1-999" is 999; pages below 1 are not pages), or
     * null when the text is not a range this can read (a backwards "5-3", an empty part). Intervals are merged, never
     * listed, so "1-999999999" costs nothing.
     */
    function pageRangeSize(range) {
        if (typeof range !== 'string' || !/^[0-9][0-9,\-]*$/.test(range)) return null;
        const iv = [];
        for (const part of range.split(',')) {
            const m = /^([0-9]+)(?:-([0-9]+))?$/.exec(part);
            if (!m) return null;
            const a = Number(m[1]), b = m[2] === undefined ? a : Number(m[2]);
            if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b < a) return null;
            if (b >= 1) iv.push([Math.max(a, 1), b]);
        }
        iv.sort((x, y) => x[0] - y[0]);
        let total = 0, end = 0;
        for (const [a, b] of iv) {
            const from = Math.max(a, end + 1);
            if (b >= from) { total += b - from + 1; end = b; }
        }
        return total;
    }

    /**
     * BUG-119: a spreadsheet page range that reaches past the last page ("1-999" on 9 pages). The engine keeps the pages that
     * exist and says nothing; this is the one warning (null when nothing was cut). `shown` is the pages written, `total` the
     * pages the same selection has without the range. The text is ours; nothing from the document is in it (the range is
     * digits, commas and hyphens only).
     */
    function printRangeClampedNotice(range, shown, total) {
        if (!Number.isInteger(shown) || !Number.isInteger(total) || total < 1 || shown < 0) return null;
        const named = pageRangeSize(range);
        if (named === null || shown >= named) return null;
        return {
            id: 'print-range-clamped', severity: 'warning', importance: 60,
            text: `The page range "${range}" goes past the end: this ${total === 1 ? 'selection has 1 page' : `selection has ${total} pages`}${total > 1 ? ` (1-${total})` : ''}. `
                + `${shown === 1 ? 'The page that exists was' : `The ${shown} pages that exist were`} converted.`
        };
    }

    /** BUG-110: the one warning for that report (null for none). The text is ours; nothing from the document is in it. */
    function csvCutNotice(report) {
        if (!report) return null;
        const parts = [];
        if (report.unfitted) parts.push('Some values may be cut off in this PDF: the columns could not be sized to their contents.');
        if (report.unwrapped) {
            parts.push('Some values may be cut off in this PDF: long values in ' +
                (report.unwrapped === 1 ? 'one column' : report.unwrapped + ' columns') + ' were not wrapped.');
        }
        if (report.tallRows) {
            parts.push(report.tallRows === 1
                ? 'One row is taller than a page, so some of its text is missing from this PDF.'
                : report.tallRows + ' rows are taller than a page, so some of their text is missing from this PDF.');
        }
        if (report.longLast) {
            parts.push(report.longLast === 1
                ? 'A long value in the last column may be missing its end in this PDF.'
                : report.longLast + ' long values in the last column may be missing their ends in this PDF.');
        }
        if (report.checkFailed) parts.push('Some values may be cut off in this PDF: the check for missing text did not finish.');
        if (!parts.length) return null;
        parts.push('Check these values against your original file.');
        return { id: 'csv-values-cut', severity: 'warning', text: parts.join(' '), importance: 75 };
    }
    /** How many links sanitizeHtmlLinks would remove from this HTML, without changing it. */
    function countUnsafeHtmlLinks(html) {
        return sanitizeHtmlLinks(html).removed.reduce((n, r) => n + r.count, 0);
    }

    // ------------------------------------------------------------------
    // FEAT-31 (owner 2026-11-20): RESULT NOTICES. One structure for everything the converter has to tell a user about a result, from the
    // worker, the driver and the page, so the website stacks them in ONE place and a host (the MCP) gets the same list.
    //
    //   notice = { id, severity: 'error' | 'warning' | 'info', text, count?, pages?, importance? }
    //     id          a stable short name ('csv-formula-cells'); with the text it decides that two notices are the same
    //     severity    error only when something FAILED; warning when the result is fine but the user should know; info otherwise
    //     text        one plain sentence for a person (it carries its own count)
    //     count       how many things it is about (cells, links, lines), for a host that wants the number
    //     pages       page numbers it is about (hidden text under shapes), for a host
    //     importance  0..100, higher first within a severity (default 50)
    //
    // The worker puts `notices: [...]` on CONVERT_DONE (additive; CONTRACT_VERSION unchanged). makeNotice validates; arrangeNotices turns
    // the notices of several files into the rows the page shows: deduplicated across files (one row, the files named), ordered by severity then
    // importance then first seen, with the summary line for a batch.
    //
    // TRUST (WAF review of #817): the text of a notice MAY CONTAIN TEXT FROM THE DOCUMENT (a web font's family name, a file name, a page value), so a host
    // treats it as UNTRUSTED data: show it as text, never as markup. makeNotice removes what can hide or reorder text on screen (C0/C1 controls, zero-width
    // and bidirectional-control characters: U+200B-200F, U+202A-202E, U+2060-2064, U+2066-2069, U+FEFF); the website renders it with textContent only.
    // An id that is not a valid id is repaired, never a reason to lose the notice: it becomes a lowercase [a-z0-9-] id cut to 64 characters, or 'notice'.
    const NOTICE_SEVERITIES = ['error', 'warning', 'info'];
    const NOTICE_TEXT_MAX = 600;
    const NOTICE_HIDDEN_CHARS = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
    /** Text for a notice or a file name in one: no hidden or bidirectional control characters, white space collapsed. */
    function cleanNoticeText(t) {
        return typeof t === 'string' ? t.replace(NOTICE_HIDDEN_CHARS, '').replace(/\s+/g, ' ').trim() : '';
    }
    function noticeId(v) {
        if (typeof v !== 'string') return 'notice';
        const s = v.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '');
        return s || 'notice';
    }
    function makeNotice(n) {
        if (!n || typeof n !== 'object') return null;
        const text = cleanNoticeText(n.text).slice(0, NOTICE_TEXT_MAX);
        if (!text) return null;
        const id = noticeId(n.id);
        const out = { id, severity: NOTICE_SEVERITIES.includes(n.severity) ? n.severity : 'info', text };
        if (Number.isInteger(n.count) && n.count >= 0) out.count = n.count;
        if (Array.isArray(n.pages)) {
            const pages = n.pages.filter((p) => Number.isInteger(p) && p > 0).slice(0, 200);
            if (pages.length) out.pages = pages;
        }
        out.importance = Number.isFinite(n.importance) ? Math.max(0, Math.min(100, Math.round(n.importance))) : 50;
        return out;
    }
    /** A list of anything -> a list of valid notices (invalid ones dropped, at most 50). */
    function normalizeNotices(list) {
        if (!Array.isArray(list)) return [];
        const out = [];
        for (const n of list) { const m = makeNotice(n); if (m) out.push(m); if (out.length >= 50) break; }
        return out;
    }
    /**
     * @param {Array<{name: string, notices: Array}>} files - the files of a result card, each with its notices
     * @returns {{rows: Array<{key, id, severity, text, count, pages, importance, files: string[]}>, summary: {files, rows, bySeverity}}}
     */
    function arrangeNotices(files) {
        const byKey = new Map();
        const filesWith = new Set();
        let order = 0;
        for (const f of Array.isArray(files) ? files : []) {
            const name = f && typeof f.name === 'string' ? cleanNoticeText(f.name) : '';
            for (const n of normalizeNotices(f && f.notices)) {
                filesWith.add(name);
                const key = n.id + '\u0000' + n.text;
                let row = byKey.get(key);
                if (!row) { row = Object.assign({ key, files: [], order: order++ }, n); byKey.set(key, row); }
                if (!row.files.includes(name)) row.files.push(name);
            }
        }
        const rank = (s) => NOTICE_SEVERITIES.indexOf(s);
        const rows = Array.from(byKey.values()).sort((a, b) => rank(a.severity) - rank(b.severity) || b.importance - a.importance || a.order - b.order);
        const bySeverity = { error: 0, warning: 0, info: 0 };
        for (const r of rows) bySeverity[r.severity]++;
        return { rows, summary: { files: filesWith.size, rows: rows.length, bySeverity } };
    }
    /** "3 files have notices" (a batch only: with one file there is nothing to summarise). */
    function noticeSummaryText(summary) {
        const n = summary && summary.files;
        return Number.isInteger(n) && n >= 2 ? `${n} files have notices` : '';
    }
    /** Which files a row is about, for its lead: "sheet.csv", "a.csv and b.csv", "a.csv, b.csv and 3 more files". */
    function noticeFilesLead(files) {
        const names = (files || []).map(cleanNoticeText).filter(Boolean);
        if (names.length === 0) return '';
        if (names.length === 1) return names[0];
        if (names.length === 2) return `${names[0]} and ${names[1]}`;
        const more = names.length - 2;
        return `${names[0]}, ${names[1]} and ${more} more file${more === 1 ? '' : 's'}`;
    }

    // ------------------------------------------------------------------
    // FEAT-29 (owner-approved 2026-11-20): CSV/TSV OUTPUT, text cells that start with = + - @ (and a tab or a carriage return).
    //
    // A spreadsheet program that opens a CSV treats a field starting with one of those characters as a FORMULA ("CSV injection": a
    // field like =HYPERLINK(...) can run). Default: the text is exactly as the engine wrote it. With the option on, such a TEXT field
    // gets a leading apostrophe (inside the quotes when the field is quoted); Excel and LibreOffice hide it, other programs show it.
    // Numbers are never touched: -5, +3, -1.5e3, -1,234.50. With the option off the count is still made, so the page can warn.
    //
    // One pass over the FINISHED CSV bytes, RFC 4180 aware (quoted fields, doubled quotes, embedded line breaks) and aware of the
    // output encoding (UTF-8 with or without a BOM, UTF-16 LE/BE by BOM or by explicit choice). No engine change. Shared through
    // ConversionProtocol so a host (the MCP: csv.escape_formulas) calls the same code as the website.
    //
    //   escapeCsvFormulas(bytes, { delimiter, encoding })  -> { data: Uint8Array, count, encoding }   (data is `bytes` itself when count is 0)
    //   countCsvFormulaCells(bytes, { delimiter, encoding }) -> number                                 (changes nothing)
    //
    // delimiter: ',' (default), '\t' (TSV), ';', '|', or an ASCII code (44, 9, 59, 124). encoding: 'utf-8' (the default; any ASCII-compatible
    // single-byte encoding is scanned the same way), 'utf-16le' or 'utf-16be'; a BOM wins over the option.
    const CSV_FORMULA_NOTICE_TAIL = ' Some spreadsheet programs treat these as formulas when the file is opened. You can add an apostrophe in front of them in Full control.';
    function csvFormulaNoticeText(count) {
        const n = Number(count);
        if (!Number.isInteger(n) || n < 1) return '';
        return (n === 1 ? '1 cell starts' : `${n} cells start`) + ' with =, +, - or @.' + CSV_FORMULA_NOTICE_TAIL;
    }
    /** After the conversion, when the option was ON: what was done (so a changed file is never a silent one). */
    function csvFormulaEscapedText(count) {
        const n = Number(count);
        if (!Number.isInteger(n) || n < 1) return '';
        return (n === 1 ? '1 cell that starts' : `${n} cells that start`) + ' with =, +, - or @ (or a tab or line break) got an apostrophe in front, so spreadsheet programs do not treat '
            + (n === 1 ? 'it' : 'them') + ' as formulas. Excel and LibreOffice hide the apostrophe; other programs show it.';
    }
    // FEAT-27 (UI part): the Full control checkbox for a PDF input (options.pdfImport.dropHiddenText). The only setting that knowingly REMOVES text.
    const HIDDEN_TEXT_OPTION_LABEL = 'Remove text hidden under shapes';
    const HIDDEN_TEXT_OPTION_HELP = 'The only setting that knowingly removes text from your document. It removes text that is covered by a shape in the PDF (for example text under a black box that was drawn over it instead of really redacting it) from the converted file. Off by default; when text is removed, the result says how much and on which pages.';
    /** The engine capability the page checks before it offers that checkbox: an engine without the module patch drops nothing, so it is not offered. */
    const HIDDEN_TEXT_FEATURE = 'pdf-hidden-text';
    const CSV_FORMULA_OPTION_LABEL = 'Add an apostrophe in front of text cells that start with = + - @ (or a tab or line break)';
    const CSV_FORMULA_OPTION_HELP = 'Excel and LibreOffice treat such a cell as a formula when the file is opened. With this on, they show your text and hide the apostrophe; other programs show the apostrophe. Numbers such as -5 are never changed. A cell that starts with a tab or a line break is treated the same way.';

    // A number is never escaped. Real engine output (measured 2026-11-20 on a built spreadsheets engine, formatLocale fr-FR, de-DE, de-CH, en-US; tests/unit/test_csv_formula_cells.js
    // holds the lines): a sign, then (optionally one currency sign) digits with thousands separators or one decimal mark, an optional exponent, an optional percent sign (a space
    // before it is allowed) and an optional currency sign or ISO code after the number ("-5,00 €", "-1 234,50 CHF"). The thousands separator is a comma, a dot, a no-break space
    // (fr-FR writes U+00A0; U+202F and U+2009 are accepted too) or an apostrophe (de-CH writes ASCII ', U+2019 is accepted too), always between groups of exactly three digits
    // (the Indian 1,23,456.78 too). Only digits, those separators, one exponent, a percent sign and a currency sign or three capital letters can occur: no operator, parenthesis,
    // quote, bar, exclamation mark or space-separated word can hide in it, so no formula (and no DDE or HYPERLINK call, which need one of those) can either.
    const CSV_NUMBER_RE = (function () {
        const cur = '[$€£¥₹₽₩₺₪¢¤]';
        const grp = '[   \'’]';
        const core = [
            '\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?',                 // 1,234.50
            '\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?',                 // 1.234,50
            '\\d{1,3}(?:' + grp + '\\d{3})+(?:[.,]\\d+)?',       // 1 234,50  1'234.50
            '\\d{1,2}(?:,\\d{2})*,\\d{3}(?:\\.\\d+)?',          // 1,23,456.78
            '\\d+(?:[.,]\\d*)?',                                 // 1234.5  1234,5  5.
            '[.,]\\d+'                                           // .5
        ].join('|');
        const sp = '[   ]?';
        return new RegExp('^[+-]' + cur + '?(?:' + core + ')(?:[eE][+-]?\\d+)?(?:' + sp + '%)?(?:' + sp + '(?:' + cur + '|[A-Z]{3}))?$');
    })();

    /**
     * FEAT-29, the ONE entry point a host calls (the page's driver and the MCP's csv.escape_formulas): never throws.
     * options: { delimiter, encoding, escape: true|false }. Returns { data, count, escaped, failed }:
     *   - escape false: counts the cells, data is `bytes` itself, escaped 0;
     *   - escape true: the escaped bytes and how many cells got an apostrophe;
     *   - failed true: the helper threw (a bad option, a bug): data is `bytes` untouched, count and escaped 0, and the host MUST tell the user
     *     (csvFormulaCheckFailedText(escape)): a safety step that did not run is never a silent one.
     */
    function csvFormulaCheck(bytes, options) {
        const o = options || {};
        try {
            if (o.escape === true) {
                const r = escapeCsvFormulas(bytes, o);
                return { data: r.count > 0 ? r.data : bytes, count: r.count, escaped: r.count, failed: false };
            }
            return { data: bytes, count: countCsvFormulaCells(bytes, o), escaped: 0, failed: false };
        } catch (e) {
            return { data: bytes, count: 0, escaped: 0, failed: true };
        }
    }
    /** The sentence when csvFormulaCheck failed (the same for the page and the MCP). */
    function csvFormulaCheckFailedText(escape) {
        return escape === true
            ? 'The apostrophes could not be added; the file was saved without them. Some spreadsheet programs treat cells that start with =, +, - or @ as formulas when the file is opened.'
            : 'The file could not be checked for cells that start with =, +, - or @. Some spreadsheet programs treat such cells as formulas when the file is opened.';
    }

    function csvFormulaDelimiter(d) {
        if (d === undefined || d === null || d === 'auto') return 0x2c;
        if (typeof d === 'number' && Number.isInteger(d) && d > 0 && d < 128) return d;
        if (typeof d === 'string') {
            if (d === 'tab' || d === '\\t') return 0x09;
            if (d.length === 1 && d.charCodeAt(0) < 128 && d !== '"' && d !== '\r' && d !== '\n') return d.charCodeAt(0);
            if (/^\d{1,3}$/.test(d)) { const c = parseInt(d, 10); if (c > 0 && c < 128) return c; }
        }
        throw new Error('INVALID_PARAM: Invalid CSV delimiter: ' + d);
    }

    function csvFormulaPrepare(input, options) {
        if (!(input instanceof Uint8Array)) {
            if (input && input.buffer instanceof ArrayBuffer && typeof input.byteLength === 'number') input = new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
            else throw new Error('INVALID_PARAM: CSV bytes expected');
        }
        const o = options || {};
        const delim = csvFormulaDelimiter(o.delimiter);
        let enc = String(o.encoding || 'utf-8').toLowerCase().replace('_', '-');
        if (enc === 'utf8') enc = 'utf-8';
        if (enc === 'utf-16') enc = 'utf-16le';
        if (enc !== 'utf-8' && enc !== 'utf-16le' && enc !== 'utf-16be') enc = 'utf-8';   // ASCII-compatible single-byte encodings scan like UTF-8
        const bom = sniffBOM(input);
        let bomLen = 0;
        if (bom === 'utf-16le' || bom === 'utf-16be') { enc = bom; bomLen = 2; }
        else if (bom === 'utf-8') { enc = 'utf-8'; bomLen = 3; }
        return { input, delim, enc, bomLen };
    }

    function countCsvFormulaCells(input, options) {
        const { input: u8, delim, enc, bomLen } = csvFormulaPrepare(input, options);
        if (enc === 'utf-8') return csvFormulaScanBytes(u8, bomLen, delim, false).count;
        const units = csvFormulaUnits16(u8, bomLen, enc === 'utf-16le');
        return csvFormulaScanBytes(units, 0, delim, false).count;
    }
    function csvFormulaUnits16(u8, from, le) {
        const n = (u8.length - from) >> 1, out = new Uint16Array(n);
        for (let k = 0; k < n; k++) { const a = u8[from + 2 * k], b = u8[from + 2 * k + 1]; out[k] = le ? (a | (b << 8)) : ((a << 8) | b); }
        return out;
    }
    // The scan's string test reads code units; for bytes that are UTF-8 a field with a non-ASCII byte is simply not a number (the euro
    // sign and the pound sign are the exception, so a UTF-8 currency sign is decoded for the number test).
    function csvFormulaScanBytes(units, start, delim, wantPositions) {
        const isBytes = units instanceof Uint8Array;
        if (!isBytes) return csvFormulaScanWith(units, start, delim, wantPositions, (a, b) => { let t = ''; for (let k = a; k < b; k++) t += String.fromCharCode(units[k]); return t; });
        return csvFormulaScanWith(units, start, delim, wantPositions, (a, b) => {
            let ascii = true; for (let k = a; k < b; k++) if (units[k] > 0x7f) { ascii = false; break; }
            if (ascii) { let t = ''; for (let k = a; k < b; k++) t += String.fromCharCode(units[k]); return t; }
            try { return new TextDecoder('utf-8', { fatal: true }).decode(units.subarray(a, b)); } catch (e) { return '\u0000'; }
        });
    }
    function csvFormulaScanWith(units, start, delim, wantPositions, textOf) {
        const n = units.length, QUOTE = 0x22, CR = 0x0d, LF = 0x0a;
        const at = wantPositions ? [] : null;
        let count = 0;
        const hit = (leader, fa, fb) => {
            if (leader === 0x3d || leader === 0x40) return true;                          // = @
            if (leader === 0x09) return delim !== 0x09;                                    // a leading tab (in a TSV a tab is the separator)
            if (leader === CR) return true;                                                // a leading carriage return (only a quoted field can start with one)
            if (leader === 0x2b || leader === 0x2d) return fb - fa > 60 || !CSV_NUMBER_RE.test(textOf(fa, fb));   // + -  unless the whole field is a number
            return false;
        };
        let i = start;
        while (i < n) {
            if (units[i] === QUOTE) {
                let j = i + 1;
                for (;;) {
                    if (j >= n) break;
                    if (units[j] === QUOTE) { if (j + 1 < n && units[j + 1] === QUOTE) { j += 2; continue; } break; }
                    j++;
                }
                if (j > i + 1 && units[i + 1] !== QUOTE && hit(units[i + 1], i + 1, j)) { count++; if (at) at.push(i + 1); }
                i = j < n ? j + 1 : n;
                while (i < n && units[i] !== delim && units[i] !== CR && units[i] !== LF) i++;
            } else {
                let j = i;
                while (j < n && units[j] !== delim && units[j] !== CR && units[j] !== LF) j++;
                if (j > i && hit(units[i], i, j)) { count++; if (at) at.push(i); }
                i = j;
            }
            if (i >= n) break;
            if (units[i] === delim) { i++; continue; }
            if (units[i] === CR) { i += (i + 1 < n && units[i + 1] === LF) ? 2 : 1; continue; }
            i++;   // LF
        }
        return { count, at };
    }

    function escapeCsvFormulas(input, options) {
        const { input: u8, delim, enc, bomLen } = csvFormulaPrepare(input, options);
        if (enc === 'utf-8') {
            const { count, at } = csvFormulaScanBytes(u8, bomLen, delim, true);
            if (count === 0) return { data: u8, count: 0, encoding: enc };
            const out = new Uint8Array(u8.length + count);
            let from = 0, w = 0;
            for (const pos of at) { out.set(u8.subarray(from, pos), w); w += pos - from; out[w++] = 0x27; from = pos; }
            out.set(u8.subarray(from), w);
            return { data: out, count, encoding: enc };
        }
        const le = enc === 'utf-16le';
        const units = csvFormulaUnits16(u8, bomLen, le);
        const { count, at } = csvFormulaScanBytes(units, 0, delim, true);
        if (count === 0) return { data: u8, count: 0, encoding: enc };
        const out = new Uint8Array(u8.length + 2 * count);
        out.set(u8.subarray(0, bomLen), 0);
        let w = bomLen, from = 0;
        const put = (cu) => { if (le) { out[w++] = cu & 0xff; out[w++] = cu >> 8; } else { out[w++] = cu >> 8; out[w++] = cu & 0xff; } };
        for (const pos of at) { for (let k = from; k < pos; k++) put(units[k]); put(0x27); from = pos; }
        for (let k = from; k < units.length; k++) put(units[k]);
        if ((u8.length - bomLen) & 1) out[w++] = u8[u8.length - 1];   // a stray odd byte is kept as it was
        return { data: out.subarray(0, w), count, encoding: enc };
    }

    // ------------------------------------------------------------------
    // BUG-12 (font half): script coverage table + content sniffing.
    //
    // The PDF text layer was always correct; what was missing was a font that
    // actually has the glyphs, so non-Latin text rendered as tofu boxes. Fonts
    // are NOT in soffice.data — they are fetched from /fonts/ at runtime and
    // written into the worker's MEMFS, so adding coverage costs 0 bytes of
    // module download. LibreOffice's fontconfig glyph fallback then engages.
    //
    // HARD CONSTRAINT: loading all 319 fonts hangs init_office() during the
    // fontconfig scan (see conversion_worker.js ESSENTIAL_FONT_FAMILIES). So
    // detection is per-script and additive: Latin-only content loads EXACTLY
    // what it loaded before (zero extra files, zero extra startup cost).
    //
    // This table is the single source of truth shared by font_resolver.js
    // (main thread) and conversion_worker.js (fallback path) so the two can
    // never drift apart.
    //
    // `files` are basenames that MUST exist in web/fonts/fonts.json.
    // An empty `files` = a script we can DETECT but cannot RENDER: the user is
    // told (no silent tofu), rather than the gap being papered over.
    //
    // AS OF 2026-07-27 NO ENTRY HAS AN EMPTY `files`. The last two gaps (Korean
    // and pictographic emoji) were closed by adding NanumGothic-Regular.ttf and
    // NotoEmoji[wght].ttf. The empty-`files` MECHANISM is deliberately kept --
    // it is how the next script gets added honestly, and it stays under test via
    // a synthetic entry (see tests/unit/test_protocol_helpers.js, "the declared-
    // gap mechanism") so the warning channel cannot rot just because nothing is
    // currently using it.
    //
    // Emoji is SPLIT into two entries, because DejaVuSans -- which is already in
    // the always-loaded essential set -- draws some of the emoji range and none
    // of the rest. See the `emoji` / `emoji-pictographic` entries below.
    //
    // RANGE PRECISION IS LOAD-BEARING. A range wider than the font's real
    // coverage does not merely waste bytes: it makes this table LIE, and both
    // gates (tests/unit/test_font_coverage.js, tests/gates/test_font_embedding.js)
    // read the table as the specification of what the PDF must embed. A range
    // wider than the script's real block does the opposite damage -- it triggers
    // a font download (and, historically, a phantom user warning) for documents
    // that contain no such script. Every range below was derived from the
    // chosen font's actual cmap, not from memory; Extended/Supplement blocks are
    // included ONLY where that font was measured to cover them.
    //
    // NOT LISTED ON PURPOSE: Hebrew, Arabic, Georgian, Armenian and Lao.
    // DejaVuSans.ttf is always loaded and already draws all five, so an entry
    // would buy nothing and cost an extra download per document. Verified by
    // cmap probe; asserted in tests/unit/test_protocol_helpers.js so nobody
    // "helpfully" adds them back.
    // ------------------------------------------------------------------
    /**
     * CJK FONT COVERAGE, MEASURED PER SHIPPED FILE.
     *
     * One table answers two questions, and it is keyed by FILE because the font
     * on disk is the only thing either answer is true of:
     *
     *   1. SUBSET FONT TIERS — ship a small font when the document's characters
     *      fit in it, the full one otherwise (selectFontTier).
     *   2. SCRIPT-FONT SUPPRESSION (NTH-12) — drop the han safety net entirely
     *      when a font we are ALREADY downloading provably draws every CJK code
     *      point the document contains (see font_resolver.js).
     *
     * WHY TIERS. Noto Serif SC is 8.49 MB raw / 5.88 MB brotli, and it is
     * fetched for any document naming SimSun — the default body face of most
     * Chinese business documents. The overwhelming majority of such documents
     * use only the GB2312 repertoire, which a 2.53 MB / 1.84 MB subset covers.
     *
     * WHY SUPPRESSION. Such a document ALSO fetches Droid Sans Fallback (1.10 MB
     * as a subset, 3.85 MB full) purely as a safety net for han. When the serif
     * face already draws every CJK character present, that net catches nothing.
     *
     * THE RULE, and it is one-directional for both uses: act on positive proof
     * only, and fail UP — to the full font, or to keeping the safety net — on any
     * doubt. Suppression additionally requires detection.complete === true (the
     * text sample was the WHOLE document, not a bounded prefix), which is the
     * same bar scriptsStillNeeded() already applies.
     *
     * WHY FAILING DOWN WOULD BE SEVERE, not cosmetic: LibreOffice picks ONE
     * covering font per run, so a single uncovered character does not fall back
     * for that character — it demotes the ENTIRE document to the sans fallback.
     * Measured 2026-07-28: ordinary GB2312 text plus the single rare hanzi 兒
     * embedded DroidSansFallback only, with no NotoSerifSC anywhere.
     *
     * WHY THE RANGES ARE WIDER THAN "HAN". The tier decision only ever needed
     * CJK Unified Ideographs, because the Latin and punctuation ranges are in
     * both tiers and can never decide it. Suppression is a different question:
     * it removes a font, so the proof has to cover every character that font was
     * the only loaded one able to draw. MEASURED 2026-07-29 against the shipped
     * cmaps — LiberationSerif-Regular.ttf and DejaVuSans.ttf draw ZERO code
     * points in every block below, including U+3002 IDEOGRAPHIC FULL STOP and
     * U+FF0C FULLWIDTH COMMA, which occur in essentially every Chinese sentence
     * and are NOT matched by the `han` script pattern. Proving only the pattern's
     * own code points would therefore have dropped the one font drawing the
     * document's punctuation. The blocks below are exactly where a CJK face is
     * load-bearing; everything outside them is covered by the Latin set that is
     * always loaded.
     *
     * THE TABLE IS GENERATED FROM EACH SHIPPED FONT'S OWN CMAP, never from a
     * parallel list of GB2312, so the two cannot drift. 29,760 code points →
     * 3,720 bytes → 4,960 base64 chars per font; 20 KB for the four fonts, 2.7 KB
     * gzipped, against a 1.10-3.85 MB download it removes.
     *
     * A FONT ABSENT FROM THIS TABLE CAN NEVER JUSTIFY A SUPPRESSION OR A SUBSET.
     * That is the fail-up direction and it is why adding an entry is the ONLY way
     * to opt a font in. Regenerate with tests/gates/test_font_tiers.js --regenerate.
     */
    const CJK_COVERAGE_RANGES = [
        [0x2E80, 0x2FE0],   // CJK Radicals Supplement, Kangxi Radicals
        [0x3000, 0x4DC0],   // CJK Symbols and Punctuation, Kana, Bopomofo, Kanbun, Ext-A
        [0x4E00, 0xA000],   // CJK Unified Ideographs
        [0xF900, 0xFB00],   // CJK Compatibility Ideographs
        [0xFE10, 0xFE20],   // Vertical Forms
        [0xFE30, 0xFE50],   // CJK Compatibility Forms
        [0xFF00, 0xFFF0]    // Halfwidth and Fullwidth Forms
    ];
    const CJK_COVERAGE = {
        'NotoSerifTC-Regular.ttf':
            '////+/////////////8PAP//////////////////////////////////PwD///////////7///////////9//v///////////////+D///////7//////+//////f///////D/////8PAP//////f////////////////////////////////////////////+///////////////////////////////////wAAAAAAACAAARQAABAACGQAAEgAIIAAEAIBAIBQAAAIQAAAAAAAAEAAAAoCAiCFARAAgAEiIACAokREKAAADkgAAgAFKCAgQoBDAIACAAAEAgAABCAUIxK6AVggZgAgAAolABAsMA0ECQAAAASAAAAAAIAAAQAAQgAAQAAAAAQJAIAAAgEgQAEAAAAACAAgAAAAAAABAAAACBASAAAAAAQAARAAgAAEgAAgAAAIAAABAQYEChIAAAEAAAAQJBAASUoAgAEABhAAAAiEUMAAAAAAAIAAAAgAIAAAAEABACUIAEAAAgQIAAIEAAABAQAGGAEAYAICAABQFACAIAAQHAAAICIBAAAAAAAAEAAAAAAAAAgAAAAAAAAAKEIQAIgAAAAADCAAAAQIQFACgASGICAghQIAICAQgMAyCAiACZgwQAAAAAAAAAAJASAAAAAQAAAAAAAAJwKBhBTDTIYaGZTRQAAAAAAAAAAACAMIAAAQAAAIAAAAAAABAYAQICAABhACACAAAAACIACIACSEAgAAAAAAAAEQiAABAIEAAAAFHEIAAAAABgAAAAAAgFAAkAIAAQAAAAQAEIQACACgAAIAAAIACAAAAAEAAAABBEAEABAQAAQAIBIAAAAAAAAQGAAEAAAACAAAAAAAAABAAAAAAIAEAAAABAIAAIIAIAUABgAIACAgAAAAAAAAAAAABACAAoAFAIEgKUAA4BIeEAAYCkAogEBIqAgAJhEGJIABIAAAAEAACAAAAAAEAAYAAEiAoAAAAAAAAAAACAAAAAQBAAAAAkAACACAAQAAAKAAAAAIAQAAQAAQwAAAAAAAEAAAAAFAAAAAAAAgAAAgEAABCAAAAACAAAAAACAAAAIAAAAACABgAAAAAAEgACAIBEAAAkAgpCFQIAAKACAEBAAAAgAAggAAAAAAAICgAAAAAIAAIBAAIAAAAAAAAAAAAAAAQAAQABABAAACABAAAIAAAAECARCAAAAAAAAAgAVIAEDJIAAAAGABAAAAAAAAAJBAAAAAAARIgQCACAAggCgiAAAAEECBAAAgAAAGIAAAgAIBAAAAEAAAAAAAAADAAAACAhAAAAAAm/9z11b9z7us60z/AAYIwf97Ps9/ecie32/w9zpP/6k/778nBLPd/+77//+f3v3//6/3fQTJ/a6//9v/M9D/Z+n7/t/v/7sY6//q/X///SSveXd/TPD//fbv+67793v7/3+/lXduv7/7O/b+r3/yE8Wn/lW1Xf9z+P+f+Rcge3fvX8/w80f/Hdr+9P4H/7y/n7/bj1t/IFqvMu/rX4q732Lv57aftJ/7v3ee9Nvyv/sUxNz39X9VCi4/149//+9Z2v9f//v///vv/RAA/7///ff5/1X//9////tBRP/vjr3+/59F6P3/2/vv7/B+Du763/8/t/5/P57//////tfn/nfz//iv9v3vb/edZ3//39///q338v3+8m8/2uy37IOunz98/Q33Hejv/peI1q///A29uf+/RHj/3tm18P/y/3//fxV7//f/r5H/vv88u37+789f9+vfa/zmy3//nZsd/vz09ra1/pZRsce7Fad+//s/5t3n/9H///v/X397////D77u37t+6HP/N////3+D/17d//733v//3//q/39//e+uu/vu+/0V8fv9+718e/+9v9vt//x1+YP/fP/L/99vhbr/f9Q9FYvf8/97c733Gl9ovz/2///rBcbf/88g9/O7w/j37/3T//fvX+dKrJuX//dvvPaX//c3z6r26edJv+JcXvavP2vYYT/9uPvP/33/3b/kHv19/2P2f///79Pe37b9vK38Y+sdef/Tc76+3/vvH8fb8//m/j+y9+s77bqtAf7/fv//vgr/Pj3v/P+lwPt39fzdAf//+/+6/98D///7/32/jdvV6Pf/ff//3f92j35/v5b//9fvv0nF/W/n/5t3d46/ft3mz38fX3/h3/7/1/8hUP97+/7//58g+P//j/t7AQD//n////MnsPvnv7//1/u//wNi///v///vf1vA/v3d//397wtoH//j+/+/pL/v9336X/i/7t0v/7+f/dv2+/t//v3raqf69/y9/J//G/f6t93t+3743+xv8z+8/f8/8f/pfwa+v47+/93ff/F/96cX7//v0f9Ef9l739M///3r7316//D76/aH/P///vq/txHQ/49//9///P7/1x8g3f1n7/5///97ICDo9vv/n9+53/9/Ivp///Xb3/8///+/DyCU/ft/3/7/////D21k+9/////6X/57AvZ73v//v/r/6zs8//v7/+//r1LEv/b//v/5/m/svxv/o91LHz2Pz2crsf7/7n/32v+k1M9f9/LL/ezttPu/3V3fnY3/f7t7v/vd/+9P/rX/4+9/7///fb8E/N////7//q//L4L//8fv9f///wdAgN//9/f/////BTDcvv/1v///f///fj2EIL///3//++7////L3hNA693//8z/////fz8E+/b////81//+//8bwP/93/7d//d//eD//3//3/84/9/71937/vL/35+/338/9/3/3/P3fs5+h/v6u3/x/f/3F4D7/3V+if5v239M//7f9/9f/33319f/v7e/9//Pd7/3eXf77/b57vx/Ye/Xn+3/z9bd+/f7/+3+9zWkf37Xl18P2P+Xnc977H//3z/3h+/n3//9/9/88fc//N/9//1//+/4//8/9v5///+X/////r//f/bvP7X/+6/372+d+f//U/fpvfn/92b/v+/F/Tq+/fzF59n8N2e8DH//v/23/9+g//+Pv3v+/7M/Pc3z35f39n//1s9tfnLsse18d1z++va/X7rfL+79q/5/+fx03+//hP+/+6r/r73//rz+uX/t859/bPMf8e//vzO8fx9wdf8D3vvz+se/v19fuv+/7b/3v/52Up96+v9+//ef//+/Lx/2z+3/v/d/3+9z/3fx3X7SDX19v99F/Yf++X/Qnad7d+/7n//DDd//3b+PCr/97sD+c98f7/3/Pwv9/3cB//L/CbT99z8f8LZD894x//8fn//v/if67z+p+7032775/j3/e3f20e7RPv+sf//2xfX/e/////8n22///+R//c7vD757+/7w3/+///f+nf/71/9+iP///L/u////E//fr//9/8f9/p8QEAAEgIAAgAAAAABAAAAAAADA57v/P/nrf+//6P/+fP/z//+v/rf47/+////59/tz1/v6yIVXfd6Q7+P1nm2/ru72Nfz38397sn9/71f0776+l2bc/X9e9/rft92/qP/tX//+/7en7//33N+3P3f9Z7/897XK/99++/b/uewf7///+/8dhP/b//3///87wH/1v/6/v//fAEyA+P3q//9//d8B4v//+vu//3//+v5fGVv6///9f/////v/51Xh3/+f/1f/9/7fTLbf3//9///3+/8baf9//u///+tf///7/9+H++f/6+f3f//X//e+29//937f7Xl92r7/n17gfP93v6f///8b2/9cv+BP/38uX/93v91P8P/////7L/673/08/v//f1/e///9/N5/v/u7///v+3/97G6/7/fyn/vv/5dd9ven/vX/wtn//+de/8f+/u953rrf/3/+3t7vj/r5/vbE9kMAfL7/O9/dndXv+aw+U/9z9/dLz3v/3v64f1f7n1X//bv+/9ft/9/3/f///f3r/u////ftv5Hvf9193wEAAEAAAAAABAAAAAAAAAAAAID67v/ztHa/7y93tr//v7/9/7+1/v7/f79//b//OwAAAAAAAAAA0PvdLzf2f5rr//zW7/n7v9/fH/T/5v///2979/f/+f7/t/5d93//5fs/RTYN/p799/v23+9v//959v3b/+///99AAAAAAAiY6eH/33b+/wR/bfH/f7n3/h/g/vHW/n97n/v9//+ts8vvxX/puk3wvz+/P/7/69f/3/9/z/v/79e/1/0X//5P/q///37/+vu3/H/65//3/1f6bf/3c///7f/4xf////o//1/+3v//v+v7/9//3/t97///exP///ff/3/7f//39///97+p3f3//99R+//b//8r8f/v//2/t2m9///7LwAAgAQAAAAKAAAQAABAAAAAAAAAIAAAgAAAAAAAgL1t+9/b/3/n/uk/f9w/ARAAAAAAcB/1D78//Fv5Hr7/efvv/lu+V1u7/3/8/y6H96/960/7/993598P5v1Hd9/9v++Q/3993u//+/3za2Bv7//1//nb670L+v/P+/2fPwAAAAAAAPPe/99fANjvvnZ2rVf/37L/r/+vf//7DgAAAAAAwHv6/T8/vvr/v/928//+/nP+//73/3/3/d/9HwAAAIAAAACp3//HpP+Rz/je/n7/98e9777ef/13j9OT8/zv6a/sd+1ho9uH+H73P5Oh5H+9uHu7/v7z//3jzWG+HwAAAAAAAAAAAAAAAOAm/r79E/Xrb+Pb6z/e3/+D/7/7/x/d//+//v+/////fvv9///+v/8AAAAAAAAAAAAAIL7/f///9//z+N/xe/316f//x8ftX/3//2v///3//973zwBg95P1/w8AgA8BAAAAAADuLKAkACCCBoglBECkAUxDQUQg2CAAICxgAQBxkQIwpOQ1AAAAADgEAAoAYAAAAAAAAAAAAAAAAAAAAAAAAAAA/wP//////v/////////////////////////+//9//Pz8HH9/',
        'NotoSerifSC-Regular.ttf':
            '////+/////////////8PAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD///////////7///////////9//v///////////////wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/wMAAAAA/v/////////////////////////+//9//Pz8HH9/',
        'NotoSerifSC-GB2312.ttf':
            '////+/////////////8PAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD///////////7///////////9//v///////////////wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAi397f7Q9Ve+o+13zQwILQED7Po33eyyM/2764zod7agC5oPP9YxVNUjgq/+5klnYGKuSKOnXIIA4xIP1SucKRQCwFJdidwBUiNEgFCAQwMghIQAAqBMEDACAQATAcCgIwAgEAAIAAIB7K3IUJHn7Oycz5Bo1mO840ZoCKBOoab/PZcYvEWvJrw80U1CihgSgBgEJ6A8/DsCICkWBEAABxmGh4SZLRADOqsfu1N/Ku4V0OiClbENAiAY/0ot5/+87Wvfv6Mv7NltJDf0bVAHuOVXYdS7Yvxqp1/O/9uBnDLTCghMIndSL0FoGYRDydOBZn48Ss4AAqmowMl6wep2sYAPTAMmYMFaKAHCQExQfQhhgwAgACICAEAAEkOwXKDPmWAcAkAj3CU6F9IP8U6/IGHwYDAjfahQBDMg0pxGgECfFKCJCEwQhABAwEkEgGABAKwIMxgADABAiACIAEFhJApSgcJaw7pIXlsvyBSUAWCPeJcxCOM8ESkAMnzUoEQCK+hMKkSkCVhBBBiAEhATwhAAABAwABCxBBhJUEUsKAgAAAsAAAACUAAEAu798Fisku5uof38MeeP0EA3gMkEBn1KGcjW0EBL/J88jQmvAAoYGMdMfDDqqoRIIBAJyJQEIzEBQSNBiEGCAHAApAJoQAAQAACIAAIAAICAAaObLnmBukXM/wGCCOTQQMEgGAFy90Yz71uEg6EMABk4IAAXQxB+NqonhpgIWAQDtIVY2ixq3H6UTAmWgMHiyxyOTbCLpf+R0OuOPIJgOKCUmnL9JvxgyVKxJuRYZYAwitcH7WQZD4yCE2QgAgABVIiCEAaEAAEgQIIATgEAEDRYAQAAggED95402VJjgi3seCcj+SdIRBu6NNxkiuvR33Z/s89rwhkNC7D+NBCZs+iHAjmLCDIXXRQGtd5lVUOJFQAsmVKEnmBlYQzQQpPIFFEGAIgAHtABmQhByoRUlYIVBVAAAAAECBAEgyHDLIJNiakwYlQCAGIuasqoBMnrYxADl88METdQ4oqGhclAKmPyEUsHRRJQQwiCAQRBCAAAAOkACndIBL7GoQL0yJE3TS9Ajp63Qkgqhdayt6QEagB93JZIboKHfyiACBoxzf1c7AP8L0ABqgIgAxKEpAAUqJAUJQCMWImgFgBEgEaIEAJBkSUiCE9UjMBmAKZIIAlQRiAEgBKAABICBAoUiYJAAAQsiAAISEUCDAAEaAAAAAAAAAAAAAAAAAACfAIRGyBIAAvwEABreLkwMAgS4gCao/AoCjCgi4KB7j9bHNSHHBrH4EwdVYm6TGYr6bg77MBb5SC/N632SWIROoEwueurtHlZJxpARJFM66NvPJIHxGEJjU1iKGiB00yQ7qhQFGGBYiQBIAMBoggGRpITWLIaIusR3AxACRII4ABGuSkDAKABRRGAUFRBzABCCAEgCBQIGQAPAAAAAAAIMCAAgAgCQAEAAuGHRIUZ0MgD4ijsPBQCL0LuAIgAGaQdAgEMAIFQAUNBBDCUQhBCDAREoAghAMAChQAACQAAAIAAV46uAMUSqxsIkxhOsBIAAsNEDHmGFQgPznx0KROh4Jl6SwwAghQABsABAkEpCiATKjQwFpwNCoSIEAGiGAQxkVXkQAgCg3gAgwUCLSAFQgAMABAAABFBdwNCAEKAKlyC7r00h2RAeYAQUg0iI1qY72D9zvCd0SdwNE5IrFKGLdS450QkwUFAIiABp1ElKAhBAFoBk5deJIMAWU5IrAIZFo+AViwADDG4ZAOIxcAaApRYpqAAggBisekjhBzLWtegykV+hUOUgAHyAEIByip2qAB9CIg4xAgARlAQiAAhAEAAQXEMDyPyloYAFM4QABIAACG5LKiaB2KoBKU1okEQJAIi6QACCAAAA0YdbIeaxYTEIgAAIQMJpoACmWI0ySnFdClWgmlctBUCmSiEgsTDGPxIBwhAKJmJEglCAmECAwAQAgQMgAAAAABg4AAKm8TREDnKiNeCSAYEACQAEAACFiAAAAAAAAABAgAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAAAAiCAAAAAAAAAAQAAIj/v+/n//+//+/v//3/+/6///9/BTQAs4UGRxZCAlQQ5JKABbMiVDCBY0ILGHs49RPlB+qpTDwUBQAGAoDZGki9N+6W9F9wwH6yv181ROZfRQCQRkFAHTsGoWIT/gWFAjlIBQgMTxQAAIg0GFh3MBXYDr37S5CKAIUAwR3mFO2Gs3L/m2OS/b7Ze4iSCv7TshyAuXoXyYIX3Pv/gDlgQgxZAQ/fN6OUULEjBgcjWvgCMfABAjFAAIIeCjpqBYRbgBICgBSnEiZLoGkQAZAAEIqEAhiAPwgHQEIQARROsIAAGBDFgQICgikQEAIAiCAAQgCAAgARAOATRARYAv4HPCgwmJdzBNHOE8sQYh9DjSesVS5CksiAU4gCOUBReCwpiIAAuSgkQQwOCCFEAEIIBGgIBgAEEjEwkAI+W4XgNilEEBQoghBmQjSDPAEbUwQEDQ4iDFEAEgAAwEAAAIhKAAAAAAAAAPbfR1RoiAgAgQAAAAAAAEAAAQAAAAAAAgAGCAAAAAAAAAAAAAAAAACAAAAAQAAAAAAAAABAEAAAAAAAAP/v/fd///7///v////9/7////8AwhIgBAYMCAckFhABAAAAAAAAAAAAAAAAAAAA4P7//////3l/3yj5ADIMEoAIADrVWNjC7BidqC8glhDgDNYiJpcPBgJAslWQooARUACYBAQAQAAAAAAAAAAAAAAAAAAAAAAAAMD7///+7/vfCAtDYrZBO/t0b4kjf67X7EfgYFmWoI8JLGEwoA0JqipO1HtPssSLOMapEGEUAABCDIACAkj+hWQ+1vfjoDoHDAzkMASA9gIQAAAAAAAAAAAAAAAAAAAAAAAAEAAAQAAAAEAAAAABAAAAAAAAAAAAAAAAAEAAAAAAAAQAAACAAAAAAAAAAARAAAAAAAAAAAAAAAAAQAAAAAAACAAA4P+9/v////9/f+f7v///9////+9+//ff9/bf+/6/T4AAAAAAAAAAAAAAAAAA7/9/f//3tgZEfrj1OzGIlhf0AGCpkROAAEly8/IkAAGHyELT40hQACQFQwAATEonAlgQICgWAQmoFAAAAAAAwD5oAAAAAAAAAAAAAAAAAAAA4P//t9v99wAAAABALseAAQAAACABAABAAAAAADAAqP/3tPOt/wMgAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA8Pv/953P/b8BwxUnGAqBQqgACgiBCIAIgAQYvqMSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAkOZpN9z/a/89+Pz58wQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIBvv+7n/t+iXdg/C8CECQygQAAQaRDiErmlhgBaAGiJAgWQgGoQAAMAAAAAgPkfAI4BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/wMAAAAA/v/////////////////////////+//9//Pz8HH9/',
        'DroidSansFallbackFull.ttf':
            'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADv/P/z/gMAAP7///////////8ffv////////////9/eOD/////A/7/////////////fwAAAAAAAAAAAAAAAAAAAAAAAP8DBgIAAAAAAAAAgAAAAAD4AQAAAAAAAAAAAAAIIBABzAhACAAmggAAAAB4H///////////5285AAAAAP///////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////z8A//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////8/AAAAAAAAAAAAAAD/////////////////////////////////////////////////PwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/wP7/3/+/v////////////9//v////////8AAAAAAAAAAH8A',
        'DroidSansFallback-GB2312.ttf':
            'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADv/P/z/gMAAP7///////////8ffv////////////9/eOD/////A/7/////////////fwAAAAAAAAAAAAAAAAAAAAAAAP8DBgIAAAAAAAAAgAAAAAD4AQAAAAAAAAAAAAAIIBABzAhACAAmggAAAAB4H///////////5285AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAi397f7Q9Ve+o+13zQwILQED7Po33eyyM/2764zod7agC5oPP9YxVNUjgq/+5klnYGKuSKOnXIIA4xIP1SucKRQCwFJdidwBUiNEgFCAQwMghIQAAqBMEDACAQATAcCgIwAgEAAIAAIB7K3IUJHn7Oycz5Bo1mO840ZoCKBOoab/PZcYvEWvJrw80U1CihgSgBgEJ6A8/DsCICkWBEAABxmGh4SZLRADOqsfu1N/Ku4V0OiClbENAiAY/0ot5/+87Wvfv6Mv7NltJDf0bVAHuOVXYdS7Yvxqp1/O/9uBnDLTCghMIndSL0FoGYRDydOBZn48Ss4AAqmowMl6wep2sYAPTAMmYMFaKAHCQExQfQhhgwAgACICAEAAEkOwXKDPmWAcAkAj3CU6F9IP8U6/IGHwYDAjfahQBDMg0pxGgECfFKCJCEwQhABAwEkEgGABAKwIMxgADABAiACIAEFhJApSgcJaw7pIXlsvyBSUAWCPeJcxCOM8ESkAMnzUoEQCK+hMKkSkCVhBBBiAEhATwhAAABAwABCxBBhJUEUsKAgAAAsAAAACUAAEAu798Fisku5uof38MeeP0EA3gMkEBn1KGcjW0EBL/J88jQmvAAoYGMdMfDDqqoRIIBAJyJQEIzEBQSNBiEGCAHAApAJoQAAQAACIAAIAAICAAaObLnmBukXM/wGCCOTQQMEgGAFy90Yz71uEg6EMABk4IAAXQxB+NqonhpgIWAQDtIVY2ixq3H6UTAmWgMHiyxyOTbCLpf+R0OuOPIJgOKCUmnL9JvxgyVKxJuRYZYAwitcH7WQZD4yCE2QgAgABVIiCEAaEAAEgQIIATgEAEDRYAQAAggED95402VJjgi3seCcj+SdIRBu6NNxkiuvR33Z/s89rwhkNC7D+NBCZs+iHAjmLCDIXXRQGtd5lVUOJFQAsmVKEnmBlYQzQQpPIFFEGAIgAHtABmQhByoRUlYIVBVAAAAAECBAEgyHDLIJNiakwYlQCAGIuasqoBMnrYxADl88METdQ4oqGhclAKmPyEUsHRRJQQwiCAQRBCAAAAOkACndIBL7GoQL0yJE3TS9Ajp63Qkgqhdayt6QEagB93JZIboKHfyiACBoxzf1c7AP8L0ABqgIgAxKEpAAUqJAUJQCMWImgFgBEgEaIEAJBkSUiCE9UjMBmAKZIIAlQRiAEgBKAABICBAoUiYJAAAQsiAAISEUCDAAEaAAAAAAAAAAAAAAAAAACfAIRGyBIAAvwEABreLkwMAgS4gCao/AoCjCgi4KB7j9bHNSHHBrH4EwdVYm6TGYr6bg77MBb5SC/N632SWIROoEwueurtHlZJxpARJFM66NvPJIHxGEJjU1iKGiB00yQ7qhQFGGBYiQBIAMBoggGRpITWLIaIusR3AxACRII4ABGuSkDAKABRRGAUFRBzABCCAEgCBQIGQAPAAAAAAAIMCAAgAgCQAEAAuGHRIUZ0MgD4ijsPBQCL0LuAIgAGaQdAgEMAIFQAUNBBDCUQhBCDAREoAghAMAChQAACQAAAIAAV46uAMUSqxsIkxhOsBIAAsNEDHmGFQgPznx0KROh4Jl6SwwAghQABsABAkEpCiATKjQwFpwNCoSIEAGiGAQxkVXkQAgCg3gAgwUCLSAFQgAMABAAABFBdwNCAEKAKlyC7r00h2RAeYAQUg0iI1qY72D9zvCd0SdwNE5IrFKGLdS450QkwUFAIiABp1ElKAhBAFoBk5deJIMAWU5IrAIZFo+AViwADDG4ZAOIxcAaApRYpqAAggBisekjhBzLWtegykV+hUOUgAHyAEIByip2qAB9CIg4xAgARlAQiAAhAEAAQXEMDyPyloYAFM4QABIAACG5LKiaB2KoBKU1okEQJAIi6QACCAAAA0YdbIeaxYTEIgAAIQMJpoACmWI0ySnFdClWgmlctBUCmSiEgsTDGPxIBwhAKJmJEglCAmECAwAQAgQMgAAAAABg4AAKm8TREDnKiNeCSAYEACQAEAACFiAAAAAAAAABAgAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAAAAiCAAAAAAAAAAQAAIj/v+/n//+//+/v//3/+/6///9/BTQAs4UGRxZCAlQQ5JKABbMiVDCBY0ILGHs49RPlB+qpTDwUBQAGAoDZGki9N+6W9F9wwH6yv181ROZfRQCQRkFAHTsGoWIT/gWFAjlIBQgMTxQAAIg0GFh3MBXYDr37S5CKAIUAwR3mFO2Gs3L/m2OS/b7Ze4iSCv7TshyAuXoXyYIX3Pv/gDlgQgxZAQ/fN6OUULEjBgcjWvgCMfABAjFAAIIeCjpqBYRbgBICgBSnEiZLoGkQAZAAEIqEAhiAPwgHQEIQARROsIAAGBDFgQICgikQEAIAiCAAQgCAAgARAOATRARYAv4HPCgwmJdzBNHOE8sQYh9DjSesVS5CksiAU4gCOUBReCwpiIAAuSgkQQwOCCFEAEIIBGgIBgAEEjEwkAI+W4XgNilEEBQoghBmQjSDPAEbUwQEDQ4iDFEAEgAAwEAAAIhKAAAAAAAAAPbfR1RoiAgAgQAAAAAAAEAAAQAAAAAAAgAGCAAAAAAAAAAAAAAAAACAAAAAQAAAAAAAAABAEAAAAAAAAP/v/fd///7///v////9/7////8AwhIgBAYMCAckFhABAAAAAAAAAAAAAAAAAAAA4P7//////3l/3yj5ADIMEoAIADrVWNjC7BidqC8glhDgDNYiJpcPBgJAslWQooARUACYBAQAQAAAAAAAAAAAAAAAAAAAAAAAAMD7///+7/vfCAtDYrZBO/t0b4kjf67X7EfgYFmWoI8JLGEwoA0JqipO1HtPssSLOMapEGEUAABCDIACAkj+hWQ+1vfjoDoHDAzkMASA9gIQAAAAAAAAAAAAAAAAAAAAAAAAEAAAQAAAAEAAAAABAAAAAAAAAAAAAAAAAEAAAAAAAAQAAACAAAAAAAAAAARAAAAAAAAAAAAAAAAAQAAAAAAACAAA4P+9/v////9/f+f7v///9////+9+//ff9/bf+/6/T4AAAAAAAAAAAAAAAAAA7/9/f//3tgZEfrj1OzGIlhf0AGCpkROAAEly8/IkAAGHyELT40hQACQFQwAATEonAlgQICgWAQmoFAAAAAAAwD5oAAAAAAAAAAAAAAAAAAAA4P//t9v99wAAAABALseAAQAAACABAABAAAAAADAAqP/3tPOt/wMgAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA8Pv/953P/b8BwxUnGAqBQqgACgiBCIAIgAQYvqMSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAkOZpN9z/a/89+Pz58wQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIBvv+7n/t+iXdg/C8CECQygQAAQaRDiErmlhgBaAGiJAgWQgGoQAAMAAAAAgPkfAI4BAAAAAAAAAAAAAAD/////////////////////////////////////////////////PwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/wP7/3/+/v////////////9//v////////8AAAAAAAAAAH8A'
    };


    let _cjkBits = null;
    function cjkBits(file) {
        if (!_cjkBits) _cjkBits = {};
        if (_cjkBits[file]) return _cjkBits[file];
        const b64 = CJK_COVERAGE[file];
        if (!b64) return null;
        let bin;
        if (typeof atob === 'function') bin = atob(b64);
        else bin = Buffer.from(b64, 'base64').toString('binary');
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        _cjkBits[file] = out;
        return out;
    }

    /**
     * Bit position of `cp` in the packed coverage bitmap, or -1 when the code
     * point is outside every covered block.
     *
     * -1 is NOT "not covered" in the sense of a zero bit — it is "this table has
     * nothing to say", and every caller must treat it the same way: as a failure
     * to prove. Both meanings select the safe answer, so they are collapsed here.
     */
    function cjkBitIndex(cp) {
        let base = 0;
        for (let r = 0; r < CJK_COVERAGE_RANGES.length; r++) {
            const lo = CJK_COVERAGE_RANGES[r][0], hi = CJK_COVERAGE_RANGES[r][1];
            if (cp >= lo && cp < hi) return base + (cp - lo);
            base += hi - lo;
        }
        return -1;
    }

    /**
     * The CJK coverage of one shipped font file, as a Set-like `{has(cp)}`.
     *
     * Shaped as a Set so it can be handed straight to FontResolver's
     * scriptsStillNeeded(), which already takes exactly this contract for the
     * coverage of fonts a DOCUMENT EMBEDS (NTH-07). Feeding it the coverage of a
     * font we are about to DOWNLOAD is the whole of NTH-12, and reusing the
     * proven predicate is the point.
     *
     * @param {string} file registry file name, e.g. 'NotoSerifSC-GB2312.ttf'
     * @returns {{has:(cp:number)=>boolean}|null} null when the font has no
     *   measured table — which callers must read as "can prove nothing".
     */
    function cjkCoverageOf(file) {
        const bits = cjkBits(file);
        if (!bits) return null;
        return {
            has: (cp) => {
                if (typeof cp !== 'number' || !Number.isFinite(cp)) return false;
                const i = cjkBitIndex(cp);
                return i >= 0 && !!(bits[i >> 3] & (1 << (i & 7)));
            }
        };
    }

    /**
     * Does the shipped font `file` cover every one of `codePoints`?
     *
     * Returns FALSE for an unmeasured font, an empty/absent code-point list, or
     * any code point outside the covered blocks — all of which mean "cannot
     * prove it fits". There is deliberately no way to get a true out of missing
     * information: the callers spend that false on the full font, or on keeping
     * a script font they might not have needed, and both are recoverable. A
     * wrong true is silent tofu or a silently demoted typeface.
     *
     * @param {number[]} codePoints CJK code points actually seen in the document
     * @param {string} file registry file name
     * @returns {boolean} true only when every code point is provably covered
     */
    function fontCoversAllCJK(codePoints, file) {
        const cov = cjkCoverageOf(file);
        if (!cov) return false;
        if (!Array.isArray(codePoints) || codePoints.length === 0) return false;
        for (const cp of codePoints) {
            if (!cov.has(cp)) return false;
        }
        return true;
    }

    /**
     * Every distinct code point of `text` that falls inside the CJK coverage
     * blocks, sorted.
     *
     * This is DELIBERATELY WIDER than scriptCodePoints(text, ['han']). The han
     * script PATTERN exists to decide whether to ADD a font; this set exists to
     * decide whether one may be REMOVED, and the second question has to account
     * for every character the removed font was the only loaded one able to draw.
     * U+3002 。 and U+FF0C ，— which no Latin fallback we ship covers — are not in
     * the han pattern but are in almost every Chinese sentence.
     *
     * @param {string} text decoded document text
     * @returns {number[]}
     */

    // =====================================================================
    // FG-186: LIST LABELS THE LAYOUT GENERATES.
    //
    // A list numbered 甲 乙 丙 … (or 一 二 三, ア イ ウ, 가 나 다, ０１２ …) has
    // those characters nowhere in the document's text: LibreOffice generates
    // them from the numbering format at layout time. Script detection reads the
    // text, saw no CJK, mounted no CJK face, and the labels drew as boxes
    // (cjklist30.docx). These tables say which characters each format can
    // generate, so the caller can add them to the text sample: han detection,
    // the CJK census and the coverage proofs then see them like any other text.
    //
    // Each set is the format's whole repertoire, taken from LibreOffice
    // (i18npool/inc/bullet.h tables; nativenumber/data/numberchar.h digits and
    // multipliers for the NatNum mode each type uses, defaultnumberingprovider
    // .cxx; the Korean legal words). A superset is safe: it can only make a
    // coverage proof harder, never drop a face a label needs.
    // =====================================================================
    const LIST_LABEL_CHARS = {
        tianGan: '甲乙丙丁戊己庚辛壬癸',
        diZi: '子丑寅卯辰巳午未申酉戌亥',
        aiuFull: 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン',
        aiuHalf: 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜｦﾝ',
        irohaFull: 'イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセスン',
        irohaHalf: 'ｲﾛﾊﾆﾎﾍﾄﾁﾘﾇﾙｦﾜｶﾖﾀﾚｿﾂﾈﾅﾗﾑｳヰﾉｵｸﾔﾏｹﾌｺｴﾃｱｻｷﾕﾒﾐｼヱﾋﾓｾｽﾝ',
        circled: '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳㉑㉒㉓㉔㉕㉖㉗㉘㉙㉚㉛㉜㉝㉞㉟㊱㊲㊳㊴㊵㊶㊷㊸㊹㊺㊻㊼㊽㊾㊿',
        hangulJamo: 'ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ',
        hangulSyllable: '가나다라마바사아자차카타파하',
        fullwidthDigits: '０１２３４５６７８９',
        // NatNum digit rows and the multipliers used with them.
        zhLower: '零〇一二三四五六七八九京兆亿万千百十',          // NUMBER_LOWER_ZH (NatNum12, zh; libnumbertext zh.sor emits 零)
        zhUpper: '零壹贰叁肆伍陆柒捌玖京兆亿万仟佰拾',            // NUMBER_UPPER_ZH (NatNum5, zh)
        zhTwUpper: '零壹貳參肆伍陸柒捌玖京兆億萬仟佰拾',          // NUMBER_UPPER_ZH_TW (NatNum5, zh-TW)
        jaTraditional: '零壱弐参四伍六七八九〇一二三京兆億萬万阡佰拾千百十', // NUMBER_TRADITIONAL_JA (NatNum8, ja)
        koHanja: '零一二三四五六七八九壹貳參伍京兆億萬千百十阡拾', // NUMBER_DIGITAL2_KO, NUMBER_UPPER_KO
        koHangul: '영일이삼사오육칠팔구조억만천백십',              // NUMBER_HANGUL_KO, NUMBER_DIGITAL_KO (NatNum11/9)
        // NUMBER_LEGAL_KO: the words for 1-99, and NatNum11 Hangul numerals from 100.
        koLegalWords: '곱나넷다덟둘든른마물서섯셋순쉰스아여열예일하홉흔영일이삼사오육칠팔구조억만천백십'
    };

    // DOCX w:numFmt -> the sets it can generate (writerfilter ConversionHelper
    // ::ConvertNumberingType). Formats LibreOffice maps to a Latin type are absent.
    const DOCX_NUMFMT_LABELS = {
        ideographTraditional: ['tianGan'],
        ideographZodiac: ['diZi'],
        aiueo: ['aiuHalf'], aiueoFullWidth: ['aiuFull'],
        iroha: ['irohaHalf'], irohaFullWidth: ['irohaFull'],
        decimalEnclosedCircle: ['circled'], decimalEnclosedCircleChinese: ['circled'],
        ideographEnclosedCircle: ['circled'],
        ganada: ['hangulSyllable'], chosung: ['hangulJamo'],
        koreanLegal: ['koLegalWords'],
        koreanDigital: ['koHangul'], koreanCounting: ['koHangul'], koreanDigital2: ['koHanja'],
        ideographLegalTraditional: ['zhTwUpper'],
        japaneseLegal: ['jaTraditional'],
        chineseCounting: ['zhLower'], japaneseCounting: ['zhLower'], taiwaneseCounting: ['zhLower'],
        taiwaneseCountingThousand: ['zhLower'], ideographDigital: ['zhLower'],
        chineseCountingThousand: ['zhLower'],
        chineseLegalSimplified: ['zhUpper'],
        decimalFullWidth: ['fullwidthDigits'], decimalFullWidth2: ['fullwidthDigits']
    };

    // RTF \levelnfcN -> the DOCX format name it imports as (writerfilter
    // rtfdispatchvalue.cxx getNumberFormat, by index).
    const RTF_LEVELNFC_NUMFMT = [
        'decimal', 'upperRoman', 'lowerRoman', 'upperLetter', 'lowerLetter', 'ordinal',
        'cardinalText', 'ordinalText', 'none', 'none', 'ideographDigital', 'japaneseCounting',
        'aiueo', 'iroha', 'decimalFullWidth', 'decimalHalfWidth', 'japaneseLegal',
        'japaneseDigitalTenThousand', 'decimalEnclosedCircleChinese', 'decimalFullWidth2',
        'aiueoFullWidth', 'irohaFullWidth', 'decimalZero', 'bullet', 'ganada', 'chosung',
        'decimalEnclosedFullstop', 'decimalEnclosedParen', 'decimalEnclosedCircleChinese',
        'ideographEnclosedCircle', 'ideographTraditional', 'ideographZodiac',
        'ideographZodiacTraditional', 'taiwaneseCounting', 'ideographLegalTraditional',
        'taiwaneseCountingThousand', 'taiwaneseDigital', 'chineseCounting',
        'chineseLegalSimplified', 'chineseCountingThousand', 'decimal', 'koreanDigital',
        'koreanCounting', 'koreanLegal', 'koreanDigital2', 'hebrew1', 'arabicAlpha', 'hebrew2',
        'arabicAbjad', 'none'
    ];

    // Own properties only: the names come from the document, and a plain-object
    // lookup of "toString" or "constructor" returned a function, the loop threw,
    // and the caller's catch dropped every label in the document (WAF review).
    const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

    /** The characters a set of DOCX numFmt names can generate ('' for Latin formats). */
    function listLabelCharsForNumFmts(numFmts) {
        const seen = new Set();
        for (const f of numFmts || []) {
            const name = String(f).trim();
            if (!hasOwn(DOCX_NUMFMT_LABELS, name)) continue;
            for (const set of DOCX_NUMFMT_LABELS[name]) {
                if (!hasOwn(LIST_LABEL_CHARS, set)) continue;
                for (const ch of LIST_LABEL_CHARS[set]) seen.add(ch);
            }
        }
        return Array.from(seen).join('');
    }

    /**
     * The characters ODF `style:num-format` values can generate. ODF names a
     * non-Latin format by its first label ("甲, 乙, 丙, ...", "一, 二, 三, ...", "가,
     * 나, 다, ..."), so every set containing that first character is taken.
     */
    function listLabelCharsForOdfNumFormats(values) {
        const seen = new Set();
        for (const v of values || []) {
            const first = Array.from(String(v || '').trim())[0];
            if (!first || first.charCodeAt(0) < 0x80) continue;
            for (const set of Object.values(LIST_LABEL_CHARS)) {
                if (set.includes(first)) for (const ch of set) seen.add(ch);
            }
        }
        return Array.from(seen).join('');
    }

    /** The characters an RTF's `\levelnfcN` / `\levelnfcnN` list levels can generate. */
    function listLabelCharsForRtf(rtfText) {
        const names = new Set();
        const s = String(rtfText || '');
        const re = /\\levelnfcn?(\d{1,3})(?![0-9])/g;
        let m;
        while ((m = re.exec(s)) !== null) {
            const idx = Number(m[1]);
            const name = idx < RTF_LEVELNFC_NUMFMT.length ? RTF_LEVELNFC_NUMFMT[idx] : null;
            if (typeof name === 'string') names.add(name);
        }
        return listLabelCharsForNumFmts(Array.from(names));
    }

    function cjkCoveragePoints(text) {
        const seen = new Set();
        const s = String(text || '');
        for (const ch of s) {
            const cp = ch.codePointAt(0);
            if (cjkBitIndex(cp) >= 0) seen.add(cp);
        }
        return Array.from(seen).sort((a, b) => a - b);
    }

    /**
     * The Latin fonts every conversion loads regardless of what the document asks
     * for — the substitution targets for Arial/Times/Courier/Calibri and the
     * generic sans/serif/mono fallbacks. Without these you get tofu boxes, which
     * is a silent rendering failure: the PDF is produced, downloaded, and wrong.
     *
     * ONE list, two readers. font_resolver.js (main thread, the normal path) and
     * conversion_worker.js (the fallback path, used when the resolver was
     * unavailable or threw) each used to carry their own copy — font_resolver.js's
     * even carried the comment "mirrors ESSENTIAL_FONT_FAMILIES in
     * conversion_worker.js", which is an admission that nothing enforced the
     * mirroring. The fallback path is exactly where drift would go unnoticed: it
     * only runs when the primary path has already failed. BUG-21 is the precedent —
     * the two font paths disagreed and the user got tofu.
     *
     * Order is meaningful: it is the load order, most-substituted first.
     * @type {ReadonlyArray<string>}
     */
    const ESSENTIAL_FONT_FAMILIES = Object.freeze([
        'Liberation Sans',        // Arial, Calibri, Helvetica substitute
        'Liberation Sans Narrow', // Narrow variants
        'Liberation Serif',       // Times New Roman, Cambria substitute
        'Liberation Mono',        // Courier New, Consolas substitute
        'DejaVu Sans',            // General sans-serif fallback
        'DejaVu Serif',           // General serif fallback
        'DejaVu Sans Mono'        // Monospace fallback
    ]);

    const SCRIPTS = [
        {
            id: 'han',
            label: 'Chinese/Japanese',
            // Kana, CJK Unified (+ Ext A), compatibility ideographs, halfwidth kana.
            pattern: /[぀-ヿㇰ-ㇿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ]/g,
            files: ['DroidSansFallbackFull.ttf']
        },
        // ---------------------------------------------------------------
        // SCRIPTS DejaVu COVERS BUT THAT ARE NOT ALWAYS MOUNTED.
        //
        // These four had no entry on purpose. The reasoning, recorded in
        // tests/unit/test_protocol_helpers.js, was: "DejaVuSans.ttf is in the
        // ALWAYS-LOADED essential set and already draws Hebrew, Arabic,
        // Georgian, Armenian and Lao. Adding entries for them would download a
        // second font per document to render text that already renders."
        //
        // The coverage half is true. The "always-loaded" half is not.
        // ESSENTIAL_FONT_FAMILIES holds DejaVu Sans and is used "when nothing
        // better is known" — but a ZIP format (DOCX/XLSX/PPTX) is not that case.
        // It names its own fonts and takes the extractable path, which unions
        // FALLBACK_CORE_FAMILIES: Liberation only, with DejaVu deliberately
        // excluded there as ~742 KB those documents "do not need".
        //
        // MEASURED 2026-08-29 on a PPTX carrying all five scripts, one line
        // each, against the same text as .txt:
        //
        //   .txt  (essential path, DejaVu mounted)   all five render
        //   .pptx (extractable path, no DejaVu)      Hebrew renders;
        //                                            Arabic, Georgian, Armenian
        //                                            and Lao are ROWS OF BOXES
        //
        // Hebrew keeps its exemption because it genuinely still renders — Carlito
        // and Liberation cover it — so an entry for it really would be the wasted
        // download the original note describes. The other four get one.
        // ---------------------------------------------------------------
        {
            id: 'arabic',
            label: 'Arabic',
            // + Arabic Extended-A (U+08A0-08FF, FG-168): DejaVu Sans has 0/96 of it and
            // NotoSansArabic 75/96 (measured 2026-10-04). Presentation Forms-B
            // (U+FE70-FEFF) needs no entry: DejaVu Sans covers 141/144.
            pattern: /[\u0600-\u06FF\u08A0-\u08FF]/g,
            files: ['NotoSansArabic-Regular.ttf']
        },
        {
            id: 'georgian',
            label: 'Georgian',
            pattern: /[\u10A0-\u10FF]/g,
            files: ['NotoSansGeorgian-Regular.ttf']
        },
        {
            id: 'armenian',
            label: 'Armenian',
            pattern: /[\u0530-\u058F]/g,
            files: ['NotoSansArmenian-Regular.ttf']
        },
        {
            id: 'lao',
            label: 'Lao',
            pattern: /[\u0E80-\u0EFF]/g,
            files: ['NotoSansLao-Regular.ttf']
        },
        {
            id: 'thai',
            label: 'Thai',
            pattern: /[฀-๿]/g,
            files: ['NotoSansThai-Regular.ttf']
        },
        {
            id: 'devanagari',
            label: 'Devanagari (Hindi/Marathi/Nepali)',
            pattern: /[ऀ-ॿ]/g,
            files: ['NotoSansDevanagari-Regular.ttf']
        },

        // --------------------------------------------------------------
        // Indic (beyond Devanagari). Each is ONE Unicode block with no
        // Extended/Supplement companion that the chosen font covers, so each
        // pattern is exactly that block. The blocks are ~60-77% assigned --
        // the holes are Unicode's own reserved slots, not font gaps, and a
        // reserved code point cannot appear in real text, so matching the
        // whole block costs nothing and keeps the range readable.
        // --------------------------------------------------------------
        {
            id: 'bengali',
            label: 'Bengali/Assamese',
            // Bengali U+0980-09FF (Assamese shares the block).
            pattern: /[ঀ-৿]/g,
            files: ['NotoSansBengali-Regular.ttf']
        },
        {
            id: 'gurmukhi',
            label: 'Punjabi (Gurmukhi)',
            // Gurmukhi U+0A00-0A7F.
            pattern: /[਀-੿]/g,
            files: ['NotoSerifGurmukhi-Regular.ttf']
        },
        {
            id: 'gujarati',
            label: 'Gujarati',
            // Gujarati U+0A80-0AFF.
            pattern: /[઀-૿]/g,
            files: ['NotoSerifGujarati-Regular.ttf']
        },
        {
            id: 'tamil',
            label: 'Tamil',
            // Tamil U+0B80-0BFF ONLY. Tamil Supplement (U+11FC0-11FFF) is
            // deliberately excluded: measured coverage in this font is 0/64,
            // so including it would promise glyphs that are not there.
            pattern: /[஀-௿]/g,
            files: ['NotoSansTamil-Regular.ttf']
        },
        {
            id: 'telugu',
            label: 'Telugu',
            // Telugu U+0C00-0C7F.
            pattern: /[ఀ-౿]/g,
            files: ['NotoSansTelugu-Regular.ttf']
        },
        {
            id: 'kannada',
            label: 'Kannada',
            // Kannada U+0C80-0CFF.
            pattern: /[ಀ-೿]/g,
            files: ['NotoSansKannada-Regular.ttf']
        },
        {
            id: 'sinhala',
            label: 'Sinhala',
            // Sinhala U+0D80-0DFF + Sinhala Archaic Numbers U+111E0-111FF.
            // The archaic-numbers block IS included because every assigned code
            // point in it (U+111E1-111F4) was measured present in this font;
            // the unmatched remainder of the block is unassigned in Unicode.
            // Astral range => /u is required (see detectScripts on flags).
            pattern: /[඀-෿\u{111E0}-\u{111FF}]/gu,
            files: ['NotoSansSinhala-Regular.ttf']
        },

        // --------------------------------------------------------------
        // South-East Asian
        // --------------------------------------------------------------
        {
            id: 'myanmar',
            label: 'Burmese (Myanmar)',
            // Myanmar U+1000-109F (160/160), Ext-B U+A9E0-A9FF, Ext-A
            // U+AA60-AA7F (32/32). All three measured fully covered, so all
            // three are in. Ext-B's single miss (U+A9FF) is unassigned.
            // NB U+A9E0-A9FF sits just above Hangul Jamo Ext-A (U+A960-A97F);
            // the ranges are adjacent but disjoint.
            pattern: /[က-႟ꧠ-꧿ꩠ-ꩿ]/g,
            files: ['NotoSansMyanmar-Regular.ttf']
        },
        {
            id: 'khmer',
            label: 'Khmer',
            // Khmer U+1780-17FF + Khmer Symbols U+19E0-19FF (32/32 covered).
            pattern: /[ក-៿᧠-᧿]/g,
            files: ['NotoSansKhmer-Regular.ttf']
        },

        // --------------------------------------------------------------
        // Other
        // --------------------------------------------------------------
        {
            id: 'ethiopic',
            label: 'Ethiopic (Amharic/Tigrinya)',
            // Ethiopic U+1200-137F, Supplement U+1380-139F, Extended
            // U+2D80-2DDF, Extended-A U+AB00-AB2F -- all measured covered for
            // their assigned code points. Extended-B (U+1E7E0-1E7FF) is
            // EXCLUDED: 0/32 in this font.
            pattern: /[ሀ-᎟ⶀ-⷟꬀-꬯]/g,
            files: ['NotoSerifEthiopic-Regular.ttf']
        },
        {
            id: 'cherokee',
            label: 'Cherokee',
            // Cherokee U+13A0-13FF + Cherokee Supplement U+AB70-ABBF (80/80).
            // The four unmatched points in the main block are unassigned.
            pattern: /[Ꭰ-᏿ꭰ-ꮿ]/g,
            files: ['NotoSansCherokee-Regular.ttf']
        },

        // ==================================================================
        // THE SCRIPTS WE SHIPPED A FONT FOR AND NEVER ROUTED TO.
        //
        // web/fonts/ carries 336 files covering ~195 Noto families. Until this
        // block, SCRIPTS reached 17 of them. Every other family was DEAD
        // WEIGHT IN THE TREE: present, registered in fonts.json, downloadable
        // — and unreachable, because nothing detected the script that would
        // ask for it. Documents in those scripts converted to a PDF whose text
        // layer was perfect and whose every glyph was an empty box.
        //
        // Confirmed by conversion, not by reading code: a plain UTF-8 .txt
        // rendered to PNG showed boxes for Tibetan, Mongolian, Syriac, Thaana
        // and Vai while we shipped Noto Serif Tibetan, Noto Sans Mongolian,
        // Noto Sans Syriac, Noto Sans Thaana and Noto Sans Vai.
        //
        // HOW THIS SET WAS CHOSEN, since "wire all 182" would be wrong. Every
        // Unicode block was measured three ways — what the always-loaded
        // essential set draws, what this table already reached, and the best
        // single shipped font — and a block earns an entry only when all of:
        //   1. the essential set does NOT already draw it (Armenian, Georgian,
        //      Lao, Arabic, Hebrew, Greek, Cyrillic, Ogham, Lisu, Braille and
        //      the Latin/Greek extensions are covered by DejaVu Sans and are
        //      deliberately absent from this table — they render today);
        //   2. a shipped font draws essentially all of it, READ FROM ITS CMAP
        //      (BUG-17: DroidSansFallbackFull.ttf covers 3 of 11172 Hangul
        //      syllables. A filename is not evidence.);
        //   3. the script has a real, living user population — an official
        //      language, a state-mandated orthography, a community that writes
        //      in it now.
        // Rule 3 is why the historic and scholarly scripts are NOT here even
        // though we ship perfectly good fonts for them: Linear A and B,
        // Cuneiform, Egyptian and Anatolian Hieroglyphs, Gothic, Ugaritic,
        // Phoenician, Old Persian/Turkic/Hungarian/Permic/Sogdian, the
        // Inscriptional and Meroitic families, Avestan, Kharoshthi, Brahmi,
        // Tangut, Nushu, Duployan, Sutton SignWriting, the musical-notation
        // blocks, Deseret, Shavian, Phags-pa. See the deliberate-omission list
        // in tests/gates/test_script_coverage.js, which pins the decision so a
        // later reader can see it was a decision.
        //
        // WHAT AN ENTRY COSTS. Nothing for a document that does not contain
        // the script: fonts are fetched per-document, so this adds ZERO bytes
        // to an English conversion. The cost is one character-class scan of
        // the text sample. Measured on a 256 KB Latin sample: 0.2 ms for the
        // whole table at 17 entries, 0.6 ms at 75. That asymmetry is why the
        // list is generous.
        //
        // WHY THE RANGES ARE \u{...} ESCAPES rather than the literal
        // characters used above. Every one of them was GENERATED from the
        // named font's cmap and then re-derived and re-checked by
        // tests/gates/test_script_coverage.js, which fails if the table and
        // the font disagree in either direction. Where a range has a hole, the
        // comment says which code point and why. Unassigned Unicode positions
        // are left inside a range on purpose — they cannot occur in real text.
        // ==================================================================
        {
            id: 'malayalam',
            label: 'Malayalam',
            // Malayalam U+0D00-0D7F. ~38 M speakers; the official language of Kerala.
            // One of the two largest populations left unreachable by this table.
            pattern: new RegExp('[' + '\u{D00}-\u{D7F}' + ']', 'gu'),
            files: ['NotoSansMalayalam-Regular.ttf']
        },
        {
            id: 'odia',
            label: 'Odia (Oriya)',
            // Oriya U+0B00-0B7F. ~35 M speakers; the official language of Odisha and one
            // of India's 22 scheduled languages.
            // MEASURED EXCLUSION: NotoSansOriya-Regular.ttf cannot draw U+B55 — left out
            // of the pattern rather than
            // promised and then not delivered. No shipped font draws it.
            pattern: new RegExp('[' + '\u{B00}-\u{B54}\u{B56}-\u{B7F}' + ']', 'gu'),
            files: ['NotoSansOriya-Regular.ttf']
        },
        {
            id: 'tibetan',
            label: 'Tibetan',
            // Tibetan U+0F00-0FFF. Tibetan, Dzongkha (official in Bhutan), Ladakhi.
            // Measured as boxes on a plain UTF-8 .txt before this entry existed.
            pattern: new RegExp('[' + '\u{F00}-\u{FFF}' + ']', 'gu'),
            files: ['NotoSerifTibetan-Regular.ttf']
        },
        {
            id: 'mongolian',
            label: 'Mongolian (traditional)',
            // Mongolian U+1800-18AF + Mongolian Supplement U+11660-1167F. The traditional
            // vertical script: the sole official script of Inner Mongolia and co-official
            // in Mongolia since 2025. Measured as boxes before this entry existed.
            // MEASURED EXCLUSION: NotoSansMongolian-Regular.ttf cannot draw U+180F —
            // left out of the pattern rather than
            // promised and then not delivered. No shipped font draws it.
            pattern: new RegExp('[' + '\u{1800}-\u{180E}\u{1810}-\u{18AF}\u{11660}-\u{1167F}' + ']', 'gu'),
            files: ['NotoSansMongolian-Regular.ttf']
        },
        {
            id: 'syriac',
            label: 'Syriac',
            // Syriac U+0700-074F. Liturgical across the Syriac churches and the everyday
            // script of Neo-Aramaic communities. Measured as boxes before this entry.
            // Syriac Supplement U+0860-086F (Garshuni, 11 code points) is NOT included:
            // no font in web/fonts/ draws a single one of them.
            pattern: new RegExp('[' + '\u{700}-\u{74F}' + ']', 'gu'),
            files: ['NotoSansSyriac-Regular.ttf']
        },
        {
            id: 'thaana',
            label: 'Thaana (Dhivehi)',
            // Thaana U+0780-07BF. The sole script of Dhivehi, official in the Maldives.
            // Measured as boxes before this entry existed.
            pattern: new RegExp('[' + '\u{780}-\u{7BF}' + ']', 'gu'),
            files: ['NotoSansThaana-Regular.ttf']
        },
        {
            id: 'nko',
            label: "N'Ko",
            // NKo U+07C0-07FF. Manding languages across West Africa, in active daily use.
            // PARTIAL, NOT ABSENT, before this entry: DejaVuSans draws 54 of the 62
            // assigned points, so N'Ko text mostly rendered and then dropped 8 characters
            // into boxes (U+07E8-07EA, U+07F6-07F7, U+07FD-07FF) with no warning.
            // 0.04 MB buys the whole script in one consistent face.
            pattern: new RegExp('[' + '\u{7C0}-\u{7FF}' + ']', 'gu'),
            files: ['NotoSansNKo-Regular.ttf']
        },
        {
            id: 'samaritan',
            label: 'Samaritan',
            // Samaritan U+0800-083F. Small but living liturgical and community use.
            pattern: new RegExp('[' + '\u{800}-\u{83F}' + ']', 'gu'),
            files: ['NotoSansSamaritan-Regular.ttf']
        },
        {
            id: 'mandaic',
            label: 'Mandaic',
            // Mandaic U+0840-085F. Mandaean liturgy and Neo-Mandaic.
            pattern: new RegExp('[' + '\u{840}-\u{85F}' + ']', 'gu'),
            files: ['NotoSansMandaic-Regular.ttf']
        },
        {
            id: 'arabic-extended',
            label: 'extended Arabic',
            // Arabic Supplement U+0750-077F + Arabic Presentation Forms-A U+FB50-FDFF.
            // NOT the main Arabic block: DejaVuSans covers that (measured 165/256) and
            // ordinary Arabic renders today, so it stays as it is.
            // 
            // These two do NOT render. Arabic Supplement is 0/48 in the essential set --
            // it holds the extra letters for Arabic-script African and Asian languages
            // (Fula, Hausa, Kanuri, Khowar, Torwali). Presentation Forms-A is 108/631,
            // the ligature forms legacy Arabic documents are full of, and it contains
            // U+FDFA and U+FDFD, which appear in more or less every Islamic text.
            // MEASURED EXCLUSION: NotoNaskhArabic-Regular.ttf cannot draw U+FBC2,
            // U+FD40, U+FD41, U+FD42, U+FD43, U+FD44, U+FD45, U+FD46, U+FD47, U+FD48,
            // U+FD49, U+FD4A, U+FD4B, U+FD4C, U+FD4D, U+FD4E, U+FD4F, U+FDCF, U+FDFE,
            // U+FDFF — left out of the pattern rather than
            // promised and then not delivered. No shipped font draws them.
            pattern: new RegExp('[' + '\u{750}-\u{77F}\u{FB50}-\u{FBC1}\u{FBC3}-\u{FD3F}\u{FD50}-\u{FDCE}\u{FDD0}-\u{FDFD}' + ']', 'gu'),
            files: ['NotoNaskhArabic-Regular.ttf']
        },
        {
            id: 'georgian-mtavruli',
            label: 'Georgian Mtavruli (capitals)',
            // Georgian Extended U+1C90-1CBF = MTAVRULI, the capital forms modern Georgian
            // uses for headings, emphasis and all-caps. 0/46 in the essential set while
            // the main Georgian block is 83/88, so plain Georgian rendered and every
            // all-caps heading in the same document came out as boxes. That asymmetry is
            // exactly the kind of gap a block-blind table hides.
            pattern: new RegExp('[' + '\u{1C90}-\u{1CBF}' + ']', 'gu'),
            files: ['NotoSansGeorgian-Regular.ttf']
        },
        {
            id: 'canadian-aboriginal',
            label: 'Canadian Aboriginal Syllabics (Inuktitut/Cree)',
            // UCAS U+1400-167F + Extended U+18B0-18FF. Inuktitut (co-official in Nunavut
            // and the NWT), Cree, Ojibwe, Naskapi.
            // PARTIAL, NOT ABSENT, before this entry: DejaVuSans draws 404 of the 640
            // assigned points in the main block, so syllabics text rendered with 236
            // scattered boxes in it. Extended is 0/70.
            // Extended-A U+11AB0-11ABF is NOT included: 0/16 in this font and in every
            // other font we ship.
            pattern: new RegExp('[' + '\u{1400}-\u{167F}\u{18B0}-\u{18FF}' + ']', 'gu'),
            files: ['NotoSansCanadianAboriginal-Regular.ttf']
        },
        {
            id: 'limbu',
            label: 'Limbu',
            // Limbu U+1900-194F. Nepal and Sikkim; taught in schools.
            pattern: new RegExp('[' + '\u{1900}-\u{194F}' + ']', 'gu'),
            files: ['NotoSansLimbu-Regular.ttf']
        },
        {
            id: 'tai-le',
            label: 'Tai Le',
            // Tai Le U+1950-197F. Dehong Dai, Yunnan.
            pattern: new RegExp('[' + '\u{1950}-\u{197F}' + ']', 'gu'),
            files: ['NotoSansTaiLe-Regular.ttf']
        },
        {
            id: 'new-tai-lue',
            label: 'New Tai Lue',
            // New Tai Lue U+1980-19DF. Tai Lue, Yunnan; the official modern form.
            pattern: new RegExp('[' + '\u{1980}-\u{19DF}' + ']', 'gu'),
            files: ['NotoSansNewTaiLue-Regular.ttf']
        },
        {
            id: 'buginese',
            label: 'Buginese (Lontara)',
            // Buginese U+1A00-1A1F. Lontara, South Sulawesi.
            pattern: new RegExp('[' + '\u{1A00}-\u{1A1F}' + ']', 'gu'),
            files: ['NotoSansBuginese-Regular.ttf']
        },
        {
            id: 'tai-tham',
            label: 'Tai Tham (Lanna)',
            // Tai Tham U+1A20-1AAF. Northern Thai, Tai Lue, Khun; liturgical and
            // increasingly signage across northern Thailand.
            pattern: new RegExp('[' + '\u{1A20}-\u{1AAF}' + ']', 'gu'),
            files: ['NotoSansTaiTham-Regular.ttf']
        },
        {
            id: 'balinese',
            label: 'Balinese',
            // Balinese U+1B00-1B7F. Taught in Bali's schools and mandated on signage.
            // MEASURED EXCLUSION: NotoSansBalinese-Regular.ttf cannot draw U+1B4C,
            // U+1B7D, U+1B7E — left out of the pattern rather than
            // promised and then not delivered. No shipped font draws them.
            pattern: new RegExp('[' + '\u{1B00}-\u{1B4B}\u{1B4D}-\u{1B7C}\u{1B7F}' + ']', 'gu'),
            files: ['NotoSansBalinese-Regular.ttf']
        },
        {
            id: 'sundanese',
            label: 'Sundanese',
            // Sundanese U+1B80-1BBF + Supplement U+1CC0-1CCF. ~32 M speakers; the script
            // is taught in West Java.
            pattern: new RegExp('[' + '\u{1B80}-\u{1BBF}\u{1CC0}-\u{1CCF}' + ']', 'gu'),
            files: ['NotoSansSundanese-Regular.ttf']
        },
        {
            id: 'batak',
            label: 'Batak',
            // Batak U+1BC0-1BFF. North Sumatra.
            pattern: new RegExp('[' + '\u{1BC0}-\u{1BFF}' + ']', 'gu'),
            files: ['NotoSansBatak-Regular.ttf']
        },
        {
            id: 'lepcha',
            label: 'Lepcha',
            // Lepcha U+1C00-1C4F. Sikkim and Darjeeling; an official language of Sikkim.
            pattern: new RegExp('[' + '\u{1C00}-\u{1C4F}' + ']', 'gu'),
            files: ['NotoSansLepcha-Regular.ttf']
        },
        {
            id: 'ol-chiki',
            label: 'Santali (Ol Chiki)',
            // Ol Chiki U+1C50-1C7F. Santali, ~7.6 M speakers, one of India's 22 scheduled
            // languages and written in this script by law in Jharkhand and West Bengal.
            pattern: new RegExp('[' + '\u{1C50}-\u{1C7F}' + ']', 'gu'),
            files: ['NotoSansOlChiki-Regular.ttf']
        },
        {
            id: 'tagalog',
            label: 'Baybayin (Tagalog)',
            // Tagalog U+1700-171F. Baybayin: taught in Philippine schools and used on
            // currency and government signage.
            // MEASURED EXCLUSION: NotoSansTagalog-Regular.ttf cannot draw U+170D,
            // U+1715, U+171F — left out of the pattern rather than
            // promised and then not delivered. No shipped font draws them.
            pattern: new RegExp('[' + '\u{1700}-\u{170C}\u{170E}-\u{1714}\u{1716}-\u{171E}' + ']', 'gu'),
            files: ['NotoSansTagalog-Regular.ttf']
        },
        {
            id: 'hanunoo',
            label: 'Hanunoo',
            // Hanunoo U+1720-173F. Mindoro; still written by hand today.
            pattern: new RegExp('[' + '\u{1720}-\u{173F}' + ']', 'gu'),
            files: ['NotoSansHanunoo-Regular.ttf']
        },
        {
            id: 'buhid',
            label: 'Buhid',
            // Buhid U+1740-175F. Mindoro.
            pattern: new RegExp('[' + '\u{1740}-\u{175F}' + ']', 'gu'),
            files: ['NotoSansBuhid-Regular.ttf']
        },
        {
            id: 'tagbanwa',
            label: 'Tagbanwa',
            // Tagbanwa U+1760-177F. Palawan.
            pattern: new RegExp('[' + '\u{1760}-\u{177F}' + ']', 'gu'),
            files: ['NotoSansTagbanwa-Regular.ttf']
        },
        {
            id: 'tifinagh',
            label: 'Tifinagh (Tamazight)',
            // Tifinagh U+2D30-2D7F. Neo-Tifinagh is the official script of Tamazight in
            // Morocco (road signs, schoolbooks, the constitution).
            // PARTIAL, NOT ABSENT, before this entry: DejaVuSans draws 55 of 59, missing
            // U+2D66, U+2D67, U+2D70 and U+2D7F -- and U+2D70 is the Tifinagh separator
            // mark, i.e. punctuation, so it turns up in ordinary running text.
            pattern: new RegExp('[' + '\u{2D30}-\u{2D7F}' + ']', 'gu'),
            files: ['NotoSansTifinagh-Regular.ttf']
        },
        {
            id: 'coptic',
            label: 'Coptic',
            // Coptic U+2C80-2CFF + Coptic Epact Numbers U+102E0-102FF. The liturgical
            // language of the Coptic Orthodox Church; service books are printed in it now.
            pattern: new RegExp('[' + '\u{2C80}-\u{2CFF}\u{102E0}-\u{102FF}' + ']', 'gu'),
            files: ['NotoSansCoptic-Regular.ttf']
        },
        {
            id: 'yi',
            label: 'Yi (Nuosu)',
            // Yi Syllables U+A000-A48F + Yi Radicals U+A490-A4CF. ~2 M speakers; the
            // standardised syllabary is co-official in Liangshan, Sichuan.
            // 1220 assigned code points for 0.17 MB.
            pattern: new RegExp('[' + '\u{A000}-\u{A4CF}' + ']', 'gu'),
            files: ['NotoSansYi-Regular.ttf']
        },
        {
            id: 'vai',
            label: 'Vai',
            // Vai U+A500-A63F. Liberia and Sierra Leone; an indigenous syllabary in
            // continuous everyday use since the 1830s.
            // Measured as boxes before this entry existed.
            pattern: new RegExp('[' + '\u{A500}-\u{A63F}' + ']', 'gu'),
            files: ['NotoSansVai-Regular.ttf']
        },
        {
            id: 'bamum',
            label: 'Bamum',
            // Bamum U+A6A0-A6FF + Bamum Supplement U+16800-16A3F. Cameroon; taught by the
            // Bamum Scripts and Archives Project.
            pattern: new RegExp('[' + '\u{A6A0}-\u{A6FF}\u{16800}-\u{16A3F}' + ']', 'gu'),
            files: ['NotoSansBamum-Regular.ttf']
        },
        {
            id: 'syloti-nagri',
            label: 'Syloti Nagri',
            // Syloti Nagri U+A800-A82F. Sylheti, Bangladesh and the UK diaspora.
            pattern: new RegExp('[' + '\u{A800}-\u{A82F}' + ']', 'gu'),
            files: ['NotoSansSylotiNagri-Regular.ttf']
        },
        {
            id: 'saurashtra',
            label: 'Saurashtra',
            // Saurashtra U+A880-A8DF. Tamil Nadu.
            pattern: new RegExp('[' + '\u{A880}-\u{A8DF}' + ']', 'gu'),
            files: ['NotoSansSaurashtra-Regular.ttf']
        },
        {
            id: 'kayah-li',
            label: 'Kayah Li',
            // Kayah Li U+A900-A92F. Karenni, Myanmar and Thailand.
            pattern: new RegExp('[' + '\u{A900}-\u{A92F}' + ']', 'gu'),
            files: ['NotoSansKayahLi-Regular.ttf']
        },
        {
            id: 'rejang',
            label: 'Rejang',
            // Rejang U+A930-A95F. Sumatra.
            pattern: new RegExp('[' + '\u{A930}-\u{A95F}' + ']', 'gu'),
            files: ['NotoSansRejang-Regular.ttf']
        },
        {
            id: 'javanese',
            label: 'Javanese',
            // Javanese U+A980-A9DF. Aksara Jawa: taught in Central and East Java and
            // mandated on street signage in Yogyakarta.
            pattern: new RegExp('[' + '\u{A980}-\u{A9DF}' + ']', 'gu'),
            files: ['NotoSansJavanese-Regular.ttf']
        },
        {
            id: 'cham',
            label: 'Cham',
            // Cham U+AA00-AA5F. Vietnam and Cambodia; taught in Ninh Thuan.
            pattern: new RegExp('[' + '\u{AA00}-\u{AA5F}' + ']', 'gu'),
            files: ['NotoSansCham-Regular.ttf']
        },
        {
            id: 'tai-viet',
            label: 'Tai Viet',
            // Tai Viet U+AA80-AADF. Tai Dam / Tai Don, northwestern Vietnam and Laos.
            pattern: new RegExp('[' + '\u{AA80}-\u{AADF}' + ']', 'gu'),
            files: ['NotoSansTaiViet-Regular.ttf']
        },
        {
            id: 'meetei-mayek',
            label: 'Meitei (Meetei Mayek)',
            // Meetei Mayek U+ABC0-ABFF + Extensions U+AAE0-AAFF. Manipuri, one of India's
            // 22 scheduled languages; Manipur made this script mandatory in schools.
            pattern: new RegExp('[' + '\u{AAE0}-\u{AAFF}\u{ABC0}-\u{ABFF}' + ']', 'gu'),
            files: ['NotoSansMeeteiMayek-Regular.ttf']
        },
        {
            id: 'osage',
            label: 'Osage',
            // Osage U+104B0-104FF. Devised 2006-2014 and now the Osage Nation's official
            // orthography -- a script that exists only because people write in it.
            pattern: new RegExp('[' + '\u{104B0}-\u{104FF}' + ']', 'gu'),
            files: ['NotoSansOsage-Regular.ttf']
        },
        {
            id: 'adlam',
            label: 'Adlam (Fulani)',
            // Adlam U+1E900-1E95F. Invented in the 1980s for Fulani and one of the
            // fastest-growing scripts in real digital use across West Africa.
            pattern: new RegExp('[' + '\u{1E900}-\u{1E95F}' + ']', 'gu'),
            files: ['NotoSansAdlam-Regular.ttf']
        },
        {
            id: 'hanifi-rohingya',
            label: 'Hanifi Rohingya',
            // Hanifi Rohingya U+10D00-10D3F. The modern script for Rohingya.
            pattern: new RegExp('[' + '\u{10D00}-\u{10D3F}' + ']', 'gu'),
            files: ['NotoSansHanifiRohingya-Regular.ttf']
        },
        {
            id: 'chakma',
            label: 'Chakma',
            // Chakma U+11100-1114F. Chittagong Hill Tracts, Bangladesh and India.
            // MEASURED EXCLUSION: NotoSansChakma-Regular.ttf cannot draw U+11147 — left
            // out of the pattern rather than
            // promised and then not delivered. No shipped font draws it.
            pattern: new RegExp('[' + '\u{11100}-\u{11146}\u{11148}-\u{1114F}' + ']', 'gu'),
            files: ['NotoSansChakma-Regular.ttf']
        },
        {
            id: 'medefaidrin',
            label: 'Medefaidrin',
            // Medefaidrin U+16E40-16E9F. Oberi Okaime, Nigeria; in liturgical use.
            pattern: new RegExp('[' + '\u{16E40}-\u{16E9F}' + ']', 'gu'),
            files: ['NotoSansMedefaidrin-Regular.ttf']
        },
        {
            id: 'miao',
            label: 'Miao (Pollard)',
            // Miao U+16F00-16F9F. The Pollard script for A-Hmao, Yunnan and Guizhou;
            // actively used in publishing and church literature.
            pattern: new RegExp('[' + '\u{16F00}-\u{16F9F}' + ']', 'gu'),
            files: ['NotoSansMiao-Regular.ttf']
        },
        {
            id: 'pahawh-hmong',
            label: 'Pahawh Hmong',
            // Pahawh Hmong U+16B00-16B8F. Hmong, in Laos and the diaspora.
            pattern: new RegExp('[' + '\u{16B00}-\u{16B8F}' + ']', 'gu'),
            files: ['NotoSansPahawhHmong-Regular.ttf']
        },
        {
            id: 'nyiakeng-puachue-hmong',
            label: 'Nyiakeng Puachue Hmong',
            // Nyiakeng Puachue Hmong U+1E100-1E14F. Devised in the 1980s, in use by Hmong
            // communities in the US and Australia.
            pattern: new RegExp('[' + '\u{1E100}-\u{1E14F}' + ']', 'gu'),
            files: ['NotoSerifNyiakengPuachueHmong-Regular.ttf']
        },
        {
            id: 'warang-citi',
            label: 'Warang Citi (Ho)',
            // Warang Citi U+118A0-118FF. Ho, ~1.4 M speakers, Jharkhand and Odisha.
            pattern: new RegExp('[' + '\u{118A0}-\u{118FF}' + ']', 'gu'),
            files: ['NotoSansWarangCiti-Regular.ttf']
        },
        {
            id: 'sora-sompeng',
            label: 'Sora Sompeng',
            // Sora Sompeng U+110D0-110FF. Sora, Odisha and Andhra Pradesh.
            pattern: new RegExp('[' + '\u{110D0}-\u{110FF}' + ']', 'gu'),
            files: ['NotoSansSoraSompeng-Regular.ttf']
        },
        {
            id: 'masaram-gondi',
            label: 'Masaram Gondi',
            // Masaram Gondi U+11D00-11D5F. Gondi, central India.
            pattern: new RegExp('[' + '\u{11D00}-\u{11D5F}' + ']', 'gu'),
            files: ['NotoSansMasaramGondi-Regular.ttf']
        },
        {
            id: 'gunjala-gondi',
            label: 'Gunjala Gondi',
            // Gunjala Gondi U+11D60-11DAF. Gondi, Adilabad; revived and taught since 2014.
            pattern: new RegExp('[' + '\u{11D60}-\u{11DAF}' + ']', 'gu'),
            files: ['NotoSansGunjalaGondi-Regular.ttf']
        },
        {
            id: 'mro',
            label: 'Mro',
            // Mro U+16A40-16A6F. Mru, Chittagong Hill Tracts.
            pattern: new RegExp('[' + '\u{16A40}-\u{16A6F}' + ']', 'gu'),
            files: ['NotoSansMro-Regular.ttf']
        },
        {
            id: 'bassa-vah',
            label: 'Bassa Vah',
            // Bassa Vah U+16AD0-16AFF. Bassa, Liberia; under active revival.
            pattern: new RegExp('[' + '\u{16AD0}-\u{16AFF}' + ']', 'gu'),
            files: ['NotoSansBassaVah-Regular.ttf']
        },
        {
            id: 'mende-kikakui',
            label: 'Mende Kikakui',
            // Mende Kikakui U+1E800-1E8DF. Mende, Sierra Leone.
            pattern: new RegExp('[' + '\u{1E800}-\u{1E8DF}' + ']', 'gu'),
            files: ['NotoSansMendeKikakui-Regular.ttf']
        },
        {
            id: 'wancho',
            label: 'Wancho',
            // Wancho U+1E2C0-1E2FF. Wancho Naga, Arunachal Pradesh; devised 2001 and now
            // taught in local schools.
            pattern: new RegExp('[' + '\u{1E2C0}-\u{1E2FF}' + ']', 'gu'),
            files: ['NotoSansWancho-Regular.ttf']
        },
        {
            id: 'enclosed-alphanumerics',
            label: 'enclosed numbers and letters',
            // Enclosed Alphanumerics U+2460-24FF. NOT a script -- ordinary document
            // furniture. CJK documents number their lists with these, and Western ones
            // use (a)/(1) forms all the time.
            // The essential set draws EXACTLY ten of the 160: U+2460-2469, the circled
            // digits 1-9 and 10. Everything past 10 -- and every circled or parenthesised
            // LETTER -- was a box. That is a numbered list that renders correctly for
            // ten items and then stops.
            pattern: new RegExp('[' + '\u{2460}-\u{24FF}' + ']', 'gu'),
            files: ['NotoSansSymbols-Regular.ttf']
        },
        {
            id: 'math-symbols',
            label: 'mathematical symbols',
            // The four math blocks the essential set does NOT cover. Deliberately not
            // U+2200-22FF (Mathematical Operators): DejaVuSans draws that one 256/256, so
            // the everyday symbols an ordinary document uses stay free of charge.
            // These four are specialist notation -- 102/432 and 481/996 in the essential
            // set -- so a document containing any of them is a technical document that
            // wants one consistent math face anyway.
            // PLUS the 34 arrow forms U+2B0E-2B11, U+2B30-2B4C and U+2BFE. Those belong
            // to the `symbols` block below by Unicode, but NotoSansSymbols2 is the one
            // shipped font that cannot draw them and this is the one that can. The two
            // entries therefore PARTITION U+2B00-2BFF: nothing in it is dropped (silent
            // tofu) and nothing is claimed twice (two fonts fetched for one character).
            pattern: new RegExp('[' + '\u{27C0}-\u{27EF}\u{2980}-\u{2AFF}\u{2B0E}-\u{2B11}\u{2B30}-\u{2B4C}\u{2BFE}\u{1D400}-\u{1D7FF}' + ']', 'gu'),
            files: ['NotoSansMath-Regular.ttf']
        },
        {
            id: 'symbols',
            label: 'symbols and arrows',
            // Control Pictures U+2400-243F, OCR U+2440-245F, Misc Symbols and Arrows
            // U+2B00-2BFF. The last one is the one that matters: it holds the heavy
            // block arrows and stars (U+2B05 <-, U+2B50 *) that modern documents and
            // slide decks are full of, and the essential set draws 35 of its 253.
            // MEASURED EXCLUSION: NotoSansSymbols2-Regular.ttf cannot draw U+2B0E,
            // U+2B0F, U+2B10, U+2B11, U+2B30, U+2B31, U+2B32, U+2B33, U+2B34, U+2B35,
            // U+2B36, U+2B37, U+2B38, U+2B39, U+2B3A, U+2B3B, U+2B3C, U+2B3D, U+2B3E,
            // U+2B3F, U+2B40, U+2B41, U+2B42, U+2B43, U+2B44, U+2B45, U+2B46, U+2B47,
            // U+2B48, U+2B49, U+2B4A, U+2B4B, U+2B4C, U+2BFE — left out of the pattern
            // rather than
            // promised and then not delivered. No shipped font draws them.
            pattern: new RegExp('[' + '\u{2400}-\u{245F}\u{2B00}-\u{2B0D}\u{2B12}-\u{2B2F}\u{2B4D}-\u{2BFD}\u{2BFF}' + ']', 'gu'),
            files: ['NotoSansSymbols2-Regular.ttf']
        },

        {
            id: 'hangul',
            label: 'Korean (Hangul)',
            // Compatibility Jamo U+3130-318F and the 11172 precomposed syllables
            // U+AC00-D7A3 — everything NanumGothic provably draws.
            //
            // NARROWED 2026-07-29, and the reason is worth keeping. This pattern
            // used to also claim CONJOINING JAMO: U+1100-11FF, Jamo Ext-A
            // U+A960-A97F and Ext-B U+D7B0-D7FF. Measured against the cmap of the
            // file it names, NanumGothic-Regular.ttf draws 0 of 256, 0 of 32 and
            // 0 of 80 of them. The table was promising a glyph the font does not
            // have — the same shape as BUG-17, one level up: not a lying
            // filename this time but a lying RANGE. It also made the
            // font-embedding gate demand a face that cannot render the text, and
            // it made every conjoining-jamo document pay 1.96 MB for a font that
            // could not draw a single one of its characters.
            // The excluded U+3164 HANGUL FILLER is the one assigned code point
            // inside U+3130-318F that NanumGothic has no glyph for; it is an
            // invisible filler, so that is correct rather than a gap.
            // Where the conjoining jamo went: the `hangul-jamo` entry below.
            pattern: new RegExp('[' +
                '\u{3130}-\u{3163}\u{3165}-\u{318F}' +   // Compatibility Jamo, minus the filler
                '\u{AC00}-\u{D7A3}' +                    // the 11172 syllables
            ']', 'gu'),
            // NanumGothic (OFL 1.1, NHN Corporation, RFN "Nanum"; shipped
            // unmodified) draws all 11172 Hangul syllables -- measured from its
            // own cmap, not assumed from its name.
            //
            // BUG-16 GUESSED WRONG AND THE GUESS IS WORTH RECORDING. It
            // hypothesised that the shipped DroidSansFallbackFull.ttf was a
            // mislabeled *cut-down* of the AOSP font and that the "genuine"
            // AOSP file would add full Hangul for +0.6-0.9 MB. Measured
            // 2026-07-27 against the real AOSP android10 DroidSansFallbackFull
            // (4,033,576 B, decoded from android.googlesource.com): it covers
            // 3/11172 Hangul syllables too. The shipped file is NOT a fake; the
            // AOSP font simply has no Hangul (Android has carried Korean in a
            // separate face since 4.x). There was never a cheap swap.
            //
            // Deliberately a KOREAN-SPECIFIC file rather than one more script
            // hung off DroidSansFallbackFull: that font was the single point of
            // failure for Han + Kana + Hangul, and one asset serving three
            // scripts is how a coverage hole in one of them stays invisible.
            // Korean now fails or passes on its own font. Costs 2.05 MB, and
            // only for documents that actually contain Hangul.
            files: ['NanumGothic-Regular.ttf']
        },
        {
            id: 'hangul-jamo',
            label: 'Korean conjoining Jamo',
            // Conjoining Jamo U+1100-11FF, Jamo Extended-A U+A960-A97C and
            // Extended-B U+D7B0-D7C6 / U+D7CB-D7FB: the ASSIGNED code points only.
            // FG-140: the whole Ext-B block (to U+D7FF) used to be matched, so the
            // unassigned U+D7FF in UTF-8-test.txt (a decoder boundary test, not
            // Korean) raised a false "no font for Korean conjoining Jamo" warning.
            //
            // A DECLARED GAP (files: []), which means the user is TOLD rather
            // than handed boxes. Every one of the 336 files in web/fonts/ was
            // read for this, and the best coverage in the tree is
            // DroidSansFallbackFull.ttf at 99/256 of the main block — and its 99
            // are the leading and trailing consonants with the MEDIAL VOWELS
            // U+1161-1175 missing, so it cannot draw a single complete syllable.
            // Ext-A and Ext-B are 0/32 and 0/80 in every shipped font.
            //
            // This is not an exotic corner. macOS writes Korean filenames and
            // text in NFD, which is exactly this range, so a Korean document
            // round-tripped through a Mac arrives here decomposed and renders as
            // boxes with — until this entry existed — no warning at all, because
            // the `hangul` pattern claimed the range and the resolver duly
            // fetched a 1.96 MB font that draws none of it.
            //
            // Closing it needs a font that covers conjoining jamo (Noto Sans KR
            // and the upstream Nanum Gothic Coding both do); until one is
            // shipped, saying so is the honest behaviour.
            pattern: new RegExp('[' +
                '\u{1100}-\u{11FF}\u{A960}-\u{A97C}\u{D7B0}-\u{D7C6}\u{D7CB}-\u{D7FB}' +
            ']', 'gu'),
            files: []
        },
        // --------------------------------------------------------------
        // EMOJI, in two halves.
        //
        // The old single `emoji` entry had files: [] and therefore warned "no
        // font available" for EVERY emoji. That warning was FALSE for the most
        // common ones: DejaVuSans.ttf is in the always-loaded essential set and
        // measurably draws U+1F600 (real glyph 5857, not .notdef), 80% of the
        // Emoticons block, 91% of Dingbats and 74% of Misc Symbols. Warning
        // about text that renders perfectly costs more than the tofu it was
        // meant to prevent -- the warning channel has to stay trustworthy.
        //
        // But DejaVu's coverage is genuinely partial (Transport U+1F680-16FF
        // 0/128, Misc Symbols & Pictographs U+1F300-1F5FF 12/768, Suppl.
        // Symbols & Pictographs and Symbols Ext-A both 0), and the gaps do not
        // follow block boundaries -- they are "whatever Unicode version DejaVu
        // froze at, minus everything with an emoji presentation". U+2728 is
        // missing from the middle of an otherwise 91%-covered Dingbats block.
        // So a block-granular range would necessarily lie in one direction or
        // the other, and the two range sets below are instead derived directly
        // from DejaVuSans.ttf's cmap. They PARTITION the old emoji domain: no
        // code point is in both (which would produce a phantom warning for text
        // that renders), and none was dropped (which would be silent tofu).
        // tests/unit/test_font_coverage.js re-derives both sets from the font
        // and fails if either drifts, and prints the corrected ranges.
        // --------------------------------------------------------------
        {
            id: 'emoji',
            label: 'emoji',
            // The emoji/symbol code points DejaVuSans.ttf actually draws.
            // Zero extra download: this font is already loaded for every
            // document. Derived from its cmap -- see the note above.
            pattern: new RegExp('[' +
                // Misc Symbols U+2600-26FF and Dingbats U+2700-27BF, minus the
                // emoji-presentation code points DejaVu has no glyph for.
                '\\u{2600}-\\u{269C}\\u{269E}-\\u{26B8}\\u{26C0}-\\u{26C3}\\u{26E2}' +
                '\\u{2701}-\\u{2704}\\u{2706}-\\u{2709}\\u{270C}-\\u{2727}\\u{2729}-\\u{274B}' +
                '\\u{274D}\\u{274F}-\\u{2752}\\u{2756}\\u{2758}-\\u{275E}\\u{2761}-\\u{2794}' +
                '\\u{2798}-\\u{27AF}\\u{27B1}-\\u{27BE}' +
                // Mahjong / Domino / Playing Cards U+1F000-1F0FF.
                '\\u{1F030}-\\u{1F093}\\u{1F0A0}-\\u{1F0AE}\\u{1F0B1}-\\u{1F0BE}' +
                '\\u{1F0C1}-\\u{1F0CF}\\u{1F0D1}-\\u{1F0DF}' +
                // The dozen pictographs DejaVu happens to have (moon phases, a
                // few animals) out of U+1F300-1F5FF.
                '\\u{1F311}-\\u{1F318}\\u{1F42D}-\\u{1F42E}\\u{1F431}\\u{1F435}' +
                // Emoticons U+1F600-1F64F, minus four later-Unicode additions.
                '\\u{1F600}-\\u{1F623}\\u{1F625}-\\u{1F62B}\\u{1F62D}-\\u{1F640}\\u{1F643}' +
            ']', 'gu'),
            files: ['DejaVuSans.ttf']
        },
        {
            id: 'emoji-pictographic',
            label: 'pictographic emoji',
            // The exact complement of the entry above within the same domain:
            // the emoji DejaVuSans cannot draw. The split is still worth having
            // even now that both halves have a font, because the two fonts are
            // NOT interchangeable: `emoji` costs zero extra bytes (DejaVuSans is
            // always loaded) and this one costs 1.98 MB, so a document with only
            // ☀ and ✂ must not pay for Noto Emoji.
            //
            // MONOCHROME ON PURPOSE — and as of 2026-07-28 that is a COST
            // decision, not an uncertainty. The old note here said the colour
            // path was "unproven". It has now been MEASURED, and it works:
            //
            //   CBDT COLOUR EMOJI DO SURVIVE PDF EXPORT. Forcing this entry to
            //   NotoColorEmoji.ttf embeds it as a **Type 3** font (pdffonts:
            //   "CAAAAA+NotoColorEmoji  Type 3  Custom  emb/sub/uni yes") whose
            //   /CharProcs draw image XObjects — 136x128, 8-bit /DeviceRGB,
            //   /FlateDecode, each with an 8-bit /DeviceGray /SMask. The CBDT
            //   strikes with alpha. Extracted and rendered: real colour glyphs.
            //   Same fixture, same driver, mono vs forced-colour:
            //     mono   23,256 B   CAAAAA+NotoEmoji-Regular  TrueType   0 saturated px
            //     colour 64,738 B   CAAAAA+NotoColorEmoji     Type 3  3,718 saturated px
            //   tofu_check clean in both. Two colour runs were byte-identical.
            //   NOTE `pdfimages -list` prints NOTHING for either PDF, even with
            //   -all: it enumerates page-level resources and these bitmaps live
            //   inside the Type 3 font's own resource dict. It is not the CBDT
            //   test and must not be used as one.
            //
            // So why is this still monochrome? BYTES, and a specific cliff:
            //   - 10.29 MB vs 1.89 MB on the wire (conditional — only documents
            //     containing pictographic emoji fetch either).
            //   - MAX_FONT_BYTES is 24 MB (font_resolver.js). Measured against
            //     the real registry: a Chinese document with emoji comes to
            //     23.41 MB in colour (0.59 MB of headroom) versus 15.01 MB in
            //     mono; add Korean and it is 25.37 MB, i.e. OVER, at which point
            //     applyFontBudget starts SHEDDING fonts. That has already been
            //     seen to strip every Latin face off a document silently.
            //   - Colour is not additive: when offered, VCL prefers it for the
            //     WHOLE emoji domain, including the half DejaVuSans draws for
            //     free today, and DejaVuSans then stops being embedded at all.
            //   - The bitmaps are fixed at 136x128 whatever the point size, so a
            //     large emoji in a print-resolution PDF is upsampling.
            //
            // Switching to colour is therefore a live, evidenced OWNER decision
            // about bandwidth and the budget cliff — not a technical unknown.
            // See docs/backlog/features.md. Do not flip this entry without it.
            //
            // Noto Emoji ships as its upstream VARIABLE file (NotoEmoji[wght].ttf,
            // byte-identical to google/fonts ofl/notoemoji). Its default instance
            // is Regular (fvar default wght=400, usWeightClass 400) and the glyf
            // outlines ARE that instance, so it renders correctly even where the
            // variation tables are ignored. Kept under the upstream name rather
            // than renamed to a static-looking "NotoEmoji-Regular.ttf" precisely
            // because of BUG-17: a filename must not imply a static face.
            pattern: new RegExp('[' +
                '\\u{269D}\\u{26B9}-\\u{26BF}\\u{26C4}-\\u{26E1}\\u{26E3}-\\u{2700}' +
                '\\u{2705}\\u{270A}-\\u{270B}\\u{2728}\\u{274C}\\u{274E}\\u{2753}-\\u{2755}' +
                '\\u{2757}\\u{275F}-\\u{2760}\\u{2795}-\\u{2797}\\u{27B0}\\u{27BF}' +
                '\\u{1F000}-\\u{1F02F}\\u{1F094}-\\u{1F09F}\\u{1F0AF}-\\u{1F0B0}' +
                '\\u{1F0BF}-\\u{1F0C0}\\u{1F0D0}\\u{1F0E0}-\\u{1F2FF}' +
                '\\u{1F300}-\\u{1F310}\\u{1F319}-\\u{1F42C}\\u{1F42F}-\\u{1F430}' +
                '\\u{1F432}-\\u{1F434}\\u{1F436}-\\u{1F5FF}' +
                '\\u{1F624}\\u{1F62C}\\u{1F641}-\\u{1F642}\\u{1F644}-\\u{1FAFF}' +
            ']', 'gu'),
            files: ['NotoEmoji[wght].ttf']
        }
    ];

    /**
     * Detect which non-Latin scripts a text sample contains.
     * @param {string} text - decoded sample of the document's text
     * @param {number} [minHits=1] - occurrences required before a script counts.
     *   Use >1 for untrusted samples (binary heuristics decoded as UTF-16LE can
     *   produce stray code points from non-text bytes).
     * @returns {string[]} script ids, in SCRIPTS order
     */
    function detectScripts(text, minHits) {
        if (!text) return [];
        const need = minHits > 0 ? minHits : 1;
        const found = [];
        for (const s of SCRIPTS) {
            let hits = 0;
            // Fresh regex per call: /g lastIndex must not leak between calls.
            // PRESERVE the pattern's own flags -- this used to hardcode 'g' and
            // silently drop everything else. Any script needing /u (astral-plane
            // \u{...} escapes, i.e. emoji and the CJK extension planes) then threw
            // "Range out of order", and because the throw is caught upstream it
            // disabled detection for EVERY script, not just the new one. Adding a
            // script must not be able to break the others.
            const flags = s.pattern.flags.includes('g') ? s.pattern.flags : s.pattern.flags + 'g';
            const re = new RegExp(s.pattern.source, flags);
            while (re.exec(text) !== null) {
                if (++hits >= need) break;
            }
            if (hits >= need) found.push(s.id);
        }
        return found;
    }

    /**
     * The actual code points of each given script that a text contains.
     *
     * detectScripts() answers "is this script here at all", which is all that is
     * needed to ADD a font. Deciding NOT to fetch a script font needs more: the
     * exact code points, so they can be checked one by one against the cmap of a
     * font the document supplies itself (font_resolver.js, NTH-07). Partial
     * coverage must never suppress, and that comparison is impossible without
     * this list.
     *
     * Uses the same SCRIPTS patterns as detectScripts, so the set checked for
     * coverage can never be narrower than the set that triggered the download.
     *
     * @param {string} text
     * @param {string[]} scriptIds - ids to collect for (others are ignored)
     * @returns {Object<string, number[]>} id -> distinct code points, in the
     *   order first seen. Absent id => none found.
     */
    function scriptCodePoints(text, scriptIds) {
        const out = {};
        if (!text || !scriptIds || !scriptIds.length) return out;
        for (const s of SCRIPTS) {
            if (!scriptIds.includes(s.id)) continue;
            const flags = s.pattern.flags.includes('g') ? s.pattern.flags : s.pattern.flags + 'g';
            const re = new RegExp(s.pattern.source, flags);
            const seen = new Set();
            let m;
            while ((m = re.exec(text)) !== null) seen.add(m[0].codePointAt(0));
            if (seen.size) out[s.id] = Array.from(seen);
        }
        return out;
    }

    /**
     * Font FILE basenames needed to render the given scripts (deduped).
     * @param {string[]} scriptIds
     * @returns {string[]}
     */
    function scriptFontFiles(scriptIds) {
        const ids = scriptIds || [];
        const out = [];
        for (const s of SCRIPTS) {
            if (!ids.includes(s.id)) continue;
            for (const f of s.files) if (!out.includes(f)) out.push(f);
        }
        return out;
    }

    // ------------------------------------------------------------------
    // OOXML THEME FONT COLLECTION: ISO 15924 script tag -> the SCRIPTS id that
    // can answer "does this document contain that script?".
    //
    // WHAT THIS IS FOR. An Office theme's <a:fontScheme> holds two font sets,
    // <a:majorFont> (headings) and <a:minorFont> (body). Each begins with the
    // theme's OWN typefaces -- <a:latin>, <a:ea>, <a:cs> -- and is then followed
    // by a PER-SCRIPT FALLBACK LIST: ~48 <a:font script="Jpan" typeface="游明朝"/>
    // entries, one for every script Windows ships a font for. That list is
    // boilerplate. Word writes all 48 into every theme it saves, whether the
    // document is a Japanese report or an English invoice, and no run can
    // reference an entry by name -- it is consulted only when the text itself
    // contains a character of that script. Harvesting those typefaces as
    // "fonts this document uses" made a pure-English test page download 10.3 MB
    // of Japanese faces (measured on DOCX_TestPage.docx, 2026-07-27).
    //
    // A tag appears below ONLY when detectScripts() can positively see that
    // script in the document's text. An UNLISTED tag is never treated as
    // unused -- we have no detector for it, so absence cannot be proven, and
    // under-fetching a font is tofu. Deliberately unlisted:
    //   * Arab, Hebr, Geor, Armn, Laoo -- no SCRIPTS entry on purpose (DejaVuSans
    //     draws them), so there is nothing to detect them with.
    //   * Viet -- Latin script; its typeface may genuinely render body text.
    //   * Bopo -- Bopomofo is U+3100-312F, which the `han` pattern does NOT
    //     cover. Mapping it to `han` would make "no han detected" look like
    //     evidence about Bopomofo when it is not.
    //   * Uigh (Old Uyghur), Lisu, Osma (Osmanya), Phag (Phags-pa) -- still no
    //     detector: Lisu is drawn by DejaVuSans so it has no SCRIPTS entry, and
    //     the other three are scripts this table deliberately does not carry.
    // Every one of those keeps today's behaviour exactly.
    //
    // GREW 2026-07-29 from 17 tags to 33, as a side effect of the SCRIPTS
    // extension: Tibt, Mong, Yiii, Thaa, Orya, Mlym, the four Syriac tags,
    // Cans, Java, Nkoo, Olck, Sora, Tale, Talu, Tfng and Bugi were on the
    // "cannot detect" list purely because nothing routed to the fonts we
    // already shipped. Each one now lets a theme's boilerplate fallback for
    // that script be pruned from an English document, which is bytes saved,
    // never bytes lost -- the rule is unchanged, only the evidence is better.
    // ------------------------------------------------------------------
    //
    // A value may be a LIST of ids: the tag is unused only when the document
    // contains NONE of them. `hang` needs that -- Korean can arrive precomposed
    // (`hangul`) or NFD-decomposed (`hangul-jamo`, which is what macOS writes),
    // and pruning the Korean theme face on an NFD document because only the
    // other id fired would be exactly the under-fetch this guard exists to stop.
    const THEME_SCRIPT_TAGS = {
        // CJK ideographs + kana. All three tags are covered by the `han` pattern
        // (kana, CJK Unified + Ext A, compatibility ideographs, halfwidth kana).
        jpan: 'han',
        hans: 'han',
        hant: 'han',
        hang: ['hangul', 'hangul-jamo'],
        thai: 'thai',
        deva: 'devanagari',
        beng: 'bengali',
        guru: 'gurmukhi',
        gujr: 'gujarati',
        taml: 'tamil',
        telu: 'telugu',
        knda: 'kannada',
        sinh: 'sinhala',
        mymr: 'myanmar',
        khmr: 'khmer',
        ethi: 'ethiopic',
        cher: 'cherokee',
        // Newly detectable (2026-07-29).
        tibt: 'tibetan',
        mong: 'mongolian',
        yiii: 'yi',
        thaa: 'thaana',
        orya: 'odia',
        mlym: 'malayalam',
        // Syriac has four theme tags for its three writing styles plus the
        // generic one; all four are answered by the same detector.
        syrc: 'syriac',
        syrn: 'syriac',
        syrj: 'syriac',
        syre: 'syriac',
        cans: 'canadian-aboriginal',
        java: 'javanese',
        nkoo: 'nko',
        olck: 'ol-chiki',
        sora: 'sora-sompeng',
        tale: 'tai-le',
        talu: 'new-tai-lue',
        tfng: 'tifinagh',
        bugi: 'buginese'
    };

    /**
     * Is a theme's per-script fallback entry PROVABLY unused by this document?
     *
     * Answers true only on positive evidence of absence: the tag maps to a
     * script we can detect, and the (trusted, non-empty) detection did not find
     * it. Everything else -- an unknown tag, a missing/!array detection, a tag
     * we have no detector for -- answers false, i.e. "keep harvesting it".
     *
     * @param {string} tag - the ISO 15924 value of <a:font script="...">
     * @param {string[]} detectedScriptIds - ids detectScripts() actually found
     * @returns {boolean}
     */
    function themeScriptFallbackUnused(tag, detectedScriptIds) {
        if (!tag || !Array.isArray(detectedScriptIds)) return false;
        const mapped = THEME_SCRIPT_TAGS[String(tag).trim().toLowerCase()];
        if (!mapped) return false;
        // A list means "unused only if NONE of these fired" -- see the note on
        // `hang` above. Absence has to be proven against every id that could
        // have carried the evidence.
        if (Array.isArray(mapped)) return !mapped.some(i => detectedScriptIds.includes(i));
        const id = mapped;
        return !detectedScriptIds.includes(id);
    }

    /**
     * Human-readable labels for detected scripts we have NO font for.
     * @param {string[]} scriptIds
     * @returns {string[]}
     */
    function unsupportedScriptLabels(scriptIds) {
        const ids = scriptIds || [];
        return SCRIPTS.filter(s => ids.includes(s.id) && s.files.length === 0)
                      .map(s => s.label);
    }

    /**
     * Decode a byte sample of a text-ish document (txt/rtf/html) into a string
     * for script detection. Honours a UTF-16 BOM, defaults to UTF-8 (a Latin-1
     * file decodes to replacement chars, which never false-positive a script),
     * and un-escapes the two ways non-ASCII hides in plain-text formats:
     *   RTF   backslash-u26085 followed by an optional space (signed decimal UTF-16 code unit)
     *   HTML  &#26085;  /  &#x65E5;
     * Pure + node-testable. Never throws.
     * @param {ArrayBuffer|Uint8Array} buffer
     * @param {string} [ext] - lowercase file extension (drives un-escaping)
     * @returns {string}
     */
    /**
     * Guess UTF-16 for a buffer that carries NO byte-order mark.
     *
     * Item 10: `UTF16BEWITHOUTBOM.txt` rendered as a page of boxes. The engine
     * decodes it correctly (its text layer is right), but THIS sniff — the one
     * that decides which script fonts to load — saw mojibake, detected no
     * scripts, and so no CJK font was ever requested. The glyphs then had no
     * covering face. Measured: `detectScripts` returned [] on the mojibake and
     * ["han"] on the correct decode.
     *
     * The signal is NUL parity. In UTF-16, ASCII and most Latin text yields one
     * NUL per code unit, always on the same side: `XX 00` little-endian,
     * `00 XX` big-endian. So NULs clustering on odd offsets means LE, on even
     * offsets means BE.
     *
     * Conservative by construction, because guessing wrong here would corrupt
     * the sniff for every other document:
     *   - needs a real population of NULs (a UTF-8 file has none, and returns
     *     null immediately);
     *   - needs a decisive parity split, not a marginal one;
     *   - looks at an even-length prefix so the parity count cannot be skewed by
     *     a trailing byte.
     *
     * @returns {'utf-16le'|'utf-16be'|null} null means "no opinion" — callers
     *          must keep their existing default.
     */
    /**
     * FG-155: is this non-UTF-8 text confidently Simplified Chinese in GB18030/GBK?
     * LibreOffice's own text detection maps an ICU "GB18030" verdict and reads such
     * a file correctly (measured on our WASM build), but the windows-1252 fallback
     * below runs first and turns it into Latin mojibake. Decide it here, and only
     * when the evidence is strong, because other legacy encodings overlap:
     *   1. the bytes decode as gb18030 with {fatal: true};
     *   2. at least 8 double-byte pairs, and >= 95% of them in the GB2312 block
     *      (lead 0xA1-0xF7, trail 0xA1-0xFE). Big5 (trail 0x40-0x7E for about
     *      half its characters), Shift-JIS (lead 0x81-0x9F) and Western text,
     *      where a lone accented byte pairs with an ASCII letter, fail this;
     *   3. >= 5% of all pairs have a lead byte of 0xD0 or above. GB2312's common
     *      hanzi are pinyin-ordered B0-D7, so Chinese reaches past D0 constantly
     *      (中 D6, 在 D4, 这 D5, 一 D2; measured 6-23% on sample texts). EUC-JP
     *      shares the whole A1-FE block, but JIS level-1 kanji end at CF and
     *      EUC-KR Hangul at C8, so Japanese and Korean measured 0%;
     *   4. < 2% of pairs in rows A4/A5, which hold hiragana/katakana in both
     *      GB2312 and EUC-JP. Chinese text practically never uses them, while
     *      Japanese prose is 30-60% kana.
     * Anything that fails keeps today's windows-1252 fallback and its notice.
     * @param {Uint8Array} bytes
     * @returns {boolean}
     */
    function sniffGb18030(bytes, opts) {
        // opts.partial: `bytes` is a PREFIX of the file (the font sniff's sample),
        // so a character cut at the end is not evidence against GB18030.
        const partial = !!(opts && opts.partial);
        let pairs = 0, gb2312 = 0, rowD0 = 0, kana = 0;
        for (let i = 0; i < bytes.length; i++) {
            const b = bytes[i];
            if (b < 0x80) continue;
            const t = bytes[i + 1];
            if (t === undefined) {
                if (partial) break;   // lead byte cut off by the sample end
                return false;
            }
            if (b >= 0x81 && b <= 0xFE && t >= 0x30 && t <= 0x39) {   // 4-byte GB18030
                i += 3;
                continue;
            }
            pairs++;
            if (b >= 0xA1 && b <= 0xF7 && t >= 0xA1 && t <= 0xFE) {
                gb2312++;
                if (b >= 0xD0) rowD0++;
                if (b === 0xA4 || b === 0xA5) kana++;
            }
            i++;
        }
        if (pairs < 8 || gb2312 < pairs * 0.95 || rowD0 < pairs * 0.05 || kana >= pairs * 0.02) {
            return false;
        }
        try {
            new TextDecoder('gb18030', { fatal: true }).decode(bytes, { stream: partial });
        } catch (e) {
            return false;   // invalid sequence, or no gb18030 decoder in this browser
        }
        return true;
    }

    // FG-056: most frequent characters per language, used to tell a correct
    // decode from a mis-decode. Real text hits these constantly; the CJK
    // characters a wrong double-byte decode produces almost never do.
    const COMMON_ZH_HANT = new Set('的一是不了人我在有他這中大來上國個到說們為子和你地出道也時年得就那要下以生會自著去之過家學對可她裡後小麼心多天而能好都然沒日於起還發成事只作當想看文無開手十用主行方又如前所本見經頭面公同三已老從動兩長知民樣現分將外但身些與高意進把法此實回二理美點月明其種聲全工己話兒者向情部正名定女問力機給等幾很業最間新什打便位因重被走電四第門相次東政海口使教西再平真聽世氣信北少關并內加化由卻代軍產入先山五太水萬市眼體別處總才場師書比住員九笑性通目華報立馬命張活難神數件安表原車白應路期叫死常提感金何更反合放做系計或司利受光王果親界及今京務制解各任至清物台象記邊共風戰干接它許八特覺望直服毛林題建南度統色字請交愛讓認算論百吃義科怎元社術結六功指思非流每青管夫連遠資隊跟帶花快條院變聯言權往展該領傳近留紅治決周保達辦運武半候七必城父強步完革深區即求品士轉量空甚眾技輕程告江語英基派滿式李息寫呢識極令黃德收臉錢黨倒未持取設始版雙歷越史商千片容研像找友孩站廣改議形委早房音火際則首單據導影失拿網香似斯專石若兵弟誰校讀志飛觀爭究包組造落視濟喜離雖壞興急');
    const COMMON_KO = new Set('이다는의에하고가을지리기사서한대로자어나도정일시수인적해게구주보내상부전들아장위제성으소원국경회라생식비우무문동공화히연방중미여그니면선계실오신마관거것할있년금개했요세만저분용과와를은요며습니까던때다면입니');
    const COMMON_RU = 'оеаинтсрвлкмдпуяыьгзбчйхжшюцщэфъё';
    const COMMON_RU_TOP10 = new Set(COMMON_RU.slice(0, 10));
    // Russian letter frequencies (%), in COMMON_RU order. Only the all-caps
    // branch below uses them: see sniffLegacyCharset.
    const RU_FREQ = [10.97, 8.45, 8.01, 7.35, 6.70, 6.26, 5.47, 4.73, 4.54, 4.40, 3.49,
        3.21, 2.98, 2.81, 2.62, 2.01, 1.90, 1.74, 1.70, 1.65, 1.59, 1.44, 1.21, 0.97, 0.94,
        0.73, 0.64, 0.48, 0.36, 0.32, 0.26, 0.04, 0.04];
    const RU_INDEX = new Map(Array.from(COMMON_RU, (ch, i) => [ch, i]));

    /** FG-056: user-facing names for the legacy encodings we identify. */
    const LEGACY_CHARSET_NAMES = {
        'gb18030': 'Simplified Chinese (GB18030/GBK)',
        'big5': 'Traditional Chinese (Big5)',
        'shift_jis': 'Japanese (Shift_JIS)',
        'euc-jp': 'Japanese (EUC-JP)',
        'euc-kr': 'Korean (EUC-KR)',
        'windows-1251': 'Cyrillic (Windows-1251)',
        'koi8-r': 'Russian (KOI8-R)',
    };

    /**
     * FG-056: how much of the input sniffLegacyCharset looks at. A verdict on
     * 256 KiB of text is as good as one on 60 MB, and the full-input version
     * measured 16-23 s on a 60 MB CSV, synchronously on the main thread. The
     * caller checks the REST of the file with decodeLegacyOrNull.
     */
    const LEGACY_SNIFF_PREFIX_BYTES = 256 * 1024;

    /**
     * FG-056: identify a legacy East-Asian or Cyrillic encoding confidently, or
     * return null so the caller keeps its windows-1252 fallback. GB18030 is
     * handled first by sniffGb18030 (FG-155). Only the first
     * LEGACY_SNIFF_PREFIX_BYTES are examined. The cut may fall inside a
     * multi-byte character, so a truncated prefix is decoded with {stream: true}:
     * the decoder holds back a trailing partial sequence instead of failing on
     * it, while any invalid sequence before it still throws. (Cutting after the
     * last byte below 0x80 would also be safe, but a prefix whose only ASCII is
     * near its start would shrink to almost nothing.) The verdict covers the
     * prefix only, so callers must decode the whole input with
     * decodeLegacyOrNull.
     *
     * Each candidate must decode with {fatal: true} (double-byte) and then look
     * like real text in its language:
     *   shift_jis / euc-jp  >= 15% kana and >= 90% Japanese characters overall;
     *   euc-kr              >= 60% Hangul syllables, >= 25% of them common ones;
     *   big5                >= 85% CJK, no kana, >= 20% common Traditional chars;
     *   windows-1251/koi8-r >= 50% of letters in high bytes (Cyrillic text, not
     *                       accented Western text), >= 85% Cyrillic after decode,
     *                       a consistent case (>= 65% lower OR >= 65% upper, so an
     *                       all-caps CSV qualifies), >= 45% of letters among the
     *                       10 most frequent Russian ones, and that share at least
     *                       0.1 above the other Cyrillic decode's. A wrong
     *                       1251/KOI8-R decode swaps case and scrambles letter
     *                       frequencies (measured ~0.3-0.4 vs ~0.6-0.8).
     *                       All-caps output is ALSO what lowercase Greek
     *                       (windows-1253) and Hebrew (windows-1255) become under
     *                       KOI8-R, and Greek maps almost letter-for-letter onto
     *                       Russian (alpha->A, epsilon->E, omicron->O ...), so the
     *                       upper-case branch further needs the letter distribution
     *                       to match Russian's: cosine >= 0.85 (measured 0.90-0.94
     *                       on Russian/Ukrainian/Bulgarian prose, 0.80 Greek, 0.68
     *                       Hebrew). Short all-caps text (a lone header row) cannot
     *                       reach that and is refused.
     * Candidates that qualify are then ranked by their OWN language's evidence,
     * not by a shared "looks like CJK" share that a wrong decode also earns:
     * kana share (Japanese), Hangul share (Korean), common-Traditional share
     * (Big5), top-10-letter share (Cyrillic). Top two within 0.05: null.
     * Needs at least 8 non-ASCII bytes.
     * @param {Uint8Array} bytes
     * @returns {'shift_jis'|'euc-jp'|'euc-kr'|'big5'|'windows-1251'|'koi8-r'|null}
     */
    function sniffLegacyCharset(bytes, opts) {
        // opts.partial: the caller's `bytes` is itself a prefix (the font sniff's
        // 256 KiB sample, exactly LEGACY_SNIFF_PREFIX_BYTES long), so a trailing
        // cut character must be held back even when no further cut happens here.
        const partial = !!(opts && opts.partial) || bytes.length > LEGACY_SNIFF_PREFIX_BYTES;
        const sample = partial ? bytes.subarray(0, LEGACY_SNIFF_PREFIX_BYTES) : bytes;

        let high = 0, asciiLetters = 0;
        for (let i = 0; i < sample.length; i++) {
            const b = sample[i];
            if (b >= 0x80) high++;
            else if ((b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)) asciiLetters++;
        }
        if (high < 8) return null;
        const decode = (enc) => {
            try { return new TextDecoder(enc, { fatal: true }).decode(sample, { stream: partial }); }
            catch (e) { return null; }
        };
        const best = [];

        // Double-byte East-Asian candidates.
        for (const enc of ['shift_jis', 'euc-jp', 'euc-kr', 'big5']) {
            const text = decode(enc);
            if (text === null) continue;
            let n = 0, kana = 0, cjk = 0, hangul = 0, punct = 0, commonZh = 0, commonKo = 0;
            for (const ch of text) {
                const c = ch.codePointAt(0);
                if (c < 0x80) continue;
                n++;
                if (c >= 0x3040 && c <= 0x30FF) kana++;
                else if (c >= 0x4E00 && c <= 0x9FFF) { cjk++; if (COMMON_ZH_HANT.has(ch)) commonZh++; }
                else if (c >= 0xAC00 && c <= 0xD7A3) { hangul++; if (COMMON_KO.has(ch)) commonKo++; }
                else if ((c >= 0x3000 && c <= 0x303F) || (c >= 0xFF00 && c <= 0xFFEF)) punct++;
            }
            if (n < 4) continue;
            if ((enc === 'shift_jis' || enc === 'euc-jp')
                && kana >= 0.15 * n && (kana + cjk + punct) >= 0.9 * n) {
                best.push([enc, kana / n]);
            } else if (enc === 'euc-kr' && hangul >= 0.6 * n && commonKo >= 0.25 * hangul) {
                best.push([enc, hangul / n]);
            } else if (enc === 'big5' && kana === 0 && (cjk + punct) >= 0.85 * n
                       && commonZh >= 0.2 * cjk) {
                best.push([enc, commonZh / n]);
            }
        }

        // Single-byte Cyrillic: only when most letters are high bytes.
        if (high >= 0.5 * (high + asciiLetters)) {
            const cyrillic = [];
            for (const enc of ['windows-1251', 'koi8-r']) {
                const text = decode(enc);   // single-byte: cannot fail
                if (text === null) continue;
                let n = 0, cyr = 0, lower = 0, upper = 0, common = 0;
                const counts = new Array(RU_FREQ.length).fill(0);
                for (const ch of text) {
                    const c = ch.codePointAt(0);
                    if (c < 0x80) continue;
                    n++;
                    if (c >= 0x0400 && c <= 0x04FF) {
                        cyr++;
                        const lc = ch.toLowerCase();
                        if (lc !== ch) upper++;
                        else if (ch.toUpperCase() !== ch) lower++;
                        if (COMMON_RU_TOP10.has(lc)) common++;
                        const k = RU_INDEX.get(lc);
                        if (k !== undefined) counts[k]++;
                    }
                }
                let ok = cyr > 0 && cyr >= 0.85 * n && common >= 0.45 * cyr;
                if (ok && lower < 0.65 * cyr) {
                    let dot = 0, oo = 0, ff = 0;
                    for (let k = 0; k < counts.length; k++) {
                        dot += counts[k] * RU_FREQ[k];
                        oo += counts[k] * counts[k];
                        ff += RU_FREQ[k] * RU_FREQ[k];
                    }
                    ok = upper >= 0.65 * cyr && oo > 0 && dot / Math.sqrt(oo * ff) >= 0.85;
                }
                cyrillic.push([enc, cyr > 0 ? common / cyr : 0, ok]);
            }
            for (const [enc, score, ok] of cyrillic) {
                const other = cyrillic.find(o => o[0] !== enc);
                if (ok && (!other || score - other[1] >= 0.1)) best.push([enc, score]);
            }
        }

        if (best.length === 0) return null;
        best.sort((a, b) => b[1] - a[1]);
        // Two candidates whose own evidence is alike: do not guess.
        if (best.length > 1 && best[0][1] - best[1][1] < 0.05) return null;
        return best[0][0];
    }

    /**
     * FG-056: decode the WHOLE input in the encoding sniffLegacyCharset chose
     * from a prefix, or return null if any byte anywhere is invalid in it. The
     * caller then takes its windows-1252 path (with its notice) exactly as if
     * the sniff had found nothing; a non-fatal decode here would hand the user
     * U+FFFD for whatever lay past the sniffed prefix, without a word.
     * @param {Uint8Array} bytes
     * @param {string} enc
     * @returns {string|null}
     */
    function decodeLegacyOrNull(bytes, enc) {
        try { return new TextDecoder(enc, { fatal: true }).decode(bytes); }
        catch (e) { return null; }
    }

    function sniffUtf16WithoutBom(bytes, opts) {
        if (!bytes || bytes.length < 16) return null;
        // GATE 1: never reinterpret something that is already valid UTF-8. This
        // is what makes the heuristic safe for every other document — a UTF-8
        // file, ASCII or not, leaves here immediately.
        // CB-003: delimited text (CSV/TSV) may skip it with { allowValidUtf8: true }.
        // ASCII-only UTF-16 IS valid UTF-8 (NUL is a legal byte), and a NUL never
        // occurs in a genuine CSV, so gates 2 and 3 alone decide there.
        if (!(opts && opts.allowValidUtf8) && isValidUtf8(bytes)) return null;
        const limit = Math.min(bytes.length, 4096) & ~1;   // even-length prefix
        let even = 0, odd = 0;
        for (let i = 0; i < limit; i++) {
            if (bytes[i] === 0x00) { if (i % 2 === 0) even++; else odd++; }
        }
        // GATE 2: enough NULs to mean something. Measured on the real fixtures:
        // CJK-heavy UTF-16 carries NULs only for its ASCII runs, so the SHARE is
        // tiny (0.9% on UTF16BEWITHOUTBOM.txt) while the SPLIT is absolute
        // (11 even, 0 odd). Thresholding on share would have missed exactly the
        // documents this exists for — the first version of this function did.
        if (even + odd < 4) return null;
        // GATE 3: the split must be decisive. Interleaved single-byte text does
        // not produce an 8:1 parity ratio in its NULs.
        if (odd === 0 || even > odd * 8) return 'utf-16be';
        if (even === 0 || odd > even * 8) return 'utf-16le';
        return null;
    }

    /** What the script sniff reads differently from the decoded bytes (shared by the head sample and the whole-file scan). */
    function unescapeSampleText(text, e, encoding) {
        // FG-140: transcodeLegacyTextInput composes conjoining Jamo in UTF-8
        // .txt; the sniff must see the same syllables, or it picks the Jamo
        // entry (no font) and the composed text is drawn without NanumGothic.
        if (e === 'txt' && encoding === 'utf-8') return composeConjoiningJamo(text);
        if (e === 'rtf') {
            return text.replace(/\\u(-?\d+)\s?/g, (m, n) => {
                let cu = parseInt(n, 10);
                if (Number.isNaN(cu)) return m;
                if (cu < 0) cu += 65536;           // RTF writes >32767 as negative
                if (cu < 0 || cu > 0xFFFF) return m;
                return String.fromCharCode(cu);
            });
        }
        if (e === 'html' || e === 'htm') {
            return text.replace(/&#(x[0-9a-fA-F]+|\d+);/g, (m, n) => {
                const cp = n[0] === 'x' || n[0] === 'X'
                    ? parseInt(n.slice(1), 16)
                    : parseInt(n, 10);
                if (Number.isNaN(cp) || cp < 0 || cp > 0x10FFFF) return m;
                return String.fromCodePoint(cp);
            });
        }
        return text;
    }

    // A script that first appears after the head sample must still get its font. No SCRIPTS pattern
    // matches below this code point (unit test), so everything under it can be skipped.
    const SCRIPT_CHAR_FLOOR = 0x0530;

    /** Add every distinct character of `text` that any script pattern could match to `found`. */
    function addScriptChars(text, found) {
        const re = /[\u0530-\u{10FFFF}]+/gu;
        let m;
        while ((m = re.exec(text)) !== null) {
            for (const ch of m[0]) found.add(ch);
        }
        return found;
    }

    /**
     * Every distinct character a script pattern could match, from the WHOLE of a text-like input
     * (txt, csv, tsv, rtf, html and unknown types), decoded chunk by chunk as the head sample is, with the
     * encoding judged on the whole file. detectScripts() on the result answers "which scripts are in
     * this file" in bounded memory. Returns '' on any failure (the head sample's verdict stands).
     * @param {ArrayBuffer|Uint8Array} buffer
     * @param {string} ext
     * @param {number} [chunkBytes] - for tests
     * @returns {string}
     */
    function wholeFileScriptChars(buffer, ext, chunkBytes) {
        try {
            const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || new ArrayBuffer(0));
            const e = (ext || '').toLowerCase();
            let encoding = 'utf-8';
            if (e === 'txt' || e === 'csv' || e === 'tsv') {
                encoding = detectCsvEncoding(bytes).encoding || 'utf-8';
            } else if (bytes.length >= 2) {
                if (bytes[0] === 0xFF && bytes[1] === 0xFE) encoding = 'utf-16le';
                else if (bytes[0] === 0xFE && bytes[1] === 0xFF) encoding = 'utf-16be';
                else encoding = sniffUtf16WithoutBom(bytes) || 'utf-8';
            }
            const decoder = new TextDecoder(encoding, { fatal: false });
            const step = chunkBytes > 0 ? chunkBytes : 1024 * 1024;
            const found = new Set();
            let held = '';
            for (let off = 0; off < bytes.length; off += step) {
                const more = off + step < bytes.length;
                const text = held + decoder.decode(bytes.subarray(off, off + step), { stream: more });
                // Do not cut an escape (RTF \uN, HTML &#N;) or a run of conjoining Jamo in two.
                let cut = text.length;
                if (more) {
                    const mark = e === 'rtf' ? '\\' : (e === 'html' || e === 'htm') ? '&' : null;
                    if (mark) {
                        const i = text.lastIndexOf(mark);
                        if (i >= 0 && text.length - i < 16) cut = i;
                    }
                    // Hold back the last conjoining syllable whole: from its leading consonant.
                    for (let i = cut - 1; i >= 0 && cut - i <= 8; i--) {
                        const c = text.charCodeAt(i);
                        if (c < 0x1100 || c > 0x11FF) break;
                        if (c <= 0x115F) { cut = i; break; }
                    }
                }
                held = text.slice(cut);
                addScriptChars(unescapeSampleText(text.slice(0, cut), e, encoding), found);
            }
            return Array.from(found).join('');
        } catch (err) {
            return '';
        }
    }

    function decodeTextSample(buffer, ext) {
        try {
            const bytes = buffer instanceof Uint8Array
                ? buffer
                : new Uint8Array(buffer || new ArrayBuffer(0));
            let encoding = 'utf-8';
            if (bytes.length >= 2) {
                if (bytes[0] === 0xFF && bytes[1] === 0xFE) encoding = 'utf-16le';
                else if (bytes[0] === 0xFE && bytes[1] === 0xFF) encoding = 'utf-16be';
                else {
                    // No BOM. UTF-16 without one is a real, supported input
                    // (documents/libreoffice_tests/UTF16*WITHOUTBOM.txt), and
                    // reading it as UTF-8 yields mojibake in which no script can
                    // be detected — which is how CJK text ended up with no font
                    // and rendered as boxes. Only overrides when decisive.
                    const guess = sniffUtf16WithoutBom(bytes);
                    if (guess) encoding = guess;
                }
            }
            // FG-056: a legacy-encoded .txt/.csv is decoded for conversion by
            // transcodeLegacyTextInput / the CSV fast path. The script sniff must
            // read it the SAME way, or it picks fonts for text that is not there:
            // Shift-JIS read as UTF-8 detected Yi, so the PDF shipped Noto Sans Yi
            // and every Japanese character was lost although the transcode was
            // right. The sample is a prefix, so UTF-8 validity is tested in stream
            // mode (a character cut at the end is not an error), and the legacy
            // decode is non-fatal (detection only; the conversion decodes strictly).
            const e0 = (ext || '').toLowerCase();
            if (encoding === 'utf-8' && (e0 === 'txt' || e0 === 'csv' || e0 === 'tsv')) {
                let validUtf8 = true;
                try { new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true }); }
                catch (err) { validUtf8 = false; }
                if (!validUtf8 && bytes.indexOf(0) === -1) {
                    // { partial: true }: the sample is a prefix (Fable review): a
                    // multi-byte character cut by the sample end must not fail the
                    // fatal decodes, or ~half of all legacy CJK files over 256 KiB
                    // would sniff as windows-1252 and load no CJK font.
                    encoding = sniffGb18030(bytes, { partial: true }) ? 'gb18030'
                        : (sniffLegacyCharset(bytes, { partial: true }) || 'windows-1252');
                }
            }
            let text = new TextDecoder(encoding, { fatal: false }).decode(bytes);

            return unescapeSampleText(text, (ext || '').toLowerCase(), encoding);
        } catch (err) {
            return '';
        }
    }

    // ------------------------------------------------------------------
    // BUG-12 (encoding half) — legacy single-byte plain text
    //
    // This build reads plain text as UTF-8 unconditionally. Under Emscripten,
    // `osl_getThreadTextEncoding()` is always UTF-8 (musl), and LibreOffice's
    // ICU charset detector (`iodetect.cxx`) only maps UTF-8 / UTF-16 / GB18030 —
    // an ISO-8859-1 / Windows-1252 verdict is discarded as DONTKNOW. So a
    // legacy-encoded .txt has every non-ASCII byte turned into U+FFFD: the
    // characters are destroyed before any font is ever consulted.
    //
    // The fix is on this side of the bridge: decode the bytes ourselves and hand
    // the worker UTF-8 with a BOM. The BOM takes the deterministic branch in
    // `iodetect.cxx` (no detection runs at all) and is stripped before rendering
    // by RTL_TEXTTOUNICODE_FLAGS_GLOBAL_SIGNATURE in `parasc.cxx`, so no stray
    // glyph reaches the user.
    //
    // The BOM sniff and the strict-UTF-8 probe are shared with csv_fast_path.js
    // (which needed exactly the same decision for its own decodeBuffer) so there
    // is one definition of "is this UTF-8, and if not what do we assume".
    // ------------------------------------------------------------------

    /**
     * Extensions this transcode may touch. Deliberately just `txt`:
     *   - rtf declares its own codepage in-band (`\ansicpg`) and starts with the
     *     `{\rtf1` signature a BOM would break;
     *   - html declares its own charset (`<meta charset>`);
     *   - csv on the WASM path is handed an explicit charset by the bridge, and
     *     a BOM would land in the first cell;
     *   - every other input is ZIP (docx/xlsx/pptx/od*), OLE2 (doc/xls/ppt) or
     *     PDF — binary containers that transcoding would corrupt outright.
     * Adding an entry here means proving the format tolerates a UTF-8 BOM AND
     * has no in-band encoding declaration of its own.
     */
    /**
     * BUG-31: count HTML form controls that CARRY A VALUE. NO LONGER DRIVES ANY NOTICE: since
     * FG-040 the worker draws the controls as text (flattenHtmlFormControls), so there is no loss
     * to report. Kept exported, unchanged, because ConversionProtocol is the MCP host's
     * contract (add rather than remove); nothing in this repository calls it. Pure and bounded:
     * a regex scan of the markup, no DOM. Counts what a reader would miss:
     *   <input> with a non-empty value= or `checked` (not hidden/submit/button/reset/image),
     *   <textarea> with non-blank content, <select> with an <option selected>.
     * @param {string} html
     * @returns {{count: number, kinds: string[]}}
     */
    function countHtmlFormValues(html) {
        const text = String(html || '');
        let count = 0;
        const kinds = new Set();
        const inputRe = /<input\b([^>]*)>/gi;
        let m;
        while ((m = inputRe.exec(text)) !== null) {
            const attrs = m[1];
            const type = (/\btype\s*=\s*["']?([a-z-]+)/i.exec(attrs) || [])[1];
            if (type && /^(hidden|submit|button|reset|image)$/i.test(type)) continue;
            const value = /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
            const hasValue = value && (value[1] || value[2] || value[3] || '').trim() !== '';
            const checked = /\bchecked\b/i.test(attrs);
            if (hasValue || checked) { count++; kinds.add('input'); }
        }
        const taRe = /<textarea\b[^>]*>([\s\S]*?)<\/textarea>/gi;
        while ((m = taRe.exec(text)) !== null) {
            if (m[1].trim() !== '') { count++; kinds.add('textarea'); }
        }
        const selRe = /<select\b[^>]*>([\s\S]*?)<\/select>/gi;
        while ((m = selRe.exec(text)) !== null) {
            if (/<option\b[^>]*\bselected\b/i.test(m[1])) { count++; kinds.add('select'); }
        }
        return { count, kinds: Array.from(kinds) };
    }

    // ------------------------------------------------------------------
    // FG-040: HTML form controls drawn as text.
    //
    // The engine drops every control of an HTML <form>: its form object cannot be
    // created in WebAssembly (18 builds, 2026-08, never found why the attempt then trapped), so
    // `<input value="John Doe">` was lost and a <select> listed all its options. Rather than
    // patch the engine, the worker flattens the controls to plain text BEFORE the engine reads
    // the page (FG-040 record, "What would close it", option 3). The look is ours, not
    // LibreOffice's widgets: a bordered box for fields and selects, ☑/☐ and ◉/○ for check boxes
    // and radio buttons (numeric character references, so the inserted bytes are ASCII and any
    // ASCII-compatible charset is safe).
    //
    // BYTE-LEVEL, NOT A DOM. Every byte outside a rewritten control is returned unchanged
    // (the same buffer when nothing is rewritten): the scan never decodes the document, so a
    // charset the page declares is irrelevant, and a tag it cannot parse is left exactly as it
    // was. UTF-16/32 pages (a BOM, or NUL bytes up front) are not touched. ISO-2022-JP and HZ
    // are the only charsets whose double-byte text can contain a 0x3C byte; a false match
    // needs the exact bytes "<input" or "<select" inside such text.
    //
    // BOUNDED. A work budget (8 x the input) ends the scan on pathological markup (a million
    // unterminated tags would otherwise be quadratic); the rest is copied verbatim.
    // ------------------------------------------------------------------
    const FLATTEN_MAX_BYTES = 50 * 1024 * 1024;
    const FLATTEN_BOX_STYLE = 'border:1px solid #808080;padding:1px 6px';
    const FLATTEN_EMPTY_FILL = '&nbsp;'.repeat(12);
    // Inputs left exactly as they are: no value to draw, or the control is a button whose
    // caption the engine already prints.
    const FLATTEN_SKIP_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'file', 'range', 'color']);
    // Elements whose content is text, not markup: nothing inside them is a control.
    const FLATTEN_RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);

    function flatIsWs(c) { return c === 0x20 || c === 0x09 || c === 0x0A || c === 0x0D || c === 0x0C; }
    function flatAlnum(c) { return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A); }
    function flatEscape(v) { return v.replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
    // HTML whitespace is ASCII only: [\t\n\f\r ]. NEVER JS `\s` or String.trim() on these strings: the string is the page's
    // BYTES (one char per byte), and `\s`/trim() count U+00A0, i.e. the byte 0xA0, which is a UTF-8 CONTINUATION byte
    // ("à" is C3 A0, "Р" is D0 A0, many CJK characters end in A0): stripping it corrupts the text (WAF review of #712).
    function flatTrim(v) {
        let a = 0, b = v.length;
        while (a < b && flatIsWs(v.charCodeAt(a))) a++;
        while (b > a && flatIsWs(v.charCodeAt(b - 1))) b--;
        return v.slice(a, b);
    }
    function flatCollapse(v) { return flatTrim(v.replace(/[\t\n\f\r ]+/g, ' ')); }

    /** Cheap pre-scan: is there any "<input" or "<select" at all (any case)? */
    function flatHasControl(bytes) {
        const n = bytes.length - 6;
        for (let i = 0; i < n; i++) {
            if (bytes[i] !== 0x3C) continue;
            const c = bytes[i + 1] | 0x20;
            if (c === 0x69 && (bytes[i + 2] | 0x20) === 0x6E && (bytes[i + 3] | 0x20) === 0x70
                && (bytes[i + 4] | 0x20) === 0x75 && (bytes[i + 5] | 0x20) === 0x74) return true;
            if (c === 0x73 && (bytes[i + 2] | 0x20) === 0x65 && (bytes[i + 3] | 0x20) === 0x6C
                && (bytes[i + 4] | 0x20) === 0x65 && (bytes[i + 5] | 0x20) === 0x63 && (bytes[i + 6] | 0x20) === 0x74) return true;
        }
        return false;
    }

    /**
     * Parse the attributes of the start tag whose name ended at `k`.
     * @returns {{attrs: Map<string,string>, end: number}|null} `end` is just past '>'; null when
     *   the tag is not terminated (an unclosed quote, or no '>').
     */
    function flatScanTag(s, k, budget) {
        const attrs = new Map();
        const n = s.length;
        while (k < n) {
            if (budget.work++ > budget.limit) return null;
            let c = s.charCodeAt(k);
            if (c === 0x3E) return { attrs, end: k + 1 };
            if (flatIsWs(c) || c === 0x2F) { k++; continue; }
            const ns = k;
            while (k < n) {
                c = s.charCodeAt(k);
                if (flatIsWs(c) || c === 0x2F || c === 0x3E || c === 0x3D) break;
                k++;
            }
            if (k === ns) { k++; continue; }                       // a stray '='
            const name = s.slice(ns, k).toLowerCase();
            let p = k;
            while (p < n && flatIsWs(s.charCodeAt(p))) p++;
            let value = '';
            if (p < n && s.charCodeAt(p) === 0x3D) {
                p++;
                while (p < n && flatIsWs(s.charCodeAt(p))) p++;
                const q = s.charCodeAt(p);
                if (q === 0x22 || q === 0x27) {
                    const e = s.indexOf(q === 0x22 ? '"' : "'", p + 1);
                    if (e < 0) return null;                        // unclosed quote: not a tag we can read
                    budget.work += e - p;
                    value = s.slice(p + 1, e);
                    k = e + 1;
                } else {
                    let e = p;
                    while (e < n) { const cc = s.charCodeAt(e); if (flatIsWs(cc) || cc === 0x3E) break; e++; }
                    value = s.slice(p, e);
                    k = e;
                }
            }
            if (!attrs.has(name)) attrs.set(name, value);
        }
        return null;
    }

    function flatBox(text) {
        return '<span style="' + FLATTEN_BOX_STYLE + '">' + (text === '' ? FLATTEN_EMPTY_FILL : text) + '</span>';
    }

    /** The replacement for one <input>, or null to leave it alone. */
    function flatRenderInput(attrs) {
        const type = flatTrim(attrs.get('type') || 'text').toLowerCase();
        if (FLATTEN_SKIP_TYPES.has(type)) return null;
        if (type === 'checkbox') return attrs.has('checked') ? '&#9745;' : '&#9744;';
        if (type === 'radio') return attrs.has('checked') ? '&#9673;' : '&#9675;';
        const v = attrs.get('value') || '';
        if (type === 'password') return flatBox('&#8226;'.repeat(Math.min(v.length, 32)));   // never the secret
        return flatBox(flatTrim(v) === '' ? '' : flatEscape(v));
    }

    /** The text a <select> shows: its selected option(s), or the first option. */
    function flatSelectText(inner, selectAttrs, budget) {
        const options = [];
        let i = 0;
        while (i < inner.length) {
            const lt = inner.indexOf('<', i);
            if (lt < 0) break;
            if (inner.startsWith('<!--', lt)) { const e = inner.indexOf('-->', lt + 4); i = e < 0 ? inner.length : e + 3; continue; }
            let j = lt + 1;
            while (j < inner.length && flatAlnum(inner.charCodeAt(j))) j++;
            const name = inner.slice(lt + 1, j).toLowerCase();
            if (name !== 'option') { i = j > lt + 1 ? j : lt + 1; continue; }
            const t = flatScanTag(inner, j, budget);
            if (!t) { i = j; continue; }
            const nextLt = inner.indexOf('<', t.end);
            const raw = inner.slice(t.end, nextLt < 0 ? inner.length : nextLt);
            let text = flatCollapse(raw);
            if (text === '') text = flatTrim(t.attrs.get('label') || '');
            options.push({ text: flatEscape(text), selected: t.attrs.has('selected'), disabled: t.attrs.has('disabled') });
            i = t.end;
        }
        if (selectAttrs.has('multiple')) return options.filter((o) => o.selected).map((o) => o.text).join(', ');
        const chosen = options.filter((o) => o.selected);
        if (chosen.length) return chosen[chosen.length - 1].text;           // the last `selected` wins
        const first = options.find((o) => !o.disabled) || options[0];
        return first ? first.text : '';
    }

    /**
     * FG-040: replace the <input> and <select> controls of an HTML page with text that shows
     * their value and state. Pure; byte-preserving outside the replaced controls.
     * @param {Uint8Array|ArrayBuffer} input the HTML bytes
     * @returns {{bytes: Uint8Array, changed: boolean, count: number,
     *            spans: Array<[number, number, string]>, reason: (string|null), budgetExhausted: boolean}}
     *   `bytes` is `input` itself when nothing changed; `spans` lists [start, end, replacement]
     *   in input coordinates (for tests); `reason` says why a page was left untouched.
     */
    function flattenHtmlFormControls(input) {
        const bytes = input instanceof Uint8Array ? input : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
        const none = (reason, extra) => Object.assign({ bytes: input, changed: false, count: 0, spans: [], reason: reason || null, budgetExhausted: false }, extra);
        if (!bytes || bytes.length === 0) return none(null);
        if (bytes.length > FLATTEN_MAX_BYTES) return none('too-large');
        if ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF)) return none('utf16');
        for (let i = 0, m = Math.min(bytes.length, 64); i < m; i++) if (bytes[i] === 0) return none('utf16');
        if (!flatHasControl(bytes)) return none(null);

        let s = '';
        for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        const ls = s.toLowerCase();                       // same length: every code unit is <= 0xFF
        const budget = { work: 0, limit: 8 * s.length + 1024 };
        const out = [];
        const spans = [];
        let copied = 0;                                   // everything before this offset is in `out`
        const replace = (start, end, text) => {
            out.push(s.slice(copied, start), text);
            spans.push([start, end, text]);
            copied = end;
        };

        let i = 0;
        while (i < s.length && budget.work < budget.limit) {
            const lt = s.indexOf('<', i);
            if (lt < 0) break;
            budget.work += lt - i + 1;
            if (s.startsWith('<!--', lt)) { const e = s.indexOf('-->', lt + 4); i = e < 0 ? s.length : e + 3; continue; }
            const c1 = s.charCodeAt(lt + 1);
            if (c1 === 0x21 || c1 === 0x3F) { const e = s.indexOf('>', lt + 2); i = e < 0 ? s.length : e + 1; continue; }
            if (c1 === 0x2F) { i = lt + 2; continue; }
            let j = lt + 1;
            while (j < s.length && flatAlnum(s.charCodeAt(j))) j++;
            const name = ls.slice(lt + 1, j);
            const d = s.charCodeAt(j);
            if (!name || !(j >= s.length || flatIsWs(d) || d === 0x2F || d === 0x3E)) { i = j > lt + 1 ? j : lt + 1; continue; }

            if (name === 'plaintext') break;               // the rest of the page is text
            if (FLATTEN_RAW_TEXT.has(name)) {
                const t = flatScanTag(s, j, budget);
                if (!t) { i = j; continue; }
                const e = ls.indexOf('</' + name, t.end);
                i = e < 0 ? s.length : e;
                continue;
            }
            const t = flatScanTag(s, j, budget);
            if (!t) { i = j; continue; }
            if (name === 'input') {
                const rep = flatRenderInput(t.attrs);
                if (rep !== null) replace(lt, t.end, rep);
                i = t.end;
            } else if (name === 'select') {
                // The search is charged to the work budget, so many selects with a distant or missing
                // close cannot make the scan quadratic: past the budget the rest is copied verbatim.
                const ce = ls.indexOf('</select', t.end);
                budget.work += (ce < 0 ? s.length : ce) - t.end;
                const gt = ce < 0 ? -1 : s.indexOf('>', ce);
                const inner = ce < 0 ? '' : s.slice(t.end, ce);
                if (ce < 0 || gt < 0 || ls.indexOf('<select', t.end) !== -1 && ls.indexOf('<select', t.end) < ce) { i = t.end; continue; }
                replace(lt, gt + 1, flatBox(flatSelectText(inner, t.attrs, budget)));
                i = gt + 1;
            } else {
                i = t.end;
            }
        }
        const budgetExhausted = i < s.length && budget.work >= budget.limit;   // the scan stopped early: the rest is verbatim
        if (spans.length === 0) return none(budgetExhausted ? 'budget' : null, { budgetExhausted });
        out.push(s.slice(copied));
        const joined = out.join('');
        const res = new Uint8Array(joined.length);
        for (let k = 0; k < joined.length; k++) res[k] = joined.charCodeAt(k);
        return { bytes: res, changed: true, count: spans.length, spans, reason: budgetExhausted ? 'budget' : null, budgetExhausted };
    }

    // ------------------------------------------------------------------
    // Font rights: ONE implementation (moved here from font_extractor.js for NTH-13; the page, the conversion
    // worker and the MCP host all call it, and the worker does not load font_extractor.js).
    // The rule is docs/fonts/embedded-font-rights.md; the engine applies the same one to the fonts embedded in an
    // Office/ODF/PDF file (engine/patches/*embedded-fonts-pdf-only-viewing-rights-wasm.patch).
    // ------------------------------------------------------------------
    const FSTYPE_EDITABLE_BIT = 0x08;

    /**
     * Read OS/2 fsType from sfnt bytes. Returns null when the font cannot be read.
     * A readable font with NO rights information (no OS/2 table, or one shorter than the
     * 42 bytes the engine requires) returns 0: the engine reads it as Installable
     * (GetTTGlobalFontInfo leaves typeFlags 0), and so does the owner's rule
     * (docs/fonts/embedded-font-rights.md: the user supplied the file).
     */
    function readSfntFsType(bytes) {
        try {
            if (!bytes || bytes.length < 12) return null;
            const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const tag0 = dv.getUint32(0);
            // 0x00010000 (TrueType), 'true', 'OTTO'. Reject anything else.
            if (tag0 !== 0x00010000 && tag0 !== 0x74727565 && tag0 !== 0x4F54544F) return null;
            const numTables = dv.getUint16(4);
            for (let i = 0; i < numTables; i++) {
                const rec = 12 + i * 16;
                if (rec + 16 > bytes.length) return null;
                const tag = String.fromCharCode(
                    bytes[rec], bytes[rec + 1], bytes[rec + 2], bytes[rec + 3]);
                if (tag === 'OS/2') {
                    const off = dv.getUint32(rec + 8);
                    // The engine clamps a table that runs past the end of the file to what
                    // is there (sft.cxx, "Check the table offsets"), and ignores an OS/2
                    // table under 42 bytes (GetTTGlobalFontInfo): fsType then reads 0.
                    const len = off >= bytes.length ? 0 : Math.min(dv.getUint32(rec + 12), bytes.length - off);
                    if (len < 42) return 0;
                    return dv.getUint16(off + 8);   // fsType is at +8 within OS/2
                }
            }
            return 0;                               // no OS/2 table: no rights information
        } catch (e) {
            return null;
        }
    }

    /**
     * The engine's rights rule, mirrored exactly:
     *  - usage permission (bits 0-3): when several are set, the LEAST restrictive wins
     *    (OpenType OS/2 spec, fsType, "Version differences"), so 0x0A and 0x0E are
     *    Editable; only Restricted on its own (0x02) is "not used";
     *  - every output: Installable, Editable or Preview & Print (owner, 2026-10-22);
     *  - 0x100 (no subsetting) refuses only where the font is subsetted: PDF output;
     *  - 0x200 (bitmap embedding only) refuses for every output.
     * A font with no rights information arrives as 0 (readSfntFsType). Unknown (null) is refused: fail safe.
     */
    const FSTYPE_RESTRICTED_BIT = 0x0002;
    const FSTYPE_PREVIEW_PRINT_BIT = 0x0004;
    const FSTYPE_NO_SUBSETTING_BIT = 0x0100;
    const FSTYPE_BITMAP_ONLY_BIT = 0x0200;
    function engineWillAcceptEmbedded(fsType, pdfOnly) {
        if (!Number.isInteger(fsType) || fsType < 0 || fsType > 0xFFFF) return false;   // unknown: fail safe
        if (fsType & FSTYPE_BITMAP_ONLY_BIT) return false;
        if (pdfOnly && (fsType & FSTYPE_NO_SUBSETTING_BIT)) return false;
        if (fsType & FSTYPE_EDITABLE_BIT) return true;            // least restrictive wins
        if (fsType & FSTYPE_PREVIEW_PRINT_BIT) return true;       // every output (owner, 2026-10-22)
        if (fsType & FSTYPE_RESTRICTED_BIT) return false;          // Restricted alone
        return true;                                               // Installable
    }

    // ------------------------------------------------------------------
    // NTH-13: web fonts carried in an HTML page's own CSS (@font-face with a data: URL).
    //
    // Writer's CSS parser skips every at-rule but @import and @page, and external URLs are never fetched (FG-022), so
    // a page's own typeface was drawn with a category fallback. This reads the data: fonts out of the page (TTF, OTF,
    // WOFF1) so the worker can mount them before the engine starts; every use goes through engineWillAcceptEmbedded on
    // the DECODED font's own OS/2 (never the WOFF wrapper). WOFF2 is not decoded: it is skipped with a notice.
    //
    // THE PAGE IS BYTES. The CSS is held one character per byte, so `\s`, String.trim() and toLowerCase() on it are
    // wrong (U+00A0 is the UTF-8 continuation byte 0xA0; WAF review of #712): only ASCII whitespace [\t\n\f\r ] and
    // ASCII case folding are used here, and names are decoded as UTF-8 only at the end.
    // ------------------------------------------------------------------
    const DATAFONT_MAX_FONT_BYTES = 8 * 1024 * 1024;       // one decoded font
    const DATAFONT_MAX_TOTAL_BYTES = 24 * 1024 * 1024;     // all of a page's decoded fonts
    const DATAFONT_MAX_PAYLOAD_CHARS = 12 * 1024 * 1024;   // one data: URL, as written
    const DATAFONT_MAX_FONTS = 16;
    const DATAFONT_MAX_RULES = 64;
    const DATAFONT_MAX_PAGE_BYTES = 50 * 1024 * 1024;

    function dfIsWs(c) { return c === 0x20 || c === 0x09 || c === 0x0A || c === 0x0D || c === 0x0C; }
    function dfTrim(v) {
        let a = 0, b = v.length;
        while (a < b && dfIsWs(v.charCodeAt(a))) a++;
        while (b > a && dfIsWs(v.charCodeAt(b - 1))) b--;
        return v.slice(a, b);
    }
    /** ASCII-only lower case (A-Z); every other code unit, i.e. every non-ASCII byte, is kept as it is. */
    function dfLower(v) { return v.replace(/[A-Z]+/g, (m) => m.toLowerCase()); }
    function dfBinaryString(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        return s;
    }
    function dfBytesOf(str) { const o = new Uint8Array(str.length); for (let i = 0; i < str.length; i++) o[i] = str.charCodeAt(i) & 0xFF; return o; }
    /** A name read from the page's bytes, decoded as UTF-8 (a lone bad byte becomes U+FFFD, which never matches a family). */
    function dfUtf8(str) { return new TextDecoder('utf-8').decode(dfBytesOf(str)); }
    /**
     * A family name that is safe to put in fontconfig's XML: only XML 1.0 Chars (no C0/C1 controls, no lone surrogate, no
     * U+FFFE/FFFF), runs of ASCII whitespace collapsed to one space, at most 128 code points. May return ''.
     */
    function dfCleanName(n) {
        let t = String(n == null ? '' : n).replace(/[^\u0020-\u007E\u00A0-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}\t\n\f\r]/gu, '');
        t = dfTrim(t.replace(/[\t\n\f\r ]+/g, ' '));
        const cps = Array.from(t);
        return cps.length > 128 ? cps.slice(0, 128).join('') : t;
    }
    /** A name safe to show a user and to put in a notice: no control characters or markup, at most 60 characters. */
    function dfSafeName(n) {
        const t = String(n).replace(/[\u0000-\u001f\u007f<>&"]/g, '');
        return t.length > 60 ? t.slice(0, 60) : t;
    }

    function dfSkipString(s, i) {                           // s[i] is a quote; returns the index after the closing quote
        const q = s.charCodeAt(i);
        for (let k = i + 1; k < s.length; k++) {
            const c = s.charCodeAt(k);
            if (c === 0x5C) { k++; continue; }
            if (c === q) return k + 1;
            if (c === 0x0A) return k;                       // an unterminated string ends at the line end, as in CSS
        }
        return s.length;
    }
    function dfSkipUrl(s, i) {                              // s[i..] is "url(": returns the index after its ")"
        let k = i + 4;
        while (k < s.length && dfIsWs(s.charCodeAt(k))) k++;
        const q = s.charCodeAt(k);
        if (q === 0x22 || q === 0x27) {
            k = dfSkipString(s, k);
            while (k < s.length && s.charCodeAt(k) !== 0x29) k++;
            return Math.min(k + 1, s.length);
        }
        const e = s.indexOf(')', k);
        return e < 0 ? s.length : e + 1;
    }
    function dfIsUrlAt(s, i) { return (s.charCodeAt(i) | 0x20) === 0x75 && (s.charCodeAt(i + 1) | 0x20) === 0x72 && (s.charCodeAt(i + 2) | 0x20) === 0x6C && s.charCodeAt(i + 3) === 0x28; }

    /** The end of the {...} block that starts at s[i] === '{' (index of its '}'), or -1. */
    function dfBlockEnd(s, i) {
        let depth = 0;
        for (let k = i; k < s.length; k++) {
            const c = s.charCodeAt(k);
            if (c === 0x5C) { k++; continue; }
            if (c === 0x2F && s.charCodeAt(k + 1) === 0x2A) { const e = s.indexOf('*/', k + 2); if (e < 0) return -1; k = e + 1; continue; }
            if (c === 0x22 || c === 0x27) { k = dfSkipString(s, k) - 1; continue; }
            if (dfIsUrlAt(s, k)) { k = dfSkipUrl(s, k) - 1; continue; }
            if (c === 0x7B) depth++;
            else if (c === 0x7D) { depth--; if (depth === 0) return k; }
        }
        return -1;
    }
    /** Split at top-level `sep` characters (outside strings, url(), parentheses and comments). */
    function dfSplitTop(s, sep) {
        const out = []; let start = 0, paren = 0;
        for (let k = 0; k < s.length; k++) {
            const c = s.charCodeAt(k);
            if (c === 0x5C) { k++; continue; }
            if (c === 0x2F && s.charCodeAt(k + 1) === 0x2A) { const e = s.indexOf('*/', k + 2); k = e < 0 ? s.length : e + 1; continue; }
            if (c === 0x22 || c === 0x27) { k = dfSkipString(s, k) - 1; continue; }
            if (dfIsUrlAt(s, k)) { k = dfSkipUrl(s, k) - 1; continue; }
            if (c === 0x28) paren++; else if (c === 0x29 && paren > 0) paren--;
            else if (c === sep && paren === 0) { out.push(s.slice(start, k)); start = k + 1; }
        }
        out.push(s.slice(start));
        return out;
    }
    function dfUnquote(v) {
        v = dfTrim(v);
        const q = v.charCodeAt(0);
        if ((q === 0x22 || q === 0x27) && v.length >= 2 && v.charCodeAt(v.length - 1) === q) return v.slice(1, -1).replace(/\\(.)/g, '$1');
        return v.replace(/\\(.)/g, '$1');                      // an unquoted name: Plain\ Name
    }

    /** The data: payload of a CSS url() value as bytes, or {error}. */
    function dfDecodeDataUrl(raw) {
        const u = dfTrim(raw);
        if (dfLower(u.slice(0, 5)) !== 'data:') return { notData: true };
        const comma = u.indexOf(',');
        if (comma < 0) return { error: 'malformed' };
        const meta = u.slice(5, comma).split(';');
        const isB64 = meta.slice(1).some((m) => dfLower(dfTrim(m)) === 'base64');
        const payload = u.slice(comma + 1);
        if (payload.length > DATAFONT_MAX_PAYLOAD_CHARS) return { error: 'too-large' };
        try {
            if (isB64) {
                const bin = atob(payload.replace(/[\t\n\f\r ]+/g, ''));
                return { bytes: dfBytesOf(bin), mime: dfLower(dfTrim(meta[0])) };
            }
            const out = [];
            for (let k = 0; k < payload.length; k++) {
                const c = payload.charCodeAt(k);
                if (c === 0x25) {
                    const h = payload.slice(k + 1, k + 3);
                    if (!/^[0-9A-Fa-f]{2}$/.test(h)) return { error: 'malformed' };
                    out.push(parseInt(h, 16)); k += 2;
                } else out.push(c & 0xFF);
            }
            return { bytes: Uint8Array.from(out), mime: dfLower(dfTrim(meta[0])) };
        } catch (e) { return { error: 'malformed' }; }
    }

    /**
     * Read the @font-face rules of an HTML page's <style> elements.
     * @param {Uint8Array} bytes the page
     * @returns {{faces: Array<{family: string, sources: Array<{kind: ('data'|'other'), bytes?: Uint8Array, error?: string, format?: string}>}>, truncated: boolean}}
     *   External url() sources are listed as 'other' and are never fetched.
     */
    function parseHtmlFontFaces(bytes) {
        const faces = [];
        const s = dfBinaryString(bytes);
        const ls = dfLower(s);
        // Linear by construction: every step advances the position, a rule that fails to close ends the scan, and the number of
        // rules is capped, so there is no work budget to exhaust (unlike the form flattener).
        let truncated = false;
        let pos = 0;
        while (pos < s.length) {
            const st = ls.indexOf('<style', pos);
            if (st < 0) break;
            const d = s.charCodeAt(st + 6);
            if (!(dfIsWs(d) || d === 0x3E || d === 0x2F || Number.isNaN(d))) { pos = st + 6; continue; }
            // the start tag ends at the first '>' outside a quoted attribute value
            let k = st + 6, q = 0;
            for (; k < s.length; k++) {
                const c = s.charCodeAt(k);
                if (q) { if (c === q) q = 0; } else if (c === 0x22 || c === 0x27) q = c; else if (c === 0x3E) break;
            }
            if (k >= s.length) break;
            const cssStart = k + 1;
            const close = ls.indexOf('</style', cssStart);
            const css = s.slice(cssStart, close < 0 ? s.length : close);
            pos = close < 0 ? s.length : close + 7;
            // the rules of this block
            for (let i = 0; i < css.length; i++) {
                const c = css.charCodeAt(i);
                if (c === 0x5C) { i++; continue; }                          // a backslash escapes the next character, also outside strings
                if (c === 0x2F && css.charCodeAt(i + 1) === 0x2A) { const e = css.indexOf('*/', i + 2); if (e < 0) break; i = e + 1; continue; }
                if (c === 0x22 || c === 0x27) { i = dfSkipString(css, i) - 1; continue; }
                if (c !== 0x40 || dfLower(css.slice(i + 1, i + 10)) !== 'font-face') continue;
                let j = i + 10;
                while (j < css.length && dfIsWs(css.charCodeAt(j))) j++;
                if (css.charCodeAt(j) !== 0x7B) continue;
                const end = dfBlockEnd(css, j);
                if (end < 0) { truncated = true; break; }
                if (faces.length >= DATAFONT_MAX_RULES) { truncated = true; break; }
                const face = { family: '', sources: [] };
                for (const decl of dfSplitTop(css.slice(j + 1, end), 0x3B)) {
                    const colon = decl.indexOf(':');
                    if (colon < 0) continue;
                    const name = dfLower(dfTrim(decl.slice(0, colon)));
                    const value = dfTrim(decl.slice(colon + 1));
                    if (name === 'font-family' && !face.family) {
                        const first = dfSplitTop(value, 0x2C)[0];
                        face.family = dfUtf8(dfUnquote(first).replace(/[\t\n\f\r ]+/g, ' '));
                    } else if (name === 'src') {
                        for (const entry of dfSplitTop(value, 0x2C).slice(0, 8)) {
                            const e = dfTrim(entry);
                            const ui = dfLower(e).indexOf('url(');
                            if (ui < 0) continue;                         // local(): not a file
                            const uEnd = dfSkipUrl(e, ui);
                            const raw = dfUnquote(e.slice(ui + 4, uEnd - 1));
                            const fm = /format\([\t\n\f\r ]*["']?([^"')\t\n\f\r ]+)/i.exec(e.slice(uEnd));
                            const dec = dfDecodeDataUrl(raw);
                            if (dec.notData) face.sources.push({ kind: 'other' });
                            else if (dec.error) face.sources.push({ kind: 'data', error: dec.error });
                            else face.sources.push({ kind: 'data', bytes: dec.bytes, format: fm ? dfLower(fm[1]) : '' });
                        }
                    }
                }
                faces.push(face);
                i = end;
            }
        }
        return { faces, truncated };
    }

    // ---- sfnt and WOFF1 ------------------------------------------------------------------------------------------
    /** 'woff' | 'woff2' | 'sfnt' | 'ttc' | 'unknown', from the first four bytes (never the declared MIME type). */
    function dfKind(b) {
        if (!b || b.length < 4) return 'unknown';
        const t = String.fromCharCode(b[0], b[1], b[2], b[3]);
        if (t === 'wOFF') return 'woff';
        if (t === 'wOF2') return 'woff2';
        if (t === 'ttcf') return 'ttc';
        if ((b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0) || t === 'true' || t === 'OTTO') return 'sfnt';
        return 'unknown';
    }

    /** Inflate a zlib stream to exactly `origLen` bytes; throws when it inflates past or short of that. */
    async function dfInflate(comp, origLen) {
        const ds = new DecompressionStream('deflate');
        const w = ds.writable.getWriter();
        const writing = (async () => { await w.write(comp); await w.close(); })();
        writing.catch(() => { /* a bad stream surfaces on the read side */ });
        const reader = ds.readable.getReader();
        const chunks = []; let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (total > origLen) { try { await reader.cancel(); } catch (e) { /* done */ } throw new Error('a table inflates past its declared size'); }
            chunks.push(value);
        }
        if (total !== origLen) throw new Error('a table inflates to less than its declared size');
        const out = new Uint8Array(origLen); let o = 0;
        for (const c of chunks) { out.set(c, o); o += c.length; }
        return out;
    }

    /**
     * WOFF 1.0 to sfnt (TTF/OTF). Bounded by the declared sizes; throws on anything malformed.
     * @param {Uint8Array} b
     * @returns {Promise<Uint8Array>}
     */
    async function decodeWoff1(b) {
        if (!b || b.length < 44 || dfKind(b) !== 'woff') throw new Error('not a WOFF file');
        const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
        const flavor = dv.getUint32(4), length = dv.getUint32(8), n = dv.getUint16(12), total = dv.getUint32(16);
        if (length !== b.length) throw new Error('WOFF length mismatch');
        if (n < 1 || n > 64) throw new Error('WOFF table count');
        if (total > DATAFONT_MAX_FONT_BYTES) throw new Error('WOFF too large');
        const dirEnd = 44 + 20 * n;
        if (dirEnd > b.length) throw new Error('WOFF directory');
        const tables = []; let sum = 0;
        for (let i = 0; i < n; i++) {
            const r = 44 + i * 20;
            const t = { tag: dv.getUint32(r), off: dv.getUint32(r + 4), comp: dv.getUint32(r + 8), orig: dv.getUint32(r + 12), sum: dv.getUint32(r + 16) };
            if (t.off < dirEnd || t.off + t.comp > b.length || t.comp > t.orig) throw new Error('WOFF table bounds');
            sum += (t.orig + 3) & ~3;
            if (sum > DATAFONT_MAX_FONT_BYTES) throw new Error('WOFF too large');
            tables.push(t);
        }
        tables.sort((x, y) => x.tag - y.tag);
        for (let i = 1; i < tables.length; i++) if (tables[i].tag === tables[i - 1].tag) throw new Error('WOFF duplicate table');
        const datas = [];
        for (const t of tables) {
            const raw = b.subarray(t.off, t.off + t.comp);
            datas.push(t.comp === t.orig ? raw : await dfInflate(raw, t.orig));
        }
        const headLen = 12 + 16 * n;
        let off = headLen;
        const offs = tables.map((t) => { const o = off; off += (t.orig + 3) & ~3; return o; });
        const out = new Uint8Array(off);
        const ov = new DataView(out.buffer);
        let es = 0; while ((1 << (es + 1)) <= n) es++;
        ov.setUint32(0, flavor); ov.setUint16(4, n); ov.setUint16(6, 16 * (1 << es)); ov.setUint16(8, es); ov.setUint16(10, 16 * n - 16 * (1 << es));
        tables.forEach((t, i) => {
            const r = 12 + i * 16;
            ov.setUint32(r, t.tag); ov.setUint32(r + 4, t.sum); ov.setUint32(r + 8, offs[i]); ov.setUint32(r + 12, t.orig);
            out.set(datas[i], offs[i]);
        });
        return out;
    }

    /**
     * What a decoded sfnt is, checked cheaply and in bounds: its container, the tables a font needs, the OS/2 rights
     * field, and the family name FreeType/fontconfig will see.
     * @returns {{ok: boolean, reason?: string, kind?: ('ttf'|'otf'), fsType?: number, family?: (string|null)}}
     */
    function sfntFacts(b) {
        try {
            if (!b || b.length < 12 || dfKind(b) !== 'sfnt') return { ok: false, reason: 'not an sfnt font' };
            const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
            const n = dv.getUint16(4);
            if (n < 1 || n > 64 || 12 + n * 16 > b.length) return { ok: false, reason: 'table directory' };
            const T = new Map();
            for (let i = 0; i < n; i++) {
                const r = 12 + i * 16;
                const tag = String.fromCharCode(b[r], b[r + 1], b[r + 2], b[r + 3]);
                const off = dv.getUint32(r + 8), len = dv.getUint32(r + 12);
                if (off < 12 + n * 16 || off + len > b.length) return { ok: false, reason: 'table bounds: ' + tag };
                T.set(tag, { off, len });
            }
            const head = T.get('head');
            if (!head || head.len < 54 || dv.getUint32(head.off + 12) !== 0x5F0F3CF5) return { ok: false, reason: 'head table' };
            if (!T.has('cmap')) return { ok: false, reason: 'no cmap' };
            const otf = dfKind(b) === 'sfnt' && String.fromCharCode(b[0], b[1], b[2], b[3]) === 'OTTO';
            if (otf ? !T.has('CFF ') : !(T.has('glyf') && T.has('loca'))) return { ok: false, reason: 'no outlines' };
            const fsType = readSfntFsType(b);
            if (fsType === null) return { ok: false, reason: 'unreadable OS/2' };
            let family = null;
            const nm = T.get('name');
            if (nm && nm.len >= 6) {
                const cnt = dv.getUint16(nm.off + 2), so = dv.getUint16(nm.off + 4);
                let best = null;
                for (let i = 0; i < cnt && 6 + (i + 1) * 12 <= nm.len; i++) {
                    const r = nm.off + 6 + i * 12;
                    const plat = dv.getUint16(r), id = dv.getUint16(r + 6), len = dv.getUint16(r + 8), o = dv.getUint16(r + 10);
                    if (id !== 1 || nm.off + so + o + len > b.length || o + len > nm.len) continue;
                    const str = b.subarray(nm.off + so + o, nm.off + so + o + len);
                    let text = null;
                    if (plat === 3 && len % 2 === 0) { text = ''; for (let k = 0; k < len; k += 2) text += String.fromCharCode((str[k] << 8) | str[k + 1]); }
                    else if (plat === 1) text = String.fromCharCode.apply(null, str);
                    if (text && (!best || (plat === 3 && best.plat !== 3))) best = { plat, text };
                }
                if (best) family = best.text;
            }
            return { ok: true, kind: otf ? 'otf' : 'ttf', fsType, family };
        } catch (e) { return { ok: false, reason: 'unreadable' }; }
    }

    /** Is there an "@font-face" anywhere (any case)? A cheap byte pass so most pages cost nothing more. */
    function dfHasFontFace(b) {
        const n = b.length - 10;
        for (let i = 0; i < n; i++) {
            if (b[i] !== 0x40) continue;
            if ((b[i + 1] | 0x20) === 0x66 && (b[i + 2] | 0x20) === 0x6F && (b[i + 3] | 0x20) === 0x6E && (b[i + 4] | 0x20) === 0x74
                && b[i + 5] === 0x2D && (b[i + 6] | 0x20) === 0x66 && (b[i + 7] | 0x20) === 0x61 && (b[i + 8] | 0x20) === 0x63 && (b[i + 9] | 0x20) === 0x65) return true;
        }
        return false;
    }

    /**
     * The fonts an HTML page carries in data: URLs, decoded, validated and cleared by the rights rule for this output.
     * Never throws. @returns {Promise<{fonts: Array<{cssFamily: string, family: string, bytes: Uint8Array, kind: string, fsType: number, hash: string}>,
     *   skipped: Array<{family: string, reason: string}>, notices: string[]}>}
     * Skip reasons: 'woff2' | 'unsupported' | 'malformed' | 'too-large' | 'limit' | 'rights'.
     */
    async function prepareHtmlDataFonts(input, opts) {
        const out = { fonts: [], skipped: [], notices: [] };
        try {
            const pdfOnly = !!(opts && opts.pdfOnly);
            const bytes = input instanceof Uint8Array ? input : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
            if (!bytes || bytes.length === 0 || bytes.length > DATAFONT_MAX_PAGE_BYTES) return out;
            if ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF)) return out;
            for (let i = 0, m = Math.min(bytes.length, 64); i < m; i++) if (bytes[i] === 0) return out;
            if (!dfHasFontFace(bytes)) return out;
            const { faces } = parseHtmlFontFaces(bytes);
            let total = 0;
            const seen = new Set();
            const skip = (family, reason) => { out.skipped.push({ family, reason }); };
            for (const face of faces) {
                const data = face.sources.filter((s) => s.kind === 'data');
                if (data.length === 0) continue;                              // only external or local() sources: nothing carried in the page
                const family = dfCleanName(face.family);          // fontconfig writes it into XML: clean and capped here too
                if (!family) { skip('', 'malformed'); continue; }
                let chosen = null, firstReason = null;
                for (const src of data) {
                    if (src.error) { firstReason = firstReason || src.error; continue; }
                    const kind = dfKind(src.bytes);
                    if (kind === 'sfnt' || kind === 'woff') { chosen = { src, kind }; break; }
                    firstReason = firstReason || (kind === 'woff2' ? 'woff2' : 'unsupported');
                }
                if (!chosen) { skip(family, firstReason || 'unsupported'); continue; }
                if (out.fonts.length >= DATAFONT_MAX_FONTS) { skip(family, 'limit'); continue; }
                let sfnt;
                try { sfnt = chosen.kind === 'woff' ? await decodeWoff1(chosen.src.bytes) : chosen.src.bytes; }
                catch (e) { skip(family, 'malformed'); continue; }
                if (sfnt.length > DATAFONT_MAX_FONT_BYTES) { skip(family, 'too-large'); continue; }
                const facts = sfntFacts(sfnt);
                if (!facts.ok) { skip(family, 'malformed'); continue; }
                // THE RIGHTS DECISION: one function, the decoded font's own OS/2.
                if (!engineWillAcceptEmbedded(facts.fsType, pdfOnly)) { skip(family, 'rights'); continue; }
                if (total + sfnt.length > DATAFONT_MAX_TOTAL_BYTES) { skip(family, 'limit'); continue; }
                const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', sfnt));
                const hash = Array.from(digest.subarray(0, 8), (x) => x.toString(16).padStart(2, '0')).join('');
                if (seen.has(hash + '|' + family)) continue;
                seen.add(hash + '|' + family);
                total += sfnt.length;
                out.fonts.push({ cssFamily: family, family: dfCleanName(facts.family) || family, bytes: sfnt, kind: facts.kind, fsType: facts.fsType, hash });
            }
            const said = new Set();
            for (const sk of out.skipped) {
                const name = dfSafeName(sk.family) || 'a web font';
                const key = name + '|' + (sk.reason === 'rights' ? 'rights' : 'other');
                if (said.has(key)) continue;
                said.add(key);
                out.notices.push(sk.reason === 'rights'
                    ? `This document's web font ${name} can't be used in this conversion because its font file doesn't allow embedding; a similar font was used.`
                    : `This document's web font ${name} isn't included in this conversion; a similar font was used.`);
            }
        } catch (e) { /* a font problem never fails a conversion */ }
        return out;
    }

    const LEGACY_TEXT_FORMATS = ['txt'];

    /**
     * Delimited text, eligible ONLY when the caller passes `{ delimited: true }`
     * (FG-057 / BUG-32). On the engine path the bridge imports CSV with an
     * explicit charset (UTF-8 unless the user chose one), so a legacy file the user
     * left at the default was read as UTF-8 and every accented byte became U+FFFD.
     * Transcoding it to UTF-8 first fixes that; the two objections above are met
     * by (a) emitting NO BOM for delimited text, so nothing lands in the first cell,
     * and (b) the caller not opting in when the user explicitly chose a legacy
     * encoding, which the bridge then honours itself (CB-001, #418).
     */
    const LEGACY_DELIMITED_FORMATS = ['csv', 'tsv'];

    /** The three bytes of a UTF-8 byte-order mark. */
    const UTF8_BOM = [0xEF, 0xBB, 0xBF];

    /**
     * Byte-order-mark sniff.
     * @param {Uint8Array} bytes
     * @returns {'utf-8'|'utf-16le'|'utf-16be'|null}
     */
    function sniffBOM(bytes) {
        if (!bytes || bytes.length < 2) return null;
        if (bytes[0] === 0xFF && bytes[1] === 0xFE) return 'utf-16le';
        if (bytes[0] === 0xFE && bytes[1] === 0xFF) return 'utf-16be';
        if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return 'utf-8';
        return null;
    }

    /**
     * FG-140: does this UTF-8 contain a conjoining Hangul Jamo (U+1100-11FF)?
     * Byte scan, no decode: those code points encode as E1 84 80 .. E1 87 BF.
     */
    function hasConjoiningJamoUtf8(bytes) {
        for (let i = 0, n = bytes.length - 1; i < n; i++) {
            if (bytes[i] === 0xE1 && bytes[i + 1] >= 0x84 && bytes[i + 1] <= 0x87) return true;
        }
        return false;
    }

    // A run of conjoining Jamo, optionally after a precomposed syllable (a
    // trailing final consonant composes onto it).
    const JAMO_RUN_RE = /[\uAC00-\uD7A3]?[\u1100-\u11FF]+/g;

    /**
     * FG-140: compose conjoining Hangul Jamo runs into precomposed syllables.
     * Modern Korean saved decomposed (NFD, as macOS writes it) has no font in the
     * converter, but its composed syllables do (NanumGothic). Only Jamo runs are
     * normalized: NFC composition spans a starter and what follows it, so per-run
     * NFC equals whole-text NFC there and leaves every other code point as the
     * author wrote it: every Jamo and syllable is a starter, the only
     * compositions involving them are L+V and LV+T, and the run's boundaries
     * are characters nothing composes across. Old Hangul with no precomposed
     * form is left unchanged.
     * @param {string} text
     * @returns {string}
     */
    function composeConjoiningJamo(text) {
        return text.replace(JAMO_RUN_RE, (m) => m.normalize('NFC'));
    }

    /** True when `bytes` decode as strict (fatal) UTF-8. Never throws. */
    function isValidUtf8(bytes) {
        try {
            new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            return true;
        } catch (e) {
            return false;
        }
    }

    /**
     * FEAT-14 Q6 (owner-approved 2026-10-31): THE CSV/TSV encoding detector, one for every
     * surface. The website's in-page CSV path (csv_fast_path.js decodeBuffer), its engine
     * path (transcodeLegacyTextInput, delimited) and the MCP (from the first release that
     * carries this; feature-detect with typeof ConversionProtocol.detectCsvEncoding ===
     * 'function') read a CSV's bytes the same way. Additive export: CONTRACT_VERSION is
     * unchanged.
     *
     * The order is the union of the two earlier detectors:
     *   1. a byte-order mark (UTF-8, UTF-16LE, UTF-16BE): declared, not a guess;
     *   2. UTF-16 without a BOM, from the parity of its NUL bytes (sniffUtf16WithoutBom;
     *      a NUL never occurs in a genuine CSV, so this runs even on valid UTF-8);
     *   3. valid UTF-8 (including plain ASCII): not a guess;
     *   4. not UTF-8 but containing NUL bytes that are not decisively UTF-16: no answer
     *      (encoding null). Each caller keeps its own rule for that: the in-page path reads
     *      Windows-1252 with a warning, the engine path converts the bytes as they are with
     *      a notice;
     *   5. Simplified Chinese (GB18030/GBK), FG-155;
     *   6. another legacy charset identified with confidence (FG-056), only if the WHOLE
     *      input decodes cleanly in it;
     *   7. Windows-1252, which cannot fail.
     * Steps 2 and 5-7 are guesses: `guessed` is true and the caller reports them.
     *
     * Pure, node-testable, never throws.
     *
     * @param {ArrayBuffer|Uint8Array} buffer
     * @returns {{encoding: (string|null), reason: string, guessed: boolean, bomLength: number,
     *            text: (string|undefined)}}
     *   encoding  - a WHATWG TextDecoder label, or null (step 4)
     *   reason    - 'empty' | 'bom' | 'utf16-without-bom' | 'valid-utf-8' |
     *               'not-utf8-with-nul' | 'gb18030' | 'legacy' | 'windows-1252'
     *   bomLength - bytes of BOM at the start (0, 2 or 3)
     *   text      - the decoded text when the check already had to decode it (steps 5-6)
     */
    function detectCsvEncoding(buffer) {
        let bytes;
        try {
            bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || new ArrayBuffer(0));
        } catch (e) {
            bytes = new Uint8Array(0);
        }
        const out = (encoding, reason, guessed, extra) =>
            Object.assign({ encoding, reason, guessed, bomLength: 0 }, extra || {});
        if (bytes.length === 0) return out('utf-8', 'empty', false);
        const bom = sniffBOM(bytes);
        if (bom) return out(bom, 'bom', false, { bomLength: bom === 'utf-8' ? 3 : 2 });
        const hasNul = bytes.indexOf(0) !== -1;
        if (hasNul) {
            const guess = sniffUtf16WithoutBom(bytes, { allowValidUtf8: true });
            if (guess) return out(guess, 'utf16-without-bom', true);
        }
        if (isValidUtf8(bytes)) return out('utf-8', 'valid-utf-8', false);
        if (hasNul) return out(null, 'not-utf8-with-nul', false);
        if (sniffGb18030(bytes)) {
            return out('gb18030', 'gb18030', true, { text: new TextDecoder('gb18030').decode(bytes) });
        }
        const legacy = sniffLegacyCharset(bytes);
        const legacyText = legacy ? decodeLegacyOrNull(bytes, legacy) : null;
        if (legacyText !== null) return out(legacy, 'legacy', true, { text: legacyText });
        return out('windows-1252', 'windows-1252', true);
    }

    /**
     * Decide whether a text input needs transcoding to UTF-8, and do it.
     *
     * Guarantees, in order of how expensive being wrong would be:
     *   1. A format not in LEGACY_TEXT_FORMATS is returned untouched — the same
     *      bytes over the same ArrayBuffer, never a copy, never a re-encode.
     *   2. Valid UTF-8 (which includes all pure ASCII) is returned untouched,
     *      except that a .txt containing conjoining Hangul Jamo has its Jamo
     *      runs composed (FG-140; canonically equivalent, so `message` is null).
     *   3. A UTF-8 or UTF-16 BOM is honoured: the file has declared itself, so
     *      it is returned untouched (the same FG-140 exception applies after a
     *      UTF-8 BOM, which is kept) and LOK's deterministic BOM branch handles it.
     *   4. Bytes that are neither valid UTF-8 nor BOM-marked but DO contain NUL
     *      are returned untouched with a warning: that is BOM-less UTF-16/UTF-32
     *      (or something binary), and decoding it as a single-byte charset would
     *      turn real text into guaranteed mojibake. We say so instead of guessing.
     *   5. Only what is left — invalid UTF-8, no BOM, no NUL, i.e. single-byte
     *      legacy text — is decoded as windows-1252 and re-encoded as UTF-8 with
     *      a BOM. windows-1252 rather than ISO-8859-1 because it is a strict
     *      superset in practice (it fills 0x80-0x9F, the C1 control block, with
     *      the €, curly-quote and dash characters real files actually contain),
     *      and because WHATWG already resolves the label "iso-8859-1" to it.
     *      No statistical guessing between legacy charsets: a Shift-JIS, Big5 or
     *      KOI8-R file is NOT recovered by this, which is why `message` is
     *      always set when this fallback transcodes. (An exact rewrite -- a
     *      BOM-marked UTF-16 delimited file, or FG-140's Jamo composition --
     *      carries no message.)
     *
     * Pure + node-testable. Never throws.
     *
     * @param {ArrayBuffer|Uint8Array} buffer
     * @param {string} ext - extension ('txt', '.txt') or a whole file name
     * @returns {{bytes: Uint8Array, transcoded: boolean, encoding: string|null,
     *            reason: string, message: string|null}}
     *   bytes   — what to send to the worker. When `transcoded` is false this is
     *             a view over the caller's own buffer (no copy). When true it is
     *             a fresh, exactly-sized array (byteOffset 0, byteLength ===
     *             buffer.byteLength) so `.buffer` can be handed on directly.
     *   message — user-facing text, non-null exactly when the user needs telling.
     */
    function transcodeLegacyTextInput(buffer, ext, opts) {
        const delimited = !!(opts && opts.delimited);
        let bytes;
        try {
            bytes = buffer instanceof Uint8Array
                ? buffer
                : new Uint8Array(buffer || new ArrayBuffer(0));
        } catch (e) {
            return { bytes: new Uint8Array(0), transcoded: false, encoding: null,
                     reason: 'unreadable', message: null };
        }
        const result = (reason, encoding, message) => ({
            bytes, transcoded: false, encoding: encoding || null, reason,
            message: message || null
        });

        // NB: not sanitizeExtension() — that one expects a *file name* and maps a
        // bare 'txt' (no dot) to 'bin'. Callers here pass analysis.extension.
        const raw = String(ext == null ? '' : ext).toLowerCase();
        const e = raw.slice(raw.lastIndexOf('.') + 1).replace(/[^a-z0-9]/g, '');
        const isDelimited = delimited && LEGACY_DELIMITED_FORMATS.indexOf(e) !== -1;
        if (LEGACY_TEXT_FORMATS.indexOf(e) === -1 && !isDelimited) return result('format-not-eligible');
        if (bytes.length === 0) return result('empty');

        const bom = sniffBOM(bytes);
        // FG-140: plain-text Korean saved as conjoining Jamo is composed into
        // syllables (canonically equivalent; BOM kept as authored). Text with no
        // Jamo, and every non-.txt format, is never decoded or copied here.
        const composeJamo = (skip) => {
            if (isDelimited || !hasConjoiningJamoUtf8(bytes)) return null;
            let text;
            try {
                text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(skip));
            } catch (err) { return null; }
            const composed = composeConjoiningJamo(text);
            if (composed === text) return null;
            const body = new TextEncoder().encode(composed);
            const out = new Uint8Array(skip + body.length);
            out.set(bytes.subarray(0, skip), 0);
            out.set(body, skip);
            return { bytes: out, transcoded: true, encoding: 'utf-8',
                     reason: 'utf-8-jamo-composed', message: null };
        };
        if (bom === 'utf-8') return composeJamo(3) || result('bom-utf-8', 'utf-8');

        // CB-003: delimited text reaches an importer that is TOLD the charset
        // (UTF-8 unless the user chose one), so UTF-16 must be decoded here. .txt
        // is left alone: LibreOffice's text import reads a UTF-16 BOM itself.
        const utf16ToUtf8 = (enc, skip) => {
            const text = new TextDecoder(enc).decode(bytes.subarray(skip));
            return new TextEncoder().encode(text);   // no BOM for delimited text
        };
        if (isDelimited) {
            // FEAT-14 Q6: delimited text is read by THE shared CSV detector (detectCsvEncoding).
            const d = detectCsvEncoding(bytes);
            if (d.reason === 'bom' && d.encoding !== 'utf-8') {
                try {
                    return { bytes: utf16ToUtf8(d.encoding, 2), transcoded: true, encoding: d.encoding,
                             reason: 'bom-utf-16-transcoded', message: null };   // exact: no guess
                } catch (err) { return result('bom-utf-16', d.encoding); }
            }
            if (d.reason === 'utf16-without-bom') {
                try {
                    return { bytes: utf16ToUtf8(d.encoding, 0), transcoded: true, encoding: d.encoding,
                             reason: 'utf16-without-bom',
                             message: 'This file has no byte-order mark but its bytes are UTF-16 ' +
                                 '(' + (d.encoding === 'utf-16le' ? 'little' : 'big') + '-endian), so it ' +
                                 'was read as UTF-16. If any characters look wrong, re-saving it as ' +
                                 'UTF-8 will convert exactly.' };
                } catch (err) { /* fall through to the NUL notice below */ }
            }
            if (d.reason === 'valid-utf-8') return result('valid-utf-8', 'utf-8');
            if (d.reason === 'gb18030' || d.reason === 'legacy') return legacyResult(d.encoding, d.text);
            if (d.reason === 'windows-1252') return windows1252Result();
            // 'not-utf8-with-nul' (or a UTF-16 decode that failed): the NUL notice below.
        } else if (bom) {
            return result('bom-utf-16', bom);
        }

        if (isValidUtf8(bytes)) return composeJamo(0) || result('valid-utf-8', 'utf-8');

        if (bytes.indexOf(0) !== -1) {
            return result('not-utf8-with-nul', null,
                'This text file is not valid UTF-8 and contains NUL bytes, so it looks like ' +
                'UTF-16 saved without a byte-order mark. It was converted as-is rather than ' +
                'guessed at, so some characters may be wrong. Re-saving it as UTF-8 (or with ' +
                'a byte-order mark) will convert exactly.');
        }

        // FG-155 / FG-056: a confidently identified legacy encoding is decoded as
        // such (UTF-8 out, BOM for .txt only), with a notice naming it. Anything
        // ambiguous keeps the windows-1252 fallback below. sniffLegacyCharset
        // judges a prefix, so the whole input must also decode cleanly in its
        // verdict; one invalid sequence past the prefix sends it to the fallback.
        let legacy = null, legacyText = null;
        if (sniffGb18030(bytes)) {
            legacy = 'gb18030';
            legacyText = new TextDecoder('gb18030').decode(bytes);   // sniffGb18030 decoded it fatally
        } else {
            const guess = sniffLegacyCharset(bytes);
            legacyText = guess ? decodeLegacyOrNull(bytes, guess) : null;
            if (legacyText !== null) legacy = guess;
        }
        if (legacy) return legacyResult(legacy, legacyText);
        return windows1252Result();

        function legacyResult(enc, text) {
            const encoded = new TextEncoder().encode(text);
            const lead = isDelimited ? [] : UTF8_BOM;
            const legacyOut = new Uint8Array(lead.length + encoded.length);
            legacyOut.set(lead, 0);
            legacyOut.set(encoded, lead.length);
            return {
                bytes: legacyOut,
                transcoded: true,
                encoding: enc,
                reason: 'legacy-' + enc,
                message:
                    'This text file is not UTF-8; its bytes are ' + LEGACY_CHARSET_NAMES[enc] +
                    ', so it was read that way. If any characters look wrong, re-saving it as ' +
                    'UTF-8 will convert exactly.'
            };
        }

        function windows1252Result() {
            let out;
            try {
                const text = new TextDecoder('windows-1252').decode(bytes);  // cannot fail
                const encoded = new TextEncoder().encode(text);
                // Delimited text gets no BOM: the bridge already tells the CSV importer
                // the charset, and a BOM would become part of the first cell.
                const lead = isDelimited ? [] : UTF8_BOM;
                out = new Uint8Array(lead.length + encoded.length);
                out.set(lead, 0);
                out.set(encoded, lead.length);
            } catch (err) {
                // No windows-1252 in this TextDecoder build: leave the bytes alone
                // rather than ship something half-decoded, and say why.
                return result('transcode-unavailable', null,
                    'This text file is not valid UTF-8 and this browser could not decode it as ' +
                    'Windows-1252, so accented characters may be wrong in the output. Re-saving ' +
                    'the file as UTF-8 will convert exactly.');
            }
            return {
                bytes: out,
                transcoded: true,
                encoding: 'windows-1252',
                reason: 'legacy-fallback',
                message:
                    'This text file is not valid UTF-8; it was read as Windows-1252 (Western ' +
                    'European) so accented characters are preserved. If any characters still look ' +
                    'wrong the file may use a different legacy encoding (for example Shift-JIS or ' +
                    'KOI8-R) — re-saving it as UTF-8 will convert exactly.'
            };
        }
    }

    // ==================================================================
    // BUG-11 — default paper size for documents that declare none.
    //
    // SCOPE, measured not assumed: a document that DECLARES a page size
    // already converts at that size (a DOCX declaring A4 at 11906x16838 twips
    // comes out 595.3 x 841.9 pt). Nothing below touches that path. This is
    // only about the inputs that carry no page concept at all — txt, csv,
    // html, and the ODS fixtures whose styles.xml has no `page-layout` — where
    // there is nothing in the file to preserve and the converter must pick.
    //
    // What it picked, and why: LibreOffice asks
    // PaperInfo::getSystemDefaultPaper(), and in THIS build every signal that
    // function consults is unavailable —
    //   1. officecfg Setup/L10N/ooSetupSystemLocale — empty (never set)
    //   2. `paperconf` (libpaper) — compiled out, the call site is guarded by
    //      `#if ! defined(MACOSX) && ! defined(EMSCRIPTEN)`
    //   3. LC_PAPER / nl_langinfo_l(_NL_PAPER_WIDTH) — compiled out, needs
    //      glibc + _GNU_SOURCE; musl/Emscripten defines neither LC_PAPER nor
    //      _NL_PAPER_WIDTH
    //   4. officecfg System/L10N/Locale — empty, because the value is bound to
    //      the platform LocaleBackend and there is no desktop to read
    // — so it reaches its last line of defence,
    //     `if (aLocaleStr.isEmpty()) aLocaleStr = EN_US;`
    // and every user on earth gets US Letter. That is an upstream default that
    // assumes en-US when it knows nothing, not a misconfiguration on our side.
    //
    // The decision now lives HERE, in one pure function,
    // `resolveConversionSettings` below, together with the format locale
    // (docs/design/conversion-settings.md): a setting the user chose, else the
    // browser's (or, in the MCP, the OS's) own locale, else en-GB + A4. All of
    // it is client-side: nothing is sent anywhere, and there is no edge or
    // country lookup.
    // ==================================================================

    /**
     * Countries whose default paper is US Letter.
     *
     * MIRRORED, not invented: this is exactly the list in
     * `libreoffice/i18nutil/source/utility/paper.cxx`,
     * `PaperInfo::getDefaultPaperForLocale()`. Keeping our own copy is what
     * lets the choice be made in one place on the client
     * instead of being scattered through the engine — but a private copy of
     * someone else's table drifts silently, so
     * `tests/gates/test_paper_size.js` re-parses that .cxx and fails if the
     * two ever disagree.
     *
     * Every one was confirmed against native LibreOffice 25.2 in the `lo-ref`
     * image. Note the near-misses that are A4: pt-BR, es-ES, es-AR, es-PE,
     * en-GB, and all of CJK.
     */
    const LETTER_COUNTRIES = [
        'US', // United States
        'PR', // Puerto Rico
        'CA', // Canada
        'VE', // Venezuela
        'CL', // Chile
        'MX', // Mexico
        'CO', // Colombia
        'PH', // Philippines
        'BZ', // Belize
        'CR', // Costa Rica
        'GT', // Guatemala
        'NI', // Nicaragua
        'PA', // Panama
        'SV'  // El Salvador
    ];

    /** The only two paper sizes a conversion can use. */
    const PAPER_SIZES = ['a4', 'letter'];

    /**
     * The paper used whenever we cannot work out anything better.
     *
     * A4, NOT Letter — deliberately, and this is the whole point of the fix.
     * `en-US`/Letter is the upstream fallback that causes this bug and it is
     * wrong for the large majority of the world: A4 is standard everywhere
     * except the US, Canada and the short list above, and A4 is what the
     * dockerized LibreOffice reference emits with no configuration at all
     * (measured). When we do not know where the user is, "United States" is
     * the one guess that is wrong most often.
     */
    const FALLBACK_PAPER = 'a4';

    /**
     * Extract the ISO 3166 alpha-2 region from one BCP-47-ish tag, or null.
     *
     * Handles what browsers actually emit: `en-US`, `en_US`, `zh-Hans-CN`
     * (script subtag skipped), `de-DE-u-ca-buddhist` (extension stopped at).
     * Returns null for a bare language (`de`) and for UN M.49 numeric regions
     * (`es-419`) — LibreOffice compares against alpha-2 country codes, so a
     * numeric region can never match and is not evidence of a country.
     *
     * @param {string} tag
     * @returns {string|null} uppercase 2-letter region
     */
    function regionOfLocale(tag) {
        if (typeof tag !== 'string') return null;
        const parts = tag.trim().replace(/_/g, '-').split('-').filter(Boolean);
        if (parts.length < 2) return null;
        if (!/^[A-Za-z]{2,3}$/.test(parts[0])) return null;
        for (let i = 1; i < parts.length; i++) {
            const p = parts[i];
            if (p.length === 1) return null;             // extension singleton
            if (/^[A-Za-z]{2}$/.test(p)) return p.toUpperCase();
            if (/^[0-9]{3}$/.test(p)) return null;       // M.49 macroregion
        }
        return null;
    }

    /**
     * The worker interface's contract version (the MCP runs this release's
     * worker; root CLAUDE.md, "The worker interface is the MCP's contract").
     * Bumped ONLY for a breaking change to that contract; additive changes keep
     * it. 2 = INIT requires `formatLocale` and `paperSize` (conversion settings,
     * docs/design/conversion-settings.md). 3 = CONVERT requires `conversionTime`
     * and CONVERT_DONE reports `conversionTime`, `conversionTimeFallback` and
     * `conversionTimeOffsetChanged` (docs/design/conversion-time.md §6, N4);
     * INIT is unchanged. The MCP accepts exactly this value.
     */
    const CONTRACT_VERSION = 3;

    /**
     * FG-054: does the WEBSITE ask its engine to decode embedded EOT fonts (a PPTX's
     * ppt/fonts/*.fntdata)? The presentations module is built with libeot, but decodes only when
     * the host asks: INIT.allowEmbeddedEot === true makes the worker set LO_WASM_ALLOW_EOT=1 in the
     * engine's environment (engine patch embedded-fonts-eot-runtime-switch). The browser driver
     * sends it, and tells FontResolver the same (options.acceptEot) so a PPTX's embedded faces stop
     * downloading substitutes the engine will not need. A host that sends nothing (the MCP) gets an
     * engine that refuses EOT and a resolver that keeps every substitute. One constant drives all
     * of it; gate embedded_font_import fails if it and the real engine disagree. Additive:
     * CONTRACT_VERSION is unchanged.
     */
    const WEBSITE_ACCEPTS_EMBEDDED_EOT = true;

    /**
     * FG-021: does the WEBSITE let its engine ask for, and be given, a document password?
     * INIT.allowDocumentPasswords === true makes the worker set LO_WASM_ALLOW_DOCUMENT_PASSWORDS=1 in the
     * engine's environment, and the bridge then enables LibreOfficeKit's password callback. A host that
     * sends nothing (the MCP) gets an engine that refuses encrypted inputs, as before, and refuses a
     * password it is handed as unsupported. Additive: CONTRACT_VERSION is unchanged.
     * FALSE UNTIL the worker passes the user's password through (options.inputPassword, the web
     * agent's step 3): with no password ever supplied there is nothing for the engine to use.
     */
    const WEBSITE_ALLOWS_DOCUMENT_PASSWORDS = false;

    /**
     * FG-054: did the engine accept every embedded face we skipped a substitute
     * for? Compares the resolver's prediction with the worker's listing of the
     * engine's embedded-font directory before and after the conversion.
     *
     * Named faces (DOCX, PPTX) must be present afterwards; a file that was
     * already there counts, because LibreOffice reuses an existing file
     * ("assume it's already been added"). Faces the engine names with a
     * process-wide counter -- <family><N>.ttf for ODF, font<N>.ttf for a name that
     * is not a valid file name -- are checked by count: at least `count` NEW files
     * matching <stem><digits>.ttf.
     *
     * @param {{files:string[], numbered:{stem:string,count:number}[]}|null} expected
     * @param {string[]|null} before
     * @param {string[]|null} after
     * @returns {{missing:string[], missingCounted:number}|{unverifiable:true}|null}
     *   missingCounted: how many counter-named faces did not appear.
     *   null = nothing missing, or nothing to check. {unverifiable:true} = faces
     *   were expected but the after-listing is absent or unreadable (the engine
     *   keeps its embedded fonts elsewhere): the caller must say so loudly and
     *   must NOT retry, since a retry cannot be verified either.
     */
    function embeddedFontMismatch(expected, before, after) {
        if (!expected) return null;
        const files = Array.isArray(expected.files) ? expected.files : [];
        const numbered = (Array.isArray(expected.numbered) ? expected.numbered : [])
            .filter(e => e && typeof e.stem === 'string' && Number(e.count) > 0);
        if (!files.length && !numbered.length) return null;
        if (!Array.isArray(after)) return { unverifiable: true };   // never retry on that
        const now = new Set(after);
        const was = new Set(Array.isArray(before) ? before : []);
        const missing = files.filter(f => !now.has(f));
        const fresh = after.filter(f => !was.has(f));
        let missingCounted = 0;
        for (const { stem, count } of numbered) {
            const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const re = new RegExp('^' + esc + '\\d+\\.ttf$');
            missingCounted += Math.max(0, Number(count) - fresh.filter(f => re.test(f)).length);
        }
        return (missing.length || missingCounted) ? { missing, missingCounted } : null;
    }

    /**
     * FM-3: the (requested family -> family we ship) substitution pairs for one
     * document, from FontResolver's matches. The worker turns each pair into a
     * fontconfig rule (buildSubstitutionRules), in order.
     *
     * A match whose family equals the requested name needs no rule: the engine
     * finds it by name. Every other match does. Without one the requested family
     * is unknown to the engine and resolves through glyph fallback, which is
     * per-DOCUMENT rather than per-family and so collapses every unmatched run
     * onto a single arbitrary face.
     *
     * Shared with the MCP host (FG-055): the website driver and the MCP both call
     * this, so a change here reaches both. The MCP kept its own copy while it was
     * private to conversion_driver.js, and that copy missed the CJK pin below.
     * Feature-detect it with `typeof ConversionProtocol.buildFontSubstitutions`.
     * Additive: CONTRACT_VERSION is unchanged.
     *
     * @param {Array<{family:string, cjkFamily?:string, requestedFont?:string,
     *                requestedFonts?:string[]}>|null} matches
     * @returns {Array<{requested:string, family:string}>|null}
     */
    function buildFontSubstitutions(matches) {
        if (!Array.isArray(matches)) return null;
        const pairs = [];
        const seen = new Set();
        const norm = (s) => String(s).toLowerCase().replace(/\s+/g, '');
        for (const match of matches) {
            if (!match || !match.family) continue;
            for (const requested of (match.requestedFonts || [match.requestedFont])) {
                if (!requested || norm(requested) === norm(match.family)) continue;
                const key = norm(requested);
                if (seen.has(key)) continue;
                seen.add(key);
                pairs.push({ requested, family: match.family });
                // FG-055: a CJK fallback face behind the Latin family
                // (FontMatcher withCjkFallback). Each rule inserts its family
                // immediately BEFORE the requested name (fontconfig `prepend`,
                // not `prepend_first`), so this second rule gives
                // [Liberation Sans, Droid Sans Fallback, <requested>]: the Latin
                // face is the run's face and sets the line's metrics, as before
                // these names were mapped; characters it lacks fall to the CJK
                // face, which is in the list ahead of any other mounted CJK
                // face. Emitted the other way round, Droid led and a Latin-only
                // 等线 line sat 8.7 pt lower (measured).
                if (match.cjkFamily && norm(match.cjkFamily) !== norm(match.family)) {
                    pairs.push({ requested, family: match.cjkFamily });
                }
            }
        }
        return pairs.length ? pairs : null;
    }


    /**
     * Every locale the engine has format data for, keyed by its tag in the
     * ENGINE's spelling (`_` -> `-`, never Intl-canonicalised: `sr-CS` and
     * `kmr-Latn-TR` stay as they are), with the script LibreOffice uses for it.
     * The script is what derivation matches on, and it is not always Intl's:
     * `sr-ME` takes its calendar from `sr-RS` and is Cyrillic, while
     * `Intl.Locale('sr-ME').maximize()` says Latin.
     */
    // BEGIN GENERATED FORMAT_LOCALES — engine/tools/gen_format_locales.js, LibreOffice 30742500f2d3. Do not edit by hand.
    const FORMAT_LOCALE_SCRIPTS = Object.freeze({
        'af-NA': 'Latn',
        'af-ZA': 'Latn',
        'ak-GH': 'Latn',
        'am-ET': 'Ethi',
        'an-ES': 'Latn',
        'ar-AE': 'Arab',
        'ar-BH': 'Arab',
        'ar-DZ': 'Arab',
        'ar-EG': 'Arab',
        'ar-IQ': 'Arab',
        'ar-JO': 'Arab',
        'ar-KW': 'Arab',
        'ar-LB': 'Arab',
        'ar-LY': 'Arab',
        'ar-MA': 'Arab',
        'ar-OM': 'Arab',
        'ar-QA': 'Arab',
        'ar-SA': 'Arab',
        'ar-SY': 'Arab',
        'ar-TN': 'Arab',
        'ar-YE': 'Arab',
        'ast-ES': 'Latn',
        'axk-CG': 'Latn',
        'az-AZ': 'Latn',
        'be-BY': 'Cyrl',
        'beq-CG': 'Latn',
        'bg-BG': 'Cyrl',
        'bkw-CG': 'Latn',
        'bm-ML': 'Latn',
        'bn-BD': 'Beng',
        'bn-IN': 'Beng',
        'bo-CN': 'Tibt',
        'bo-IN': 'Tibt',
        'br-FR': 'Latn',
        'bs-BA': 'Latn',
        'bvx-CG': 'Latn',
        'ca-ES': 'Latn',
        'ca-ES-valencia': 'Latn',
        'cs-CZ': 'Latn',
        'cu-RU': 'Cyrl',
        'cv-RU': 'Cyrl',
        'cy-GB': 'Latn',
        'da-DK': 'Latn',
        'dde-CG': 'Latn',
        'de-AT': 'Latn',
        'de-CH': 'Latn',
        'de-DE': 'Latn',
        'de-LI': 'Latn',
        'de-LU': 'Latn',
        'dsb-DE': 'Latn',
        'dv-MV': 'Thaa',
        'dz-BT': 'Tibt',
        'ebo-CG': 'Latn',
        'ee-GH': 'Latn',
        'el-GR': 'Grek',
        'en-AU': 'Latn',
        'en-BW': 'Latn',
        'en-BZ': 'Latn',
        'en-CA': 'Latn',
        'en-DK': 'Latn',
        'en-GB': 'Latn',
        'en-GH': 'Latn',
        'en-GM': 'Latn',
        'en-GY': 'Latn',
        'en-HK': 'Latn',
        'en-IE': 'Latn',
        'en-IL': 'Latn',
        'en-IN': 'Latn',
        'en-JM': 'Latn',
        'en-KE': 'Latn',
        'en-LK': 'Latn',
        'en-MU': 'Latn',
        'en-MW': 'Latn',
        'en-MY': 'Latn',
        'en-NA': 'Latn',
        'en-NG': 'Latn',
        'en-NZ': 'Latn',
        'en-PH': 'Latn',
        'en-TT': 'Latn',
        'en-US': 'Latn',
        'en-ZA': 'Latn',
        'en-ZM': 'Latn',
        'en-ZW': 'Latn',
        'eo': 'Latn',
        'es-AR': 'Latn',
        'es-BO': 'Latn',
        'es-CL': 'Latn',
        'es-CO': 'Latn',
        'es-CR': 'Latn',
        'es-DO': 'Latn',
        'es-EC': 'Latn',
        'es-ES': 'Latn',
        'es-GT': 'Latn',
        'es-HN': 'Latn',
        'es-MX': 'Latn',
        'es-NI': 'Latn',
        'es-PA': 'Latn',
        'es-PE': 'Latn',
        'es-PR': 'Latn',
        'es-PY': 'Latn',
        'es-SV': 'Latn',
        'es-UY': 'Latn',
        'es-VE': 'Latn',
        'et-EE': 'Latn',
        'eu-ES': 'Latn',
        'ext-ES': 'Latn',
        'fa-IR': 'Arab',
        'fi-FI': 'Latn',
        'fo-FO': 'Latn',
        'fr-BE': 'Latn',
        'fr-BF': 'Latn',
        'fr-BJ': 'Latn',
        'fr-CA': 'Latn',
        'fr-CH': 'Latn',
        'fr-CI': 'Latn',
        'fr-FR': 'Latn',
        'fr-GN': 'Latn',
        'fr-LU': 'Latn',
        'fr-MC': 'Latn',
        'fr-ML': 'Latn',
        'fr-NE': 'Latn',
        'fr-SN': 'Latn',
        'fr-TG': 'Latn',
        'fur-IT': 'Latn',
        'fy-NL': 'Latn',
        'ga-IE': 'Latn',
        'gd-GB': 'Latn',
        'gl-ES': 'Latn',
        'gos-NL': 'Latn',
        'gsc-FR': 'Latn',
        'gu-IN': 'Gujr',
        'gug-PY': 'Latn',
        'ha-Latn-GH': 'Latn',
        'ha-Latn-NG': 'Latn',
        'haw-US': 'Latn',
        'he-IL': 'Hebr',
        'hi-IN': 'Deva',
        'hil-PH': 'Latn',
        'hr-HR': 'Latn',
        'hsb-DE': 'Latn',
        'ht-HT': 'Latn',
        'hu-HU': 'Latn',
        'hy-AM': 'Armn',
        'ia': 'Latn',
        'id-ID': 'Latn',
        'ilo-PH': 'Latn',
        'is-IS': 'Latn',
        'it-CH': 'Latn',
        'it-IT': 'Latn',
        'iyx-CG': 'Latn',
        'ja-JP': 'Jpan',
        'jbo': 'Latn',
        'ka-GE': 'Geor',
        'kab-DZ': 'Latn',
        'kk-KZ': 'Cyrl',
        'kkw-CG': 'Latn',
        'kl-GL': 'Latn',
        'km-KH': 'Khmr',
        'kmr-Latn-TR': 'Latn',
        'kn-IN': 'Knda',
        'kng-CG': 'Latn',
        'ko-KR': 'Kore',
        'ky-KG': 'Cyrl',
        'la-VA': 'Latn',
        'lb-LU': 'Latn',
        'ldi-CG': 'Latn',
        'lg-UG': 'Latn',
        'lgr-SB': 'Latn',
        'lif-NP': 'Deva',
        'lij-IT': 'Latn',
        'lld-IT': 'Latn',
        'ln-CD': 'Latn',
        'lo-LA': 'Laoo',
        'lt-LT': 'Latn',
        'ltg-LV': 'Latn',
        'lv-LV': 'Latn',
        'mai-IN': 'Deva',
        'mdw-CG': 'Latn',
        'mfe-MU': 'Latn',
        'min-ID': 'Latn',
        'mk-MK': 'Cyrl',
        'mkw-CG': 'Latn',
        'ml-IN': 'Mlym',
        'mn-Cyrl-MN': 'Cyrl',
        'mn-Mong-MN': 'Mong',
        'mos-BF': 'Latn',
        'mr-IN': 'Deva',
        'ms-MY': 'Latn',
        'mt-MT': 'Latn',
        'my-MM': 'Mymr',
        'myv-RU': 'Cyrl',
        'nb-NO': 'Latn',
        'nds-DE': 'Latn',
        'ne-NP': 'Deva',
        'ngz-CG': 'Latn',
        'njx-CG': 'Latn',
        'njy-CG': 'Latn',
        'nl-BE': 'Latn',
        'nl-NL': 'Latn',
        'nn-NO': 'Latn',
        'no-NO': 'Latn',
        'nr-ZA': 'Latn',
        'nso-ZA': 'Latn',
        'ny-MW': 'Latn',
        'oc-ES-aranes': 'Latn',
        'oc-FR-lengadoc': 'Latn',
        'om-ET': 'Latn',
        'or-IN': 'Orya',
        'pa-IN': 'Guru',
        'pap-BQ': 'Latn',
        'pap-CW': 'Latn',
        'pdc-US': 'Latn',
        'pjt-AU': 'Latn',
        'pl-PL': 'Latn',
        'plt-MG': 'Latn',
        'pt-AO': 'Latn',
        'pt-BR': 'Latn',
        'pt-MZ': 'Latn',
        'pt-PT': 'Latn',
        'pui-CO': 'Latn',
        'puu-CG': 'Latn',
        'ro-MD': 'Latn',
        'ro-RO': 'Latn',
        'ru-RU': 'Cyrl',
        'rue-SK': 'Cyrl',
        'rw-RW': 'Latn',
        'sat-IN': 'Olck',
        'sat-Olck-IN': 'Olck',
        'sc-IT': 'Latn',
        'sdj-CG': 'Latn',
        'sg-CF': 'Latn',
        'shs-CA': 'Latn',
        'sid-ET': 'Latn',
        'sk-SK': 'Latn',
        'sl-SI': 'Latn',
        'so-SO': 'Latn',
        'sq-AL': 'Latn',
        'sr-CS': 'Cyrl',
        'sr-Latn-CS': 'Latn',
        'sr-Latn-ME': 'Latn',
        'sr-Latn-RS': 'Latn',
        'sr-ME': 'Cyrl',
        'sr-RS': 'Cyrl',
        'ss-ZA': 'Latn',
        'st-ZA': 'Latn',
        'sun-ID': 'Latn',
        'sv-FI': 'Latn',
        'sv-SE': 'Latn',
        'sw-TZ': 'Latn',
        'szl-PL': 'Latn',
        'ta-IN': 'Taml',
        'te-IN': 'Telu',
        'tek-CG': 'Latn',
        'tg-TJ': 'Cyrl',
        'th-TH': 'Thai',
        'ti-ER': 'Ethi',
        'tk-TM': 'Latn',
        'tn-ZA': 'Latn',
        'tpi-PG': 'Latn',
        'tr-TR': 'Latn',
        'ts-ZA': 'Latn',
        'tsa-CG': 'Latn',
        'tt-RU': 'Cyrl',
        'tyx-CG': 'Latn',
        'ug-CN': 'Arab',
        'uk-UA': 'Cyrl',
        'ur-PK': 'Arab',
        'uz-UZ': 'Latn',
        've-ZA': 'Latn',
        'vec-IT': 'Latn',
        'vi-VN': 'Latn',
        'vif-CG': 'Latn',
        'vro-EE': 'Latn',
        'wa-BE': 'Latn',
        'xh-ZA': 'Latn',
        'xku-CG': 'Latn',
        'yi-US': 'Hebr',
        'yom-CG': 'Latn',
        'zh-CN': 'Hans',
        'zh-HK': 'Hant',
        'zh-MO': 'Hant',
        'zh-SG': 'Hans',
        'zh-TW': 'Hant',
        'zu-ZA': 'Latn',
    });
    // END GENERATED FORMAT_LOCALES

    /** The locales a user or the MCP may set, in the engine's spelling. */
    const FORMAT_LOCALES = Object.freeze(Object.keys(FORMAT_LOCALE_SCRIPTS));

    /** Format locale used when nothing says anything (with A4: a coherent pair). */
    const FALLBACK_FORMAT_LOCALE = 'en-GB';

    /** Language, script, region and variants of an engine tag. */
    function splitEngineTag(tag) {
        const parts = tag.split('-');
        const out = { language: parts[0], script: null, region: null, variants: [] };
        for (let i = 1; i < parts.length; i++) {
            const p = parts[i];
            if (i === 1 && /^[A-Z][a-z]{3}$/.test(p)) out.script = p;
            else if (!out.region && out.variants.length === 0 && /^([A-Z]{2}|[0-9]{3})$/.test(p)) out.region = p;
            else out.variants.push(p);
        }
        return out;
    }

    // language-script-region -> engine tag, for the entries a locale can be
    // DERIVED to: a language and a country, no variant. Bare-language (`eo`) and
    // variant (`ca-ES-valencia`) entries are reachable by an explicit setting only.
    const DERIVABLE_FORMAT_LOCALES = (() => {
        const map = new Map();
        for (const tag of FORMAT_LOCALES) {
            const p = splitEngineTag(tag);
            if (!p.region || p.variants.length) continue;
            const key = p.language + '-' + FORMAT_LOCALE_SCRIPTS[tag] + '-' + p.region;
            if (!map.has(key)) map.set(key, tag);
        }
        return map;
    })();

    /**
     * The engine's `LANG` value for a format locale, or null if it is not one.
     * A language-region tag uses the POSIX form (`de-DE` -> `de_DE.UTF-8`).
     * A tag with a script or variant is passed as the BCP 47 tag itself
     * (`sr-Latn-RS.UTF-8`): LibreOffice's LocaleBackend turns a LANG it cannot
     * read as POSIX into a LanguageTag, and that is the only spelling that
     * reaches these locales. Measured 2026-10-10 (month names of an XLSX date):
     * `sr_RS.UTF-8@latin` still gives Cyrillic `децембар` and `mn_MN.UTF-8`
     * Cyrillic Mongolian, while `sr-Latn-RS.UTF-8` gives `decembar` and
     * `mn-Mong-MN.UTF-8` Mongolian script. Gate `format_locale_engine`.
     * @param {string} tag a FORMAT_LOCALES entry
     * @returns {string|null}
     */
    function toPosixLocale(tag) {
        if (typeof tag !== 'string' || !Object.prototype.hasOwnProperty.call(FORMAT_LOCALE_SCRIPTS, tag)) return null;
        const p = splitEngineTag(tag);
        if (!p.script && !p.variants.length) {
            return (p.region ? p.language + '_' + p.region : p.language) + '.UTF-8';
        }
        return tag + '.UTF-8';
    }

    /**
     * One locale string as a browser or an OS reports it -> Intl.Locale, or null
     * when it carries no information. Accepts POSIX spellings (`en_US.UTF-8`,
     * `sr_RS@latin`); a macro-region (`es-419`) is dropped so the language's own
     * default country applies; `C`, `POSIX` (with any codeset) and `und` are not
     * information. Of the glibc modifiers only `@latin` and `@cyrillic` carry
     * information (the script); others (`@euro`, `@valencia`) are ignored —
     * variant entries are reachable by an explicit setting only. Never throws.
     */
    function parseLocaleInput(raw) {
        if (typeof raw !== 'string') return null;
        let s = raw.trim();
        let modifier = '';
        const at = s.indexOf('@');
        if (at >= 0) { modifier = s.slice(at + 1).toLowerCase(); s = s.slice(0, at); }
        const dot = s.indexOf('.');
        if (dot >= 0) s = s.slice(0, dot);
        if (!s || /^(c|posix)$/i.test(s)) return null;
        s = s.replace(/_/g, '-');
        let loc;
        try {
            loc = new Intl.Locale(s);
            if (modifier === 'latin') loc = new Intl.Locale(loc.language, { script: 'Latn', region: loc.region });
            else if (modifier === 'cyrillic') loc = new Intl.Locale(loc.language, { script: 'Cyrl', region: loc.region });
            // A macro-region (UN M.49 area: 419 Latin America, 150 Europe, 001
            // World …) names no country. Owner decision 2026-10-10 (design §11,
            // "macro-region tags"): drop it and let maximize() choose the
            // language's own default — es-419 -> es-ES, pt-419 -> pt-BR,
            // en-001 and en-150 -> en-US — rather than counting the entry as
            // unsupported and falling back to en-GB.
            if (loc.region && /^[0-9]{3}$/.test(loc.region)) {
                loc = new Intl.Locale(loc.language, loc.script ? { script: loc.script } : {});
            }
        } catch (_) {
            return null;
        }
        if (!loc.language || loc.language === 'und') return null;
        return loc;
    }

    /**
     * What one informative locale says: the format locale it derives to (null
     * if the engine has none — unsupported) and the paper of its country (null
     * without a country, and null when unsupported: A-1, an entry the engine
     * cannot use is information for neither setting).
     */
    function deriveFromLocale(loc) {
        let max;
        try { max = loc.maximize(); } catch (_) { return { formatLocale: null, paperSize: null }; }
        const key = max.language + '-' + max.script + '-' + max.region;
        const formatLocale = DERIVABLE_FORMAT_LOCALES.get(key) || null;
        if (!formatLocale) return { formatLocale: null, paperSize: null };
        return { formatLocale, paperSize: paperForRegion(max.region) };
    }

    function paperForRegion(region) {
        if (typeof region !== 'string' || !/^[A-Z]{2}$/.test(region)) return null;
        return LETTER_COUNTRIES.indexOf(region) >= 0 ? 'letter' : 'a4';
    }

    /** The first entry of a chain that carries information, or null. */
    function firstInformative(list) {
        const arr = Array.isArray(list) ? list : (typeof list === 'string' ? [list] : []);
        for (const raw of arr) {
            const loc = parseLocaleInput(raw);
            if (loc) return loc;
        }
        return null;
    }

    function warnIgnored(field, value) {
        if (typeof console !== 'undefined' && console.warn) {
            console.warn(`[ConversionSettings] ignoring invalid ${field} ${JSON.stringify(value)}; resolving from the locale instead`);
        }
    }

    /**
     * THE decision: the format locale and paper size a conversion uses.
     * docs/design/conversion-settings.md; plans/conversion-settings-implementation.md §3.
     *
     *   format locale: input.formatLocale > derived from `languages` > en-GB
     *   paper size:    input.paperSize > derived from `paperLanguages ?? languages`
     *                  > derived from the RESOLVED format locale > A4
     *
     * A chain is read at its first informative entry only (`C`, `POSIX`, `und`
     * and junk are skipped). An entry the engine has no locale for counts as no
     * information for both settings (A-1), so `en-GB` + A4 is used together
     * exactly when nothing says anything. An invalid explicit value is logged
     * and ignored, never thrown. `source` is for logs and tests only: it is
     * never shown to users nor put in MCP results.
     *
     * @param {{formatLocale?: string, paperSize?: string, languages?: string[],
     *          paperLanguages?: string[]}} input
     * @returns {{formatLocale: string, paperSize: 'a4'|'letter',
     *            source: {formatLocale: string, paperSize: string}}}
     */
    function resolveConversionSettings(input) {
        const inp = (input && typeof input === 'object') ? input : {};
        const source = {};

        let formatLocale = null;
        if (inp.formatLocale !== undefined && inp.formatLocale !== null) {
            if (typeof inp.formatLocale === 'string' &&
                    Object.prototype.hasOwnProperty.call(FORMAT_LOCALE_SCRIPTS, inp.formatLocale)) {
                formatLocale = inp.formatLocale;
                source.formatLocale = 'setting';
            } else {
                warnIgnored('formatLocale', inp.formatLocale);
            }
        }
        const langLoc = firstInformative(inp.languages);
        const fromLanguages = langLoc ? deriveFromLocale(langLoc) : null;
        if (!formatLocale && fromLanguages && fromLanguages.formatLocale) {
            formatLocale = fromLanguages.formatLocale;
            source.formatLocale = 'locale';
        }
        if (!formatLocale) {
            formatLocale = FALLBACK_FORMAT_LOCALE;
            source.formatLocale = 'fallback';
        }

        let paperSize = null;
        if (inp.paperSize !== undefined && inp.paperSize !== null) {
            if (inp.paperSize === 'a4' || inp.paperSize === 'letter') {
                paperSize = inp.paperSize;
                source.paperSize = 'setting';
            } else {
                warnIgnored('paperSize', inp.paperSize);
            }
        }
        if (!paperSize) {
            const own = inp.paperLanguages !== undefined && inp.paperLanguages !== null
                ? firstInformative(inp.paperLanguages) : langLoc;
            const fromOwn = own ? deriveFromLocale(own).paperSize : null;
            if (fromOwn) {
                paperSize = fromOwn;
                source.paperSize = 'locale';
            }
        }
        if (!paperSize) {
            const fromFormat = paperForRegion(splitEngineTag(formatLocale).region);
            if (fromFormat && source.formatLocale !== 'fallback') {
                paperSize = fromFormat;
                source.paperSize = 'locale';
            }
        }
        if (!paperSize) {
            paperSize = FALLBACK_PAPER;
            source.paperSize = 'fallback';
        }
        return { formatLocale, paperSize, source };
    }

    /**
     * localStorage key of the website's override (plan §4):
     * {"v":1,"formatLocale"?,"paperSize"?,"conversionTime"?}. The same key in
     * sessionStorage holds {"v":1,"conversionTime":"<explicit date-time>"}: an
     * explicit "now" lives only in the open tab (conversion-time design N6).
     */
    const SETTINGS_STORAGE_KEY = 'conversion-settings';

    // ---- FEAT-11: the time limit (owner-approved brief, 2026-10-31) ----------------------
    //
    // One flat limit per conversion, whatever the file's size or type: a conversion that takes
    // longer stops. Default 10 minutes, 0.1 to 120, decimals allowed (0.1 = 6 s). The MCP has
    // the same option (time_limit_minutes / timeLimitMinutes) with the SAME values and wording
    // (process rule 6): change both together. The website stores it with the other settings,
    // {"v":1, ..., "timeLimitMinutes": N}, behind the release-only flag timeLimitSetting.
    const TIME_LIMIT_DEFAULT_MINUTES = 10;
    const TIME_LIMIT_MIN_MINUTES = 0.1;
    const TIME_LIMIT_MAX_MINUTES = 120;
    const TIME_LIMIT_TEXT = Object.freeze({
        invalid: 'Enter a time limit between 0.1 and 120 minutes.',
    });
    /** The number of minutes as people write it: 10, 0.5, 2.5 (no trailing zeros). */
    function formatMinutes(minutes) {
        return String(Math.round(Number(minutes) * 1000) / 1000);
    }
    /** "1 minute" for exactly 1, otherwise "N minutes" (0.1 minutes, 1.5 minutes, 10 minutes). */
    function minutesText(minutes) {
        const n = formatMinutes(minutes);
        return n === '1' ? '1 minute' : `${n} minutes`;
    }
    /** "Stopped after the time limit (N minutes). You can change the time limit in Settings." */
    function timeLimitReachedMessage(minutes) {
        return `Stopped after the time limit (${minutesText(minutes)}). You can change the time limit in Settings.`;
    }
    /**
     * A typed or stored time limit, checked: a finite number of minutes from 0.1 to 120
     * inclusive (a numeric string is accepted, as an <input type=number> gives one).
     * @returns {{ok: true, minutes: number} | {ok: false, message: string}}
     */
    function parseTimeLimitMinutes(value) {
        const n = typeof value === 'number' ? value
            : (typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : NaN);
        if (!Number.isFinite(n) || n < TIME_LIMIT_MIN_MINUTES || n > TIME_LIMIT_MAX_MINUTES) {
            return { ok: false, message: TIME_LIMIT_TEXT.invalid };
        }
        return { ok: true, minutes: n };
    }
    /** The error a conversion settles with when the time limit is reached. Never retried. */
    function timeLimitReachedError(minutes) {
        const err = new Error(timeLimitReachedMessage(minutes));
        err.code = 'TIME_LIMIT_REACHED';
        err.timeLimitMinutes = Number(minutes);
        return err;
    }

    // ---- FF-7: the smallest text size of a CSV/TSV laid out by the in-page converter ----------------
    // "Long values" Auto / Never wrap scale a page down to keep a long value on one line, never below this size. Owner decision
    // 2026-11-07: a REMEMBERED setting beside the paper size (not per file), 4 to 10 points, default 6. The MCP has the same option
    // (csv.min_font_pt) with the SAME range and default: change both together. Stored as {"v":1, ..., "csvMinFontPt": N}.
    const CSV_MIN_FONT_PT_DEFAULT = 6;
    const CSV_MIN_FONT_PT_MIN = 4;
    const CSV_MIN_FONT_PT_MAX = 10;
    const CSV_MIN_FONT_PT_TEXT = Object.freeze({
        invalid: 'Enter a smallest text size between 4 and 10 points.',
    });
    /**
     * A typed or stored smallest text size, checked: a finite number of points from 4 to 10 inclusive
     * (a numeric string is accepted, as an <input type=number> gives one).
     * @returns {{ok: true, points: number} | {ok: false, message: string}}
     */
    function parseCsvMinFontPt(value) {
        const n = typeof value === 'number' ? value
            : (typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : NaN);
        if (!Number.isFinite(n) || n < CSV_MIN_FONT_PT_MIN || n > CSV_MIN_FONT_PT_MAX) {
            return { ok: false, message: CSV_MIN_FONT_PT_TEXT.invalid };
        }
        return { ok: true, points: n };
    }

    // ---- FEAT-42: the Markdown size limit (a USER SETTING, owner 2026-12-06: default 512 KB, changeable, 0 = no limit) ----
    // Stored as {"v":1, ..., "markdownMaxKB": N} (a whole number of KB from 0 to 1,048,576); the MCP has the same setting (markdown.max_kb) with the same default.
    const MARKDOWN_MAX_KB_LIMIT = 1048576;
    const MARKDOWN_MAX_KB_TEXT = Object.freeze({ invalid: 'Enter a whole number of kilobytes, or 0 for no limit.' });
    function parseMarkdownMaxKB(value) {
        const n = typeof value === 'number' ? value : (typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value.trim()) : NaN);
        if (!Number.isInteger(n) || n < 0 || n > MARKDOWN_MAX_KB_LIMIT) return { ok: false, message: MARKDOWN_MAX_KB_TEXT.invalid };
        return { ok: true, kb: n };
    }

    /**
     * The website's stored override, as resolver input fields. Each field is
     * optional (overriding one keeps the other automatic). Anything unreadable —
     * no storage (private window), bad JSON, another version — is no override,
     * never an error: the resolver then validates the values themselves.
     * `conversionTime` is passed through as stored (validated, and the N6
     * storage rule applied, by resolveConversionTimeSetting) — also so that a
     * settings panel merging into the stored object keeps it.
     * @param {string|null|undefined} raw the stored string
     * @returns {{formatLocale?: string, paperSize?: string, conversionTime?: string}}
     */
    function parseStoredSettings(raw) {
        if (typeof raw !== 'string' || !raw) return {};
        let obj;
        try { obj = JSON.parse(raw); } catch (_) { return {}; }
        if (!obj || typeof obj !== 'object' || obj.v !== 1) return {};
        const out = {};
        if (obj.formatLocale !== undefined) out.formatLocale = obj.formatLocale;
        if (obj.paperSize !== undefined) out.paperSize = obj.paperSize;
        if (obj.conversionTime !== undefined) out.conversionTime = obj.conversionTime;
        // FEAT-11: a stored time limit that is not valid is ignored (the default applies).
        if (obj.timeLimitMinutes !== undefined && parseTimeLimitMinutes(obj.timeLimitMinutes).ok) {
            out.timeLimitMinutes = Number(obj.timeLimitMinutes);
        }
        // FF-7: likewise a stored smallest text size that is not valid (the default applies).
        if (obj.csvMinFontPt !== undefined && parseCsvMinFontPt(obj.csvMinFontPt).ok) {
            out.csvMinFontPt = Number(obj.csvMinFontPt);
        }
        // FEAT-42: the stored Markdown size limit (KB; 0 = no limit); an invalid stored value is ignored (the default applies, never "no limit").
        if (obj.markdownMaxKB !== undefined && parseMarkdownMaxKB(obj.markdownMaxKB).ok) out.markdownMaxKB = Number(obj.markdownMaxKB);
        // FEAT-27 (owner-approved brief: "remembered like the other Full-control settings"): the Full control checkbox "Remove text hidden under shapes".
        // Stored ONLY as true (absent = off); anything else is ignored. It is a choice the user made, never sent anywhere; whether it is OFFERED and USED
        // is the page's call (release flag hiddenTextRemoval + resultNotices + an engine with 'pdf-hidden-text'), and the result states a removal every time.
        if (obj.dropHiddenText === true) out.dropHiddenText = true;
        return out;
    }

    /**
     * The settings for a conversion in THIS browser: the stored override, then
     * navigator.languages (website precedence, plan §0). Main thread only — a
     * Worker has no localStorage. Never throws.
     *
     * Also `conversionTime` (docs/design/conversion-time.md §8, N6): an
     * explicit date-time from this tab's sessionStorage, else `document` or
     * `system` from localStorage, else 'document'. It is sent per CONVERT, not
     * in INIT, so it is not part of the driver's settingsKey (§6, N4).
     */
    // FEAT-12 (queue model, owner-approved 2026-10-31): settings are SNAPSHOT when a file is
    // queued. While a queued conversion runs, the page pins its snapshot here, so every reader
    // (the driver, the CSV fast path) converts with the settings the file was queued with, even
    // if the user changes them meanwhile. `{ live: true }` reads the real current settings (the
    // settings panel, and the snapshot for the next file). Page-only: the worker never sees it.
    let pinnedBrowserSettings = null;
    function pinBrowserConversionSettings(snapshot) {
        pinnedBrowserSettings = snapshot ? JSON.parse(JSON.stringify(snapshot)) : null;
        return function unpin() { pinnedBrowserSettings = null; };
    }

    function resolveBrowserConversionSettings(opts) {
        if (pinnedBrowserSettings && !(opts && opts.live)) return JSON.parse(JSON.stringify(pinnedBrowserSettings));
        let stored = {};
        try {
            if (typeof localStorage !== 'undefined' && localStorage) {
                stored = parseStoredSettings(localStorage.getItem(SETTINGS_STORAGE_KEY));
            }
        } catch (_) { /* storage blocked: no override */ }
        let session = {};
        try {
            if (typeof sessionStorage !== 'undefined' && sessionStorage) {
                session = parseStoredSettings(sessionStorage.getItem(SETTINGS_STORAGE_KEY));
            }
        } catch (_) { /* storage blocked: no explicit time */ }
        let languages = [];
        try {
            if (typeof navigator !== 'undefined' && navigator) {
                languages = (navigator.languages && navigator.languages.length) ? navigator.languages
                    : (navigator.language ? [navigator.language] : []);
            }
        } catch (_) { /* no navigator */ }
        const resolved = resolveConversionSettings({ ...stored, languages: Array.from(languages || []) });
        resolved.conversionTime = resolveConversionTimeSetting(stored.conversionTime, session.conversionTime);
        // FEAT-11: the stored time limit, else the default. Whether it is USED is the driver's
        // call (release-only flag timeLimitSetting).
        resolved.timeLimitMinutes = stored.timeLimitMinutes !== undefined ? stored.timeLimitMinutes : TIME_LIMIT_DEFAULT_MINUTES;
        // FF-7: the remembered smallest text size for a CSV/TSV page scaled down by "Long values".
        resolved.csvMinFontPt = stored.csvMinFontPt !== undefined ? stored.csvMinFontPt : CSV_MIN_FONT_PT_DEFAULT;
        // FEAT-42: the Markdown size limit in KB (default 512, 0 = no limit). Whether it is USED is the driver's call (release flag markdownInput).
        resolved.markdownMaxKB = stored.markdownMaxKB !== undefined ? stored.markdownMaxKB : MARKDOWN_DEFAULT_MAX_KB;
        // FEAT-27: the remembered "Remove text hidden under shapes" choice (default off).
        resolved.dropHiddenText = stored.dropHiddenText === true;
        return resolved;
    }

    /**
     * What LibreOffice would choose for these browser languages ON ITS OWN,
     * with no help from us.
     *
     * This is not hypothetical, and it is the single most important fact about
     * this whole area — MEASURED on the shipped build with nothing patched and
     * nothing overridden, varying only Chrome's `--lang`:
     *
     *     simple.txt  en-US -> 612 x 792 (Letter)    de-DE -> 595.3 x 841.9 (A4)
     *                 en-CA -> 612 x 792 (Letter)    ja-JP -> 595.3 x 841.9 (A4)
     *
     * The engine ALREADY follows the user's browser locale. The chain is:
     * Emscripten synthesises `LANG` from `navigator.languages[0]` in
     * `getEnvStrings()` (visible in the generated soffice.js:
     * `((navigator.languages && navigator.languages[0]) || "C").replace("-","_") + ".UTF-8"`),
     * LibreOffice's LocaleBackend (shell/source/backends/localebe, confirmed
     * compiled into soffice.wasm) reads it, that populates
     * `officecfg System/L10N/Locale`, and `PaperInfo::getSystemDefaultPaper()`
     * consults exactly that before giving up and defaulting to en-US.
     *
     * So BUG-11's "every conversion is Letter" is an artefact of the harness
     * that observed it: headless Chrome in Docker reports en-US, and en-US
     * genuinely IS Letter. The one thing the engine gets wrong is the case it
     * cannot resolve — a browser reporting no usable region falls through to
     * LibreOffice's hardcoded `EN_US`, i.e. Letter, which is the wrong guess
     * for most of the world. Re-measured 2026-10-05 (FG-164): bare `en`, `de`,
     * `fr`, `ja` all give Letter unaided.
     *
     * @param {string|string[]|null|undefined} languages
     * @returns {'a4'|'letter'} what the engine does unaided
     */
    function enginePaperForLocales(languages) {
        const list = Array.isArray(languages) ? languages : (languages ? [languages] : []);
        for (const tag of list) {
            const region = regionOfLocale(tag);
            if (!region) continue;
            return LETTER_COUNTRIES.indexOf(region) >= 0 ? 'letter' : 'a4';
        }
        // No usable region anywhere: LibreOffice reaches
        // `if (aLocaleStr.isEmpty()) aLocaleStr = EN_US;` and returns Letter.
        return 'letter';
    }

    // ------------------------------------------------------------------
    // Conversion time ("now") — docs/design/conversion-time.md.
    //
    // The engine's real-time clock is `Date.now` (§2, measured): the worker
    // pins it for the duration of one CONVERT (§3), so NOW()/TODAY(), DATE
    // fields and the PDF CreationDate all read the conversion time. Everything
    // below is pure apart from documentTimeOf's use of DecompressionStream, so
    // the website worker, the MCP's Node host and the unit tests run one
    // implementation (§4.1).
    // ------------------------------------------------------------------

    /** The default everywhere (§1: "the default takes the date time from the source input document"). */
    const CONVERSION_TIME_DEFAULT = 'document';

    // N8: the accepted range, as wall-time tuples [y, mo, d, h, mi, s]. Excel's
    // date system starts at 1900; PDF dates have four-digit years. The whole of
    // the last second is inside (milliseconds are not compared): the reply
    // reports seconds anyway.
    const CONVERSION_TIME_MIN = [1900, 1, 1, 0, 0, 0];
    const CONVERSION_TIME_MAX = [9999, 12, 31, 23, 59, 59];

    // §6: the RFC 3339 profile, nothing else. Week dates (2026-W05-6), ordinal
    // dates (2026-031), the basic format (20260131T233000), durations, a space
    // for `T`, lowercase `t`/`z` and more than three fractional digits all fail
    // here, by construction rather than by a list of exclusions. An offset needs
    // a time: `2026-01-31Z` is not in the profile.
    const CONVERSION_TIME_RE =
        /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/;

    function daysInMonth(y, mo) {
        return new Date(Date.UTC(y, mo, 0)).getUTCDate();
    }

    /** Compare a wall time with a [y, mo, d, h, mi, s] tuple: -1, 0 or 1. */
    function compareWall(w, t) {
        const a = [w.y, w.mo, w.d, w.h, w.mi, w.s];
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== t[i]) return a[i] < t[i] ? -1 : 1;
        }
        return 0;
    }

    /** A calendar-valid wall time (no 2026-02-30, no hour 24, no leap second). */
    function isValidWall(w) {
        return !!w && Number.isInteger(w.y) && w.mo >= 1 && w.mo <= 12 &&
            w.d >= 1 && w.d <= daysInMonth(w.y, w.mo) &&
            w.h >= 0 && w.h <= 23 && w.mi >= 0 && w.mi <= 59 && w.s >= 0 && w.s <= 59 &&
            w.ms >= 0 && w.ms <= 999;
    }

    function wallInRange(w) {
        return compareWall(w, CONVERSION_TIME_MIN) >= 0 && compareWall(w, CONVERSION_TIME_MAX) <= 0;
    }

    /**
     * Validate a `conversionTime` value (the worker contract, §6; the worker
     * refuses with it, the website and the MCP pre-check with it).
     *
     *   'document' | 'auto' (N9 alias)  -> mode 'document'
     *   'system'                        -> mode 'system'
     *   YYYY-MM-DDTHH:MM[:SS[.fff]][Z|±HH:MM] or YYYY-MM-DD -> mode 'explicit'
     *
     * An explicit value must be a real calendar date and time inside N8's range
     * (1900-01-01T00:00 to 9999-12-31T23:59:59, compared on the wall time as
     * typed). A date alone is 00:00 on that date (§5). Exact strings only: no
     * trimming, no case folding — this is a contract field, not user input.
     *
     * @param {*} value
     * @returns {{ok: true, mode: 'document'|'system'|'explicit',
     *            wall: {y,mo,d,h,mi,s,ms}|null, offsetMinutes: number|null, dateOnly: boolean}
     *          | {ok: false, reason: string}}
     */
    function parseConversionTime(value) {
        if (value === 'document' || value === 'auto') {
            return { ok: true, mode: 'document', wall: null, offsetMinutes: null, dateOnly: false };
        }
        if (value === 'system') {
            return { ok: true, mode: 'system', wall: null, offsetMinutes: null, dateOnly: false };
        }
        if (typeof value !== 'string') {
            return { ok: false, reason: 'missing or not a string (expected "document", "system" or an RFC 3339 date-time)' };
        }
        const m = CONVERSION_TIME_RE.exec(value);
        if (!m) {
            return { ok: false, reason: 'not "document", "system", YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS[.fff]][Z|±HH:MM]' };
        }
        const wall = {
            y: +m[1], mo: +m[2], d: +m[3],
            h: m[4] !== undefined ? +m[4] : 0,
            mi: m[5] !== undefined ? +m[5] : 0,
            s: m[6] !== undefined ? +m[6] : 0,
            ms: m[7] !== undefined ? +(m[7] + '00').slice(0, 3) : 0,
        };
        if (!isValidWall(wall)) return { ok: false, reason: 'not a real date and time' };
        let offsetMinutes = null;
        if (m[8] === 'Z') {
            offsetMinutes = 0;
        } else if (m[8] !== undefined) {
            const oh = +m[8].slice(1, 3), om = +m[8].slice(4, 6);
            if (oh > 23 || om > 59) return { ok: false, reason: 'not a valid UTC offset' };
            offsetMinutes = (m[8][0] === '-' ? -1 : 1) * (oh * 60 + om);
        }
        if (!wallInRange(wall)) return { ok: false, reason: 'outside 1900-01-01T00:00 to 9999-12-31T23:59:59' };
        return { ok: true, mode: 'explicit', wall, offsetMinutes, dateOnly: m[4] === undefined };
    }

    /**
     * The instant whose wall time in THIS realm's time zone is `wall` (§5,
     * N3/T5: "what you type is what the document shows"). One implementation
     * for the worker and the CSV fast path. The local-time Date constructor is
     * exactly what the engine's `localtime` inverts (§2, measured).
     *
     * A wall time that does not exist (a daylight-saving gap) moves forward by
     * the gap, and an ambiguous one takes the earlier instant — the Date
     * constructor's rule; the reported conversionTime shows what was used.
     */
    function localInstantOfWall(wall) {
        return new Date(wall.y, wall.mo - 1, wall.d, wall.h || 0, wall.mi || 0, wall.s || 0, wall.ms || 0).getTime();
    }

    /** This realm's UTC offset at `instant`, in whole minutes (east positive). */
    function localOffsetMinutesAt(instant) {
        // Historic local mean time can be a fraction of a minute; RFC 3339 cannot say that.
        return Math.round(-new Date(instant).getTimezoneOffset()) || 0;
    }

    /**
     * `instant` as RFC 3339 in this realm's zone, seconds precision, with the
     * offset actually used: CONVERT_DONE.conversionTime (§6), e.g.
     * 2026-01-31T23:30:00-08:00. A zero offset is written +00:00.
     */
    function formatConversionTime(instant) {
        const t = new Date(instant);
        const pad = (n, w) => String(n).padStart(w || 2, '0');
        const off = localOffsetMinutesAt(instant);
        const abs = Math.abs(off);
        return `${pad(t.getFullYear(), 4)}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}` +
            `T${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}` +
            `${off < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
    }

    /**
     * THE decision: which instant a conversion's "now" is, and what the reply
     * says about it (§3-§5). Shared by the worker and the CSV fast path so the
     * two cannot disagree.
     *
     *   system   -> no pin; the real clock (never a fallback, §8)
     *   explicit -> the typed wall time in this zone; offsetChanged when the
     *               value carried an offset this zone does not have then (N3).
     *               An offset this zone DOES have at that wall time is honoured
     *               exactly, which also picks the right one of the two instants
     *               a daylight-saving overlap gives one wall time (Berlin
     *               2026-10-25T02:30+01:00 is the second 02:30, not the first)
     *   document -> the document's date: a value with an offset is that
     *               instant (shown in this zone, §5); a zone-less value is a
     *               wall time. No date -> the real clock, fallback (§4.2)
     *
     * @param {object} parsed   an ok parseConversionTime() result
     * @param {object|null} docTime  documentTimeOf() result (document mode only)
     * @param {number} nowMs    the real clock
     * @returns {{pin: boolean, instant: number, conversionTime: string,
     *            fallback: boolean, offsetChanged: boolean}}
     */
    function conversionClockOf(parsed, docTime, nowMs) {
        const clock = (pin, instant, fallback, offsetChanged) =>
            ({ pin, instant, conversionTime: formatConversionTime(instant), fallback, offsetChanged });
        if (!parsed || !parsed.ok) throw new Error('conversionClockOf: needs a valid parseConversionTime() result');
        if (parsed.mode === 'system') return clock(false, nowMs, false, false);
        if (parsed.mode === 'explicit') {
            if (parsed.offsetMinutes !== null) {
                // The typed instant, if this zone shows exactly the typed wall
                // time at it: then wall time AND instant are what was typed, no
                // flag. The Date constructor alone always takes the earlier
                // instant of an overlap, and would report the other offset.
                const w = parsed.wall;
                const exact = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s, w.ms) - parsed.offsetMinutes * 60000;
                const t = new Date(exact);
                if (t.getFullYear() === w.y && t.getMonth() === w.mo - 1 && t.getDate() === w.d &&
                        t.getHours() === w.h && t.getMinutes() === w.mi && t.getSeconds() === w.s) {
                    return clock(true, exact, false, false);
                }
            }
            const instant = localInstantOfWall(parsed.wall);
            const offsetChanged = parsed.offsetMinutes !== null &&
                parsed.offsetMinutes !== localOffsetMinutesAt(instant);
            return clock(true, instant, false, offsetChanged);
        }
        if (docTime && docTime.ok) {
            const w = docTime.wall;
            const instant = docTime.offsetMinutes === null
                ? localInstantOfWall(w)
                : Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s, w.ms) - docTime.offsetMinutes * 60000;
            return clock(true, instant, false, false);
        }
        return clock(false, nowMs, true, false);
    }

    /**
     * The website's `conversionTime` setting from what is stored (N6):
     * `document`/`system` persist in localStorage['conversion-settings'];
     * an explicit date-time counts ONLY from sessionStorage (the open tab), so
     * a back-dated "now" set once cannot silently back-date every document
     * converted months later. An explicit value found in localStorage is
     * ignored for exactly that reason; anything invalid is no setting.
     * Default: 'document'. Never throws.
     *
     * @param {*} persisted the `conversionTime` field of the localStorage object
     * @param {*} session   the `conversionTime` field of the sessionStorage object
     * @returns {string} a value parseConversionTime accepts ('auto' -> 'document')
     */
    function resolveConversionTimeSetting(persisted, session) {
        if (session !== undefined && session !== null) {
            const s = parseConversionTime(session);
            if (s.ok && s.mode === 'explicit') return session;
            if (typeof console !== 'undefined' && console.warn) {
                console.warn(`[ConversionSettings] ignoring session conversionTime ${JSON.stringify(session)}: ` +
                             (s.ok ? 'only an explicit date-time is kept per tab' : s.reason));
            }
        }
        if (persisted !== undefined && persisted !== null) {
            const p = parseConversionTime(persisted);
            if (p.ok && p.mode !== 'explicit') return p.mode;
            if (typeof console !== 'undefined' && console.warn) {
                console.warn(`[ConversionSettings] ignoring stored conversionTime ${JSON.stringify(persisted)}: ` +
                             (p.ok ? 'an explicit date-time is kept only in the open tab (N6)' : p.reason));
            }
        }
        return CONVERSION_TIME_DEFAULT;
    }

    // ---- documentTimeOf: the document's own date (§4, N1, N10, N11) ------

    // §4 table: formats that carry no date.
    const NO_DATE_FORMATS = new Set(['txt', 'csv', 'tsv']);
    const HTML_FORMATS = new Set(['html', 'htm', 'xhtml']);
    // Reads stay bounded whatever the input: §4.1's "first 64 KB" for RTF and
    // HTML; a flat ODF's office:meta comes first in the file (LibreOffice
    // writes it before settings, styles and body), so 1 MB is generous; an
    // inflated metadata part is a few KB, so 4 MB stops a zip bomb early.
    const TEXT_SCAN_BYTES = 64 * 1024;
    const FLAT_ODF_SCAN_BYTES = 1024 * 1024;
    const MAX_PART_BYTES = 4 * 1024 * 1024;
    const OUTPUT_PART_BYTES = 256 * 1024 * 1024;   // a part of the engine's own output that the link repair reads

    const NS_DCTERMS = 'http://purl.org/dc/terms/';
    const NS_DC = 'http://purl.org/dc/elements/1.1/';
    const NS_ODF_META = 'urn:oasis:names:tc:opendocument:xmlns:meta:1.0';
    const NS_ODF_OFFICE = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
    const NS_XMP = 'http://ns.adobe.com/xap/1.0/';

    function u16le(u8, o) { return u8[o] | (u8[o + 1] << 8); }
    function u32le(u8, o) { return (u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16) | (u8[o + 3] << 24)) >>> 0; }
    function u64le(u8, o) { return u32le(u8, o) + u32le(u8, o + 4) * 4294967296; }

    /** Bytes as one char per byte. Only ever used on bounded windows. */
    function latin1(u8) {
        let s = '';
        for (let i = 0; i < u8.length; i += 0x8000) {
            s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(u8.length, i + 0x8000)));
        }
        return s;
    }

    function asciiBytes(str) {
        const out = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
        return out;
    }

    function matchesAt(u8, pat, at) {
        if (at < 0 || at + pat.length > u8.length) return false;
        for (let j = 0; j < pat.length; j++) if (u8[at + j] !== pat[j]) return false;
        return true;
    }

    /** Last index of `pat` in u8[0, before), or -1. Native lastIndexOf on the first byte keeps it fast on big PDFs. */
    function lastIndexOfBytes(u8, pat, before) {
        let i = Math.min(before === undefined ? u8.length : before, u8.length) - pat.length;
        while (i >= 0) {
            i = u8.lastIndexOf(pat[0], i);
            if (i < 0) return -1;
            if (matchesAt(u8, pat, i)) return i;
            i--;
        }
        return -1;
    }

    function indexOfBytes(u8, pat, from, to) {
        const end = Math.min(to === undefined ? u8.length : to, u8.length) - pat.length;
        let i = Math.max(0, from || 0);
        while (i <= end) {
            i = u8.indexOf(pat[0], i);
            if (i < 0 || i > end) return -1;
            if (matchesAt(u8, pat, i)) return i;
            i++;
        }
        return -1;
    }

    /** A document date as stored: {wall, offsetMinutes} (null offset = a wall time), or null. */
    function storedDate(wall, offsetMinutes) {
        return isValidWall(wall) ? { wall, offsetMinutes } : null;
    }

    /**
     * ISO 8601 / W3CDTF / xsd:dateTime as documents store it — deliberately
     * more lenient than the contract profile (documents write `.123456789`,
     * `+0100` and zone-less times). A date alone is 00:00. Year-only and
     * year-month W3CDTF values are not a "now" and count as no date.
     */
    function parseIsoDocumentDate(str) {
        if (typeof str !== 'string') return null;
        const m = /^\s*(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?\s*$/i.exec(str);
        if (!m) return null;
        const wall = {
            y: +m[1], mo: +m[2], d: +m[3],
            h: m[4] !== undefined ? +m[4] : 0, mi: m[5] !== undefined ? +m[5] : 0,
            s: m[6] !== undefined ? +m[6] : 0, ms: m[7] !== undefined ? +(m[7] + '00').slice(0, 3) : 0,
        };
        let off = null;
        if (m[8] !== undefined) {
            if (/^z$/i.test(m[8])) off = 0;
            else {
                const digits = m[8].slice(1).replace(':', '');
                const oh = +digits.slice(0, 2), om = digits.length > 2 ? +digits.slice(2, 4) : 0;
                if (oh > 23 || om > 59) return null;
                off = (m[8][0] === '-' ? -1 : 1) * (oh * 60 + om);
            }
        }
        return storedDate(wall, off);
    }

    /** A PDF date string, D:YYYY[MM[DD[HH[mm[SS]]]]][Z|±HH'mm'] (ISO 32000-1 §7.9.4). No O part = a wall time. */
    function parsePdfDate(str) {
        if (typeof str !== 'string') return null;
        const m = /^\s*(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Zz+-])(?:(\d{2})'?(?:(\d{2})'?)?)?)?/.exec(str);
        if (!m) return null;
        const wall = { y: +m[1], mo: m[2] ? +m[2] : 1, d: m[3] ? +m[3] : 1, h: m[4] ? +m[4] : 0,
                       mi: m[5] ? +m[5] : 0, s: m[6] ? +m[6] : 0, ms: 0 };
        let off = null;
        if (m[7] === 'Z' || m[7] === 'z') off = 0;
        else if (m[7]) {
            const oh = m[8] ? +m[8] : 0, om = m[9] ? +m[9] : 0;
            if (oh > 23 || om > 59) return null;
            off = (m[7] === '-' ? -1 : 1) * (oh * 60 + om);
        }
        return storedDate(wall, off);
    }

    /** OLE FILETIME (100 ns since 1601-01-01 UTC) -> a UTC stored date. */
    function filetimeDate(low, high) {
        // As a double: 2026 is ~1.3e17 ticks, past 2^53, so the last few
        // 100 ns ticks round away; milliseconds are exact.
        const ms = Math.floor((high * 4294967296 + low) / 10000) - 11644473600000;
        const t = new Date(ms);
        if (Number.isNaN(t.getTime())) return null;
        return storedDate({ y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate(), h: t.getUTCHours(),
                            mi: t.getUTCMinutes(), s: t.getUTCSeconds(), ms: t.getUTCMilliseconds() }, 0);
    }

    function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

    function decodeXmlText(s) {
        return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (all, e) => {
            if (e === 'lt') return '<'; if (e === 'gt') return '>'; if (e === 'amp') return '&';
            if (e === 'quot') return '"'; if (e === 'apos') return "'";
            const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
        });
    }

    /** Every prefix `nsXml` binds to `nsUri` (prefixes are the document's choice, not fixed names). */
    function xmlPrefixesFor(nsXml, nsUri) {
        const out = [];
        const re = /xmlns:([A-Za-z_][\w.-]*)\s*=\s*(["'])(.*?)\2/g;
        let m;
        while ((m = re.exec(nsXml))) if (m[3] === nsUri && out.indexOf(m[1]) < 0) out.push(m[1]);
        return out;
    }

    /**
     * Text of the first element {nsUri}localName in `scope`, prefixes taken
     * from `nsXml`; also an element that declares nsUri as its own default
     * namespace. No DOMParser: a Worker has none, and neither has Node.
     */
    function xmlElementText(nsXml, scope, nsUri, localName) {
        const ln = escapeRe(localName);
        for (const p of xmlPrefixesFor(nsXml, nsUri)) {
            const q = escapeRe(p) + ':' + ln;
            const m = new RegExp('<' + q + '(?:\\s[^>]*)?>([^<]*)</' + q + '\\s*>').exec(scope);
            if (m) return decodeXmlText(m[1]).trim();
        }
        const d = new RegExp('<' + ln + '\\s[^>]*xmlns\\s*=\\s*(["\'])' + escapeRe(nsUri) + '\\1[^>]*>([^<]*)</' + ln + '\\s*>').exec(scope);
        return d ? decodeXmlText(d[2]).trim() : null;
    }

    /** Inner text of the first {nsUri}localName element in `xml`, or null. */
    function xmlElementInner(xml, nsUri, localName) {
        for (const p of xmlPrefixesFor(xml, nsUri)) {
            const q = escapeRe(p) + ':' + escapeRe(localName);
            const m = new RegExp('<' + q + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + q + '\\s*>').exec(xml);
            if (m) return m[1];
        }
        return null;
    }

    /** An XMP property in element (<xmp:ModifyDate>v</…>) or attribute (xmp:ModifyDate="v") form. */
    function xmpProperty(xml, localName) {
        const el = xmlElementText(xml, xml, NS_XMP, localName);
        if (el) return el;
        for (const p of xmlPrefixesFor(xml, NS_XMP)) {
            const m = new RegExp('\\s' + escapeRe(p) + ':' + escapeRe(localName) + '\\s*=\\s*(["\'])(.*?)\\1').exec(xml);
            if (m) return decodeXmlText(m[2]).trim();
        }
        return null;
    }

    // ---- ZIP (OOXML, ODF) --------------------------------------------------

    /** The central directory: name (lowercased) -> entry. Never reads the entries themselves. */
    function zipDirectory(u8) {
        const EOCD = 0x06054b50;
        let eocd = -1;
        for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 0xffff); i--) {
            if (u32le(u8, i) === EOCD) { eocd = i; break; }
        }
        if (eocd < 0) throw new Error('ZIP: no end of central directory');
        let count = u16le(u8, eocd + 10);
        let cdSize = u32le(u8, eocd + 12);
        let cdOffset = u32le(u8, eocd + 16);
        if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
            const loc = eocd - 20;
            if (loc < 0 || u32le(u8, loc) !== 0x07064b50) throw new Error('ZIP64: no locator');
            const rec = u64le(u8, loc + 8);
            if (rec + 56 > u8.length || u32le(u8, rec) !== 0x06064b50) throw new Error('ZIP64: no end record');
            count = u64le(u8, rec + 32);
            cdSize = u64le(u8, rec + 40);
            cdOffset = u64le(u8, rec + 48);
        }
        if (cdOffset + cdSize > u8.length) throw new Error('ZIP: central directory outside the file');
        const entries = new Map();
        let p = cdOffset;
        let duplicates = 0;    // FEAT-28: records whose name an earlier record already has
        let outsideFile = 0;   // BUG-68: entries whose local header cannot lie inside the file (counted over every record, duplicates included)
        for (let n = 0; n < count && p + 46 <= u8.length && u32le(u8, p) === 0x02014b50; n++) {
            const nameLen = u16le(u8, p + 28), extraLen = u16le(u8, p + 30), commentLen = u16le(u8, p + 32);
            const e = {
                flags: u16le(u8, p + 8), method: u16le(u8, p + 10),
                compSize: u32le(u8, p + 20), size: u32le(u8, p + 24), localOffset: u32le(u8, p + 42),
                crc: u32le(u8, p + 16), dosTime: u16le(u8, p + 12), dosDate: u16le(u8, p + 14),   // FEAT-28: the packager copies them
            };
            const name = latin1(u8.subarray(p + 46, p + 46 + nameLen));
            e.name = name;   // the name as written (the map key is lower-cased)
            // ZIP64 extended information: only the fields that overflowed, in this order.
            let x = p + 46 + nameLen;
            const xEnd = x + extraLen;
            while (x + 4 <= xEnd) {
                const id = u16le(u8, x), len = u16le(u8, x + 2);
                if (id === 0x0001) {
                    let q = x + 4;
                    if (e.size === 0xffffffff) { e.size = u64le(u8, q); q += 8; }
                    if (e.compSize === 0xffffffff) { e.compSize = u64le(u8, q); q += 8; }
                    if (e.localOffset === 0xffffffff) { e.localOffset = u64le(u8, q); }
                }
                x += 4 + len;
            }
            if (e.localOffset + 30 > u8.length) outsideFile++;
            const key = name.toLowerCase();   // OPC part names compare case-insensitively
            if (!entries.has(key)) entries.set(key, e); else duplicates++;
            p += 46 + nameLen + extraLen + commentLen;
        }
        entries.outsideFile = outsideFile;
        entries.duplicates = duplicates;
        entries.recordCount = count;
        return entries;
    }

    /**
     * Inflate raw DEFLATE with the platform's DecompressionStream
     * ('deflate-raw': browsers and workers; Node >= 20.12 / 21.2, the MCP
     * requires >= 22.21). The one non-pure dependency, and the reason
     * documentTimeOf is async. Stops reading past `maxOut`.
     */
    async function inflateRaw(data, maxOut) {
        if (typeof DecompressionStream !== 'function') throw new Error('DecompressionStream unavailable');
        const ds = new DecompressionStream('deflate-raw');
        const writer = ds.writable.getWriter();
        const reader = ds.readable.getReader();
        writer.write(data).then(() => writer.close()).catch(() => { /* surfaces through read() */ });
        const chunks = [];
        let total = 0;
        for (;;) {
            let step;
            try {
                step = await reader.read();
            } catch (e) {
                // The platform's message is often just the error's name.
                throw new Error('ZIP: corrupt DEFLATE data (' + ((e && (e.message || e.name)) || e) + ')');
            }
            const { done, value } = step;
            if (done) break;
            total += value.length;
            if (total > maxOut) {
                reader.cancel().catch(() => {});
                throw new Error('ZIP: metadata part larger than ' + maxOut + ' bytes');
            }
            chunks.push(value);
        }
        const out = new Uint8Array(total);
        let o = 0;
        for (const c of chunks) { out.set(c, o); o += c.length; }
        return out;
    }

    async function zipEntryText(u8, entry, maxBytes = MAX_PART_BYTES) {
        if (entry.flags & 1) {
            // Traditional ZIP encryption is declared in BOTH places: the central directory and the entry's own local header. A
            // flag only the central directory carries is damage (a flipped bit), not a password: BUG-71 reported a damaged
            // .odt as "password-protected" because one flipped bit in the manifest's flags said so. Genuine encryption still
            // throws `encrypted`; a mismatch is just an unreadable part (not known to be protected; the engine gets the file).
            const at = entry.localOffset;
            const localAgrees = at + 30 <= u8.length && u32le(u8, at) === 0x04034b50 && (u16le(u8, at + 6) & 1) === 1;
            if (localAgrees) { const e = new Error('ZIP: encrypted entry'); e.encrypted = true; throw e; }
            throw new Error('ZIP: the encryption flag of an entry differs between the central directory and its local header (damaged)');
        }
        if (entry.size > maxBytes) throw new Error('ZIP: metadata part too large');
        const lh = entry.localOffset;
        if (lh + 30 > u8.length || u32le(u8, lh) !== 0x04034b50) throw new Error('ZIP: bad local header');
        const start = lh + 30 + u16le(u8, lh + 26) + u16le(u8, lh + 28);
        if (start + entry.compSize > u8.length) throw new Error('ZIP: entry outside the file');
        const raw = u8.subarray(start, start + entry.compSize);
        let bytes;
        if (entry.method === 0) bytes = raw;
        else if (entry.method === 8) bytes = await inflateRaw(raw.slice(), maxBytes);
        else throw new Error('ZIP: compression method ' + entry.method);
        return new TextDecoder('utf-8').decode(bytes);
    }

    // ------------------------------------------------------------------------
    // FEAT-28 (owner-approved 2026-11-20): macros survive ONLY a same-family OOXML round trip, and are carried, never read.
    //
    // The engine converts to the PLAIN format as it always did (docx, xlsx, pptx). packageMacros then copies the input's VBA project (+ vbaData.xml, customUI and what
    // those point at) UNCHANGED into the output package and switches the package's content types to the macro-enabled ones. The VBA is never parsed, interpreted or run
    // (scripting stays off in the engine), only bytes: each carried part is inflated once, within bounds, to prove its declared size and CRC (so a lying zip entry is
    // refused), and then copied as the compressed bytes it was. The digital signature (vbaProjectSignature*.bin) is DROPPED: the file changed, a signature over the old
    // one would be a lie. A macro-enabled output is always an explicit target the user picks (docm, dotm, xlsm, xltm, pptm, potm, ppsm), never implied.
    //
    // The zip bounds are the same as the other zip checks (zipDirectory / zipEntryText / inflateRaw / MAX_PART_BYTES: no encrypted entry, a local header inside the file,
    // a part inflated to at most its bound), plus its own (MACRO_LIMITS). Anything else is a coded refusal, MACRO_CARRY_FAILED with a reason, and NEVER a plain file under
    // a macro-enabled name. The packager rewrites the zip with fresh local headers (no data descriptors, no extras), writes the few edited text parts STORED with their
    // CRC-32 and copies the other entries' compressed bytes as they are. ZIP64 is refused (an output near 4 GB is not a document this product makes).
    // ------------------------------------------------------------------------
    const MACRO_TARGETS = Object.freeze({
        docm: Object.freeze({ family: 'word', engine: 'docx', main: 'application/vnd.ms-word.document.macroEnabled.main+xml' }),
        dotm: Object.freeze({ family: 'word', engine: 'docx', main: 'application/vnd.ms-word.template.macroEnabledTemplate.main+xml' }),
        xlsm: Object.freeze({ family: 'excel', engine: 'xlsx', main: 'application/vnd.ms-excel.sheet.macroEnabled.main+xml' }),
        xltm: Object.freeze({ family: 'excel', engine: 'xlsx', main: 'application/vnd.ms-excel.template.macroEnabled.main+xml' }),
        pptm: Object.freeze({ family: 'powerpoint', engine: 'pptx', main: 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml' }),
        potm: Object.freeze({ family: 'powerpoint', engine: 'pptx', main: 'application/vnd.ms-powerpoint.template.macroEnabled.main+xml' }),
        ppsm: Object.freeze({ family: 'powerpoint', engine: 'pptx', main: 'application/vnd.ms-powerpoint.slideshow.macroEnabled.main+xml' }),
    });
    // The macro input and the macro targets it offers: the document or workbook or presentation as macro-enabled, plus its template kind when the input IS a template.
    const MACRO_INPUT_TARGETS = Object.freeze({
        docm: Object.freeze(['docm']), dotm: Object.freeze(['docm', 'dotm']),
        xlsm: Object.freeze(['xlsm']), xltm: Object.freeze(['xlsm', 'xltm']),
        pptm: Object.freeze(['pptm']), potm: Object.freeze(['pptm', 'potm']), ppsm: Object.freeze(['pptm', 'ppsm']),
    });
    const MACRO_LIMITS = Object.freeze({
        maxParts: 64,                    // carried parts (the project, vbaData, customUI and what they point at)
        maxPartBytes: 16 * 1024 * 1024,  // one carried part, inflated
        maxTotalBytes: 32 * 1024 * 1024, // all carried parts, inflated
        maxRatio: 500, ratioFloor: 1024 * 1024,   // a part over 1 MiB that claims to inflate more than 500 times is refused
        maxEntries: 20000,               // entries of the input and of the output
        maxName: 256,                    // bytes of a part name
        maxOutBytes: 0xf0000000,         // below 4 GB: ZIP64 is not written
    });
    const MACRO_REL_VBA = 'http://schemas.microsoft.com/office/2006/relationships/vbaProject';
    const MACRO_REL_UI = Object.freeze(['http://schemas.microsoft.com/office/2006/relationships/ui/extensibility', 'http://schemas.microsoft.com/office/2007/relationships/ui/extensibility']);
    const MACRO_REL_WORD_VBA_DATA = 'http://schemas.microsoft.com/office/2006/relationships/wordVbaData';
    const MACRO_REL_IMAGE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
    // The ribbon's pictures, and ONLY these, by extension: the packager sets the content type (nothing is copied from the input), and no SVG (it can hold script and links).
    const MACRO_IMAGE_TYPES = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff' });
    const USER_TEXT_MACRO_FAILED = 'The macros could not be carried over safely, so no file was made. Convert to the plain format, without macros, instead.';
    const USER_TEXT_MACRO_PASSWORD = 'This file is password-protected, so its macros cannot be carried over. Remove the password and try again, or convert to a plain format.';

    /** The macro-enabled targets offered for an input extension ([] for anything else, plain files included). */
    function macroTargetsForInput(ext) {
        const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
        return Object.prototype.hasOwnProperty.call(MACRO_INPUT_TARGETS, e) ? MACRO_INPUT_TARGETS[e].slice() : [];
    }
    /** The plain format the engine converts to for a macro-enabled target (docm -> docx), or null when `target` is not one. */
    function macroEngineTarget(target) {
        const t = String(target == null ? '' : target).toLowerCase();
        return Object.prototype.hasOwnProperty.call(MACRO_TARGETS, t) ? MACRO_TARGETS[t].engine : null;
    }
    function isMacroTarget(target) { return macroEngineTarget(target) !== null; }
    /** The release flag macroRoundTrip AND result notices, both an explicit true (the page's switch; a host with no FeatureFlags, such as the MCP, is not 'the page'). */
    function macroRoundTripFlagsOn() {
        try {
            const ff = typeof FeatureFlags !== 'undefined' ? FeatureFlags : (typeof window !== 'undefined' ? window.FeatureFlags : null);
            return !!(ff && typeof ff.get === 'function' && ff.get('macroRoundTrip', false) === true && ff.get('resultNotices', false) === true);
        } catch (e) { return false; }
    }
    /**
     * The page's compatible targets for an input: the registry's list, plus the macro-enabled targets a macro input offers when the flags are on; and NOTHING for the five
     * macro-enabled types that were not accepted before (dotm, xltm, pptm, potm, ppsm) while the flags are off.
     */
    function withMacroTargets(base, ext, flagsOn) {
        const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
        if (!flagsOn) return NEW_MACRO_INPUT_EXTENSIONS.includes(e) ? [] : base;
        return base.concat(macroTargetsForInput(e).filter((t) => !base.includes(t)));
    }

    function macroError(reason, detail, userMessage) {
        const e = new Error('MACRO_CARRY_FAILED: ' + reason + (detail ? ' (' + detail + ')' : ''));
        e.code = 'MACRO_CARRY_FAILED'; e.reason = reason; e.userMessage = userMessage || USER_TEXT_MACRO_FAILED;
        return e;
    }
    /**
     * Before the engine: is there a reason a macro-enabled TARGET cannot work for this input? A password-protected Open XML file is an encrypted container (an old
     * compound file), not a zip: the engine would open it with the password, and the packager could then not read the original's macros. Refused up front with its own sentence.
     * @returns {{code: string, reason: string, message: string}|null}
     */
    function macroInputProblem(bytes, ext) {
        const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
        if (!Object.prototype.hasOwnProperty.call(MACRO_INPUT_TARGETS, e)) return null;
        const u8 = macroToU8(bytes);
        if (u8 && u8.length >= 8 && CFB_MAGIC.every((b, i) => u8[i] === b)) return { code: 'MACRO_CARRY_FAILED', reason: 'password-protected-input', message: USER_TEXT_MACRO_PASSWORD };
        return null;
    }

    let CRC32_TABLE = null;
    function crc32(u8) {
        if (!CRC32_TABLE) {
            CRC32_TABLE = new Uint32Array(256);
            for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); CRC32_TABLE[n] = c >>> 0; }
        }
        let c = 0xffffffff;
        for (let i = 0; i < u8.length; i++) c = CRC32_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    }

    /** A part name that is safe to write and to resolve: no backslash, control character, absolute path, dot segment or empty segment; a trailing slash (a directory entry) is allowed. */
    function macroSafeName(name) {
        if (typeof name !== 'string' || name.length < 1 || name.length > MACRO_LIMITS.maxName) return false;
        if (/[\\\u0000-\u001f\u007f]/.test(name) || name.startsWith('/')) return false;
        const body = name.endsWith('/') ? name.slice(0, -1) : name;
        if (!body) return false;
        for (const seg of body.split('/')) if (seg === '' || seg === '.' || seg === '..') return false;
        return true;
    }
    function macroDirOf(name) { const i = name.lastIndexOf('/'); return i < 0 ? '' : name.slice(0, i); }
    function macroRelsName(name) { const i = name.lastIndexOf('/'); return (i < 0 ? '' : name.slice(0, i + 1)) + '_rels/' + name.slice(i + 1) + '.rels'; }
    /** A relationship target resolved against the folder of its source part: a part name, or null (a URL, a path above the root, an unsafe name). */
    function macroResolve(baseDir, target) {
        const t = String(target || '').split('#')[0];
        if (!t || /^[a-z][a-z0-9+.-]*:/i.test(t)) return null;
        const parts = t.startsWith('/') || !baseDir ? [] : baseDir.split('/');
        for (const seg of t.split('/')) {
            if (seg === '' || seg === '.') continue;
            if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
        }
        const name = parts.join('/');
        return macroSafeName(name) ? name : null;
    }
    function macroAttrs(s) {
        const out = {};
        const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let m;
        while ((m = re.exec(s))) out[m[1].toLowerCase()] = decodeXmlText(m[2] !== undefined ? m[2] : m[3]);
        return out;
    }
    function macroRels(xml) {
        const out = [];
        const re = /<Relationship\b([^>]*?)\/?>/g;
        let m;
        while ((m = re.exec(xml))) {
            const a = macroAttrs(m[1]);
            out.push({ raw: m[0], id: a.id || '', type: a.type || '', target: a.target || '', external: /^external$/i.test(a.targetmode || '') });
            if (out.length > 5000) throw macroError('too-many-relationships');
        }
        return out;
    }
    const macroXmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const macroBytes = (s) => new TextEncoder().encode(s);
    function macroToU8(b) {
        return ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : Object.prototype.toString.call(b) === '[object ArrayBuffer]' ? new Uint8Array(b) : null;
    }
    function macroNameBytes(name) { const o = new Uint8Array(name.length); for (let i = 0; i < name.length; i++) o[i] = name.charCodeAt(i) & 0xff; return o; }

    /** The compressed bytes of an entry, located through its local header, within the file. Encrypted entries and unknown methods are refused. */
    function macroEntryRaw(u8, e) {
        if (e.flags & 1) throw macroError('encrypted', e.name);
        if (e.method !== 0 && e.method !== 8) throw macroError('method', e.name + ': ' + e.method);
        if (e.size >= 0xffffffff || e.compSize >= 0xffffffff || e.localOffset >= 0xffffffff) throw macroError('zip64', e.name);
        const lh = e.localOffset;
        if (lh + 30 > u8.length || u32le(u8, lh) !== 0x04034b50) throw macroError('corrupt', 'local header of ' + e.name);
        const start = lh + 30 + u16le(u8, lh + 26) + u16le(u8, lh + 28);
        if (start + e.compSize > u8.length) throw macroError('corrupt', 'entry outside the file: ' + e.name);
        return u8.subarray(start, start + e.compSize);
    }
    async function macroPartText(u8, e) {
        try { return await zipEntryText(u8, e); } catch (err) { throw macroError(err && err.encrypted ? 'encrypted' : 'corrupt', e.name); }
    }
    async function macroRelsOf(u8, dir, relsPart) {
        const e = dir.get(relsPart.toLowerCase());
        return e ? macroRels(await macroPartText(u8, e)) : [];
    }
    /** A carried part: bounded, its declared size and CRC proven by one bounded inflate, returned as the COMPRESSED bytes it already is. */
    async function macroVerifiedRaw(u8, e) {
        if (e.size > MACRO_LIMITS.maxPartBytes) throw macroError('too-large', e.name);
        if (e.size > MACRO_LIMITS.ratioFloor && e.size > e.compSize * MACRO_LIMITS.maxRatio) throw macroError('ratio', e.name);
        const raw = macroEntryRaw(u8, e);
        let plain;
        if (e.method === 0) plain = raw;
        else {
            try { plain = await inflateRaw(raw.slice(), MACRO_LIMITS.maxPartBytes); } catch (err) { throw macroError('corrupt', 'inflating ' + e.name); }
        }
        if (plain.length !== e.size || crc32(plain) !== e.crc) throw macroError('corrupt', 'size or CRC of ' + e.name + ' differs from its directory');
        return { raw, head: plain.subarray(0, 64) };
    }
    // What a carried part must look like, by role (a part that does not is not carried, and the notice says so).
    const macroIsCfb = (h) => h.length >= 8 && CFB_MAGIC.every((b, i) => h[i] === b);
    function macroIsXml(h) { let i = h.length >= 3 && h[0] === 0xef && h[1] === 0xbb && h[2] === 0xbf ? 3 : 0; while (i < h.length && (h[i] === 0x20 || h[i] === 0x09 || h[i] === 0x0a || h[i] === 0x0d)) i++; return h[i] === 0x3c; }
    const MACRO_IMAGE_MAGIC = Object.freeze({
        png: (h) => h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47, jpg: (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff, jpeg: (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
        gif: (h) => h[0] === 0x47 && h[1] === 0x49 && h[2] === 0x46 && h[3] === 0x38, bmp: (h) => h[0] === 0x42 && h[1] === 0x4d,
        tif: (h) => (h[0] === 0x49 && h[1] === 0x49 && h[2] === 0x2a && h[3] === 0) || (h[0] === 0x4d && h[1] === 0x4d && h[2] === 0 && h[3] === 0x2a), tiff: (h) => (h[0] === 0x49 && h[1] === 0x49 && h[2] === 0x2a && h[3] === 0) || (h[0] === 0x4d && h[1] === 0x4d && h[2] === 0 && h[3] === 0x2a),
    });
    async function macroMainPart(u8, dir, which) {
        const root = await macroRelsOf(u8, dir, '_rels/.rels');
        const r = root.find((x) => !x.external && /\/officeDocument$/.test(x.type));
        const name = r ? macroResolve('', r.target) : null;
        if (!name || !dir.has(name.toLowerCase())) throw macroError('no-main', which);
        return { name: dir.get(name.toLowerCase()).name, rootRels: root };
    }

    /**
     * Carry the input's macros into the engine's plain output and make it macro-enabled.
     * @param {Uint8Array|ArrayBuffer} inputBytes   the user's macro-enabled file (docm, dotm, xlsm, xltm, pptm, potm, ppsm)
     * @param {Uint8Array|ArrayBuffer} outputBytes  the engine's docx / xlsx / pptx
     * @param {{target: string, inputExt: string}} opts  target: the macro-enabled id the user picked; inputExt: the input's extension
     * @returns {Promise<{data: Uint8Array, hadMacros: boolean, carried: string[], signatureDropped: boolean, externalDropped: number}>}
     * @throws Error with code MACRO_CARRY_FAILED, a reason and a userMessage; never returns a plain file under a macro-enabled name.
     */
    async function packageMacros(inputBytes, outputBytes, opts) {
        const o = opts || {};
        const target = String(o.target == null ? '' : o.target).toLowerCase();
        const ext = String(o.inputExt == null ? '' : o.inputExt).toLowerCase().replace(/^.*\./, '');
        const spec = Object.prototype.hasOwnProperty.call(MACRO_TARGETS, target) ? MACRO_TARGETS[target] : null;
        if (!spec || !macroTargetsForInput(ext).includes(target)) throw macroError('target', '.' + ext + ' to .' + target);
        const inp = macroToU8(inputBytes), out = macroToU8(outputBytes);
        if (!inp || !out) throw macroError('bytes');
        const pw = macroInputProblem(inp, ext);
        if (pw) throw macroError(pw.reason, null, pw.message);
        if (out.length > MACRO_LIMITS.maxOutBytes || inp.length > MACRO_LIMITS.maxOutBytes) throw macroError('too-large', 'the file');
        let inDir, outDir;
        try { inDir = zipDirectory(inp); } catch (e) { throw macroError('input-unreadable'); }
        try { outDir = zipDirectory(out); } catch (e) { throw macroError('output-unreadable'); }
        if (inDir.outsideFile > 0 || outDir.outsideFile > 0 || outDir.duplicates > 0 || outDir.size + outDir.duplicates !== outDir.recordCount) throw macroError('corrupt', 'the zip directory');
        if (inDir.size > MACRO_LIMITS.maxEntries || outDir.size > MACRO_LIMITS.maxEntries) throw macroError('too-many-entries');
        const inMain = await macroMainPart(inp, inDir, 'input');
        const outMain = await macroMainPart(out, outDir, 'output');

        // ---- what to carry: an ALLOW-LIST BY ROLE (never "whatever the relationships say") ----
        //   project   the part the main part's vbaProject relationship names, named vbaProject.bin, a compound file;
        //   vbaData   from the project ONLY, Word only, the wordVbaData relationship, named vbaData.xml, XML;
        //   ribbon    from the package root ONLY, the ui/extensibility relationships, customUI/<name>.xml, XML (and only when there IS a project);
        //   image     from a ribbon part ONLY, the image relationship, under customUI/, by an extension of MACRO_IMAGE_TYPES, with that kind's magic bytes.
        // Nothing deeper, nothing else. The packager sets the content type of every carried part by its role; nothing is copied from the input. Everything that
        // is left out is COUNTED, and the result says so (partsDropped, externalDropped, signatureDropped, ribbonDropped: no silent change).
        let signatureDropped = [...inDir.keys()].some((k) => /vbaprojectsignature[^/]*$/.test(k));
        let externalDropped = 0, partsDropped = 0, ribbonDropped = false;
        const carried = [];           // { name, entry, role, type, raw }
        const carriedRels = [];       // { name, xml }: the rels of a carried part, filtered to what was carried
        const taken = new Map();
        let carriedBytes = 0;
        const mainAdds = [], rootAdds = [];
        const take = async (name, role, type, sniff, mustHave) => {
            const key = name.toLowerCase();
            if (taken.has(key)) return taken.get(key).role === role ? taken.get(key) : null;
            const e = inDir.get(key);
            if (!e) return null;
            if (carried.length >= MACRO_LIMITS.maxParts) throw macroError('too-many-parts');
            carriedBytes += e.size;
            if (carriedBytes > MACRO_LIMITS.maxTotalBytes) throw macroError('too-large', 'the carried parts together');
            const v = await macroVerifiedRaw(inp, e);
            if (!sniff(v.head)) { if (mustHave) throw macroError('bad-target', 'not a macro project'); return null; }
            const item = { name: e.name, entry: e, role, type, raw: v.raw };
            carried.push(item); taken.set(key, item);
            return item;
        };
        const filterRels = (xml, keep) => xml.replace(/<Relationship\b[^>]*?\/?>/g, (m) => (keep.has(m) ? m : ''));
        const mainRels = await macroRelsOf(inp, inDir, macroRelsName(inMain.name));
        for (const r of mainRels) if (r.type !== MACRO_REL_VBA && /customization/i.test(r.type)) partsDropped++;   // Word's keyboard / toolbar customisations: not carried, and said so
        const projRels = mainRels.filter((r) => r.type === MACRO_REL_VBA);
        if (projRels.length > 1) throw macroError('bad-target', 'more than one macro project');
        let project = null;
        if (projRels.length === 1) {
            const r = projRels[0];
            const name = r.external ? null : macroResolve(macroDirOf(inMain.name), r.target);
            if (!name || !inDir.has(name.toLowerCase()) || !/(?:^|\/)vbaProject\.bin$/i.test(name)) throw macroError('bad-target', 'the macro project relationship');
            project = await take(name, 'project', 'application/vnd.ms-office.vbaProject', macroIsCfb, true);
            mainAdds.push({ type: r.type, name: project.name });
            const prn = macroRelsName(project.name), pre = inDir.get(prn.toLowerCase());
            if (pre) {
                const xml = await macroPartText(inp, pre);
                const keep = new Set();
                for (const rr of macroRels(xml)) {
                    if (rr.external) { externalDropped++; continue; }
                    if (/vbaprojectsignature/i.test(rr.type) || /vbaprojectsignature/i.test(rr.target)) { signatureDropped = true; continue; }
                    if (rr.type === MACRO_REL_WORD_VBA_DATA && spec.family === 'word') {
                        const t = macroResolve(macroDirOf(project.name), rr.target);
                        if (t && /(?:^|\/)vbaData\.xml$/i.test(t) && await take(t, 'vbaData', 'application/vnd.ms-word.vbaData+xml', macroIsXml)) { keep.add(rr.raw); continue; }
                    }
                    partsDropped++;
                }
                if (keep.size) carriedRels.push({ name: prn, xml: filterRels(xml, keep) });
            }
        }
        const uiRels = inMain.rootRels.filter((r) => MACRO_REL_UI.includes(r.type));
        if (!project) { if (uiRels.length) ribbonDropped = true; }
        else {
            for (const r of uiRels) {
                if (r.external) { externalDropped++; continue; }
                const name = macroResolve('', r.target);
                const it = name && /^customUI\/[^/]+\.xml$/i.test(name) ? await take(name, 'ribbon', 'application/xml', macroIsXml) : null;
                if (!it) { partsDropped++; continue; }
                rootAdds.push({ type: r.type, name: it.name });
                const rn = macroRelsName(it.name), re = inDir.get(rn.toLowerCase());
                if (!re) continue;
                const xml = await macroPartText(inp, re);
                const keep = new Set();
                for (const rr of macroRels(xml)) {
                    if (rr.external) { externalDropped++; continue; }
                    if (rr.type === MACRO_REL_IMAGE) {
                        const t = macroResolve(macroDirOf(it.name), rr.target);
                        const ext2 = t && t.includes('.') ? t.slice(t.lastIndexOf('.') + 1).toLowerCase() : '';
                        if (t && /^customUI\//i.test(t) && Object.prototype.hasOwnProperty.call(MACRO_IMAGE_TYPES, ext2)
                            && await take(t, 'image', MACRO_IMAGE_TYPES[ext2], MACRO_IMAGE_MAGIC[ext2])) { keep.add(rr.raw); continue; }
                    }
                    partsDropped++;
                }
                if (keep.size) carriedRels.push({ name: rn, xml: filterRels(xml, keep) });
            }
        }

        // ---- the output package: content types, the relationships, then the zip itself ----
        const outNames = new Set(outDir.keys());
        for (const c of carried) if (outNames.has(c.name.toLowerCase())) throw macroError('name-clash', c.name);
        for (const r of carriedRels) if (outNames.has(r.name.toLowerCase())) throw macroError('name-clash', r.name);
        const edited = new Map();   // lower-cased name -> { name, bytes }
        const added = [];           // new entries: { name, bytes }
        const ctEntry = outDir.get('[content_types].xml');
        if (!ctEntry) throw macroError('no-content-types');
        let ct = await macroPartText(out, ctEntry);
        const mm = new RegExp('<Override\\b[^>]*\\bPartName\\s*=\\s*"/?' + escapeRe(outMain.name) + '"[^>]*>', 'i').exec(ct);
        if (!mm || !/\bContentType\s*=\s*"[^"]*"/i.test(mm[0])) throw macroError('no-main', 'content type of the output main part');
        ct = ct.slice(0, mm.index) + mm[0].replace(/(\bContentType\s*=\s*")[^"]*(")/i, (x, a, b) => a + macroXmlEsc(spec.main) + b) + ct.slice(mm.index + mm[0].length);
        let extra = '';
        for (const c of carried) extra += '<Override PartName="/' + macroXmlEsc(c.name) + '" ContentType="' + macroXmlEsc(c.type) + '"/>';   // by ROLE: nothing is copied from the input
        if ((carriedRels.length || !outDir.has(macroRelsName(outMain.name).toLowerCase())) && !/<Default\b[^>]*\bExtension\s*=\s*"rels"/i.test(ct)) {
            extra += '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>';
        }
        if (extra) {
            const at = ct.lastIndexOf('</Types');
            if (at < 0) throw macroError('no-content-types');
            ct = ct.slice(0, at) + extra + ct.slice(at);
        }
        edited.set('[content_types].xml', { name: ctEntry.name, bytes: macroBytes(ct) });

        const addRels = async (relsPart, adds, fromDir) => {
            if (!adds.length) return;
            const e = outDir.get(relsPart.toLowerCase());
            let xml = e ? await macroPartText(out, e) : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
            const ids = new Set([...xml.matchAll(/\bId\s*=\s*"([^"]*)"/gi)].map((m) => m[1]));
            let n = 0, elems = '';
            for (const a of adds) {
                let id; do { id = 'rIdMacro' + (++n); } while (ids.has(id));
                ids.add(id);
                const tgt = fromDir === '' ? a.name : (a.name.startsWith(fromDir + '/') ? a.name.slice(fromDir.length + 1) : '/' + a.name);
                elems += '<Relationship Id="' + id + '" Type="' + macroXmlEsc(a.type) + '" Target="' + macroXmlEsc(tgt) + '"/>';
            }
            if (/<\/Relationships\s*>/i.test(xml)) xml = xml.replace(/<\/Relationships\s*>(?![\s\S]*<\/Relationships\s*>)/i, elems + '</Relationships>');
            else if (/<Relationships\b[^>]*\/>/i.test(xml)) xml = xml.replace(/<Relationships\b([^>]*?)\/>/i, '<Relationships$1>' + elems + '</Relationships>');
            else throw macroError('corrupt', relsPart);
            if (e) edited.set(relsPart.toLowerCase(), { name: e.name, bytes: macroBytes(xml) });
            else added.push({ name: relsPart, bytes: macroBytes(xml) });
        };
        await addRels(macroRelsName(outMain.name), mainAdds, macroDirOf(outMain.name));
        const rootOut = outDir.get('_rels/.rels');
        if (!rootOut) throw macroError('no-main', 'the output root relationships');
        await addRels('_rels/.rels', rootAdds, '');
        for (const r of carriedRels) added.push({ name: r.name, bytes: macroBytes(r.xml) });

        // ---- write the zip: fresh local headers, the unedited entries' compressed bytes as they are ----
        const items = [];
        for (const [key, e] of outDir) {
            if (!macroSafeName(e.name)) throw macroError('bad-name', e.name);
            const ed = edited.get(key);
            if (ed) items.push({ name: e.name, flags: e.flags & 0x800, method: 0, crc: crc32(ed.bytes), size: ed.bytes.length, data: ed.bytes, time: e.dosTime, date: e.dosDate });
            else items.push({ name: e.name, flags: e.flags & 0x800, method: e.method, crc: e.crc, size: e.size, data: macroEntryRaw(out, e), time: e.dosTime, date: e.dosDate });
        }
        for (const a of added) items.push({ name: a.name, flags: 0, method: 0, crc: crc32(a.bytes), size: a.bytes.length, data: a.bytes, time: 0, date: 0x0021 });
        for (const c of carried) items.push({ name: c.name, flags: c.entry.flags & 0x800, method: c.entry.method, crc: c.entry.crc, size: c.entry.size, data: c.raw, time: c.entry.dosTime, date: c.entry.dosDate });
        const names = new Set();
        let bytes = 22;
        for (const it of items) {
            const k = it.name.toLowerCase();
            if (!macroSafeName(it.name) || names.has(k)) throw macroError('bad-name', it.name);
            names.add(k);
            bytes += 30 + it.name.length + it.data.length + 46 + it.name.length;
        }
        if (items.length > 0xfffe || bytes > MACRO_LIMITS.maxOutBytes) throw macroError('too-large', 'the output');
        const res = new Uint8Array(bytes);
        const dv = new DataView(res.buffer);
        let pos = 0;
        for (const it of items) {
            it.offset = pos;
            dv.setUint32(pos, 0x04034b50, true); dv.setUint16(pos + 4, 20, true); dv.setUint16(pos + 6, it.flags, true); dv.setUint16(pos + 8, it.method, true);
            dv.setUint16(pos + 10, it.time, true); dv.setUint16(pos + 12, it.date, true); dv.setUint32(pos + 14, it.crc, true);
            dv.setUint32(pos + 18, it.data.length, true); dv.setUint32(pos + 22, it.size, true); dv.setUint16(pos + 26, it.name.length, true); dv.setUint16(pos + 28, 0, true);
            res.set(macroNameBytes(it.name), pos + 30); res.set(it.data, pos + 30 + it.name.length);
            pos += 30 + it.name.length + it.data.length;
        }
        const cdStart = pos;
        for (const it of items) {
            dv.setUint32(pos, 0x02014b50, true); dv.setUint16(pos + 4, 20, true); dv.setUint16(pos + 6, 20, true); dv.setUint16(pos + 8, it.flags, true); dv.setUint16(pos + 10, it.method, true);
            dv.setUint16(pos + 12, it.time, true); dv.setUint16(pos + 14, it.date, true); dv.setUint32(pos + 16, it.crc, true);
            dv.setUint32(pos + 20, it.data.length, true); dv.setUint32(pos + 24, it.size, true); dv.setUint16(pos + 28, it.name.length, true);
            dv.setUint16(pos + 30, 0, true); dv.setUint16(pos + 32, 0, true); dv.setUint16(pos + 34, 0, true); dv.setUint16(pos + 36, 0, true); dv.setUint32(pos + 38, 0, true); dv.setUint32(pos + 42, it.offset, true);
            res.set(macroNameBytes(it.name), pos + 46);
            pos += 46 + it.name.length;
        }
        dv.setUint32(pos, 0x06054b50, true); dv.setUint16(pos + 4, 0, true); dv.setUint16(pos + 6, 0, true); dv.setUint16(pos + 8, items.length, true); dv.setUint16(pos + 10, items.length, true);
        dv.setUint32(pos + 12, pos - cdStart, true); dv.setUint32(pos + 16, cdStart, true); dv.setUint16(pos + 20, 0, true);
        // The result must read back as the package we meant.
        let back;
        try { back = zipDirectory(res); } catch (e) { throw macroError('corrupt', 'the written package'); }
        if (back.size !== items.length || back.outsideFile > 0) throw macroError('corrupt', 'the written package');
        return { data: res, hadMacros: !!project, carried: carried.map((c) => c.name), signatureDropped, externalDropped, partsDropped, ribbonDropped };
    }

    /**
     * BUG-137: the engine reads a page's RELATIVE link as a file address (against the page's folder), and a file address has no query, so a `?` in
     * it is written back as `%3F` (`b.htm?x=1` became `b.htm%3Fx=1`: another file name). After an HTML INPUT is converted to DOCX or ODT this puts the `?`
     * back in every relative hyperlink target (DOCX: the hyperlink relationships and HYPERLINK fields; ODT: xlink:href in content.xml and
     * styles.xml). Targets with a scheme (https:, mailto:) are never touched, and the caller does not run it for a page that wrote `%3F` itself
     * (`hasEncodedQuestionMark`), so a literal `%3F` is never turned into a query. A zip that cannot be rewritten as the package it was is returned as
     * it came (the engine's own output, never a damaged file). Edited parts are STORED with a fresh CRC; every other entry is copied as it is.
     * @returns {Promise<{data: Uint8Array, restored: number}>}
     */
    /** BUG-137 (WAF F2): a relative reference after a rewrite: no scheme, and not rooted (`/`, `\\`, `//`). */
    function stillRelative(v) {
        return !/^[A-Za-z][A-Za-z0-9+.\-]*:/.test(v) && !/^[\/\\]/.test(v) && !/^[\x00-\x20]*[A-Za-z][A-Za-z0-9+.\-]*:/.test(v);
    }

    function hasEncodedQuestionMark(bytes) {
        if (!(bytes instanceof Uint8Array)) return false;
        for (let i = 0; i + 2 < bytes.length; i++) {
            if (bytes[i] === 0x25 && bytes[i + 1] === 0x33 && (bytes[i + 2] === 0x46 || bytes[i + 2] === 0x66)) return true;
        }
        return false;
    }
    /** BUG-155: one form for an address as the page wrote it and as the engine wrote it (`%XX`, entities, slashes, `file:` and leading slashes aside; non-ASCII ignored: the scan reads the page as 8-bit text). */
    function pictureAddressKey(address) {
        return decodeHtmlAttrEntities(String(address).replace(/(?:%[0-9a-fA-F]{2})+/g, (m) => { try { return decodeURIComponent(m); } catch (e) { return m; } }))
            .replace(/\\/g, '/').replace(/[^\x21-\x7e]/g, '').replace(/^file:/i, '').replace(/^\/+(?:localhost\/)?/i, '').replace(/\|/g, ':').toLowerCase();
    }
    // BUG-171: RTF holds a relative link as a full file address, so the engine cuts a link that climbs higher than the page's folder is deep
    // (`../../x` from /tmp/in became `file:///x`). Such a page is read from a folder deep enough; restoreRelativeQueries takes the folders out again.
    const RTF_DEPTH_MAX = 32;
    const rtfFolderName = (level) => '__bd_dir' + level + '__';
    /** @param {number[]|undefined} climbs the scan's `ownLinks.climbs` @returns {{depth: number, dirs: string[]}} folders to make, in order, under /tmp/in */
    function rtfPageDir(climbs) {
        const depth = Math.min(RTF_DEPTH_MAX, (climbs || []).reduce((max, n) => Math.max(max, n), 0));
        const dirs = [];
        let path = '/tmp/in';
        for (let i = 0; i < depth; i++) dirs.push(path += '/' + rtfFolderName(i));
        return { depth, dirs };
    }

    async function restoreRelativeQueries(output, kind, rootOpts) {
        // BUG-146: `rootOpts` = {queries, roots}; default {queries: true, roots: false} (the BUG-137 behaviour). `roots`: a target that starts with the marker folder
        // (a root-absolute link the scan marked) is written as it was in the page, `/abs/e.htm`; `queries: false` leaves a `%3F` as the engine wrote it.
        // BUG-154: `folder` (default true) takes the engine's work folder out again; it does not depend on `queries`. Only addresses the converter wrote itself
        // are read: RTF field instructions, DOCX hyperlink relationships and field instructions, ODT attributes. Never the document's text.
        const doFolder = !rootOpts || rootOpts.folder !== false;
        const doQueries = !rootOpts || rootOpts.queries !== false;
        // BUG-155: linked pictures (DOCX, ODT): `pictureQueries` as `queries`; `ownPictures` and `rootPictures` are the scan's lists (what the page itself wrote).
        const pictureQueries = !rootOpts || rootOpts.pictureQueries !== false;
        // BUG-162: `pictures: false` for an office file, whose own picture addresses are not scanned: none is rewritten
        const doPictures = !rootOpts || rootOpts.pictures !== false;
        const ownPictures = new Set((rootOpts && rootOpts.ownPictures) || []);
        const rootPictures = new Set((rootOpts && rootOpts.rootPictures) || []);
        const doRoots = !!(rootOpts && rootOpts.roots);
        const keptTokens = (rootOpts && rootOpts.keptTokens) || [];   // BUG-156 (DOCX, ODT): what each stand-in stands for
        const depth = (rootOpts && rootOpts.depth) || 0;              // BUG-171 (RTF): how many folders below /tmp/in the page was read from (rtfPageDir)
        const unmark = (v) => (doQueries ? v.split('%3F').join('?') : v);
        // BUG-146/166: the address a marked link is written as, or null for one without the marker. A <base> of the page is already applied by the engine: a web base
        // gives `http://host/a/b/__bd_root__/x`, which is `http://host/x`; a relative or empty one gives `http://__bd_root__/x`, which is `/x`; with none the marker
        // is at the start (`__bd_root__/x`, `../__bd_root__/x`, `file:///tmp/in/__bd_root__/x`).
        const rootRepaired = (v) => {
            const i = v.toLowerCase().indexOf(ROOT_LINK_MARK + '/');
            if (i < 0) return null;
            const rest = v.slice(i + ROOT_LINK_MARK.length);
            const web = /^(?:[A-Za-z][A-Za-z0-9+.\-]+:)?\/\/([^\/?#]+)/.exec(v);
            if (web && web[1].toLowerCase() !== ROOT_LINK_MARK) return web[0] + rest;
            // a file: base of the page's own (kept only with the remover off or absent) stays a file: address, as the engine writes it
            return /^file:\/\/\/(?!tmp\/)/i.test(v) && v.slice(0, i).length > 'file:///'.length ? 'file://' + rest : safeRootTarget(unmark(rest));
        };
        const doSweep = doRoots && !(rootOpts && rootOpts.sweep === false);      // false: the page's own words hold the marker
        // whatever is left in TEXT (what the engine did not read as a link): the marker goes, with a `./` or `../` the engine put before it. Only the marker
        // followed by `/`, all this code ever writes. The slashes after it become one: never an address that starts `//`.
        const unmarked = (t) => t.replace(new RegExp('(?:\\.\\.?/)*' + ROOT_LINK_MARK + '/+', 'gi'), '/');
        // WAF F1: an ADDRESS is never swept (joining what is around the marker can make `javascript:` out of a page's `java<marker>script:`): it is repaired as
        // a marked address, or the file is not delivered (null).
        const sweepXml = (t, text) => {
            if (!ROOT_MARK_ANY.test(t)) return t;
            let bad = false;
            const out = t.replace(/<w:instrText\b[^<>]*>[^<]*|<[^<>]*>|[^<]+/g, (piece) => {
                if (piece[0] !== '<') return text ? unmarked(piece) : piece;
                if (/^<w:instrText\b|\sw:instr="/.test(piece) && ROOT_MARK_ANY.test(piece)) { bad = true; return piece; }
                const tag = piece.replace(/(\s(?:Target|xlink:href|href)=")([^"]*)(")/g, (m, a, v, c) => {
                    if (!ROOT_MARK_ANY.test(v)) return m;
                    const r = rootRepaired(v);
                    if (r === null || ROOT_MARK_ANY.test(r)) { bad = true; return m; }
                    return a + r + c;
                });
                return text ? unmarked(tag) : tag;
            });
            return bad ? null : out;
        };
        // BUG-156 (WAF F2): `leftover` is true when a stand-in is, or may still be, in the output: the caller must not deliver such a file
        const unchanged = { data: output, restored: 0, leftover: keptTokens.length > 0 || doRoots };     // BUG-166: nor with a marker in it
        let leftover = false;
        try {
            if (kind === 'rtf') {
                // RTF writes a relative link as an ABSOLUTE file address of the engine's own folders (`HYPERLINK "file:///tmp/in/a/b.htm"`): the page's folder is
                // /tmp/in, so that prefix is the page's own folder (written as nothing), and a sibling of it under /tmp is one folder up. Only HYPERLINK field
                // instructions that start `file:///tmp/` are read (`{\*\fldinst`: in the document's text a brace and a backslash are escaped); the caller turns
                // `folder` off for a page whose own link is a file: address under /tmp.
                if (!(output instanceof Uint8Array) || output.length > (doRoots ? OUTPUT_PART_BYTES : 64 * 1024 * 1024)) return unchanged;
                const text = new TextDecoder('latin1').decode(output);
                let n = 0;
                const escapes = new RegExp(RTF_ESCAPE, 'g');
                const link = new RegExp('(\\{\\\\(?:\\*\\\\)?fldinst\\s+HYPERLINK\\s+")((?:[^"\\\\{}]|' + RTF_ESCAPE + ')*)"', 'g');
                // BUG-165: the root repair takes leading separators off, so it must not read the backslash of an escape as one (`/\u26085` is `/日`). It is given each
                // escape as one ordinary character, except the three ways of writing a separator, and the escapes are put back afterwards.
                const rootRepairedRtf = (v) => {
                    const kept = [];
                    const read = v.replace(escapes, (e) => {
                        if (e === '\\\\') return '\\';
                        const sep = /^\\'(2f|5c)$/i.exec(e);
                        if (sep) return sep[1].toLowerCase() === '2f' ? '/' : '\\';
                        kept.push(e);
                        return '\uE000';
                    });
                    const r = rootRepaired(read);
                    let next = 0;
                    return r === null ? null : r.replace(/[\\\uE000]/g, (c) => (c === '\\' ? '\\\\' : kept[next++]));
                };
                let out = text.replace(link, (m, a, v) => {
                    const r = doRoots ? rootRepairedRtf(v) : null;
                    if (r !== null) { n++; return a + r + '"'; }
                    const f = /^file:\/\/\/tmp\/(in\/)?/.exec(v);
                    if (!f || !doFolder) return m;
                    let rest = v.slice(f[0].length);
                    // BUG-171: the levels of the page's folder that the address still shares with it; each level it left is a `../`
                    let shared = 0;
                    if (f[1]) while (shared < depth && rest.startsWith(rtfFolderName(shared) + '/')) { rest = rest.slice(rtfFolderName(shared).length + 1); shared++; }
                    const ups = f[1] ? '../'.repeat(depth - shared) : '../'.repeat(depth + 1);
                    const t = unmark(rest);
                    const u = (f[1] || depth) && t.startsWith('./') ? t.slice(2) : t;
                    n++;
                    // WAF F2: what is written is always a relative reference, never a scheme or a rooted address: `javascript:x` is written `./javascript:x`
                    // a link to the document's own folder has nothing left: `./`, as in DOCX and ODT (BUG-147), never an empty address
                    // WAF F3: an escape that stands for a separator (`\\`, `\'5c`, `\'2f`) is read as one, or `\\srv\s` would pass as relative
                    const asRead = u.replace(escapes, (e) => (e === '\\\\' || /^\\'5c$/i.test(e) ? '\\' : /^\\'2f$/i.test(e) ? '/' : 'x'));
                    return a + (ups || (u && stillRelative(asRead) ? '' : './')) + u + '"';
                });
                if (doRoots && ROOT_MARK_ANY.test(out)) {
                    // a field instruction (everything up to the field's result) that still holds the marker is an address that could not be repaired
                    // (a REAL group: in the document's own words a brace and a backslash are escaped, `\{\\fldinst`)
                    const field = /(?:^|[^\\])\{(?:\\\*)?\\fldinst/g;       // no look-behind: Safari before 16.4 cannot parse one, and the whole file would not load
                    for (let f = field.exec(out); f; f = field.exec(out)) {
                        const end = out.indexOf('\\fldrslt', f.index);
                        if (ROOT_MARK_ANY.test(out.slice(f.index, end < 0 ? out.length : end))) return unchanged;
                        if (end < 0) break;
                        field.lastIndex = end;
                    }
                    const swept = doSweep ? unmarked(out) : out;
                    if (swept !== out) { n++; out = swept; }
                }
                if (!n) return { data: output, restored: 0, leftover: false };
                const res = new Uint8Array(out.length);
                for (let i = 0; i < out.length; i++) res[i] = out.charCodeAt(i) & 0xff;
                return { data: res, restored: n };
            }
            const dir = zipDirectory(output);
            if (dir.duplicates > 0 || dir.outsideFile > 0) return unchanged;
            const relative = (v) => v !== '' && v[0] !== '#' && !/^[A-Za-z][A-Za-z0-9+.\-]*:/.test(v);
            // BUG-147: a link to the page's OWN folder (written "", valueless, "." or "./") has nothing left once made relative to the output beside the page, so the engine writes the
            // engine's work folder as an ABSOLUTE address, `file:///tmp/in/`: never what the page wrote, and a file: link. It is put back as the folder reference `./`.
            const fix = (v) => { const k = KEPT_LINK_RE.exec(v); if (k && keptTokens[+k[1]] !== undefined) return keptTokens[+k[1]] + v.slice(k[0].length); const r = doRoots ? rootRepaired(v) : null; if (r !== null) return r; if (doFolder) { const own = /^file:\/\/\/tmp\/in\/?(?=$|[#?])/.exec(v); if (own) return fix('./' + v.slice(own[0].length)); } if (!relative(v)) return v; if (!doQueries || !v.includes('%3F')) return v; const q = v.split('%3F').join('?'); const u = q.startsWith('./') ? q.slice(2) : q; return stillRelative(u) ? u : v; };   // WAF F2: kept only if the result is still relative   // the engine writes `./` before a name it had to escape: not what the page wrote
            // BUG-155: a picture the engine did not find is written as a file: address the page never wrote: of the engine's own folders (`file:///tmp/in/x.png`,
            // `../x.png` as `file:///tmp/x.png`), root-absolute and above those as `file:///img/x.png`, and `//host.tld/x` as `file://host.tld/x`. It is put back as a
            // relative or root address (the last as https, as BUG-134). A file:, drive or share address the page wrote itself is left as the engine wrote it.
            const pictureQuery = (v) => (pictureQueries ? v.split('%3F').join('?') : v);
            const fixPicture = (v) => {
                if (!doPictures || !/^file:\/\//i.test(v) || ownPictures.has(pictureAddressKey(v))) return v;
                if (!/^file:\/\/\//i.test(v)) { const h = pictureQuery(v.slice(5)); return isPlainProtocolRelative(h) ? 'https:' + h : v; }
                const m = /^file:\/\/\/(tmp\/(in\/)?)?/i.exec(v);
                const rest = pictureQuery(v.slice(m[0].length));
                if (!m[1] || rootPictures.has(pictureAddressKey(v))) return safeRootTarget('/' + pictureQuery(v.slice(8)));
                if (!m[2]) return '../' + rest;
                return stillRelative(rest) ? rest : './' + rest;
            };
            // `./` stays in front of what is not a plain relative path without it: nothing, a separator first, or a colon (or an entity) in the first segment
            const oneFolderUp = (v) => {
                if (!v.startsWith('../')) return v;
                const rest = v.slice(3);
                return rest && !/^[\\\/]|^[^\/?#]*[:&]/.test(rest) ? rest : './' + rest;
            };
            let restored = 0;
            const bump = (before, after) => { if (before !== after) restored++; return after; };
            const edited = new Map();
            for (const [key, e] of dir) {
                let edit = null;
                if (kind === 'docx') {
                    if (/^word\/_rels\/[^\/]+\.rels$/.test(key)) {
                        edit = (t) => t.replace(/<Relationship\b[^>]*>/g, (tag) => {
                            const f = /\/hyperlink"/.test(tag) ? fix : /\/image"/.test(tag) ? fixPicture : null;
                            return f && /\bTargetMode="External"/.test(tag) ? tag.replace(/(\bTarget=")([^"]*)(")/, (m, a, v, c) => a + bump(v, f(v)) + c) : tag;
                        });
                    } else if (/^word\/[^\/]+\.xml$/.test(key)) {
                        // BUG-154: field instructions only (`<w:instrText>`, `w:fldSimple`); a `<` in the document's text is escaped, so its words are never read
                        edit = (t) => t.replace(/<w:instrText\b[^<>]*>[^<]*|<w:fldSimple\b[^<>]*>/g, (field) => field.replace(/(HYPERLINK\s+(?:&quot;|"))([^"]*?)((?:&quot;|"))/g, (m, a, v, c) => a + bump(v, fix(v)) + c));
                    }
                } else if (kind === 'xlsx') {
                    // the workbook was written one folder below the input (conversion_worker.js): one `../` comes off each relative address
                    if (/^xl\/(?:[^\/]+\/)?_rels\/[^\/]+\.rels$/.test(key)) {
                        edit = (t) => t.replace(/<Relationship\b[^>]*>/g, (tag) => (/\bTargetMode="External"/.test(tag) ? tag.replace(/(\bTarget=")([^"]*)(")/, (m, a, v, c) => a + bump(v, oneFolderUp(v)) + c) : tag));
                    }
                } else if (kind === 'odt' && (key === 'content.xml' || key === 'styles.xml')) {
                    // BUG-154 (WAF): link elements only. A picture, frame or object address is never rewritten (a marker or %3F there is the page's own).
                    // BUG-155: a picture (`draw:image`) is read by the picture rule only, which touches nothing but a file: address
                    edit = (t) => t.replace(/<(?:text:a|draw:a|draw:area-rectangle|draw:area-circle|draw:area-polygon|draw:image)(?=[\s/>])[^<>]*>/g, (tag) => tag.replace(/(\bxlink:href=")([^"]*)(")/g,
                        (m, a, v, c) => a + bump(v, (tag.startsWith('<draw:image') ? fixPicture : fix)(v)) + c));
                }
                const sweep = doRoots && /\.(?:xml|rels|rdf)$/i.test(key);       // BUG-166: no part keeps the marker
                if (!edit && !sweep) continue;
                const before = restored;
                // each part on its own (WAF F2): one that cannot be read does not stop the others. The parts are the engine's own output and a long document is large,
                // so they are not held to the 4 MiB of a metadata part.
                let text;
                try { text = await zipEntryText(output, e, OUTPUT_PART_BYTES); } catch (err) { if (keptTokens.length || doRoots) leftover = true; continue; }
                let out = edit ? edit(text) : text;
                if (sweep) {
                    const swept = sweepXml(out, doSweep);
                    if (swept === null) return { data: output, restored: 0, leftover: true };
                    if (swept !== out) { restored++; out = swept; }
                }
                if (keptTokens.length && out.indexOf(KEPT_LINK_HOST) >= 0) leftover = true;
                if (restored !== before) edited.set(key, macroBytes(out));
            }
            if (!restored) return { data: output, restored: 0, leftover };
            const items = [];
            for (const [key, e] of dir) {
                if (!macroSafeName(e.name)) return unchanged;
                const ed = edited.get(key);
                if (ed) items.push({ name: e.name, flags: e.flags & 0x800, method: 0, crc: crc32(ed), size: ed.length, data: ed, time: e.dosTime, date: e.dosDate });
                else items.push({ name: e.name, flags: e.flags & 0x800, method: e.method, crc: e.crc, size: e.size, data: macroEntryRaw(output, e), time: e.dosTime, date: e.dosDate });
            }
            if (items.length > 0xfffe) return unchanged;
            let total = 22;
            for (const it of items) total += 30 + it.name.length + it.data.length + 46 + it.name.length;
            if (total >= 0xffffffff) return unchanged;
            const res = new Uint8Array(total);
            const dv = new DataView(res.buffer);
            let pos = 0;
            for (const it of items) {
                it.offset = pos;
                dv.setUint32(pos, 0x04034b50, true); dv.setUint16(pos + 4, 20, true); dv.setUint16(pos + 6, it.flags, true); dv.setUint16(pos + 8, it.method, true);
                dv.setUint16(pos + 10, it.time, true); dv.setUint16(pos + 12, it.date, true); dv.setUint32(pos + 14, it.crc, true);
                dv.setUint32(pos + 18, it.data.length, true); dv.setUint32(pos + 22, it.size, true); dv.setUint16(pos + 26, it.name.length, true); dv.setUint16(pos + 28, 0, true);
                res.set(macroNameBytes(it.name), pos + 30); res.set(it.data, pos + 30 + it.name.length);
                pos += 30 + it.name.length + it.data.length;
            }
            const cdStart = pos;
            for (const it of items) {
                dv.setUint32(pos, 0x02014b50, true); dv.setUint16(pos + 4, 20, true); dv.setUint16(pos + 6, 20, true); dv.setUint16(pos + 8, it.flags, true); dv.setUint16(pos + 10, it.method, true);
                dv.setUint16(pos + 12, it.time, true); dv.setUint16(pos + 14, it.date, true); dv.setUint32(pos + 16, it.crc, true);
                dv.setUint32(pos + 20, it.data.length, true); dv.setUint32(pos + 24, it.size, true); dv.setUint16(pos + 28, it.name.length, true);
                dv.setUint16(pos + 30, 0, true); dv.setUint16(pos + 32, 0, true); dv.setUint16(pos + 34, 0, true); dv.setUint16(pos + 36, 0, true); dv.setUint32(pos + 38, 0, true); dv.setUint32(pos + 42, it.offset, true);
                res.set(macroNameBytes(it.name), pos + 46);
                pos += 46 + it.name.length;
            }
            dv.setUint32(pos, 0x06054b50, true); dv.setUint16(pos + 4, 0, true); dv.setUint16(pos + 6, 0, true); dv.setUint16(pos + 8, items.length, true); dv.setUint16(pos + 10, items.length, true);
            dv.setUint32(pos + 12, pos - cdStart, true); dv.setUint32(pos + 16, cdStart, true); dv.setUint16(pos + 20, 0, true);
            const back = zipDirectory(res);
            if (back.size !== items.length || back.outsideFile > 0) return unchanged;
            return { data: res, restored, leftover };
        } catch (err) { return unchanged; }
    }

    /** FEAT-28: the result notices for a finished macro round trip (the worker puts them on CONVERT_DONE; the MCP maps the same list). */
    function macroNotices(result) {
        const r = result || {};
        const out = [];
        const n = (x) => { const m = makeNotice(x); if (m) out.push(m); };
        if (r.hadMacros) {
            n({ id: 'macros-carried', severity: 'warning', text: 'This file contains macros. They were carried over unchanged and not checked or run.', importance: 90 });
            if (r.signatureDropped) n({ id: 'macro-signature-dropped', severity: 'warning', text: "The macros' digital signature was removed, because the file was changed. The macros now show as unsigned.", importance: 85 });
        } else {
            n({ id: 'macros-none', severity: 'info', text: 'This file had no macros, so the converted file has none.', importance: 30 });
            if (r.ribbonDropped) n({ id: 'macro-ribbon-dropped', severity: 'info', text: "This file's custom ribbon was not carried over, because it works only together with macros.", importance: 35 });
        }
        if (r.externalDropped > 0) n({ id: 'macro-links-dropped', severity: 'warning', text: (r.externalDropped === 1 ? '1 link to another place was' : r.externalDropped + ' links to other places were') + ' removed from the macros’ package, so the converted file does not reach out to ' + (r.externalDropped === 1 ? 'it' : 'them') + '.', count: r.externalDropped, importance: 80 });
        if (r.partsDropped > 0) n({ id: 'macro-parts-dropped', severity: 'warning', text: (r.partsDropped === 1 ? '1 item' : r.partsDropped + ' items') + ' in the macros’ package ' + (r.partsDropped === 1 ? 'was' : 'were') + ' left out: only the macro project, its data and the ribbon and its pictures are carried over.', count: r.partsDropped, importance: 75 });
        if (r.hadMacros) n({ id: 'macros-may-break', severity: 'info', text: 'The converted file may differ from the original, so the macros may not work as they did. Test them before you rely on them.', importance: 60 });
        return out;
    }

    /**
     * BUG-97 (owner-approved 2026-12-06): a macro-enabled INPUT converted to a PLAIN output (any target that is not a macro target) loses its macros, and the user is told.
     * The macros are never read or run: this looks at the zip directory only, for the project part an Office macro package carries (word/, xl/ or ppt/vbaProject.bin).
     * A file that is not a zip, or whose directory cannot be read, says nothing (the conversion is never failed by this). Legacy binary files (.doc, .xls, .ppt) are not looked into.
     * @param {Uint8Array|ArrayBuffer} bytes the input; @param {string} ext its extension (only the Open XML kinds are looked at)
     * @returns {object|null} one result notice (id `macros-not-carried`, severity info), or null
     */
    function macrosNotCarriedNotice(bytes, ext) {
        try {
            const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
            if (!/^(docx|docm|dotx|dotm|xlsx|xlsm|xltx|xltm|pptx|pptm|potx|potm|ppsx|ppsm)$/.test(e)) return null;
            const u8 = macroToU8(bytes);
            if (!u8 || u8.length < 22 || u8[0] !== 0x50 || u8[1] !== 0x4b) return null;
            const dir = zipDirectory(u8);
            if (!(dir.has('word/vbaproject.bin') || dir.has('xl/vbaproject.bin') || dir.has('ppt/vbaproject.bin'))) return null;
            return makeNotice({ id: 'macros-not-carried', severity: 'info', text: USER_TEXT_MACROS_NOT_CARRIED, importance: 50 });
        } catch (e) { return null; }
    }
    const USER_TEXT_MACROS_NOT_CARRIED = 'This file contains macros. They are not part of the converted file.';

    // ------------------------------------------------------------------------
    // FG-020: a multi-sheet workbook converted to CSV keeps ONE sheet (the engine writes the first; measured), and used to say nothing. The result now names the sheets left out.
    // The sheet list is read from the container (xlsx/xlsm/xltx/xltm: xl/workbook.xml; ods: content.xml; xls/xlt: the BoundSheet records of the Workbook stream) and each sheet other
    // than the first is looked at only far enough to tell whether it holds a value, a text or a formula: a sheet with nothing in it loses nothing, and naming it would make the
    // notice noise (an Excel 97 file nearly always carries two empty sheets). Any doubt counts as "has content". Nothing is written for the other sheets (writing every sheet
    // would be a new feature). A file whose list cannot be read says nothing, and the conversion never fails by this.
    // ------------------------------------------------------------------------
    const SHEETS_LEFT_OUT_MAX_NAMES = 8;
    const SHEET_NAME_SHOWN_CHARS = 40;
    const SHEET_LIST_MAX = 4096;   // a workbook with more sheets than this is read as far as this and no further
    const XLS_STREAM_MAX = 16 * 1024 * 1024;   // a Workbook stream is read this far; a sheet that starts beyond it counts as "has content"

    function xmlTagAttr(tag, name) {
        const m = new RegExp('(?:^|[\\s<])' + name.replace(/[:]/g, '\\:') + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')').exec(tag);
        return m ? decodeXmlText(m[1] !== undefined ? m[1] : m[2]) : null;
    }

    // BIFF cell records: FORMULA, LABEL, NUMBER, BOOLERR, RSTRING, LABELSST, MULRK, RK. BLANK and MULBLANK (formatting only) are not content.
    const BIFF_CELL_IDS = new Set([0x0006, 0x0204, 0x0203, 0x0205, 0x00d6, 0x00fd, 0x00bd, 0x027e]);

    /** True when the sheet substream starting at `at` holds a cell record (or cannot be told: unreadable means "yes"). */
    function biffSheetHasContent(data, at) {
        let pos = at, depth = 0;
        for (let n = 0; n < 5000000 && pos + 4 <= data.length; n++) {
            const id = u16le(data, pos), len = u16le(data, pos + 2);
            if (n === 0 && id !== 0x0809) return true;
            if (BIFF_CELL_IDS.has(id)) return true;
            if (id === 0x0809) depth++;
            else if (id === 0x000a && --depth <= 0) return false;
            pos += 4 + len;
        }
        return true;
    }

    /** The sheets of a BIFF5/BIFF8 workbook (xls), in file order: [{name, empty}], from the BoundSheet records of the globals substream; null when it cannot be read or is not BIFF5/8. */
    function xlsSheets(u8) {
        const cfb = cfbOpen(u8);
        const entries = cfbRootEntries(cfb);
        const wb = entries.find((e) => e.type === 2 && e.name === 'Workbook') || entries.find((e) => e.type === 2 && e.name === 'Book');
        if (!wb) return null;
        const data = cfbStreamPrefix(cfb, wb, XLS_STREAM_MAX);
        if (data.length < 8 || u16le(data, 0) !== 0x0809) return null;
        const version = u16le(data, 4);
        if (version !== 0x0600 && version !== 0x0500) return null;
        const sheets = [];
        let pos = 0;
        for (let n = 0; n < 200000 && pos + 4 <= data.length; n++) {
            const id = u16le(data, pos), len = u16le(data, pos + 2);
            const body = pos + 4;
            if (body + len > data.length) break;
            if (n > 0 && id === 0x000a) break;   // EOF: the end of the globals substream
            if (id === 0x0085 && len >= 8) {
                const type = data[body + 5] & 0x0f;
                const cch = data[body + 6];
                let name = '';
                if (version === 0x0600) {
                    const wide = (data[body + 7] & 1) === 1;
                    if (body + 8 + (wide ? cch * 2 : cch) <= body + len) {
                        for (let i = 0; i < cch; i++) name += String.fromCharCode(wide ? u16le(data, body + 8 + i * 2) : data[body + 8 + i]);
                    }
                } else if (7 + cch <= len) {
                    for (let i = 0; i < cch; i++) name += String.fromCharCode(data[body + 7 + i]);
                }
                if (type !== 6) sheets.push({ name, at: u32le(data, body) });   // a VBA module is not a sheet
                if (sheets.length >= SHEET_LIST_MAX) break;
            }
            pos = body + len;
        }
        return sheets.map((sh, i) => ({ name: sh.name, empty: sh.at + 4 <= data.length && !biffSheetHasContent(data, sh.at) }));
    }

    /** The sheets of a spreadsheet input in order, [{name, empty}] (`empty` is true only when the sheet is known to hold nothing), or null when they cannot be read. */
    async function spreadsheetSheets(bytes, ext) {
        try {
            const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
            const u8 = macroToU8(bytes);
            if (!u8 || u8.length < 22) return null;
            if (/^(xlsx|xlsm|xltx|xltm)$/.test(e)) {
                if (u8[0] !== 0x50 || u8[1] !== 0x4b) return null;
                const dir = zipDirectory(u8);
                const ent = dir.get('xl/workbook.xml');
                if (!ent) return null;
                const xml = await zipEntryText(u8, ent);
                const sheets = [];
                const re = /<(?:[A-Za-z0-9_]+:)?sheet\s[^>]*>/g;
                let m;
                while ((m = re.exec(xml)) && sheets.length < SHEET_LIST_MAX) {
                    const nm = xmlTagAttr(m[0], 'name');
                    if (nm !== null) sheets.push({ name: nm, rid: xmlTagAttr(m[0], 'r:id'), empty: false });
                }
                if (sheets.length > 1) {
                    const relEnt = dir.get('xl/_rels/workbook.xml.rels');
                    let rels = null;
                    try { rels = relEnt ? await zipEntryText(u8, relEnt) : null; } catch (err) { rels = null; }
                    for (let i = 0; i < sheets.length && rels; i++) {
                        try {
                            const rm = new RegExp('<(?:[A-Za-z0-9_]+:)?Relationship\\s[^>]*>', 'g');
                            let target = null, t;
                            while ((t = rm.exec(rels))) { if (xmlTagAttr(t[0], 'Id') === sheets[i].rid) { target = xmlTagAttr(t[0], 'Target'); break; } }
                            if (!target) continue;
                            const part = (target.charAt(0) === '/' ? target.slice(1) : 'xl/' + target).toLowerCase();
                            if (!/^xl\/[a-z0-9_\/.\- ]+\.xml$/.test(part) || part.indexOf('..') >= 0) continue;
                            const pe = dir.get(part);
                            if (!pe) continue;
                            const sx = await zipEntryText(u8, pe);   // over MAX_PART_BYTES: throws, and the sheet counts as "has content"
                            sheets[i].empty = !/<(?:[A-Za-z0-9_]+:)?(?:v|is|f)[\s>]/.test(sx);
                        } catch (err) { /* unreadable: has content */ }
                    }
                }
                return sheets.map((x) => ({ name: x.name, empty: x.empty }));
            }
            if (e === 'ods') {
                if (u8[0] !== 0x50 || u8[1] !== 0x4b) return null;
                const dir = zipDirectory(u8);
                const ent = dir.get('content.xml');
                if (!ent) return null;
                const xml = await zipEntryText(u8, ent);
                const starts = [];
                const re = /<table:table\s[^>]*>/g;
                let m;
                while ((m = re.exec(xml)) && starts.length < SHEET_LIST_MAX) {
                    const nm = xmlTagAttr(m[0], 'table:name');
                    if (nm !== null) starts.push({ name: nm, from: m.index + m[0].length });
                }
                return starts.map((st, i) => {
                    const to = i + 1 < starts.length ? starts[i + 1].from : xml.length;
                    return { name: st.name, empty: !/office:(?:value|string-value|boolean-value|date-value|time-value)\s*=|<text:p[\s>]|table:formula\s*=/.test(xml.slice(st.from, to)) };
                });
            }
            if (e === 'xls' || e === 'xlt') {
                if (u8[0] !== 0xd0 || u8[1] !== 0xcf) return null;
                return xlsSheets(u8);
            }
            return null;
        } catch (err) { return null; }
    }

    function sheetNameShown(name) {
        const s = String(name).replace(/\s+/g, ' ').trim();
        const cps = Array.from(s);
        return '"' + (cps.length > SHEET_NAME_SHOWN_CHARS ? cps.slice(0, SHEET_NAME_SHOWN_CHARS - 1).join('') + '…' : cps.join('')) + '"';
    }

    /** The sentence for FG-020: written = the sheet that is in the file, others = the names of the sheets with content that are not; `selected` = the user chose that sheet (BUG-133). */
    function sheetsLeftOutText(written, others, selected) {
        const shown = others.slice(0, SHEETS_LEFT_OUT_MAX_NAMES).map(sheetNameShown);
        const more = others.length - shown.length;
        return 'A CSV file holds one sheet. Only the ' + (selected ? 'selected' : 'first') + ' sheet, ' + sheetNameShown(written) + ', is in this file. Not included: ' + shown.join(', ') + (more > 0 ? ' and ' + more + ' more' : '') + '.';
    }

    /**
     * FG-020: the result notice for a workbook converted to CSV that has content on a sheet other than the first. The engine writes the first sheet only (measured on main,
     * whatever sheet is active or selected); the notice names the sheets with content that are not in the file. Returns one warning notice (id `csv-sheets-left-out`,
     * count = sheets left out) or null (not a CSV target, nothing else has content, or the sheet list could not be read). Never throws.
     * @param {Uint8Array|ArrayBuffer} bytes the input; @param {string} ext its extension; @param {string} target the target format; @param {number} [sheetIndex] the sheet the user chose (0-based)
     */
    async function sheetsLeftOutNotice(bytes, ext, target, sheetIndex) {
        try {
            if (String(target == null ? '' : target).toLowerCase() !== 'csv') return null;
            const sheets = await spreadsheetSheets(bytes, ext);
            if (!sheets || sheets.length < 2) return null;
            // BUG-133: a sheet chosen by the user (0-based, as options.sheetIndex) is the one written; none chosen (or -1) = the first.
            const selected = Number.isInteger(sheetIndex) && sheetIndex > 0 && sheetIndex < sheets.length;
            const at = selected ? sheetIndex : 0;
            const others = sheets.filter((x, i) => i !== at && !x.empty).map((x) => x.name);
            if (!others.length) return null;
            return makeNotice({ id: 'csv-sheets-left-out', severity: 'warning', text: sheetsLeftOutText(sheets[at].name, others, selected), count: others.length, importance: 85 });
        } catch (err) { return null; }
    }

    /** OOXML docProps/core.xml (or wherever _rels/.rels points), else ODF meta.xml. */
    async function zipDocumentDates(u8) {
        const dir = zipDirectory(u8);
        let core = dir.get('docprops/core.xml');
        if (!core && dir.has('_rels/.rels')) {
            // OPC: the core-properties part is found through the package relationship.
            const rels = await zipEntryText(u8, dir.get('_rels/.rels'));
            const re = /<Relationship\b[^>]*>/g;
            let m;
            while (!core && (m = re.exec(rels))) {
                if (!/\bType\s*=\s*["'][^"']*\/metadata\/core-properties["']/.test(m[0])) continue;
                const t = /\bTarget\s*=\s*["']([^"']+)["']/.exec(m[0]);
                if (t) core = dir.get(t[1].replace(/^\/+/, '').toLowerCase());
            }
        }
        if (core) {
            const xml = await zipEntryText(u8, core);
            return [
                { source: 'modified', field: 'dcterms:modified', date: parseIsoDocumentDate(xmlElementText(xml, xml, NS_DCTERMS, 'modified')) },
                { source: 'created', field: 'dcterms:created', date: parseIsoDocumentDate(xmlElementText(xml, xml, NS_DCTERMS, 'created')) },
            ];
        }
        const meta = dir.get('meta.xml');
        if (meta) return odfMetaDates(await zipEntryText(u8, meta));
        return [];
    }

    /** ODF: dc:date, else meta:creation-date — inside office:meta only (annotations carry dc:date too). */
    function odfMetaDates(xml) {
        const scope = xmlElementInner(xml, NS_ODF_OFFICE, 'meta');
        if (scope === null) return [];
        return [
            { source: 'modified', field: 'dc:date', date: parseIsoDocumentDate(xmlElementText(xml, scope, NS_DC, 'date')) },
            { source: 'created', field: 'meta:creation-date', date: parseIsoDocumentDate(xmlElementText(xml, scope, NS_ODF_META, 'creation-date')) },
        ];
    }

    // ---- CFB / OLE (DOC, XLS, PPT) -------------------------------------------

    const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
    const CFB_END = 0xfffffffe;
    const CFB_NONE = 0xffffffff;
    // FMTID_SummaryInformation {F29F85E0-4FF9-1068-AB91-08002B27B3D9}, as stored (little-endian GUID).
    const FMTID_SUMMARY = [0xe0, 0x85, 0x9f, 0xf2, 0xf9, 0x4f, 0x68, 0x10, 0xab, 0x91, 0x08, 0x00, 0x2b, 0x27, 0xb3, 0xd9];

    /**
     * Open a CFB container ([MS-CFB]: header, DIFAT -> FAT, directory). Every
     * read is bounded by the file's own sector count, so a crafted header or a
     * cyclic chain throws instead of looping. Returns the helpers the readers
     * below share.
     */
    function cfbOpen(u8) {
        if (u8.length < 512) throw new Error('CFB: truncated header');
        const shift = u16le(u8, 0x1e);
        if (shift !== 9 && shift !== 12) throw new Error('CFB: unsupported sector size');
        const ss = 1 << shift;
        const miniSize = 1 << u16le(u8, 0x20);
        const firstDir = u32le(u8, 0x30), cutoff = u32le(u8, 0x38);
        const firstMiniFat = u32le(u8, 0x3c), firstDifat = u32le(u8, 0x44);
        const maxSectors = Math.ceil(u8.length / ss);
        // The header's FAT sector count is untrusted: a file can need no more
        // FAT sectors than it has sectors to describe. Capped BEFORE anything is
        // sized from it, so a crafted count (with a DIFAT chain that loops back
        // on itself) cannot make the FAT below a multi-hundred-MB allocation.
        const nFat = Math.min(u32le(u8, 0x2c), Math.ceil(maxSectors / (ss / 4)) + 1);
        const sector = (s) => {
            const off = (s + 1) * ss;
            if (s >= maxSectors || off >= u8.length) throw new Error('CFB: sector outside the file');
            return u8.subarray(off, Math.min(u8.length, off + ss));
        };

        const fatSectors = [];
        for (let i = 0; i < 109 && fatSectors.length < nFat; i++) fatSectors.push(u32le(u8, 0x4c + 4 * i));
        for (let d = firstDifat, guard = 0; fatSectors.length < nFat && d < 0xfffffffa; guard++) {
            if (guard > maxSectors) throw new Error('CFB: DIFAT loop');
            const s = sector(d), per = ss / 4 - 1;
            for (let i = 0; i < per && fatSectors.length < nFat; i++) fatSectors.push(u32le(s, 4 * i));
            d = u32le(s, 4 * per);
        }
        const fat = new Uint32Array(fatSectors.length * (ss / 4));
        fatSectors.forEach((fs, k) => {
            const s = sector(fs);
            for (let i = 0; i < ss / 4 && 4 * i + 4 <= s.length; i++) fat[k * (ss / 4) + i] = u32le(s, 4 * i);
        });
        const chain = (start, table, limit) => {
            const out = [];
            for (let s = start; s !== CFB_END; s = table[s]) {
                if (s >= table.length || out.length > limit) throw new Error('CFB: broken chain');
                out.push(s);
            }
            return out;
        };
        const readStream = (start, size) => {
            const out = new Uint8Array(size);
            let o = 0;
            for (const s of chain(start, fat, maxSectors)) {
                if (o >= size) break;
                const b = sector(s);
                const n = Math.min(b.length, size - o);
                out.set(b.subarray(0, n), o);
                o += n;
            }
            if (o < size) throw new Error('CFB: stream shorter than its size');
            return out;
        };

        const dirBytes = (() => {
            const ids = chain(firstDir, fat, maxSectors);
            const out = new Uint8Array(ids.length * ss);
            ids.forEach((s, i) => out.set(sector(s), i * ss));
            return out;
        })();
        const nEntries = Math.floor(dirBytes.length / 128);
        const entry = (id) => {
            if (id >= nEntries) throw new Error('CFB: directory entry outside the directory');
            const b = id * 128;
            const nameLen = Math.min(64, u16le(dirBytes, b + 0x40));
            let name = '';
            for (let i = 0; i + 1 < nameLen - 1; i += 2) name += String.fromCharCode(u16le(dirBytes, b + i));
            return {
                name, type: dirBytes[b + 0x42], left: u32le(dirBytes, b + 0x44), right: u32le(dirBytes, b + 0x48),
                child: u32le(dirBytes, b + 0x4c), start: u32le(dirBytes, b + 0x74), size: u32le(dirBytes, b + 0x78),
            };
        };
        const root = entry(0);
        if (root.type !== 5) throw new Error('CFB: no root entry');
        return { ss, miniSize, cutoff, firstMiniFat, maxSectors, fat, sector, chain, readStream, entry, root };
    }

    /**
     * The root storage's direct children. They form one red-black tree of
     * siblings (left/right); each entry is visited once, so a cyclic tree ends.
     */
    function cfbRootEntries(cfb) {
        const out = [];
        const seen = new Set();
        const stack = [cfb.root.child];
        while (stack.length) {
            const id = stack.pop();
            if (id === CFB_NONE || seen.has(id)) continue;
            seen.add(id);
            const e = cfb.entry(id);
            out.push(e);
            stack.push(e.left, e.right);
        }
        return out;
    }

    /**
     * The root storage's `\005SummaryInformation` stream (the mini stream for
     * streams under the cutoff). Only root-level: an embedded object's own
     * summary stream is not the document's. Returns null when there is none.
     */
    function cfbSummaryStream(u8) {
        const cfb = cfbOpen(u8);
        const found = cfbRootEntries(cfb).find((e) => e.type === 2 && e.name === '\u0005SummaryInformation') || null;
        if (!found) return null;
        if (found.size > MAX_PART_BYTES) throw new Error('CFB: summary stream too large');
        return cfbStreamPrefix(cfb, found, found.size, true);
    }

    /**
     * The first min(size, limit) bytes of a stream entry, from regular sectors or, under
     * the cutoff, from the mini stream (the root entry's own stream). Never allocates
     * more than `limit`, whatever size the entry declares. `whole`: the stream must hold
     * all of its declared size (else only what exists is returned).
     */
    function cfbStreamPrefix(cfb, entry, limit, whole = false) {
        const { ss, miniSize, cutoff, firstMiniFat, maxSectors, fat, sector, chain, readStream, root } = cfb;
        const want = Math.min(entry.size, limit);
        if (entry.size >= cutoff) {
            const out = new Uint8Array(want);
            let o = 0;
            for (const s of chain(entry.start, fat, maxSectors)) {
                if (o >= want) break;
                const b = sector(s);
                const n = Math.min(b.length, want - o);
                out.set(b.subarray(0, n), o);
                o += n;
            }
            if (whole && o < want) throw new Error('CFB: stream shorter than its size');
            return out.subarray(0, o);
        }
        const found = { start: entry.start, size: want };
        if (root.size > MAX_PART_BYTES) throw new Error('CFB: mini stream too large');
        const miniStream = readStream(root.start, root.size);
        const miniFatBytes = (() => {
            const ids = chain(firstMiniFat, fat, maxSectors);
            const out = new Uint8Array(ids.length * ss);
            ids.forEach((s, i) => out.set(sector(s), i * ss));
            return out;
        })();
        const miniFat = new Uint32Array(miniFatBytes.length / 4);
        for (let i = 0; i < miniFat.length; i++) miniFat[i] = u32le(miniFatBytes, 4 * i);
        const out = new Uint8Array(found.size);
        let o = 0;
        for (const s of chain(found.start, miniFat, miniFat.length)) {
            if (o >= found.size) break;
            const off = s * miniSize;
            if (off + miniSize > miniStream.length) throw new Error('CFB: mini sector outside the mini stream');
            const n = Math.min(miniSize, found.size - o);
            out.set(miniStream.subarray(off, off + n), o);
            o += n;
        }
        if (whole && o < found.size) throw new Error('CFB: mini stream shorter than its size');
        return out.subarray(0, o);
    }

    /** PIDSI_LASTSAVE_DTM (0x0D), else PIDSI_CREATE_DTM (0x0C), from a SummaryInformation property set. */
    function cfbDocumentDates(u8) {
        const s = cfbSummaryStream(u8);
        if (!s) return [];
        if (s.length < 48 || u16le(s, 0) !== 0xfffe) throw new Error('SummaryInformation: bad header');
        let set = -1;
        const nSets = Math.min(u32le(s, 24), 8);
        for (let k = 0; k < nSets && set < 0; k++) {
            const at = 28 + 20 * k;
            if (at + 20 > s.length) break;
            if (FMTID_SUMMARY.every((b, i) => s[at + i] === b)) set = u32le(s, at + 16);
        }
        if (set < 0 || set + 8 > s.length) throw new Error('SummaryInformation: no summary property set');
        const n = Math.min(u32le(s, set + 4), 4096);
        const props = new Map();
        for (let i = 0; i < n && set + 16 + 8 * i <= s.length; i++) {
            props.set(u32le(s, set + 8 + 8 * i), set + u32le(s, set + 12 + 8 * i));
        }
        const filetimeProp = (pid) => {
            const p = props.get(pid);
            if (p === undefined || p + 12 > s.length) return null;
            if ((u32le(s, p) & 0xffff) !== 0x0040) return null;    // VT_FILETIME
            return filetimeDate(u32le(s, p + 4), u32le(s, p + 8));
        };
        return [
            { source: 'modified', field: 'PIDSI_LASTSAVE_DTM', date: filetimeProp(0x0d) },
            { source: 'created', field: 'PIDSI_CREATE_DTM', date: filetimeProp(0x0c) },
        ];
    }

    // ---- RTF, HTML, flat ODF ---------------------------------------------------

    /** {\info{\revtim\yr\mo\dy\hr\min[\sec]}} else \creatim, in the first 64 KB; a wall time. */
    function rtfDocumentDates(u8) {
        const text = latin1(u8.subarray(0, TEXT_SCAN_BYTES));
        const read = (kw) => {
            const m = new RegExp('\\\\' + kw + '(?![a-z])((?:\\s*\\\\(?:yr|mo|dy|hr|min|sec)-?\\d+)+)').exec(text);
            if (!m) return null;
            const v = {};
            const re = /\\(yr|mo|dy|hr|min|sec)(-?\d+)/g;
            let k;
            while ((k = re.exec(m[1]))) if (v[k[1]] === undefined) v[k[1]] = +k[2];
            if (v.yr === undefined || v.mo === undefined || v.dy === undefined) return null;
            return storedDate({ y: v.yr, mo: v.mo, d: v.dy, h: v.hr || 0, mi: v.min || 0, s: v.sec || 0, ms: 0 }, null);
        };
        return [
            { source: 'modified', field: 'revtim', date: read('revtim') },
            { source: 'created', field: 'creatim', date: read('creatim') },
        ];
    }

    /**
     * An HTML meta date: ISO 8601 (what LibreOffice writes, zone-less), or
     * the older StarOffice form `YYYYMMDD;HHMMSSCC` that LibreOffice still reads.
     */
    function parseHtmlMetaDate(content) {
        const iso = parseIsoDocumentDate(content);
        if (iso) return iso;
        const m = /^\s*(\d{4})(\d{2})(\d{2});(\d{2})(\d{2})(\d{2})\d{0,2}\s*$/.exec(content || '');
        return m ? storedDate({ y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6], ms: 0 }, null) : null;
    }

    /** <meta name="changed"> else <meta name="created">, in the first 64 KB. */
    function htmlDocumentDates(u8) {
        const text = latin1(u8.subarray(0, TEXT_SCAN_BYTES));
        const found = {};
        const tagRe = /<meta\b([^>]*)>/gi;
        let t;
        while ((t = tagRe.exec(text))) {
            const attrs = {};
            const aRe = /([A-Za-z_:][-\w:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
            let a;
            while ((a = aRe.exec(t[1]))) attrs[a[1].toLowerCase()] = a[2] !== undefined ? a[2] : a[3] !== undefined ? a[3] : a[4];
            const name = (attrs.name || '').toLowerCase();
            if ((name === 'changed' || name === 'created') && found[name] === undefined && attrs.content !== undefined) {
                found[name] = decodeXmlText(attrs.content);
            }
        }
        return [
            { source: 'modified', field: 'meta changed', date: parseHtmlMetaDate(found.changed) },
            { source: 'created', field: 'meta created', date: parseHtmlMetaDate(found.created) },
        ];
    }

    /** Flat ODF (.fodt/.fods/.fodp): the same elements under office:document/office:meta. */
    function flatOdfDocumentDates(u8) {
        const xml = new TextDecoder('utf-8').decode(u8.subarray(0, FLAT_ODF_SCAN_BYTES));
        if (xml.indexOf(NS_ODF_OFFICE) < 0) return [];
        return odfMetaDates(xml);
    }

    // ---- PDF (input to pdf-docx / pdf-pptx; N10) -------------------------------

    /** The bytes of a PDF string object starting at text[i] ('(' literal or '<' hex), as a JS string. */
    function pdfStringAt(text, i) {
        let bytes = [];
        if (text[i] === '<') {
            const end = text.indexOf('>', i);
            if (end < 0) return null;
            const hex = text.slice(i + 1, end).replace(/[^0-9A-Fa-f]/g, '');
            for (let k = 0; k < hex.length; k += 2) bytes.push(parseInt((hex[k] + (hex[k + 1] || '0')), 16));
        } else if (text[i] === '(') {
            let depth = 0;
            for (let k = i; k < text.length; k++) {
                const c = text[k];
                if (c === '\\') {
                    const n = text[k + 1];
                    const esc = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
                    if (esc[n] !== undefined) { bytes.push(esc[n]); k++; }
                    else if (/[0-7]/.test(n)) {
                        const o = /^[0-7]{1,3}/.exec(text.slice(k + 1, k + 4))[0];
                        bytes.push(parseInt(o, 8) & 0xff);
                        k += o.length;
                    } else if (n === '\r' || n === '\n') { k += (n === '\r' && text[k + 2] === '\n') ? 2 : 1; }
                    else { k++; }
                    continue;
                }
                if (c === '(') { if (depth++ > 0) bytes.push(40); continue; }
                if (c === ')') { if (--depth === 0) break; bytes.push(41); continue; }
                bytes.push(c.charCodeAt(0) & 0xff);
            }
        } else {
            return null;
        }
        if (bytes[0] === 0xfe && bytes[1] === 0xff) {          // UTF-16BE text string
            let s = '';
            for (let k = 2; k + 1 < bytes.length; k += 2) s += String.fromCharCode((bytes[k] << 8) | bytes[k + 1]);
            return s;
        }
        return String.fromCharCode.apply(null, bytes);
    }

    /** The text after `num gen obj` (last definition wins: incremental updates), up to endobj, or null. */
    function pdfObjectText(u8, num, gen) {
        const pat = asciiBytes(num + ' ' + gen + ' obj');
        for (let at = lastIndexOfBytes(u8, pat); at >= 0; at = lastIndexOfBytes(u8, pat, at)) {
            const prev = at > 0 ? u8[at - 1] : 0x0a;
            if (prev >= 0x30 && prev <= 0x39) continue;       // "11 0 obj" is not "1 0 obj"
            const start = at + pat.length;
            const text = latin1(u8.subarray(start, Math.min(u8.length, start + 65536)));
            const end = text.search(/\bendobj\b/);
            return end >= 0 ? text.slice(0, end) : text;
        }
        return null;
    }

    function pdfDictDate(dictText, key) {
        // A string value: '(' literal or '<' hex — never '<<', a dictionary.
        const m = new RegExp('/' + key + '\\s*(\\(|<(?!<))').exec(dictText || '');
        return m ? parsePdfDate(pdfStringAt(dictText, m.index + m[0].length - 1)) : null;
    }

    /**
     * Trailer /Info /ModDate, else XMP xmp:ModifyDate; then /CreationDate,
     * else xmp:CreateDate. Only an Info object written as a plain `n g obj`
     * can be read (one inside a compressed object stream cannot, §4.1); the
     * XMP must be the catalog's own /Metadata and unfiltered (N10). An
     * encrypted PDF has no readable date.
     */
    function pdfDocumentDates(u8) {
        const textAt = (from, to) => latin1(u8.subarray(Math.max(0, from), Math.min(u8.length, to)));
        // The last trailer (or cross-reference stream dictionary) is near the
        // end; a linearised file also repeats it in the first-page trailer.
        const infoPat = asciiBytes('/Info');
        const regions = [[Math.max(0, u8.length - FLAT_ODF_SCAN_BYTES), u8.length], [0, Math.min(u8.length, FLAT_ODF_SCAN_BYTES)]];
        let trailer = null;
        for (const [from, to] of regions) {
            for (let at = lastIndexOfBytes(u8, infoPat, to); at >= from; at = lastIndexOfBytes(u8, infoPat, at)) {
                const near = textAt(at - 2048, at + 2048);
                if (/^\/Info\s+\d+\s+\d+\s+R/.test(near.slice(Math.min(2048, at)))) { trailer = near; break; }
            }
            if (trailer) break;
        }
        if (!trailer) {
            // No /Info at all: the catalog may still be found through /Root for the XMP.
            const rootPat = asciiBytes('/Root');
            const at = lastIndexOfBytes(u8, rootPat);
            if (at >= 0) trailer = textAt(at - 2048, at + 2048);
        }
        if (!trailer) return [];
        if (/\/Encrypt\b/.test(trailer)) { const e = new Error('PDF: encrypted'); e.encrypted = true; throw e; }

        const ref = (key) => {
            const m = new RegExp('/' + key + '\\s+(\\d+)\\s+(\\d+)\\s+R').exec(trailer);
            return m ? [m[1], m[2]] : null;
        };
        const infoRef = ref('Info');
        const info = infoRef ? pdfObjectText(u8, infoRef[0], infoRef[1]) : null;
        let xmpCache;
        const xmp = () => {
            if (xmpCache !== undefined) return xmpCache;
            xmpCache = null;
            const rootRef = ref('Root');
            const cat = rootRef && pdfObjectText(u8, rootRef[0], rootRef[1]);
            const mref = cat && /\/Metadata\s+(\d+)\s+(\d+)\s+R/.exec(cat);
            const md = mref && pdfObjectText(u8, mref[1], mref[2]);
            if (!md) return null;
            const s = md.search(/\bstream(\r\n|\n|\r)/);
            if (s < 0 || /\/Filter\b/.test(md.slice(0, s))) return null;    // compressed XMP: not read (N10)
            const body = md.slice(s).replace(/^stream(\r\n|\n|\r)/, '');
            const e = body.indexOf('endstream');
            const bytes = asciiBytes(e >= 0 ? body.slice(0, e) : body);
            xmpCache = new TextDecoder('utf-8').decode(bytes);
            return xmpCache;
        };
        const fromXmp = (name) => () => { const x = xmp(); return x ? parseIsoDocumentDate(xmpProperty(x, name)) : null; };
        return [
            { source: 'modified', field: '/ModDate', date: pdfDictDate(info, 'ModDate') },
            { source: 'modified', field: 'xmp:ModifyDate', date: fromXmp('ModifyDate') },
            { source: 'created', field: '/CreationDate', date: pdfDictDate(info, 'CreationDate') },
            { source: 'created', field: 'xmp:CreateDate', date: fromXmp('CreateDate') },
        ];
    }

    // ---- the entry point -------------------------------------------------------

    /** N11: a sentinel some generators write when they have no date. */
    function isSentinelWall(w) {
        return w.y === 1900 && w.mo === 1 && w.d === 1 && w.h === 0 && w.mi === 0 && w.s === 0 && w.ms === 0;
    }

    /**
     * The document's own date for `document` mode (§4): its last-saved date,
     * else its creation date (N1), read without the engine and BEFORE the
     * document is loaded (XLSX recalculates NOW() on load, §4.1).
     *
     *   OOXML  docProps/core.xml dcterms:modified, else dcterms:created
     *   ODF    meta.xml dc:date, else meta:creation-date (flat ODF: office:meta)
     *   OLE    \005SummaryInformation PIDSI_LASTSAVE_DTM, else PIDSI_CREATE_DTM
     *   RTF    \info \revtim, else \creatim (first 64 KB)
     *   HTML   <meta name="changed">, else <meta name="created"> (first 64 KB)
     *   PDF    /Info /ModDate, else xmp:ModifyDate; /CreationDate, else xmp:CreateDate
     *   TXT, CSV, TSV  none
     *
     * The container is recognised by its bytes (a .doc that is really RTF is
     * read as RTF, as the engine would load it); the extension decides only
     * the formats that have no magic (TXT/CSV/TSV, HTML).
     *
     * N11: a date outside N8's range or a sentinel (FILETIME 0 = 1601-01-01,
     * 0001-01-01, 1900-01-01T00:00:00) is no date, and the next field is
     * tried. A future date is used as found. A value with a zone (UTC, an
     * offset) carries offsetMinutes; a zone-less value carries null (a wall
     * time). Encrypted, malformed or unreadable input has no date. Never
     * rejects: every failure is {ok: false, reason}.
     *
     * @param {Uint8Array|ArrayBuffer} bytes the document as the engine will get it
     * @param {string} ext its extension ('docx', '.docx' or a file name)
     * @returns {Promise<{ok: true, wall: {y,mo,d,h,mi,s,ms}, offsetMinutes: number|null,
     *                    source: 'modified'|'created', field: string} | {ok: false, reason: string}>}
     */
    async function documentTimeOf(bytes, ext) {
        try {
            // Realm-agnostic: the MCP host and the unit tests hand over Buffers
            // and arrays from another realm than the one this file runs in.
            const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes) : null;
            if (!u8 || !u8.length) return { ok: false, reason: 'no document bytes' };
            const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
            if (NO_DATE_FORMATS.has(e)) return { ok: false, reason: `a .${e} file stores no date` };

            let candidates;
            let lead = 0;
            if (u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) lead = 3;
            while (lead < u8.length && lead < 1024 && (u8[lead] === 0x20 || u8[lead] === 0x09 || u8[lead] === 0x0a || u8[lead] === 0x0d)) lead++;
            if (u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 3 || u8[2] === 5) && (u8[3] === 4 || u8[3] === 6)) {
                candidates = await zipDocumentDates(u8);
            } else if (CFB_MAGIC.every((b, i) => u8[i] === b)) {
                candidates = cfbDocumentDates(u8);
            } else if (matchesAt(u8, asciiBytes('{\\rtf'), lead)) {
                candidates = rtfDocumentDates(u8);
            } else if (indexOfBytes(u8, asciiBytes('%PDF-'), 0, 1024) >= 0) {
                candidates = pdfDocumentDates(u8);
            } else if (HTML_FORMATS.has(e)) {
                candidates = htmlDocumentDates(u8);
            } else if (u8[lead] === 0x3c) {   // '<': flat ODF is XML
                candidates = flatOdfDocumentDates(u8);
            } else {
                return { ok: false, reason: 'not a format that stores a document date' };
            }

            let rejected = null;
            for (const c of candidates) {
                const d = typeof c.date === 'function' ? c.date() : c.date;
                if (!d) continue;
                if (!wallInRange(d.wall) || isSentinelWall(d.wall)) {
                    rejected = rejected || `${c.field} ${d.wall.y}-${String(d.wall.mo).padStart(2, '0')}-${String(d.wall.d).padStart(2, '0')} is outside the range or a placeholder`;
                    continue;
                }
                return { ok: true, wall: d.wall, offsetMinutes: d.offsetMinutes, source: c.source, field: c.field };
            }
            return { ok: false, reason: rejected || 'the document stores no last-saved or creation date' };
        } catch (err) {
            return { ok: false, reason: (err && err.encrypted ? 'encrypted: ' : 'unreadable: ') + ((err && err.message) || String(err)) };
        }
    }

    // ---- FG-021: legacy binary Office files (phase 2 of §3.1) -------------------------
    //
    // DOC, XLS and PPT keep their encryption flag inside their own streams, so a CFB file
    // is not evidence by itself (phase 1 said "unknown" for all of them):
    //   DOC  WordDocument stream, FIB base: wIdent 0xA5EC, fEncrypted = bit 0x0100 of the
    //        flags word at offset 0x0A ([MS-DOC] 2.5.2)
    //   XLS  Workbook (BIFF8) or Book (BIFF5) stream: a FilePass record (0x002F) in the
    //        globals substream, after BOF ([MS-XLS] 2.4.117)
    //   PPT  an EncryptedSummary stream at the root ([MS-PPT] 2.3.7)
    // Each read is a bounded PREFIX of its stream (cfbStreamPrefix), whatever size the
    // stream declares.
    //
    // VelvetSweatshop: Excel encrypts a workbook that has only a write password with the
    // built-in password "VelvetSweatshop", and Excel and the engine open it without asking.
    // Such a file must NEVER be refused, so FilePass is checked against that password
    // ([MS-OFFCRYPTO] 2.3.6 RC4 and 2.3.5 RC4 CryptoAPI, as msoffcrypto-tool does): if it
    // opens, the file is "maybe open", like a permissions-only PDF. XOR obfuscation
    // (FilePass type 0) is not checked, and so stays "unknown" rather than risk refusing a
    // file that opens.

    const LEGACY_PREFIX_BYTES = 64 * 1024;
    const XLS_DEFAULT_PASSWORD = 'VelvetSweatshop';

    /** MD5 (RFC 1321). Bytes in, 16 bytes out. */
    function md5(msg) {
        const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
        const K = new Uint32Array(64);
        for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
        const len = msg.length;
        const total = ((len + 8) >>> 6) + 1;
        const buf = new Uint8Array(total * 64);
        buf.set(msg); buf[len] = 0x80;
        const bits = len * 8;
        for (let i = 0; i < 4; i++) buf[total * 64 - 8 + i] = (bits >>> (8 * i)) & 0xff;
        buf[total * 64 - 4] = Math.floor(len / 0x20000000) & 0xff;
        let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
        const M = new Uint32Array(16);
        for (let blk = 0; blk < total; blk++) {
            for (let i = 0; i < 16; i++) M[i] = u32le(buf, blk * 64 + 4 * i);
            let A = a0, B = b0, C = c0, D = d0;
            for (let i = 0; i < 64; i++) {
                let F, g;
                if (i < 16) { F = (B & C) | (~B & D); g = i; }
                else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
                else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
                else { F = C ^ (B | ~D); g = (7 * i) % 16; }
                const sh = S[(i >>> 4) * 4 + (i & 3)];
                const x = (A + F + K[i] + M[g]) >>> 0;
                A = D; D = C; C = B;
                B = (B + ((x << sh) | (x >>> (32 - sh)))) >>> 0;
            }
            a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
        }
        const out = new Uint8Array(16);
        [a0, b0, c0, d0].forEach((v, k) => { for (let i = 0; i < 4; i++) out[4 * k + i] = (v >>> (8 * i)) & 0xff; });
        return out;
    }

    /** RC4: the keystream XORed over `data`. */
    function rc4(key, data) {
        const S = new Uint8Array(256);
        for (let i = 0; i < 256; i++) S[i] = i;
        for (let i = 0, j = 0; i < 256; i++) {
            j = (j + S[i] + key[i % key.length]) & 0xff;
            const t = S[i]; S[i] = S[j]; S[j] = t;
        }
        const out = new Uint8Array(data.length);
        for (let n = 0, i = 0, j = 0; n < data.length; n++) {
            i = (i + 1) & 0xff; j = (j + S[i]) & 0xff;
            const t = S[i]; S[i] = S[j]; S[j] = t;
            out[n] = data[n] ^ S[(S[i] + S[j]) & 0xff];
        }
        return out;
    }

    const utf16le = (str) => {
        const out = new Uint8Array(str.length * 2);
        for (let i = 0; i < str.length; i++) { out[2 * i] = str.charCodeAt(i) & 0xff; out[2 * i + 1] = str.charCodeAt(i) >> 8; }
        return out;
    };
    const joinBytes = (...parts) => {
        const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
        let o = 0;
        for (const x of parts) { out.set(x, o); o += x.length; }
        return out;
    };
    const equalBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    const le32 = (n) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);

    /**
     * Does `password` open this FilePass record's RC4 encryption? true / false, or null
     * when the record is not RC4 (XOR obfuscation, or an unknown version).
     * @param {Uint8Array} fp the FilePass record's data (after its 4-byte header)
     */
    async function xlsFilePassOpens(fp, password) {
        if (fp.length < 6 || u16le(fp, 0) !== 1) return null;            // 0 = XOR obfuscation
        const vMajor = u16le(fp, 2), vMinor = u16le(fp, 4);
        const pw = utf16le(password);
        if (vMajor === 1 && vMinor === 1) {                              // RC4, Office 97/2000
            if (fp.length < 6 + 48) return null;
            const salt = fp.subarray(6, 22), ev = fp.subarray(22, 38), evh = fp.subarray(38, 54);
            const h1 = md5(new Uint8Array(Array.from({ length: 16 }, () => [...md5(pw).subarray(0, 5), ...salt]).flat()));
            const key = md5(joinBytes(h1.subarray(0, 5), le32(0)));
            const dec = rc4(key, joinBytes(ev, evh));
            return equalBytes(md5(dec.subarray(0, 16)), dec.subarray(16, 32));
        }
        if ((vMajor === 2 || vMajor === 3 || vMajor === 4) && vMinor === 2) { // RC4 CryptoAPI
            const subtle = (typeof crypto !== 'undefined' && crypto.subtle) || null;
            if (!subtle || fp.length < 14) return null;
            const headerSize = u32le(fp, 10);
            const h = 14;                                                // EncryptionHeader
            if (headerSize < 20 || h + headerSize + 4 > fp.length) return null;
            let keyBits = u32le(fp, h + 16);
            if (keyBits === 0) keyBits = 40;
            const v = h + headerSize;                                    // EncryptionVerifier
            const saltSize = u32le(fp, v);
            if (saltSize !== 16 || v + 4 + 16 + 16 + 4 + 20 > fp.length) return null;
            const salt = fp.subarray(v + 4, v + 20), ev = fp.subarray(v + 20, v + 36);
            const evh = fp.subarray(v + 40, v + 40 + 20);
            const sha1 = async (b) => new Uint8Array(await subtle.digest('SHA-1', b));
            const hfinal = await sha1(joinBytes(await sha1(joinBytes(salt, pw)), le32(0)));
            const key = keyBits === 40 ? joinBytes(hfinal.subarray(0, 5), new Uint8Array(11)) : hfinal.subarray(0, keyBits / 8);
            const dec = rc4(key, joinBytes(ev, evh));
            return equalBytes(await sha1(dec.subarray(0, 16)), dec.subarray(16, 36));
        }
        return null;
    }

    /** The FilePass record of a BIFF workbook stream prefix, or null when there is none. */
    function xlsFilePass(wb) {
        if (wb.length < 4 || u16le(wb, 0) !== 0x0809) return undefined;  // not BIFF8 BOF: undecided
        for (let p = 0, n = 0; p + 4 <= wb.length && n < 4096; n++) {
            const type = u16le(wb, p), len = u16le(wb, p + 2);
            if (type === 0x002f) return wb.subarray(p + 4, Math.min(wb.length, p + 4 + len));
            if (type === 0x000a) return null;                            // EOF of the globals substream
            p += 4 + len;
        }
        return undefined;                                                // ran out of the prefix: undecided
    }

    /**
     * A legacy CFB document's protection: {encrypted, kind}. Unknown containers (not
     * DOC/XLS/PPT) and anything undecidable stay {encrypted: null, kind: 'cfb'}.
     */
    async function legacyEncryption(cfb) {
        const entries = cfbRootEntries(cfb).filter((e) => e.type === 2);
        const byName = new Map(entries.map((e) => [e.name, e]));
        if (byName.has('PowerPoint Document')) {
            return byName.has('EncryptedSummary') ? { encrypted: true, kind: 'ppt' } : { encrypted: false, kind: 'ppt' };
        }
        const wd = byName.get('WordDocument');
        if (wd) {
            const fib = cfbStreamPrefix(cfb, wd, 32);
            if (fib.length < 12 || u16le(fib, 0) !== 0xa5ec) return { encrypted: null, kind: 'cfb' };
            return (u16le(fib, 0x0a) & 0x0100) ? { encrypted: true, kind: 'doc' } : { encrypted: false, kind: 'doc' };
        }
        const wbEntry = byName.get('Workbook') || byName.get('Book');
        if (wbEntry) {
            const fp = xlsFilePass(cfbStreamPrefix(cfb, wbEntry, LEGACY_PREFIX_BYTES));
            if (fp === undefined) return { encrypted: null, kind: 'cfb' };
            if (fp === null) return { encrypted: false, kind: 'xls' };
            const opens = await xlsFilePassOpens(fp, XLS_DEFAULT_PASSWORD);
            if (opens === true) return { encrypted: true, kind: 'xls-velvetsweatshop' };
            if (opens === false) return { encrypted: true, kind: 'xls' };
            return { encrypted: null, kind: 'cfb' };                     // XOR, or an unknown version
        }
        return { encrypted: null, kind: 'cfb' };
    }

    /** Kinds that are encrypted yet open without a password: never refused (§3.1). */
    const MAYBE_OPEN_KINDS = Object.freeze(['pdf-maybe-open', 'xls-velvetsweatshop']);

    /** True when a detectEncryption result means "refuse: it needs a password". */
    function encryptionBlocks(r) {
        return !!(r && r.encrypted === true && !MAYBE_OPEN_KINDS.includes(r.kind));
    }

    // ---- FG-021 §4.4: prove a protected output IS protected (fail closed) ------------
    //
    // The bridge does not verify its output. Before CONVERT_DONE the worker checks the
    // PROPERTY, not the container (WAF 1): any failure is OUTPUT_PROTECTION_FAILED and the
    // output is never offered.
    //   PDF    /Filter /Standard with /V 5 /R 6 (AES-256; RC4 and /V < 5 refused); the EMPTY
    //          user password does not open it and the given one does (ISO 32000-2 2.A/2.B,
    //          crypto.subtle); with permissions asked, /P carries them.
    //   OOXML  a CFB with EncryptionInfo version 4.4 (Agile) and an EncryptedPackage stream.
    //   ODF    (FEAT-08) the manifest shows AES encryption of the whole package (`encrypted-package`, the ODF 1.4 default) or of
    //          content.xml AND styles.xml (the per-file scheme), and nothing else is stored in the clear (odfOutputProof).
    // The PDF security-handler code was designed and checked against the owner's fixtures
    // on design/pdf-empty-user-password (MD5/RC4 are #631's, above).

    const PDF_PASSWORD_PAD = new Uint8Array([
        0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
        0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a]);

    const concatBytes = (...parts) => {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    };
    const sameBytes = (a, b, n) => a.length >= n && b.length >= n && a.subarray(0, n).every((x, i) => x === b[i]);

    /** A PDF string object's bytes: a literal (...) with its escapes, or a hex <...>. */
    function pdfStringBytes(text, at) {
        if (text[at] === '<') {
            const end = text.indexOf('>', at);
            if (end < 0) return null;
            const hex = text.slice(at + 1, end).replace(/\s+/g, '');
            const h = hex.length % 2 ? hex + '0' : hex;
            if (!/^[0-9a-fA-F]*$/.test(h)) return null;
            const out = new Uint8Array(h.length / 2);
            for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(2 * i, 2), 16);
            return out;
        }
        if (text[at] !== '(') return null;
        const out = [];
        let depth = 1;
        for (let i = at + 1; i < text.length; i++) {
            const c = text.charCodeAt(i);
            if (c === 0x5c) {                                   // backslash
                const n = text[++i];
                const map = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
                if (n in map) out.push(map[n]);
                else if (n >= '0' && n <= '7') {
                    let oct = n;
                    while (oct.length < 3 && text[i + 1] >= '0' && text[i + 1] <= '7') oct += text[++i];
                    out.push(parseInt(oct, 8) & 0xff);
                } else if (n === '\r') { if (text[i + 1] === '\n') i++; }  // line continuation
                else if (n !== '\n') out.push(n.charCodeAt(0) & 0xff);
                continue;
            }
            if (c === 0x28) depth++;
            if (c === 0x29 && --depth === 0) return new Uint8Array(out);
            out.push(c & 0xff);
        }
        return null;
    }

    /** The text of the << ... >> dictionary starting at `at` (nested dictionaries kept), or null. */
    function pdfDictAt(text, at, limit = 64 * 1024) {
        if (text.substr(at, 2) !== '<<') return null;
        let depth = 0;
        for (let i = at; i < Math.min(text.length, at + limit); i++) {
            if (text[i] === '(') {                              // skip a string: it may hold << or >>
                let d = 0;
                for (; i < text.length; i++) {
                    if (text[i] === '\\') { i++; continue; }
                    if (text[i] === '(') d++;
                    else if (text[i] === ')' && --d === 0) break;
                }
                continue;
            }
            if (text.substr(i, 2) === '<<') { depth++; i++; continue; }
            if (text.substr(i, 2) === '>>') { if (--depth === 0) return text.slice(at, i + 2); i++; }
        }
        return null;
    }

    /**
     * The standard security handler's parameters: /Encrypt (direct, or an indirect
     * object that is not in an object stream) and the first /ID string. Null when
     * they cannot be read, or the handler is not /Standard.
     */
    function pdfEncryption(u8) {
        const text = latin1(u8.length <= 4 * PDF_ENCRYPT_SCAN_BYTES ? u8
            : concatBytes(u8.subarray(0, 2 * PDF_ENCRYPT_SCAN_BYTES), u8.subarray(u8.length - 2 * PDF_ENCRYPT_SCAN_BYTES)));
        const refRe = /\/Encrypt\s*(?:(\d+)\s+(\d+)\s+R|(<<))/g;
        let m, last = null;
        while ((m = refRe.exec(text))) last = m;
        if (!last) return null;
        let dict;
        if (last[3]) dict = pdfDictAt(text, last.index + last[0].length - 2);
        else {
            const objRe = new RegExp('(?:^|[\\s>])' + last[1] + '\\s+' + last[2] + '\\s+obj\\s*', 'g');
            let o, at = -1;
            while ((o = objRe.exec(text))) at = o.index + o[0].length;
            if (at < 0) return null;
            dict = pdfDictAt(text, at);
        }
        if (!dict || !/\/Filter\s*\/Standard\b/.test(dict)) return null;
        const num = (k) => { const x = new RegExp('/' + k + '\\s+(-?\\d+)').exec(dict); return x ? parseInt(x[1], 10) : null; };
        const str = (k) => { const x = new RegExp('/' + k + '\\s*([(<])').exec(dict); return x ? pdfStringBytes(dict, x.index + x[0].length - 1) : null; };
        const idm = /\/ID\s*\[\s*([(<])/.exec(text.slice(Math.max(0, last.index - 4096), last.index + 4096));
        const idText = text.slice(Math.max(0, last.index - 4096), last.index + 4096);
        const id0 = idm ? pdfStringBytes(idText, idm.index + idm[0].length - 1) : new Uint8Array(0);
        // The top level only: nested dictionaries (the /CF crypt filters) blanked out.
        let dictTop = '', depth = 0;
        for (let i = 0; i < dict.length; i++) {
            if (dict.substr(i, 2) === '<<') { depth++; i++; if (depth === 1) dictTop += '<<'; continue; }
            if (dict.substr(i, 2) === '>>') { if (depth === 1) dictTop += '>>'; depth--; i++; continue; }
            if (depth === 1) dictTop += dict[i];
        }
        return {
            dictTop,
            V: num('V'), R: num('R'), P: num('P'), O: str('O'), U: str('U'),
            encryptMetadata: !/\/EncryptMetadata\s+false\b/.test(dict), id0: id0 || new Uint8Array(0),
        };
    }

    /** R5/R6: algorithm 2.B (R6) or one SHA-256 (R5), via crypto.subtle. */
    async function pdfHashR6(password, salt, udata, R) {
        const subtle = (typeof crypto !== 'undefined' && crypto.subtle) || null;
        if (!subtle) return null;
        const sha = async (alg, b) => new Uint8Array(await subtle.digest(alg, b));
        let K = await sha('SHA-256', concatBytes(password, salt, udata));
        if (R === 5) return K;
        for (let round = 0; ; round++) {
            const one = concatBytes(password, K, udata);
            const K1 = new Uint8Array(one.length * 64);
            for (let i = 0; i < 64; i++) K1.set(one, i * one.length);
            const key = await subtle.importKey('raw', K.subarray(0, 16), { name: 'AES-CBC' }, false, ['encrypt']);
            // subtle always pads; K1 is a multiple of 16 bytes, so the extra block is dropped.
            const E = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: K.subarray(16, 32) }, key, K1))
                .subarray(0, K1.length);
            let sum = 0;
            for (let i = 0; i < 16; i++) sum += E[i];
            K = await sha(['SHA-256', 'SHA-384', 'SHA-512'][sum % 3], E);
            if (round >= 63 && E[E.length - 1] <= round - 31) break;
        }
        return K.subarray(0, 32);
    }

    /**
     * Does `password` (a JS string; '' = none) open this PDF as its USER? true / false,
     * or null when the PDF is not standard-encrypted or this cannot be decided.
     * R6 passwords are UTF-8, truncated to 127 bytes (SASLprep is not applied: a
     * password that needs it may be reported wrongly; the empty password never does).
     * R2-R4 passwords are taken as Latin-1 bytes, truncated to 32.
     */
    async function pdfUserPasswordOpens(bytes, password = '') {
        try {
            const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
            const e = pdfEncryption(u8);
            if (!e || !e.U || e.R === null) return null;
            if (e.R === 5 || e.R === 6) {
                if (e.V !== 5 || e.U.length < 48) return null;
                const pw = new TextEncoder().encode(password).subarray(0, 127);
                const h = await pdfHashR6(pw, e.U.subarray(32, 40), new Uint8Array(0), e.R);
                return h ? sameBytes(h, e.U, 32) : null;
            }
            // Only the handler revisions and V values this was tested against (the owner's
            // fixtures: R2/V1, R3/V2, R4/V4, R6/V5). Anything else is undecided, never
            // "needs a password": a wrong derivation must not block a file that opens.
            const KNOWN = { 2: [1], 3: [2], 4: [4] };
            if (!KNOWN[e.R] || !KNOWN[e.R].includes(e.V) || !e.O || e.O.length < 32 || e.P === null) return null;
            const pw = new Uint8Array(32);
            const raw = Uint8Array.from(String(password), (c) => c.charCodeAt(0) & 0xff).subarray(0, 32);
            pw.set(raw); pw.set(PDF_PASSWORD_PAD.subarray(0, 32 - raw.length), raw.length);
            // Key length: 40 bits for R2; V2's top-level /Length (bits); 128 bits for V4,
            // whose /Length is usually only the crypt filter's, in BYTES (CF/StdCF /Length 16).
            const topLength = (() => {
                const x = /\/Length\s+(\d+)/.exec(e.dictTop || '');
                return x ? parseInt(x[1], 10) : 40;
            })();
            const n = e.R === 2 ? 5 : e.V === 4 ? 16 : Math.max(5, Math.min(16, Math.floor(topLength / 8)));
            const P = new Uint8Array(4);
            for (let i = 0; i < 4; i++) P[i] = (e.P >>> (8 * i)) & 0xff;
            let key = md5(concatBytes(pw, e.O.subarray(0, 32), P, e.id0,
                e.R >= 4 && !e.encryptMetadata ? new Uint8Array([255, 255, 255, 255]) : new Uint8Array(0)));
            if (e.R >= 3) for (let i = 0; i < 50; i++) key = md5(key.subarray(0, n));
            key = key.subarray(0, n);
            if (e.R === 2) return sameBytes(rc4(key, PDF_PASSWORD_PAD), e.U, 32);
            let x = rc4(key, md5(concatBytes(PDF_PASSWORD_PAD, e.id0)));
            for (let i = 1; i <= 19; i++) x = rc4(key.map((b) => b ^ i), x);
            return sameBytes(x, e.U, 16);
        } catch (err) {
            return null;
        }
    }


    /**
     * /P bits for the requested permissions, and which bits to compare ([ISO 32000-2]
     * Table 22): 3 print, 4 modify, 5 copy/extract, 12 high-quality print. Only those
     * the request decides are checked; the filter sets the rest itself.
     */
    function pdfExpectedPermissionBits(pm) {
        const bit = (n) => 1 << (n - 1);
        const want = {};
        const printing = pm.printing === undefined ? 'high' : pm.printing;
        want[3] = printing !== 'none';
        want[12] = printing === 'high';
        want[4] = (pm.changes === undefined ? 'any' : pm.changes) !== 'none';
        want[5] = pm.copying === undefined ? true : !!pm.copying;
        return Object.entries(want).map(([n, on]) => ({ n: Number(n), mask: bit(Number(n)), on }));
    }

    /**
     * FEAT-08, §4.4 for ODF: is this ODT/ODS/ODP really encrypted with AES? Reads the manifest (never encrypted) and the entry
     * list. Passes only for
     *   - the ODF 1.4 default: the manifest lists `encrypted-package` with AES encryption-data, and the package holds nothing but
     *     mimetype, META-INF/manifest.xml and that entry (no picture, no part in the clear); or
     *   - the per-file scheme: content.xml AND styles.xml both carry AES encryption-data.
     * Blowfish (the obsolete scheme), no encryption-data, or a document part stored in the clear fail closed. Names no secret.
     * @returns {Promise<{ok: true} | {ok: false, reason: string}>}
     */
    async function odfOutputProof(u8) {
        if (!(u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04)) return { ok: false, reason: 'the output is not an ODF package' };
        const dir = zipDirectory(u8);
        const manifest = dir.get('meta-inf/manifest.xml');
        if (!manifest) return { ok: false, reason: 'the ODF package has no manifest' };
        const enc = odfEncryptedParts(await zipEntryText(u8, manifest));
        const aes = (p) => /aes/i.test(enc.get(p) || '');
        if (enc.has('encrypted-package')) {
            if (!aes('encrypted-package')) return { ok: false, reason: 'the encrypted package does not use AES' };
            const allowed = new Set(['mimetype', 'meta-inf/manifest.xml', 'encrypted-package']);
            for (const name of dir.keys()) if (!allowed.has(name)) return { ok: false, reason: 'the package holds an entry outside the encrypted package' };
            return { ok: true };
        }
        if (aes('content.xml') && aes('styles.xml')) return { ok: true };
        return { ok: false, reason: 'the manifest does not show AES encryption of the document' };
    }

    /**
     * §4.4: is `bytes` really protected as `outputProtection` asked? Never throws.
     * @returns {Promise<{ok: true} | {ok: false, reason: string}>} the reason names no secret
     */
    async function verifyOutputProtection(bytes, targetFormat, outputProtection) {
        try {
            const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
            const t = String(targetFormat || '').toLowerCase();
            const op = outputProtection || {};
            if (t === 'pdf') {
                const e = pdfEncryption(u8);
                if (!e) return { ok: false, reason: 'the PDF has no standard /Encrypt dictionary' };
                if (e.V !== 5 || e.R !== 6) return { ok: false, reason: `PDF encryption is /V ${e.V} /R ${e.R}, not AES-256 (/V 5 /R 6)` };
                const withoutPassword = await pdfUserPasswordOpens(u8, '');
                if (withoutPassword === null) return { ok: false, reason: 'whether the PDF opens without a password could not be decided' };
                if (withoutPassword) return { ok: false, reason: 'the PDF opens WITHOUT a password' };
                if ((await pdfUserPasswordOpens(u8, op.openPassword || '')) !== true) return { ok: false, reason: 'the PDF does not open with the requested password' };
                if (op.permissions) {
                    if (e.P === null) return { ok: false, reason: 'the PDF has no /P' };
                    for (const b of pdfExpectedPermissionBits(op.permissions)) {
                        if (((e.P & b.mask) !== 0) !== b.on) return { ok: false, reason: `PDF permission bit ${b.n} is ${(e.P & b.mask) ? 'set' : 'clear'}, the request says otherwise` };
                    }
                }
                return { ok: true };
            }
            if (t === 'docx' || t === 'xlsx' || t === 'pptx') {
                if (!(u8.length >= 8 && CFB_MAGIC.every((b, i) => u8[i] === b))) return { ok: false, reason: 'the output is not an encrypted OOXML container' };
                const cfb = cfbOpen(u8);
                const byName = new Map(cfbRootEntries(cfb).filter((x) => x.type === 2).map((x) => [x.name, x]));
                if (!byName.has('EncryptedPackage') || !byName.has('EncryptionInfo')) return { ok: false, reason: 'EncryptionInfo or EncryptedPackage is missing' };
                const info = cfbStreamPrefix(cfb, byName.get('EncryptionInfo'), 8);
                if (info.length < 4 || u16le(info, 0) !== 4 || u16le(info, 2) !== 4) {
                    return { ok: false, reason: `EncryptionInfo is version ${u16le(info, 0)}.${u16le(info, 2)}, not Agile (4.4)` };
                }
                return { ok: true };
            }
            if (t === 'odt' || t === 'ods' || t === 'odp') return await odfOutputProof(u8);
            return { ok: false, reason: `.${t} output cannot be password-protected` };
        } catch (err) {
            return { ok: false, reason: 'the output could not be read: ' + ((err && err.message) || String(err)) };
        }
    }

    /**
     * The CONVERT_ERROR `code` for a bridge error text (get_last_error, "TAG: message"):
     * the password tags map to their codes; anything else has none. ENCRYPTION_REFUSED (#655:
     * the file's own encryption settings are refused, e.g. an ODF key-derivation iteration count
     * outside 1..10,000,000) is final like PASSWORD_UNSUPPORTED: no password can help, so a
     * caller must not ask again (plans/fg-021-bug-36-password-and-calc-notes.md §2).
     */
    function bridgeErrorCode(detail) {
        const m = /^(PASSWORD_REQUIRED|PASSWORD_WRONG|PASSWORD_UNSUPPORTED|ENCRYPTION_REFUSED):/.exec(String(detail || ''));
        return m ? m[1] : null;
    }

    // ---- FG-021 §3.1: is the input password-protected? --------------------------
    //
    // Decided BEFORE the module download: a protected file the engine cannot open
    // yet should cost the user neither ~25 MB nor a vague "may be corrupted"
    // (plans/fg-021-bug-36-password-and-calc-notes.md §3.1). Runs on the main
    // thread on untrusted bytes, so every read is bounded: the CFB reader is
    // cfbOpen's (FAT capped by the file's sector count, chains limited, each
    // directory entry visited once), the ZIP reader is zipDirectory/zipEntryText
    // (one part, inflated to at most MAX_PART_BYTES), and a PDF is searched in
    // its first and last PDF_ENCRYPT_SCAN_BYTES only.

    const PDF_ENCRYPT_SCAN_BYTES = 1024 * 1024;

    /**
     * The parts whose encryption makes an ODF password-protected: the document
     * itself. A password on the whole document is written in one of two ways:
     *
     *   - LibreOffice 25.8's DEFAULT (ODF 1.4, AES-256-GCM, Argon2id): the whole
     *     package is one `encrypted-package` entry, the only one the manifest
     *     lists. content.xml and styles.xml do not appear at all.
     *   - the older per-file scheme (AES-256-CBC/PBKDF2, or Blowfish): every XML
     *     stream is encrypted, content.xml and styles.xml included (LibreOffice's
     *     own sc/qa/unit/data/ods/password.ods: content, styles, meta, settings).
     *
     * Missing the first scheme was a regression in BUG-45's own fix (#625), found
     * against the owner's encrypted fixtures; both are now pinned by tests.
     * Encryption-data on OTHER entries alone is not a protected document: a
     * password-protected Basic library (Basic/<lib>/*.xml, e.g. tdf57113.ods)
     * encrypts only the macros, which load lazily, and the engine opens the
     * document without any password (BUG-45, a regression from #622 that
     * refused FG-165's fixture). styles.xml counts as well as content.xml because
     * the engine cannot load a document without its styles.
     *
     * Adding a part can only cause MORE refusals, so a part joins this list only
     * with evidence: a fixture with only that part encrypted that the real engine
     * cannot open without the password (WAF, on #625). meta.xml and settings.xml
     * are not in it for that reason; missing one costs a generic error instead of
     * the password message, the less harmful side. `encrypted-package` meets the
     * rule: LibreOffice refuses every one of the owner's whole-package fixtures
     * without the password (their MANIFEST.json verification records).
     */
    const ODF_DOCUMENT_PARTS = Object.freeze(['encrypted-package', 'content.xml', 'styles.xml']);

    /**
     * The full-paths of the manifest's file entries that carry encryption-data.
     * LINEAR in the manifest's size, whatever it contains (main thread, untrusted
     * input; the #580 class): the manifest is cut at each file-entry opener, and
     * EVERY search for an entry (its tag end, its closer, encryption-data) runs
     * inside that entry's own segment, never past the next opener. An unbounded
     * xml.indexOf('>', start) was still quadratic on openers with no '>' at all
     * (WAF, #625: 3.4 s at the 4 MB part cap).
     */
    function odfEncryptedParts(manifestXml) {
        const out = new Map();                                        // full-path -> algorithm-name ('' if none)
        const xml = String(manifestXml);
        const openers = [];
        const openRe = /<(?:[\w.-]+:)?file-entry\b/g;
        let m;
        while ((m = openRe.exec(xml))) openers.push(m.index);
        const pathRe = /(?:^|\s)(?:[\w.-]+:)?full-path\s*=\s*["']/;
        const closeRe = /<\/(?:[\w.-]+:)?file-entry\s*>/;
        const encRe = /<(?:[\w.-]+:)?encryption-data\b/;
        const algRe = /(?:^|\s)(?:[\w.-]+:)?algorithm-name\s*=\s*["']/;
        // An attribute's value: the regex finds where it starts, indexOf where it ends
        // (no lazy match that could rescan an unterminated quote).
        const valueAt = (text, re) => {
            const a = re.exec(text);
            if (!a) return null;
            const from = a.index + a[0].length;
            const to = text.indexOf(text[from - 1], from);
            return to < 0 ? null : text.slice(from, to);
        };
        for (let k = 0; k < openers.length; k++) {
            const segEnd = k + 1 < openers.length ? openers[k + 1] : xml.length;
            const seg = xml.slice(openers[k], segEnd);                // this entry, and nothing past it
            const tagEnd = seg.indexOf('>');
            if (tagEnd < 0) continue;                                 // an opener never closed: no entry
            if (seg[tagEnd - 1] === '/') continue;                    // <file-entry .../>: no children
            const after = seg.slice(tagEnd + 1);
            const close = after.search(closeRe);
            const body = close >= 0 ? after.slice(0, close) : after;
            if (!encRe.test(body)) continue;
            const fullPath = valueAt(seg.slice(0, tagEnd), pathRe);
            if (fullPath === null) continue;
            out.set(fullPath.replace(/^(?:\.\/|\/)+/, ''), valueAt(body, algRe) || '');
        }
        return out;
    }
    // ------------------------------------------------------------------------
    // FEAT-08: an ODF manifest the engine would IGNORE is refused, not converted to a blank page.
    //
    // LibreOffice's manifest importer (package/source/manifest/ManifestImport.cxx) sets bIgnoreEncryptData, and then treats the package
    // as NOT encrypted, whenever an algorithm, a key-derivation name or a start-key name is not one it knows, or the Argon2 values
    // are not all above zero. For the whole-package scheme that means an `encrypted-package` it cannot open: measured on the real engine,
    // every such manifest "converted" to the same blank one-page PDF with no text and no error (and an unauthenticated CBC named for a
    // GCM stream did too). That is a silent wrong success, so the same rules are applied here, before the engine, on every surface.
    // Only the document parts count (encrypted-package, content.xml, styles.xml: ODF_DOCUMENT_PARTS); a protected Basic library
    // with an odd algorithm is harmless. The numbers inside the known ranges (Argon2 caps, PBKDF2 count) are the engine's.
    // ------------------------------------------------------------------------
    const ODF_KNOWN_ALGORITHMS = new Set(['Blowfish CFB', 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#blowfish',
        'http://www.w3.org/2001/04/xmlenc#aes128-cbc', 'http://www.w3.org/2001/04/xmlenc#aes192-cbc', 'http://www.w3.org/2001/04/xmlenc#aes256-cbc',
        'http://www.w3.org/2009/xmlenc11#aes128-gcm', 'http://www.w3.org/2009/xmlenc11#aes192-gcm', 'http://www.w3.org/2009/xmlenc11#aes256-gcm']);
    const ODF_GCM_ALGORITHMS = new Set(['http://www.w3.org/2009/xmlenc11#aes128-gcm', 'http://www.w3.org/2009/xmlenc11#aes192-gcm', 'http://www.w3.org/2009/xmlenc11#aes256-gcm']);
    const ODF_ARGON2_NAMES = new Set(['urn:oasis:names:tc:opendocument:xmlns:manifest:1.5#argon2id', 'urn:org:documentfoundation:names:experimental:office:manifest:argon2id']);
    const ODF_KNOWN_KDFS = new Set(['PBKDF2', 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#pbkdf2', 'PGP', ...ODF_ARGON2_NAMES]);
    const ODF_KNOWN_START_KEYS = new Set(['http://www.w3.org/2000/09/xmldsig#sha256', 'http://www.w3.org/2001/04/xmlenc#sha256', 'SHA1', 'http://www.w3.org/2000/09/xmldsig#sha1']);
    const ODF_MANIFEST_REFUSAL_EXTS = new Set(['odt', 'ods', 'odp', 'ott', 'ots', 'otp']);

    /**
     * What each document part's encryption-data says, from a manifest. LINEAR, bounded like odfEncryptedParts (each search stays inside
     * its own file-entry segment).
     * @returns {Map<string, {alg: string|null, kdf: string|null, startKey: string|null, t: number, m: number, p: number}>} only entries that HAVE encryption-data
     *          and the set of full-paths present at all ({entries, present})
     */
    function odfEncryptionDetails(manifestXml) {
        const xml = String(manifestXml);
        const entries = new Map(), present = new Set();
        const openers = [];
        const openRe = /<(?:[\w.-]+:)?file-entry\b/g;
        let m;
        while ((m = openRe.exec(xml))) openers.push(m.index);
        const closeRe = /<\/(?:[\w.-]+:)?file-entry\s*>/;
        const encRe = /<(?:[\w.-]+:)?encryption-data\b/;
        const valueOf = (text, name) => {                  // name="value" or name='value' inside ONE tag's text, namespace prefix optional
            const re = new RegExp('(?:^|\\s)(?:[\\w.-]+:)?' + name + '\\s*=\\s*["\']');
            const a = re.exec(text);
            if (!a) return null;
            const from = a.index + a[0].length;
            const to = text.indexOf(text[from - 1], from);
            return to < 0 ? null : text.slice(from, to);
        };
        const tagOf = (body, name) => {
            const re = new RegExp('<(?:[\\w.-]+:)?' + name + '\\b');
            const a = re.exec(body);
            if (!a) return null;
            const end = body.indexOf('>', a.index);
            return end < 0 ? null : body.slice(a.index, end + 1);
        };
        for (let k = 0; k < openers.length; k++) {
            const segEnd = k + 1 < openers.length ? openers[k + 1] : xml.length;
            const seg = xml.slice(openers[k], segEnd);
            const tagEnd = seg.indexOf('>');
            if (tagEnd < 0) continue;
            const fullPath = valueOf(seg.slice(0, tagEnd), 'full-path');
            if (fullPath === null) continue;
            const path = fullPath.replace(/^(?:\.\/|\/)+/, '');
            present.add(path);
            if (seg[tagEnd - 1] === '/') continue;
            const after = seg.slice(tagEnd + 1);
            const close = after.search(closeRe);
            const body = close >= 0 ? after.slice(0, close) : after;
            if (!encRe.test(body)) continue;
            const alg = tagOf(body, 'algorithm'), kd = tagOf(body, 'key-derivation'), sk = tagOf(body, 'start-key-generation');
            const num = (tag, a, b) => { const v = tag && (valueOf(tag, a) !== null ? valueOf(tag, a) : valueOf(tag, b)); return v === null || v === undefined ? NaN : parseInt(v, 10); };
            entries.set(path, {
                alg: alg ? valueOf(alg, 'algorithm-name') : null,
                kdf: kd ? valueOf(kd, 'key-derivation-name') : null,
                startKey: sk ? valueOf(sk, 'start-key-generation-name') : null,
                t: num(kd, 'argon2-iterations', 'argon2-iterations'), m: num(kd, 'argon2-memory', 'argon2-memory'), p: num(kd, 'argon2-lanes', 'argon2-lanes'),
            });
        }
        return { entries, present };
    }

    const ODF_MANIFEST_REFUSED_TEXT = "This file's encryption settings can't be opened here, so no password will open it. Open it in the app that made it and save a copy without a password, then drop that copy here.";

    /**
     * Would the engine ignore this ODF's encryption data and so open a protected package as if it were plain (a blank page)? null when
     * the engine should be asked, else {code: 'ENCRYPTION_REFUSED', reason: 'odf-manifest', ext, why, message}. `why` names the rule, never a value.
     * Container only; never throws; anything it cannot read is null.
     * @param {Uint8Array|ArrayBuffer} bytes
     * @param {string} ext
     */
    async function odfManifestRefusal(bytes, ext) {
        try {
            const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
            if (!ODF_MANIFEST_REFUSAL_EXTS.has(e)) return null;
            const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes) : null;
            if (!u8 || u8.length < 22 || !(u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04)) return null;
            const manifest = zipDirectory(u8).get('meta-inf/manifest.xml');
            if (!manifest || (manifest.flags & 1)) return null;
            const { entries, present } = odfEncryptionDetails(await zipEntryText(u8, manifest));
            const refuse = (why) => ({ code: 'ENCRYPTION_REFUSED', reason: 'odf-manifest', ext: e, why, message: ODF_MANIFEST_REFUSED_TEXT });
            // the whole-package marker without usable encryption data is a package the engine cannot open (and would not report)
            if (present.has('encrypted-package') && !entries.has('encrypted-package')) return refuse('the encrypted package has no encryption data');
            for (const part of ODF_DOCUMENT_PARTS) {
                const d = entries.get(part);
                if (!d) continue;
                if (d.alg === null || !ODF_KNOWN_ALGORITHMS.has(d.alg)) return refuse('unknown encryption algorithm');
                if (part === 'encrypted-package' && !ODF_GCM_ALGORITHMS.has(d.alg)) return refuse('the encrypted package is not authenticated (not AES-GCM)');
                if (d.kdf !== null && !ODF_KNOWN_KDFS.has(d.kdf)) return refuse('unknown key derivation');
                if (d.startKey !== null && !ODF_KNOWN_START_KEYS.has(d.startKey)) return refuse('unknown start-key algorithm');
                if (d.kdf !== null && ODF_ARGON2_NAMES.has(d.kdf) && !(d.t > 0 && d.m > 0 && d.p > 0)) return refuse('Argon2 values missing or not above zero');
            }
            return null;
        } catch (err) {
            return null;
        }
    }

    const PASSWORD_PROTECTED = 'INPUT_PASSWORD_PROTECTED';

    /**
     * Whether a document is password-protected, from its bytes. The container
     * is recognised by its magic, as documentTimeOf does; the extension is not
     * consulted (an encrypted .docx IS a CFB file, whatever it is named).
     *
     *   CFB with EncryptionInfo + EncryptedPackage  -> true,  'ooxml'
     *   DOC with the FIB's fEncrypted bit           -> true,  'doc'   (else false)
     *   XLS with a FilePass record                  -> true,  'xls'   (else false)
     *       ...whose password is VelvetSweatshop    -> true,  'xls-velvetsweatshop' (opens: never refused)
     *   PPT with an EncryptedSummary stream         -> true,  'ppt'   (else false)
     *   any other or undecidable CFB                -> null,  'cfb'
     *   ZIP whose manifest has encryption-data on   -> true,  'odf' (Blowfish), 'odf-aes' (AES: read since FEAT-08)
     *       content.xml or styles.xml (the document itself; see odfEncryptedParts)
     *   other ZIP                                   -> false
     *   PDF with no trailer and no startxref        -> null,  'pdf-unreadable' (truncated)
     *   PDF with /Encrypt in its trailer            -> true,  'pdf-maybe-open'
     *       (may be permissions-only, with an empty user password the engine
     *        opens: never a reason to refuse, only to explain a failure)
     *   anything else                               -> false
     *
     * Never rejects: input it cannot read is {encrypted: null, kind: 'unreadable'},
     * which callers treat as "not known to be protected".
     *
     * @param {Uint8Array|ArrayBuffer} bytes
     * @returns {Promise<{encrypted: boolean|null, kind: string|null}>}
     */
    /** FF-6 step 2: WordPerfect 5.x and later header: 0xFF 'W' 'P' 'C', and a non-zero 16-bit encryption key at offset 12. */
    function isWordPerfectEncrypted(u8) {
        return u8.length >= 14 && u8[0] === 0xff && u8[1] === 0x57 && u8[2] === 0x50 && u8[3] === 0x43 && (u8[12] | u8[13]) !== 0;
    }

    // ------------------------------------------------------------------------
    // FF-6 option C: the legacy word-processor module (engine/legacy/). A legacy file is turned into flat ODT by a small standalone module,
    // INSIDE the worker and before the engine loads it; the documents module renders the ODT. Detection never guesses: an extension from the
    // list below, or the WordPerfect magic (0xFF 'W' 'P' 'C') under any name or none. What the bridge then makes of the file is authoritative
    // (status 1 = not a supported file, a coded refusal).
    // ------------------------------------------------------------------------
    /** Extensions routed to the legacy module (WordPerfect, MacWrite, ClarisWorks/AppleWorks, MS Works word processor, WriteNow, awp = Apple II AppleWorks word processor; asp and adb are Apple II AppleWorks spreadsheets and databases, read to flat ODS for the spreadsheets module). */
    const LEGACY_EXTENSIONS = Object.freeze(['wpd', 'wp', 'wp5', 'wp6', 'mcw', 'mw', 'cwk', 'wps', 'wn', 'awp', 'asp', 'adb']);
    // FEAT-28: the macro-enabled types added as inputs on 2026-11-20 (the page routes them only with the release flag macroRoundTrip; a host that reads the registry has them).
    const NEW_MACRO_INPUT_EXTENSIONS = Object.freeze(['dotm', 'xltm', 'pptm', 'potm', 'ppsm']);
    function hasWordPerfectMagic(bytes) {
        if (!bytes || !ArrayBuffer.isView(bytes)) return false;
        const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 4));
        return u8.length >= 4 && u8[0] === 0xff && u8[1] === 0x57 && u8[2] === 0x50 && u8[3] === 0x43;   // 0xFF 'W' 'P' 'C'
    }
    function isLegacyInput(fileName, bytes) {
        const ext = sanitizeExtension(fileName);
        if (LEGACY_EXTENSIONS.includes(ext)) return true;
        return hasWordPerfectMagic(bytes);
    }
    // The legacy types whose NAME is checked against the content before the legacy module (WAF F1 on #839). Only these: a legacy input reached by the
    // WordPerfect magic under another name (.rtf, .docx, .xls, .pdf, .odt, .wks, ...) is a real WordPerfect file and must reach the legacy module, so it is
    // never judged by the type its name claims; and a WordPerfect file named .awp is not judged as an AppleWorks one either.
    const LEGACY_CONTENT_CHECKED = Object.freeze(['awp']);
    /** The extension to check with inputSanityError before the legacy step, or null when no check applies (WordPerfect magic present, or an unchecked type). */
    function legacyContentCheckExt(fileName, bytes) {
        const ext = sanitizeExtension(fileName);
        if (!LEGACY_CONTENT_CHECKED.includes(ext)) return null;
        return hasWordPerfectMagic(bytes) ? null : ext;
    }
    const LEGACY_ERROR_CODES = Object.freeze({
        UNSUPPORTED: 'LEGACY_UNSUPPORTED', PARSE_FAILED: 'LEGACY_PARSE_FAILED', UNAVAILABLE: 'LEGACY_UNAVAILABLE',
    });
    const LEGACY_TEXT = Object.freeze({
        UNSUPPORTED: "This file isn't an old word-processor document this converter can read. It may be from a program or a version that isn't supported.",
        PARSE_FAILED: 'This looks like an old word-processor document, but the converter could not read it. It may be damaged.',
        UNAVAILABLE: "The part of this converter that reads old word-processor files (WordPerfect, MacWrite, ClarisWorks, MS Works) could not be loaded, so this file was not converted.",
    });
    // The same three sentences for the Apple II AppleWorks spreadsheet (.asp) and database (.adb): a refused file must not call itself a word-processor document
    // (and a plain-text .asp, an Active Server Page, is the usual such file).
    const LEGACY_TEXT_SHEET = Object.freeze({
        UNSUPPORTED: "This file isn't an AppleWorks spreadsheet or database this converter can read. It may be from a program or a version that isn't supported.",
        PARSE_FAILED: 'This looks like an AppleWorks spreadsheet or database, but the converter could not read it. It may be damaged.',
        UNAVAILABLE: "Old AppleWorks spreadsheets and databases can't be opened right now. Please try again later.",
    });
    /**
     * A file that is plain text: no NUL byte and no control character but tab, newline, form feed and carriage return in its first 64 KB, and valid UTF-8 (so also
     * ASCII). An Active Server Page named .asp is the usual such file.
     */
    function isTextLikeFile(bytes) {
        const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 65536)) : null;
        if (!u8 || u8.length === 0) return false;
        for (let i = 0; i < u8.length; i++) { const b = u8[i]; if (b === 0 || (b < 0x20 && b !== 9 && b !== 10 && b !== 12 && b !== 13)) return false; }
        // a cut at 64 KB may split a character: judge the head only up to the last complete one
        let end = u8.length;
        if (ArrayBuffer.isView(bytes) && bytes.byteLength > 65536) while (end > 0 && (u8[end - 1] & 0xC0) === 0x80) end--;
        return isValidUtf8(u8.subarray(0, end > 0 ? end : u8.length));
    }
    /** The generic refusal of a type this converter does not open, for a text-like file named .asp or .adb (a web page, not an AppleWorks file). */
    function genericUnsupportedError(fileName) {
        const err = new Error('Unsupported file format: .' + sanitizeExtension(fileName));
        err.code = 'UNSUPPORTED_FORMAT';
        return err;
    }
    /**
     * FF-6 content detection: which Apple II AppleWorks kind a file is by its CONTENT ('awp' word processor, 'asp' spreadsheet, 'adb' database), or null.
     * Real Apple II files carry ProDOS names (BUDGET.91, EXPENSE, FORMULAS) that no extension rule reaches, so the page names such a file by what it is before
     * routing it (legacyNamesByContent). These files have no magic, so the test is STRICTER than the bridge's own (which only has to tell the three kinds apart
     * once the name has routed the file): the header structure of exactly one kind (the bridge's awp_detect, aspHeaderOk, adbHeader: the header length and the
     * data offset inside the file) AND the end-of-file marker FF FF that every AppleWorks file ends with (27 of 27 real files; measured over 989 other files,
     * the bare header tests hit one, a 934-byte MS Works file, and with the marker none). `head` is the file's first bytes (1,024 suffice), `size` its length,
     * `tail` its last two bytes; legacyKindByContent(bytes) passes all three from a whole file.
     */
    const LEGACY_CONTENT_HEAD_BYTES = 1024;
    function isAppleWorksSheetHeader(u8, n) {
        return n >= 302 && u8.length > 242 && (u8[131] === 0x52 || u8[131] === 0x43) && (u8[132] === 0x41 || u8[132] === 0x4d)
            && (u8[136] === 0x31 || u8[136] === 0x53 || u8[136] === 0x54) && (u8[242] === 0 || u8[242] === 0x1e);
    }
    function isAppleWorksDbHeader(u8, n) {
        if (n <= 379 || u8.length < 39) return false;
        const hl = u8[0] | (u8[1] << 8), cats = u8[35], reps = u8[38];
        if (hl < 379 || hl > n || cats < 1 || cats > 30 || reps > 30) return false;
        if (357 + cats * 22 + reps * 600 + 4 > n) return false;
        for (let i = 0; i < cats; i++) {
            const slot = 357 + i * 22;
            if (slot >= u8.length) return false;                     // a name slot past the head: not judged here, so not claimed
            const len = u8[slot];
            if (len > 20 || (i === 0 && len === 0)) return false;
            for (let k = 0; k < len; k++) {
                if (slot + 1 + k >= u8.length) return false;
                const ch = u8[slot + 1 + k] & 0x7f;
                if (ch < 0x20 || ch > 0x7e) return false;
            }
        }
        return true;
    }
    function legacyKindFromParts(head, size, tail) {
        if (!head || !ArrayBuffer.isView(head) || !Number.isFinite(size) || size < 302 || !tail || tail.length < 2) return null;
        if (tail[tail.length - 2] !== 0xff || tail[tail.length - 1] !== 0xff) return null;
        const u8 = new Uint8Array(head.buffer, head.byteOffset, Math.min(head.byteLength, size));
        if (hasWordPerfectMagic(u8)) return null;                    // a WordPerfect file is never named as AppleWorks: it reaches the legacy step by its magic (WAF F1, #839)
        const kinds = [];
        if (isAppleWorksWpHeader(u8)) kinds.push('awp');
        if (isAppleWorksSheetHeader(u8, size)) kinds.push('asp');
        if (isAppleWorksDbHeader(u8, size)) kinds.push('adb');
        return kinds.length === 1 ? kinds[0] : null;                 // two kinds at once: not decided, never guessed
    }
    function legacyKindByContent(bytes) {
        if (!bytes || !ArrayBuffer.isView(bytes)) return null;
        const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return legacyKindFromParts(u8.subarray(0, LEGACY_CONTENT_HEAD_BYTES), u8.length, u8.subarray(Math.max(0, u8.length - 2)));
    }
    /**
     * The page's step before routing a drop or a pick: each File whose extension the converter does not know (none, or a ProDOS suffix) and that is an
     * AppleWorks file by content (legacyKindByContent) comes back as a File named "<name>.<kind>" (same bytes, type and date), so every later step routes it by
     * name. Returns null when there is nothing to check (synchronously: no file with an unknown extension, every one already checked, or `enabled` false: the
     * release flag legacyFormats), else a Promise of the new array, in the same order, that never rejects (a file that cannot be read stays as it was).
     * `known(ext)` says whether an extension is supported. A file is read twice, by slices: its first 1,024 bytes and its last 2. A file checked once is not
     * checked again (so a caller may call this again on the result without looping).
     */
    const legacyContentChecked = typeof WeakSet === 'function' ? new WeakSet() : null;
    function legacyNamesByContent(files, known, enabled) {
        if (enabled === false || !legacyContentChecked || typeof known !== 'function' || !files) return null;
        const arr = Array.from(files);
        const unknownExt = (f) => { const n = String(f && f.name || ''); const dot = n.lastIndexOf('.'); return !known(dot > 0 ? n.slice(dot + 1).toLowerCase() : ''); };
        const todo = arr.filter((f) => f && typeof f.slice === 'function' && typeof f.size === 'number' && !legacyContentChecked.has(f) && unknownExt(f));
        if (todo.length === 0) return null;
        const bytesOf = (blob) => (typeof blob.arrayBuffer === 'function' ? blob.arrayBuffer() : new Response(blob).arrayBuffer()).then((b) => new Uint8Array(b));
        return Promise.all(arr.map((f) => {
            if (!todo.includes(f)) return f;
            legacyContentChecked.add(f);
            if (f.size < 302) return f;
            return Promise.all([bytesOf(f.slice(0, LEGACY_CONTENT_HEAD_BYTES)), bytesOf(f.slice(f.size - 2))]).then(([head, tail]) => {
                const kind = legacyKindFromParts(head, f.size, tail);
                if (!kind || typeof File !== 'function') return f;
                const named = new File([f], f.name + '.' + kind, { type: f.type, lastModified: f.lastModified });
                legacyContentChecked.add(named);
                return named;
            }).catch(() => f);
        }));
    }
    /** 'sheet' for the extensions whose legacy files are spreadsheets or databases (asp, adb), else 'text'. */
    function legacyKindOf(fileName) {
        const ext = sanitizeExtension(fileName);
        return ext === 'asp' || ext === 'adb' ? 'sheet' : 'text';
    }
    /** The coded refusal for a legacy bridge status (1 not supported, 2 password-protected, 3 parse failed); null for 0. */
    function legacyStatusError(status, kind) {
        if (status === 0) return null;
        if (status === 2) return passwordProtectedError('wordperfect');   // declined by design: no password can help (the same sentence as the header check)
        const key = status === 1 ? 'UNSUPPORTED' : 'PARSE_FAILED';
        const err = new Error((kind === 'sheet' ? LEGACY_TEXT_SHEET : LEGACY_TEXT)[key]);
        err.code = LEGACY_ERROR_CODES[key];
        return err;
    }
    function legacyUnavailableError(kind) {
        const err = new Error((kind === 'sheet' ? LEGACY_TEXT_SHEET : LEGACY_TEXT).UNAVAILABLE);
        err.code = LEGACY_ERROR_CODES.UNAVAILABLE;
        return err;
    }

    /**
     * FF-6 option C: the file names INIT's `legacyFiles` carries, from modules.json's top-level `legacy` entry. A packaged release has
     * ONLY content-hashed names (`legacy.<hash>.js`, `legacy.<hash>.wasm`, hashes in `legacy.files`, as for the soffice modules); the dev
     * tree (web/) has the plain ones. So: the hashed names when `files.js.hash` and `files.wasm.hash` are both there (hex, 8 or more
     * characters), else the plain names of the entry's own paths. null when the entry has no js/wasm path (the worker keeps its defaults).
     * The stem is the path's own base name (legacy), never a literal. Names only, never a path.
     */
    function legacyModuleFiles(entry) {
        if (!entry || typeof entry.js !== 'string' || typeof entry.wasm !== 'string' || !entry.js || !entry.wasm) return null;
        const base = (p) => String(p).split('/').pop();
        const stemOf = (p) => { const b = base(p), d = b.lastIndexOf('.'); return d > 0 ? b.slice(0, d) : b; };
        const hashOf = (t) => { const h = entry.files && entry.files[t] && entry.files[t].hash; return typeof h === 'string' && /^[0-9a-f]{8,64}$/.test(h) ? h : null; };
        const hj = hashOf('js'), hw = hashOf('wasm');
        if (hj && hw) return { js: `${stemOf(entry.js)}.${hj}.js`, wasm: `${stemOf(entry.wasm)}.${hw}.wasm` };
        return { js: base(entry.js), wasm: base(entry.wasm) };
    }

    /** FEAT-42: the Markdown module's file name from modules.json's top-level `markdown` entry (content-hashed in a release: markdown.<hash>.wasm; the dev tree: markdown.wasm). Null when absent or malformed. */
    function markdownModuleFile(entry) {
        if (!entry || typeof entry.wasm !== 'string' || !entry.wasm) return null;
        const b = String(entry.wasm).split('/').pop();
        const d = b.lastIndexOf('.');
        const stem = d > 0 ? b.slice(0, d) : b;
        const h = entry.files && entry.files.wasm && entry.files.wasm.hash;
        const name = (typeof h === 'string' && /^[0-9a-f]{8,64}$/.test(h)) ? `${stem}.${h}.wasm` : b;
        return /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.wasm$/.test(name) ? name : null;
    }

    async function detectEncryption(bytes) {
        try {
            const u8 = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes) : null;
            if (!u8 || u8.length < 8) return { encrypted: false, kind: null };
            if (CFB_MAGIC.every((b, i) => u8[i] === b)) {
                const cfb = cfbOpen(u8);
                const names = new Set(cfbRootEntries(cfb).filter((e) => e.type === 2).map((e) => e.name));
                if (names.has('EncryptionInfo') && names.has('EncryptedPackage')) return { encrypted: true, kind: 'ooxml' };
                return await legacyEncryption(cfb);
            }
            if (u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 3 || u8[2] === 5) && (u8[3] === 4 || u8[3] === 6)) {
                const manifest = zipDirectory(u8).get('meta-inf/manifest.xml');
                if (!manifest) return { encrypted: false, kind: 'zip' };
                const encrypted = odfEncryptedParts(await zipEntryText(u8, manifest));
                const parts = ODF_DOCUMENT_PARTS.filter((p) => encrypted.has(p));
                if (!parts.length) return { encrypted: false, kind: 'odf' };
                // AES (CBC or GCM, the modern schemes) is read since FEAT-08 (the OpenSSL service stands in
                // for NSS); the kind stays 'odf-aes' so a host can tell the schemes apart. Blowfish (the
                // legacy OpenOffice scheme) is 'odf'.
                return parts.some((p) => /aes/i.test(encrypted.get(p)))
                    ? { encrypted: true, kind: 'odf-aes' } : { encrypted: true, kind: 'odf' };
            }
            if (indexOfBytes(u8, asciiBytes('%PDF-'), 0, 1024) >= 0) {
                const n = PDF_ENCRYPT_SCAN_BYTES;
                const windows = u8.length <= 2 * n ? [u8] : [u8.subarray(0, n), u8.subarray(u8.length - n)];
                const found = windows.some((w) => /\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(latin1(w)));
                if (found) return { encrypted: true, kind: 'pdf-maybe-open' };
                // No trailer and no startxref anywhere it looked: a truncated or damaged PDF,
                // whose /Encrypt (if any) is in the part that is missing. Unknown, not "plain"
                // (the owner's TRN-PDF fixtures). The engine still gets it.
                const tail = latin1(windows[windows.length - 1]);
                if (!/\bstartxref\b/.test(tail) && !/\btrailer\b/.test(tail)) return { encrypted: null, kind: 'pdf-unreadable' };
                return { encrypted: false, kind: 'pdf' };
            }
            // FF-6 step 2: a WordPerfect file (magic 0xFF 'W' 'P' 'C') whose header carries a non-zero encryption key (the 16-bit field at
            // offset 12, libwpd's WPX_HEADER_ENCRYPTION_OFFSET). The engine's WordPerfect filter would ask for a password with a dialog it cannot
            // build here, so it declines such a file (engine patch legacy-writer-import-filters); this refuses it first, with a readable sentence.
            // Files from before the WPC header (WordPerfect 4.2 and earlier) are not recognised here; the engine refuses them with its ordinary message.
            if (isWordPerfectEncrypted(u8)) return { encrypted: true, kind: 'wordperfect' };
            return { encrypted: false, kind: null };
        } catch (err) {
            // A ZIP entry flagged encrypted (traditional PKWARE encryption on the manifest itself).
            if (err && err.encrypted) return { encrypted: true, kind: 'zip-encrypted' };
            return { encrypted: null, kind: 'unreadable' };
        }
    }

    /**
     * detectEncryption for a Blob/File without reading more than it needs: a PDF
     * is read as its first and last PDF_ENCRYPT_SCAN_BYTES, ZIP and CFB whole
     * (their directories can be anywhere), anything else not past its magic.
     */
    async function detectEncryptionOfBlob(blob) {
        try {
            const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
            const isCfb = head.length >= 8 && CFB_MAGIC.every((b, i) => head[i] === b);
            const isZip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b;
            if (isCfb || isZip) return await detectEncryption(new Uint8Array(await blob.arrayBuffer()));
            if (isWordPerfectEncrypted(head)) return { encrypted: true, kind: 'wordperfect' };
            if (indexOfBytes(head, asciiBytes('%PDF-'), 0, 1024) < 0) return { encrypted: false, kind: null };
            const n = PDF_ENCRYPT_SCAN_BYTES;
            if (blob.size <= 2 * n) return await detectEncryption(new Uint8Array(await blob.arrayBuffer()));
            const first = new Uint8Array(await blob.slice(0, n).arrayBuffer());
            const last = new Uint8Array(await blob.slice(blob.size - n).arrayBuffer());
            const joined = new Uint8Array(2 * n);
            joined.set(first, 0); joined.set(last, n);
            return await detectEncryption(joined);
        } catch (err) {
            return { encrypted: null, kind: 'unreadable' };
        }
    }

    /**
     * The error for a protected input the engine cannot open yet (§3.1). Its
     * message is the approved copy; `code` lets the UI and the MCP tell it from
     * a conversion failure.
     */
    function passwordProtectedError(kind) {
        if (UNSUPPORTED_ENCRYPTION_KINDS.includes(kind)) {
            // §3.2's copy for PASSWORD_UNSUPPORTED: no password can help, now or later.
            const err = new Error("This kind of password-protected file can't be opened here. Open it in the app " +
                'that made it and save a copy without a password, then drop that copy here.');
            err.code = PASSWORD_ERROR_CODES.PASSWORD_UNSUPPORTED;
            return err;
        }
        const err = new Error("This file is password-protected. The converter can't open password-protected files yet. " +
            'Open it in the app that made it, save a copy without a password, and drop that copy here.');
        err.code = PASSWORD_PROTECTED;
        return err;
    }

    /**
     * Encryption this build can never read, password or not: modern ODF (AES-256-CBC and
     * AES-256-GCM). The WASM engine is built without NSS, which LibreOffice's ODF package
     * crypto needs (module, 2026-10-26). Blowfish ODF is read. Reported as
     * PASSWORD_UNSUPPORTED, never as "a password is needed".
     */
    // FEAT-08: 'odf-aes' is read now (the engine has the OpenSSL service). 'wordperfect' (FF-6 step 2): the engine declines an encrypted WordPerfect
    // file by design (its filter needs a dialog; password-protected input is not offered for it), so no password can help, with the website's
    // password flag on or off: it is never a PASSWORD_REQUIRED prompt, and the two surfaces give the same PASSWORD_UNSUPPORTED sentence.
    const UNSUPPORTED_ENCRYPTION_KINDS = Object.freeze(['wordperfect']);

    /**
     * FG-021 step 4 (brief approved 2026-10-31, "What opens"): the detected kinds the engine
     * opens with a password, so the website asks for one. Measured on builds #1 and #2:
     * DOCX/XLSX/PPTX (ooxml), XLS RC4 and CryptoAPI 128-bit (xls), Blowfish ODF (odf), AES ODF (odf-aes, FEAT-08).
     * NOT here: 'doc' (Word 97 and CryptoAPI DOC fail on every password until build #3; add it
     * only when build #3 measures it), 'ppt' (fails, cause unknown), 'zip-encrypted' ('odf-aes'
     * is listed since FEAT-08: the engine has the OpenSSL service), and PDFs, whose open password the engine never asks for (they are
     * 'pdf-maybe-open' and get pdfNeedsPasswordError() if they fail). A kind not listed keeps
     * the "can't be opened here" message.
     */
    const PASSWORD_PROMPT_KINDS = Object.freeze(['ooxml', 'xls', 'odf', 'odf-aes']);

    /**
     * The website's text for each password outcome (brief, Messages). The UI shows these;
     * none ever contains a password.
     */
    const PASSWORD_UI_TEXT = Object.freeze({
        prompt: 'This file is password-protected. Enter its password to convert it. The password stays on this device and is forgotten when the conversion ends.',
        wrong: "That password didn't open the file. Check it (passwords are case-sensitive) and try again.",
        unsupported: "This kind of password-protected file can't be opened here. Open it in the app that made it and save a copy without a password, then drop that copy here.",
        // ENCRYPTION_REFUSED (#655): the file's own encryption settings are refused; final, no re-prompt.
        refused: "This file's encryption settings can't be opened here, so no password will open it. Open it in the app that made it and save a copy without a password, then drop that copy here.",
        pdfNeedsPassword: "This PDF needs a password, and password-protected PDFs can't be opened here yet. Open it in the app that made it and save a copy without a password, then drop that copy here.",
        protectionFailed: "The converted file couldn't be protected with your password, so it wasn't saved. Nothing was downloaded.",
        protectedOk: 'Protected with your password.',
        notReusable: "This password can't be reused for the converted file. Choose a new password or no password.",
        noPasswordOutput: 'Convert without a password',
        restrictionsDropped: "This PDF's restrictions on printing or copying weren't carried over to the converted file.",
    });

    /**
     * FG-021 step 4, with the website's password handling ON: the error for a detected
     * protected file and no password. A kind the engine opens asks for the password
     * (PASSWORD_REQUIRED, which the UI answers with the prompt); any other kind is
     * PASSWORD_UNSUPPORTED with the "can't be opened here" copy. `passwordKind` says which.
     */
    function passwordRequiredError(kind) {
        const promptable = PASSWORD_PROMPT_KINDS.includes(kind);
        const err = new Error(promptable ? PASSWORD_UI_TEXT.prompt : PASSWORD_UI_TEXT.unsupported);
        err.code = promptable ? PASSWORD_ERROR_CODES.PASSWORD_REQUIRED : PASSWORD_ERROR_CODES.PASSWORD_UNSUPPORTED;
        err.passwordKind = kind;
        return err;
    }

    /**
     * FG-021 step 4: a PDF with an /Encrypt dictionary that the engine could not open. With
     * password handling on, it is reported as needing a password (never "conversion failed").
     * The engine does not ask for PDF open passwords yet (brief), so it is PASSWORD_UNSUPPORTED.
     */
    /**
     * Whether an error is the engine failing to LOAD the input (the bridge's LOAD_FAILED
     * tag, carried in the worker's CONVERT_ERROR text). FG-021 step 4 (WAF review M2): only
     * this, for a PDF with encryption settings, becomes "This PDF needs a password"; a
     * timeout, stall, memory trap or export failure keeps its own message.
     */
    function isEngineLoadFailure(err) {
        return !!(err && typeof err.message === 'string' && /(^|[\s(])LOAD_FAILED:/.test(err.message));
    }

    function pdfNeedsPasswordError() {
        const err = new Error(PASSWORD_UI_TEXT.pdfNeedsPassword);
        err.code = PASSWORD_ERROR_CODES.PASSWORD_UNSUPPORTED;
        err.passwordKind = 'pdf';
        err.pdfNeedsPassword = true;
        return err;
    }

    // ---- FG-021: passwords (plans/fg-021-bug-36-password-and-calc-notes.md §2, §6) ----
    //
    // Passwords never travel inside `options`: the driver sends them in CONVERT's own
    // `secrets` field, added only at postMessage, so they never reach ConversionState,
    // window events, privacy_stats, the queue summary or a log line. Every addition
    // here is optional and additive; CONTRACT_VERSION stays 3.

    /**
     * What this release's engine can do with passwords. EMPTY until the bridge
     * supports them (set_conversion_secrets): a caller that can meet an older
     * engine must check it before sending `secrets`, because an engine without
     * support refuses them (it never silently converts without them).
     * Values once supported: 'input-password', 'output-protection',
     * 'calc-cell-comments', and (FF-7) 'csv-long-values': csv_fast_path.js applies options.csv.longValues
     * ('auto' | 'wrap' | 'nowrap') and options.csv.minFontPt. That one is a JavaScript feature of the
     * release, not a bridge function: a host feature-detects it here before sending those options.
     * 'pdf-hidden-text' (FEAT-27, owner 14 Dec 2026): a PDF input reports text hidden under shapes (the warning). The engine can also
     * remove it (options.pdfImport.dropHiddenText): nothing here sends that option while the release flag hiddenTextRemoval is off.
     */
    const FEATURES = Object.freeze(['input-password', 'output-protection', 'calc-cell-comments', 'odf-aes', 'csv-long-values', 'pdf-hidden-text']);

    /**
     * BUG-46 / BUG-47: this release's engine APPLIES a sheet selection (`options.sheetIndex`) and a
     * page-range print area (`options.printArea` / `options.pageRange`, e.g. "2" or "1-3") when the target
     * is PDF. Releases before the fix accepted both and silently exported the whole workbook; a caller that
     * must not return a wrong answer checks this before offering the options (the property is ABSENT on those
     * releases: `ConversionProtocol.CALC_PDF_SELECTION === true`). `sheetIndex` -1 still means every sheet, and
     * cell-range print areas ("A1:C10") worked before and are unchanged. Kept apart from FEATURES, which stays
     * the password capabilities list. Additive; CONTRACT_VERSION is unchanged.
     */
    const CALC_PDF_SELECTION = true;

    /** CONVERT_ERROR `code` values for password conversions (§2). Never retried. */
    const PASSWORD_ERROR_CODES = Object.freeze({
        PASSWORD_REQUIRED: 'PASSWORD_REQUIRED',
        PASSWORD_WRONG: 'PASSWORD_WRONG',
        PASSWORD_UNSUPPORTED: 'PASSWORD_UNSUPPORTED',
        // The file's own encryption settings are refused (#655); final, never a re-prompt.
        ENCRYPTION_REFUSED: 'ENCRYPTION_REFUSED',
        OUTPUT_PROTECTION_UNSUPPORTED: 'OUTPUT_PROTECTION_UNSUPPORTED',
        OUTPUT_PROTECTION_FAILED: 'OUTPUT_PROTECTION_FAILED',
    });

    /**
     * Targets whose output can be password-protected (§2). RTF/TXT/CSV/HTML have no
     * encryption. ODF (odt/ods/odp) is protectable since FEAT-08 (the engine writes ODF's
     * AES encryption through the OpenSSL service registered as the NSSInitializer);
     * Blowfish is not offered as output (it is obsolete and weak).
     */
    const OUTPUT_PROTECTABLE = Object.freeze(['pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp']);

    /**
     * Substrings doc_saveAs cuts out of the WHOLE options string by indexOf before
     * it decides whether the rest is JSON (init.cxx:3754-3794), so a password
     * containing one would be corrupted, in every format, PDF included (§4.3).
     */
    const RESERVED_PASSWORD_TOKENS = Object.freeze([
        'PASSWORDEND', 'PASSWORDTOMODIFYEND', 'WATERMARKEND', 'FULLSHEETPREVEND', 'PDFVEREND',
        ',Watermark=', ',FullSheetPreview=', ',Password=', ',PasswordToModify=', ',PDFVer=',
    ]);

    /**
     * Output passwords (open, permission): the PDF 2.0 limit after SASLprep, for every
     * format (§2). The INPUT password may be longer, up to the bridge's 1024 bytes, so
     * real files with long passwords open (module, 2026-10-26; flagged for the WAF).
     */
    const MAX_PASSWORD_UTF8_BYTES = 127;
    const MAX_INPUT_PASSWORD_UTF8_BYTES = 1024;

    const PDF_PRINTING = Object.freeze(['none', 'low', 'high']);
    const PDF_CHANGES = Object.freeze(['none', 'any']);

    /** One password field's problem, or null. The message never contains the password. */
    function passwordProblem(pw, { input = false } = {}) {
        if (typeof pw !== 'string' || pw.length === 0) return 'must be a non-empty string';
        if (pw.indexOf('\u0000') >= 0) return 'must not contain NUL';
        const max = input ? MAX_INPUT_PASSWORD_UTF8_BYTES : MAX_PASSWORD_UTF8_BYTES;
        if (new TextEncoder().encode(pw).length > max) {
            return `must be at most ${max} UTF-8 bytes`;
        }
        // The input password never enters the saveAs options string, so the reserved
        // tokens (§4.3) bind the OUTPUT passwords only.
        if (!input && RESERVED_PASSWORD_TOKENS.some((t) => pw.indexOf(t) >= 0)) {
            return 'contains a reserved word (e.g. PASSWORDEND) the engine cannot accept';
        }
        return null;
    }

    /**
     * Check CONVERT's `secrets` field (§2). Absent or null is fine (no password).
     * Shape: { inputPassword?, outputProtection?: { openPassword, permissions?:
     * { permissionPassword, printing?, changes?, copying? } } }. Unknown keys are
     * refused, so a misspelt field is never silently dropped. Messages name the
     * field, never its value.
     *
     * @param {*} secrets
     * @param {string} targetFormat
     * @returns {{ok: true} | {ok: false, code: string, field: string, message: string}}
     */
    function validateConversionSecrets(secrets, targetFormat) {
        const bad = (field, why, code = 'INVALID_SETTINGS') => ({ ok: false, code, field, message: `${field} ${why}` });
        if (secrets === undefined || secrets === null) return { ok: true };
        const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
        const onlyKeys = (o, keys, where) => {
            const extra = Object.keys(o).filter((k) => !keys.includes(k));
            return extra.length ? bad(where, 'has unknown field(s): ' + extra.join(', ')) : null;
        };
        if (!isObj(secrets)) return bad('secrets', 'must be an object');
        let r = onlyKeys(secrets, ['inputPassword', 'outputProtection'], 'secrets');
        if (r) return r;
        if (secrets.inputPassword !== undefined) {
            const why = passwordProblem(secrets.inputPassword, { input: true });
            if (why) return bad('secrets.inputPassword', why);
        }
        const op = secrets.outputProtection;
        if (op !== undefined) {
            if (!isObj(op)) return bad('secrets.outputProtection', 'must be an object');
            r = onlyKeys(op, ['openPassword', 'permissions'], 'secrets.outputProtection');
            if (r) return r;
            const why = passwordProblem(op.openPassword);
            if (why) return bad('secrets.outputProtection.openPassword', why);
            const target = String(targetFormat || '').toLowerCase();
            if (!OUTPUT_PROTECTABLE.includes(target)) {
                return bad('secrets.outputProtection', `is not available for .${target} output (no encryption in that format)`,
                    PASSWORD_ERROR_CODES.OUTPUT_PROTECTION_UNSUPPORTED);
            }
            if (op.permissions !== undefined) {
                const pm = op.permissions;
                const f = 'secrets.outputProtection.permissions';
                if (!isObj(pm)) return bad(f, 'must be an object');
                r = onlyKeys(pm, ['permissionPassword', 'printing', 'changes', 'copying'], f);
                if (r) return r;
                if (target !== 'pdf') {
                    return bad(f, 'are available for PDF output only', PASSWORD_ERROR_CODES.OUTPUT_PROTECTION_UNSUPPORTED);
                }
                const pwhy = passwordProblem(pm.permissionPassword);
                if (pwhy) return bad(f + '.permissionPassword', pwhy);
                if (pm.permissionPassword === op.openPassword) return bad(f + '.permissionPassword', 'must differ from openPassword');
                if (pm.printing !== undefined && !PDF_PRINTING.includes(pm.printing)) return bad(f + '.printing', 'must be one of ' + PDF_PRINTING.join('|'));
                if (pm.changes !== undefined && !PDF_CHANGES.includes(pm.changes)) return bad(f + '.changes', 'must be one of ' + PDF_CHANGES.join('|'));
                if (pm.copying !== undefined && typeof pm.copying !== 'boolean') return bad(f + '.copying', 'must be a boolean');
            }
        }
        return { ok: true };
    }

    /** True when a (valid) `secrets` value carries any password. */
    function hasConversionSecrets(secrets) {
        return !!(secrets && (secrets.inputPassword !== undefined || secrets.outputProtection !== undefined));
    }

    /**
     * A copy of conversion options safe to log (§4.5, WAF 5). Passwords are not
     * supposed to be in `options` at all; this is defence in depth: any key named
     * like a password, or `secrets`, is replaced by "<set>" / "<not set>", at any
     * depth. The input is not modified.
     */
    function redactConversionOptions(options) {
        const SECRET_KEY = /password|passphrase|secret/i;
        const walk = (v, depth) => {
            if (v === null || typeof v !== 'object' || depth > 6) return v;
            if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
            if (ArrayBuffer.isView(v) || Object.prototype.toString.call(v) === '[object ArrayBuffer]') return v;
            const out = {};
            for (const k of Object.keys(v)) {
                out[k] = SECRET_KEY.test(k)
                    ? (v[k] === undefined || v[k] === null || v[k] === '' ? '<not set>' : '<set>')
                    : walk(v[k], depth + 1);
            }
            return out;
        };
        return walk(options, 0);
    }

    // The worker pins both settings before main(): the paper through a file
    // (conversion_worker.js writeDefaultPaperPin, read by the engine in
    // PaperInfo::getSystemDefaultPaper) and the format locale through `LANG`
    // (toPosixLocale). enginePaperForLocales above still records what the
    // engine would do unaided, which is why the paper pin is needed at all.

    // ------------------------------------------------------------------
    // B1 — the CDN answers an over-limit engine/font request with 429 (+
    // Retry-After, seconds), which means "stop asking": every retry is one more
    // request. 403 is deliberately NOT included: with S3 origin access control a
    // file missing from a release is also a 403, and telling the user "busy, come
    // back later" for a broken release would be a silent misdiagnosis. A 403 keeps
    // the ordinary failure path and its ordinary error. One definition, used by the
    // driver (main thread), the worker, the font resolver and the CSV fast path.
    //
    // OWNER RULE: the user-facing text must not describe the mechanism. It never
    // names rate limits, firewalls, blocking, request counts or addresses; it
    // says the download server is busy and when to come back.
    // ------------------------------------------------------------------

    const RATE_LIMITED = 'RATE_LIMITED';
    const RETRY_AFTER_DEFAULT_SEC = 300;
    const RETRY_AFTER_MIN_SEC = 30;
    const RETRY_AFTER_MAX_SEC = 3600;

    /** @returns {boolean} true for the status the CDN uses to say "stop asking" (429 only). */
    function isRateLimitStatus(status) {
        return status === 429;
    }

    function clampRetryAfter(sec) {
        if (typeof sec !== 'number' || !isFinite(sec)) return RETRY_AFTER_DEFAULT_SEC;
        return Math.min(RETRY_AFTER_MAX_SEC, Math.max(RETRY_AFTER_MIN_SEC, Math.ceil(sec)));
    }

    /**
     * Parse a Retry-After header value (RFC 9110 §10.2.3: delta-seconds or an
     * HTTP-date) into whole seconds from `nowMs`, clamped to [30, 3600].
     * Absent or unparseable -> 300.
     *
     * Only a string containing a letter is tried as a date: every HTTP-date form
     * names its month, and `Date.parse('120.5')` would otherwise read a bare
     * number as a year and produce a nonsense wait.
     * @param {string|null|undefined} headerValue
     * @param {number} [nowMs] defaults to Date.now()
     * @returns {number}
     */
    function parseRetryAfter(headerValue, nowMs) {
        if (headerValue == null) return RETRY_AFTER_DEFAULT_SEC;
        const v = String(headerValue).trim();
        if (!v) return RETRY_AFTER_DEFAULT_SEC;
        if (/^\d+$/.test(v)) return clampRetryAfter(parseInt(v, 10));
        if (!/[A-Za-z]/.test(v)) return RETRY_AFTER_DEFAULT_SEC;
        const when = Date.parse(v);
        if (!isFinite(when)) return RETRY_AFTER_DEFAULT_SEC;
        const now = (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs : Date.now();
        return clampRetryAfter((when - now) / 1000);
    }

    /**
     * The one user-facing message. Minutes are rounded up, at least 1.
     * @param {number} retryAfterSec
     * @returns {string}
     */
    function rateLimitedMessage(retryAfterSec) {
        const minutes = Math.max(1, Math.ceil(clampRetryAfter(retryAfterSec) / 60));
        return 'The download server is busy right now. ' +
            `Please try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`;
    }

    /**
     * @param {number} retryAfterSec
     * @returns {Error} with code 'RATE_LIMITED' and retryAfterSec (clamped)
     */
    function rateLimitedError(retryAfterSec) {
        const sec = clampRetryAfter(retryAfterSec);
        const err = new Error(rateLimitedMessage(sec));
        err.code = RATE_LIMITED;
        err.retryAfterSec = sec;
        return err;
    }

    // ------------------------------------------------------------------
    // BUG-107: a startup or conversion fetch that STALLS (a proxy or a flaky link that accepts the request and then sends nothing) used to hang the
    // converter for good: nothing had a timeout, so the page sat at "Starting..." / "Loading documents..." with no message (measured 12 minutes).
    // `stallFetch` is a STALL (inactivity) timeout, never a total-time cap: it gives up on an attempt only when no byte (and no header) has arrived for
    // `stallMs`, so a slow link that keeps making progress on the 5 MB data file still finishes. A stall, a network error and a 5xx/408 are retried
    // with a backoff (`FETCH_RETRY_BACKOFF_MS`, two retries); a 429 (B1: "stop asking"), a 403 (the engine key) and every other 4xx are NOT retried and come
    // back untouched for the caller's own handling. What is retried is the SAME request, so whatever integrity check the caller makes on the bytes (the
    // engine's hash, the key header) runs on every attempt's result exactly as before; nothing is cache-busted and nothing is skipped.
    // After the last attempt a 5xx response is RETURNED (callers already turn a !ok into their own error) and a stall or network error THROWS
    // `loadStalledError` (code LOAD_STALLED, one plain sentence for the user).
    // ------------------------------------------------------------------
    const LOAD_STALLED = 'LOAD_STALLED';
    const FETCH_STALL_MS = 30000;
    const FETCH_RETRY_BACKOFF_MS = [1000, 3000];
    // A local copy (localhost / 127.0.0.1, never decided from a URL) may shorten it before the page loads: `window.__loadStallMs`, 200 to 120000 (the gate does).
    let loadStallMs = FETCH_STALL_MS;
    try {
        const g = typeof globalThis !== 'undefined' ? globalThis.__loadStallMs : undefined;
        const host = typeof location !== 'undefined' && location ? location.hostname : '';
        if (Number.isInteger(g) && g >= 200 && g <= 120000 && (host === 'localhost' || host === '127.0.0.1')) loadStallMs = g;
    } catch (e) { /* keep 30 s */ }
    // what stallFetch uses when the caller names none; a test shortens it with setLoadStallMs (200 to 120000, else ignored)
    function setLoadStallMs(ms) { if (Number.isInteger(ms) && ms >= 200 && ms <= 120000) loadStallMs = ms; return loadStallMs; }
    function getLoadStallMs() { return loadStallMs; }
    const USER_TEXT_LOAD_STALLED = "The converter couldn't finish loading. Check your connection and try again.";

    function loadStalledError(what, reason, cause, alreadyRetried) {
        const err = new Error(USER_TEXT_LOAD_STALLED);
        err.code = LOAD_STALLED;
        err.userMessage = USER_TEXT_LOAD_STALLED;
        err.reason = reason || 'stalled';
        err.what = String(what || '').slice(0, 120);
        err.alreadyRetried = alreadyRetried !== false;   // stallFetch's own error: its retries are used up (only a worker's XHR watchdog says false)
        if (cause) err.cause = cause;
        return err;
    }
    function isLoadStalledError(err) { return !!err && typeof err === 'object' && err.code === LOAD_STALLED; }

    // BUG-50: an engine file whose bytes are not the ones the release's modules.json names (SHA-256 and size). Fail closed: the bytes are never run, never cached.
    // A plain network failure is NOT this (that is LOAD_STALLED, retried, with Try again). The sentence is a proposal until the owner/orch approve it.
    const ENGINE_FILE_MISMATCH = 'ENGINE_FILE_MISMATCH';
    const USER_TEXT_ENGINE_FILE_MISMATCH = "The converter's engine file didn't pass its integrity check, so it wasn't run. Reload the page to try again.";
    function engineFileMismatchError(what, reason) {
        const err = new Error(USER_TEXT_ENGINE_FILE_MISMATCH);
        err.code = ENGINE_FILE_MISMATCH;
        err.userMessage = USER_TEXT_ENGINE_FILE_MISMATCH;
        err.reason = reason || 'sha256';   // 'sha256' | 'size' | 'unchecked' (a data request the XHR gate could not check) | 'no-digest' (a release whose modules.json names a file but gives no digest)
        err.what = String(what || '').slice(0, 120);
        return err;
    }
    function isEngineFileMismatchError(err) { return !!err && typeof err === 'object' && err.code === ENGINE_FILE_MISMATCH; }
    /** The full SHA-256 and size modules.json names for one file of a module (files[kind] = {hash, size, sha256}); null = nothing named (a dev tree). */
    function engineFileDigest(moduleConfig, kind) {
        const f = moduleConfig && moduleConfig.files && moduleConfig.files[kind];
        if (!f || !f.hash) return null;
        return { sha256: typeof f.sha256 === 'string' ? f.sha256.toLowerCase() : '', size: Number.isInteger(f.size) ? f.size : null };
    }
    /** @returns {Promise<'ok'|'sha256'|'size'|'no-digest'>} whether the bytes are the file modules.json names. */
    async function verifyEngineBytes(buffer, digest) {
        if (!digest || !/^[0-9a-f]{64}$/.test(digest.sha256)) return 'no-digest';
        const len = buffer && typeof buffer.byteLength === 'number' ? buffer.byteLength : -1;
        if (digest.size !== null && len !== digest.size) return 'size';
        const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
        let hex = '';
        for (let i = 0; i < sum.length; i++) hex += sum[i].toString(16).padStart(2, '0');
        return hex === digest.sha256 ? 'ok' : 'sha256';
    }
    /** The statuses the file packager's own onload accepts (200, 304, 206, or 0 with a body); anything else is its error path, left as it is. */
    function isEngineDataStatus(status, response) { return status === 200 || status === 304 || status === 206 || (status === 0 && !!response); }
    function isRetryableFetchStatus(status) { return status === 408 || (status >= 500 && status <= 599); }

    /**
     * Read a response body ('json' | 'text' | 'arrayBuffer'); a body that stalled after its first bytes (see stallFetch) rejects with the LOAD_STALLED error,
     * not the browser's generic "Failed to fetch". Any other failure is unchanged.
     */
    async function readBody(response, kind, onProgress) {
        try {
            // BUG-123: with a callback, an arrayBuffer is read chunk by chunk so the page can show the real amount received. The same
            // bytes, in the same order, as response.arrayBuffer(); a host with no body stream (or no callback) takes the old line.
            if (kind === 'arrayBuffer' && typeof onProgress === 'function' && response && response.body && typeof response.body.getReader === 'function') {
                const reader = response.body.getReader();
                const chunks = [];
                let loaded = 0;
                for (;;) {
                    const r = await reader.read();
                    if (r.done) break;
                    chunks.push(r.value);
                    loaded += r.value.byteLength;
                    try { onProgress(loaded); } catch (e) { /* a progress hook never breaks a load */ }
                }
                const out = new Uint8Array(loaded);
                let at = 0;
                for (const c of chunks) { out.set(c, at); at += c.byteLength; }
                return out.buffer;
            }
            return await response[kind]();
        } catch (e) { throw (response && response.loadStallError) || e; }
    }

    /**
     * The body is NOT buffered (WAF N2): a successful response comes back as a Response whose body is a pass-through stream over the original one
     * (same status, statusText, headers and content-type, so `WebAssembly.instantiateStreaming` still works and nothing is held twice in memory). The stall
     * clock runs only while a read is waiting for the network (never while the consumer is slow), so each chunk restarts it. Retries are possible only
     * BEFORE THE FIRST BYTE (no answer, a network error, a 5xx, or a body that stays silent after its headers); once bytes have been handed on, a stall
     * errors the stream with LOAD_STALLED (and calls opts.onStreamError, which the worker uses to tell the driver at once).
     * The caller's init.signal is linked to the internal AbortController (WAF N1): aborting it aborts the request and the stream, never retried.
     * @param {Function} fetchFn   a fetch-compatible function (the caller passes the real one)
     * @param {*} input            URL, string or Request, as for fetch
     * @param {Object} [init]      fetch init (a GET)
     * @param {Object} [opts]      { stallMs, retries, backoffMs[], sleep(ms), what, onAttempt(n, why), onStreamError(err) }
     * @returns {Promise<Response>}
     */
    async function stallFetch(fetchFn, input, init, opts) {
        opts = opts || {};
        const stallMs = Number.isFinite(opts.stallMs) && opts.stallMs > 0 ? opts.stallMs : loadStallMs;
        const backoff = Array.isArray(opts.backoffMs) && opts.backoffMs.length ? opts.backoffMs : FETCH_RETRY_BACKOFF_MS;
        const retries = Number.isInteger(opts.retries) && opts.retries >= 0 ? opts.retries : backoff.length;
        const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
        const what = opts.what || (typeof input === 'string' ? input : (input && input.url) || '');
        const callerSignal = init && init.signal;
        let last = null;   // { response } | { error }
        for (let attempt = 0; attempt <= retries; attempt++) {
            if (attempt > 0) {
                if (typeof opts.onAttempt === 'function') { try { opts.onAttempt(attempt + 1, last && last.error ? 'error' : 'status'); } catch (e) { /* a hook never breaks a load */ } }
                await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)]);
            }
            if (callerSignal && callerSignal.aborted) throw (callerSignal.reason || new Error('Aborted'));
            const ctl = typeof AbortController === 'function' ? new AbortController() : null;
            let unlink = () => {};
            if (ctl && callerSignal && typeof callerSignal.addEventListener === 'function') {   // N1
                const onAbort = () => { try { ctl.abort(callerSignal.reason); } catch (e) { /* settled */ } };
                callerSignal.addEventListener('abort', onAbort, { once: true });
                unlink = () => callerSignal.removeEventListener('abort', onAbort);
            }
            // a promise raced against the stall clock: the stall verdict first, then the abort (whose rejection must not read as a network error)
            const withStall = (promise) => new Promise((resolve, reject) => {
                const t = setTimeout(() => { reject(loadStalledError(what, 'stalled')); try { if (ctl) ctl.abort(); } catch (e) { /* settled */ } }, stallMs);
                promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
            });
            let handedOver = false;   // the body stream owns the request from the first byte on
            try {
                const reqInit = Object.assign({}, init || {}, ctl ? { signal: ctl.signal } : {});
                const response = await withStall(fetchFn(input, reqInit));
                if (!response || typeof response.status !== 'number') return response;   // not a Response we can watch: returned as it came
                if (!response.ok) {
                    if (!isRetryableFetchStatus(response.status)) return response;   // 429, 403, 404...: the caller's own handling
                    last = { response };
                    try { if (response.body && typeof response.body.cancel === 'function') response.body.cancel().catch(() => {}); } catch (e) { /* ignore */ }
                    continue;
                }
                const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
                if (!reader || typeof ReadableStream !== 'function') return response;   // nothing to watch inside the body (a host without streams): as before
                let first = await withStall(reader.read());   // before the first byte a stall is still retried
                handedOver = true;
                // The stream's error hook: records the error for `readBody` (Chromium hands a body consumer a generic TypeError for an errored stream, so
                // the LOAD_STALLED error is kept on the Response) and calls the caller's own hook. A const, never a reassigned `opts` read through a closure (WAF N5).
                let stallErr = null;
                const callerHook = typeof opts.onStreamError === 'function' ? opts.onStreamError : null;
                const onStreamError = (e) => { stallErr = e; if (callerHook) callerHook(e); };
                const stream = new ReadableStream({
                    async pull(controller) {
                        try {
                            let r;
                            if (first) { r = first; first = null; } else r = await withStall(reader.read());
                            if (r.done) { unlink(); controller.close(); return; }
                            controller.enqueue(r.value);
                        } catch (e) {
                            unlink();
                            const err = (callerSignal && callerSignal.aborted) || isLoadStalledError(e) ? e : loadStalledError(what, 'network', e);
                            if (isLoadStalledError(err)) { try { onStreamError(err); } catch (x) { /* a hook never breaks a load */ } }
                            controller.error(err);
                        }
                    },
                    cancel(reason) {
                        unlink();
                        try { if (ctl) ctl.abort(); } catch (e) { /* settled */ }
                        return reader.cancel(reason).catch(() => {});
                    },
                });
                const out = new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
                try { Object.defineProperty(out, 'url', { value: response.url }); } catch (e) { /* the read-only url is only informative */ }
                try { Object.defineProperty(out, 'loadStallError', { get: () => stallErr }); } catch (e) { /* a frozen Response: the caller sees the TypeError */ }
                return out;
            } catch (e) {
                if (callerSignal && callerSignal.aborted) throw e;
                last = { error: isLoadStalledError(e) ? e : loadStalledError(what, 'network', e) };
            } finally {
                if (!handedOver) unlink();
            }
        }
        if (last && last.response) return last.response;
        throw last.error;
    }

    // ------------------------------------------------------------------
    // BUG-63: the browser baseline. The engine is built with WebAssembly SIMD
    // (-msimd128) and native WebAssembly exceptions (-fwasm-exceptions, the legacy
    // try/catch encoding, Emscripten's default), so a browser without either cannot
    // even compile it: Chrome/Edge 95, Firefox 100, Safari/iOS 16.4 or later. The
    // driver checks this BEFORE any engine or font download, and a browser that fails
    // gets one short message instead of a 20 MB download that cannot run.
    // The CSV fast path is plain JavaScript and keeps working everywhere.
    //
    // The probes are the smallest modules that use each feature, as wasm-feature-detect
    // builds them: SIMD = a function returning a v128 (i8x16.splat), EH = a legacy
    // try/catch_all. Measured: with legacy exceptions switched off in V8, both this
    // probe AND the real documents module fail WebAssembly.validate; with them on,
    // both pass (tests/gates/test_browser_baseline.js).
    // ------------------------------------------------------------------
    const ENGINE_BROWSER_MINIMUM = 'Chrome 95, Firefox 100 or Safari 16.4 or later';
    const BROWSER_TOO_OLD_MESSAGE =
        `This browser is too old to run the converter. Please update it (${ENGINE_BROWSER_MINIMUM}).`;
    const WASM_SIMD_PROBE = [0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
        10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11];
    const WASM_EXCEPTIONS_PROBE = [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
        10, 8, 1, 6, 0, 6, 64, 25, 11, 11];

    /**
     * Can this browser run the engine? Pure: pass a WebAssembly-like object to test it.
     * @param {{validate: function(Uint8Array): boolean}} [wasm] - default: the global WebAssembly
     * @returns {{ok: boolean, missing: string[]}} missing: 'webassembly' | 'simd' | 'exceptions'
     */
    function engineBrowserSupport(wasm) {
        const W = wasm !== undefined ? wasm : (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
        if (!W || typeof W.validate !== 'function') return { ok: false, missing: ['webassembly'] };
        const missing = [];
        const valid = (bytes) => { try { return W.validate(new Uint8Array(bytes)) === true; } catch (e) { return false; } };
        if (!valid(WASM_SIMD_PROBE)) missing.push('simd');
        if (!valid(WASM_EXCEPTIONS_PROBE)) missing.push('exceptions');
        return { ok: missing.length === 0, missing };
    }

    /** The error a too-old browser gets: never retried, never followed by a download. */
    function browserTooOldError(missing) {
        const e = new Error(BROWSER_TOO_OLD_MESSAGE);
        e.code = 'BROWSER_TOO_OLD';
        e.isBrowserTooOld = true;
        e.retryable = false;
        e.missing = Array.isArray(missing) ? missing.slice() : [];
        return e;
    }

    /** @returns {boolean} true if `err` is (or was rebuilt as) a rate-limited failure. */
    function isRateLimitedError(err) {
        return !!(err && err.code === RATE_LIMITED);
    }

    /**
     * The check every engine/font fetch makes on its Response.
     * @param {{status:number, headers?:{get:function}}} response
     * @param {number} [nowMs]
     * @returns {Error|null} a rateLimitedError, or null if the status is not 429
     */
    function rateLimitErrorFromResponse(response, nowMs) {
        if (!response || !isRateLimitStatus(response.status)) return null;
        let header = null;
        try {
            if (response.headers && typeof response.headers.get === 'function') {
                header = response.headers.get('Retry-After');
            }
        } catch (e) { header = null; }
        return rateLimitedError(parseRetryAfter(header, nowMs));
    }

    // ------------------------------------------------------------------
    // FEAT-16 phase 2: the website's engine gate (WAF design "The website key";
    // brief, engine-gate section). The engine BINARIES on the website copy are
    // served only to requests carrying today's (or yesterday's) website key in a
    // header. The key is the same for every visitor (a per-visitor key would be a
    // tracking identifier), derived daily by a stateless Worker on this origin and
    // fetched from ENGINE_KEY_URL. A 403 on a binary means the key was refused:
    // fetch the key again ONCE (a tab open across midnight), then stop with the
    // brief's message.
    //
    // Only the binaries: soffice.js comes through importScripts(), which cannot
    // send a header, so it stays public (glue code); fonts, modules.json and the
    // pages stay public by the design.
    //
    // D21: the worker and these helpers never REQUIRE a key. The MCP's host serves
    // the release tree from disk, where there is no /engine-key; the INIT field
    // `engineKey` is optional and ignored when absent.
    //
    // The names are kept here, in one place: the design's "friction ladder" changes
    // the endpoint and header names from time to time.
    // ------------------------------------------------------------------

    const ENGINE_KEY_URL = '/engine-key';
    const ENGINE_KEY_HEADER = 'X-Engine-Key';
    const ENGINE_BLOCKED = 'ENGINE_BLOCKED';
    const ENGINE_BLOCKED_MESSAGE = "The converter couldn't download its engine: your network or a browser " +
        'extension blocked the request. Try another network, or allow this site in the extension, ' +
        'then reload the page.';

    /**
     * Is this URL one of the gated engine binaries (modules/<name>/<file>.wasm|.data|.bspatch)
     * on `origin`? Another origin never gets the key.
     * @param {string|URL} url
     * @param {string} base   the page's (or worker's) location, to resolve a relative URL
     * @returns {boolean}
     */
    function isEngineFileUrl(url, base) {
        let u;
        try { u = new URL(String(url), base); } catch (e) { return false; }
        let b;
        try { b = new URL(base); } catch (e) { return false; }
        if (u.origin !== b.origin) return false;
        return /\/modules\/[^/]+\/[^/]+\.(wasm|data|bspatch)$/.test(u.pathname);
    }

    /**
     * The key from the /engine-key response body: JSON {"key": "<22+ base64url>", "day": "YYYY-MM-DD"}
     * (the design's base64url HMAC, truncated, plus the day). The key alone travels in the header.
     * @param {string} text
     * @returns {string|null} the key, or null when the body is not a usable key
     */
    function parseEngineKey(text) {
        let k = null;
        try {
            const j = JSON.parse(String(text));
            if (j && typeof j.key === 'string') k = j.key;
        } catch (e) { return null; }
        return isEngineKey(k) ? k : null;
    }

    /** A usable key: base64url, header-safe, of a sane length. */
    function isEngineKey(k) {
        return typeof k === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(k);
    }

    /** @returns {Error} with code 'ENGINE_BLOCKED' and the brief's message. */
    function engineBlockedError() {
        const err = new Error(ENGINE_BLOCKED_MESSAGE);
        err.code = ENGINE_BLOCKED;
        return err;
    }

    /** @returns {boolean} true if `err` is (or was rebuilt as) an engine-blocked failure. */
    function isEngineBlockedError(err) {
        return !!(err && err.code === ENGINE_BLOCKED);
    }

    // ======================================================================================================================================
    // FEAT-42 — Markdown (.md) input (owner-approved 2026-12-06; release flag `markdownInput`, OFF by default).
    // pandoc 3.10 compiled to WebAssembly (our own pinned build, engine/markdown/) reads GFM and writes a DOCX; our engine makes every other
    // output from that DOCX (the PDF, ODT, RTF, TXT, HTML), so fonts, passwords and PDF options behave as for any DOCX. Everything here is
    // pure and node-testable; the worker (conversion_worker.js) runs the pandoc step in a child worker it can TERMINATE (the hard time cap).
    //   - the reader is `gfm` ONLY (the `markdown` and `commonmark_x` readers write raw OpenXML into the DOCX and the first is exponential on '[');
    //   - front matter is cut by us and never parsed; raw HTML is removed from the parsed form and COUNTED; links and pictures go through the
    //     same `urlVerdict` as an HTML input (BUG-101); nothing is ever fetched and no file of the user's computer is readable: pandoc sees an
    //     in-memory directory that holds its own input and output and nothing else (the WASI layer below).
    // ======================================================================================================================================
    const MARKDOWN_EXTENSIONS = Object.freeze(['md', 'markdown']);
    const MARKDOWN_DEFAULT_MAX_KB = 512;           // the size limit is a USER SETTING (owner 2026-12-06): this default, changeable, or 0 = off
    const MARKDOWN_MAX_QUOTE_DEPTH = 32;           // nested `>` markers on one line (a hang class: about cubic in the depth)
    const MARKDOWN_TIME_BASE_MS = 20000;           // the HARD time cap of the pandoc step: this plus MARKDOWN_TIME_PER_MB_MS per MB of input, never more than the max
    const MARKDOWN_TIME_PER_MB_MS = 40000;
    const MARKDOWN_TIME_MAX_MS = 300000;
    const MARKDOWN_HEAP_CAP_MB = 1500;             // GHC's -M: the memory cap of the pandoc step (C4); the module is also linked with a maximum memory
    const MARKDOWN_ERROR_CODES = Object.freeze(['MARKDOWN_TOO_LARGE', 'MARKDOWN_TOO_COMPLEX', 'MARKDOWN_NOT_TEXT', 'MARKDOWN_UNAVAILABLE', 'MARKDOWN_FAILED']);
    const MARKDOWN_RAW_BLOCK_PREVIEW = 0;
    const USER_TEXT_MARKDOWN_COMPLEX = 'This Markdown file is too complex to convert safely: it took longer or needed more memory than one conversion is allowed, so it was stopped and no file was made. Try splitting it into smaller parts.';
    const USER_TEXT_MARKDOWN_NOT_TEXT = "This doesn't look like a Markdown (text) file, so it was not converted.";
    const USER_TEXT_MARKDOWN_UNAVAILABLE = "The Markdown converter couldn't be loaded. Check your connection and try again.";
    const USER_TEXT_MARKDOWN_FAILED = "The converter couldn't convert this Markdown file. Check that it is a text file and try again.";

    function isMarkdownInput(fileName) {
        const m = /\.([A-Za-z0-9]+)$/.exec(String(fileName == null ? '' : fileName));
        return !!m && MARKDOWN_EXTENSIONS.includes(m[1].toLowerCase());
    }
    function markdownError(message, code, extra) {
        const e = new Error(message);
        e.code = code;
        if (extra) Object.assign(e, extra);
        return e;
    }
    /** The effective size limit in KB from options.markdown.maxKB: absent = the default; 0 = off; anything else invalid = the default (never "no limit" by accident). */
    function markdownMaxKB(options) {
        const v = options && options.markdown ? options.markdown.maxKB : undefined;
        if (v === undefined || v === null) return MARKDOWN_DEFAULT_MAX_KB;
        if (v === 0) return 0;
        return Number.isInteger(v) && v > 0 && v <= 1048576 ? v : MARKDOWN_DEFAULT_MAX_KB;
    }
    function markdownTooLargeText(bytes, maxKB, surface) {
        const size = bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
        const where = surface === 'mcp' ? 'the markdown.max_kb setting of the converter' : 'the Markdown size limit under Full control';
        return 'This Markdown file is ' + size + ', over the limit of ' + maxKB + ' KB, so it was not converted. You can raise the limit or switch it off in ' + where + '.';
    }
    function markdownTimeLimitMs(byteLength) {
        return Math.min(MARKDOWN_TIME_MAX_MS, MARKDOWN_TIME_BASE_MS + Math.ceil((byteLength || 0) / 1048576 * MARKDOWN_TIME_PER_MB_MS));
    }

    /** Decode the file's bytes: BOM-aware UTF-8 / UTF-16, a fatal UTF-8 decode, else Windows-1252 (and a notice). A NUL or another control byte: not text. */
    function markdownDecode(bytes) {
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
        let text, guessed = false;
        if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) text = new TextDecoder('utf-8').decode(u8.subarray(3));
        else if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) text = new TextDecoder('utf-16le').decode(u8.subarray(2));
        else if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) text = new TextDecoder('utf-16be').decode(u8.subarray(2));
        else {
            try { text = new TextDecoder('utf-8', { fatal: true }).decode(u8); }
            catch (e) { text = new TextDecoder('windows-1252').decode(u8); guessed = true; }
        }
        // C0 controls other than tab, line feed, form feed and carriage return are not Markdown (a binary file named .md); NUL is the sure sign.
        if (/[\u0000-\u0008\u000B\u000E-\u001F]/.test(text)) throw markdownError(USER_TEXT_MARKDOWN_NOT_TEXT, 'MARKDOWN_NOT_TEXT', { reason: 'control-bytes' });
        return { text, guessed };
    }
    /** Cut a leading front-matter block (--- ... --- or --- ... ..., +++ ... +++): never parsed, never kept. -> {text, removed} */
    function markdownStripFrontMatter(text) {
        const m = /^(?:---|\+\+\+)[ \t]*\r?\n/.exec(text);
        if (!m) return { text, removed: false };
        const fence = text.slice(0, 3);
        const close = fence === '---' ? /^(?:---|\.\.\.)[ \t]*$/ : /^\+\+\+[ \t]*$/;
        let pos = m[0].length;
        while (pos <= text.length) {
            let eol = text.indexOf('\n', pos);
            if (eol < 0) eol = text.length;
            const line = text.slice(pos, eol).replace(/\r$/, '');
            if (close.test(line)) return { text: text.slice(Math.min(text.length, eol + 1)), removed: true };
            if (eol >= text.length) break;
            pos = eol + 1;
        }
        return { text, removed: false };   // never closed: it is not front matter (an ordinary rule)
    }
    function markdownMaxQuoteDepth(text) {
        let max = 0;
        const re = /^[ \t]*((?:>[ \t]*)+)/gm;
        let m;
        while ((m = re.exec(text)) !== null) {
            let n = 0;
            for (let i = 0; i < m[1].length; i++) if (m[1][i] === '>') n++;
            if (n > max) max = n;
        }
        return max;
    }
    /**
     * A footnote that refers to itself, directly or through others, makes pandoc loop forever (measured: `[^1]:[^1]` is 9 bytes). Labels are matched as
     * CommonMark does (case-folded, whitespace collapsed); a definition's body is its first line and the lines that continue it. It over-approximates (a
     * reference inside a code span counts), which only refuses more: the hard time cap stays the control, this is defence in depth that says WHY. -> boolean
     */
    function markdownFootnoteCycle(text) {
        const norm = (s) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
        const lines = text.split(/\r\n|\r|\n/);
        const defStart = /^ {0,3}\[\^([^\]\s]+)\]:/;
        const defs = new Map();
        let cur = null, blankBefore = false;
        for (const line of lines) {
            const d = defStart.exec(line);
            if (d) { cur = norm(d[1]); if (!defs.has(cur)) defs.set(cur, []); defs.get(cur).push(line.slice(d[0].length)); blankBefore = false; continue; }
            if (cur === null) continue;
            if (/^\s*$/.test(line)) { blankBefore = true; continue; }
            if (/^( {4}|\t)/.test(line)) { defs.get(cur).push(line); blankBefore = false; continue; }   // an indented continuation
            if (!blankBefore) { defs.get(cur).push(line); continue; }                                       // a lazy continuation
            cur = null; blankBefore = false;
        }
        if (defs.size === 0) return false;
        const edges = new Map();
        for (const [label, body] of defs) {
            const out = new Set();
            const ref = /\[\^([^\]\s]+)\]/g;
            let m;
            const joined = body.join('\n');
            while ((m = ref.exec(joined)) !== null) { const t = norm(m[1]); if (defs.has(t)) out.add(t); }
            edges.set(label, out);
        }
        const state = new Map();   // 1 = on the path, 2 = done
        const visit = (start) => {   // iterative depth-first search: a document with 10^5 definitions must not overflow the stack
            const stack = [[start, edges.get(start)[Symbol.iterator]()]];
            state.set(start, 1);
            while (stack.length) {
                const top = stack[stack.length - 1];
                const nx = top[1].next();
                if (nx.done) { state.set(top[0], 2); stack.pop(); continue; }
                const s = state.get(nx.value);
                if (s === 1) return true;
                if (!s) { state.set(nx.value, 1); stack.push([nx.value, edges.get(nx.value)[Symbol.iterator]()]); }
            }
            return false;
        };
        for (const label of edges.keys()) if (!state.get(label) && visit(label)) return true;
        return false;
    }
    /**
     * Everything that is decided BEFORE pandoc sees a byte: the size limit (a setting), the text check, front matter, the footnote loop, the quote depth.
     * Throws a coded error (MARKDOWN_TOO_LARGE | MARKDOWN_NOT_TEXT | MARKDOWN_TOO_COMPLEX). -> {text, frontMatterRemoved, encodingGuessed}
     */
    function markdownPrepare(bytes, options, surface) {
        const len = bytes && bytes.length != null ? bytes.length : 0;
        const maxKB = markdownMaxKB(options);
        if (maxKB > 0 && len > maxKB * 1024) throw markdownError(markdownTooLargeText(len, maxKB, surface), 'MARKDOWN_TOO_LARGE', { reason: 'size-limit', limitKB: maxKB, bytes: len });
        const dec = markdownDecode(bytes);
        const fm = markdownStripFrontMatter(dec.text);
        if (markdownFootnoteCycle(fm.text)) throw markdownError(USER_TEXT_MARKDOWN_COMPLEX, 'MARKDOWN_TOO_COMPLEX', { reason: 'footnote-cycle' });
        if (markdownMaxQuoteDepth(fm.text) > MARKDOWN_MAX_QUOTE_DEPTH) throw markdownError(USER_TEXT_MARKDOWN_COMPLEX, 'MARKDOWN_TOO_COMPLEX', { reason: 'quote-depth' });
        return { text: fm.text, frontMatterRemoved: fm.removed, encodingGuessed: dec.guessed };
    }

    // ---- the filter on pandoc's parsed form (pandoc-types JSON): links, pictures, raw HTML, task boxes ----
    const MARKDOWN_BOX_CHECKED = '☑', MARKDOWN_BOX_OPEN = '□';   // the DOCX writer drops pandoc's own U+2612 / U+2610 (measured: the state was lost)
    /** BUG-139: pandoc's DOCX draws code (style "Verbatim Char") in Consolas; the engine draws it in Liberation Mono (the same rule font_matcher.js has for a Word file). */
    const MARKDOWN_FONT_SUBSTITUTIONS = Object.freeze([Object.freeze({ requested: 'Consolas', family: 'Liberation Mono' })]);
    /**
     * BUG-142: does the document's body END with a table? The last block, looked at through a quote, a list item or a div (iterative: nesting can be deep).
     */
    function markdownEndsWithTable(blocks) {
        let cur = Array.isArray(blocks) ? blocks : null;
        for (let guard = 0; cur && cur.length && guard < 1000000; guard++) {
            const last = cur[cur.length - 1];
            if (!isNode(last)) return false;
            if (last.t === 'Table') return true;
            if (last.t === 'BlockQuote' && Array.isArray(last.c)) cur = last.c;
            else if (last.t === 'Div' && Array.isArray(last.c) && Array.isArray(last.c[1])) cur = last.c[1];
            else if (last.t === 'BulletList' && Array.isArray(last.c) && last.c.length) cur = last.c[last.c.length - 1];
            else if (last.t === 'OrderedList' && Array.isArray(last.c) && Array.isArray(last.c[1]) && last.c[1].length) cur = last.c[1][last.c[1].length - 1];
            else return false;
        }
        return false;
    }
    function markdownIsHtmlComment(s) { return /^\s*<!--[\s\S]*-->\s*$/.test(s); }
    /** FEAT-45: at most this many recognised tags open at once in one inline list. */
    const MARKDOWN_TAG_DEPTH = 8;
    /**
     * FEAT-45: which of the four tags a raw inline is: 'br', 'sup', 'sub', 'kbd', '/sup', '/sub', '/kbd', or null. The WHOLE token must be exactly <br>, <br/>, <br />,
     * <sup>, </sup>, <sub>, </sub>, <kbd> or </kbd>, ASCII letters in either case and nothing else: no attribute, no space but the one in `<br />`, no other character
     * (a look-alike letter, a NUL, a line break) and no Unicode case folding. Only an html raw inline is looked at (never another format).
     */
    function markdownSimpleTag(n) {
        if (!n || n.t !== 'RawInline' || !Array.isArray(n.c) || n.c[0] !== 'html' || typeof n.c[1] !== 'string' || n.c[1].length > 7) return null;
        const low = n.c[1].replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
        switch (low) {
            case '<br>': case '<br/>': case '<br />': return 'br';
            case '<sup>': return 'sup';
            case '</sup>': return '/sup';
            case '<sub>': return 'sub';
            case '</sub>': return '/sub';
            case '<kbd>': return 'kbd';
            case '</kbd>': return '/kbd';
            default: return null;
        }
    }
    const isNode = (x) => !!x && typeof x === 'object' && !Array.isArray(x) && typeof x.t === 'string';
    /**
     * @param {object} ast pandoc's JSON ({"pandoc-api-version", "meta", "blocks"}); changed in place and returned
     * @param {{removeLinks?: boolean, keepLinks?: boolean}} opt removeLinks: remove unsafe link targets (the text stays); keepLinks: only count them
     * @returns {{ast, report: {rawRemoved, links: [{scheme,count}], linksKept, pictures: {embedded, notIncluded, internetImages}, tasks}}}
     */
    /** BUG-161: a pandoc target [url, title] whose url is a plain public //host.tld is written https:// in place; true when it was. */
    function writeWebLink(target) {
        if (!isPlainProtocolRelative(target[0])) return false;
        target[0] = 'https:' + target[0];
        return true;
    }
    function markdownFilterAst(ast, opt) {
        const removeLinks = !!(opt && opt.removeLinks), keepLinks = !!(opt && opt.keepLinks);
        // FEAT-45 (owner-approved 2026-12-19; release flag markdownSimpleHtml, DORMANT): with options.markdown.simpleHtml === true the four tags <br>, <sup>, <sub>, <kbd>
        // (and only them, written exactly so: markdownSimpleTag) become pandoc's own nodes; nothing else about a tag is ever kept. Anything but an explicit true: as before.
        const simpleHtml = !!(opt && opt.simpleHtml === true);
        const report = { rawRemoved: 0, links: [], linksKept: 0, protocolRelative: 0, pictures: { embedded: 0, notIncluded: 0, internetImages: 0 }, tasks: 0, simpleHtml: simpleHtml ? { br: 0, sup: 0, sub: 0, kbd: 0 } : null };
        const innerDone = new WeakSet();   // FEAT-45: a list built from already judged nodes is not judged twice (a kept link would be counted twice)
        const gone = new Map();
        const note = (scheme) => gone.set(scheme, (gone.get(scheme) || 0) + 1);
        const verdictOf = (url, picture) => (typeof url === 'string' ? urlVerdict(url, { picture }) : null);
        const taskItem = (item) => {
            const f = Array.isArray(item) ? item[0] : null;
            if (!isNode(f) || (f.t !== 'Plain' && f.t !== 'Para') || !Array.isArray(f.c) || f.c.length < 2) return;
            const s = f.c[0];
            if (isNode(s) && s.t === 'Str' && (s.c === '☒' || s.c === '☐') && isNode(f.c[1]) && f.c[1].t === 'Space') {
                f.c[0] = { t: 'Str', c: s.c === '☒' ? MARKDOWN_BOX_CHECKED : MARKDOWN_BOX_OPEN };
                report.tasks++;
            }
        };
        // an explicit stack (a deeply nested document must not overflow the call stack)
        const stack = [ast.blocks];
        while (stack.length) {
            const v = stack.pop();
            if (Array.isArray(v)) {
                if (innerDone.has(v)) { for (const y of v) if (isNode(y) && y.c !== undefined && typeof y.c === 'object' && y.c !== null) stack.push(y.c); continue; }
                if (v.length && v.every(isNode)) {
                    const out = [];
                    // FEAT-45: the tags still open in THIS list: {name, at (index in out), rejected}. A list is never paired with another (a paragraph, a list item, a cell).
                    const opens = [];
                    let liveN = 0, vertN = 0;   // accepted opens, and how many of them are sup/sub (counted, never re-scanned: a million opens stay linear)
                    // a work list, so that the children of a removed link or a dropped picture (put back at the front) are judged like any other node: a nested
                    // Image, raw HTML or unsafe link inside them must not pass because its parent was removed
                    const todo = v.slice().reverse();
                    const putBack = (kids) => { if (Array.isArray(kids)) for (let i = kids.length - 1; i >= 0; i--) todo.push(kids[i]); };
                    while (todo.length) {
                        const n = todo.pop();
                        if (!isNode(n)) { out.push(n); continue; }
                        const t = n.t;
                        // BUG-163: before any verdict
                        if ((t === 'Link' || t === 'Image') && Array.isArray(n.c) && Array.isArray(n.c[2]) && typeof n.c[2][0] === 'string') n.c[2][0] = stripXmlNonCharacters(n.c[2][0]);
                        if (simpleHtml && t === 'RawInline') {
                            const tag = markdownSimpleTag(n);
                            if (tag === 'br') { out.push({ t: 'LineBreak' }); report.simpleHtml.br++; continue; }
                            if (tag) {
                                const close = tag.charAt(0) === '/', name = close ? tag.slice(1) : tag, vert = name === 'sup' || name === 'sub';
                                if (!close) {
                                    // sup and sub do not nest in each other or in themselves (nested vertical alignment has no defined result), and at most MARKDOWN_TAG_DEPTH tags are accepted
                                    // open at once: a refused open is counted now and its close is swallowed (and counted) when it comes, so it never closes an outer tag by mistake
                                    if (liveN >= MARKDOWN_TAG_DEPTH || (vert && vertN > 0)) { report.rawRemoved++; opens.push({ name, rejected: true }); }
                                    else { opens.push({ name, at: out.length, rejected: false }); out.push(null); liveN++; if (vert) vertN++; }
                                    continue;
                                }
                                const top = opens.length ? opens[opens.length - 1] : null;
                                if (!top || top.name !== name) { report.rawRemoved++; continue; }   // a close with no open here, or crossing pairs: the tag is removed and counted, the text stays
                                opens.pop();
                                if (top.rejected) { report.rawRemoved++; continue; }
                                liveN--; if (vert) vertN--;
                                const inner = out.splice(top.at + 1);
                                out.pop();   // the placeholder of the open tag
                                if (name === 'kbd') {
                                    // a key becomes a code span ONLY when all it holds is plain text; otherwise the tags go and the content (a link, emphasis, a picture) stays judged as it is
                                    if (inner.length && inner.every((x) => isNode(x) && (x.t === 'Str' || x.t === 'Space' || x.t === 'SoftBreak'))) {
                                        out.push({ t: 'Code', c: [['', [], []], inner.map((x) => (x.t === 'Str' ? x.c : ' ')).join('')] });
                                        report.simpleHtml.kbd++;
                                    } else { for (const x of inner) out.push(x); report.rawRemoved += 2; }
                                } else if (inner.length) {
                                    innerDone.add(inner);
                                    out.push({ t: name === 'sup' ? 'Superscript' : 'Subscript', c: inner });
                                    report.simpleHtml[name]++;
                                } else report.rawRemoved += 2;   // an empty pair has nothing to raise or lower: both tags go, counted
                                continue;
                            }
                        }
                        if (t === 'RawBlock' || t === 'RawInline') {
                            if (!(Array.isArray(n.c) && typeof n.c[1] === 'string' && markdownIsHtmlComment(n.c[1]))) report.rawRemoved++;
                            continue;
                        }
                        // BUG-161: as for an HTML input (BUG-134/153): with the option present, on or off, a plain public //host.tld is a web link and is written https://
                        if ((t === 'Link' || t === 'Image') && (removeLinks || keepLinks) && Array.isArray(n.c) && Array.isArray(n.c[2]) && writeWebLink(n.c[2]) && t === 'Link') report.protocolRelative++;
                        if (t === 'Link' && Array.isArray(n.c) && Array.isArray(n.c[2])) {
                            const verdict = verdictOf(n.c[2][0], false);
                            if (verdict && removeLinks) { note(verdict); putBack(n.c[1]); continue; }   // the text stays (and is judged itself)
                            if (verdict && keepLinks) report.linksKept++;
                        } else if (t === 'Image' && Array.isArray(n.c) && Array.isArray(n.c[2])) {
                            const url = n.c[2][0];
                            const verdict = verdictOf(url, true);
                            if (verdict && removeLinks) { note(verdict); putBack(n.c[1]); continue; }
                            if (typeof url === 'string' && /^data:image\/(png|jpeg|gif);base64,/i.test(url) && !verdict) report.pictures.embedded++;
                            else {
                                // pandoc cannot fetch it (no network, no files here) and writes the picture's description instead: counted, never silent
                                report.pictures.notIncluded++;
                                if (typeof url === 'string' && /^https?:/i.test(url.trim())) report.pictures.internetImages++;
                                if (verdict && keepLinks) report.linksKept++;
                            }
                        } else if (t === 'BulletList' && Array.isArray(n.c)) n.c.forEach(taskItem);
                        else if (t === 'OrderedList' && Array.isArray(n.c) && Array.isArray(n.c[1])) n.c[1].forEach(taskItem);
                        out.push(n);
                    }
                    // FEAT-45: a tag still open at the end of its list has no close here: removed and counted (a rejected open was counted when it came)
                    for (const e of opens) if (!e.rejected) { out[e.at] = null; report.rawRemoved++; }
                    v.length = 0;
                    for (const n of out) { if (n === null) continue; v.push(n); if (n.c !== undefined && typeof n.c === 'object' && n.c !== null) stack.push(n.c); }
                } else {
                    for (const y of v) if (y && typeof y === 'object') stack.push(y);
                }
            } else if (isNode(v) && v.c !== undefined && typeof v.c === 'object' && v.c !== null) stack.push(v.c);
        }
        // BUG-142: pandoc ends the DOCX body with the table when a table is the LAST block, and the engine's TXT export then stalls (measured: "no progress for 30 s", every
        // such file; a DOCX made by anything else behaves the same, so it is the engine's, and a paragraph after the table, which Word always writes, avoids it).
        // Only when the host asks (opt.endParagraph: the worker, for a TXT target) one empty paragraph is added after it (pandoc drops a Para with no inline at all, so it holds an empty Str); no other output is touched.
        if (opt && opt.endParagraph === true && markdownEndsWithTable(ast.blocks)) { ast.blocks.push({ t: 'Para', c: [{ t: 'Str', c: '' }] }); report.endParagraph = true; }
        ast.meta = {};   // front matter was cut before pandoc saw the file; a title block cannot come back
        report.links = Array.from(gone, ([scheme, count]) => ({ scheme, count }));
        return { ast, report };
    }

    // ---- the pandoc step: a WASI layer that holds an in-memory directory and nothing else, and the two runs (read GFM -> JSON; JSON -> DOCX) ----
    const WASI_ESUCCESS = 0, WASI_EEXIST = 20, WASI_EBADF = 8, WASI_EINVAL = 28, WASI_ENOENT = 44, WASI_ENOSYS = 52, WASI_ENOTCAPABLE = 76;
    function MarkdownProcExit(code) { this.code = code; this.name = 'MarkdownProcExit'; }
    MarkdownProcExit.prototype = Object.create(Error.prototype);
    /**
     * The WASI preview-1 imports pandoc.wasm needs (27). There is NO host file system, no network and no process: a "file" is a Uint8Array in `files`
     * (stdin, stdout, stderr, warnings, the output file), the one preopened directory is "/", and every other name is "not found" (C8). A path open for
     * writing creates nothing outside the names given in `writable`.
     */
    function markdownWasi(getMemory, files, writable, args, env, nowMs) {
        const fds = new Map();   // fd -> {name, pos, writable}
        let nextFd = 4;
        const view = () => new DataView(getMemory().buffer);
        const bytes = () => new Uint8Array(getMemory().buffer);
        const td = new TextDecoder();
        const nameAt = (ptr, len) => td.decode(bytes().subarray(ptr, ptr + len));
        const grow = (f, need) => {
            if (need <= f.data.length) return;
            if (need > 1 << 30) throw new Error('markdown output too large');
            const nd = new Uint8Array(Math.max(need, f.data.length * 2, 256));
            nd.set(f.data.subarray(0, f.len));
            f.data = nd;
        };
        const stat = (ptr, f, type) => {   // filestat: dev(8) ino(8) filetype(1)+pad nlink(8) size(8) atim(8) mtim(8) ctim(8)
            const dv = view();
            for (let i = 0; i < 64; i += 8) dv.setBigUint64(ptr + i, 0n, true);
            dv.setUint8(ptr + 16, type);
            dv.setBigUint64(ptr + 24, 1n, true);
            dv.setBigUint64(ptr + 32, BigInt(f ? f.len : 0), true);
        };
        for (const [n, fd] of [['stdin', 0], ['stdout', 1], ['stderr', 2]]) fds.set(fd, { name: n, pos: 0, writable: fd !== 0 });
        const imp = {
            args_sizes_get(argc, size) { const dv = view(); dv.setUint32(argc, args.length, true); dv.setUint32(size, args.reduce((n, a) => n + new TextEncoder().encode(a).length + 1, 0), true); return 0; },
            args_get(argv, buf) { const dv = view(), u8 = bytes(); let p = buf; args.forEach((a, i) => { dv.setUint32(argv + 4 * i, p, true); const e = new TextEncoder().encode(a); u8.set(e, p); u8[p + e.length] = 0; p += e.length + 1; }); return 0; },
            environ_sizes_get(c, size) { const dv = view(); dv.setUint32(c, env.length, true); dv.setUint32(size, env.reduce((n, a) => n + new TextEncoder().encode(a).length + 1, 0), true); return 0; },
            environ_get(ev, buf) { const dv = view(), u8 = bytes(); let p = buf; env.forEach((a, i) => { dv.setUint32(ev + 4 * i, p, true); const e = new TextEncoder().encode(a); u8.set(e, p); u8[p + e.length] = 0; p += e.length + 1; }); return 0; },
            clock_time_get(id, prec, out) {
                const ms = id === 0 ? nowMs() : (typeof performance !== 'undefined' ? performance.now() : nowMs());
                view().setBigUint64(out, BigInt(Math.floor(ms * 1e6)), true);
                return 0;
            },
            fd_close(fd) { return fds.delete(fd) || fd === 3 ? 0 : WASI_EBADF; },
            fd_fdstat_get(fd, ptr) {
                const dv = view();
                if (fd === 3) { dv.setUint8(ptr, 3); dv.setUint16(ptr + 2, 0, true); dv.setBigUint64(ptr + 8, 0x1FFFFFFFn, true); dv.setBigUint64(ptr + 16, 0x1FFFFFFFn, true); return 0; }
                if (!fds.has(fd)) return WASI_EBADF;
                dv.setUint8(ptr, 4); dv.setUint16(ptr + 2, 0, true); dv.setBigUint64(ptr + 8, 0x1FFFFFFFn, true); dv.setBigUint64(ptr + 16, 0n, true);
                return 0;
            },
            fd_fdstat_set_flags() { return 0; },
            fd_filestat_get(fd, ptr) { if (fd === 3) { stat(ptr, null, 3); return 0; } const h = fds.get(fd); if (!h) return WASI_EBADF; stat(ptr, files[h.name], 4); return 0; },
            fd_filestat_set_size(fd, size) { const h = fds.get(fd); if (!h || !h.writable) return WASI_EBADF; const f = files[h.name]; const n = Number(size); grow(f, n); f.len = n; return 0; },
            fd_prestat_get(fd, ptr) { if (fd !== 3) return WASI_EBADF; const dv = view(); dv.setUint8(ptr, 0); dv.setUint32(ptr + 4, 1, true); return 0; },
            fd_prestat_dir_name(fd, ptr, len) { if (fd !== 3) return WASI_EBADF; if (len >= 1) bytes()[ptr] = 0x2F; return 0; },
            fd_read(fd, iovs, n, nread) {
                const h = fds.get(fd); if (!h) return WASI_EBADF;
                const f = files[h.name]; const dv = view(), u8 = bytes(); let total = 0;
                for (let i = 0; i < n; i++) {
                    const p = dv.getUint32(iovs + 8 * i, true), l = dv.getUint32(iovs + 8 * i + 4, true);
                    const k = Math.min(l, f.len - h.pos);
                    if (k > 0) { u8.set(f.data.subarray(h.pos, h.pos + k), p); h.pos += k; total += k; }
                    if (k < l) break;
                }
                dv.setUint32(nread, total, true);
                return 0;
            },
            fd_write(fd, iovs, n, nw) {
                const h = fds.get(fd); if (!h || !h.writable) return WASI_EBADF;
                const f = files[h.name]; const dv = view(), u8 = bytes(); let total = 0;
                for (let i = 0; i < n; i++) {
                    const p = dv.getUint32(iovs + 8 * i, true), l = dv.getUint32(iovs + 8 * i + 4, true);
                    grow(f, h.pos + l);
                    f.data.set(u8.subarray(p, p + l), h.pos); h.pos += l; total += l;
                    if (h.pos > f.len) f.len = h.pos;
                }
                dv.setUint32(nw, total, true);
                return 0;
            },
            fd_seek(fd, off, whence, out) {
                const h = fds.get(fd); if (!h) return WASI_EBADF;
                const f = files[h.name]; const o = Number(off);
                const np = whence === 0 ? o : whence === 1 ? h.pos + o : f.len + o;
                if (np < 0) return WASI_EINVAL;
                h.pos = np;
                view().setBigUint64(out, BigInt(np), true);
                return 0;
            },
            fd_readdir(fd, buf, len, cookie, used) { if (fd !== 3) return WASI_EBADF; view().setUint32(used, 0, true); return 0; },
            path_open(dirfd, dflags, ptr, len, oflags, rb, ri, fdflags, outFd) {
                if (dirfd !== 3) return WASI_EBADF;
                const name = nameAt(ptr, len).replace(/^\.?\//, '');
                if (!Object.prototype.hasOwnProperty.call(files, name)) return WASI_ENOENT;
                const wantsWrite = (oflags & 8) !== 0 || (Number(rb) & 0x40) !== 0 || (fdflags & 1) !== 0;
                if (wantsWrite && !writable.includes(name)) return WASI_ENOTCAPABLE;
                const fd = nextFd++;
                const w = writable.includes(name);
                if ((oflags & 8) !== 0 && w) files[name].len = 0;   // O_TRUNC
                fds.set(fd, { name, pos: (fdflags & 1) !== 0 ? files[name].len : 0, writable: w });
                view().setUint32(outFd, fd, true);
                return 0;
            },
            path_filestat_get(dirfd, flags, ptr, len, out) {
                if (dirfd !== 3) return WASI_EBADF;
                const name = nameAt(ptr, len).replace(/^\.?\//, '');
                if (name === '' || name === '.') { stat(out, null, 3); return 0; }
                if (!Object.prototype.hasOwnProperty.call(files, name)) return WASI_ENOENT;
                stat(out, files[name], 4);
                return 0;
            },
            path_create_directory(dirfd, ptr, len) { const n = nameAt(ptr, len).replace(/^\.?\/*/, ''); return dirfd === 3 && n === '' ? WASI_EEXIST : WASI_ENOTCAPABLE; },
            path_filestat_set_times() { return WASI_ENOTCAPABLE; },
            path_readlink() { return WASI_ENOENT; },
            path_remove_directory() { return WASI_ENOTCAPABLE; },
            path_symlink() { return WASI_ENOTCAPABLE; },
            path_unlink_file() { return WASI_ENOTCAPABLE; },
            poll_oneoff() { return WASI_ENOSYS; },
            proc_exit(code) { throw new MarkdownProcExit(code); },
            random_get(ptr, len) {
                const u8 = bytes();
                for (let o = 0; o < len; o += 65536) {
                    const part = u8.subarray(ptr + o, ptr + Math.min(len, o + 65536));
                    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(part);
                    else for (let i = 0; i < part.length; i++) part[i] = (Math.random() * 256) | 0;
                }
                return 0;
            }
        };
        return imp;
    }
    /**
     * One fresh pandoc instance behind a `run(args, stdin)` function (the WASI layer, the in-memory directory, the heap cap). Used by both directions; the CALLERS fix the
     * arguments, and no time limit lives inside: whoever runs this must be able to TERMINATE it (a Worker, a worker thread), the hard cap; nothing here is soft.
     * @param {Uint8Array|ArrayBuffer} wasmBytes the Markdown module
     * @param {{heapMB?: number, epochSec?: number}} opt
     */
    async function markdownSession(wasmBytes, opt) {
        opt = opt || {};
        const heapMB = Number.isInteger(opt.heapMB) && opt.heapMB > 0 ? opt.heapMB : MARKDOWN_HEAP_CAP_MB;
        const files = {};
        const mk = (data) => ({ data: data || new Uint8Array(0), len: data ? data.length : 0 });
        let memory = null;
        const args = ['pandoc.wasm', '+RTS', '-H64m', '-M' + heapMB + 'm', '-RTS'];
        const env = Number.isInteger(opt.epochSec) ? ['SOURCE_DATE_EPOCH=' + opt.epochSec] : [];
        const wasi = markdownWasi(() => memory, files, ['stdout', 'stderr', 'warnings', 'out.docx'], args, env, () => Date.now());
        const { instance } = await WebAssembly.instantiate(wasmBytes, { wasi_snapshot_preview1: wasi });
        memory = instance.exports.memory;
        const ex = instance.exports;
        ex.__wasm_call_ctors();
        const put = (s) => { const e = new TextEncoder().encode(s); const p = ex.malloc(e.length); new Uint8Array(memory.buffer, p, e.length).set(e); return [p, e.length]; };
        const argc = ex.malloc(4);
        new DataView(memory.buffer).setUint32(argc, args.length, true);
        const argv = ex.malloc(4 * (args.length + 1));
        args.forEach((a, i) => { const [p] = put(a + '\0'); new DataView(memory.buffer).setUint32(argv + 4 * i, p, true); });
        new DataView(memory.buffer).setUint32(argv + 4 * args.length, 0, true);
        const argvp = ex.malloc(4);
        new DataView(memory.buffer).setUint32(argvp, argv, true);
        ex.hs_init_with_rtsopts(argc, argvp);
        const run = (options, stdin) => {
            files.stdin = mk(stdin); files.stdout = mk(); files.stderr = mk(); files.warnings = mk(); files.stdout.data = new Uint8Array(256);
            if (options['output-file']) files[options['output-file']] = mk();
            const [p, n] = put(JSON.stringify(options));
            try { ex.convert(p, n); }
            catch (e) { if (e instanceof MarkdownProcExit && e.code === 0) { /* a normal end */ } else throw e; }
            const out = (name) => files[name].data.slice(0, files[name].len);
            const err = new TextDecoder().decode(out('stderr'));
            if (err) throw markdownError(USER_TEXT_MARKDOWN_FAILED, 'MARKDOWN_FAILED', { reason: 'pandoc-error', raw: err.slice(0, 300) });
            return { stdout: out('stdout'), warnings: new TextDecoder().decode(out('warnings')), file: options['output-file'] ? out(options['output-file']) : null };
        };
        return run;
    }
    /**
     * Input direction: run pandoc twice in ONE fresh instance: GFM text -> JSON (filtered here) -> DOCX bytes. Resolves {docx, report, warnings}.
     * @param {Uint8Array|ArrayBuffer} wasmBytes the Markdown module
     * @param {string} text the prepared Markdown
     * @param {{removeLinks?: boolean, keepLinks?: boolean, epochSec?: number, heapMB?: number}} opt
     */
    async function markdownConvert(wasmBytes, text, opt) {
        const run = await markdownSession(wasmBytes, opt);
        const first = run({ from: 'gfm', to: 'json' }, new TextEncoder().encode(text));
        let ast;
        try { ast = JSON.parse(new TextDecoder().decode(first.stdout)); }
        catch (e) { throw markdownError(USER_TEXT_MARKDOWN_FAILED, 'MARKDOWN_FAILED', { reason: 'no-ast' }); }
        const filtered = markdownFilterAst(ast, opt);
        const second = run({ from: 'json', to: 'docx', 'output-file': 'out.docx' }, new TextEncoder().encode(JSON.stringify(filtered.ast)));
        if (!second.file || second.file.length < 100) throw markdownError(USER_TEXT_MARKDOWN_FAILED, 'MARKDOWN_FAILED', { reason: 'no-output' });
        return { docx: second.file, report: filtered.report, warnings: second.warnings };
    }
    /** The error a host shows for a pandoc step that failed in a way no sentence of ours covers: a trap, an exit code (the heap cap), a non-coded error. */
    function markdownStepError(e, out) {
        const complex = out ? USER_TEXT_MARKDOWN_OUT_COMPLEX : USER_TEXT_MARKDOWN_COMPLEX;
        if (e && e.code && MARKDOWN_ERROR_CODES.includes(e.code)) return e;
        if (isEngineFileMismatchError(e) || isLoadStalledError(e)) return e;   // BUG-50 stage 3: the module is not the release's / its load stalled: said as such, not as a Markdown failure
        if (e instanceof MarkdownProcExit) return markdownError(complex, 'MARKDOWN_TOO_COMPLEX', { reason: 'exit-' + e.code });
        if (typeof WebAssembly !== 'undefined' && e instanceof WebAssembly.RuntimeError) return markdownError(complex, 'MARKDOWN_TOO_COMPLEX', { reason: 'trap' });
        return markdownError(out ? USER_TEXT_MARKDOWN_OUT_FAILED : USER_TEXT_MARKDOWN_FAILED, 'MARKDOWN_FAILED', { reason: 'other' });
    }
    /** The notices a Markdown conversion adds to the result (FEAT-31 structure; text is ours, never the file's). */
    function markdownNotices(prepared, report) {
        const out = [];
        const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
        if (prepared && prepared.frontMatterRemoved) out.push({ id: 'markdown-front-matter-removed', severity: 'info', text: 'The front matter at the top of the file (the block between --- lines) was removed.', importance: 40 });
        if (prepared && prepared.encodingGuessed) out.push({ id: 'markdown-encoding-guessed', severity: 'info', text: 'The file is not valid UTF-8, so it was read as Windows-1252. Check that accented letters look right.', importance: 50 });
        if (report && report.rawRemoved > 0) {
            // FEAT-45: with the option on, four tags are read and the sentence says which; otherwise the sentence is the one the file always got
            const readTags = report.simpleHtml ? ' Only line breaks and superscript, subscript and keys written as <br>, <sup>, <sub> and <kbd> are read.' : ' Only the Markdown formatting is converted.';
            out.push({ id: 'markdown-html-removed', severity: 'warning', count: report.rawRemoved, text: 'Removed ' + plural(report.rawRemoved, 'piece', 'pieces') + ' of HTML typed inside the Markdown file.' + readTags, importance: 70 });
        }
        if (report && report.pictures && report.pictures.notIncluded > 0) out.push({ id: 'markdown-pictures-not-included', severity: 'warning', count: report.pictures.notIncluded, text: plural(report.pictures.notIncluded, 'picture was', 'pictures were') + " not included: pictures on the web or on your computer are never fetched, so each is replaced by its description. Pictures written into the file itself (PNG, JPEG, GIF) are kept.", importance: 65 });
        return out;
    }

    // ---- FEAT-42 phase 2 (owner-approved 2026-12-06; DORMANT behind the release flag markdownOutput): Markdown as an OUTPUT ----
    // Any supported document is made into a DOCX by OUR engine first (so pandoc's docx reader only ever sees LibreOffice-written OOXML), hidden text is removed
    // from that DOCX (pandoc would write it), then pandoc (the same module, the same child, caps and WASI layer as for Markdown input) reads it (docx -> pandoc's
    // JSON, tracked changes accepted), OUR filter works on the parsed form (links through urlVerdict under the same option, pictures never written, raw pieces
    // removed), and pandoc writes GFM (JSON -> gfm). No other reader or writer is ever run.
    const MARKDOWN_OUT_TARGET = 'md';
    const USER_TEXT_MARKDOWN_OUT_FAILED = "The converter couldn't make a Markdown file from this document. Try another output format.";
    const USER_TEXT_MARKDOWN_OUT_COMPLEX = 'This document is too complex to turn into Markdown safely: it took longer or needed more memory than one conversion is allowed, so it was stopped and no file was made.';
    const MARKDOWN_OUT_TIME_BASE_MS = 20000, MARKDOWN_OUT_TIME_PER_MB_MS = 40000;
    /** Inputs that can be written as Markdown (owner 2026-12-06: Word, ODT, RTF and HTML; the legacy formats and the other categories are not planned). */
    const MARKDOWN_OUT_INPUTS = Object.freeze(['docx', 'odt', 'rtf', 'html', 'htm']);
    /** The release flag markdownOutput (default OFF: an explicit true only). */
    function markdownOutputFlagOn() {
        try {
            const ff = typeof FeatureFlags !== 'undefined' ? FeatureFlags : (typeof window !== 'undefined' ? window.FeatureFlags : null);
            return !!(ff && typeof ff.get === 'function' && ff.get('markdownOutput', false) === true);
        } catch (e) { return false; }
    }
    /** FEAT-45: the release flag markdownSimpleHtml (default OFF, dormant: an explicit true only). */
    function markdownSimpleHtmlFlagOn() {
        try {
            const ff = typeof FeatureFlags !== 'undefined' ? FeatureFlags : (typeof window !== 'undefined' ? window.FeatureFlags : null);
            return !!(ff && typeof ff.get === 'function' && ff.get('markdownSimpleHtml', false) === true);
        } catch (e) { return false; }
    }
    /** FEAT-45: the Full control tick box for a Markdown input (default ticked once the flag is on). */
    const MARKDOWN_SIMPLE_HTML_LABEL = 'Read <br>, <sup>, <sub> and <kbd> tags (line breaks, superscript, subscript, keys)';
    /** The page's compatible targets for an input: the registry's list, plus Markdown for a Word, ODT, RTF or HTML input while the flag is on. */
    function withMarkdownTarget(base, ext, flagOn) {
        const e = String(ext == null ? '' : ext).toLowerCase().replace(/^.*\./, '');
        if (!flagOn || !MARKDOWN_OUT_INPUTS.includes(e) || base.includes(MARKDOWN_OUT_TARGET)) return base;
        return base.concat([MARKDOWN_OUT_TARGET]);
    }
    /** The hard time cap of the export step, from the DOCX's size (same shape as the input step's). */
    function markdownOutTimeLimitMs(byteLength) {
        const mb = Math.max(0, Number(byteLength) || 0) / (1024 * 1024);
        return Math.min(MARKDOWN_TIME_MAX_MS, Math.round(MARKDOWN_OUT_TIME_BASE_MS + MARKDOWN_OUT_TIME_PER_MB_MS * mb));
    }
    // vanish in a run's or a style's property list: undefined (not mentioned), true, or false (explicitly off: w:val 0, false, off)
    function markdownVanishState(props) {
        const m = /<w:vanish(?![A-Za-z])([^>]*)>/.exec(props || '');
        if (!m) return undefined;
        const v = /w:val\s*=\s*["']([^"']*)["']/.exec(m[1]);
        return !(v && /^(0|false|off)$/i.test(v[1].trim()));
    }
    /** styleId -> hidden (true/false/undefined), following w:basedOn (nearest definition wins; a cycle or a chain over 20 stops). */
    function markdownHiddenStyles(stylesXml) {
        const own = new Map(), base = new Map(), out = new Map();
        const re = /<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g;
        let m;
        while ((m = re.exec(stylesXml || ''))) {
            const id = /w:styleId\s*=\s*["']([^"']*)["']/.exec(m[1]);
            if (!id) continue;
            const body = m[2].replace(/<w:pPr>[\s\S]*?<\/w:pPr>/g, '');   // a paragraph mark's own run properties are not the text's
            const rpr = /<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(body);
            own.set(id[1], markdownVanishState(rpr ? rpr[1] : ''));
            const b = /<w:basedOn\s+w:val\s*=\s*["']([^"']*)["']/.exec(body);
            if (b) base.set(id[1], b[1]);
        }
        for (const id of own.keys()) {
            let cur = id, state, n = 0;
            while (cur !== undefined && n++ < 20) { if (own.get(cur) !== undefined) { state = own.get(cur); break; } cur = base.get(cur); }
            out.set(id, state);
        }
        return out;
    }
    /**
     * Remove every run that Word hides (w:vanish on the run, or on its character or paragraph style, unless the run switches it off) from one part's XML.
     * One linear scan of the run and paragraph tags with a depth count (a text box holds paragraphs and runs inside a run). Returns the XML and the number of
     * removed runs that held text.
     */
    function markdownStripHiddenRuns(xml, hiddenStyles) {
        const re = /<(\/?)w:(p|r)(?=[\s>\/])[^>]*>/g;
        const pStack = [];
        const cuts = [];
        let removed = 0, depth = 0, cutStart = -1, m;
        while ((m = re.exec(xml))) {
            const closing = m[1] === '/', tag = m[2], selfClosing = m[0].endsWith('/>');
            if (cutStart >= 0) {
                if (tag === 'r' && !selfClosing) {
                    if (closing) { depth--; if (depth === 0) { const end = m.index + m[0].length; if (/<w:t(?:\s[^>]*)?>[^<]*\S/.test(xml.slice(cutStart, end))) removed++; cuts.push([cutStart, end]); cutStart = -1; } }
                    else depth++;
                }
                continue;
            }
            if (selfClosing) continue;
            if (tag === 'p') {
                if (closing) { pStack.pop(); continue; }
                const pp = /^\s*<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(xml.slice(m.index + m[0].length, m.index + m[0].length + 4000));
                const ps = pp ? /<w:pStyle\s+w:val\s*=\s*["']([^"']*)["']/.exec(pp[1]) : null;
                pStack.push(ps ? ps[1] : null);
                continue;
            }
            if (closing) continue;
            const after = xml.slice(m.index + m[0].length, m.index + m[0].length + 4000);
            const rp = /^\s*<w:rPr>([\s\S]*?)<\/w:rPr>/.exec(after);
            let hidden = rp ? markdownVanishState(rp[1]) : undefined;
            if (hidden === undefined && rp) { const rs = /<w:rStyle\s+w:val\s*=\s*["']([^"']*)["']/.exec(rp[1]); if (rs) hidden = hiddenStyles.get(rs[1]); }
            if (hidden === undefined) { const ps = pStack.length ? pStack[pStack.length - 1] : null; if (ps) hidden = hiddenStyles.get(ps); }
            if (hidden === true) { cutStart = m.index; depth = 1; }
        }
        if (cutStart >= 0) { cuts.push([cutStart, xml.length]); }   // an unclosed run: cut to the end rather than let hidden text through
        if (!cuts.length) return { xml, removed: 0 };
        let out = '', pos = 0;
        for (const [a, b] of cuts) { out += xml.slice(pos, a); pos = b; }
        return { xml: out + xml.slice(pos), removed };
    }
    /**
     * BUG-140. The engine writes the superscript and subscript of an HTML page as a raised or lowered run with a smaller size (`w:position` +
     * `w:sz`), not as `w:vertAlign`, and pandoc's reader sees only `w:vertAlign`: the text came out as plain digits in the Markdown file ("x2" for x<sup>2</sup>).
     * A run property block that has a non-zero integer position AND a size, and no `w:vertAlign` of its own, gets the matching `w:vertAlign` (above the line:
     * superscript, below: subscript). A raised run with no size change (a manual "raised by" in Word) is left alone; a tracked formatting change block is left alone.
     * Returns the XML and the number of blocks changed.
     */
    function markdownRaisedToVertAlign(xml) {
        let n = 0;
        const out = xml.replace(/<w:rPrChange\b[\s\S]*?<\/w:rPrChange>|<w:rPr>((?:(?!<w:rPr[\s>])[\s\S])*?)<\/w:rPr>/g, (whole, body) => {
            if (body === undefined) return whole;   // a whole tracked formatting change, left as it was
            if (body.indexOf('<w:vertAlign') >= 0 || body.indexOf('<w:rPrChange') >= 0 || !/<w:sz\s[^>]*w:val="\d+"/.test(body)) return whole;
            const m = /<w:position\s+w:val="(-?\d+)"\s*\/>/.exec(body);
            if (!m) return whole;
            const v = parseInt(m[1], 10);
            if (!v) return whole;
            n++;
            return '<w:rPr>' + body + '<w:vertAlign w:val="' + (v > 0 ? 'superscript' : 'subscript') + '"/></w:rPr>';
        });
        return { xml: out, changed: n };
    }
    const MARKDOWN_OUT_PARTS = /^word\/(document|footnotes|endnotes)\.xml$/i;
    const markdownU8 = (s) => new TextEncoder().encode(s);
    /**
     * The engine's DOCX, with hidden runs removed from the body, footnotes and endnotes. Also counts what a Markdown file cannot hold (comments, tracked deletions,
     * header and footer text). Returns the bytes unchanged when nothing is hidden. The zip is rewritten with fresh local headers, edited parts STORED.
     */
    async function markdownDocxStrip(docx) {
        const fail = (reason) => markdownError(USER_TEXT_MARKDOWN_OUT_FAILED, 'MARKDOWN_FAILED', { reason });
        let dir;
        try { dir = zipDirectory(docx); } catch (e) { throw fail('docx-zip'); }
        if (dir.size > MACRO_LIMITS.maxEntries || dir.outsideFile > 0) throw fail('docx-zip');
        const part = async (name) => { const e = dir.get(name); if (!e) return null; try { return await zipEntryText(docx, e); } catch (err) { throw fail('docx-part'); } };
        const stats = { hiddenRuns: 0, comments: 0, deletions: 0, headerFooterParts: 0 };
        if (!dir.get('word/document.xml')) throw fail('docx-no-body');
        const hiddenStyles = markdownHiddenStyles(await part('word/styles.xml'));
        const edited = new Map();
        for (const [key, e] of dir) {
            if (MARKDOWN_OUT_PARTS.test(e.name)) {
                const xml = await part(key);
                if (key === 'word/document.xml') stats.deletions = (xml.match(/<w:del\b/g) || []).length;
                const r = markdownStripHiddenRuns(xml, hiddenStyles);
                const v = markdownRaisedToVertAlign(r.xml);
                if (r.removed || v.changed || r.xml !== xml) { edited.set(key, markdownU8(v.xml)); stats.hiddenRuns += r.removed; }
            } else if (key === 'word/comments.xml') stats.comments = ((await part(key)).match(/<w:comment\b/g) || []).length;
            else if (/^word\/(header|footer)\d*\.xml$/.test(key) && /<w:t(?:\s[^>]*)?>[^<]*\S/.test(await part(key))) stats.headerFooterParts++;
        }
        if (!edited.size) return { data: docx, stats };
        const items = [];
        for (const [key, e] of dir) {
            if (!macroSafeName(e.name)) throw fail('docx-name');
            const ed = edited.get(key);
            if (ed) items.push({ name: e.name, flags: e.flags & 0x800, method: 0, crc: crc32(ed), size: ed.length, data: ed, time: e.dosTime, date: e.dosDate });
            else { let raw; try { raw = macroEntryRaw(docx, e); } catch (err) { throw fail('docx-part'); } items.push({ name: e.name, flags: e.flags & 0x800, method: e.method, crc: e.crc, size: e.size, data: raw, time: e.dosTime, date: e.dosDate }); }
        }
        let bytes = 22;
        for (const it of items) bytes += 30 + it.name.length + it.data.length + 46 + it.name.length;
        if (items.length > 0xfffe || bytes > MACRO_LIMITS.maxOutBytes) throw fail('docx-large');
        const res = new Uint8Array(bytes), dv = new DataView(res.buffer);
        let pos = 0;
        for (const it of items) {
            it.offset = pos;
            dv.setUint32(pos, 0x04034b50, true); dv.setUint16(pos + 4, 20, true); dv.setUint16(pos + 6, it.flags, true); dv.setUint16(pos + 8, it.method, true);
            dv.setUint16(pos + 10, it.time, true); dv.setUint16(pos + 12, it.date, true); dv.setUint32(pos + 14, it.crc, true);
            dv.setUint32(pos + 18, it.data.length, true); dv.setUint32(pos + 22, it.size, true); dv.setUint16(pos + 26, it.name.length, true); dv.setUint16(pos + 28, 0, true);
            res.set(macroNameBytes(it.name), pos + 30); res.set(it.data, pos + 30 + it.name.length);
            pos += 30 + it.name.length + it.data.length;
        }
        const cdStart = pos;
        for (const it of items) {
            dv.setUint32(pos, 0x02014b50, true); dv.setUint16(pos + 4, 20, true); dv.setUint16(pos + 6, 20, true); dv.setUint16(pos + 8, it.flags, true); dv.setUint16(pos + 10, it.method, true);
            dv.setUint16(pos + 12, it.time, true); dv.setUint16(pos + 14, it.date, true); dv.setUint32(pos + 16, it.crc, true);
            dv.setUint32(pos + 20, it.data.length, true); dv.setUint32(pos + 24, it.size, true); dv.setUint16(pos + 28, it.name.length, true);
            dv.setUint32(pos + 42, it.offset, true);
            res.set(macroNameBytes(it.name), pos + 46);
            pos += 46 + it.name.length;
        }
        dv.setUint32(pos, 0x06054b50, true); dv.setUint16(pos + 8, items.length, true); dv.setUint16(pos + 10, items.length, true);
        dv.setUint32(pos + 12, pos - cdStart, true); dv.setUint32(pos + 16, cdStart, true);
        let back;
        try { back = zipDirectory(res); } catch (e) { throw fail('docx-rewrite'); }
        if (back.size !== items.length || back.outsideFile > 0) throw fail('docx-rewrite');
        return { data: res, stats };
    }
    /**
     * The filter on the parsed form of the DOCX, before pandoc writes Markdown: raw pieces removed and counted, links through urlVerdict (removed with the text kept
     * when removeLinks, only counted with keepLinks: the same option and defaults as everywhere), a picture never written (its description stays as text; counted).
     */
    function markdownExportFilterAst(ast, opt) {
        const removeLinks = !!(opt && opt.removeLinks), keepLinks = !!(opt && opt.keepLinks);
        const report = { rawRemoved: 0, links: [], linksKept: 0, protocolRelative: 0, picturesDropped: 0 };
        const gone = new Map();
        const stack = [ast.blocks];
        while (stack.length) {
            const v = stack.pop();
            if (Array.isArray(v)) {
                if (v.length && v.every(isNode)) {
                    const out = [];
                    // a work list: the children of a removed link or a dropped picture are judged like any other node (a nested Image, raw HTML or unsafe link must not pass)
                    const todo = v.slice().reverse();
                    const putBack = (kids) => { if (Array.isArray(kids)) for (let i = kids.length - 1; i >= 0; i--) todo.push(kids[i]); };
                    while (todo.length) {
                        const n = todo.pop();
                        if (!isNode(n)) { out.push(n); continue; }
                        const t = n.t;
                        if (t === 'RawBlock' || t === 'RawInline') { report.rawRemoved++; continue; }
                        if (t === 'Image') { report.picturesDropped++; putBack(Array.isArray(n.c) ? n.c[1] : null); continue; }
                        if (t === 'Link' && Array.isArray(n.c) && Array.isArray(n.c[2])) {
                            if (removeLinks && writeWebLink(n.c[2])) report.protocolRelative++;   // BUG-161
                            const verdict = typeof n.c[2][0] === 'string' ? urlVerdict(n.c[2][0], { picture: false }) : null;
                            if (verdict && removeLinks) { gone.set(verdict, (gone.get(verdict) || 0) + 1); putBack(n.c[1]); continue; }
                            if (verdict && keepLinks) report.linksKept++;
                        }
                        out.push(n);
                    }
                    v.length = 0;
                    for (const n of out) { v.push(n); if (n.c !== undefined && typeof n.c === 'object' && n.c !== null) stack.push(n.c); }
                } else for (const y of v) if (y && typeof y === 'object') stack.push(y);
            } else if (isNode(v) && v.c !== undefined && typeof v.c === 'object' && v.c !== null) stack.push(v.c);
        }
        ast.meta = {};   // a document's title and author are not written (no title block, no front matter)
        report.links = Array.from(gone, ([scheme, count]) => ({ scheme, count }));
        return { ast, report };
    }
    /** DOCX bytes (written by the engine) -> Markdown bytes. The caller runs this in the killable child. */
    async function markdownExport(wasmBytes, docxBytes, opt) {
        const stripped = await markdownDocxStrip(docxBytes instanceof Uint8Array ? docxBytes : new Uint8Array(docxBytes));
        const run0 = await markdownSession(wasmBytes, opt);
        // a pandoc error is worded for a DOCX -> Markdown run here, never for "this Markdown file"
        const run = (o, input) => { try { return run0(o, input); } catch (e) { if (e && e.code === 'MARKDOWN_FAILED') throw markdownError(USER_TEXT_MARKDOWN_OUT_FAILED, 'MARKDOWN_FAILED', { reason: e.reason, raw: e.raw }); throw e; } };
        const first = run({ from: 'docx', to: 'json', 'track-changes': 'accept' }, stripped.data);
        let ast;
        try { ast = JSON.parse(new TextDecoder().decode(first.stdout)); }
        catch (e) { throw markdownError(USER_TEXT_MARKDOWN_OUT_FAILED, 'MARKDOWN_FAILED', { reason: 'no-ast' }); }
        const filtered = markdownExportFilterAst(ast, opt);
        const second = run({ from: 'json', to: 'gfm', wrap: 'none' }, new TextEncoder().encode(JSON.stringify(filtered.ast)));
        return { markdown: second.stdout, report: Object.assign({}, stripped.stats, filtered.report), warnings: second.warnings };
    }
    /** The notices a Markdown OUTPUT adds to the result (text is ours, never the document's). */
    function markdownOutNotices(report) {
        const out = [];
        const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
        const r = report || {};
        if (r.hiddenRuns > 0) out.push({ id: 'markdown-out-hidden-removed', severity: 'warning', count: r.hiddenRuns, text: 'Removed ' + plural(r.hiddenRuns, 'piece', 'pieces') + ' of hidden text. Text that the document hides is not written into the Markdown file.', importance: 70 });
        if (r.picturesDropped > 0) out.push({ id: 'markdown-out-pictures-dropped', severity: 'warning', count: r.picturesDropped, text: plural(r.picturesDropped, 'picture was', 'pictures were') + ' left out: a Markdown file made here holds no pictures. Their descriptions, where the document has them, are kept as text.', importance: 60 });
        if (r.rawRemoved > 0) out.push({ id: 'markdown-out-html-removed', severity: 'info', count: r.rawRemoved, text: 'Removed ' + plural(r.rawRemoved, 'piece', 'pieces') + ' of content that Markdown can only hold as HTML.', importance: 40 });
        const left = [];
        if (r.comments > 0) left.push(plural(r.comments, 'comment', 'comments'));
        if (r.deletions > 0) left.push(plural(r.deletions, 'tracked deletion (applied: the deleted text is gone)', 'tracked deletions (applied: the deleted text is gone)'));
        if (r.headerFooterParts > 0) left.push('headers and footers');
        if (left.length) out.push({ id: 'markdown-out-left-out', severity: 'info', text: 'Not in the Markdown file: ' + left.join(', ') + '. A Markdown file keeps headings, text styling, lists, tables, links and footnotes; page layout, fonts and colours are not part of it.', importance: 30 });
        return out;
    }

    // ------------------------------------------------------------------------
    // FEAT-30 (a bug fix, owner 2026-12-11): a picture is an INPUT. JPEG, PNG and TIFF (every page of a multi-page TIFF) become a PDF, one picture
    // per page. The presentations module reads them (the Draw filters were always in it); this section is the part the engine does not do:
    //   * what a file IS, by its CONTENT (imageKindByContent; the routing never trusts the name, and never sends a picture to documents or spreadsheets),
    //   * its size and page count BEFORE the engine decodes anything (imageProbe; limits, so a hostile header cannot ask for gigabytes),
    //   * the layout: a flat ODP package the worker hands to the engine (buildImageOdp): the page is the user's paper size, turned to the picture's own
    //     orientation, the picture centred and scaled to fit inside a margin, never cropped, never stretched,
    //   * EXIF orientation: a flip happens in the placed frame (lossless), a turn is a /Rotate on the PDF page (pdfSetPageRotations: the picture is not
    //     rotated, resampled or re-encoded again by the engine; measured: a rotated frame is resampled and given a soft mask),
    //   * a multi-page TIFF is split into one single-page TIFF per page (tiffSplitPages: the strips are copied byte for byte; metadata pointer tags
    //     (EXIF, GPS, XMP, IPTC, Photoshop) are NOT copied).
    // No pixel is decoded here: only headers are read. The decoders are the engine's (libjpeg, libpng, libtiff).
    // ------------------------------------------------------------------------
    const IMAGE_EXTENSIONS = Object.freeze(['jpg', 'jpeg', 'png', 'tif', 'tiff', 'gif', 'bmp', 'webp']);
    const IMAGE_LIMITS = Object.freeze({
        maxBytes: 160 * 1024 * 1024,       // one picture file (a multi-page TIFF may be larger in total: see maxTotalBytes)
        maxTotalBytes: 400 * 1024 * 1024,
        maxPixels: 120e6,                  // width x height of ONE page: the engine holds a decoded 4-byte-per-pixel copy (measured ceiling in bugs/feat30_*.md)
        maxTotalPixels: 400e6,             // all pages of one file
        maxSide: 65535,
        maxPages: 500
    });
    const IMAGE_MARGIN_CM = 1.27;          // half an inch on every side
    const IMAGE_PAPER_CM = Object.freeze({ letter: [21.59, 27.94], a4: [21.0, 29.7] });
    const IMAGE_EXT_LABEL = Object.freeze({ jpg: 'a JPEG picture', jpeg: 'a JPEG picture', png: 'a PNG picture', tif: 'a TIFF picture', tiff: 'a TIFF picture', gif: 'a GIF picture', bmp: 'a BMP picture', webp: 'a WebP picture' });
    const USER_TEXT_IMAGE_TOO_LARGE = 'This picture is too large to convert in your browser ({what}). Try a smaller copy of it.';
    const USER_TEXT_IMAGE_DAMAGED = "This picture is damaged or isn't a kind of picture the converter can read ({why}).";
    const USER_TEXT_IMAGE_ROTATE_FAILED = "The picture was converted, but turning it upright did not work, so no file was made. Please try again.";

    function imageU8(bytes) {
        return ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            : Object.prototype.toString.call(bytes) === '[object ArrayBuffer]' ? new Uint8Array(bytes) : null;
    }
    /** 'jpeg' | 'png' | 'tiff' (classic and BigTIFF) | null, from the first bytes only. Never from a name. */
    function imageKindByContent(bytes) {
        const u = imageU8(bytes);
        if (!u || u.length < 12) return null;
        if (u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return 'jpeg';
        if (u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4e && u[3] === 0x47 && u[4] === 0x0d && u[5] === 0x0a && u[6] === 0x1a && u[7] === 0x0a) return 'png';
        if ((u[0] === 0x49 && u[1] === 0x49 && u[2] === 0x2a && u[3] === 0x00) || (u[0] === 0x4d && u[1] === 0x4d && u[2] === 0x00 && u[3] === 0x2a)) return 'tiff';
        if ((u[0] === 0x49 && u[1] === 0x49 && u[2] === 0x2b && u[3] === 0x00) || (u[0] === 0x4d && u[1] === 0x4d && u[2] === 0x00 && u[3] === 0x2b)) return 'tiff';
        // GIF: "GIF87a" / "GIF89a". WebP: "RIFF" size "WEBP". BMP: "BM", two reserved words that are zero and a known DIB header size at byte 14 (a text file
        // that starts with "BM" is not one); at least 30 bytes are needed to say so.
        if (u[0] === 0x47 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x38 && (u[4] === 0x37 || u[4] === 0x39) && u[5] === 0x61) return 'gif';
        if (u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 && u[8] === 0x57 && u[9] === 0x45 && u[10] === 0x42 && u[11] === 0x50) return 'webp';
        if (u[0] === 0x42 && u[1] === 0x4d && u.length >= 30 && u[6] === 0 && u[7] === 0 && u[8] === 0 && u[9] === 0) {
            const dib = (u[14] | (u[15] << 8) | (u[16] << 16) | (u[17] << 24)) >>> 0;
            if (dib === 12 || dib === 40 || dib === 52 || dib === 56 || dib === 64 || dib === 108 || dib === 124) return 'bmp';
        }
        return null;
    }
    /** A label for a picture format the converter does NOT read (HEIC/HEIF, AVIF; GIF, BMP and WebP are read since FEAT-30 step 3), from the first bytes; null for anything else. */
    function imageOtherKindLabel(bytes) {
        const u = imageU8(bytes);
        if (!u || u.length < 12) return null;
        const at = (o, t) => { for (let i = 0; i < t.length; i++) if (u[o + i] !== t.charCodeAt(i)) return false; return true; };
        if (at(4, 'ftyp')) {
            const brand = String.fromCharCode(u[8], u[9], u[10], u[11]);
            if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return 'a HEIC photo';
            if (/^(avif|avis)$/.test(brand)) return 'an AVIF picture';
        }
        return null;
    }
    function isImageExtension(name) {
        const m = /\.([^.\\/]+)$/.exec(String(name == null ? '' : name));
        return !!m && IMAGE_EXTENSIONS.indexOf(m[1].toLowerCase()) >= 0;
    }
    /** The part of the name after the last dot, lower-case ('' when none). */
    function imageExtensionOf(name) {
        const m = /\.([^.\\/]+)$/.exec(String(name == null ? '' : name));
        return m ? m[1].toLowerCase() : '';
    }

    // The EXIF orientation (1..8) out of a TIFF-structured block; 1 when absent or unreadable. Bounds-checked: a hostile block gives 1, never a throw.
    function exifOrientation(u, start, end) {
        try {
            if (end - start < 14) return 1;
            const le = u[start] === 0x49 && u[start + 1] === 0x49;
            if (!le && !(u[start] === 0x4d && u[start + 1] === 0x4d)) return 1;
            const r16 = (p) => (p + 2 > end) ? -1 : (le ? (u[p] | (u[p + 1] << 8)) : ((u[p] << 8) | u[p + 1]));
            const r32 = (p) => (p + 4 > end) ? -1 : (le ? ((u[p] | (u[p + 1] << 8) | (u[p + 2] << 16) | (u[p + 3] << 24)) >>> 0) : (((u[p] << 24) | (u[p + 1] << 16) | (u[p + 2] << 8) | u[p + 3]) >>> 0));
            if (r16(start + 2) !== 42) return 1;
            const ifd = r32(start + 4);
            if (ifd < 8 || ifd < 0) return 1;
            const base = start + ifd;
            const n = r16(base);
            if (n < 0 || n > 512) return 1;
            for (let i = 0; i < n; i++) {
                const p = base + 2 + i * 12;
                if (p + 12 > end) return 1;
                if (r16(p) === 0x0112) {
                    const v = r16(p + 8);
                    return (v >= 1 && v <= 8) ? v : 1;
                }
            }
        } catch (e) { /* unreadable: upright */ }
        return 1;
    }

    function imageProbeJpeg(u) {
        let i = 2, orientation = 1;
        while (i + 4 <= u.length) {
            if (u[i] !== 0xff) { i++; continue; }
            while (i < u.length && u[i] === 0xff) i++;       // fill bytes
            const m = u[i++];
            if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
            if (m === 0xd9 || m === 0xda) break;             // end of image / start of scan before any frame header
            if (i + 2 > u.length) break;
            const len = (u[i] << 8) | u[i + 1];
            if (len < 2) break;
            const segEnd = i + len;
            if (m === 0xe1 && len >= 10 && u[i + 2] === 0x45 && u[i + 3] === 0x78 && u[i + 4] === 0x69 && u[i + 5] === 0x66 && u[i + 6] === 0 && u[i + 7] === 0) {
                orientation = exifOrientation(u, i + 8, Math.min(segEnd, u.length));
            }
            const sof = (m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
            if (sof) {
                if (i + 8 > u.length) break;
                const height = (u[i + 3] << 8) | u[i + 4], width = (u[i + 5] << 8) | u[i + 6];
                if (!width || !height) return { error: { reason: 'zero-size' } };
                return { kind: 'jpeg', pages: [{ width, height, orientation }] };
            }
            i = segEnd;
        }
        return { error: { reason: 'no-frame-header' } };
    }

    function imageProbePng(u) {
        // 8-byte signature, then IHDR (length 13)
        if (u.length < 33 || u[12] !== 0x49 || u[13] !== 0x48 || u[14] !== 0x44 || u[15] !== 0x52) return { error: { reason: 'no-header' } };
        const be32 = (p) => ((u[p] * 16777216) + ((u[p + 1] << 16) | (u[p + 2] << 8) | u[p + 3]));
        const width = be32(16), height = be32(20);
        if (!width || !height) return { error: { reason: 'zero-size' } };
        let orientation = 1, p = 33;
        // chunks before the first IDAT: an eXIf chunk may carry the orientation (rare; PNG has no other orientation)
        for (let guard = 0; guard < 64 && p + 12 <= u.length; guard++) {
            const len = be32(p);
            const t = String.fromCharCode(u[p + 4], u[p + 5], u[p + 6], u[p + 7]);
            if (t === 'IDAT' || t === 'IEND') break;
            if (t === 'eXIf' && len <= 65536 && p + 8 + len <= u.length) orientation = exifOrientation(u, p + 8, p + 8 + len);
            p += 12 + len;
        }
        return { kind: 'png', pages: [{ width, height, orientation }] };
    }

    const TIFF_TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };
    // Tags whose data is a pointer to metadata the PDF must never carry: SubIFDs, EXIF, GPS, XMP, IPTC, Photoshop, interoperability.
    const TIFF_DROP_TAGS = Object.freeze([330, 34665, 34853, 700, 33723, 34377, 40965]);

    function tiffReader(u) {
        const le = u[0] === 0x49;
        const r16 = (p) => (p < 0 || p + 2 > u.length) ? -1 : (le ? (u[p] | (u[p + 1] << 8)) : ((u[p] << 8) | u[p + 1]));
        const r32 = (p) => (p < 0 || p + 4 > u.length) ? -1 : (le ? ((u[p] | (u[p + 1] << 8) | (u[p + 2] << 16) | (u[p + 3] << 24)) >>> 0) : (((u[p] << 24) | (u[p + 1] << 16) | (u[p + 2] << 8) | u[p + 3]) >>> 0));
        return { le, r16, r32 };
    }
    // The IFD chain: [{offset, entries:[{tag,type,count,valuePos}], next}] or {error}. Loops and absurd chains end it.
    function tiffIfds(u) {
        if (u.length < 8) return { error: { reason: 'truncated' } };
        const { r16, r32 } = tiffReader(u);
        if (r16(2) === 43) return { error: { reason: 'bigtiff', big: true } };
        if (r16(2) !== 42) return { error: { reason: 'no-header' } };
        const ifds = [];
        const seen = new Set();
        let off = r32(4);
        while (off > 0) {
            if (seen.has(off) || ifds.length > IMAGE_LIMITS.maxPages) return { error: { reason: ifds.length > IMAGE_LIMITS.maxPages ? 'too-many-pages' : 'ifd-loop', tooMany: ifds.length > IMAGE_LIMITS.maxPages } };
            seen.add(off);
            if (off + 2 > u.length) return { error: { reason: 'ifd-outside-file' } };
            const n = r16(off);
            if (n < 1 || n > 4096 || off + 2 + n * 12 + 4 > u.length) return { error: { reason: 'ifd-outside-file' } };
            const entries = [];
            for (let i = 0; i < n; i++) {
                const p = off + 2 + i * 12;
                entries.push({ tag: r16(p), type: r16(p + 2), count: r32(p + 4), pos: p + 8 });
            }
            const next = r32(off + 2 + n * 12);
            ifds.push({ offset: off, entries, next });
            off = next;
        }
        if (!ifds.length) return { error: { reason: 'no-image' } };
        return { ifds };
    }
    function tiffEntryValue(u, e) {
        // the first value of a SHORT/LONG entry (count 1), else -1
        const { r16, r32 } = tiffReader(u);
        if (e.count < 1) return -1;
        if (e.type === 3) return r16(e.pos);
        if (e.type === 4) return r32(e.pos);
        return -1;
    }
    function imageProbeTiff(u) {
        const c = tiffIfds(u);
        if (c.error) return { error: c.error };
        const pages = [];
        for (const ifd of c.ifds) {
            let width = 0, height = 0, orientation = 1;
            for (const e of ifd.entries) {
                if (e.tag === 256) width = tiffEntryValue(u, e);
                else if (e.tag === 257) height = tiffEntryValue(u, e);
                else if (e.tag === 274) { const v = tiffEntryValue(u, e); orientation = (v >= 1 && v <= 8) ? v : 1; }
            }
            if (!(width > 0) || !(height > 0)) return { error: { reason: 'no-size' } };
            pages.push({ width, height, orientation });
        }
        return { kind: 'tiff', pages };
    }

    /**
     * What a picture file is, from its header only: {kind, pages:[{width,height,orientation}]} or {error:{reason}} (damaged or unsupported), or null (not a picture).
     * Nothing is decoded; every read is bounds-checked and a malformed header gives an error, never a throw.
     */

    // ---- GIF, BMP, WebP (FEAT-30 step 3): a size from the header (never a decode), the first frame of an animation ----
    function imageProbeGif(u) {
        const n = u.length;
        if (n < 13) return { error: { reason: 'no-frame-header' } };
        const screenW = u[6] | (u[7] << 8), screenH = u[8] | (u[9] << 8);
        let p = 13;
        if (u[10] & 0x80) p += 3 * (1 << ((u[10] & 7) + 1));
        let first = null, frames = 0, blocks = 0;
        // walk the blocks to the first two image descriptors: the second one says the file is animated; an unreadable walk is judged by the screen alone
        while (p < n && blocks++ < 100000) {
            const b = u[p];
            if (b === 0x3b) break;
            if (b === 0x21) {                                   // extension: label, then sub-blocks
                p += 2;
                while (p < n && u[p] !== 0) p += u[p] + 1;
                p++;
            } else if (b === 0x2c) {                            // image descriptor
                if (p + 10 > n) break;
                frames++;
                if (!first) first = { width: u[p + 5] | (u[p + 6] << 8), height: u[p + 7] | (u[p + 8] << 8) };
                if (frames >= 2) break;
                const packed = u[p + 9];
                p += 10;
                if (packed & 0x80) p += 3 * (1 << ((packed & 7) + 1));
                p++;                                            // LZW minimum code size
                while (p < n && u[p] !== 0) p += u[p] + 1;
                p++;
            } else break;
        }
        // The engine draws the whole logical screen; a frame larger than it (a damaged header) is taken as it is, and the larger claim of the two is what the limits judge.
        // (Measured: the engine stretches a first frame that is smaller than the screen over the whole screen, so such a picture is laid out by the FRAME's own shape.)
        let width = screenW, height = screenH;
        if (first && first.width && first.height && (first.width !== screenW || first.height !== screenH)) { width = first.width; height = first.height; }
        if (!width || !height) return { error: { reason: 'zero-size' } };
        // a header that claims a huge screen over a small frame is still judged on the larger claim (the engine may allocate for it)
        const claim = Math.max(screenW * screenH, width * height);
        return { kind: 'gif', pages: [{ width, height, orientation: 1 }], animated: frames >= 2, claimPixels: claim };
    }
    function imageProbeBmp(u) {
        const i32 = (o) => (u[o] | (u[o + 1] << 8) | (u[o + 2] << 16) | (u[o + 3] << 24));
        const dib = i32(14) >>> 0;
        let width, height, bpp, comp = 0;
        if (dib === 12) { width = u[18] | (u[19] << 8); height = u[20] | (u[21] << 8); bpp = u[24] | (u[25] << 8); }
        else { if (u.length < 14 + 40) return { error: { reason: 'no-frame-header' } }; width = i32(18); height = i32(22); bpp = u[28] | (u[29] << 8); comp = i32(30) >>> 0; }
        if (height < 0) height = -height;                       // top-down
        if (width <= 0 || !height) return { error: { reason: 'zero-size' } };
        return { kind: 'bmp', pages: [{ width, height, orientation: 1 }], bmp: { bpp, comp, offset: (u[10] | (u[11] << 8) | (u[12] << 16) | (u[13] << 24)) >>> 0 } };
    }
    function imageProbeWebp(u) {
        const n = u.length;
        const le32 = (o) => ((u[o] | (u[o + 1] << 8) | (u[o + 2] << 16) | (u[o + 3] << 24)) >>> 0);
        const le24 = (o) => u[o] | (u[o + 1] << 8) | (u[o + 2] << 16);
        let width = 0, height = 0, animated = false, orientation = 1, p = 12, chunks = 0, sized = false, claim = 0, bad = null;
        // The size a bitstream header (VP8 / VP8L) claims. The engine decodes THAT, whatever the VP8X canvas says, so every one is judged (WAF F1: a 100 x 100 canvas over a
        // 16384 x 16384 VP8L passed the pixel limit when only the canvas was read); `claim` is the largest area claimed anywhere, as for a GIF.
        const bitstream = (tag, d, end) => {
            if (tag === 'VP8 ' && d + 10 <= end) {
                if (u[d + 3] !== 0x9d || u[d + 4] !== 0x01 || u[d + 5] !== 0x2a) { bad = bad || 'no-frame-header'; return null; }
                return [(u[d + 6] | (u[d + 7] << 8)) & 0x3fff, (u[d + 8] | (u[d + 9] << 8)) & 0x3fff];
            }
            if (tag === 'VP8L' && d + 5 <= end) {
                if (u[d] !== 0x2f) { bad = bad || 'no-frame-header'; return null; }
                const b = u[d + 1] | (u[d + 2] << 8) | (u[d + 3] << 16) | (u[d + 4] << 24);
                return [1 + (b & 0x3fff), 1 + ((b >>> 14) & 0x3fff)];
            }
            return null;
        };
        const note = (wh) => { if (wh) claim = Math.max(claim, wh[0] * wh[1]); return wh; };
        while (p + 8 <= n && chunks++ < 64) {
            const tag = String.fromCharCode(u[p], u[p + 1], u[p + 2], u[p + 3]);
            const len = le32(p + 4), d = p + 8;
            if (tag === 'VP8X' && len >= 10 && d + 10 <= n) {
                animated = (u[d] & 0x02) !== 0;
                width = 1 + le24(d + 4); height = 1 + le24(d + 7); sized = true; claim = Math.max(claim, width * height);
            } else if (tag === 'VP8 ' || tag === 'VP8L') {
                const wh = note(bitstream(tag, d, n));
                if (wh && !sized) { width = wh[0]; height = wh[1]; sized = true; }
            } else if (tag === 'ANMF' && len >= 16 && d + 16 <= n) {
                claim = Math.max(claim, (1 + le24(d + 6)) * (1 + le24(d + 9)));          // the frame's own size
                const end = Math.min(n, d + len);
                let q = d + 16, k = 0;
                while (q + 8 <= end && k++ < 16) {                                       // the frame's own bitstream headers
                    const t = String.fromCharCode(u[q], u[q + 1], u[q + 2], u[q + 3]), l = le32(q + 4);
                    note(bitstream(t, q + 8, end));
                    if (l > n) break;
                    q += 8 + l + (l & 1);
                }
            } else if (tag === 'EXIF' && d + len <= n) {
                const s0 = (len >= 6 && u[d] === 0x45 && u[d + 1] === 0x78 && u[d + 2] === 0x69 && u[d + 3] === 0x66) ? d + 6 : d;   // an optional "Exif\0\0" prefix
                orientation = exifOrientation(u, s0, d + len);
            }
            if (len > n) break;
            p = d + len + (len & 1);
        }
        if (!sized) return { error: { reason: bad || 'no-frame-header' } };
        if (!width || !height) return { error: { reason: 'zero-size' } };
        return { kind: 'webp', pages: [{ width, height, orientation }], animated, claimPixels: claim };
    }

    /**
     * The first frame of an animated WebP as a still WebP, or null when it cannot be made without compositing: the engine does not read an animated WebP. Only a first frame
     * that covers the whole canvas is taken (its x, y are 0 and its size is the canvas'); its image data are copied byte for byte (ALPH, VP8, VP8L), nothing is decoded.
     */
    function webpFirstFrame(bytes) {
        const u = imageU8(bytes);
        if (!u || u.length < 30 || imageKindByContent(u) !== 'webp') return null;
        try {
            const le32 = (o) => ((u[o] | (u[o + 1] << 8) | (u[o + 2] << 16) | (u[o + 3] << 24)) >>> 0);
            const le24 = (o) => u[o] | (u[o + 1] << 8) | (u[o + 2] << 16);
            let p = 12, canvasW = 0, canvasH = 0, chunks = 0;
            while (p + 8 <= u.length && chunks++ < 64) {
                const tag = String.fromCharCode(u[p], u[p + 1], u[p + 2], u[p + 3]), len = le32(p + 4), d = p + 8;
                if (len > u.length || d + len > u.length) return null;
                if (tag === 'VP8X') { canvasW = 1 + le24(d + 4); canvasH = 1 + le24(d + 7); }
                if (tag === 'ANMF') {
                    if (len < 16 + 8 || !canvasW) return null;
                    const x = 2 * le24(d), y = 2 * le24(d + 3), w = 1 + le24(d + 6), h = 1 + le24(d + 9);
                    if (x !== 0 || y !== 0 || w !== canvasW || h !== canvasH) return null;
                    const data = u.subarray(d + 16, d + len);
                    let alpha = false, ok = false, q = 0;
                    while (q + 8 <= data.length) {
                        const t = String.fromCharCode(data[q], data[q + 1], data[q + 2], data[q + 3]);
                        const l = (data[q + 4] | (data[q + 5] << 8) | (data[q + 6] << 16) | (data[q + 7] << 24)) >>> 0;
                        if (q + 8 + l > data.length) return null;
                        if (t === 'ALPH' || t === 'VP8L') alpha = true;
                        if (t === 'VP8 ' || t === 'VP8L') ok = true;
                        q += 8 + l + (l & 1);
                    }
                    if (!ok) return null;
                    const vp8x = new Uint8Array(18);
                    vp8x.set([0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, alpha ? 0x10 : 0, 0, 0, 0], 0);
                    vp8x[12] = (canvasW - 1) & 255; vp8x[13] = ((canvasW - 1) >> 8) & 255; vp8x[14] = ((canvasW - 1) >> 16) & 255;
                    vp8x[15] = (canvasH - 1) & 255; vp8x[16] = ((canvasH - 1) >> 8) & 255; vp8x[17] = ((canvasH - 1) >> 16) & 255;
                    const body = 4 + vp8x.length + data.length;
                    const out = new Uint8Array(8 + body);
                    out.set([0x52, 0x49, 0x46, 0x46, body & 255, (body >>> 8) & 255, (body >>> 16) & 255, (body >>> 24) & 255, 0x57, 0x45, 0x42, 0x50], 0);
                    out.set(vp8x, 12); out.set(data, 12 + vp8x.length);
                    return out;
                }
                p = d + len + (len & 1);
            }
        } catch (e) { /* not a frame we can lift */ }
        return null;
    }

    function imageProbe(bytes) {
        const u = imageU8(bytes);
        const kind = imageKindByContent(u);
        if (!kind) return null;
        try {
            return kind === 'jpeg' ? imageProbeJpeg(u) : kind === 'png' ? imageProbePng(u) : kind === 'gif' ? imageProbeGif(u) : kind === 'bmp' ? imageProbeBmp(u) : kind === 'webp' ? imageProbeWebp(u) : imageProbeTiff(u);
        } catch (e) { return { error: { reason: 'unreadable' } }; }
    }

    /** The refusal for a picture over the limits, or null: {code:'IMAGE_TOO_LARGE', message, reason}. Limits are on the HEADER's claim, before any decode. */
    function imageLimitError(bytes, probe) {
        const u = imageU8(bytes);
        const L = IMAGE_LIMITS;
        const fail = (reason, what) => ({ code: 'IMAGE_TOO_LARGE', reason, message: USER_TEXT_IMAGE_TOO_LARGE.replace('{what}', what) });
        if (u && u.length > L.maxTotalBytes) return fail('bytes', 'the file is over ' + Math.round(L.maxTotalBytes / 1048576) + ' MB');
        if (!probe || probe.error || !probe.pages) return null;
        if (probe.pages.length > L.maxPages) return fail('pages', 'it has more than ' + L.maxPages + ' pages');
        let total = 0;
        for (const p of probe.pages) {
            if (p.width > L.maxSide || p.height > L.maxSide) return fail('side', 'one side is over ' + L.maxSide + ' pixels');
            const px = Math.max(p.width * p.height, probe.claimPixels || 0);
            if (px > L.maxPixels) return fail('pixels', 'one page has ' + Math.round(px / 1e6) + ' million pixels, the limit is ' + Math.round(L.maxPixels / 1e6) + ' million');
            total += px;
        }
        if (total > L.maxTotalPixels) return fail('total-pixels', 'together the pages have ' + Math.round(total / 1e6) + ' million pixels, the limit is ' + Math.round(L.maxTotalPixels / 1e6) + ' million');
        if (probe.pages.length === 1 && u && u.length > L.maxBytes) return fail('bytes', 'the file is over ' + Math.round(L.maxBytes / 1048576) + ' MB');
        return null;
    }
    /** A damaged or unsupported picture: {code:'NOT_A_DOCUMENT'|'IMAGE_TOO_LARGE'..., message, reason}. */
    function imageDamagedError(probe, ext) {
        const r = probe && probe.error && probe.error.reason;
        if (r === 'bigtiff') return { code: 'UNSUPPORTED_FORMAT', reason: 'bigtiff', message: "This TIFF uses the BigTIFF layout (files over 4 GB), which the converter can't read." };
        if (r === 'too-many-pages') return imageLimitError(null, { pages: new Array(IMAGE_LIMITS.maxPages + 1).fill({ width: 1, height: 1 }) });
        return { code: 'DAMAGED_FILE', reason: 'image-' + (r || 'unreadable'), ext: ext || '', message: USER_TEXT_IMAGE_DAMAGED.replace('{why}', (r || 'unreadable').replace(/-/g, ' ')) };
    }

    // ---- TIFF: one single-page TIFF per page, the image data copied byte for byte ----
    /**
     * Splits a TIFF into one single-page TIFF per IFD. Returns [Uint8Array,...] or null (not splittable: BigTIFF, damaged, or an unusual layout the
     * caller then hands to the engine whole). The strips/tiles (and an old-style JPEG stream) are copied unchanged; only the offsets are rewritten.
     */
    function tiffSplitPages(bytes) {
        const u = imageU8(bytes);
        if (!u || imageKindByContent(u) !== 'tiff') return null;
        const c = tiffIfds(u);
        if (c.error) return null;
        const { le, r16, r32 } = tiffReader(u);
        const out = [];
        let budget = 0;
        for (const ifd of c.ifds) {
            const keep = ifd.entries.filter((e) => TIFF_DROP_TAGS.indexOf(e.tag) < 0);
            const get = (tag) => keep.find((e) => e.tag === tag);
            // the data blocks this page owns: [{src, len}] in a fixed order, plus each entry's rewritten value
            const blocks = [];
            const addBlock = (src, len) => {
                if (src < 0 || len < 0 || src + len > u.length) throw new Error('block outside file');
                blocks.push({ src, len });
                budget += len;
                if (budget > IMAGE_LIMITS.maxTotalBytes) throw new Error('too big');
                return blocks.length - 1;
            };
            const entryBlocks = new Map();       // entry -> array of block indexes (offset arrays) or [idx] for one external value
            const isOffsets = (e) => e.tag === 273 || e.tag === 324;
            const countsTag = (e) => e.tag === 273 ? 279 : 325;
            try {
                for (const e of keep) {
                    const sz = TIFF_TYPE_SIZE[e.type];
                    if (!sz) throw new Error('unknown type');
                    const total = sz * e.count;
                    if (isOffsets(e)) {
                        const ce = get(countsTag(e));
                        if (!ce || ce.count !== e.count) throw new Error('offsets without counts');
                        const offs = [], cnts = [];
                        for (let i = 0; i < e.count; i++) {
                            const op = total > 4 ? r32(e.pos) + i * sz : e.pos + i * sz;
                            const cs = TIFF_TYPE_SIZE[ce.type];
                            const cp = cs * ce.count > 4 ? r32(ce.pos) + i * cs : ce.pos + i * cs;
                            offs.push(sz === 2 ? r16(op) : r32(op));
                            cnts.push(cs === 2 ? r16(cp) : r32(cp));
                        }
                        entryBlocks.set(e, offs.map((o, i) => addBlock(o, cnts[i])));
                    } else if (e.tag === 513) {
                        const l = get(514);
                        if (!l) throw new Error('jpeg without length');
                        entryBlocks.set(e, [addBlock(r32(e.pos), tiffEntryValue(u, l))]);
                    } else if (e.tag === 514) {
                        entryBlocks.set(e, []);
                    } else if (total > 4) {
                        entryBlocks.set(e, [addBlock(r32(e.pos), total)]);
                    }
                }
            } catch (err) { return null; }
            // layout: header(8) | data blocks (each even-aligned) | IFD
            const w16 = (a, p, v) => { if (le) { a[p] = v & 255; a[p + 1] = (v >> 8) & 255; } else { a[p] = (v >> 8) & 255; a[p + 1] = v & 255; } };
            const w32 = (a, p, v) => { if (le) { a[p] = v & 255; a[p + 1] = (v >>> 8) & 255; a[p + 2] = (v >>> 16) & 255; a[p + 3] = (v >>> 24) & 255; } else { a[p] = (v >>> 24) & 255; a[p + 1] = (v >>> 16) & 255; a[p + 2] = (v >>> 8) & 255; a[p + 3] = v & 255; } };
            let pos = 8;
            const dstOf = blocks.map((b) => { const d = pos; pos += b.len + (b.len & 1); return d; });
            // the offset ARRAYS (strip offsets for more than one strip) are blocks of their own, written after the data
            const arrayPos = new Map();
            for (const e of keep) {
                if (isOffsets(e) && e.count > 1) { arrayPos.set(e, pos); pos += e.count * 4; }
                else if (isOffsets(e)) { /* single offset lives in the entry */ }
            }
            const ifdAt = pos;
            const n = keep.length;
            const total = ifdAt + 2 + n * 12 + 4;
            const buf = new Uint8Array(total);
            buf[0] = u[0]; buf[1] = u[1]; w16(buf, 2, 42); w32(buf, 4, ifdAt);
            blocks.forEach((b, i) => buf.set(u.subarray(b.src, b.src + b.len), dstOf[i]));
            w16(buf, ifdAt, n);
            keep.forEach((e, idx) => {
                const p = ifdAt + 2 + idx * 12;
                const sz = TIFF_TYPE_SIZE[e.type];
                w16(buf, p, e.tag);
                if (isOffsets(e)) {
                    const idxs = entryBlocks.get(e);
                    w16(buf, p + 2, 4); w32(buf, p + 4, e.count);       // LONG offsets
                    if (e.count === 1) w32(buf, p + 8, dstOf[idxs[0]]);
                    else { const ap = arrayPos.get(e); w32(buf, p + 8, ap); idxs.forEach((bi, k) => w32(buf, ap + k * 4, dstOf[bi])); }
                } else if (e.tag === 513) {
                    w16(buf, p + 2, 4); w32(buf, p + 4, 1); w32(buf, p + 8, dstOf[entryBlocks.get(e)[0]]);
                } else if (sz * e.count > 4) {
                    w16(buf, p + 2, e.type); w32(buf, p + 4, e.count); w32(buf, p + 8, dstOf[entryBlocks.get(e)[0]]);
                } else {
                    w16(buf, p + 2, e.type); w32(buf, p + 4, e.count);
                    for (let k = 0; k < 4; k++) buf[p + 8 + k] = u[e.pos + k];       // inline value, as it was
                }
            });
            out.push(buf);
        }
        // a 273/324 entry rewritten above as LONG: a count-compatible strip-byte-counts entry keeps its own type and values (inline or external), which is fine
        return out;
    }

    // ---- the zip package for the engine ----
    function imageZip(entries) {
        // STORED entries, no data descriptors: [{name, data(Uint8Array)}]
        const enc = new TextEncoder();
        const parts = [];
        const central = [];
        let off = 0;
        for (const en of entries) {
            const name = enc.encode(en.name);
            const crc = crc32(en.data);
            const lh = new Uint8Array(30 + name.length);
            const dv = new DataView(lh.buffer);
            dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0x0800, true); dv.setUint16(8, 0, true);
            dv.setUint16(10, 0, true); dv.setUint16(12, 0x21, true);                // fixed time/date: deterministic output
            dv.setUint32(14, crc, true); dv.setUint32(18, en.data.length, true); dv.setUint32(22, en.data.length, true);
            dv.setUint16(26, name.length, true); dv.setUint16(28, 0, true);
            lh.set(name, 30);
            parts.push(lh, en.data);
            const ch = new Uint8Array(46 + name.length);
            const cv = new DataView(ch.buffer);
            cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true);
            cv.setUint16(12, 0, true); cv.setUint16(14, 0x21, true); cv.setUint32(16, crc, true); cv.setUint32(20, en.data.length, true); cv.setUint32(24, en.data.length, true);
            cv.setUint16(28, name.length, true); cv.setUint32(42, off, true);
            ch.set(name, 46);
            central.push(ch);
            off += lh.length + en.data.length;
        }
        let csize = 0;
        for (const c of central) csize += c.length;
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true); ev.setUint32(12, csize, true); ev.setUint32(16, off, true);
        const all = parts.concat(central, [eocd]);
        let size = 0;
        for (const a of all) size += a.length;
        const out = new Uint8Array(size);
        let p = 0;
        for (const a of all) { out.set(a, p); p += a.length; }
        return out;
    }

    /**
     * EXIF orientation -> how to put the picture upright without touching its pixels:
     *   rotate: degrees clockwise, applied to the PDF page (/Rotate)
     *   flip:   'h' | 'v' | null, applied to the frame the picture sits in (in the picture's own, stored, orientation)
     * 1 upright; 2 mirrored left-right; 3 turned 180; 4 mirrored top-bottom; 5 transposed; 6 turned 90 clockwise; 7 transverse; 8 turned 90 counter-clockwise.
     * (5 = a vertical flip of the stored picture, then 90 clockwise; 7 = a horizontal flip, then 90 clockwise: each checked against the pixel maps in the unit test.)
     */
    const IMAGE_ORIENTATION_PLAN = Object.freeze({
        1: { rotate: 0, flip: null }, 2: { rotate: 0, flip: 'h' }, 3: { rotate: 180, flip: null }, 4: { rotate: 0, flip: 'v' },
        5: { rotate: 90, flip: 'v' }, 6: { rotate: 90, flip: null }, 7: { rotate: 90, flip: 'h' }, 8: { rotate: 270, flip: null }
    });

    function imageOdpMime(ext) { return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'bmp' ? 'image/bmp' : ext === 'webp' ? 'image/webp' : 'image/tiff'; }
    const imageNum = (v) => (Math.round(v * 10000) / 10000).toString();

    /**
     * The flat layout the engine converts: an ODP package, one slide per picture, ONE page size for all (the engine has one slide size per document):
     * the user's paper (a4 | letter), turned to the first picture's own shape, every picture centred and scaled to fit inside the margin.
     * pictures: [{ext:'jpg'|'png'|'tif', data:Uint8Array, width, height, orientation}]. Returns {odp:Uint8Array, rotations:[0|90|180|270,...]}.
     */
    function buildImageOdp(pictures, paper) {
        const dims = IMAGE_PAPER_CM[paper] || IMAGE_PAPER_CM.letter;
        const first = pictures[0];
        const plan0 = IMAGE_ORIENTATION_PLAN[first.orientation] || IMAGE_ORIENTATION_PLAN[1];
        // the page the engine sees is in the STORED shape; a quarter turn of the PDF page then shows it as the picture is meant to be seen
        const storedLandscape = first.width > first.height;
        let pw = dims[0], ph = dims[1];
        if (storedLandscape) { pw = dims[1]; ph = dims[0]; }
        void plan0;
        const m = IMAGE_MARGIN_CM;
        const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
        const NS = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
            'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
            'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
            'xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" ';
        const entries = [{ name: 'mimetype', data: new TextEncoder().encode('application/vnd.oasis.opendocument.presentation') }];
        let body = '', man = '';
        const rotations = [];
        pictures.forEach((pic, i) => {
            const plan = IMAGE_ORIENTATION_PLAN[pic.orientation] || IMAGE_ORIENTATION_PLAN[1];
            const name = 'Pictures/p' + (i + 1) + '.' + pic.ext;
            entries.push({ name, data: pic.data });
            man += '<manifest:file-entry manifest:full-path="' + name + '" manifest:media-type="' + imageOdpMime(pic.ext) + '"/>';
            const s = Math.min((pw - 2 * m) / pic.width, (ph - 2 * m) / pic.height);
            const w = pic.width * s, h = pic.height * s;
            const x = (pw - w) / 2, y = (ph - h) / 2;
            let fr = 'svg:width="' + imageNum(w) + 'cm" svg:height="' + imageNum(h) + 'cm"';
            if (plan.flip === 'h') fr += ' draw:transform="matrix(-1 0 0 1 ' + imageNum(x + w) + 'cm ' + imageNum(y) + 'cm)"';
            else if (plan.flip === 'v') fr += ' draw:transform="matrix(1 0 0 -1 ' + imageNum(x) + 'cm ' + imageNum(y + h) + 'cm)"';
            else fr = 'svg:x="' + imageNum(x) + 'cm" svg:y="' + imageNum(y) + 'cm" ' + fr;
            body += '<draw:page draw:name="page' + (i + 1) + '" draw:master-page-name="Default" draw:style-name="dp1"><draw:frame draw:style-name="gr1" ' + fr + '>' +
                '<draw:image xlink:href="' + esc(name) + '" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame></draw:page>';
            rotations.push(plan.rotate);
        });
        const orient = pw > ph ? 'landscape' : 'portrait';
        // the empty <office:styles/> is REQUIRED: without it the engine ignores the page layout and uses its 16:9 slide (measured)
        const styles = '<?xml version="1.0" encoding="UTF-8"?><office:document-styles ' + NS + 'office:version="1.3"><office:styles/><office:automatic-styles>' +
            '<style:page-layout style:name="PL0"><style:page-layout-properties fo:margin-top="0cm" fo:margin-bottom="0cm" fo:margin-left="0cm" fo:margin-right="0cm" ' +
            'fo:page-width="' + imageNum(pw) + 'cm" fo:page-height="' + imageNum(ph) + 'cm" style:print-orientation="' + orient + '"/></style:page-layout></office:automatic-styles>' +
            '<office:master-styles><style:master-page style:name="Default" style:page-layout-name="PL0" draw:style-name="dp1"/></office:master-styles></office:document-styles>';
        const content = '<?xml version="1.0" encoding="UTF-8"?><office:document-content ' + NS + 'office:version="1.3"><office:automatic-styles>' +
            '<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties presentation:background-visible="false" presentation:background-objects-visible="false" draw:fill="none"/></style:style>' +
            '<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:stroke="none" draw:fill="none" fo:padding-top="0cm" fo:padding-bottom="0cm" fo:padding-left="0cm" fo:padding-right="0cm"/></style:style>' +
            '</office:automatic-styles><office:body><office:presentation>' + body + '</office:presentation></office:body></office:document-content>';
        const manifest = '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
            '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/>' +
            '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>' + man + '</manifest:manifest>';
        const te = new TextEncoder();
        entries.push({ name: 'styles.xml', data: te.encode(styles) }, { name: 'content.xml', data: te.encode(content) }, { name: 'META-INF/manifest.xml', data: te.encode(manifest) });
        return { odp: imageZip(entries), rotations, pageCm: [pw, ph] };
    }

    /**
     * The pictures of one input file, ready for buildImageOdp: [{ext, data, width, height, orientation}] or {error}. A multi-page TIFF is split;
     * a TIFF that cannot be split is handed to the engine whole (it prints every page itself, portrait, one picture per page).
     */
    function imagePictures(bytes, fileName) {
        const u = imageU8(bytes);
        const probe = imageProbe(u);
        if (!probe) return { error: { code: 'NOT_A_DOCUMENT', reason: 'not-this-type', message: "This file isn't a picture the converter can read." } };
        if (probe.error) return { error: imageDamagedError(probe, imageExtensionOf(fileName)) };
        const lim = imageLimitError(u, probe);
        if (lim) return { error: lim };
        if (probe.kind === 'tiff' && probe.pages.length > 1) {
            const parts = tiffSplitPages(u);
            if (parts && parts.length === probe.pages.length) {
                return { probe, pictures: parts.map((d, i) => ({ ext: 'tif', data: d, width: probe.pages[i].width, height: probe.pages[i].height, orientation: probe.pages[i].orientation })) };
            }
            return { probe, whole: true };
        }
        const p = probe.pages[0];
        let data = u;
        if (probe.kind === 'webp' && probe.animated) {       // the engine does not read an animated WebP: the first frame is lifted out as a still (bytes copied, nothing decoded)
            data = webpFirstFrame(u);
            if (!data) return { error: { code: 'UNSUPPORTED_FORMAT', reason: 'animated-webp', message: "This is an animated WebP picture, and the converter can't read its frames. Save a still copy of it as a JPEG or PNG and try again." } };
        }
        return { probe, pictures: [{ ext: ({ jpeg: 'jpg', png: 'png', gif: 'gif', bmp: 'bmp', webp: 'webp' })[probe.kind] || 'tif', data, width: p.width, height: p.height, orientation: p.orientation }] };
    }

    // ---- FEAT-30 hardening: say so when the engine could not read a picture, and when the file itself is cut short ----
    const USER_TEXT_IMAGE_NOT_READ = "The converter couldn't read this picture, so no PDF was made. It may be damaged or use an encoding the converter doesn't support. Try saving it again as a JPEG or PNG.";
    const USER_TEXT_IMAGES_NOT_READ_ALL = "The converter couldn't read any of the pictures in this file, so no PDF was made. They may be damaged or use an encoding the converter doesn't support. Try saving them again as JPEG or PNG.";

    /** How many image objects ("/Subtype /Image") the PDF holds: the pictures the engine managed to read and draw. null when the bytes are not an array. */
    function pdfImageObjectCount(bytes) {
        const u = imageU8(bytes);
        if (!u) return null;
        const L = u.length;
        let n = 0, masks = 0;
        for (let i = 0; i + 8 < L; i++) {
            if (u[i] !== 0x2f || u[i + 1] !== 0x53) continue;                                   // "/S"
            if (u[i + 2] === 0x4d && u[i + 3] === 0x61 && u[i + 4] === 0x73 && u[i + 5] === 0x6b) {   // "/SMask N 0 R": a soft mask is an image object too, never a picture of its own
                let k = i + 6;
                while (k < L && (u[k] === 0x20 || u[k] === 0x0a || u[k] === 0x0d)) k++;
                if (u[k] >= 0x30 && u[k] <= 0x39) masks++;
                continue;
            }
            if (u[i + 2] !== 0x75 || u[i + 3] !== 0x62 || u[i + 4] !== 0x74 || u[i + 5] !== 0x79 || u[i + 6] !== 0x70 || u[i + 7] !== 0x65) continue;   // "ubtype"
            let j = i + 8;
            while (j < L && (u[j] === 0x20 || u[j] === 0x0a || u[j] === 0x0d)) j++;
            if (u[j] === 0x2f && u[j + 1] === 0x49 && u[j + 2] === 0x6d && u[j + 3] === 0x61 && u[j + 4] === 0x67 && u[j + 5] === 0x65 && !(u[j + 6] >= 0x41 && u[j + 6] <= 0x7a)) n++;
        }
        return Math.max(0, n - masks);
    }
    /** How many of the pictures differ in their bytes (the engine draws two identical ones from ONE image object). Length plus a sample of both ends. */
    function imageDistinctCount(pictures) {
        const seen = new Set();
        for (const pic of pictures || []) {
            const d = pic && pic.data;
            if (!d) continue;
            let h = 2166136261 >>> 0;
            const step = (a, b) => { for (let i = a; i < b; i++) { h ^= d[i]; h = Math.imul(h, 16777619) >>> 0; } };
            step(0, Math.min(d.length, 65536));
            step(Math.max(0, d.length - 65536), d.length);
            seen.add(d.length + ':' + h);
        }
        return seen.size;
    }
    /**
     * After the engine: did it draw the pictures? The engine makes a blank page for a picture it cannot decode (an unusual TIFF codec, a 12-bit JPEG, a
     * zero-sized strip table ...) and reports success; a PDF with no image object at all is therefore REFUSED (IMAGE_NOT_READ), and one with fewer image objects than
     * distinct pictures says how many pages are blank (notice `pictures-not-read`; not asked when a page range cut the list, since the count is then unknown).
     * Returns null (fine), {error:{code,message,reason}} or {notice}. Soft masks are subtracted (one /SMask reference per masked picture), so a picture counts once.
     */
    function imageOutputCheck(pdfBytes, pictures, opts) {
        const count = pdfImageObjectCount(pdfBytes);
        if (count === null) return null;
        const many = pictures && pictures.length > 1;
        if (count === 0) return { error: { code: 'IMAGE_NOT_READ', reason: 'no-image-drawn', message: many ? USER_TEXT_IMAGES_NOT_READ_ALL : USER_TEXT_IMAGE_NOT_READ } };
        if (!pictures || !pictures.length || (opts && opts.ranged)) return null;
        const want = imageDistinctCount(pictures);
        if (count < want) {
            const missing = want - count;
            const text = missing === 1
                ? 'One picture in this file could not be read. Its page in the PDF is blank.'
                : `${missing} pictures in this file could not be read. Their pages in the PDF are blank.`;
            return { notice: { id: 'pictures-not-read', severity: 'warning', text, count: missing, importance: 75 } };
        }
        return null;
    }

    // A picture file that stops before its own data do: JPEG with no end marker in its last 4 KiB, PNG with no IEND, a TIFF strip that starts or ends outside the file.
    function tiffEntryNumbers(u, e, cap) {
        const sz = TIFF_TYPE_SIZE[e.type];
        if (!(e.type === 3 || e.type === 4) || !sz || !(e.count >= 1) || e.count > cap) return null;
        const { r16, r32 } = tiffReader(u);
        const at = (e.count * sz <= 4) ? e.pos : r32(e.pos);
        if (at < 0 || at + e.count * sz > u.length) return null;
        const out = [];
        for (let i = 0; i < e.count; i++) out.push(e.type === 3 ? r16(at + i * 2) : r32(at + i * 4));
        return out;
    }
    function imageIncomplete(bytes, probe) {
        const u = imageU8(bytes);
        if (!u || !probe || probe.error) return false;
        try {
            if (probe.kind === 'png') {
                const from = Math.max(0, u.length - 64);
                for (let i = from; i + 4 <= u.length; i++) if (u[i] === 0x49 && u[i + 1] === 0x45 && u[i + 2] === 0x4e && u[i + 3] === 0x44) return false;
                return true;
            }
            if (probe.kind === 'jpeg') {
                const from = Math.max(2, u.length - 4096);
                for (let i = u.length - 2; i >= from; i--) if (u[i] === 0xff && u[i + 1] === 0xd9) return false;
                return true;
            }
            if (probe.kind === 'gif') {                        // no trailer byte (0x3B) where the last block ends: cut short (a file with a few stray bytes after it is not)
                const from = Math.max(13, u.length - 16);
                for (let i = u.length - 1; i >= from; i--) if (u[i] === 0x3b) return false;
                return true;
            }
            if (probe.kind === 'webp') {                        // the RIFF size says how long the file should be
                const want = ((u[4] | (u[5] << 8) | (u[6] << 16) | (u[7] << 24)) >>> 0) + 8;
                return want > u.length;
            }
            if (probe.kind === 'bmp') {                         // uncompressed rows that the pixel array needs but the file does not have (RLE and embedded JPEG/PNG: the engine decides)
                const b = probe.bmp, pg = probe.pages[0];
                if (!b || (b.comp !== 0 && b.comp !== 3) || !b.bpp) return false;
                const stride = Math.floor((pg.width * b.bpp + 31) / 32) * 4;
                return b.offset + stride * pg.height > u.length;
            }
            if (probe.kind === 'tiff') {
                const c = tiffIfds(u);
                if (c.error) return false;
                for (const ifd of c.ifds) {
                    let offs = null, cnts = null;
                    for (const e of ifd.entries) {
                        if (e.tag === 273) offs = tiffEntryNumbers(u, e, 100000);
                        else if (e.tag === 279) cnts = tiffEntryNumbers(u, e, 100000);
                    }
                    if (!offs || !cnts || offs.length !== cnts.length) continue;   // tiled, absent or odd tags: the engine decides
                    for (let i = 0; i < offs.length; i++) if (offs[i] + cnts[i] > u.length) return true;
                }
            }
        } catch (e) { /* unreadable: say nothing */ }
        return false;
    }
    /** An animated GIF or WebP: the PDF holds the first frame only, and says so (an information notice; shown with resultNotices off too). */
    function imageAnimatedNotice() {
        return { id: 'picture-animated', severity: 'info', text: 'This picture is animated. The PDF shows its first frame only.', importance: 40 };
    }
    function imageIncompleteNotice() {
        return { id: 'picture-incomplete', severity: 'warning', text: 'This picture file is cut short (it may be damaged or only partly downloaded). The part that could be read is shown; the rest is missing.', importance: 66 };
    }

    /** The rotations of the pages a PDF page range keeps ("1,3-4" keeps those pages of the picture list, in order); the whole list when there is no range. */
    function imageRotationsForRange(rotations, range) {
        if (!range || typeof range !== 'string') return rotations;
        const keep = new Set();
        for (const part of range.split(',')) {
            const m = /^\s*([0-9]+)(?:\s*-\s*([0-9]+))?\s*$/.exec(part);
            if (!m) return rotations;
            const a = Number(m[1]), b = m[2] === undefined ? a : Number(m[2]);
            for (let i = a; i <= Math.min(b, rotations.length); i++) keep.add(i);
        }
        return rotations.filter((r, i) => keep.has(i + 1));
    }

    // ---- /Rotate on the finished PDF: an incremental update, so the engine's bytes (and the picture in them) stay exactly as written ----
    /**
     * Sets /Rotate on each page of a PDF the engine wrote. rotations[i] is 0, 90, 180 or 270 for page i. Returns the new bytes (the original untouched
     * plus an appended update), the SAME array when every rotation is 0, or null when the file is not laid out as the engine writes it (the caller then
     * says so: the picture would be sideways). Reads only the classic cross-reference table the engine writes.
     */
    function pdfSetPageRotations(bytes, rotations) {
        const u = imageU8(bytes);
        if (!u || !rotations || !rotations.length) return null;
        if (rotations.every((r) => !r)) return u;
        const latin = (a, b) => { let s = ''; for (let i = a; i < b; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, Math.min(b, i + 8192))); return s; };
        const tailStart = Math.max(0, u.length - 1536);
        const tail = latin(tailStart, u.length);
        const sx = /startxref\s+(\d+)\s*%%EOF\s*$/.exec(tail);
        if (!sx) return null;
        const xrefOff = parseInt(sx[1], 10);
        if (!(xrefOff > 0 && xrefOff < u.length)) return null;
        // the cross-reference table: "xref", then sections "first count" and count 20-byte entries, then "trailer"
        const head = latin(xrefOff, Math.min(u.length, xrefOff + 64));
        if (!/^xref\s/.test(head)) return null;
        let p = xrefOff + head.indexOf('xref') + 4;
        const readLine = () => { let s = ''; while (p < u.length && u[p] !== 0x0a && u[p] !== 0x0d) s += String.fromCharCode(u[p++]); while (p < u.length && (u[p] === 0x0a || u[p] === 0x0d || u[p] === 0x20)) p++; return s; };
        while (p < u.length && (u[p] === 0x0a || u[p] === 0x0d || u[p] === 0x20)) p++;
        const offsets = new Map(), gens = new Map();
        for (let guard = 0; guard < 100000; guard++) {
            const line = readLine();
            if (line === 'trailer') break;
            const sec = /^(\d+)\s+(\d+)$/.exec(line);
            if (!sec) return null;
            const first = parseInt(sec[1], 10), count = parseInt(sec[2], 10);
            if (count > 5000000) return null;
            for (let i = 0; i < count; i++) {
                if (p + 20 > u.length) return null;
                const e = latin(p, p + 20);
                const m = /^(\d{10}) (\d{5}) ([nf])/.exec(e);
                if (!m) return null;
                if (m[3] === 'n') { offsets.set(first + i, parseInt(m[1], 10)); gens.set(first + i, parseInt(m[2], 10)); }
                p += 20;
            }
        }
        const trailerEnd = tailStart + tail.lastIndexOf('startxref');
        const trailer = latin(p, trailerEnd).trim();
        if (!/^<</.test(trailer) || /\/Prev\b|\/XRefStm\b/.test(trailer)) return null;
        const objText = (num) => {
            const off = offsets.get(num);
            if (off === undefined || off < 0 || off >= u.length) return null;
            const t = latin(off, Math.min(u.length, off + 6000));
            const m = new RegExp('^' + num + '\\s+' + gens.get(num) + '\\s+obj\\s*([\\s\\S]*?)endobj').exec(t);
            return m ? m[1] : null;
        };
        const root = /\/Root\s+(\d+)\s+\d+\s+R/.exec(trailer);
        if (!root) return null;
        const rt = objText(parseInt(root[1], 10));
        const pagesRef = rt && /\/Pages\s+(\d+)\s+\d+\s+R/.exec(rt);
        if (!pagesRef) return null;
        const pt = objText(parseInt(pagesRef[1], 10));
        const kids = pt && /\/Kids\s*\[([^\]]*)\]/.exec(pt);
        if (!kids) return null;
        const kidNums = [];
        kids[1].replace(/(\d+)\s+\d+\s+R/g, (a, n) => { kidNums.push(parseInt(n, 10)); return a; });
        if (kidNums.length !== rotations.length) return null;
        const enc = new TextEncoder();
        const chunks = [];
        let size = u.length;
        const push = (s) => { const b = enc.encode(s); chunks.push(b); size += b.length; };
        push('\n');
        const newOffsets = [];
        for (let i = 0; i < kidNums.length; i++) {
            const r = rotations[i];
            if (!r) continue;
            const num = kidNums[i];
            const body = objText(num);
            if (!body || !/\/Type\s*\/Page\b(?!s)/.test(body) || /\/Rotate\b/.test(body)) return null;
            const at = body.indexOf('<<');
            if (at < 0) return null;
            newOffsets.push({ num, off: size });
            push(num + ' ' + gens.get(num) + ' obj\n' + body.slice(0, at + 2) + '/Rotate ' + r + body.slice(at + 2).replace(/\s+$/, '') + '\nendobj\n');
        }
        const xrefAt = size;
        let x = 'xref\n';
        for (const n of newOffsets) x += n.num + ' 1\n' + String(n.off).padStart(10, '0') + ' ' + String(gens.get(n.num)).padStart(5, '0') + ' n \n';
        x += 'trailer\n' + trailer.replace(/>>\s*$/, '/Prev ' + xrefOff + '>>') + '\nstartxref\n' + xrefAt + '\n%%EOF\n';
        push(x);
        const out = new Uint8Array(size);
        out.set(u, 0);
        let q = u.length;
        for (const c of chunks) { out.set(c, q); q += c.length; }
        return out;
    }

    return {
        RATE_LIMITED,
        RETRY_AFTER_DEFAULT_SEC,
        isRateLimitStatus,
        parseRetryAfter,
        rateLimitedMessage,
        rateLimitedError,
        isRateLimitedError,
        rateLimitErrorFromResponse,
        // BUG-107: a stalled fetch is retried, then a plain sentence (additive)
        LOAD_STALLED,
        FETCH_STALL_MS,
        FETCH_RETRY_BACKOFF_MS,
        USER_TEXT_LOAD_STALLED,
        ENGINE_FILE_MISMATCH, USER_TEXT_ENGINE_FILE_MISMATCH, engineFileMismatchError, isEngineFileMismatchError, engineFileDigest, verifyEngineBytes, isEngineDataStatus,
        loadStalledError,
        isLoadStalledError,
        isRetryableFetchStatus,
        stallFetch,
        readBody,
        setLoadStallMs,
        getLoadStallMs,
        // FEAT-16 phase 2: the website's engine gate (additive; the MCP never needs it, D21).
        ENGINE_KEY_URL,
        ENGINE_KEY_HEADER,
        ENGINE_BLOCKED,
        ENGINE_BLOCKED_MESSAGE,
        isEngineFileUrl,
        parseEngineKey,
        isEngineKey,
        engineBlockedError,
        isEngineBlockedError,
        // FG-021 §3.1: password-protected input, detected before any download.
        PASSWORD_PROTECTED,
        detectEncryption,
        detectEncryptionOfBlob,
        LEGACY_EXTENSIONS,
        NEW_MACRO_INPUT_EXTENSIONS,
        // FEAT-28: macros carried through a same-family OOXML round trip (never read, never run).
        packageMacros, macroNotices, macrosNotCarriedNotice, USER_TEXT_MACROS_NOT_CARRIED, sheetsLeftOutNotice, spreadsheetSheets, sheetsLeftOutText, macroInputProblem, USER_TEXT_MACRO_PASSWORD, macroRoundTripFlagsOn, withMacroTargets, macroTargetsForInput, macroEngineTarget, isMacroTarget, MACRO_TARGETS, MACRO_LIMITS, USER_TEXT_MACRO_FAILED, crc32,
        LEGACY_ERROR_CODES,
        LEGACY_TEXT,
        LEGACY_TEXT_SHEET,
        legacyKindOf,
        isTextLikeFile,
        genericUnsupportedError,
        isLegacyInput,
        legacyContentCheckExt,
        hasWordPerfectMagic,
        isAppleWorksWpHeader,
        legacyKindByContent,
        legacyNamesByContent,
        legacyStatusError,
        legacyUnavailableError,
        legacyModuleFiles,
        markdownModuleFile,
        encryptionBlocks,
        passwordProtectedError,
        passwordRequiredError,
        passwordProblem,
        pdfNeedsPasswordError,
        isEngineLoadFailure,
        PASSWORD_PROMPT_KINDS,
        PASSWORD_UI_TEXT,
        // FG-021 (§2, §6): passwords travel in CONVERT's `secrets`, never in `options`.
        FEATURES,
        CALC_PDF_SELECTION,
        PASSWORD_ERROR_CODES,
        OUTPUT_PROTECTABLE,
        RESERVED_PASSWORD_TOKENS,
        MAX_PASSWORD_UTF8_BYTES,
        MAX_INPUT_PASSWORD_UTF8_BYTES,
        validateConversionSecrets,
        hasConversionSecrets,
        verifyOutputProtection,
        bridgeErrorCode,
        pdfUserPasswordOpens,
        redactConversionOptions,
        MSG,
        LETTER_COUNTRIES,
        PAPER_SIZES,
        FALLBACK_PAPER,
        regionOfLocale,
        enginePaperForLocales,
        CONTRACT_VERSION,
        WEBSITE_ACCEPTS_EMBEDDED_EOT,
        WEBSITE_ALLOWS_DOCUMENT_PASSWORDS,
        FORMAT_LOCALES,
        FORMAT_LOCALE_SCRIPTS,
        FALLBACK_FORMAT_LOCALE,
        parseLocaleInput,
        toPosixLocale,
        resolveConversionSettings,
        parseCsvMinFontPt,
        parseMarkdownMaxKB, MARKDOWN_MAX_KB_TEXT,
        CSV_MIN_FONT_PT_DEFAULT,
        CSV_MIN_FONT_PT_MIN,
        CSV_MIN_FONT_PT_MAX,
        SETTINGS_STORAGE_KEY,
        parseStoredSettings,
        TIME_LIMIT_DEFAULT_MINUTES,
        TIME_LIMIT_MIN_MINUTES,
        TIME_LIMIT_MAX_MINUTES,
        TIME_LIMIT_TEXT,
        formatMinutes,
        minutesText,
        timeLimitReachedMessage,
        parseTimeLimitMinutes,
        timeLimitReachedError,
        resolveBrowserConversionSettings,
        // FG-186: characters a list numbering format generates.
        LIST_LABEL_CHARS,
        listLabelCharsForNumFmts,
        listLabelCharsForOdfNumFormats,
        listLabelCharsForRtf,
        SCRIPT_CHAR_FLOOR,
        addScriptChars,
        wholeFileScriptChars,
        // FM-3 / FG-055: font substitution pairs, shared with the MCP host.
        buildFontSubstitutions,
        // FG-054: post-load check of the document's embedded fonts.
        embeddedFontMismatch,
        // Conversion time (docs/design/conversion-time.md, CONTRACT_VERSION 3)
        CONVERSION_TIME_DEFAULT,
        parseConversionTime,
        localInstantOfWall,
        localOffsetMinutesAt,
        formatConversionTime,
        conversionClockOf,
        resolveConversionTimeSetting,
        documentTimeOf,
        sanitizeExtension,
        sanitizeBaseName,
        shouldResetStallTimer,
        engineProgressKey,
        createDeadlineExtension,
        ENGINE_PHASE_ORDER,
        inputMayCarryDocumentFonts,
        INPUTS_WITHOUT_DOCUMENT_FONTS,
        isWasmMemoryTrap,
        WASM_TRAP_SIGNATURES,
        resolveStagedTargetFormat,
        isNonDefaultPdfOptions,
        isNonDefaultSheetOptions,
        isNonDefaultCsvOptions,
        csvOptionsToBridgeArgs,
        normalizeTargetFormat,
        ENGINE_MAX_ROWS,
        ENGINE_MAX_COLS,
        delimitedExtent,
        engineCsvDelimiter,
        detectCsvDelimiterCode,
        resolveCsvDelimiterOptions,
        scanBytesOf,
        engineTableLimitError,
        engineCsvLandscape,
        CSV_LANDSCAPE_ABOVE_COLUMNS,
        CSV_LANDSCAPE_FLAG_FILE,
        CSV_NOWRAP_FLAG_FILE,
        FONTWORK_TEXT_OFF_FILE,
        FOOTER_FIELD_WRAP_OFF_FILE,
        inputSanityError,
        PDF_UNDER_OTHER_NAME_TEXT,
        damagedZipError,
        odfManifestRefusal,
        odfEncryptionDetails,
        ODF_MANIFEST_REFUSED_TEXT,
        DAMAGED_FILE_TEXT,
        MEMORY_CEILING_MB_DEFAULT,
        MEMORY_CEILING_MB_MIN,
        MEMORY_CEILING_MB_MAX,
        MEMORY_LIMIT_TEXT,
        memoryCeilingMB,
        guardMemoryGrow,
        ENGINE_TRAP_CODE,
        ENGINE_TRAP_TEXT,
        NESTING_TOO_DEEP_CODE,      // BUG-202
        NESTING_TOO_DEEP_TEXT,
        isEngineStackOverflow,
        USER_TEXT_ENGINE_STOPPED,   // the one sentence for a final engine trap (hosts read it from the release)
        CSV_FAST_PATH_MAX_BYTES,
        CSV_FAST_PATH_MAX_ROWS,
        CSV_FAST_PATH_MAX_CELLS,
        oleTextSample,
        OLE_TEXT_MAX_BYTES,
        outputIsEmpty,
        missingPackagePart,
        ooxmlDecryptPackage,
        outputIncompleteText,
        USER_TEXT_OUTPUT_UNCHECKED,
        stripXmlNonCharacters,
        emptyOutputVerdict,
        PDF_NO_TEXT_LAYER_TEXT,
        textOutputIsBlank,
        EMPTY_OUTPUT_MIN_INPUT_BYTES,
        EMPTY_OUTPUT_ERROR_TEXT,
        EMPTY_OUTPUT_NOTICE_TEXT,
        userMessageFor,
        ENCRYPTED_PDF_HINT,
        CONVERSION_FAILED_TEXT,
        readBridgeError,
        canonicalEncoding,
        isValidPageRange,
        PAGE_RANGE_OUTSIDE,
        pageRangeOutsideMessage,
        countPdfPages,
        isValidPrintArea,
        sanitizeHtmlLinks,
        sanitizeHtmlMarkup,
        sanitizeHtmlInput,
        takeLaterPass,
        trimUrlValue,
        hasEncodedQuestionMark,
        ROOT_LINK_MARK,
        stillRelative,
        restoreRelativeQueries,
        rtfPageDir,
        htmlInputScanApplies,
        declareHtmlInput,
        engineReadsAsHtml,
        decodeHtmlInput,
        engineHtmlBytes,
        plainHtmlPage,
        mapHtmlReferences,
        urlVerdict,
        isInertDataImage,
        UNSAFE_LINKS_KEPT_NOTICE,
        unsafeLinksKeptText,
        internetImagesText,
        internetImagesRemovedText,
        removedLinksBreakdown,
        inputLinksUncheckedText,
        INTERNET_IMAGE_TARGETS,
        DANGEROUS_URL_SCHEMES,
        countUnsafeHtmlLinks,
        hiddenTextNotice,
        hiddenTextNotCheckedNotice,
        DAMAGED_PICTURES_FILE,
        countDamagedPictures,
        damagedPicturesNotice,
        CSV_CUT_REPORT_FILE,
        parseCsvCutReport,
        csvCutNotice,
        pageRangeSize,
        printRangeClampedNotice,
        hiddenTextScanNotice,
        hiddenTextEnabled,
        LOCAL_OVERRIDE_HOSTS,
        NOTICE_SEVERITIES,
        cleanNoticeText,
        makeNotice,
        normalizeNotices,
        arrangeNotices,
        noticeSummaryText,
        noticeFilesLead,
        escapeCsvFormulas,
        csvFormulaCheck,
        HIDDEN_TEXT_OPTION_LABEL, HIDDEN_TEXT_OPTION_HELP, HIDDEN_TEXT_FEATURE,
        csvFormulaCheckFailedText,
        countCsvFormulaCells,
        csvFormulaNoticeText,
        csvFormulaEscapedText,
        CSV_FORMULA_OPTION_LABEL,
        CSV_FORMULA_OPTION_HELP,
        fontCoversAllCJK,
        cjkCoverageOf,
        cjkCoveragePoints,
        CJK_COVERAGE,
        CJK_COVERAGE_RANGES,
        ESSENTIAL_FONT_FAMILIES,
        SCRIPTS,
        detectScripts,
        scriptCodePoints,
        scriptFontFiles,
        THEME_SCRIPT_TAGS,
        themeScriptFallbackUnused,
        unsupportedScriptLabels,
        decodeTextSample,
        sniffUtf16WithoutBom,
        sniffGb18030,
        sniffLegacyCharset,
        decodeLegacyOrNull,
        LEGACY_SNIFF_PREFIX_BYTES,
        LEGACY_CHARSET_NAMES,
        LEGACY_TEXT_FORMATS,
        LEGACY_DELIMITED_FORMATS,
        countHtmlFormValues,
        readSfntFsType,
        engineWillAcceptEmbedded,
        parseHtmlFontFaces,
        decodeWoff1,
        sfntFacts,
        prepareHtmlDataFonts,
        flattenHtmlFormControls,
        sniffBOM,
        isValidUtf8,
        transcodeLegacyTextInput,
        pinBrowserConversionSettings,
        ENGINE_BROWSER_MINIMUM,
        BROWSER_TOO_OLD_MESSAGE,
        WASM_SIMD_PROBE,
        WASM_EXCEPTIONS_PROBE,
        engineBrowserSupport,
        browserTooOldError,
        detectCsvEncoding,
        composeConjoiningJamo,
        // FEAT-42: Markdown input (pandoc, gfm only; dormant behind the release flag markdownInput)
        MARKDOWN_EXTENSIONS, MARKDOWN_DEFAULT_MAX_KB, MARKDOWN_MAX_QUOTE_DEPTH, MARKDOWN_TIME_BASE_MS, MARKDOWN_TIME_PER_MB_MS, MARKDOWN_TIME_MAX_MS, MARKDOWN_HEAP_CAP_MB,
        MARKDOWN_ERROR_CODES, USER_TEXT_MARKDOWN_COMPLEX, USER_TEXT_MARKDOWN_NOT_TEXT, USER_TEXT_MARKDOWN_UNAVAILABLE, USER_TEXT_MARKDOWN_FAILED,
        isMarkdownInput, markdownMaxKB, markdownTooLargeText, markdownTimeLimitMs, markdownDecode, markdownStripFrontMatter, markdownMaxQuoteDepth, markdownFootnoteCycle,
        markdownPrepare, markdownFilterAst, MARKDOWN_FONT_SUBSTITUTIONS, markdownEndsWithTable, markdownWasi, markdownSession, markdownConvert, markdownStepError, markdownNotices, markdownError,
        // FEAT-42 phase 2: Markdown as an OUTPUT (dormant behind the release flag markdownOutput)
        MARKDOWN_OUT_TARGET, MARKDOWN_OUT_INPUTS, markdownOutputFlagOn, markdownSimpleHtmlFlagOn, MARKDOWN_SIMPLE_HTML_LABEL, withMarkdownTarget, USER_TEXT_MARKDOWN_OUT_FAILED, USER_TEXT_MARKDOWN_OUT_COMPLEX, markdownOutTimeLimitMs, markdownVanishState, markdownHiddenStyles, markdownStripHiddenRuns,
        markdownDocxStrip, markdownRaisedToVertAlign, markdownExportFilterAst, markdownExport, markdownOutNotices,
        // FEAT-30: a picture (JPEG, PNG, TIFF) as an INPUT, to PDF
        IMAGE_EXTENSIONS, IMAGE_LIMITS, IMAGE_MARGIN_CM, IMAGE_PAPER_CM, IMAGE_ORIENTATION_PLAN, USER_TEXT_IMAGE_ROTATE_FAILED,
        isImageExtension, imageExtensionOf, imageKindByContent, imageOtherKindLabel, imageProbe, imageLimitError, imageDamagedError, tiffSplitPages, buildImageOdp, imagePictures, pdfSetPageRotations, imageRotationsForRange, pdfImageObjectCount, imageDistinctCount, imageOutputCheck, imageIncomplete, imageIncompleteNotice, imageAnimatedNotice, webpFirstFrame, imageAnimatedNotice, USER_TEXT_IMAGE_NOT_READ
    };
})();

// Browser main thread + worker share `self`; node unit tests use require().
if (typeof self !== 'undefined') self.ConversionProtocol = ConversionProtocol;
if (typeof window !== 'undefined') window.ConversionProtocol = ConversionProtocol;
if (typeof module !== 'undefined' && module.exports) module.exports = ConversionProtocol;
