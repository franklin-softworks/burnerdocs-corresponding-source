// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Franklin Softworks LLC
// Part of the Franklin Softworks document conversion engine. Licensed under the
// GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
// Franklin Softworks LLC may also license this file under separate terms.

// Synthetic seeds for the legacy bridge's fuzzing and mutation runs (FF-6 option C). NO third-party file: headers and tiny bodies made here.
// usage: node make_seeds.js <out-dir>
'use strict';
const fs = require('fs'), path = require('path');
const out = process.argv[2]; fs.mkdirSync(out, { recursive: true });
const wp = (major, minor, key, body, prodType = 1, fileType = 0x0a) => { const off = 0x80, h = Buffer.alloc(off + body.length); h[0] = 0xff; h.write('WPC', 1, 'latin1'); h.writeUInt32LE(off, 4); h[8] = prodType; h[9] = fileType; h[10] = major; h[11] = minor; h.writeUInt16LE(key, 12); Buffer.from(body, 'latin1').copy(h, off); return h; };
const ole = (shift, dirStart = 1) => { const b = Buffer.alloc(2048); Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(b, 0); b.writeUInt16LE(0x3e, 0x18); b.writeUInt16LE(3, 0x1a); b.writeUInt16LE(0xfffe, 0x1c); b.writeUInt16LE(shift, 0x1e); b.writeUInt16LE(6, 0x20); b.writeUInt32LE(1, 0x2c); b.writeUInt32LE(dirStart, 0x30); b.writeUInt32LE(4096, 0x38); b.writeUInt32LE(0xfffffffe, 0x3c); b.writeUInt32LE(0xfffffffe, 0x44); return b; };
const text = 'Hello synthetic world\nA second line, with <markup> & "quotes".\n' + 'x'.repeat(300) + '\n';
// Apple II AppleWorks word processor: the 300-byte header (0x4F at 4, 80 tab-stop bytes), a few line records, the $ff $ff end marker
const awpHeader = (version) => { const h = Buffer.alloc(300); h[4] = 0x4f; for (let i = 5; i <= 84; i++) h[i] = '='.charCodeAt(0); h[183] = version; return h; };
const awpText = (str, cr = true, ruler = false) => { const b = Buffer.from(str, 'latin1'); return Buffer.concat([Buffer.from([b.length + 2, 0, ruler ? 0xff : 0, (b.length & 0x7f) | (cr ? 0x80 : 0)]), b]); };
const awpDoc = (version, ...recs) => Buffer.concat([awpHeader(version), ...recs, Buffer.from([0xff, 0xff])]);
// Apple II AppleWorks spreadsheet and database (the same builders as tests/lib/aws_synth.js, which the gates use)
const aws = require('../../../tests/lib/aws_synth.js');
// WordPerfect 6 file whose prefix index declares a graphics packet (type 0x6f) of 0xFFFFF000 bytes: libwpd 0.10.3 reserves that size before reading it
// (upstream-issues/libwpd-wp6-graphics-packet-reserve-allocates-file-given-size.md). On a 64-bit host the native fuzz build runs out of memory on it; the module returns.
const wp6GraphicsReserve = () => { const b = Buffer.alloc(0x100); b[0] = 0xff; b.write('WPC', 1, 'latin1'); b.writeUInt32LE(0x80, 4); b[8] = 1; b[9] = 0x0a; b[10] = 2; b.writeUInt16LE(16, 14); b[16] = 2; b.writeUInt16LE(2, 18); b[31] = 0x6f; b.writeUInt16LE(1, 32); b.writeUInt32LE(0xfffff000, 36); b.writeUInt32LE(0x60, 40); return b; };
const seeds = {
    'wp5.bin': wp(0, 0, 0, text), 'wp51.bin': wp(0, 1, 0, text), 'wp6.bin': wp(2, 0, 0, text), 'wp7.bin': wp(2, 1, 0, text),
    'wp5_encrypted.bin': wp(0, 0, 0x1234, text), 'wp_mac.bin': wp(2, 0, 0, text, 1, 0x2c), 'wp_header_only.bin': wp(0, 0, 0, ''),
    'ole_ok_shift.bin': ole(9), 'ole_shift31.bin': ole(31), 'ole_shift0.bin': ole(0),
    // BUG-99: the directory's first block (3) starts exactly at the end of the 2,048-byte file: read() returns NULL; an unguarded librevenge did memcpy(dst, NULL, 0)
    'ole_block_at_eof.bin': ole(9, 3),
    'text.bin': Buffer.from(text), 'empty.bin': Buffer.alloc(0), 'ff_wpc_only.bin': Buffer.from([0xff, 0x57, 0x50, 0x43]),
    'macwrite_like.bin': Buffer.concat([Buffer.from([0x00, 0x06]), Buffer.alloc(256, 0x20), Buffer.from(text)]),
    'claris_like.bin': Buffer.concat([Buffer.alloc(4), Buffer.from('BOBO'), Buffer.alloc(512), Buffer.from(text)]),
    'awp.bin': awpDoc(0, Buffer.from([0, 0xe1]), awpText('\x01Title\x02'), Buffer.from([0, 0xd0]), awpText('Hello \x07world\x08\x16tab'), Buffer.from([0, 0xe9]), awpText('page two\xc4')),
    'awp30.bin': awpDoc(30, Buffer.from([0, 0]), awpText('three point oh'), awpText('', true, true)),
    'awp_truncated.bin': awpDoc(0, awpText('cut')).subarray(0, 305),
    'asp.bin': aws.aspSample(), 'asp30.bin': aws.asp([aws.row(1, [aws.label('v3'), aws.number(1)])], { version: 0x1e }), 'asp_truncated.bin': aws.aspSample().subarray(0, 340),
    'adb.bin': aws.adbSample(), 'adb_truncated.bin': aws.adbSample().subarray(0, 480), 'adb_count_wrong.bin': aws.adb(['A', 'B'], [['x', 'y']], { recsInHeader: 5 }),
    'wp6_graphics_reserve.bin': wp6GraphicsReserve(),
    'works_dos_like.bin': Buffer.concat([Buffer.from([0xff, 0x00, 0x02, 0x00, 0x04, 0x04]), Buffer.alloc(200), Buffer.from(text)]),
};
for (const [n, b] of Object.entries(seeds)) fs.writeFileSync(path.join(out, n), b);
console.log(`${Object.keys(seeds).length} synthetic seeds in ${out}`);
