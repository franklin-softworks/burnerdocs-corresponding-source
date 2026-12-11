#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Franklin Softworks LLC
# Part of the Franklin Softworks document conversion engine. Licensed under the
# GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
# Franklin Softworks LLC may also license this file under separate terms.
"""The ONE reader of the Markdown module's KEY file: the same rule as engine/legacy/legacy_key.py (64 lower-case hex digits and at most one newline;
anything else is malformed, never normalised). Kept as its own file so the KEY of `engine/markdown/` hashes only this module's inputs.

  python3 -I engine/markdown/markdown_key.py <KEY file>     prints the key; exit 1 = no such file, 2 = malformed
"""
import re
import sys

KEY_RE = re.compile(rb"[0-9a-f]{64}\n?")
MAX_BYTES = 66


class KeyMissing(Exception):
    pass


class KeyMalformed(Exception):
    pass


def parse_key(data):
    if not isinstance(data, (bytes, bytearray)) or not KEY_RE.fullmatch(bytes(data)):
        raise KeyMalformed("a KEY is 64 lower-case hex digits and at most one newline")
    return bytes(data[:64]).decode("ascii")


def read_key(path):
    try:
        with open(path, "rb") as f:
            data = f.read(MAX_BYTES)
    except OSError as e:
        raise KeyMissing(str(e))
    return parse_key(data)


def main(argv):
    if len(argv) != 2:
        print("usage: markdown_key.py <KEY file>", file=sys.stderr)
        return 2
    try:
        print(read_key(argv[1]))
    except KeyMissing as e:
        print("markdown_key: no KEY file: %s" % e, file=sys.stderr)
        return 1
    except KeyMalformed as e:
        print("markdown_key: %s is malformed: %s" % (argv[1], e), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
