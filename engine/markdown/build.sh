#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Franklin Softworks LLC
# Part of the Franklin Softworks document conversion engine. Licensed under the
# GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
# Franklin Softworks LLC may also license this file under separate terms.

# FEAT-42 (C1, C2, C9): build the standalone Markdown module (markdown.wasm = pandoc 3.10 compiled by GHC to WebAssembly, Lua removed) from a FROZEN plan.
#
#   engine/markdown/build.sh [--out DIR] [--work DIR] [--require] [--key-only]
#
# --key-only prints the inputs' KEY and exits 0 (CI module reuse, infra/runner/hydrate_modules.sh): it reads only this repository.
#
# Inputs, all pinned: plan/cabal.project (index-state, five git dependencies at FULL commits) + plan/cabal.project.freeze + the patches in
# engine/patches/markdown/ + sources.json/inputs.json (the SHA-256 of every source) + toolchain.lock.json (the SHA-256 of every toolchain download).
# The build then:
#   1. installs the toolchain with engine/markdown/toolchain.sh (every download verified against the lock; no root; no credentials);
#   2. downloads the pandoc source archive and checks its SHA-256 against inputs.json;
#   3. copies the plan and the patches over the unpacked tree and runs cabal (the Hackage index is the one `index-state` names; cabal checks every
#      tarball against the index's hash; the five git dependencies are git commits, content-addressed);
#   4. REFUSES unless cabal's own plan.json equals the committed plan/install-plan.json (gen_inputs.py snapshot --check): the list of inputs the
#      compliance pipeline archives IS the list of what was linked;
#   5. optimises with wasm-opt (the version in the toolchain lock), declares the maximum memory (limit_memory.py, C4) and writes markdown-build-manifest.json (every input, output hash, inputs_key).
# Output: DIR/markdown.wasm, DIR/markdown-build-manifest.json, DIR/KEY (default DIR: .pipeline_state/markdown). Reused when the inputs' key is unchanged.
# Exit: 0 built (or reused); 77 the host cannot build it (a SKIP, unless --require: then 2); 2 any other failure.
# Memory: GHC is capped at 3.5 GB (-M); one cabal job; the link step is the peak. Disk: about 12 GB in --work.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
OUT="${MARKDOWN_OUT:-$REPO/.pipeline_state/markdown}"; WORK="${MARKDOWN_WORK:-}"; REQUIRE=0; KEY_ONLY=0
while [ $# -gt 0 ]; do case "$1" in --out) OUT="$2"; shift 2;; --work) WORK="$2"; shift 2;; --require) REQUIRE=1; shift;; --key-only) KEY_ONLY=1; shift;; *) echo "unknown argument $1" >&2; exit 2;; esac; done
absent() { echo "markdown build: $*" >&2; [ "$REQUIRE" = 1 ] && exit 2; exit 77; }
command -v python3 >/dev/null || absent "needs python3"

# ---- the inputs' key: every file of engine/markdown/ and engine/patches/markdown/ (a named list would miss a new file, and a miss would ship a stale
# module on a reused build). inputs.json holds the SHA-256 of every source and toolchain.lock.json that of every toolchain download, so they are covered.
MANIFEST="$(python3 -I - "$HERE" "$REPO" <<'PY'
import hashlib, json, os, sys
here, repo = sys.argv[1], sys.argv[2]
sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()
files = {}
for base, rel0 in ((here, 'engine/markdown'), (os.path.join(repo, 'engine', 'patches', 'markdown'), 'engine/patches/markdown')):
    for d, dirs, fs in os.walk(base):
        dirs[:] = sorted(x for x in dirs if x not in ('__pycache__', 'out'))
        for f in sorted(fs):
            if f.endswith('.pyc'):
                continue
            p = os.path.join(d, f); r = os.path.normpath(os.path.join(rel0, os.path.relpath(p, base)))
            files[r] = ('symlink:' + os.readlink(p)) if os.path.islink(p) else sha(p)
print(json.dumps({'files': files, 'platform': 'x86_64-linux', 'recipe': 1}, sort_keys=True))
PY
)"
KEY="$(printf '%s' "$MANIFEST" | sha256sum | cut -d' ' -f1)"
if [ "$KEY_ONLY" = 1 ]; then echo "$KEY"; exit 0; fi
mkdir -p "$OUT"; KEY_FILE="$OUT/KEY"
if [ -f "$OUT/markdown.wasm" ] && [ -f "$OUT/markdown-build-manifest.json" ] && [ "$(python3 -I "$HERE/markdown_key.py" "$KEY_FILE" 2>/dev/null)" = "$KEY" ]; then
    echo "markdown build: inputs unchanged ($KEY), reusing $OUT"; exit 0
fi

# ---- building
[ "$(uname -sm)" = "Linux x86_64" ] || absent "needs Linux x86_64 (the toolchain lock names its binaries)"
[ "$(id -u)" != 0 ] || absent "refusing to build as root"
for t in curl jq openssl tar unzip xz make git patch sha256sum; do command -v "$t" >/dev/null || absent "needs $t"; done
[ -n "$WORK" ] || WORK="$(mktemp -d "${TMPDIR:-/tmp}/markdown-build.XXXXXX")"
mkdir -p "$WORK"; WORK="$(realpath "$WORK")"
read -r FREE_KB < <(df -Pk "$WORK" | awk 'NR==2{print $4}'); [ "$FREE_KB" -gt 16000000 ] || absent "needs 16 GB free in $WORK"
TC="$WORK/toolchain"; DL="$WORK/downloads"; SRC="$WORK/pandoc"
bash "$HERE/toolchain.sh" "$TC" "$DL" || { echo "markdown build: the toolchain install failed" >&2; exit 2; }
# shellcheck disable=SC1091
. "$TC/env"

field() { jq -er --arg n "$1" ".inputs[] | select(.id==\$n) | .$2" "$HERE/inputs.json"; }
PID="pandoc-3.10"; PURL="$(field "$PID" url)"; PSHA="$(field "$PID" sha256)"
curl -fL --retry 5 -sS -o "$DL/pandoc.tar.gz" "$PURL"
[ "$(sha256sum "$DL/pandoc.tar.gz" | cut -d' ' -f1)" = "$PSHA" ] || { echo "markdown build: HASH MISMATCH pandoc source" >&2; exit 2; }
echo "ok pandoc $PSHA $PURL" >> "$DL/fetched.txt"
rm -rf "$SRC"; mkdir -p "$SRC"; tar xzf "$DL/pandoc.tar.gz" -C "$SRC" --no-same-owner --strip-components=1
cd "$SRC"
cp "$HERE/plan/cabal.project" cabal.project; cp "$HERE/plan/cabal.project.freeze" cabal.project.freeze
for p in "$REPO"/engine/patches/markdown/*.patch; do
    case "$(basename "$p")" in
        pandoc-cli-no-lua.patch) patch -p0 --no-backup-if-mismatch --fuzz=0 -d "$SRC" < "$p" ;;   # our own: applied to the pandoc tree itself
        *) cp "$p" "$SRC/wasm/patches/$(basename "$p")" ;;                                        # applied to a dependency by cabal.project's post-checkout-command
    esac
done
export GHCRTS="-M3500m"
wasm32-wasi-cabal update > "$WORK/cabal-update.log" 2>&1 || { echo "markdown build: cabal update failed (see $WORK/cabal-update.log)" >&2; exit 2; }
wasm32-wasi-cabal build pandoc-cli -j1 > "$WORK/cabal-build.log" 2>&1 || { tail -30 "$WORK/cabal-build.log" >&2; echo "markdown build: cabal build failed" >&2; exit 2; }

# the plan cabal actually used must be the committed one
python3 -I "$HERE/gen_inputs.py" snapshot --plan dist-newstyle/cache/plan.json --cabal-packages "$TC/.cabal/packages/hackage.haskell.org" \
    --check "$HERE/plan/install-plan.json" || { echo "markdown build: cabal's plan is not the committed plan/install-plan.json (regenerate it, review the diff)" >&2; exit 2; }

BIN="$(wasm32-wasi-cabal list-bin pandoc-cli | tail -1)"; [ -f "$BIN" ] || { echo "markdown build: no pandoc-cli binary" >&2; exit 2; }
rm -f "$OUT/markdown.wasm"
wasm-opt -Oz "$BIN" -o "$OUT/markdown.wasm"
# C4: a DECLARED maximum memory (2 GiB, 32768 pages): the RTS's own limit (-M, set by the host) does not bound memory grown outside the Haskell heap
python3 -I "$HERE/limit_memory.py" "$OUT/markdown.wasm" "$OUT/markdown.wasm" 32768 || { echo "markdown build: could not set the module's maximum memory" >&2; exit 2; }
python3 -I "$HERE/limit_memory.py" --check "$OUT/markdown.wasm" 32768 || exit 2
WOPT="$(wasm-opt --version | head -1)"
python3 -I - "$OUT" "$MANIFEST" "$KEY" "$DL/fetched.txt" "$WOPT" <<'PY'
import hashlib, json, sys
out, manifest, key, fetched, wopt = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5]
sha = lambda p: hashlib.sha256(open(out + '/' + p, 'rb').read()).hexdigest()
manifest['outputs'] = {'markdown.wasm': sha('markdown.wasm')}
manifest['inputs_key'] = key
manifest['downloads'] = [l.split()[1:] for l in open(fetched).read().splitlines() if l.startswith('ok ')]
manifest['wasm_opt'] = wopt
open(out + '/markdown-build-manifest.json', 'w').write(json.dumps(manifest, indent=1, sort_keys=True) + '\n')
PY
echo "$KEY" > "$KEY_FILE"
echo "markdown build: done ($OUT)"
