#!/bin/bash
# The differential run of the two kernels on random traces: ts/tests/generate.ts writes <count> programs from <seed>, ts/tests/tracegen.ts derives traces from the kernel's
# own exploration of each (and corrupts some: a step dropped, a state or a field changed, two steps swapped, a wrong payload, a step repeated, the clock moved) and snapshots
# (a table read once), and each trace is run through the JVM kernel (one JVM for all: `trace-batch`) and the binary (`trace`). The two must agree: the same exit status and,
# when the check ran, the same text report and the same JSON report, byte for byte; a trace both refuse (exit 2) agrees. Prints the seed, the counts and how they ended.
#   env: JAVA (the java command), CP (the kernel's class path), SPECTRON (the binary), DENO (the pinned deno); run from the repository root
#   usage: trace_differential.sh <seed> <count of programs> <traces per program> <work dir>
set -euo pipefail
seed="$1"; count="$2"; per="$3"; dir="$4"
rm -rf "$dir"; mkdir -p "$dir"
"$DENO" run -q --frozen --config ts/deno.json --allow-write="$dir" ts/tests/generate.ts "$seed" "$count" "$dir/programs" >/dev/null
made="$("$DENO" run -q --frozen --config ts/deno.json --allow-read="$dir" --allow-write="$dir" ts/tests/tracegen.ts "$seed" "$dir/programs" "$dir/traces" "$per")"
ts_dir="$(dirname "$0")"
list="$dir/traces/list.txt"
if "$ts_dir/trace_compare.sh" "$list" "$dir"; then :; fi
c() { grep -c "^$1\$" "$dir/outcomes" || true; }
diffs="$(cat "$dir/diffs")"
echo "trace differential: seed $seed, $made: $(c allowed) with no violation, $(c violation) violations, $(c property) properties broken, $(c reachable) snapshots reachable, $(c undecided) not decided, $(c refused) refused by both (exit 2); $(c notcovered) with a step not covered, $(c bridged) with an assumed move; $diffs differ"
if [[ "$diffs" != 0 ]]; then exit 1; fi
