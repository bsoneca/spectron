#!/bin/bash
# The differential run of the two kernels on random programs: ts/tests/generate.ts writes <count> programs from <seed>, and each is run through the JVM kernel and the
# binary (`spec`). The two must agree: the same exit status, and, when the program loads, the same text report and the same JSON report, byte for byte.
# A program both kernels refuse (exit 2) agrees. Prints the seed, the count, and how many programs were explored, had a violation or failed a chart check.
#   env: JAVA (the java command), CP (the kernel's class path), SPECTRON (the binary), DENO (the pinned deno); run from the repository root
#   usage: differential.sh <seed> <count> <work dir>
set -euo pipefail
seed="$1"; count="$2"; dir="$3"
rm -rf "$dir"; mkdir -p "$dir"
"$DENO" run -q --frozen --config ts/deno.json --allow-write="$dir" ts/tests/generate.ts "$seed" "$count" "$dir/programs" >/dev/null
one() {
  local p="$1" n; n="$(basename "$p" .json)"
  local jc=0 bc=0
  "$JAVA" -cp "$CP" spectron.kernel.MainKt spec "$p" --out "$DIR/$n.jvm.txt" >/dev/null 2>"$DIR/$n.jvm.err" || jc=$?
  "$SPECTRON" spec "$p" --out "$DIR/$n.bin.txt" >/dev/null 2>"$DIR/$n.bin.err" || bc=$?
  if [[ "$jc" != "$bc" ]]; then echo "DIFF $n: exit $jc on the JVM kernel, $bc on the binary"
  elif [[ "$jc" == 2 ]]; then echo "ok refused $n"
  elif ! cmp -s "$DIR/$n.jvm.txt" "$DIR/$n.bin.txt"; then echo "DIFF $n: the text reports differ"
  elif ! cmp -s "$DIR/$n.jvm.txt.json" "$DIR/$n.bin.txt.json"; then echo "DIFF $n: the JSON reports differ"
  elif grep -q '^exploration skipped' "$DIR/$n.bin.txt"; then echo "ok chart-failed $n"
  elif [[ "$jc" == 1 ]]; then echo "ok violated $n"
  else echo "ok held $n"; fi
}
export -f one; export DIR="$dir" JAVA CP SPECTRON
results="$(printf '%s\n' "$dir"/programs/p*.json | sort -V | xargs -P 4 -I{} bash -c 'one {}' | sort)"
diffs="$(grep -c '^DIFF' <<<"$results" || true)"
count_of() { grep -c "^ok $1 " <<<"$results" || true; }
echo "differential: seed $seed, $count programs: $(count_of held) held, $(count_of violated) violated, $(count_of chart-failed) failed a chart check, $(count_of refused) refused by both; $diffs differ"
if [[ "$diffs" != 0 ]]; then grep '^DIFF' <<<"$results" | head -10; exit 1; fi
