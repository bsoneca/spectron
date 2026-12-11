#!/bin/bash
# Runs every `trace|spec|name` of a list through the JVM kernel (one JVM for all: `trace-batch`) and the binary (`trace`), and requires the same exit status and, when the check
# ran, the same text report and the same JSON report, byte for byte. A trace both refuse (exit 2, with a message) agrees when the messages are the same up to the parser's own
# detail (the text after `not JSON:`). Writes <dir>/{jvm,bin}/<name>.{exit,txt,txt.json,err} and <dir>/outcomes (one word per trace and finding); prints one DIFF line per difference.
#   env: JAVA (the java command), CP (the kernel's class path), SPECTRON (the binary); run from the repository root
#   usage: trace_compare.sh <list> <work dir>
set -euo pipefail
list="$1"; dir="$2"
mkdir -p "$dir/jvm" "$dir/bin"
"$JAVA" -cp "$CP" spectron.kernel.MainKt trace-batch "$list" "$dir/jvm"
one() {
  local line="$1" t s n code=0
  IFS='|' read -r t s n <<<"$line"
  "$SPECTRON" trace "$t" --spec "$s" --out "$DIR/bin/$n.txt" >/dev/null 2>"$DIR/bin/$n.err" || code=$?
  echo "$code" >"$DIR/bin/$n.exit"
}
export -f one; export DIR="$dir" SPECTRON
xargs -P 4 -I{} bash -c 'one "{}"' <"$list"
diffs=0; : >"$dir/outcomes"
while IFS='|' read -r t s n; do
  [[ -n "$n" ]] || continue
  jc="$(cat "$dir/jvm/$n.exit")"; bc="$(cat "$dir/bin/$n.exit")"
  if [[ "$jc" != "$bc" ]]; then echo "DIFF $n: exit $jc on the JVM kernel, $bc on the binary"; diffs=$((diffs + 1)); continue; fi
  if [[ "$jc" == 2 && -f "$dir/jvm/$n.err" ]]; then
    # the binary and the JVM kernel word a malformed line alike up to the parser's own detail (the text after `not JSON:`)
    if [[ "$(head -n1 "$dir/jvm/$n.err" | sed 's/not JSON:.*/not JSON/')" != "$(head -n1 "$dir/bin/$n.err" | sed 's/not JSON:.*/not JSON/')" ]]; then
      echo "DIFF $n: the errors differ: $(head -c 200 "$dir/jvm/$n.err") / $(head -c 200 "$dir/bin/$n.err")"; diffs=$((diffs + 1)); continue
    fi
    echo "refused" >>"$dir/outcomes"; continue
  fi
  if ! cmp -s "$dir/jvm/$n.txt" "$dir/bin/$n.txt"; then echo "DIFF $n: the text reports differ"; diffs=$((diffs + 1)); continue; fi
  if ! cmp -s "$dir/jvm/$n.txt.json" "$dir/bin/$n.txt.json"; then echo "DIFF $n: the JSON reports differ"; diffs=$((diffs + 1)); continue; fi
  v="$(grep -m1 '^Verdict: ' "$dir/bin/$n.txt" || true)"
  case "$v" in
    "Verdict: no violation"*) echo "allowed" ;;
    "Verdict: VIOLATION"*) echo "violation" ;;
    "Verdict: PROPERTY BROKEN"*) echo "property" ;;
    "Verdict: reachable"*) echo "reachable" ;;
    "Verdict: not decided"*) echo "undecided" ;;
    *) echo "other" ;;
  esac >>"$dir/outcomes"
  if grep -q '^       not covered' "$dir/bin/$n.txt"; then echo "notcovered" >>"$dir/outcomes"; fi
  if grep -q 'unrecorded move' "$dir/bin/$n.txt"; then echo "bridged" >>"$dir/outcomes"; fi
done <"$list"
echo "$diffs" >"$dir/diffs"
[[ "$diffs" == 0 ]]
