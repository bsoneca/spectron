#!/usr/bin/env bash
# Prints the path of a Deno 2.9.7 binary on stdout, nothing else (every message goes to stderr).
# Why: the version pronto pins (its .mise.toml); nobody installs Deno to run spectron, so when
# `deno` is not on PATH this script downloads that release, checks its SHA-256 against the hash
# pinned below, and caches it under ${SPECTRON_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/spectron}.
# DENO=<binary> overrides everything: its path is printed as given (run.sh still checks its version).
# Keep `version` in sync with run.sh's `deno_wanted` (both say 2.9.7).
set -euo pipefail
version="2.9.7"

# a. DENO=<binary> wins: print it, do nothing else
if [[ -n "${DENO:-}" ]]; then
  echo "$DENO"
  exit 0
fi

# b. `deno` on PATH, when it is the pinned version
if command -v deno >/dev/null 2>&1; then
  on_path="$(command -v deno)"
  if [[ "$(deno --version 2>/dev/null | sed -n 1p | cut -d' ' -f2)" == "$version" ]]; then
    echo "$on_path"
    exit 0
  fi
  echo "note: $(basename "$on_path") on PATH is not deno $version; looking in the cache" >&2
fi

cache_dir="${SPECTRON_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/spectron}"
deno_dir="$cache_dir/deno-$version"
deno_path="$deno_dir/deno"

# c. the cache: trust it only when it is the pinned version
if [[ -x "$deno_path" ]]; then
  if [[ "$("$deno_path" --version 2>/dev/null | sed -n 1p | cut -d' ' -f2)" == "$version" ]]; then
    echo "$deno_path"
    exit 0
  fi
  echo "note: the cached deno at $deno_path is not $version; fetching it again" >&2
fi

# d. download the pinned release
os="$(uname -s)"; arch="$(uname -m)"
case "$os/$arch" in
  Darwin/arm64) target="aarch64-apple-darwin" ;;
  Darwin/x86_64) target="x86_64-apple-darwin" ;;
  Linux/x86_64) target="x86_64-unknown-linux-gnu" ;;
  Linux/aarch64 | Linux/arm64) target="aarch64-unknown-linux-gnu" ;;
  *)
    echo "FAIL: no pinned deno $version for $os $arch; install deno $version and set DENO=<the binary>" >&2
    exit 1
    ;;
esac
case "$target" in
  *-unknown-linux-gnu)
    if ldd --version 2>&1 | grep -qi musl; then
      echo "FAIL: deno's release is built for glibc; on musl (e.g. Alpine) install deno $version and set DENO=<the binary>" >&2
      exit 1
    fi ;;
esac
case "$target" in
  aarch64-apple-darwin) sha_want="5cd46d6268f6f78f5d88bdc7159d20bd44cdaa4b3303474839f87ec6fe7ae25c" ;;
  x86_64-apple-darwin) sha_want="95daaff11c116a52ad54785e7914c8e9c9cdcaba793c5ed929c74ca2d8e6259a" ;;
  x86_64-unknown-linux-gnu) sha_want="c6527f24f4b16031d3ae4fa9f658d5f11534c8d84ce7dc8502420280919c3490" ;;
  aarch64-unknown-linux-gnu) sha_want="c832298b1ad4422481334855f6003e0f54145762c5a134f20a489511d2f65bbf" ;;
esac
url="https://github.com/denoland/deno/releases/download/v$version/deno-$target.zip"

missing=""
command -v curl >/dev/null 2>&1 || missing="$missing curl"
command -v unzip >/dev/null 2>&1 || missing="$missing unzip"
if ! command -v shasum >/dev/null 2>&1 && ! command -v sha256sum >/dev/null 2>&1; then
  missing="$missing shasum-or-sha256sum"
fi
if [[ -n "$missing" ]]; then
  echo "FAIL: missing:$missing; install it, or install deno $version and set DENO=<the binary>" >&2
  exit 1
fi

mkdir -p "$cache_dir"
# the temp dir is in the cache folder ($cache_dir), beside deno-$version, so the `mv` is one rename on one filesystem
tmp="$(mktemp -d "$cache_dir/deno-fetch.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

curl -fsSL "$url" -o "$tmp/deno.zip"
if command -v shasum >/dev/null 2>&1; then
  sha_got="$(shasum -a 256 "$tmp/deno.zip" | cut -d' ' -f1)"
else
  sha_got="$(sha256sum "$tmp/deno.zip" | cut -d' ' -f1)"
fi
if [[ "$sha_got" != "$sha_want" ]]; then
  echo "FAIL: deno $version ($target) fails its hash check: got $sha_got, pinned $sha_want; nothing is cached" >&2
  exit 1
fi
unzip -q "$tmp/deno.zip" -d "$tmp"
mkdir -p "$deno_dir"   # only once the download is known good: a failure caches nothing
chmod +x "$tmp/deno"
# atomic: the binary appears whole at its final path, never half written (the temp dir is on the same filesystem,
# and two runs fetching at once each move their own whole copy)
mv -f "$tmp/deno" "$deno_path"
echo "fetched Deno $version for $target into $deno_dir" >&2
echo "$deno_path"
