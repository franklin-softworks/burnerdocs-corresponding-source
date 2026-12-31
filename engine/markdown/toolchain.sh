#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Franklin Softworks LLC
# Part of the Franklin Softworks document conversion engine. Licensed under the
# GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
# Franklin Softworks LLC may also license this file under separate terms.

# FEAT-42 (C1, C2): install the pinned GHC WebAssembly toolchain WITHOUT nix, as an unprivileged user, from the downloads named in toolchain.lock.json.
#
#   engine/markdown/toolchain.sh <prefix> <download-dir>
#
# Every download is checked against the SHA-256 in toolchain.lock.json BEFORE it is unpacked (a mismatch stops the script; nothing partial is used), no
# credential is sent, and nothing runs as root. The recipe is ghc-wasm-meta's setup.sh, reduced to what the Markdown module needs and with the hash checks
# it does not make; ghc-wasm-meta itself is one of the pinned downloads (its wasm-run scripts and cabal.th.config are used, never its setup.sh).
# Writes <prefix>/env (source it), <download-dir>/fetched.txt (one `ok <name> <sha256> <url>` line per download: the record the build manifest keeps).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ $# -eq 2 ] || { echo "usage: toolchain.sh <prefix> <download-dir>" >&2; exit 2; }
[ "$(id -u)" != 0 ] || { echo "toolchain.sh: refusing to run as root" >&2; exit 2; }
PREFIX="$1"; DL="$2"; LOCK="$HERE/toolchain.lock.json"
for t in curl jq openssl tar unzip xz make sed dpkg-deb; do command -v "$t" >/dev/null || { echo "toolchain.sh: needs $t" >&2; exit 2; }; done
mkdir -p "$DL"; rm -rf "$PREFIX"; mkdir -p "$PREFIX"; PREFIX="$(realpath "$PREFIX")"; DL="$(realpath "$DL")"
: > "$DL/fetched.txt"
fetch() {  # <lock name> -> prints the path of the verified file
    local name="$1" url want have f
    url="$(jq -er --arg n "$name" '.downloads[] | select(.name==$n) | .url' "$LOCK")"; want="$(jq -er --arg n "$name" '.downloads[] | select(.name==$n) | .sha256' "$LOCK")"
    case "$url" in https://github.com/*|https://downloads.haskell.org/*|https://mirrors.kernel.org/ubuntu/*) ;; *) echo "toolchain.sh: $name: $url is not an expected https host" >&2; exit 1;; esac
    f="$DL/$name"; rm -f "$f"
    curl -fL --retry 5 -sS --max-filesize 1500000000 -o "$f" "$url"
    have="$(sha256sum "$f" | cut -d' ' -f1)"
    [ "$have" = "$want" ] || { rm -f "$f"; echo "toolchain.sh: HASH MISMATCH $name: want $want have $have" >&2; exit 1; }
    echo "ok $name $have $url" >> "$DL/fetched.txt"; echo "$f"
}
w="$(mktemp -d)"; trap 'rm -rf "$w"' EXIT
# ghc-wasm-meta: the pinned commit's tarball (its own entry in the lock, not an entry of `downloads`)
GWM_URL="$(jq -er .ghc_wasm_meta.url "$LOCK")"; GWM_SHA="$(jq -er .ghc_wasm_meta.sha256 "$LOCK")"
curl -fL --retry 5 -sS -o "$DL/ghc-wasm-meta.tar.gz" "$GWM_URL"
[ "$(sha256sum "$DL/ghc-wasm-meta.tar.gz" | cut -d' ' -f1)" = "$GWM_SHA" ] || { echo "toolchain.sh: HASH MISMATCH ghc-wasm-meta" >&2; exit 1; }
echo "ok ghc-wasm-meta $GWM_SHA $GWM_URL" >> "$DL/fetched.txt"
mkdir -p "$w/gwm"; tar xzf "$DL/ghc-wasm-meta.tar.gz" -C "$w/gwm" --no-same-owner --strip-components=1; GWM="$w/gwm"
FLAVOUR="$(jq -er .ghc_flavour "$LOCK")"

mkdir -p "$PREFIX/wasi-sdk"; tar xzf "$(fetch wasi-sdk)" -C "$PREFIX/wasi-sdk" --no-same-owner --strip-components=1
lf="$(fetch libffi-wasm)"; mkdir "$w/lf"; (cd "$w/lf" && cp "$lf" out.zip && unzip -q out.zip)
cp -a "$w/lf/out/libffi-wasm/include/." "$PREFIX/wasi-sdk/share/wasi-sysroot/include/wasm32-wasi"
cp -a "$w/lf/out/libffi-wasm/lib/." "$PREFIX/wasi-sdk/share/wasi-sysroot/lib/wasm32-wasi"
mkdir -p "$PREFIX/nodejs"; tar xJf "$(fetch nodejs)" -C "$PREFIX/nodejs" --no-same-owner --strip-components=1
mkdir -p "$PREFIX/binaryen"; tar xzf "$(fetch binaryen)" -C "$PREFIX/binaryen" --no-same-owner --strip-components=1
# native alex and happy (build tools: cabal needs them on PATH; their output is generated source, nothing of them is linked)
mkdir -p "$PREFIX/native-tools" "$PREFIX/native-bin"; for t in alex happy; do dpkg-deb -x "$(fetch "$t")" "$PREFIX/native-tools"
    # the build exports GHCRTS=-M... for GHC; a native tool refuses it ("Most RTS options are disabled"), so each is called without it, and with its data directory (the .deb's /usr/share is not where it is unpacked)
    printf '#!/bin/sh\nunset GHCRTS\n%s_datadir=%s\nexport %s_datadir\nexec %s "$@"\n' "$t" "$PREFIX/native-tools/usr/share/$t" "$t" "$PREFIX/native-tools/usr/bin/$t" > "$PREFIX/native-bin/$t"; chmod 755 "$PREFIX/native-bin/$t"; done
mkdir -p "$PREFIX/wasm-run/bin"; cp -a "$GWM"/wasm-run/*.mjs "$PREFIX/wasm-run/bin"
for p in "$PREFIX/native-bin" "$PREFIX/wasm-run/bin" "$PREFIX/wasm32-wasi-cabal/bin" "$PREFIX/binaryen/bin" "$PREFIX/nodejs/bin" "$PREFIX/wasi-sdk/bin" "$PREFIX/wasm32-wasi-ghc/bin"; do
    echo "export PATH=$p:\$PATH" >> "$PREFIX/env"
done
S="$PREFIX/wasi-sdk/bin"
for e in "AR=$S/llvm-ar" "CC=$S/wasm32-wasi-clang" "CC_FOR_BUILD=cc" "CXX=$S/wasm32-wasi-clang++" "LD=$S/wasm-ld" "NM=$S/llvm-nm" "OBJCOPY=$S/llvm-objcopy" \
         "OBJDUMP=$S/llvm-objdump" "RANLIB=$S/llvm-ranlib" "SIZE=$S/llvm-size" "STRINGS=$S/llvm-strings" "STRIP=$S/llvm-strip" "LLC=/bin/false" "OPT=/bin/false"; do
    echo "export $e" >> "$PREFIX/env"
done
cat >> "$PREFIX/env" <<EOT
export CONF_CC_OPTS_STAGE2="-Wno-error=int-conversion -O3 -mcpu=lime1 -mreference-types -msimd128"
export CONF_CXX_OPTS_STAGE2="-fno-exceptions -Wno-error=int-conversion -O3 -mcpu=lime1 -mreference-types -msimd128"
export CONF_GCC_LINKER_OPTS_STAGE2="-Wl,--error-limit=0,--keep-section=ghc_wasm_jsffi,--keep-section=target_features,--stack-first,--strip-debug "
export CONF_CC_OPTS_STAGE1="-Wno-error=int-conversion -O3 -mcpu=lime1 -mreference-types -msimd128"
export CONF_CXX_OPTS_STAGE1="-fno-exceptions -Wno-error=int-conversion -O3 -mcpu=lime1 -mreference-types -msimd128"
export CONF_GCC_LINKER_OPTS_STAGE1="-Wl,--error-limit=0,--keep-section=ghc_wasm_jsffi,--keep-section=target_features,--stack-first,--strip-debug "
export CONFIGURE_ARGS="--host=x86_64-linux --target=wasm32-wasi --with-intree-gmp --with-system-libffi"
export CROSS_EMULATOR="$PREFIX/wasm-run/bin/wasm-run.mjs"
EOT
mkdir -p "$PREFIX/wasm32-wasi-ghc" "$w/ghc"; tar xJf "$(fetch "wasm32-wasi-ghc-$FLAVOUR")" -C "$w/ghc" --no-same-owner --strip-components=1
(cd "$w/ghc" && sh -c ". $PREFIX/env && ./configure \$CONFIGURE_ARGS --prefix=$PREFIX/wasm32-wasi-ghc && RelocatableBuild=YES exec make install") > "$DL/ghc-install.log" 2>&1 \
    || { echo "toolchain.sh: the GHC install failed; see $DL/ghc-install.log" >&2; exit 1; }
grep -lrIF "$PREFIX" "$PREFIX/wasm32-wasi-ghc" | xargs -r sed -i "s@$PREFIX@\$topdir/../..@g"
"$PREFIX/wasm32-wasi-ghc/bin/wasm32-wasi-ghc-pkg" recache
mkdir -p "$PREFIX/cabal/bin"; tar xJf "$(fetch cabal)" --no-same-owner -C "$PREFIX/cabal/bin" cabal
mkdir -p "$PREFIX/wasm32-wasi-cabal/bin" "$PREFIX/.cabal"
cat > "$PREFIX/wasm32-wasi-cabal/bin/wasm32-wasi-cabal" <<'EOT'
#!/bin/sh
PREFIX=$(realpath "$(dirname "$0")"/../..)
G=$PREFIX/wasm32-wasi-ghc/bin
CABAL_DIR=$PREFIX/.cabal exec "$PREFIX/cabal/bin/cabal" --with-compiler="$G/wasm32-wasi-ghc" --with-hc-pkg="$G/wasm32-wasi-ghc-pkg" \
  --with-hsc2hs="$G/wasm32-wasi-hsc2hs" --with-haddock="$G/wasm32-wasi-haddock" "$@"
EOT
chmod 755 "$PREFIX/wasm32-wasi-cabal/bin/wasm32-wasi-cabal"
# one job at a time: the Template Haskell evaluator of one module and the linker of another do not share memory well (measured: the 8 GiB pod)
sed 's/^jobs: .*/jobs: 1/; /^semaphore/d' "$GWM/cabal.th.config" > "$PREFIX/.cabal/config"
echo "toolchain ready in $PREFIX"
