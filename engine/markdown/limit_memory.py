#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Franklin Softworks LLC
# Part of the Franklin Softworks document conversion engine. Licensed under the
# GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
# Franklin Softworks LLC may also license this file under separate terms.
"""FEAT-42 C4: give markdown.wasm a DECLARED MAXIMUM MEMORY.

  limit_memory.py <in.wasm> <out.wasm> <max-pages>      (one page = 64 KiB)
  limit_memory.py --check <file.wasm> <max-pages>       exit 1 unless the module declares a maximum of at most <max-pages>

pandoc's own memory limit (the RTS option -M, set by the host at start-up) is not enough on its own: memory the program grows OUTSIDE the Haskell heap
(malloc, the RTS's block allocator, a stack) is bounded by nothing but the browser. A module whose memory section declares a maximum cannot grow past
it on any host, whatever the host passes: memory.grow answers -1 and the program fails, never the machine. The linker is not asked for this (that
would change every package's build): this step rewrites the module's single memory limits (flags 0x00 -> 0x01, the minimum unchanged, the maximum
added) and nothing else; it refuses a module with no memory, with more than one, a shared or 64-bit one, and one that already declares a larger maximum.
Deterministic, pure Python, no network. The gate markdown_input and the unit tests read the declared maximum from the SHIPPED file (--check)."""
import sys


def leb_read(b, i):
    r = s = 0
    while True:
        x = b[i]
        i += 1
        r |= (x & 0x7F) << s
        s += 7
        if not x & 0x80:
            return r, i


def leb_write(n):
    out = bytearray()
    while True:
        x = n & 0x7F
        n >>= 7
        if n:
            out.append(x | 0x80)
        else:
            out.append(x)
            return bytes(out)


def sections(b):
    if b[:8] != b'\x00asm\x01\x00\x00\x00':
        sys.exit('limit_memory: not a WebAssembly module (version 1)')
    i, out = 8, []
    while i < len(b):
        start = i
        sid = b[i]
        i += 1
        size, i = leb_read(b, i)
        out.append((sid, start, i, i + size))   # id, section start, payload start, payload end
        i += size
    if i != len(b):
        sys.exit('limit_memory: the module ends inside a section')
    return out


def memory_limits(b):
    """-> (section tuple, flags, minimum, maximum or None); refuses anything but one plain 32-bit memory"""
    mem = [s for s in sections(b) if s[0] == 5]
    if len(mem) != 1:
        sys.exit('limit_memory: expected one memory section, found %d' % len(mem))
    sid, start, p, end = mem[0]
    count, j = leb_read(b, p)
    if count != 1:
        sys.exit('limit_memory: the module defines %d memories (one expected)' % count)
    flags, j = leb_read(b, j)
    if flags not in (0, 1):
        sys.exit('limit_memory: unsupported memory flags 0x%x (shared or 64-bit)' % flags)
    mn, j = leb_read(b, j)
    mx = None
    if flags == 1:
        mx, j = leb_read(b, j)
    if j != end:
        sys.exit('limit_memory: unexpected bytes in the memory section')
    return mem[0], flags, mn, mx


def patch(b, max_pages):
    sec, flags, mn, mx = memory_limits(b)
    if mx is not None and mx > max_pages:
        sys.exit('limit_memory: the module declares a maximum of %d pages, above %d' % (mx, max_pages))
    if max_pages < mn:
        sys.exit('limit_memory: the maximum (%d pages) is below the minimum (%d)' % (max_pages, mn))
    if mx is not None:
        return b   # already declares a (smaller or equal) maximum
    payload = b'\x01' + b'\x01' + leb_write(mn) + leb_write(max_pages)
    sid, start, p, end = sec
    return b[:start] + b'\x05' + leb_write(len(payload)) + payload + b[end:]


def main():
    a = sys.argv[1:]
    if len(a) == 3 and a[0] == '--check':
        b = open(a[1], 'rb').read()
        sec, flags, mn, mx = memory_limits(b)
        if mx is None or mx > int(a[2]):
            print('limit_memory: %s declares no maximum memory, or one above %s pages (minimum %d, maximum %s)' % (a[1], a[2], mn, mx))
            sys.exit(1)
        print('limit_memory: %s declares %d..%d pages (%d MiB)' % (a[1], mn, mx, mx // 16))
        return
    if len(a) != 3:
        sys.exit(__doc__)
    b = open(a[0], 'rb').read()
    out = patch(b, int(a[2]))
    # the result must read back as exactly the same module with the maximum set, every other section byte-identical
    before = [(s[0], b[s[2]:s[3]]) for s in sections(b) if s[0] != 5]
    after = [(s[0], out[s[2]:s[3]]) for s in sections(out) if s[0] != 5]
    if before != after:
        sys.exit('limit_memory: a section other than memory changed (bug)')
    sec, flags, mn, mx = memory_limits(out)
    if mx is None or mx > int(a[2]):
        sys.exit('limit_memory: the maximum did not take (bug)')
    tmp = a[1] + '.tmp'
    open(tmp, 'wb').write(out)
    import os
    os.replace(tmp, a[1])
    print('limit_memory: wrote %s, memory %d..%d pages' % (a[1], mn, mx))


if __name__ == '__main__':
    main()
