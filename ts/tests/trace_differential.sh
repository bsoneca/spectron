#!/bin/bash
# The differential run of the two kernels on random traces: ts/tests/generate.ts writes <count> programs from <seed>, ts/tests/tracegen.ts derives traces from the kernel's own
# exploration of each of them and of the extra programs (a flow with rules, a flow with reducers, a program whose world set is too big), corrupts most (a name the program does not
# have, a step dropped, repeated or swapped, a state, a value or the clock changed, a transaction that comes back, an export of no rows) and makes snapshots (a table read once);
# each trace is run through the JVM kernel (one JVM for all: `trace-batch`) and the binary (`trace`). The two must agree: the same exit status and, when the check ran, the same text
# report and the same JSON report, byte for byte; a trace both refuse (exit 2) agrees. Prints the seed, the counts, how they ended, and for each kind of corruption how many the check
# did not accept. A kind the generator knows to be always caught (`detect`), a trace that is what the specification allows (`accept`) and a world set too big to hold (`exit2`)
# are asserted.
#   env: JAVA (the java command), CP (the kernel's class path), SPECTRON (the binary), DENO (the pinned deno); run from the repository root
#   usage: trace_differential.sh <seed> <count of programs> <traces per program> <work dir> [<extra program>...]
set -euo pipefail
seed="$1"; count="$2"; per="$3"; dir="$4"; shift 4
rm -rf "$dir"; mkdir -p "$dir"
"$DENO" run -q --frozen --config ts/deno.json --allow-write="$dir" ts/tests/generate.ts "$seed" "$count" "$dir/programs" >/dev/null
made="$("$DENO" run -q --frozen --config ts/deno.json --allow-read --allow-write="$dir" --allow-env='LOCKDOWN_*' --allow-import=raw.githubusercontent.com ts/tests/tracegen.ts "$seed" "$dir/programs" "$dir/traces" "$per" "$@" | grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating')"
ts_dir="$(dirname "$0")"
list="$dir/traces/list.txt"
if "$ts_dir/trace_compare.sh" "$list" "$dir"; then :; fi
c() { grep -c "^$1\$" "$dir/outcomes" || true; }
diffs="$(cat "$dir/diffs")"
# what each kind of trace came to on the binary: its exit status, joined to the kind and to what the generator expects of it
: >"$dir/ended"
while IFS='|' read -r name kind expect; do
  [[ -n "$name" ]] || continue
  echo "$kind $expect $name $(cat "$dir/bin/$name.exit")" >>"$dir/ended"
done <"$dir/traces/tags.txt"
missed=0
while read -r kind expect name code; do
  case "$expect:$code" in
    detect:0) echo "MISSED $name ($kind): a trace that is wrong was accepted"; missed=$((missed + 1)) ;;
    accept:0 | exit2:2) ;;
    accept:*) echo "MISSED $name ($kind): a trace of what the specification did was not accepted (exit $code)"; missed=$((missed + 1)) ;;
    exit2:*) echo "MISSED $name ($kind): exit $code, 2 was expected"; missed=$((missed + 1)) ;;
  esac
done <"$dir/ended"
echo "kinds of trace, and how many were not accepted (exit 1 or 2):"
awk '{ n[$1]++; if ($4 != 0) d[$1]++ } END { for (k in n) printf "  %-17s %5d traces, %5d not accepted (%d%%)\n", k, n[k], d[k], (n[k] ? 100 * d[k] / n[k] : 0) }' "$dir/ended" | sort
echo "trace differential: seed $seed, $made: $(c allowed) with no violation, $(c violation) violations, $(c property) properties broken, $(c reachable) snapshots reachable, $(c undecided) not decided, $(c refused) refused by both (exit 2); $(c notcovered) with a step not covered, $(c bridged) with an assumed move; $diffs differ, $missed expectations missed"
if [[ "$diffs" != 0 || "$missed" != 0 ]]; then exit 1; fi
