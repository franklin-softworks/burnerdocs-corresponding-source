#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (C) 2026 Franklin Softworks LLC
# Part of the Franklin Softworks document conversion engine. Licensed under the
# GNU General Public License version 3 only (see LICENSES/GPL-3.0-only.txt).
# Franklin Softworks LLC may also license this file under separate terms.
"""The Markdown module's input list (engine/markdown/inputs.json): every third-party SOURCE linked into (or built into) markdown.wasm, with its SHA-256.

  gen_inputs.py snapshot --plan dist-newstyle/cache/plan.json --cabal-packages <CABAL_DIR>/packages/hackage.haskell.org --out engine/markdown/plan/install-plan.json
  gen_inputs.py inputs   --snapshot engine/markdown/plan/install-plan.json --sources engine/markdown/sources.json --out engine/markdown/inputs.json
  gen_inputs.py inputs ... --check engine/markdown/inputs.json        exit 1 when the file is not what the snapshot and sources.json give
  gen_inputs.py snapshot ... --check engine/markdown/plan/install-plan.json    (the BUILD does this against its own plan.json: the committed snapshot cannot lie)

The chain is: cabal's solver output (plan.json, produced by the build from plan/cabal.project + cabal.project.freeze) -> install-plan.json (the
fields that matter, with each package's licence read from its own .cabal file; committed) -> inputs.json (committed). Each link is a pure function
of the one before, so the gate (markdown_inputs_covered) can check the last two without a network and the build checks the first. The Hackage rows
are NEVER hand-kept: every package of the plan that the `pandoc` executable links (its closure over `depends`) is one row with the SHA-256 cabal
verified (`pkg-src-sha256`, from the Hackage index pinned by `index-state`). Packages installed only to BUILD (alex, happy, ...) are rows with role
`build-tool`: archived as source too, not linked. The packages that come with GHC (type `pre-existing`) have no Hackage row: they are inside the
GHC source rows of sources.json. Everything else (pandoc, GHC, the boot libraries at their submodule commits, gmp, the five git dependencies,
wasi-libc, llvm) is hand-pinned in sources.json, with its SHA-256.

Fails closed: a package with no SHA-256, a source that is not Hackage, a pinned git commit or the local pandoc, a git dependency whose commit is not
in sources.json, a GHC-bundled package no source row covers, a linked package with an unknown licence: no output.
"""
import argparse, json, os, re, sys, tarfile

HACKAGE = "https://hackage.haskell.org/package/%s-%s/%s-%s.tar.gz"
# GHC-bundled packages (type "pre-existing" in the plan) that are not a git submodule of the GHC tree: they are inside the `ghc` source row
IN_GHC_TREE = {"base", "ghc-bignum", "ghc-boot-th", "ghc-internal", "ghc-prim", "integer-gmp", "rts", "system-cxx-std-lib", "template-haskell",
               "haddock-library"}
LOCAL = {"pandoc", "pandoc-cli"}   # the sources of pandoc-3.10 itself (sources.json)


def die(msg):
    sys.exit("gen_inputs: " + msg)


def cabal_licence(cache_dir, name, ver):
    """The `license:` field of the package's .cabal file, read from the tarball cabal fetched ('unknown' when it is not in the cache)."""
    tgz = os.path.join(cache_dir, name, ver, "%s-%s.tar.gz" % (name, ver))
    try:
        with tarfile.open(tgz) as t:
            m = t.extractfile("%s-%s/%s.cabal" % (name, ver, name))
            for line in m.read().decode("utf-8", "replace").splitlines():
                mm = re.match(r"(?i)license\s*:\s*(\S+)", line)
                if mm:
                    return mm.group(1)
    except (OSError, KeyError, tarfile.TarError):
        pass
    return "unknown"


def snapshot(plan, cache_dir):
    """plan.json -> the trimmed, deterministic install plan that is committed."""
    out = []
    for u in plan["install-plan"]:
        src = u.get("pkg-src") or {}
        t = src.get("type")
        e = {"id": u["id"], "name": u["pkg-name"], "version": u["pkg-version"], "type": u["type"], "src": t or "none"}
        deps = set(u.get("depends", []))
        for c in (u.get("components") or {}).values():
            deps |= set(c.get("depends", []))
        e["depends"] = sorted(deps)
        if t == "repo-tar":
            e["repo"] = (src.get("repo") or {}).get("uri")
            e["sha256"] = u.get("pkg-src-sha256")
            e["licence"] = cabal_licence(cache_dir, u["pkg-name"], u["pkg-version"])
        elif t == "source-repo":
            sr = src.get("source-repo") or {}
            e["location"], e["tag"], e["subdir"] = sr.get("location"), sr.get("tag"), sr.get("subdir")
        out.append(e)
    out.sort(key=lambda e: e["id"])
    return {"schema": 1, "units": out}


def build(snap, sources):
    """snapshot + sources -> the inputs document."""
    units = snap["units"]
    ids = {u["id"]: u for u in units}
    exe = [u for u in units if u["name"] == "pandoc-cli" and u["src"] == "local" and "exe" in u["id"] + u.get("type", "")] or \
          [u for u in units if u["name"] == "pandoc-cli" and u["src"] == "local"]
    if not exe:
        die("the plan has no pandoc-cli unit")
    linked, todo = set(), [x["id"] for x in exe]
    while todo:
        i = todo.pop()
        if i in linked or i not in ids:
            continue
        linked.add(i)
        todo += ids[i]["depends"]
    git_commits = {s["version"] for s in sources if s["kind"] == "git"}
    ghc_names = {s["name"] for s in sources if s["kind"] == "compiler-library"}
    rows, seen = [], {}
    for u in units:
        name, ver, t = u["name"], u["version"], u["src"]
        role = "linked" if u["id"] in linked else "build-tool"
        if t == "local":
            continue
        if t == "none":
            if u["type"] != "pre-existing":
                die("%s-%s has no source in the plan and is not a GHC-bundled package" % (name, ver))
            if name not in IN_GHC_TREE and name not in ghc_names:
                die("GHC-bundled package %s-%s is covered by no source row of sources.json" % (name, ver))
        elif t == "repo-tar":
            if u["repo"] != "https://hackage.haskell.org/":
                die("%s-%s comes from %r, not Hackage" % (name, ver, u["repo"]))
            h = u.get("sha256")
            if not h or not re.fullmatch(r"[0-9a-f]{64}", h):
                die("%s-%s has no SHA-256 in the plan" % (name, ver))
            key = (name, ver)
            if key in seen:
                if seen[key]["sha256"] != h:
                    die("%s-%s appears with two different SHA-256" % key)
                if role == "linked":
                    seen[key]["role"] = "linked"
                continue
            row = {"id": "hackage-%s-%s" % (name, ver), "kind": "hackage", "name": name, "version": ver, "url": HACKAGE % (name, ver, name, ver),
                   "sha256": h, "licence": u["licence"], "role": role,
                   "note": "cabal.project index-state pins the index this was resolved from; the SHA-256 is the one cabal verified"}
            seen[key] = row
            rows.append(row)
        elif t == "source-repo":
            if not re.fullmatch(r"[0-9a-f]{40}", u.get("tag") or ""):
                die("git dependency %s is pinned by %r, not a full commit" % (u.get("location"), u.get("tag")))
            if u["tag"] not in git_commits:
                die("git dependency %s at %s is not in sources.json" % (u["location"], u["tag"]))
        else:
            die("%s-%s has an unknown source type %r" % (name, ver, t))
    rows.sort(key=lambda r: (r["kind"], r["name"], r["version"]))
    out = []
    for s in sources:
        r = dict(s)
        r.setdefault("role", "linked")
        out.append(r)
    out += rows
    ids_seen = set()
    for r in out:
        if r["id"] in ids_seen:
            die("duplicate id " + r["id"])
        ids_seen.add(r["id"])
        for k in ("id", "kind", "name", "version", "url", "sha256", "licence", "role"):
            if not r.get(k):
                die("row %s has no %s" % (r.get("id"), k))
        if not re.fullmatch(r"[0-9a-f]{64}", r["sha256"]):
            die("row %s: sha256 is not 64 lower-case hex" % r["id"])
        if r["role"] == "linked" and r["licence"] == "unknown":
            die("row %s is linked into the module but its licence is unknown (the package is not in the cabal cache: pass --cabal-packages)" % r["id"])
    return {"schema": 1, "module": "markdown", "inputs": out}


def emit(doc, out, check, what):
    text = json.dumps(doc, indent=1, sort_keys=True) + "\n"
    if check:
        if open(check, encoding="utf-8").read() != text:
            die("%s is not what its source gives; regenerate it" % check)
        print("%s matches (%s)" % (check, what))
    elif out:
        tmp = out + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        os.replace(tmp, out)
        print("wrote %s (%s)" % (out, what))
    else:
        sys.stdout.write(text)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    a1 = sub.add_parser("snapshot")
    a1.add_argument("--plan", required=True)
    a1.add_argument("--cabal-packages", required=True, help="cabal's package cache (<CABAL_DIR>/packages/hackage.haskell.org), to read licences")
    a2 = sub.add_parser("inputs")
    a2.add_argument("--snapshot", required=True)
    a2.add_argument("--sources", required=True)
    for x in (a1, a2):
        x.add_argument("--out")
        x.add_argument("--check", help="compare with this file instead of writing")
    a = ap.parse_args()
    if a.cmd == "snapshot":
        doc = snapshot(json.load(open(a.plan, encoding="utf-8")), a.cabal_packages)
        emit(doc, a.out, a.check, "%d units" % len(doc["units"]))
    else:
        doc = build(json.load(open(a.snapshot, encoding="utf-8")), json.load(open(a.sources, encoding="utf-8")))
        emit(doc, a.out, a.check, "%d rows" % len(doc["inputs"]))


if __name__ == "__main__":
    main()
