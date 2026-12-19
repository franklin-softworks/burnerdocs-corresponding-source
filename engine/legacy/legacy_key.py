#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Franklin Softworks LLC
# Part of the Franklin Softworks document conversion engine. Licensed under the
# GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
# Franklin Softworks LLC may also license this file under separate terms.
"""The ONE reader of a legacy module's KEY file (TEST-54, #882 R2 NB4).

A KEY is exactly what engine/legacy/build.sh writes (`echo "$KEY" > KEY`): 64 lower-case hex digits, then at most one "\\n".
Anything else (a leading or trailing space, a CRLF, a second newline, upper case, a short or long key) is MALFORMED. Before this,
each reader normalised the file its own way (Python .strip(), shell $(cat), a regex after strip), so two readers could disagree on
whether a deployed module's KEY named this tree's inputs.

Writers (build.sh, pipeline/lib/module_rehydrate.py) keep writing key + "\\n"; every READER goes through read_key() or this CLI:
  python3 -I engine/legacy/legacy_key.py <KEY file>     prints the key; exit 1 = no such file, 2 = malformed
"""
import re
import sys

KEY_RE = re.compile(rb"[0-9a-f]{64}\n?")
MAX_BYTES = 66  # 64 digits + "\n" fit; reading one more proves a longer file is malformed


class KeyMissing(Exception):
    pass


class KeyMalformed(Exception):
    pass


def parse_key(data):
    """bytes -> the key (str); KeyMalformed unless the bytes are exactly a KEY file's."""
    if not isinstance(data, (bytes, bytearray)) or not KEY_RE.fullmatch(bytes(data)):
        raise KeyMalformed("a KEY is 64 lower-case hex digits and at most one newline")
    return bytes(data[:64]).decode("ascii")


def read_key(path):
    """path -> the key (str); KeyMissing when there is no readable file, KeyMalformed otherwise."""
    try:
        with open(path, "rb") as f:
            data = f.read(MAX_BYTES)
    except OSError as e:
        raise KeyMissing(str(e))
    return parse_key(data)


def main(argv):
    if len(argv) != 2:
        print("usage: legacy_key.py <KEY file>", file=sys.stderr)
        return 2
    try:
        print(read_key(argv[1]))
    except KeyMissing as e:
        print("legacy_key: no KEY file: %s" % e, file=sys.stderr)
        return 1
    except KeyMalformed as e:
        print("legacy_key: %s is malformed: %s" % (argv[1], e), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
