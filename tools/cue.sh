#!/usr/bin/env bash
# Prints the path of a CUE v0.18.0 binary on stdout, nothing else (every message goes to stderr).
# Why: the version the committed exports were made with (run.sh checks it); nobody installs CUE to run spectron, so when
# `cue` is not on PATH at that version this script downloads the release, checks its SHA-256 against the hash
# pinned below, and caches it under ${SPECTRON_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/spectron}.
# CUE=<binary> overrides everything: its path is printed as given (run.sh still checks its version).
# Keep `version` in sync with run.sh's `cue_wanted` (both say v0.18.0).
set -euo pipefail
version="v0.18.0"

# a. CUE=<binary> wins: print it, do nothing else
if [[ -n "${CUE:-}" ]]; then
  echo "$CUE"
  exit 0
fi

# b. `cue` on PATH, when it is the pinned version
if command -v cue >/dev/null 2>&1; then
  on_path="$(command -v cue)"
  if [[ "$(cue version 2>/dev/null | sed -n 1p)" == "cue version $version" ]]; then
    echo "$on_path"
    exit 0
  fi
  echo "note: $(basename "$on_path") on PATH is not cue $version; looking in the cache" >&2
fi

cache_dir="${SPECTRON_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/spectron}"
cue_dir="$cache_dir/cue-$version"
cue_path="$cue_dir/cue"

# c. the cache: trust it only when it is the pinned version
if [[ -x "$cue_path" ]]; then
  if [[ "$("$cue_path" version 2>/dev/null | sed -n 1p)" == "cue version $version" ]]; then
    echo "$cue_path"
    exit 0
  fi
  echo "note: the cached cue at $cue_path is not $version; fetching it again" >&2
fi

# d. download the pinned release
os="$(uname -s)"; arch="$(uname -m)"
case "$os/$arch" in
  Darwin/arm64) target="darwin_arm64" ;;
  Darwin/x86_64) target="darwin_amd64" ;;
  Linux/x86_64) target="linux_amd64" ;;
  Linux/aarch64 | Linux/arm64) target="linux_arm64" ;;
  *)
    echo "FAIL: no pinned cue $version for $os $arch; install cue $version and set CUE=<the binary>" >&2
    exit 1
    ;;
esac
# CUE is a static Go binary: no musl check, unlike deno.sh
case "$target" in
  darwin_arm64) sha_want="9f8959a8a8bee82db08facd890b138f285c0b850b8b18125086761c0fded58a5" ;;
  darwin_amd64) sha_want="d122cb6717bc6b80240882a3a85ae5d364e5483e57829c185d58214bd93206e9" ;;
  linux_amd64) sha_want="6f763cc20c42174344fbead70737714d63a50c3fa7ec71179e67974c4f9c5f81" ;;
  linux_arm64) sha_want="20b99a70821f358413318d80c956d36214aa98f61307af19130d31c3490b8451" ;;
esac
url="https://github.com/cue-lang/cue/releases/download/$version/cue_${version}_$target.tar.gz"

missing=""
command -v curl >/dev/null 2>&1 || missing="$missing curl"
command -v tar >/dev/null 2>&1 || missing="$missing tar"
if ! command -v shasum >/dev/null 2>&1 && ! command -v sha256sum >/dev/null 2>&1; then
  missing="$missing shasum-or-sha256sum"
fi
if [[ -n "$missing" ]]; then
  echo "FAIL: missing:$missing; install it, or install cue $version and set CUE=<the binary>" >&2
  exit 1
fi

mkdir -p "$cache_dir"
# the temp dir is in the cache folder ($cache_dir), beside cue-$version, so the `mv` is one rename on one filesystem
tmp="$(mktemp -d "$cache_dir/cue-fetch.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

curl -fsSL "$url" -o "$tmp/cue.tar.gz"
if command -v shasum >/dev/null 2>&1; then
  sha_got="$(shasum -a 256 "$tmp/cue.tar.gz" | cut -d' ' -f1)"
else
  sha_got="$(sha256sum "$tmp/cue.tar.gz" | cut -d' ' -f1)"
fi
if [[ "$sha_got" != "$sha_want" ]]; then
  echo "FAIL: cue $version ($target) fails its hash check: got $sha_got, pinned $sha_want; nothing is cached" >&2
  exit 1
fi
tar -xzf "$tmp/cue.tar.gz" -C "$tmp" cue   # only the cue member: the archive's other files are not kept
mkdir -p "$cue_dir"   # only once the download is known good: a failure caches nothing
chmod +x "$tmp/cue"
# atomic: the binary appears whole at its final path, never half written (the temp dir is on the same filesystem,
# and two runs fetching at once each move their own whole copy)
mv -f "$tmp/cue" "$cue_path"
echo "fetched CUE $version for $target into $cue_dir" >&2
echo "$cue_path"
