#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Franklin Softworks LLC
# Part of the Franklin Softworks document conversion engine. Licensed under the
# GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
# Franklin Softworks LLC may also license this file under separate terms.

# F7: the Markdown build's single-file downloads and their copies in the upstream mirror bucket, key build-inputs/<sha256>
# (docs/deployment/runbooks/build-input-mirrors.md). The list and every sha256 come from files in this repository, never from the bucket.
#
#   engine/markdown/mirror_inputs.sh list                         one line per file: <name> <sha256> <url>
#   engine/markdown/mirror_inputs.sh upload <bucket> <work-dir>   run by a person or agent whose AWS session may write the bucket
#
# upload never overwrites an object, checks the sha256 before it uploads, and reads every object back.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
usage() { echo "usage: mirror_inputs.sh list | upload <bucket> <work-dir>" >&2; exit 2; }
list() {
    jq -r '"ghc-wasm-meta \(.ghc_wasm_meta.sha256) \(.ghc_wasm_meta.url)", (.downloads[] | "\(.name) \(.sha256) \(.url)")' "$HERE/toolchain.lock.json"
    jq -r '.inputs[] | select(.id == "pandoc-3.10") | "\(.id) \(.sha256) \(.url)"' "$HERE/inputs.json"
}
sum() { sha256sum "$1" | cut -d' ' -f1; }
case "${1:-}" in
    list) [ $# -eq 1 ] || usage; list ;;
    upload)
        [ $# -eq 3 ] || usage
        BUCKET="$2"; W="$3"; mkdir -p "$W"
        ITEMS="$(list)"; failed=0
        while read -r name want url; do
            [[ "$want" =~ ^[0-9a-f]{64}$ ]] || { echo "FAIL $name: no sha256 in the repository" >&2; failed=1; continue; }
            key="build-inputs/$want"; f="$W/$name"; back="$W/$name.readback"; rm -f "$f" "$back"
            if aws s3api head-object --bucket "$BUCKET" --key "$key" >/dev/null 2>&1; then
                state="already there"
            else
                curl -fL --proto '=https' --retry 5 -sS -o "$f" "$url" || { echo "FAIL $name: download" >&2; failed=1; continue; }
                [ "$(sum "$f")" = "$want" ] || { echo "FAIL $name: the download does not have the pinned sha256; NOT uploaded" >&2; rm -f "$f"; failed=1; continue; }
                aws s3api put-object --bucket "$BUCKET" --key "$key" --body "$f" --if-none-match '*' >/dev/null || { echo "FAIL $name: put-object" >&2; failed=1; continue; }
                state="uploaded"
            fi
            aws s3api get-object --bucket "$BUCKET" --key "$key" "$back" >/dev/null || { echo "FAIL $name: read back" >&2; failed=1; continue; }
            if [ "$(sum "$back")" = "$want" ]; then echo "ok $name $want ($state, read back)"; else echo "FAIL $name: the object $key does NOT have the pinned sha256" >&2; failed=1; fi
            rm -f "$f" "$back"
        done <<< "$ITEMS"
        exit "$failed" ;;
    *) usage ;;
esac
