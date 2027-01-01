# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Franklin Softworks LLC
# Part of the Franklin Softworks document conversion engine. Licensed under the
# GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
# Franklin Softworks LLC may also license this file under separate terms.

# FEAT-42 F7: the one way the Markdown build gets a pinned single-file download. Sourced by toolchain.sh and build.sh.
#
#   fetch_pinned <name> <url> <sha256> <file>
#
# With UPSTREAM_MIRROR_BUCKET set (the CI build), our copy s3://<bucket>/build-inputs/<sha256> is tried first (mirror_inputs.sh), else the upstream address.
# The sha256 is the caller's, from a file in this repository, never from the bucket. The bytes arrive in <file>.part and get their name only after the check.
#   - the mirror does not give the object (missing, no access, no network): a warning with aws's reason, then the upstream address;
#   - the mirror gives OTHER bytes: damage or tampering, so it fails with no fallback.
# Writes nothing to stdout. Returns non-zero after saying why; the caller stops.
# shellcheck shell=bash
fetch_pinned() {
    local name="$1" url="$2" want="$3" out="$4" part="$4.part" from="" err have
    rm -f "$out" "$part"
    [[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "fetch: $name: no sha256 in the repository; nothing is downloaded" >&2; return 1; }
    if [ -n "${UPSTREAM_MIRROR_BUCKET:-}" ] && command -v aws >/dev/null 2>&1; then
        if err="$(timeout 300 aws s3 cp --only-show-errors "s3://$UPSTREAM_MIRROR_BUCKET/build-inputs/$want" "$part" 2>&1 >/dev/null)"; then
            from=mirror
        else
            rm -f "$part"
            echo "::warning::markdown build input $name: not available from the mirror, using the upstream address. aws said: ${err//$'\n'/ }" >&2
        fi
    fi
    if [ -z "$from" ]; then
        curl -fL --retry 5 -sS --max-filesize 1500000000 -o "$part" "$url" || { rm -f "$part"; echo "fetch: $name: download failed: $url" >&2; return 1; }
        from=upstream
    fi
    have="$(sha256sum "$part" | cut -d' ' -f1)"
    [ "$have" = "$want" ] || { rm -f "$part"; echo "fetch: HASH MISMATCH $name (from $from): want $want have $have" >&2; return 1; }
    mv "$part" "$out" || { echo "fetch: $name: cannot move the checked file to $out" >&2; return 1; }
    echo "fetch: $name from $from" >&2
}
