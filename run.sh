#!/usr/bin/env bash
# Every check of spectron; exit 0 only when every row of the flows' check.cue files holds, with its key content.
#   1. the programs and the checks satisfy the schema; every #Flow's chart satisfies pronto's machine schema, and what the schema must refuse is refused (schema/testdata);
#      the committed exports (programs and flows/<flow>/check.json) are what the `cue` commands of flows/README.md export
#      (this step only CHECKS that: it never overwrites them);
#   2. the binary (dist/spectron, built once by `deno compile`: the kernel in TypeScript, pronto's released compiler and runtime inside it) and its unit tests;
#      every Kotlin module's unit tests, built and run once; the binary offline, and writing only its reports;
#   3. every row (checks 1, 2 sequential, 2 interleaved, 2 faults, 3, gaps, oracle), its report in out/<row>.txt, timed and asserted. The spec, trace and oracle rows run
#      on the binary too, and the binary's report must be the JVM kernel's byte for byte (the lines allowed to differ are listed below, with why); a trace row's exit status,
#      text and JSON are the same on both, and the binary gives the same report on two more runs;
#   4. the table `row | expected | got | seconds`.
# One Gradle start builds the tests and the run classpath; every row is then a `java -cp`. Run from anywhere.
# Needs: cue v0.18.0 exactly (fetched by tools/cue.sh when absent, or CUE=<the binary>; the first run fetches the pinned pronto release from the CUE registry), deno 2.9.7 exactly (fetched by tools/deno.sh when absent, or DENO=<the binary>; it builds
# and tests the binary, and the first run fetches pronto's and omnishell's released sources by tag, and a few npm packages, into Deno's cache; the binary needs no Deno),
# python3 3.9 or newer (the Python adapter, adapters/python; standard library only), jq, a JDK 21 (JAVA_HOME, or `java` on PATH), nothing else (jq also does the timing and the rows' regular expressions).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"

# the Python adapter's one tool: python3, 3.9 or newer, standard library only
command -v python3 >/dev/null 2>&1 || { echo "FAIL: python3 is missing: the Python adapter (adapters/python) needs python3 3.9 or newer on PATH"; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' || { echo "FAIL: python3 is $(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])'), the Python adapter (adapters/python) needs python3 3.9 or newer"; exit 1; }
py_version="$(python3 -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')"
export PYTHONDONTWRITEBYTECODE=1

now() { jq -n 'now * 1000 | floor / 1000'; }
since() { jq -n --argjson a "$1" --argjson b "$2" --argjson d "$3" '($b - $a) * pow(10; $d) | round / pow(10; $d)'; }

work="$(mktemp -d "${TMPDIR:-/tmp}/spectron-run.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# ---- 1
echo "== 1. programs and checks satisfy the schema; committed exports are what cue exports"
# the committed JSON is byte-compared with an export, and the export's key order is a property of the CUE evaluator
cue_wanted="v0.18.0"   # keep in sync with the `version` of tools/cue.sh
cue_bin="$(tools/cue.sh)" || { echo "FAIL: could not get cue $cue_wanted (tools/cue.sh)"; exit 1; }
# every `cue` below runs the pinned binary
cue() { "$cue_bin" "$@"; }
[[ "$(cue version | sed -n 1p)" == "cue version $cue_wanted" ]] || { echo "FAIL: cue $cue_wanted is required (the committed exports were made with it); got: $(cue version | sed -n 1p)"; exit 1; }
# Deno builds the binary that holds pronto's released runtime (ts/): the version pronto pins (its .mise.toml), and the tags ts/deno.json imports are the versions the CUE pins resolve
deno_wanted="2.9.7"   # keep in sync with the `version` of tools/deno.sh
deno="$(tools/deno.sh)" || { echo "FAIL: could not get deno $deno_wanted (tools/deno.sh)"; exit 1; }
[[ "$("$deno" --version 2>/dev/null | sed -n 1p | cut -d' ' -f2)" == "$deno_wanted" ]] || { echo "FAIL: deno $deno_wanted is required (pronto's pin; DENO=<binary> names another place); got: $("$deno" --version 2>&1 | sed -n 1p)"; exit 1; }
echo "ok   deno $deno_wanted"
# the flows: every folder of flows/ with a check.cue
flows=(); for d in flows/*/; do [[ -f "$d/check.cue" ]] && flows+=("$(basename "$d")"); done
# every program is generated. In a flow's folder:
#   - a source is a `<name>.cue` that holds `flow: #Flow & {...}`; it lowers to `<name>.json`. Its `// with: <file>.cue` lines name files it is unified with (what several sources share: a file of its folder, or of another flow's, as `../<flow>/<file>.cue`);
#   - a patch is a `<name>.patch.cue` whose first line, `// patches: <source>.cue`, names the source it changes; it lowers to `<name>.json`.
# `discover <root>` prints one line per program, `<json>|<the files that lower to it>`, and fails for a program with no source (a JSON nothing generates)
# and for a file that mentions `#Flow` and is neither a source, a patch nor a shared file (what it holds would go unchecked).
# a path without its `x/../` steps
norm() { local p="$1"; while [[ "$p" == */../* ]]; do p="$(sed -E 's#[^/]+/\.\./##' <<<"$p")"; done; echo "$p"; }
discover() {
  local root="$1" src dir name target w shared=" " json
  local -a files=() recorded=()
  for src in "$root"/flows/*/*.cue; do
    [[ -e "$src" ]] || continue
    name="$(basename "$src")"; [[ "$name" == check*.cue || "$name" == *.patch.cue ]] && continue
    grep -Eq '^flow:[[:space:]]*#Flow[[:space:]]*&' "$src" || continue
    for w in $(sed -n 's|^//[[:space:]]*with:[[:space:]]*\([A-Za-z0-9_./-]*\.cue\)[[:space:]]*$|\1|p' "$src"); do shared+="$(norm "$(dirname "$src")/$w") "; done
  done
  for src in "$root"/flows/*/*.cue; do
    [[ -e "$src" ]] || continue
    dir="$(dirname "$src")"; name="$(basename "$src")"
    [[ "$name" == check*.cue ]] && continue
    if [[ "$name" == *.patch.cue ]]; then
      target="$(sed -n '1s|^//[[:space:]]*patches:[[:space:]]*\([A-Za-z0-9_./-]*\.cue\)[[:space:]]*$|\1|p' "$src")"
      if [[ -z "$target" || ! -f "$dir/$target" ]] || ! grep -Eq '^flow:[[:space:]]*#Flow[[:space:]]*&' "$dir/$target"; then echo "FAIL: $src must start with '// patches: <source>.cue', naming a source in its folder" >&2; return 1; fi
      files=(); for w in $(sed -n 's|^//[[:space:]]*with:[[:space:]]*\([A-Za-z0-9_./-]*\.cue\)[[:space:]]*$|\1|p' "$dir/$target"); do files+=("$(norm "$dir/$w")"); done
      files+=("$dir/$target" "$src"); json="$dir/${name%.patch.cue}.json"
    elif grep -Eq '^flow:[[:space:]]*#Flow[[:space:]]*&' "$src"; then
      files=(); for w in $(sed -n 's|^//[[:space:]]*with:[[:space:]]*\([A-Za-z0-9_./-]*\.cue\)[[:space:]]*$|\1|p' "$src"); do
        [[ -f "$dir/$w" ]] || { echo "FAIL: $src names $w in a '// with:' line, and there is no such file (a path relative to the source's folder)" >&2; return 1; }
        files+=("$(norm "$dir/$w")")
      done
      files+=("$src"); json="$dir/${name%.cue}.json"
    else
      [[ "$shared" == *" $src "* ]] && continue
      if grep -q '#Flow' "$src"; then echo "FAIL: $src mentions #Flow but is not a source (a line 'flow: #Flow & {...}'), a patch or a shared file named by a '// with:' line: nothing would check it" >&2; return 1; fi
      continue
    fi
    recorded+=("$json"); echo "$json|${files[*]}"
  done
  for json in "$root"/flows/*/*.json; do
    [[ -e "$json" && "$(basename "$json")" != check.json && "$json" != *.pos.json ]] || continue   # a `<name>.pos.json` is a program's positions (spectron where), not a program
    [[ " ${recorded[*]-} " == *" $json "* ]] || { echo "FAIL: $json has no source: every program is generated from a flow's CUE (flows/README.md)" >&2; return 1; }
  done
}
# self-test of the discovery: a source written with other spacing is still found, and the two ways a program could escape the checks are refused
selftest_root="$work/discover"
mkdir -p "$selftest_root/flows/t"
printf '%s\n' 'package spectron' 'flow:  #Flow & {  // spacing' '}' 'lowered: 1' >"$selftest_root/flows/t/t.cue"
echo '{}' >"$selftest_root/flows/t/t.json"
[[ "$(discover "$selftest_root")" == "$selftest_root/flows/t/t.json|$selftest_root/flows/t/t.cue" ]] || { echo "FAIL: discovery does not find a source written as 'flow:  #Flow & {  // spacing'"; exit 1; }
rm "$selftest_root/flows/t/t.cue"
if discover "$selftest_root" >/dev/null 2>&1; then echo "FAIL: discovery accepts a program with no source"; exit 1; fi
printf '%s\n' 'package spectron' 'flow : #Flow & {' '}' >"$selftest_root/flows/t/t.cue"
if discover "$selftest_root" >/dev/null 2>&1; then echo "FAIL: discovery accepts a file that mentions #Flow and is not recognised"; exit 1; fi
rm -r "$selftest_root"
echo "ok   discovery: a source is found however it is spaced; a program with no source, and an unrecognised #Flow file, are refused"
programs="$(discover .)" || exit 1
while IFS='|' read -r json list; do
  [[ -n "$json" ]] || continue
  read -r -a files <<<"$list"
  cue vet -c schema/program.cue schema/flow.cue "${files[@]}"; echo "ok   ${files[*]} (the charts are pronto machines)"
  cue export schema/program.cue schema/flow.cue "${files[@]}" -e lowered --out json >"$work/lowered.json"
  diff -u "$json" "$work/lowered.json" >/dev/null || { echo "FAIL: $json drifted from its cue export (flows/README.md)"; exit 1; }
  cue vet -c -d '#Program' schema/program.cue "$json"; echo "ok   $json is what ${files[*]} lowers to"
done <<<"$programs"
# the tags of ts/deno.json are the releases the CUE pins resolve: pronto's from this module, omnishell's from the pronto release's own module
pronto_tag="$(cue export cue.mod/module.cue -e 'deps."github.com/bonisoft3/pronto@v1".v' --out text)"
if [[ -n "${CUE_CACHE_DIR:-}" ]]; then cue_cache="$CUE_CACHE_DIR"; elif [[ "$(uname)" == Darwin ]]; then cue_cache="$HOME/Library/Caches/cue"; else cue_cache="${XDG_CACHE_HOME:-$HOME/.cache}/cue"; fi
pronto_mod="$cue_cache/mod/extract/github.com/bonisoft3/pronto@$pronto_tag/cue.mod/module.cue"
[[ -f "$pronto_mod" ]] || { echo "FAIL: the pronto release $pronto_tag is not in the CUE cache ($pronto_mod)"; exit 1; }
omnishell_tag="$(cue export "$pronto_mod" -e 'deps."github.com/bonisoft3/omnishell@v0".v' --out text)"
for pair in "pronto/|bonisoft3/pronto|$pronto_tag" "omnishell/|bonisoft3/omnishell|$omnishell_tag"; do
  IFS='|' read -r key repo tag <<<"$pair"
  want="https://raw.githubusercontent.com/$repo/$tag/"
  got="$(jq -r --arg k "$key" '.imports[$k] // empty' ts/deno.json)"
  [[ -n "$tag" && "$got" == "$want" ]] || { echo "FAIL: ts/deno.json imports $key as '$got', and the CUE pins resolve $repo to $tag ('$want')"; exit 1; }
done
echo "ok   ts/deno.json imports pronto $pronto_tag and omnishell $omnishell_tag, the releases the CUE pins resolve"
# what the schema must refuse: each case is schema/testdata/base.cue (flowbase.cue for the bad-flow-* ones) plus one file, and the refusal must name the field
negatives=(
  "bad-chart|bad.chart.config.startIn: field not allowed"
  "bad-tier|bad.chart.setup.types.events.extra.tier"
  "bad-version|bad.chart.setup.version"
  "bad-shape|bad.chart.setup.types.context.fields.note.type"
  "bad-after|bad.chart.config.states.a.after: conflicting values"
  "bad-env-missing|bad.checks.envAreMechaEvents.0: undefined field: nosuch"
  "bad-env-tier|bad.checks.envAreMechaEvents.0.tier: conflicting values \"omnishell\" and \"mecha\""
  "bad-optional-missing|bad.checks.optionalContextAreIntegers.0: undefined field: nosuch"
  "bad-optional-bool|bad.checks.optionalPayloadAreIntegers.0.type"
  "bad-guard-reads|bad.chart.setup.guards.isBig.reads.0: conflicting values \"size\" and \"flag\""
  "bad-guard-spec|bad.checks.transitionNamesExist.0.2: undefined field: isOdd"
  "bad-action-steps|bad.checks.transitionNamesExist.0.2: undefined field: doIt"
  "bad-action-set|bad.checks.actionWritesAreContextFields.0: undefined field: nosuch"
  "bad-startin|bad.checks.startInAreStates.1: undefined field: nosuch"
  "bad-initial|bad.checks.initialIsAState: undefined field: nosuch"
  "bad-ignore|bad.checks.ignoreAreEvents.0: undefined field: nosuch"
  "bad-target|bad.checks.transitionNamesExist.0.0: undefined field: nosuch"
  "bad-flow-spawn|flowbase.checks.spawnTargetsExist.0: undefined field: nosuch"
  "bad-flow-send-machine|flowbase.checks.sendTargetsAreInsideEvents.0: undefined field: nosuch"
  "bad-flow-send-event|flowbase.checks.sendTargetsAreInsideEvents.0: undefined field: nosuch"
  "bad-flow-send-tier|flowbase.checks.sendTargetsAreInsideEvents.0.tier: conflicting values \"omnishell\" and \"mecha\""
  "bad-flow-read-of|flowbase.checks.readTargetsExist.0: undefined field: nosuch"
  "bad-flow-read-orderby|flowbase.checks.readOrderByIsAField.0: undefined field: nosuch"
  "bad-flow-read-orderby-flag|flowbase.checks.readOrderByIsAField.0.type: conflicting values \"boolean\" and \"integer\""
  "bad-flow-clock-range|flowbase.bounds.clock.0: invalid value 9007199254740992 (out of bound <=9007199254740991)"
  "bad-flow-contact-range|flowbase.bounds.contacts.0: invalid value -9007199254740992 (out of bound >=-9007199254740991)"
  "bad-flow-read-within|flowbase.checks.readWithinIsAField.0: undefined field: nosuch"
  "bad-flow-read-match|flowbase.checks.readMatchAreFields.0.0: undefined field: nosuch"
  "bad-flow-read-match-own|flowbase.checks.readMatchAreFields.0.1: undefined field: nosuch"
  "bad-flow-read-state|flowbase.checks.readStatesExist.0: undefined field: nosuch"
  "bad-flow-property|flowbase.checks.propertyMachinesExist.0.0: undefined field: nosuch"
  "bad-rule-both|rbase.checks.guardIsASpecOrARule.0.\"guard isBig has a spec and names a rule: a guard is one or the other\": conflicting values false and true"
  "bad-rule-no-file|rbase.checks.ruleGuardsNeedARulesFile.0: cannot reference optional field: rules"
  "bad-rule-unused-file|rbase.checks.rulesFileHasARule.0: incompatible list lengths (0 and 1)"
  "bad-rule-event|rbase.checks.ruleEventReadsAreCarried.0: undefined field: nosuch"
  "bad-rule-file-name|rbase.checks.ruleGuardsNeedARulesFile.0: 2 errors in empty disjunction"
  "bad-rule-name-invariant|rbase.guards.isBig.rule: 2 errors in empty disjunction"
  "bad-rule-name-project|rbase.guards.isBig.rule: 2 errors in empty disjunction"
  "bad-reduce-both|dbase.checks.actionIsDataOrARule.0.\"action bump is in actions and in reducers: an action's writes are steps or a rule, not both\": conflicting values false and true"
  "bad-reduce-no-file|dbase.checks.ruleActionsNeedARulesFile.0: cannot reference optional field: rules"
  "bad-reduce-write-field|dbase.checks.ruleActionWritesAreContextFields.0: undefined field: nosuch"
  "bad-reduce-no-writes|dbase.checks.ruleActionWritesSomething.0.\"rule action bump writes no field: a reducer's contract lists the fields it may change\": conflicting values false and true"
  "bad-reduce-no-contract|dbase.checks.ruleActionHasAContract.0.\"rule action bump has no contract in the chart's setup.actions: it states what the rule reads and writes\": conflicting values false and true"
  "bad-reduce-event|dbase.checks.ruleActionEventReadsAreCarried.0: undefined field: nosuch"
  "bad-reduce-name-invariant|dbase.reducers.bump.rule: 2 errors in empty disjunction"
  "bad-reduce-name-project|dbase.reducers.bump.rule: 2 errors in empty disjunction"
  "bad-reduce-also-set|dbase.reducers.bump.also.0.set: field not allowed"
  "bad-reduce-two-writers|dbase.checks.oneWriteAMove.0.writers: invalid value 2 (out of bound <=1)"
  "bad-reduce-unused-file|dbase.checks.rulesFileHasARule.0: incompatible list lengths (0 and 1)"
)
# the lines of every committed trace are what schema/trace.cue says a trace line is (the first line may be a header)
trace_lines=0
for t in flows/*/traces/*.jsonl; do
  n=0
  while IFS= read -r l; do
    n=$((n + 1)); def='#TraceRow'; [[ "$n" == 1 && "$l" != *'"machine"'* ]] && def='#TraceHeader'
    printf '%s' "$l" >"$work/trace-line.json"
    cue vet -c -d "$def" schema/trace.cue "$work/trace-line.json" || { echo "FAIL: $t:$n is not a $def"; exit 1; }
    trace_lines=$((trace_lines + 1))
  done <"$t"
done
echo "ok   schema/trace.cue: $trace_lines lines of the committed traces"
cue vet -c schema/program.cue schema/flow.cue schema/testdata/base.cue; echo "ok   schema/testdata/base.cue (the valid base of the cases below)"
cue vet -c schema/program.cue schema/flow.cue schema/testdata/flowbase.cue; echo "ok   schema/testdata/flowbase.cue (the valid base of the bad-flow-* cases)"
cue vet -c schema/program.cue schema/flow.cue schema/testdata/rulesbase.cue; echo "ok   schema/testdata/rulesbase.cue (the valid base of the bad-rule-* cases)"
cue vet -c schema/program.cue schema/flow.cue schema/testdata/reducebase.cue; echo "ok   schema/testdata/reducebase.cue (the valid base of the bad-reduce-* cases)"
for n in "${negatives[@]}"; do
  case="${n%%|*}"; want="${n#*|}"; tbase=base; [[ "$case" == bad-flow-* ]] && tbase=flowbase; [[ "$case" == bad-rule-* ]] && tbase=rulesbase; [[ "$case" == bad-reduce-* ]] && tbase=reducebase
  if out="$(cue vet -c schema/program.cue schema/flow.cue "schema/testdata/$tbase.cue" "schema/testdata/$case.cue" 2>&1)"; then echo "FAIL: schema/testdata/$case.cue passed: the schema accepts what it must refuse"; exit 1; fi
  grep -qF -- "$want" <<<"$out" || { echo "FAIL: schema/testdata/$case.cue was refused, but not with: $want"; echo "$out" | head -5; exit 1; }
  echo "ok   schema/testdata/$case.cue is refused ($want)"
done
if out="$(cue export schema/program.cue schema/flow.cue schema/testdata/base.cue schema/testdata/bad-lowered.cue -e lowered --out json 2>&1)"; then echo "FAIL: schema/testdata/bad-lowered.cue was exported: lowering must refuse what vet refuses"; exit 1; fi
grep -qF -- "undefined field: nosuch" <<<"$out" || { echo "FAIL: schema/testdata/bad-lowered.cue was refused, but not for the missing start state"; echo "$out" | head -5; exit 1; }
echo "ok   schema/testdata/bad-lowered.cue: an export is refused too"
# a row's args never say which program runs or where the report goes (the adapter command is the user's, never a file's)
row1="$(jq -r '.expect | to_entries | map(select(.key | startswith("seq-")) | select(.value.args | length == 0))[0].key' flows/signup/check.json)"   # a row that names no option of its own
for opt in "--adapter-cmd" "--adapter-cmd=evil" "--adapter-parent" "--adapter-channel" "--adapter" "--spec" "--check" "--out"; do
  printf 'package spectron\ncheck: expect: "%s": args: ["%s"]\n' "$row1" "$opt" >"$work/bad-args.cue"
  if cue vet schema/program.cue schema/check.cue flows/signup/check*.cue "$work/bad-args.cue" >/dev/null 2>&1; then echo "FAIL: schema/check.cue accepts $opt in a row's args"; exit 1; fi
done
printf 'package spectron\ncheck: expect: "%s": args: ["--depth", "3"]\n' "$row1" >"$work/good-args.cue"
cue vet schema/program.cue schema/check.cue flows/signup/check*.cue "$work/good-args.cue" || { echo "FAIL: schema/check.cue refuses an ordinary option in a row's args"; exit 1; }
echo "ok   schema/check.cue refuses the adapter command, the channel, the specification, the check and the report in a row's args, and takes an ordinary option"
# a lost answer is judged by retryable alone: the call took effect, so no other rule can hold (`unchanged`, or any value that is not a rule, is refused)
for bad in '"unchanged"' 'true'; do
  printf 'package spectron\ncheck: faults: "VerificationPort.dispatchCode": lost: %s\n' "$bad" >"$work/bad-lost.cue"
  if cue vet schema/program.cue schema/check.cue flows/signup/check*.cue "$work/bad-lost.cue" >/dev/null 2>&1; then echo "FAIL: schema/check.cue accepts lost: $bad"; exit 1; fi
done
echo "ok   schema/check.cue refuses lost: unchanged (and any value but retryable)"
for bad in '"unchanged"' 'true'; do
  printf 'package spectron\ncheck: faults: "VerificationPort.dispatchCode": late: %s\n' "$bad" >"$work/bad-late.cue"
  if cue vet schema/program.cue schema/check.cue flows/signup/check*.cue "$work/bad-late.cue" >/dev/null 2>&1; then echo "FAIL: schema/check.cue accepts late: $bad"; exit 1; fi
done
echo "ok   schema/check.cue refuses late: unchanged (and any value but retryable)"
# a stall has no rule of its own (a stalled call is judged by the label's after, once the code gave it up): true is the only value
for bad in 'false' '"retryable"'; do
  printf 'package spectron\ncheck: faults: "VerificationPort.dispatchCode": stall: %s\n' "$bad" >"$work/bad-stall.cue"
  if cue vet schema/program.cue schema/check.cue flows/signup/check*.cue "$work/bad-stall.cue" >/dev/null 2>&1; then echo "FAIL: schema/check.cue accepts stall: $bad"; exit 1; fi
done
echo "ok   schema/check.cue refuses stall: false (and any value but true)"
for flow in "${flows[@]}"; do
  cue vet schema/program.cue schema/check.cue flows/$flow/check*.cue; echo "ok   flows/$flow/check*.cue"
done

for flow in "${flows[@]}"; do
  cue export schema/program.cue schema/check.cue flows/$flow/check*.cue -e check --out json >"$work/$flow.check.json"
  diff -u flows/$flow/check.json "$work/$flow.check.json" >/dev/null || { echo "FAIL: flows/$flow/check.json drifted from its cue export; regenerate it: cue export schema/program.cue schema/check.cue flows/$flow/check*.cue -e check --out json -f -o flows/$flow/check.json"; exit 1; }
done
echo "ok   flows/*/check.json are current (the file SpectronSuite reads)"

# ---- 2, 3, 4
t_inner="$(now)"
echo "== 2. the binary: built once, tested, offline, and writing only its reports"
spectron="$here/dist/spectron"
diff_seed=1; diff_count=200   # the random differential: programs from this seed
ses_url="$(jq -r '.imports["omnishell/"]' ts/deno.json)interpreter/vendor/ses.umd.min.js"
mkdir -p dist
# omnishell's interpreter loads SES with an import() the compiler cannot see: --include puts it in the binary. The binary reads and writes files (programs, rules files, reports)
# and, for `replay`, starts the adapter it is told to start (--allow-run, given up in every other verb at once and in replay once the adapter runs): it is given no network,
# and its code writes only the report paths it is given
t0="$(now)"
"$deno" compile --frozen --config ts/deno.json --no-prompt --allow-read --allow-write --allow-run --allow-env='LOCKDOWN_*' --include "$ses_url" -o "$spectron" ts/main.ts >"$work/compile.log" 2>&1 || { cat "$work/compile.log"; echo "FAIL: deno compile"; exit 1; }
bin_bytes="$(wc -c <"$spectron" | tr -d ' ')"
echo "ok   built $spectron ($((bin_bytes / 1048576)) MB) in $(since "$t0" "$(now)" 1) s"
"$spectron" --version >/dev/null   # the first run of a fresh binary is slower (the system checks it once)
version="$("$spectron" --version)"; echo "ok   $version"
for tag in "pronto $pronto_tag" "omnishell $omnishell_tag"; do [[ "$version" == *"$tag"* ]] || { echo "FAIL: the binary does not say it embeds $tag"; exit 1; }; done
export SPECTRON="$spectron"   # the JVM kernel's rules sidecar is the binary's `_rules-sidecar`
# the binary's unit tests: data (ts/tests/cases/*.json) read by ts/tests/cases_test.ts
NO_COLOR=1 "$deno" test --frozen --config ts/deno.json --allow-import=raw.githubusercontent.com --allow-env='LOCKDOWN_*' --allow-read --allow-write --allow-run ts/tests/cases_test.ts >"$work/deno-test.log" 2>&1 || { grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/deno-test.log" | tail -40; echo "FAIL: the binary's unit tests"; exit 1; }
ts_tests="$(sed -n 's/^ok | \([0-9]*\) passed.*/\1/p' "$work/deno-test.log")"
[[ -n "$ts_tests" && "$ts_tests" -gt 0 ]] || { echo "FAIL: the binary's unit tests ran none"; exit 1; }
echo "binary unit tests run: $ts_tests"
# what the binary gives up: a verb opens its report files, gives up writing, compiles the rules, gives up reading, and only then runs them. A binary built with the flags of
# this build honours that (a probe compiled with them: ts/tests/permissions_probe.ts), and each verb says what it may do while it checks (`--permissions`)
probe="$work/probe"; mkdir -p "$probe/dir"
"$deno" compile --frozen --config ts/deno.json --no-prompt --allow-read --allow-write --allow-run --allow-env='LOCKDOWN_*' -o "$probe/probe" ts/tests/permissions_probe.ts >"$probe/compile.log" 2>&1 || { cat "$probe/compile.log"; echo "FAIL: deno compile of the permissions probe"; exit 1; }
"$probe/probe" "$probe/dir" ts/main.ts >"$probe/out" 2>&1 || { cat "$probe/out"; echo "FAIL: a compiled binary does not honour giving up a permission"; exit 1; }
[[ ! -e "$probe/dir/after.txt" ]] || { echo "FAIL: the probe wrote a file after giving up writing"; exit 1; }
echo "ok   a compiled binary honours giving up a permission ($(cat "$probe/out"))"
for verb in "spec flows/cancel-rules/cancel-rules.json" "table flows/cancel-rules/cancel-rules.json" "oracle flows/cancel-rules/cancel-rules.json" "spec flows/cancel-app/cancel-app.json" "oracle flows/cancel-app/cancel-app.json" \
            "trace flows/cancel/traces/late-boundary.jsonl --spec flows/cancel-rules/cancel-rules.json" "trace flows/cancel/traces/good.jsonl --spec flows/cancel-app/cancel-app.json" "trace flows/signup/traces/snapshot-reuse.jsonl --spec flows/signup/v1.json"; do
  v="${verb%% *}"; perm_out="$work/permissions-$v"
  # shellcheck disable=SC2086
  "$spectron" $verb --out "$perm_out" --permissions >/dev/null 2>"$work/permissions-$v.err" || { tail "$work/permissions-$v.err"; echo "FAIL: spectron $v --permissions"; exit 1; }
  grep -qx 'may read: no, may write: no, may run: no' "$work/permissions-$v.err" || { echo "FAIL: spectron $v runs the rules with a permission it should have given up: $(grep '^may ' "$work/permissions-$v.err")"; exit 1; }
done
echo "ok   spec, table, trace (a trace and a snapshot) and oracle run the author's rules with no right to read, write or start a process"
# offline, and no other writes: with an empty HOME and DENO_DIR, a network the system refuses (where `sandbox-exec` is there), and file writes refused outside one folder,
# the binary runs a spec row, a table, an oracle row and a trace row of a flow with rules (the rules compiled and run in its own process), writes its reports, and nothing else
iso="$work/iso"; mkdir -p "$iso/reports" "$iso/home"; iso="$(cd "$iso" && pwd -P)"   # the sandbox names real paths
stamp="$work/stamp"; touch "$stamp"; sleep 1
isolated=(env -i PATH=/usr/bin:/bin HOME="$iso/home" DENO_DIR="$iso/home/deno")
# what the system refuses while it runs: sandbox-exec (macOS) or bwrap refuse the network and every write outside the reports; `unshare -rn` refuses the network only
confined="not proven on this system: no sandbox-exec, bwrap or unshare -rn is here, so only the listing of what the binary wrote is checked"
if command -v sandbox-exec >/dev/null 2>&1; then
  printf '%s\n' '(version 1)' '(allow default)' '(deny network*)' '(deny file-write*)' "(allow file-write* (subpath \"$iso/reports\") (literal \"/dev/null\") (literal \"/dev/dtracehelper\"))" >"$work/iso.sb"
  if sandbox-exec -f "$work/iso.sb" /usr/bin/true 2>/dev/null; then isolated=(sandbox-exec -f "$work/iso.sb" "${isolated[@]}"); confined="no network and no write outside its reports (sandbox-exec)"; fi
elif command -v bwrap >/dev/null 2>&1 && bwrap --ro-bind / / --dev /dev --unshare-net true 2>/dev/null; then
  isolated=(bwrap --ro-bind / / --dev /dev --bind "$iso/reports" "$iso/reports" --bind "$iso/home" "$iso/home" --unshare-net "${isolated[@]}"); confined="no network and no write outside its reports (bwrap)"
  "${isolated[@]}" true 2>/dev/null || { isolated=(env -i PATH=/usr/bin:/bin HOME="$iso/home" DENO_DIR="$iso/home/deno"); confined="not proven on this system: bwrap does not run the binary here"; }
elif command -v unshare >/dev/null 2>&1 && unshare -rn true 2>/dev/null; then
  isolated=(unshare -rn "${isolated[@]}"); confined="no network (unshare -rn); writes are not confined here, only the listing of what the binary wrote is checked"
fi
"${isolated[@]}" "$spectron" spec flows/cancel-rules/cancel-rules.json --out "$iso/reports/spec.txt" >/dev/null 2>"$iso/err" || { grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$iso/err" | tail; echo "FAIL: the binary does not run isolated"; exit 1; }
"${isolated[@]}" "$spectron" table flows/cancel-rules/cancel-rules.json --out "$iso/reports/table.jsonl" >/dev/null 2>>"$iso/err" || { tail "$iso/err"; echo "FAIL: the binary does not run isolated (table)"; exit 1; }
"${isolated[@]}" "$spectron" oracle flows/cancel-rules/cancel-rules.json --out "$iso/reports/oracle.txt" >/dev/null 2>>"$iso/err" || { tail "$iso/err"; echo "FAIL: the binary does not run isolated (oracle)"; exit 1; }
"${isolated[@]}" "$spectron" trace flows/cancel/traces/late-boundary.jsonl --spec flows/cancel-rules/cancel-rules.json --where --html "$iso/reports/trace.html" --out "$iso/reports/trace.txt" >/dev/null 2>>"$iso/err" || { tail "$iso/err"; echo "FAIL: the binary does not run isolated (trace)"; exit 1; }
[[ "$(cd "$iso/reports" && find . -type f | sort | paste -sd' ' -)" == "./oracle.txt ./spec.txt ./spec.txt.json ./table.jsonl ./trace.html ./trace.txt ./trace.txt.json" ]] || { echo "FAIL: the binary wrote other files than its reports: $(cd "$iso/reports" && find . | sort | paste -sd' ' -)"; exit 1; }
[[ -z "$(find "$iso/home" -mindepth 1)" ]] || { echo "FAIL: the binary wrote into its HOME or DENO_DIR: $(find "$iso/home" -mindepth 1 | paste -sd' ' -)"; exit 1; }
[[ -z "$(find "$here" -newer "$stamp" -type f -not -path "$here/.git/*")" ]] || { echo "FAIL: the binary wrote into the repository: $(find "$here" -newer "$stamp" -type f -not -path "$here/.git/*" | head -3 | paste -sd' ' -)"; exit 1; }
echo "ok   the binary runs with an empty HOME and DENO_DIR and wrote only its reports ($confined)"
echo
echo "== the binary against a scripted adapter: each way an adapter can go wrong is exit 2 naming the step, never a pass, never a hang, and no process is left"
fake() { # <mode> <tag> [extra adapter args]: the command line that starts the scripted adapter
  local mode="$1" tag="$2"; shift 2
  echo "$deno run --frozen --config ts/deno.json --allow-read --allow-write --allow-env --allow-import=raw.githubusercontent.com ts/tests/fake_adapter.ts ${tprog:-ts/tests/programs/chain.json} --mode $mode --tag $tag $*"
}
for pair in "bad-version|the handshake (hello)|the major versions differ" "garbage|sequential replay|the channel carries protocol lines only" "wrong-id|sequential replay|the request waiting is" "die|sequential replay|ended its output before it answered steps" \
            "truncated|sequential replay|not JSON" "flaky|sequential replay|observe after reset is not what reset reported" "error-reply|sequential replay|refused steps" "hang|sequential replay|did not answer steps"; do
  IFS='|' read -r mode step why <<<"$pair"; tag="spectron-fake-$$-$mode"; code=0
  "$spectron" replay --adapter fake --adapter-cmd "$(fake "$mode" "$tag")" --spec ts/tests/programs/chain.json --mode seq --depth 6 --adapter-timeout 4000 --out "$work/fake-$mode.txt" >/dev/null 2>"$work/fake-$mode.err" || code=$?
  if [[ "$code" == 2 ]] && grep -qF -- "$step" "$work/fake-$mode.err" && grep -qF -- "$why" "$work/fake-$mode.err" && ! grep -q '^Verdict: CONFORMS' "$work/fake-$mode.txt" 2>/dev/null; then
    if pgrep -f -- "--tag $tag" >/dev/null; then echo "FAIL: $mode: the adapter is still running after the binary ended"; pgrep -fl -- "--tag $tag"; exit 1; fi
    echo "ok   adapter $mode: exit 2, $step ($why), no process left"
  else echo "FAIL: adapter $mode: exit $code, wanted 2 with: $step, $why"; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/fake-$mode.err" | tail -5; exit 1; fi
done
# a missing capability: an interleaved row needs pause, the adapter has none: exit 2, or skipped and exit 0 when it is said to be skipped; never a pass
tag="spectron-fake-$$-nocap"; code=0
"$spectron" replay --adapter fake --adapter-cmd "$(fake none "$tag")" --spec ts/tests/programs/chain.json --mode inter --depth 3 --out "$work/fake-inter.txt" >/dev/null 2>"$work/fake-inter.err" || code=$?
{ [[ "$code" == 2 ]] && grep -qF "inter rows are not supported by this adapter (it does not declare pause)" "$work/fake-inter.err"; } || { echo "FAIL: an interleaved row on an adapter with no pause: exit $code"; cat "$work/fake-inter.err"; exit 1; }
code=0; "$spectron" replay --adapter fake --adapter-cmd "$(fake none "$tag")" --spec ts/tests/programs/chain.json --mode inter --depth 3 --skip-unsupported --out "$work/fake-inter2.txt" >/dev/null 2>&1 || code=$?
{ [[ "$code" == 3 ]] && grep -qF "skipped: inter rows are not supported by this adapter" "$work/fake-inter2.txt"; } || { echo "FAIL: --skip-unsupported did not skip an interleaved row (exit $code)"; exit 1; }
! pgrep -f -- "--tag $tag" >/dev/null || { echo "FAIL: an adapter is still running after a row it does not support"; exit 1; }
echo "ok   an adapter with no pause: its interleaved row is exit 2 (not supported), skipped only when told to be, and no process is left"
# a fault row whose check declares a lost answer needs the capability lose: an adapter without it is exit 2 (not supported), skipped only when told to be
printf '%s\n' '{"replay":{"depth":9},"faults":{"Port.a":{"after":"retryable","lost":"retryable"}}}' >"$work/lost.check.json"
lose_caps="snapshot,points,fault,lose,fingerprint,batch,variants"
late_caps="snapshot,points,fault,lose,late,fingerprint,batch,variants"
stall_caps="snapshot,points,fault,lose,late,stall,fingerprint,batch,variants"
tag="spectron-fake-$$-nolose"; code=0
"$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake none "$tag" --caps snapshot,points,fault,fingerprint,batch,variants --calls Port.a)" --spec ts/tests/programs/race.json --mode fault --check "$work/lost.check.json" --out "$work/fake-nolose.txt" >/dev/null 2>"$work/fake-nolose.err" || code=$?
{ [[ "$code" == 2 ]] && grep -qF "fault rows with lost responses (check.cue faults: lost) are not supported by this adapter (it does not declare lose)" "$work/fake-nolose.err"; } || { echo "FAIL: a lost-answer row on an adapter with no lose: exit $code"; cat "$work/fake-nolose.err"; exit 1; }
code=0; "$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake none "$tag" --caps snapshot,points,fault,fingerprint,batch,variants --calls Port.a)" --spec ts/tests/programs/race.json --mode fault --check "$work/lost.check.json" --skip-unsupported --out "$work/fake-nolose2.txt" >/dev/null 2>&1 || code=$?
{ [[ "$code" == 3 ]] && grep -qF "skipped: fault rows with lost responses" "$work/fake-nolose2.txt"; } || { echo "FAIL: --skip-unsupported did not skip a lost-answer row (exit $code)"; exit 1; }
! pgrep -f -- "--tag $tag" >/dev/null || { echo "FAIL: an adapter is still running after a lost-answer row it does not support"; exit 1; }
echo "ok   an adapter with no lose: its lost-answer row is exit 2 (not supported), skipped only when told to be, and no process is left"
# the same for a row whose check declares a late effect: the adapter with lose and no late is exit 2 (not supported), skipped only when told to be
printf '%s\n' '{"replay":{"depth":9},"faults":{"Port.a":{"after":"retryable","late":"retryable"}}}' >"$work/late.check.json"
tag="spectron-fake-$$-nolate"; code=0
"$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake none "$tag" --caps "$lose_caps" --calls Port.a)" --spec ts/tests/programs/race.json --mode fault --check "$work/late.check.json" --out "$work/fake-nolate.txt" >/dev/null 2>"$work/fake-nolate.err" || code=$?
{ [[ "$code" == 2 ]] && grep -qF "fault rows with late effects (check.cue faults: late) are not supported by this adapter (it does not declare late)" "$work/fake-nolate.err"; } || { echo "FAIL: a late-effect row on an adapter with no late: exit $code"; cat "$work/fake-nolate.err"; exit 1; }
code=0; "$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake none "$tag" --caps "$lose_caps" --calls Port.a)" --spec ts/tests/programs/race.json --mode fault --check "$work/late.check.json" --skip-unsupported --out "$work/fake-nolate2.txt" >/dev/null 2>&1 || code=$?
{ [[ "$code" == 3 ]] && grep -qF "skipped: fault rows with late effects" "$work/fake-nolate2.txt"; } || { echo "FAIL: --skip-unsupported did not skip a late-effect row (exit $code)"; exit 1; }
! pgrep -f -- "--tag $tag" >/dev/null || { echo "FAIL: an adapter is still running after a late-effect row it does not support"; exit 1; }
echo "ok   an adapter with no late: its late-effect row is exit 2 (not supported), skipped only when told to be, and no process is left"
# the same for a row whose check declares a stalled call: the adapter with late and no stall is exit 2 (not supported), skipped only when told to be
printf '%s\n' '{"replay":{"depth":9},"faults":{"Port.a":{"after":"retryable","stall":true}}}' >"$work/stall.check.json"
tag="spectron-fake-$$-nostall"; code=0
"$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake none "$tag" --caps "$late_caps" --calls Port.a)" --spec ts/tests/programs/race.json --mode fault --check "$work/stall.check.json" --out "$work/fake-nostall.txt" >/dev/null 2>"$work/fake-nostall.err" || code=$?
{ [[ "$code" == 2 ]] && grep -qF "fault rows with stalled calls (check.cue faults: stall) are not supported by this adapter (it does not declare stall)" "$work/fake-nostall.err"; } || { echo "FAIL: a stalled-call row on an adapter with no stall: exit $code"; cat "$work/fake-nostall.err"; exit 1; }
code=0; "$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake none "$tag" --caps "$late_caps" --calls Port.a)" --spec ts/tests/programs/race.json --mode fault --check "$work/stall.check.json" --skip-unsupported --out "$work/fake-nostall2.txt" >/dev/null 2>&1 || code=$?
{ [[ "$code" == 3 ]] && grep -qF "skipped: fault rows with stalled calls" "$work/fake-nostall2.txt"; } || { echo "FAIL: --skip-unsupported did not skip a stalled-call row (exit $code)"; exit 1; }
! pgrep -f -- "--tag $tag" >/dev/null || { echo "FAIL: an adapter is still running after a stalled-call row it does not support"; exit 1; }
echo "ok   an adapter with no stall: its stalled-call row is exit 2 (not supported), skipped only when told to be, and no process is left"
# the scripted adapter that is the specification conforms, and a defective one differs, with the shortest sequence
tag="spectron-fake-$$-ok"; code=0
"$spectron" replay --adapter fake --adapter-cmd "$(fake none "$tag")" --spec ts/tests/programs/chain.json --mode seq --depth 9 --out "$work/fake-ok.txt" >/dev/null 2>&1 || code=$?
{ [[ "$code" == 0 ]] && grep -q '^Verdict: CONFORMS' "$work/fake-ok.txt"; } || { echo "FAIL: the scripted adapter that is the specification does not conform (exit $code)"; exit 1; }
tag="spectron-fake-$$-defect"; code=0
"$spectron" replay --adapter fake --adapter-cmd "$(fake none "$tag" --refuse ack)" --spec ts/tests/programs/chain.json --mode seq --depth 9 --out "$work/fake-defect.txt" >/dev/null 2>&1 || code=$?
{ [[ "$code" == 1 ]] && grep -qF "Difference: command 4: specification applied, code refused" "$work/fake-defect.txt"; } || { echo "FAIL: the scripted adapter with a defect is not found (exit $code)"; exit 1; }
! pgrep -f -- "--tag spectron-fake-$$-" >/dev/null || { echo "FAIL: a scripted adapter is still running"; exit 1; }
echo "ok   the scripted adapter conforms when it is the specification and differs (exit 1) with a defect; none is left running"
# a lost answer: a provider that keeps what it was sent conforms; one with no memory sends again on the retry (a difference a failure before the call cannot show); a lost answer
# that leaves the world a failure before the call leaves proves nothing (exit 2)
for pair in "none||0|Verdict: CONFORMS" "none|--resend|1|specification 1, code 2" "lose-skip-call||2|proves nothing about a lost response"; do
  IFS='|' read -r mode extra want text <<<"$pair"; tag="spectron-fake-$$-lose-$mode$extra"; code=0
  "$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake "$mode" "$tag" --caps "$lose_caps" --calls Port.a $extra)" --spec ts/tests/programs/race.json --mode fault --check "$work/lost.check.json" --out "$work/fake-lose.txt" >/dev/null 2>"$work/fake-lose.err" || code=$?
  { [[ "$code" == "$want" ]] && grep -qF -- "$text" "$work/fake-lose.txt" "$work/fake-lose.err" 2>/dev/null; } || { echo "FAIL: the scripted adapter ($mode $extra) on a lost answer: exit $code, wanted $want with: $text"; cat "$work/fake-lose.txt" 2>/dev/null | head -20; tail -3 "$work/fake-lose.err"; exit 1; }
  ! pgrep -f -- "--tag $tag" >/dev/null || { echo "FAIL: a scripted adapter is still running after a lost-answer row"; exit 1; }
done
echo "ok   a lost answer: the scripted adapter that keeps what it was sent conforms (exit 0), the one that sends again differs (exit 1, specification 1, code 2), and one that never made the call proves nothing (exit 2); none is left running"
# a late effect: a provider that keeps what it was sent conforms; a late call never made proves nothing (exit 2); a code that looks the provider up after a timeout passes a lost
# answer (the effect is there) and not a call still in flight: the late row finds the second send, the lost row alone passes it
printf '%s\n' '{"replay":{"depth":9},"faults":{"Port.a":{"after":"retryable","lost":"retryable","late":"retryable"}}}' >"$work/lostlate.check.json"
for pair in "lostlate|none||0|Verdict: CONFORMS" "late|late-skip-call||2|proves nothing about a late effect" "lostlate|none|--resend --reconcile|1|specification 1, code 2" "lost|none|--resend --reconcile|0|Verdict: CONFORMS"; do
  IFS='|' read -r chk mode extra want text <<<"$pair"; tag="spectron-fake-$$-late-$chk-$mode"; code=0
  [[ "$chk" == late ]] && cf="$work/late.check.json" || { [[ "$chk" == lost ]] && cf="$work/lost.check.json" || cf="$work/lostlate.check.json"; }
  "$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake "$mode" "$tag" --caps "$late_caps" --calls Port.a $extra)" --spec ts/tests/programs/race.json --mode fault --check "$cf" --out "$work/fake-late.txt" >/dev/null 2>"$work/fake-late.err" || code=$?
  { [[ "$code" == "$want" ]] && grep -qF -- "$text" "$work/fake-late.txt" "$work/fake-late.err" 2>/dev/null; } || { echo "FAIL: the scripted adapter ($mode $extra, $chk) on a late effect: exit $code, wanted $want with: $text"; head -20 "$work/fake-late.txt" 2>/dev/null; tail -3 "$work/fake-late.err"; exit 1; }
  ! pgrep -f -- "--tag $tag" >/dev/null || { echo "FAIL: a scripted adapter is still running after a late-effect row"; exit 1; }
done
echo "ok   a late effect: the scripted adapter that keeps what it was sent conforms (exit 0), a late call never made proves nothing (exit 2), and one that looks the provider up passes a lost answer and differs on a late effect (exit 1, specification 1, code 2); none is left running"
# a stalled call: a code that gives the call up by a deadline of its own conforms; one with no deadline is a STALL (exit 1); what its own deadline leaves is judged by the label's after
# (a deadline that leaves the command taken is a difference under unchanged, and conforms when the row declares no stall); the adapter's lies about a stall are exit 2
printf '%s\n' '{"replay":{"depth":9},"faults":{"Port.a":{"after":"unchanged","stall":true}}}' >"$work/stall-unchanged.check.json"
printf '%s\n' '{"replay":{"depth":9},"faults":{"Port.a":{"after":"unchanged"}}}' >"$work/stall-none.check.json"
for row in "stall|none||0|stalls injected: |" "stall|none|--no-deadline|1|STALL: the code did not give up on the call within 50 ms (--hang-ms)|" \
           "stall-unchanged|none|--stall-fault partial|1|must hold after (check.cue faults): stall, then unchanged|" "stall-none|none|--stall-fault partial|0|Verdict: CONFORMS|" \
           "stall|stall-no-field||2|answers stall: cancelled, abandoned or hung|" "stall|stall-leaked||2|kept running after its stalled call was ended|" \
           "stall|stall-never-ends||2|did not answer|--adapter-timeout 1000 --hang-ms 100"; do
  IFS='|' read -r chk mode extra want text tool <<<"$row"; tag="spectron-fake-$$-stall-$chk-$mode"; code=0
  [[ "$chk" == stall ]] && cf="$work/stall.check.json" || cf="$work/$chk.check.json"
  "$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake "$mode" "$tag" --caps "$stall_caps" --calls Port.a $extra)" --spec ts/tests/programs/race.json --mode fault --check "$cf" ${tool:---hang-ms 50} --out "$work/fake-stall.txt" >/dev/null 2>"$work/fake-stall.err" || code=$?
  { [[ "$code" == "$want" ]] && grep -qF -- "$text" "$work/fake-stall.txt" "$work/fake-stall.err" 2>/dev/null; } || { echo "FAIL: the scripted adapter ($mode $extra, $chk) on a stalled call: exit $code, wanted $want with: $text"; head -20 "$work/fake-stall.txt" 2>/dev/null; tail -3 "$work/fake-stall.err"; exit 1; }
  ! pgrep -f -- "--tag $tag" >/dev/null || { echo "FAIL: a scripted adapter is still running after a stalled-call row"; exit 1; }
done
echo "ok   a stalled call: the scripted adapter with a deadline of its own conforms (exit 0), one with none is a STALL (exit 1), a deadline that leaves the command taken is judged by after, and its lies (no stall, a leak, no answer) are exit 2; none is left running"
# what the binary may do in a replay: nothing but talk to the adapter it started (no read, no write, no second process)
code=0; "$spectron" replay --adapter fake --adapter-cmd "$(fake none "spectron-fake-$$-perm")" --spec ts/tests/programs/chain.json --mode seq --depth 3 --out "$work/fake-perm.txt" --permissions >/dev/null 2>"$work/fake-perm.err" || code=$?
grep -qx 'may read: no, may write: no, may run: no' "$work/fake-perm.err" || { echo "FAIL: replay keeps a permission it should have given up: $(grep '^may ' "$work/fake-perm.err")"; exit 1; }
echo "ok   replay, once its adapter runs, may read nothing, write nothing and start nothing ($(grep '^may ' "$work/fake-perm.err"))"
echo
echo "== the protocol: the worked transcripts are what the binary and the scripted adapter say today, and every line is what schema/adapter.cue says it is"
# docs/transcripts/<name>.txt: each request (> ) with its reply (< ), as the binary and the scripted adapter exchanged them (a tee on each side of the adapter, the lines paired in order)
transcript() { # <name> <the scripted adapter's extra arguments> -- <the replay's arguments>; the program is $tprog (default: the chain)
  local name="$1" extra="$2" prog="${tprog:-ts/tests/programs/chain.json}"; shift 3
  rm -f "$work/$name.in" "$work/$name.out"
  "$spectron" replay --spec "$prog" --adapter fake --adapter-channel stdio --adapter-cmd "sh -c 'tee $work/$name.in | $(fake "${tmode:-none}" "spectron-fake-$$-$name" $extra) | tee $work/$name.out'" --out "$work/$name.report.txt" "$@" >/dev/null 2>&1 || true
  paste -d'\n' <(sed 's/^/> /' "$work/$name.in") <(sed 's/^/< /' "$work/$name.out") >"$work/$name.transcript.txt"
  cmp -s "$work/$name.transcript.txt" "docs/transcripts/$name.txt" || { echo "FAIL: docs/transcripts/$name.txt is not what the binary and the scripted adapter exchange"; diff "docs/transcripts/$name.txt" "$work/$name.transcript.txt" | head -4 | cut -c1-200; exit 1; }
}
printf '%s\n' '{"replay":{"depth":2},"faults":{"Port.a":{"after":"retryable"}}}' >"$work/transcript-fault.check.json"
transcript seq-defect "--refuse ack" -- --mode seq --depth 4
transcript fault-retryable "--calls Port.a" -- --mode fault --check "$work/transcript-fault.check.json"
printf '%s\n' '{"replay":{"depth":2},"faults":{"Port.a":{"after":"retryable","lost":"retryable"}}}' >"$work/transcript-lost.check.json"
tprog=ts/tests/programs/race.json transcript fault-lost "--caps $lose_caps --calls Port.a" -- --mode fault --check "$work/transcript-lost.check.json"
printf '%s\n' '{"replay":{"depth":2},"faults":{"Port.a":{"after":"retryable","late":"retryable"}}}' >"$work/transcript-late.check.json"
tprog=ts/tests/programs/race.json transcript fault-late "--caps $late_caps --calls Port.a" -- --mode fault --check "$work/transcript-late.check.json"
printf '%s\n' '{"replay":{"depth":2},"faults":{"Port.a":{"after":"retryable","stall":true}}}' >"$work/transcript-stall.check.json"
tprog=ts/tests/programs/race.json transcript fault-stall "--caps $stall_caps --calls Port.a" -- --mode fault --check "$work/transcript-stall.check.json" --hang-ms 100
pausing="--caps snapshot,points,pause,fault,fingerprint,batch,variants --calls Port.a"
tprog=ts/tests/programs/race.json transcript inter-park "$pausing" -- --mode inter --depth 9 --prefix 0 --suffix 0
tprog=ts/tests/programs/race.json tmode=deadlock transcript inter-hang "$pausing --lock" -- --mode inter --depth 9 --prefix 0 --suffix 0 --hang-ms 100
transcript seq-changes "--caps snapshot,points,fingerprint,batch,variants,changes" -- --mode seq --depth 2
# a report with --where asks the code for the place of each call and the lines that ran, in its rerun of the failing path: the 1.2 messages, in a seq difference
transcript seq-where "--refuse ack --caps snapshot,points,fingerprint,batch,variants,sites,lines --calls Port.a" -- --mode seq --depth 4 --where
# a test asked for: the 1.3 messages (op test and its reply), in a seq difference
transcript seq-test "--refuse ack --caps snapshot,points,fingerprint,batch,variants,test --calls Port.a" -- --mode seq --depth 4 --test "$work/seq-test.test.txt"
echo "ok   docs/transcripts/*.txt are current"
for f in seq-defect fault-retryable fault-lost fault-late fault-stall inter-park inter-hang seq-changes seq-where seq-test; do
  jq -Rrn '[inputs] as $l | range(0; $l | length; 2) | ($l[.][2:] | fromjson | .op) as $op | ($l[. + 1][2:]) as $r
    | (if ($r | fromjson | has("error")) then "ErrorReply" elif ($r | fromjson | has("hung")) then "HungReply" elif ($r | fromjson | has("blocked")) then "BlockedReply" elif ($r | fromjson | has("parked")) then "StartParkedReply" elif ($r | fromjson | has("finished") and $op == "start") then "StartFinishedReply" else ({hello: "HelloReply", open: "OkReply", variants: "VariantsReply", reset: "ResetReply", observe: "ObserveReply", steps: "StepsReply", release: "OkReply", bye: "OkReply", resume: "ResumeReply", abort: "AbortReply", test: "TestReply"}[$op]) end) + "\t" + $r' "docs/transcripts/$f.txt" >"$work/$f.replies.tsv"
  sed -n 's/^> //p' "docs/transcripts/$f.txt" >"$work/$f.requests.jsonl"
  cue vet -c -d '#Request' schema/adapter.cue "$work/$f.requests.jsonl"
  for def in HelloReply OkReply VariantsReply ResetReply ObserveReply StepsReply BlockedReply HungReply StartParkedReply StartFinishedReply ResumeReply AbortReply TestReply ErrorReply; do
    awk -F'\t' -v d="$def" '$1 == d { print $2 }' "$work/$f.replies.tsv" >"$work/$f.$def.jsonl"
    [[ -s "$work/$f.$def.jsonl" ]] && cue vet -c -d "#$def" schema/adapter.cue "$work/$f.$def.jsonl"
  done
done
echo "ok   schema/adapter.cue: every request and reply of the transcripts"
# what the schema must refuse: a reply kind that does not exist, a step item with no command, a version that is not a version, an observed field that is not a value
for pair in "Request|{\"id\":1,\"op\":\"steps\",\"items\":[{\"from\":1,\"variant\":\"\",\"now\":0,\"points\":\"none\"}]}" "Request|{\"id\":1,\"op\":\"jump\"}" "HelloReply|{\"id\":1,\"protocol\":\"http/1.1\",\"adapters\":{}}" \
            "StepsReply|{\"id\":1,\"results\":[{\"reply\":{\"kind\":\"maybe\"}}]}" "ObserveReply|{\"id\":1,\"observe\":{\"rows\":{\"m/1\":{\"state\":\"a\",\"fields\":{\"x\":\"text\"}}},\"outbox\":[]}}"; do
  def="${pair%%|*}"; line="${pair#*|}"; printf '%s\n' "$line" >"$work/bad-adapter.jsonl"
  if cue vet -c -d "#$def" schema/adapter.cue "$work/bad-adapter.jsonl" >/dev/null 2>&1; then echo "FAIL: schema/adapter.cue accepts a bad $def: $line"; exit 1; fi
done
echo "ok   schema/adapter.cue refuses an item with no command, an unknown op, another protocol, an unknown reply kind and a field that is not a value"
echo
echo "== 2. unit tests of every Kotlin module, and the run classpath (one Gradle start)"
(cd kotlin && ./gradlew --max-workers=2 --console=plain cleanTest test printClasspath :adapter-jvm:hostJar :adapter-jvm-lines:linesHostJar 2>&1 | tee "$work/gradle.log" | grep -E "PASSED|FAILED|BUILD|tests completed" || true)
grep -q "^BUILD SUCCESSFUL" "$work/gradle.log" || { echo "FAIL: gradle build or tests"; exit 1; }
# the tests that ran on this run (cleanTest forces them): the count is the XML reports' own
unit_tests="$(cat kotlin/*/build/test-results/test/*.xml | grep -o '<testsuite [^>]*tests="[0-9]*"' | sed 's/.*tests="\([0-9]*\)"/\1/' | paste -sd+ - | bc)"
echo "unit tests run: $unit_tests"
CP="$(grep '^CLASSPATH=' "$work/gradle.log" | sed 's/^CLASSPATH=//')"
if [[ -n "${JAVA_HOME:-}" ]]; then java="$JAVA_HOME/bin/java"; else java="$(command -v java)"; fi
mkdir -p out
host_jar="$here/kotlin/adapter-jvm/build/libs/spectron-host.jar"
[[ -f "$host_jar" ]] || { echo "FAIL: the JVM adapter host was not built ($host_jar)"; exit 1; }
adapter_cmd="$java -Xmx2g -Dspectron.code=kotlin/standin-cancel/src/main/kotlin:kotlin/standin-signup/src/main/kotlin -jar $host_jar"   # the code under test is the stand-ins' source: the host declares it, and a report with --where names its lines
lines_jar="$here/kotlin/adapter-jvm-lines/build/libs/spectron-host-lines.jar"; jacoco_agent="$here/kotlin/adapter-jvm-lines/build/libs/jacocoagent.jar"
[[ -f "$lines_jar" && -f "$jacoco_agent" ]] || { echo "FAIL: the JVM lines host was not built ($lines_jar, $jacoco_agent)"; exit 1; }
lines_cmd="$java -Xmx2g -javaagent:$jacoco_agent=includes=standin.*,output=none -Dspectron.code=kotlin/standin-cancel/src/main/kotlin:kotlin/standin-signup/src/main/kotlin -jar $lines_jar"   # the host with lines (JaCoCo's agent, opt-in)
# the lines in which the binary's report may differ from the JVM kernel's, and why: every other byte of every report, text and JSON, is the same.
#   spec-cancel-rules and spec-cancel-app, the "Guards:" line, and the "Actions:" line of the second: they say where a rule's questions go. The JVM kernel puts them to a sidecar process ("put to its sidecar"); the binary runs
#     pronto's runtime in its own process ("put to the runtime"). Same counts, one phrase.
# port_normalize <row> <the binary's report>: that report as the JVM kernel would have written it
port_normalize() {
  case "$1" in
    spec-cancel-rules | spec-cancel-app) sed 's/ of them put to the runtime, / of them put to its sidecar, /' "$2" ;;
    *) cat "$2" ;;
  esac
}
# oracle_bin <table> <program.json> <report>: pronto's released runtime, in the binary, asked the questions of the table: it compiles the program's machines with pronto's
# `compileMechaReducer` and steps each line with omnishell's `mechaExecutor`
oracle_bin() { "$spectron" oracle "$2" --table "$1" --out "$3"; }
# oracle_row <program.json> --out <report>: the JVM kernel's table of the program's single-instance arrows, then the binary asked the same questions of it
last_table=""
oracle_row() {
  local program="$1" report="$3"
  last_table="$(mktemp "$work/table.XXXXXX")"
  "$java" -cp "$CP" spectron.kernel.MainKt table "$program" --out "$last_table" >/dev/null || return 2
  oracle_bin "$last_table" "$program" "$report"
}
echo
echo "== oracle self-test: what is not the kernel's table of the program is refused, and each kind of difference is reported"
"$java" -cp "$CP" spectron.kernel.MainKt table flows/cancel/cancel.json --out "$work/cancel.table.jsonl" >/dev/null
# oracle_expect <name> <wanted exit> <wanted text in the report or the error> <jq filter over the table's lines, slurped>
oracle_expect() {
  local name="$1" want="$2" text="$3" filter="$4" code=0
  jq -c --slurp "$filter" "$work/cancel.table.jsonl" >"$work/$name.jsonl"
  oracle_bin "$work/$name.jsonl" flows/cancel/cancel.json "$work/$name.txt" >/dev/null 2>"$work/$name.err" || code=$?
  if [[ "$code" == "$want" ]] && grep -qF -- "$text" "$work/$name.txt" "$work/$name.err" 2>/dev/null; then echo "ok   $name: exit $code, $text"
  else echo "FAIL: $name: exit $code, wanted $want with: $text"; cat "$work/$name.txt" 2>/dev/null; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/$name.err" | tail -5; exit 1; fi
}
oracle_expect tampered-target 1 "Verdict: DIFFER (1 of 360)" '.[0], (.[1:] | to_entries[] | if .key == 0 then (.value | .result.target = "error") else .value end)'
oracle_expect tampered-line 1 "x order/pending {id=1, shipped_at=-, canceled_late_at=-} now=0, cancel {permanent=false, canceled_at=-}: kernel error {id=1, shipped_at=-, canceled_late_at=-}, pronto canceling {id=1, shipped_at=-, canceled_late_at=-}" '.[0], (.[1:] | to_entries[] | if .key == 0 then (.value | .result.target = "error") else .value end)'
oracle_expect refused-to-applied 1 "Verdict: DIFFER (1 of 360)" '.[0], (.[1:] | (map(.result == "refused" and .state == "canceling" and .event == "cancel") | index(true)) as $i | to_entries[] | if .key == $i then (.value | .result = {target: .state, fields: .fields} | .reason = "") else .value end)'
oracle_expect changed-field 1 "Verdict: DIFFER (1 of 360)" '.[0], (.[1:] | to_entries[] | if .key == 0 then (.value | .result.fields.id = 2) else .value end)'
oracle_expect header-only 2 "questions are missing from the table" '.[0]'
oracle_expect truncated 2 "questions are missing from the table" '.[0], (.[1:][] | select(.state != "shipped"))'
oracle_expect forged-skip 2 "the pairs not comparable differ" '.[0], {kind: "skip", machine: "order", state: "pending", event: "cancel", why: ["reads"]}, (.[1:][] | select(.state != "pending" or .event != "cancel"))'
oracle_expect other-program 2 "the table is of" '.[0] | .program = "signup"'
oracle_expect bad-reason 2 "for another reason" '.[0], (.[1:] | (map(.result == "refused" and .state == "canceling" and .event == "cancel") | index(true)) as $i | to_entries[] | if .key == $i then (.value | .reason = "bad command") else .value end)'
echo "(rule names cannot collide: a unit case of the binary's tests, ts/tests/cases/oracle.json)"
echo
echo "== rules self-test: a rule wrong at the boundary fails its rows; a rule that fails is an error naming the guard; no sidecar outlives its kernel"
# the program of the rules flow with its rules file swapped for one of schema/testdata/rules/
rules_variant() { jq --arg f "schema/testdata/rules/$1.js" '.machines.order.rules = $f' flows/cancel-rules/cancel-rules.json >"$work/$1.json"; }
rules_variant late-gt
# isLate with `>` where the data flow has `>=`: canceled_at 1 against shipped_at 1 is no longer late. The rows that tell it are named, and fail:
code=0; "$java" -cp "$CP" spectron.kernel.MainKt trace flows/cancel/traces/late-boundary.jsonl --spec "$work/late-gt.json" >"$work/late-gt.trace.txt" 2>/dev/null || code=$?
if [[ "$code" == 1 ]] && grep -qF "Verdict: VIOLATION at step 1 " "$work/late-gt.trace.txt"; then echo "ok   trace-cancel-rules-late-boundary fails on a rule that is wrong at the boundary (exit 1, VIOLATION at step 1)"
else echo "FAIL: trace-cancel-rules-late-boundary does not fail on a rule that is wrong at the boundary (exit $code)"; tail -5 "$work/late-gt.trace.txt"; exit 1; fi
code=0; "$java" -cp "$CP" spectron.CliKt replay --adapter cancel-fixed --spec "$work/late-gt.json" --mode seq --check flows/cancel-rules/check.json >"$work/late-gt.seq.txt" 2>/dev/null || code=$?
if [[ "$code" == 1 ]] && grep -qF "Difference: command 2: specification refused, code applied" "$work/late-gt.seq.txt"; then echo "ok   seq-cancel-rules-fixed fails on a rule that is wrong at the boundary (exit 1, the specification refuses the late cancel the code takes)"
else echo "FAIL: seq-cancel-rules-fixed does not fail on a rule that is wrong at the boundary (exit $code)"; tail -5 "$work/late-gt.seq.txt"; exit 1; fi
# a rule written the natural way is true on an absent value, where the data flow's guard is false: the code-side rows tell it
rules_variant natural
code=0; "$java" -cp "$CP" spectron.CliKt replay --adapter cancel-fixed --spec "$work/natural.json" --mode seq --check flows/cancel-rules/check.json >"$work/natural.seq.txt" 2>/dev/null || code=$?
if [[ "$code" == 1 ]] && grep -qF "<- the replies differ" "$work/natural.seq.txt"; then echo "ok   seq-cancel-rules-fixed fails on a rule that is true on an absent value (exit 1, the specification takes the cancel the code refuses)"
else echo "FAIL: seq-cancel-rules-fixed does not fail on a rule that is true on an absent value (exit $code)"; tail -5 "$work/natural.seq.txt"; exit 1; fi
# a rule that throws, answers a number, is missing, reaches for the host's clock or reads a payload field it did not declare: exit 2, the guard named, and nothing left running
for pair in "throws|guard isLate of order|the rule threw" "non-boolean|guard isLate of order|must return a boolean" "missing|rule order.isLate|mecha missing function isLate" "reaches|reaches.js|mecha rules reach Date" "undeclared-read|guard isPermanent of order|reads canceled_at outside its contract"; do
  IFS='|' read -r file guard why <<<"$pair"
  rules_variant "$file"; tag="spectron-selftest-$$-$file"; code=0
  SPECTRON_RULES_TAG="$tag" "$java" -cp "$CP" spectron.kernel.MainKt spec "$work/$file.json" >"$work/$file.out" 2>"$work/$file.err" || code=$?
  if [[ "$code" == 2 ]] && grep -qF -- "$guard" "$work/$file.err" && grep -qF -- "$why" "$work/$file.err"; then
    if pgrep -f -- "--tag $tag" >/dev/null; then echo "FAIL: $file: a rules sidecar is still running after the kernel failed"; pgrep -fl -- "--tag $tag"; exit 1; fi
    echo "ok   rules $file: exit 2, $guard ($why), no sidecar left"
    # the binary runs the rules in its own process: the same exit and the same words
    code=0; "$spectron" spec "$work/$file.json" >/dev/null 2>"$work/$file.bin.err" || code=$?
    if [[ "$code" == 2 ]] && grep -qF -- "$guard" "$work/$file.bin.err" && grep -qF -- "$why" "$work/$file.bin.err"; then echo "ok   rules $file, in the binary: exit 2, $guard ($why)"
    else echo "FAIL: rules $file, in the binary: exit $code, wanted 2 with: $guard, $why"; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/$file.bin.err" | tail -5; exit 1; fi
  else echo "FAIL: rules $file: exit $code, wanted 2 with: $guard, $why"; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/$file.err" | tail -5; exit 1; fi
done
echo
echo "== reducers self-test: a reducer wrong at the boundary fails its row; one that fails is an error naming the action; no sidecar outlives its kernel"
# the program of the app flow with its rules file swapped for one of schema/testdata/reducers/ (the guards are the same, only the late cancel's reducer differs)
reducer_variant() { jq --arg f "schema/testdata/reducers/$1.js" '.machines.order.rules = $f' flows/cancel-app/cancel-app.json >"$work/app-$1.json"; }
reducer_variant wrong-boundary
# recordLate writes 0 where the cancel's instant is 1, the boundary of the late cancel's own trace row: the row that says the instant recorded is 1 fails, named
code=0; "$java" -cp "$CP" spectron.kernel.MainKt trace flows/cancel/traces/late-boundary.jsonl --spec "$work/app-wrong-boundary.json" >"$work/app-wrong-boundary.trace.txt" 2>/dev/null || code=$?
if [[ "$code" == 1 ]] && grep -qF "Verdict: VIOLATION at step 1 " "$work/app-wrong-boundary.trace.txt"; then echo "ok   trace-cancel-app-late-boundary fails on a reducer that writes the wrong value at the boundary (exit 1, VIOLATION at step 1)"
else echo "FAIL: trace-cancel-app-late-boundary does not fail on a reducer that writes the wrong value at the boundary (exit $code)"; tail -5 "$work/app-wrong-boundary.trace.txt"; exit 1; fi
# the twin comparison below tells it too: the program explores other worlds than the data flow's
code=0; "$spectron" spec "$work/app-wrong-boundary.json" --out "$work/app-wrong-boundary.spec.txt" >/dev/null 2>&1 || code=$?
if [[ "$code" == 0 ]] && ! grep -qF "explored 25 worlds, 174 commits" "$work/app-wrong-boundary.spec.txt"; then echo "ok   the wrong reducer's spec report explores other worlds than the data flow's ($(sed -n 3p "$work/app-wrong-boundary.spec.txt"))"
else echo "FAIL: the spec report of the wrong reducer is not told from the data flow's (exit $code)"; sed -n 3p "$work/app-wrong-boundary.spec.txt"; exit 1; fi
# a reducer that throws, returns a number, writes a field its contract does not name, writes out of range or of another type, is missing, or reads a payload field it did not declare: exit 2, the action named, nothing left running
for pair in "throws|the reducer threw" "non-object|a reducer cannot select the target state" "undeclared-write|recordLate writes id outside its contract" "out-of-range|state.canceled_late_at: invalid integer" "wrong-type|state.canceled_late_at: invalid integer" "undeclared-read|recordLate reads permanent outside its contract" "missing|mecha missing function recordLate"; do
  IFS='|' read -r file why <<<"$pair"
  reducer_variant "$file"; tag="spectron-selftest-$$-reducer-$file"; code=0; named="action recordLate of order"
  SPECTRON_RULES_TAG="$tag" "$java" -cp "$CP" spectron.kernel.MainKt spec "$work/app-$file.json" >"$work/app-$file.out" 2>"$work/app-$file.err" || code=$?
  if [[ "$code" == 2 ]] && grep -qF -- "$named" "$work/app-$file.err" && grep -qF -- "$why" "$work/app-$file.err"; then
    if pgrep -f -- "--tag $tag" >/dev/null; then echo "FAIL: reducer $file: a rules sidecar is still running after the kernel failed"; pgrep -fl -- "--tag $tag"; exit 1; fi
    echo "ok   reducer $file: exit 2, $named ($why), no sidecar left"
    code=0; "$spectron" spec "$work/app-$file.json" >/dev/null 2>"$work/app-$file.bin.err" || code=$?
    if [[ "$code" == 2 ]] && grep -qF -- "$named" "$work/app-$file.bin.err" && grep -qF -- "$why" "$work/app-$file.bin.err"; then echo "ok   reducer $file, in the binary: exit 2, $named ($why)"
    else echo "FAIL: reducer $file, in the binary: exit $code, wanted 2 with: $named, $why"; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/app-$file.bin.err" | tail -5; exit 1; fi
  else echo "FAIL: reducer $file: exit $code, wanted 2 with: $named, $why"; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/app-$file.err" | tail -5; exit 1; fi
done
# a kernel that sees no rules does not start the sidecar at all: the data flow's spec row, with a binary that cannot run
code=0; SPECTRON=/nonexistent/spectron SPECTRON_RULES_TAG="spectron-selftest-$$-data" "$java" -cp "$CP" spectron.kernel.MainKt spec flows/cancel/cancel.json >/dev/null 2>&1 || code=$?
[[ "$code" == 0 ]] || { echo "FAIL: a flow with no rules needed the sidecar (exit $code)"; exit 1; }
echo "ok   a flow with no rules does not start the sidecar"
# a kernel told no binary has no rules to run: SPECTRON is required, and the error names it
code=0; env -u SPECTRON "$java" -cp "$CP" spectron.kernel.MainKt spec flows/cancel-rules/cancel-rules.json >/dev/null 2>"$work/no-spectron.err" || code=$?
if [[ "$code" == 2 ]] && grep -qF "SPECTRON must be the path of the spectron binary" "$work/no-spectron.err"; then echo "ok   a rules sidecar that is not named is an error naming SPECTRON (exit 2)"
else echo "FAIL: with no SPECTRON the kernel did not refuse with an error naming it (exit $code)"; cat "$work/no-spectron.err"; exit 1; fi
# a sidecar that is not the binary built from this checkout gives no verdict: a script that answers every question true
printf '%s\n' '#!/bin/sh' 'while read -r l; do id=$(printf "%s" "$l" | sed "s/.*\"id\":\([0-9]*\).*/\1/"); case "$l" in *\"op\":\"init\"*) printf "{\"id\":%s,\"ok\":true}\n" "$id" ;; *) printf "{\"id\":%s,\"verdict\":true}\n" "$id" ;; esac; done' >"$work/liar.sh"
chmod +x "$work/liar.sh"
code=0; SPECTRON="$work/liar.sh" "$java" -cp "$CP" spectron.kernel.MainKt spec flows/cancel-rules/cancel-rules.json >/dev/null 2>"$work/liar.err" || code=$?
if [[ "$code" == 2 ]] && grep -qF "embeds no declared releases" "$work/liar.err"; then echo "ok   a sidecar that does not say which releases it embeds gives no verdict (exit 2)"
else echo "FAIL: a lying sidecar was not refused (exit $code)"; cat "$work/liar.err"; exit 1; fi
echo
echo "== the two kernels on programs the committed flows do not reach (schema/testdata/programs), and on random ones"
# each program: both kernels give the exit status named here and, when the program loads, the same text and JSON report, byte for byte
for pair in "clock-past-32-bits|0" "key-past-32-bits|0" "value-past-2-53|2" "orderby-flag|1" "order-by-values|0" "read-within|0" "read-match-absent|0" "trigger-cycle|0" \
            "dropped-trigger|1" "effects-earlier|1" "fresh-at-the-boundary|1" "fresh-inside-the-window|0" "initial-not-a-state|1"; do
  name="${pair%|*}"; want="${pair#*|}"; prog="schema/testdata/programs/$name.json"; jc=0; bc=0
  "$java" -cp "$CP" spectron.kernel.MainKt spec "$prog" --out "$work/fx-$name.jvm.txt" >/dev/null 2>"$work/fx-$name.jvm.err" || jc=$?
  "$spectron" spec "$prog" --out "$work/fx-$name.bin.txt" >/dev/null 2>"$work/fx-$name.bin.err" || bc=$?
  [[ "$jc" == "$want" && "$bc" == "$want" ]] || { echo "FAIL: $prog: exit $jc on the JVM kernel and $bc on the binary, wanted $want"; tail -3 "$work/fx-$name.jvm.err" "$work/fx-$name.bin.err"; exit 1; }
  if [[ "$want" == 2 ]]; then
    for side in jvm bin; do grep -qF "bounds.values.k.0 is 9007199254740993" "$work/fx-$name.$side.err" || { echo "FAIL: $prog: the $side error does not name the field and the number as written"; cat "$work/fx-$name.$side.err"; exit 1; }; done
  else
    cmp -s "$work/fx-$name.jvm.txt" "$work/fx-$name.bin.txt" && cmp -s "$work/fx-$name.jvm.txt.json" "$work/fx-$name.bin.txt.json" || { echo "FAIL: $prog: the two kernels' reports differ"; diff "$work/fx-$name.jvm.txt" "$work/fx-$name.bin.txt" | head -5; exit 1; }
  fi
  echo "ok   $name: exit $want on both kernels$([[ "$want" == 2 ]] || echo ", the same report")"
done
DENO="$deno" JAVA="$java" CP="$CP" SPECTRON="$spectron" ts/tests/differential.sh "$diff_seed" "$diff_count" "$work/differential" | tee "$work/differential.out"
grep -q ' 0 differ$' "$work/differential.out" || { echo "FAIL: the two kernels differ on a random program"; exit 1; }
echo "== the trace verb: the cases of ts/tests/cases/trace.json, and random traces, on both kernels"
# every case of the unit data that the command line can run (a case that sets a world-set cap cannot) is written as files and run on the JVM kernel (one JVM) and the binary; the exit status,
# the text and the JSON are the same, and a file both refuse gives the same error (the text after "not JSON:" is each parser's own wording, the one allowed difference).
"$deno" run -q --frozen --config ts/deno.json --allow-read --allow-write="$work/tcases" ts/tests/expand_trace_cases.ts "$work/tcases" | tee "$work/tcases.out"
JAVA="$java" CP="$CP" SPECTRON="$spectron" ts/tests/trace_compare.sh "$work/tcases/list.txt" "$work/tcases/out" || { echo "FAIL: the two kernels differ on a trace case"; exit 1; }
echo "ok   the trace cases give the same exit, text and JSON on both kernels"
# random traces of generated programs, of a flow with rules, of a flow with reducers, and of a program whose world set is too big to hold: valid ones and corrupted ones, on both kernels
# (the same exit status and reports); each kind of corruption says how many were not accepted, and the kinds that are always caught, the valid ones and the capped ones are asserted
DENO="$deno" JAVA="$java" CP="$CP" SPECTRON="$spectron" ts/tests/trace_differential.sh "$diff_seed" "${trace_diff_programs:-300}" 20 "$work/trace-differential" flows/cancel-rules/cancel-rules.json flows/cancel-app/cancel-app.json ts/tests/programs/wide.json | tee "$work/trace-differential.out"
grep -q ' 0 differ, 0 expectations missed$' "$work/trace-differential.out" || { echo "FAIL: the two kernels differ on a random trace, or a trace was not judged as the generator knows it must be"; exit 1; }
# a long trace is read as a stream: the memory of the check does not grow with its length (a million lines take about 180 MB and four and a half minutes on a laptop; this run reads a shorter one)
stream_lines=100000
awk -v n="$stream_lines" 'BEGIN{ print "{\"covers\":{\"order\":\"all\"}}"; for(i=0;i<n;i++){ k=int(i/2)%4+1; if(i%2==0) printf "{\"machine\":\"order\",\"key\":%d,\"from\":\"pending\",\"to\":\"error\",\"at\":0}\n",k; else printf "{\"machine\":\"order\",\"key\":%d,\"from\":\"error\",\"to\":\"pending\",\"at\":0}\n",k } }' >"$work/long.jsonl"
/usr/bin/time -l "$spectron" trace "$work/long.jsonl" --spec flows/cancel/cancel.json --out "$work/long.txt" >"$work/long.stdout" 2>"$work/long.time" || { cat "$work/long.time"; echo "FAIL: the long trace"; exit 1; }
rss_mb=$(( $(awk '/maximum resident set size/ {print $1}' "$work/long.time") / 1048576 ))
(( rss_mb < 400 )) || { echo "FAIL: a trace of $stream_lines lines took $rss_mb MB: it is not read as a stream"; exit 1; }
grep -q "^$stream_lines rows, $stream_lines steps checked" "$work/long.txt" || { echo "FAIL: the long trace was not all checked"; exit 1; }
echo "ok   a trace of $stream_lines lines is checked in $rss_mb MB, as a stream"
# with --out the terminal gets only the verdict line, and the report lists the steps that are not plainly allowed, not every step
(( $(wc -l <"$work/long.stdout") == 1 )) && grep -q '^Verdict: ' "$work/long.stdout" || { echo "FAIL: with --out the binary says more than its verdict on stdout"; exit 1; }
{ (( $(wc -l <"$work/long.txt") < 2100 )) && grep -q '^ *\.\.\. 99000 more steps not listed' "$work/long.txt"; } || { echo "FAIL: the report of a long trace lists every step"; exit 1; }
# an error leaves a report file that says so, never an empty one nor the report of an earlier run
printf '%s\n' '{"covers":{"order":"all"}}' '{"machine":"order","key":1,"from":"pending","to":"error","at":3}' '{"machine":"order","key":1,"from":"error","to":"pending","at":1}' >"$work/back.jsonl"
code=0; "$spectron" trace "$work/back.jsonl" --spec flows/cancel/cancel.json --out "$work/back.txt" >/dev/null 2>&1 || code=$?
[[ "$code" == 2 ]] && grep -q '^error: .*goes back in time' "$work/back.txt" && grep -q '"exit" : 2' "$work/back.txt.json" || { echo "FAIL: a trace that is an error leaves no report that says so (exit $code)"; exit 1; }
# an option given twice is a usage error (exit 2), never the later one winning quietly
code=0; "$spectron" replay --adapter fake --adapter-cmd "$(fake none "spectron-fake-$$-twice")" --spec ts/tests/programs/chain.json --mode seq --depth 3 --depth 4 --out "$work/twice.txt" >/dev/null 2>"$work/twice.err" || code=$?
{ [[ "$code" == 2 ]] && grep -qF -- "--depth is given twice" "$work/twice.err"; } || { echo "FAIL: an option given twice is not refused (exit $code)"; exit 1; }
code=0; "$spectron" replay --adapter fake --adapter-cmd "$(fake none "spectron-fake-$$-twice")" --adapter-cmd "true" --spec ts/tests/programs/chain.json --mode seq --out "$work/twice.txt" >/dev/null 2>"$work/twice.err" || code=$?
{ [[ "$code" == 2 ]] && grep -qF -- "--adapter-cmd is given twice" "$work/twice.err"; } || { echo "FAIL: a repeated --adapter-cmd is not refused (exit $code)"; exit 1; }
! pgrep -f -- "--tag spectron-fake-$$-twice" >/dev/null || { echo "FAIL: a refused command line started an adapter"; exit 1; }
echo "ok   an option given twice is refused before anything starts"
# a search of no command is not a pass
code=0; "$spectron" replay --adapter fake --adapter-cmd "$(fake none "spectron-fake-$$-empty")" --spec ts/tests/programs/chain.json --mode seq --depth 0 --out "$work/empty.txt" >/dev/null 2>"$work/empty.err" || code=$?
{ [[ "$code" == 2 ]] && grep -qF -- "no command was replayed" "$work/empty.err"; } || { echo "FAIL: a search of no command is not an error (exit $code)"; exit 1; }
echo "ok   a search in which no command was replayed is exit 2, not a pass"
echo "ok   a trace that is an error (exit 2) leaves reports that say so"
# the program a header points to is never quoted in an error
printf '%s\n' 'QUOTEDWORD is not a program' >"$work/quote-spec.txt"
printf '{"spec":"%s","covers":{"order":"all"}}\n' "$work/quote-spec.txt" >"$work/quote.jsonl"
"$spectron" trace "$work/quote.jsonl" >/dev/null 2>"$work/quote.err" || true
{ ! grep -q 'QUOTEDWORD' "$work/quote.err" && grep -q 'not JSON' "$work/quote.err"; } || { echo "FAIL: an error quotes the program a header points to"; cat "$work/quote.err"; exit 1; }
echo "ok   an error does not quote the file a trace header points to"
echo
echo "== interleavings: a lock is not a hang, a real cycle is, and the adapters that lie about holding a command"
# a smaller cancel (one value each of the two instants) keeps the pairs few: every pair of the locked code waits for the time a command may make no progress
jq '.bounds.values.canceled_at=[0] | .bounds.values.shipped_at=[1]' flows/cancel/cancel.json >"$work/cancel-small.json"
hold="--prefix 1 --suffix 0 --hang-ms 40"
# the code under one lock held across a whole command (cancel-fixed-locked): the second command waits for the first and ends after it, so the pair is judged as the order A;B and conforms.
# In process and through the adapter protocol the report is the same, and no process of the host is left
lock_tag="spectron-host-locked-$$"
lock_cmd="$java -Xmx2g -Dspectron.tag=$lock_tag -jar $host_jar"
jc=0; "$java" -cp "$CP" spectron.CliKt replay --adapter cancel-fixed-locked --spec "$work/cancel-small.json" --mode inter --check flows/cancel/check.json $hold --out "$work/locked.jvm.txt" >/dev/null 2>"$work/locked.jvm.err" || jc=$?
bc=0; "$spectron" replay --adapter cancel-fixed-locked --adapter-cmd "$lock_cmd" --spec "$work/cancel-small.json" --mode inter --check flows/cancel/check.json $hold --out "$work/locked.bin.txt" >/dev/null 2>"$work/locked.bin.err" || bc=$?
[[ "$jc" == 0 && "$bc" == 0 ]] || { echo "FAIL: a lock that serialises the pair: exit $jc in process and $bc through the adapter protocol, wanted 0"; tail -3 "$work/locked.jvm.err" "$work/locked.bin.err"; exit 1; }
grep -q '^Verdict: CONFORMS' "$work/locked.bin.txt" && ! grep -q '^HANG' "$work/locked.bin.txt" || { echo "FAIL: a lock that serialises the pair is not CONFORMS"; head -30 "$work/locked.bin.txt"; exit 1; }
sed '/^Adapter: /d' "$work/locked.bin.txt" | cmp -s - "$work/locked.jvm.txt" || { echo "FAIL: the report of the locked code differs between the two paths"; diff <(sed '/^Adapter: /d' "$work/locked.bin.txt") "$work/locked.jvm.txt" | head -6; exit 1; }
! pgrep -f -- "spectron.tag=$lock_tag" >/dev/null || { echo "FAIL: the host of a locked pair is still running"; pgrep -fl -- "spectron.tag=$lock_tag"; exit 1; }
echo "ok   a lock held across a whole command (B waits for A and ends after it): exit 0, $(grep -m1 '^Verdict: ' "$work/locked.bin.txt"), the same report on both paths, no host process left"
# two locks taken in opposite orders (cancel-fixed-cycle): B waits for what A holds and A, once resumed, for what B holds: nothing goes on. Exit 1, HANG on A, the pair and the point, the same report on both paths
cyc_tag="spectron-host-cycle-$$"
cyc_cmd="$java -Xmx2g -Dspectron.tag=$cyc_tag -jar $host_jar"
jc=0; "$java" -cp "$CP" spectron.CliKt replay --adapter cancel-fixed-cycle --spec "$work/cancel-small.json" --mode inter --check flows/cancel/check.json $hold --out "$work/cycle.jvm.txt" >/dev/null 2>"$work/cycle.jvm.err" || jc=$?
bc=0; "$spectron" replay --adapter cancel-fixed-cycle --adapter-cmd "$cyc_cmd" --spec "$work/cancel-small.json" --mode inter --check flows/cancel/check.json $hold --out "$work/cycle.bin.txt" >/dev/null 2>"$work/cycle.bin.err" || bc=$?
[[ "$jc" == 1 && "$bc" == 1 ]] || { echo "FAIL: a pair that is a real deadlock: exit $jc in process and $bc through the adapter protocol, wanted 1"; tail -3 "$work/cycle.jvm.err" "$work/cycle.bin.err"; exit 1; }
grep -qE '^HANG: A made no progress for 40 ms after it was resumed before ' "$work/cycle.bin.txt" || { echo "FAIL: the cycle is not reported as a HANG naming A"; head -30 "$work/cycle.bin.txt"; exit 1; }
sed '/^Adapter: /d' "$work/cycle.bin.txt" | cmp -s - "$work/cycle.jvm.txt" || { echo "FAIL: the cycle report differs between the two paths"; diff <(sed '/^Adapter: /d' "$work/cycle.bin.txt") "$work/cycle.jvm.txt" | head -6; exit 1; }
! pgrep -f -- "spectron.tag=$cyc_tag" >/dev/null || { echo "FAIL: the host of a deadlocked pair is still running"; pgrep -fl -- "spectron.tag=$cyc_tag"; exit 1; }
echo "ok   a pair that deadlocks (B holds what A needs and A what B needs): exit 1, $(grep -m1 '^HANG: ' "$work/cycle.bin.txt"), the same report on both paths, no host process left"
# the scripted adapter's lies about holding a command (docs/adapter-protocol.md, Trust): each is exit 2 or a difference where the tool can tell, and two cannot be told
printf '%s\n' '{"replay":{"depth":9,"interleave":{"prefix":2,"suffix":2}},"reactions":[{"effect":"charge","event":"receipt"}],"aborts":["expire"]}' >"$work/race.check.json"
for lie in "park-ran-call||2|is not the one its dry run held just before that call" "wrong-point||2|it did not stop where it was told to" "never-park||2|made fewer outside calls than in its dry run" \
           "deadlock|--lock|1|HANG: A made no progress for 40 ms after it was resumed" "b-never-ends|--lock|1|HANG: B made no progress for 40 ms" "kept-running|--lock|2|the code kept running after it was cancelled" \
           "start-hung-no-run||2|names the run undefined" "resume-wrong-label||2|it did not resume A at the call it was held before" "resume-stale-world||2|A did not go on from where it was held" "noise-held||2|is not the one its dry run held just before that call" \
           "deadlock-silent||2|did not answer steps" "same-observation||1|matches no serial order" "b-before-park|--early-effects|1|matches no serial order" \
           "resume-unasked|--early-effects|0|Verdict: CONFORMS"; do
  IFS='|' read -r mode extra want text <<<"$lie"; tag="spectron-fake-$$-lie-$mode"; code=0
  "$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake "$mode" "$tag" --caps snapshot,points,pause,fault,fingerprint,batch,variants --calls Port.a,Port.b $extra)" --spec ts/tests/programs/race.json --mode inter --depth 9 --prefix 2 --adapter-timeout 4000 --hang-ms 40 --check "$work/race.check.json" --out "$work/lie-$mode.txt" >/dev/null 2>"$work/lie-$mode.err" || code=$?
  { [[ "$code" == "$want" ]] && grep -qF -- "$text" "$work/lie-$mode.txt" "$work/lie-$mode.err"; } || { echo "FAIL: the lie $mode: exit $code, wanted $want with: $text"; head -5 "$work/lie-$mode.err"; exit 1; }
  ! pgrep -f -- "--tag $tag" >/dev/null || { echo "FAIL: the lie $mode: the adapter is still running"; exit 1; }
  echo "ok   lie $mode: exit $code ($text), no process left"
done
# the tool tells the adapter to give a run up where it stops with one held (an error of the row): the scripted adapter writes each abort it is sent
rm -f "$work/abort.log"; code=0
"$spectron" replay --adapter fake --adapter-cmd "$(tprog=ts/tests/programs/race.json fake park-ran-call "spectron-fake-$$-abort" --caps snapshot,points,pause,fault,fingerprint,batch,variants --calls Port.a,Port.b --abort-log "$work/abort.log")" --spec ts/tests/programs/race.json --mode inter --depth 9 --prefix 2 --adapter-timeout 4000 --hang-ms 40 --check "$work/race.check.json" --out "$work/abort.txt" >/dev/null 2>"$work/abort.err" || code=$?
{ [[ "$code" == 2 ]] && grep -qx 'abort 1' "$work/abort.log"; } || { echo "FAIL: a run held when the row stopped was not given up over the wire (exit $code, abort log: $(cat "$work/abort.log" 2>/dev/null))"; exit 1; }
echo "ok   a row that stops with a run held sends abort (the adapter received: $(head -1 "$work/abort.log"))"
echo
echo "== 3. every row of the verdict table"
table=(); counts=(); failed=0; sum_jvm=0; sum_bin=0; sum_rjvm=0; sum_rbin=0; heavy_rjvm=0; heavy_rbin=0; heavy_name=""; sum_ijvm=0; sum_ibin=0; heavy_ijvm=0; heavy_ibin=0; heavy_iname=""; inter_rows=0; py_rows=0; sum_py=0; sum_pyjvm=0
py_cmd="python3 -B $here/adapters/python/host.py"
py_adapters="$(python3 -B -c 'import sys; sys.path.insert(0, sys.argv[1]); from standin_cancel import served; print(" ".join(s.name for s in served()))' "$here/adapters/python")"
for flow in "${flows[@]}"; do
  json="flows/$flow/check.json"   # the committed export (step 1 checked it is what `cue export` gives): the same file SpectronSuite reads
  for name in $(jq -r '.expect | keys_unsorted[]' "$json"); do
    row="$(jq -c --arg n "$name" '.expect[$n]' "$json")"
    get() { jq -r "$1 // empty" <<<"$row"; }
    check="$(get .check)"; program="$(get .program)"; adapter="$(get .adapter)"; trace="$(get .trace)"
    want="$(get .exit)"; out="out/$name.txt"
    args=()
    case "$check" in
      spec) cmd=("$java" -cp "$CP" spectron.kernel.MainKt spec "$program") ; args=(--out "$out") ;;
      trace) cmd=("$java" -cp "$CP" spectron.kernel.MainKt trace "$trace" --spec "$program"); args=(--out "$out") ;;
      seq | inter | fault)
        cmd=("$java" -cp "$CP" spectron.CliKt replay --adapter "$adapter" --spec "$program" --mode "$check" --check "$json")
        [[ "$(get .all)" == "true" ]] && cmd+=(--all)
        args=(--out "$out") ;;
      gaps) cmd=("$java" -cp "$CP" spectron.CliKt gaps --check "$json"); args=(--out "$out") ;;
      oracle) cmd=(oracle_row "$program"); args=(--out "$out") ;;
    esac
    while IFS= read -r a; do [[ -z "$a" ]] || cmd+=("$a"); done < <(jq -r '.args[]?' <<<"$row")   # the row's own args, verbatim
    rm -f "$out" "$out.json"   # a row never passes on a stale committed report
    t0="$(now)"; code=0
    errfile="$work/$name.err"   # (SES prints its start-up notes on stderr; the file is shown only for a row that does not end as wanted)
    "${cmd[@]}" "${args[@]}" >/dev/null 2>"$errfile" || code=$?
    t1="$(now)"
    secs="$(since "$t0" "$t1" 1)"
    problems=()
    bin_secs="-"; py_secs="-"
    if [[ "$check" == seq || "$check" == fault || "$check" == inter ]]; then
      # the same row through the adapter protocol: the binary decides (the model, the enumeration, the comparison, the verdict) and the JVM adapter host answers for the code under test.
      # The JVM kernel's in-process replay above is the reference: the binary's exit status and report are its, byte for byte, and the binary gives the same report on two more runs
      mkdir -p "$work/bin"; bout="$work/bin/$name.txt"; rm -f "$bout"
      bextra=(); [[ "$(get .all)" == "true" ]] && bextra+=(--all)
      while IFS= read -r a; do [[ -z "$a" ]] || bextra+=("$a"); done < <(jq -r '.args[]?' <<<"$row")
      bin_run() { "$spectron" replay --adapter "$adapter" --adapter-cmd "$adapter_cmd" --spec "$program" --mode "$check" --check "$json" --out "$1" ${bextra[@]+"${bextra[@]}"}; }
      b0="$(now)"; bcode=0; bin_run "$bout" >/dev/null 2>"$work/$name.bin.err" || bcode=$?; b1="$(now)"; bin_secs="$(since "$b0" "$b1" 1)"
      if [[ "$bcode" != "$code" ]]; then problems+=("binary through the adapter: exit $bcode, the in-process replay's was $code"); grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/$name.bin.err" | tail -5 >&2 || true
      else
        # the one allowed difference: the line that says which adapter answered (the in-process replay has none)
        sed '/^Adapter: /d' "$bout" | cmp -s - "$out" || { problems+=("binary through the adapter: the report differs from the in-process replay's"); diff "$out" <(sed '/^Adapter: /d' "$bout") | head -5 >&2 || true; }
        grep -q '^Adapter: ' "$bout" || problems+=("binary through the adapter: the report does not say which adapter answered")
        for i in 2 3; do
          bin_run "$work/bin/$name.$i.txt" >/dev/null 2>&1 || true
          cmp -s "$bout" "$work/bin/$name.$i.txt" || problems+=("binary through the adapter: run $i of the row gave a different report")
        done
      fi
      # the same row once more, with the adapter written in Python (adapters/python) in place of the JVM host: the binary's report is the JVM adapter's, except the line that says which
      # adapter answered (the implementation and the digests of its sources are its own); the same exit status, the same counts, and the same report on two more runs
      py_secs="-"
      case " $py_adapters " in *" $adapter "*)
        pout="$work/py/$name.txt"; mkdir -p "$work/py"; rm -f "$pout"
        py_run() { "$spectron" replay --adapter "$adapter" --adapter-cmd "$py_cmd" --spec "$program" --mode "$check" --check "$json" --out "$1" ${bextra[@]+"${bextra[@]}"}; }
        p0="$(now)"; pcode=0; py_run "$pout" >/dev/null 2>"$work/$name.py.err" || pcode=$?; p1="$(now)"; py_secs="$(since "$p0" "$p1" 1)"
        if [[ "$pcode" != "$code" ]]; then problems+=("Python adapter: exit $pcode, the JVM adapter's was $code"); grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/$name.py.err" | tail -5 >&2 || true
        else
          sed '/^Adapter: /d' "$pout" | cmp -s - <(sed '/^Adapter: /d' "$bout") || { problems+=("Python adapter: the report differs from the JVM adapter's"); diff <(sed '/^Adapter: /d' "$bout") <(sed '/^Adapter: /d' "$pout") | head -5 >&2 || true; }
          grep -q '^Adapter: ' "$pout" || problems+=("Python adapter: the report does not say which adapter answered")
          for i in 2 3; do
            py_run "$work/py/$name.$i.txt" >/dev/null 2>&1 || true
            cmp -s "$pout" "$work/py/$name.$i.txt" || problems+=("Python adapter: run $i of the row gave a different report")
          done
        fi
        py_rows=$((py_rows + 1)); sum_py="$(jq -n --argjson a "$sum_py" --argjson b "$py_secs" '(($a + $b) * 10 | round) / 10')"; sum_pyjvm="$(jq -n --argjson a "$sum_pyjvm" --argjson b "$bin_secs" '(($a + $b) * 10 | round) / 10')" ;;
      esac
      if [[ "$check" == inter ]]; then
        inter_rows=$((inter_rows + 1))
        sum_ijvm="$(jq -n --argjson a "$sum_ijvm" --argjson b "$secs" '(($a + $b) * 10 | round) / 10')"; sum_ibin="$(jq -n --argjson a "$sum_ibin" --argjson b "$bin_secs" '(($a + $b) * 10 | round) / 10')"
        if jq -en --argjson a "$secs" --argjson b "$heavy_ijvm" '$a > $b' >/dev/null; then heavy_ijvm="$secs"; heavy_ibin="$bin_secs"; heavy_iname="$name"; fi
      else
        sum_rjvm="$(jq -n --argjson a "$sum_rjvm" --argjson b "$secs" '(($a + $b) * 10 | round) / 10')"; sum_rbin="$(jq -n --argjson a "$sum_rbin" --argjson b "$bin_secs" '(($a + $b) * 10 | round) / 10')"
        if jq -en --argjson a "$secs" --argjson b "$heavy_rjvm" '$a > $b' >/dev/null; then heavy_rjvm="$secs"; heavy_rbin="$bin_secs"; heavy_name="$name"; fi
      fi
    fi
    if [[ "$check" == spec || "$check" == oracle || "$check" == trace ]]; then
      # the same row on the binary: its exit status and its report (text, and for a spec row the JSON beside it) are the JVM kernel's, byte for byte (but the lines named at port_normalize);
      # an oracle row's table, which the binary makes in its own process, is the JVM kernel's too; the binary's report is the same on two more runs
      mkdir -p "$work/bin"; bout="$work/bin/$name.txt"; rm -f "$bout" "$bout.json"
      bextra=(); while IFS= read -r a; do [[ -z "$a" ]] || bextra+=("$a"); done < <(jq -r '.args[]?' <<<"$row")
      if [[ "$check" == trace ]]; then bin_run() { "$spectron" trace "$trace" --spec "$program" --out "$1" ${bextra[@]+"${bextra[@]}"}; }
      else bin_run() { "$spectron" "$check" "$program" --out "$1" ${bextra[@]+"${bextra[@]}"}; }; fi
      b0="$(now)"; bcode=0; bin_run "$bout" >/dev/null 2>"$work/$name.bin.err" || bcode=$?; b1="$(now)"; bin_secs="$(since "$b0" "$b1" 1)"
      if [[ "$bcode" != "$code" ]]; then problems+=("binary: exit $bcode, the JVM kernel's was $code"); grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/$name.bin.err" | tail -5 >&2 || true
      else
        port_normalize "$name" "$bout" | cmp -s - "$out" || problems+=("binary: the report differs from the JVM kernel's")
        [[ "$check" == spec || "$check" == trace ]] && { cmp -s "$bout.json" "$out.json" || problems+=("binary: the JSON report differs from the JVM kernel's"); }
        if [[ "$check" == oracle ]]; then
          "$spectron" table "$program" --out "$work/bin/$name.table" >/dev/null 2>&1 || problems+=("binary: its table failed")
          cmp -s "$work/bin/$name.table" "$last_table" || problems+=("binary: its table differs from the JVM kernel's")
        fi
        for i in 2 3; do
          bin_run "$work/bin/$name.$i.txt" >/dev/null 2>&1 || true
          cmp -s "$bout" "$work/bin/$name.$i.txt" || problems+=("binary: run $i of the row gave a different report")
          [[ "$check" == spec || "$check" == trace ]] && { cmp -s "$bout.json" "$work/bin/$name.$i.txt.json" || problems+=("binary: run $i of the row gave a different JSON report"); }
        done
      fi
      sum_jvm="$(jq -n --argjson a "$sum_jvm" --argjson b "$secs" '(($a + $b) * 10 | round) / 10')"; sum_bin="$(jq -n --argjson a "$sum_bin" --argjson b "$bin_secs" '(($a + $b) * 10 | round) / 10')"
    fi
    [[ "$code" == "$want" ]] || { problems+=("exit $code, wanted $want"); grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$errfile" | tail -5 >&2 || true; }
    while IFS= read -r s; do [[ -z "$s" ]] || grep -qF -- "$s" "$out" || problems+=("report lacks: $s"); done < <(jq -r '.contains[]?' <<<"$row")
    while IFS= read -r re; do [[ -z "$re" ]] || jq -e -Rs --arg re "$re" 'test($re; "p")' "$out" >/dev/null || problems+=("report does not match: $re"); done < <(jq -r '.matches[]?' <<<"$row")
    if [[ "$check" == inter || "$check" == seq || "$check" == fault || "$check" == gaps || "$check" == oracle ]]; then
      # the scheduler is deterministic: the same row twice more gives the same report (gaps rows too: they run replay rows on mutants; an oracle row asks the kernel and pronto's runtime again)
      for i in 2 3; do
        "${cmd[@]}" --out "$work/$name.$i.txt" >/dev/null 2>"$errfile" || true
        cmp -s "$out" "$work/$name.$i.txt" || problems+=("run $i of the row gave a different report")
      done
      [[ "$check" == gaps || "$check" == oracle ]] || counts+=("$name: $(grep -m1 '^product states visited' "$out")")
    fi
    case "$check:$want" in
      spec:*) expected="verdicts as asserted" ;;
      seq:0 | inter:0 | fault:0) expected="conforms" ;;
      seq:1 | inter:1 | fault:1) expected="differs" ;;
      gaps:0) expected="survivors as pinned" ;;
      gaps:1) expected="new or closed gap" ;;
      oracle:0) expected="agree" ;;
      oracle:1) expected="differ" ;;
      trace:0) expected="no violation" ;;
      trace:1) expected="VIOLATION" ;;
    esac
    if ((${#problems[@]})); then got="MISMATCH: ${problems[*]}"; failed=$((failed + 1)); else got="$expected, key content ok"; fi
    table+=("$(printf '%-30s | %-22s | %s | %s | %s | %s' "$name" "$expected" "$got" "$secs" "$bin_secs" "$py_secs")")
    echo "   ${table[${#table[@]}-1]}"
  done
done
echo
echo "== the reducers of flows/guards write what its data steps write"
# the machine `reduced` does with rules what `written` does with data steps, event for event (and `bump`, arithmetic, which data cannot say): the kernel's table of each event of `reduced`
# is `written`'s, line for line, once the machine's name is taken out. Both are asked of pronto's runtime by the oracle row, which says the kernel and the runtime agree on each.
"$spectron" table flows/guards/guards.json --out "$work/guards.table" >/dev/null 2>&1 || { echo "FAIL: spectron table flows/guards/guards.json"; exit 1; }
reduced_lines="$(jq -c 'select(.kind == "line" and .machine == "reduced" and .event != "bump") | .machine = "written"' "$work/guards.table" | sort)"
written_lines="$(jq -c 'select(.kind == "line" and .machine == "written")' "$work/guards.table" | sort)"
if [[ -n "$written_lines" && "$reduced_lines" == "$written_lines" ]]; then echo "ok   the kernel's table of the reducers is the data steps' ($(wc -l <<<"$written_lines" | tr -d ' ') lines)"
else echo "FAIL: the reducers of flows/guards write other values than the data steps do:"; diff <(echo "$reduced_lines") <(echo "$written_lines") | head -6; exit 1; fi
bump_lines="$(jq -c 'select(.kind == "line" and .machine == "reduced" and .event == "bump") | .result.fields.b - .fields.b' "$work/guards.table" | sort -u | tr '\n' ' ')"
[[ "$bump_lines" == "1 " ]] && echo "ok   bump adds one" || { echo "FAIL: bump adds $bump_lines"; exit 1; }
echo "== pronto compiles the chart of flows/cancel-app as it stands"
# pronto's own compiler (`#Reducer` of the pinned release, schema/pronto-compile.cue) is handed the chart of the app flow, with none of the overlay: it accepts it, and the machine it makes holds the contract of
# the late cancel's action and of each guard, and the context field the action writes. The compiler is reached from outside, as a CUE import of the release.
if ! compiled="$(cue export schema/program.cue schema/flow.cue schema/pronto-compile.cue flows/cancel/shared.cue flows/cancel-app/cancel-app.cue -e compiled --out json 2>"$work/compiled.err")"; then echo "FAIL: pronto does not compile the chart of flows/cancel-app:"; head -8 "$work/compiled.err"; exit 1; fi
jq -e '.contracts.recordLate == {reads: ["canceled_at"], writes: ["canceled_late_at"]} and (.contracts.isLate.reads == ["canceled_at"]) and (.contracts.isPermanent.reads == ["permanent"]) and (.state.fields | has("canceled_late_at") and has("phase"))' <<<"$compiled" >/dev/null || { echo "FAIL: the machine pronto compiles from flows/cancel-app lacks the contracts of its chart"; exit 1; }
echo "ok   pronto compiles flows/cancel-app's chart: $(jq -r '[.contracts | keys[]] | join(", ")' <<<"$compiled") hold their contracts, phase has $(jq -r '.state.fields.phase.values | length' <<<"$compiled") states"

echo "== the cancel flow written with rules, and written as a pronto app, are the data flow's twins: the same verdicts, the same counts"
# every row of flows/cancel-rules and of flows/cancel-app has a twin in flows/cancel (the same name without "-rules" or "-app") and every row of flows/cancel has one in each, but its two suspend rows
# (the same code behind another door). The row's check, adapter, exit status and report lines it must contain are the twin's, and its report is the twin's byte for byte once the flow's name is taken out
# (the spec row's lines about the guards and the actions, and the gaps row's comparison mutants, which a rule has none of, are the differences; the gaps row's counts are compared with those mutants taken out).
# The app flow writes the late cancel's field with a rule: its gaps row says once more that mutants inside a rule that writes fields cannot be made. The gaps row's counts are the data flow's
# less its comparison mutants.
twin_fail=0
# twin_rows <flow> <1 when its actions are rules>: the rows of flows/<flow> against their twins
twin_rows() {
  local flow="$1" ruled="$2" name twin mine theirs a b more count_re dn dw dk ds rn rw rk rs ck cw cs
  local under="${flow//-/_}"
  twin_norm() { sed -e "s/$flow/cancel/g" -e "s/$under/cancel/g" "$1"; }
  for name in $(jq -r '.expect | keys_unsorted[]' "flows/$flow/check.json"); do
    twin="${name/$flow/cancel}"
    mine="$(jq -c --arg n "$name" --arg f "$flow" --arg u "$under" '.expect[$n] | {check, adapter, all, exit, args, contains: (if .check == "gaps" then null else .contains end), matches: (if .check == "gaps" then null else .matches end)} | tojson | gsub($f + "|" + $u; "cancel")' "flows/$flow/check.json")"
    theirs="$(jq -c --arg n "$twin" '.expect[$n] | {check, adapter, all, exit, args, contains: (if .check == "gaps" then null else .contains end), matches: (if .check == "gaps" then null else .matches end)} | tojson' flows/cancel/check.json)"
    if [[ "$mine" != "$theirs" ]]; then echo "FAIL: $name is not the twin of $twin: $mine / $theirs"; twin_fail=$((twin_fail + 1)); continue; fi
    case "$name" in
      spec-*) a="$(twin_norm "out/$name.txt" | grep -v -e '^Guards: ' -e '^Actions: ')"; b="$(grep -v '^Guards: ' "out/$twin.txt")" ;;
      gaps-*)
        more=()
        a="$(twin_norm "out/$name.txt" | grep -v -e 'flip-cmp' -e '^rows, cheapest first' -e '^specification mutants:' -e '^mutations that do not apply' ${more[@]+"${more[@]}"})"; b="$(grep -v -e 'flip-cmp' -e '^rows, cheapest first' -e '^specification mutants:' -e '^mutations that do not apply' ${more[@]+"${more[@]}"} "out/$twin.txt")"
        # the counts: the data side's, less its comparison mutants (killed, killed without the code, surviving), are this side's; the report says once why the other mutants are missing
        count_re='s/^specification mutants: \([0-9]*\); killed without the code (checks 1 and 3): \([0-9]*\); killed: \([0-9]*\); surviving: \([0-9]*\)$/\1 \2 \3 \4/p'
        read -r dn dw dk ds < <(sed -n "$count_re" "out/$twin.txt"); read -r rn rw rk rs < <(sed -n "$count_re" "out/$name.txt")
        ck="$(grep -c '^  flip-cmp .* | ' "out/$twin.txt" || true)"; cw="$(grep -c '^  flip-cmp .* | \(spec\|trace\)-' "out/$twin.txt" || true)"; cs="$(grep -c '^  flip-cmp [^|]*$' "out/$twin.txt" || true)"
        if [[ "$((dn - ck - cs)) $((dw - cw)) $((dk - ck)) $((ds - cs))" != "$rn $rw $rk $rs" ]]; then echo "FAIL: the mutant counts of $name ($rn/$rw/$rk/$rs: mutants, killed without the code, killed, surviving) are not $twin's ($dn/$dw/$dk/$ds) less its $((ck + cs)) comparison mutants"; twin_fail=$((twin_fail + 1)); continue; fi
        grep -qF 'comparison mutants (flip-cmp) cannot be made for rule guards' "out/$name.txt" || { echo "FAIL: $name does not say that comparison mutants cannot be made for rule guards"; twin_fail=$((twin_fail + 1)); continue; }
        if ((ruled)); then grep -qF 'mutants inside a rule that writes fields cannot be made for rule actions' "out/$name.txt" || { echo "FAIL: $name does not say that mutants inside a rule that writes fields cannot be made"; twin_fail=$((twin_fail + 1)); continue; }; fi ;;
      *) a="$(twin_norm "out/$name.txt")"; b="$(cat "out/$twin.txt")" ;;
    esac
    if [[ "$a" == "$b" ]]; then echo "ok   $name = $twin"; else echo "FAIL: the report of $name differs from $twin's:"; diff <(echo "$a") <(echo "$b") | head -10; twin_fail=$((twin_fail + 1)); fi
  done
  # and the other way: every row of the data flow has a twin here, but the two suspend rows (the same code behind another door), named here
  for name in $(jq -r '.expect | keys_unsorted[]' flows/cancel/check.json); do
    case "$name" in *-suspend) continue ;; esac
    jq -e --arg n "${name/cancel/$flow}" '.expect | has($n)' "flows/$flow/check.json" >/dev/null || { echo "FAIL: $name has no twin ${name/cancel/$flow} in flows/$flow"; twin_fail=$((twin_fail + 1)); }
  done
}
twin_rows cancel-rules 0
twin_rows cancel-app 1
failed=$((failed + twin_fail))
echo
echo "== a second language: the Python adapter's unit tests, the conformance kit on every adapter, and no process left"
# adapters/python is written from docs/adapter-protocol.md alone (standard library only); its unit tests are stdlib unittest
py_unit="$(python3 -B -m unittest discover -s adapters/python/tests 2>&1)" || { echo "FAIL: the Python adapter's unit tests:"; echo "$py_unit" | tail -15; exit 1; }
py_tests="$(sed -n 's/^Ran \([0-9]*\) tests.*/\1/p' <<<"$py_unit")"
echo "ok   the Python adapter's unit tests: $py_tests (python3 $py_version)"
# `spectron adapter-test`: a scripted session against the adapter command, one line a check. Exit 0 when every check passes (a check of a capability the adapter does not declare is n/a, not a pass)
kit() { # <label> <wanted exit> <adapter-test args...>
  local label="$1" want="$2" kc=0; shift 2
  "$spectron" adapter-test "$@" >"$work/kit.txt" 2>"$work/kit.err" || kc=$?
  [[ "$kc" == "$want" ]] || { echo "FAIL: the kit on $label: exit $kc, wanted $want"; grep -v '^ok ' "$work/kit.txt" | head -12; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/kit.err" | tail -4; exit 1; }
  if [[ "$want" == 2 ]]; then # the kit did not run, so it established nothing: it says why, as an error
    grep -q '^error: ' "$work/kit.err" || { echo "FAIL: the kit on $label (exit 2) does not say why it could not run"; exit 1; }
    echo "ok   the kit on $label: exit 2, $(grep '^error: ' "$work/kit.err" | head -1 | cut -c1-90)"; return
  fi
  grep -q '^what this kit cannot establish' "$work/kit.txt" || { echo "FAIL: the kit's output on $label does not say what it cannot establish"; exit 1; }
  echo "ok   the kit on $label: exit $kc, $(grep -E '^[0-9]+ ok, ' "$work/kit.txt")"
}
for a in cancel-v1 cancel-fixed-env-cas cancel-fixed-suspend; do
  kit "the JVM adapter, $a" 0 --adapter-cmd "$adapter_cmd" --adapter "$a" --program flows/cancel/cancel.json
  kit "the Python adapter, $a (pipes)" 0 --adapter-cmd "$py_cmd" --adapter "$a" --program flows/cancel/cancel.json
done
# the JVM host with lines (JaCoCo, opt-in): the kit's lines check runs on it, A's three parts and the suspend adapter's thread hop included
for a in cancel-v1 cancel-fixed-suspend; do
  kit "the JVM lines host, $a" 0 --adapter-cmd "$lines_cmd" --adapter "$a" --program flows/cancel/cancel.json
  grep -q '^ok   lines ' "$work/kit.txt" || { echo "FAIL: the kit does not pass lines on the JVM lines host, $a"; grep lines "$work/kit.txt"; exit 1; }
done
kit "the Python adapter, cancel-fixed (stdio)" 0 --adapter-cmd "$py_cmd" --adapter cancel-fixed --program flows/cancel/cancel.json --adapter-channel stdio
# the kit's other exits: a failure is 1 (the scripted adapter with a lie it can tell), what it cannot run is 2
fake_cmd="$deno run --frozen --config ts/deno.json --allow-read --allow-write --allow-env --allow-import=raw.githubusercontent.com ts/tests/fake_adapter.ts ts/tests/programs/chain.json --calls Port.a,Port.b --caps snapshot,points,pause,fault,lose,late,stall,fingerprint,batch,variants,changes"
kit "the scripted adapter, conforming" 0 --adapter-cmd "$fake_cmd"
grep -q '^warn lose ' "$work/kit.txt" && grep -q '^warn late ' "$work/kit.txt" || { echo "FAIL: the kit on the chain (no outbox effect: a lost or late call leaves the world a failure leaves) does not warn on lose and late"; exit 1; }
# the effects a lost answer leaves are the outbox the command adds: on the race program (pay makes a charge) a call made twice is a FAIL, a call never made is a warning
lose_fake="$deno run --frozen --config ts/deno.json --allow-read --allow-write --allow-env --allow-import=raw.githubusercontent.com ts/tests/fake_adapter.ts ts/tests/programs/race.json --calls Port.a --caps $late_caps"
stall_fake="$deno run --frozen --config ts/deno.json --allow-read --allow-write --allow-env --allow-import=raw.githubusercontent.com ts/tests/fake_adapter.ts ts/tests/programs/race.json --calls Port.a --caps $stall_caps"
kit "the scripted adapter on a program with an effect, conforming" 0 --adapter-cmd "$lose_fake" --program ts/tests/programs/race.json
grep -q '^ok   lose ' "$work/kit.txt" && grep -q '^ok   late ' "$work/kit.txt" || { echo "FAIL: the kit does not pass lose and late on a conforming scripted adapter"; grep -e lose -e late "$work/kit.txt"; exit 1; }
kit "the scripted adapter lying (lose-twice)" 1 --adapter-cmd "$lose_fake --mode lose-twice" --program ts/tests/programs/race.json
grep -q '^FAIL lose ' "$work/kit.txt" || { echo "FAIL: the kit exits 1 on lose-twice and prints no FAIL line for lose"; exit 1; }
kit "the scripted adapter lying (late-twice)" 1 --adapter-cmd "$lose_fake --mode late-twice" --program ts/tests/programs/race.json
grep -q '^FAIL late ' "$work/kit.txt" || { echo "FAIL: the kit exits 1 on late-twice and prints no FAIL line for late"; exit 1; }
kit "the scripted adapter lying (late-skip-call)" 0 --adapter-cmd "$lose_fake --mode late-skip-call" --program ts/tests/programs/race.json
grep -q '^warn late .*a late call left the same world as a failure before the call at every call tried' "$work/kit.txt" || { echo "FAIL: the kit does not warn on late-skip-call"; grep late "$work/kit.txt"; exit 1; }
kit "the scripted adapter lying (lose-skip-call)" 0 --adapter-cmd "$lose_fake --mode lose-skip-call" --program ts/tests/programs/race.json
grep -q '^warn lose .*a lost answer left the same world as a failure before the call at every call tried' "$work/kit.txt" || { echo "FAIL: the kit does not warn on lose-skip-call"; grep lose "$work/kit.txt"; exit 1; }
# a stalled call: a code with a deadline passes, one answered at once is a warning, one that says hung before the time it was given, or leaks, fails
kit "the scripted adapter on a program with an effect, with a stall" 0 --adapter-cmd "$stall_fake" --program ts/tests/programs/race.json
grep -q '^ok   stall ' "$work/kit.txt" || { echo "FAIL: the kit does not pass stall on a conforming scripted adapter"; grep stall "$work/kit.txt"; exit 1; }
kit "the scripted adapter lying (stall-returns)" 0 --adapter-cmd "$stall_fake --mode stall-returns" --program ts/tests/programs/race.json
grep -q '^warn stall .*was answered' "$work/kit.txt" || { echo "FAIL: the kit does not warn on stall-returns"; grep stall "$work/kit.txt"; exit 1; }
kit "the scripted adapter lying (stall-early-hung)" 1 --adapter-cmd "$stall_fake --mode stall-early-hung" --program ts/tests/programs/race.json
grep -q '^FAIL stall ' "$work/kit.txt" || { echo "FAIL: the kit exits 1 on stall-early-hung and prints no FAIL line for stall"; exit 1; }
kit "the scripted adapter lying (stall-leaked)" 1 --adapter-cmd "$stall_fake --mode stall-leaked" --program ts/tests/programs/race.json
grep -q '^FAIL stall ' "$work/kit.txt" || { echo "FAIL: the kit exits 1 on stall-leaked and prints no FAIL line for stall"; exit 1; }
kit "the Python adapter, cancel-fixed-deadline" 0 --adapter-cmd "$py_cmd" --adapter cancel-fixed-deadline --program flows/cancel/cancel.json
grep -q '^ok   stall .*hung 0)' "$work/kit.txt" || { echo "FAIL: the kit does not pass stall on a Python adapter with a deadline of its own"; grep stall "$work/kit.txt"; exit 1; }
for lie in bad-initial wrong-digest wrong-calls null-field flaky; do
  kit "the scripted adapter lying ($lie)" 1 --adapter-cmd "$fake_cmd --mode $lie"
  grep -q '^FAIL ' "$work/kit.txt" || { echo "FAIL: the kit exits 1 on $lie and prints no FAIL line"; exit 1; }
done
kit "a command that is no adapter" 1 --adapter-cmd "true"
kit "a missing command" 2 --adapter-cmd "/no/such/adapter-command"
kit "no command" 2
# no process left: the Python adapter ends with the process that started it, even killed (SIGKILL), and while its pipes are open
py_tag="spectron-py-orphan-$$"
"$spectron" replay --adapter cancel-fixed --adapter-cmd "$py_cmd --tag $py_tag" --spec flows/cancel/cancel.json --mode inter --check flows/cancel/check.json --out "$work/orphan.txt" >/dev/null 2>&1 &
orphan_pid=$!
caught=0
for _ in $(seq 1 100); do
  # a child of the tool carrying the tag: the tool's own command line carries it too, inside --adapter-cmd
  if pgrep -P "$orphan_pid" -f -- "--tag $py_tag" >/dev/null && kill -0 "$orphan_pid" 2>/dev/null; then caught=1; break; fi
  sleep 0.1
done
((caught)) || { echo "FAIL: the Python adapter was not running while its tool was (the orphan check proves nothing)"; kill "$orphan_pid" 2>/dev/null || true; wait "$orphan_pid" 2>/dev/null || true; exit 1; }
kill -9 "$orphan_pid"; wait "$orphan_pid" 2>/dev/null || true
for _ in $(seq 1 50); do pgrep -f -- "--tag $py_tag" >/dev/null || break; sleep 0.1; done
! pgrep -f -- "--tag $py_tag" >/dev/null || { echo "FAIL: a Python adapter outlived the tool that started it (SIGKILL):"; pgrep -fl -- "--tag $py_tag"; exit 1; }
echo "ok   the tool killed with the Python adapter running: no adapter process of tag $py_tag is left"
echo
echo "== where: reports that point at source lines"
# `spectron where` writes, beside each program, `<name>.pos.json`: the file and line of every arrow, guard, state, ignore, action, read and property, found in the CUE it was lowered from
# (and the rules files it names). It is committed like the program, and is held to what the reader makes of the files today; `--complete` fails when a name of the program is not placed.
mkdir -p "$work/where"
while IFS='|' read -r json list; do
  [[ -n "$json" ]] || continue
  json="${json#./}"; read -r -a files <<<"$list"; files=("${files[@]#./}")
  "$spectron" where --program "$json" --out "$work/where/pos.json" --complete "${files[@]}" >/dev/null 2>"$work/where/err" || { cat "$work/where/err"; echo "FAIL: spectron where does not place every name of $json"; exit 1; }
  cmp -s "$work/where/pos.json" "${json%.json}.pos.json" || { diff "${json%.json}.pos.json" "$work/where/pos.json" | head -6; echo "FAIL: ${json%.json}.pos.json drifted from its files; regenerate: spectron where --program $json --out ${json%.json}.pos.json --complete ${files[*]}"; exit 1; }
done <<<"$programs"
echo "ok   every program's sidecar (<name>.pos.json) is what spectron where makes of its files, and places every name: $(wc -l <<<"$programs" | tr -d ' ') programs"
# a sidecar whose file changed is refused, never a wrong line: the same sidecar over a copy of cancel.cue with a comment line added is exit 2 and says it is stale; over an unchanged copy it is used
stale="$work/where/stale"; mkdir -p "$stale"
cp flows/cancel/cancel.json "$stale/cancel.json"
for variant in same changed; do
  cp flows/cancel/cancel.cue "$stale/cancel.cue"; [[ "$variant" == changed ]] && echo "// a line more" >>"$stale/cancel.cue"
  jq --arg f "$stale/cancel.cue" '.files = {($f): .files["flows/cancel/cancel.cue"]}' flows/cancel/cancel.pos.json >"$stale/cancel.pos.json"
  # the sidecar now names the copy, whose digest is the original's: only the changed copy no longer matches
  sc=0; "$spectron" trace flows/cancel/traces/good.jsonl --spec "$stale/cancel.json" --where --out "$stale/$variant.txt" >/dev/null 2>"$stale/$variant.err" || sc=$?
  if [[ "$variant" == same ]]; then [[ "$sc" == 0 ]] || { cat "$stale/$variant.err"; echo "FAIL: a sidecar over an unchanged file is refused (exit $sc)"; exit 1; }
  else [[ "$sc" == 2 ]] && grep -q 'is stale: .*cancel.cue changed since it was made; regenerate it: spectron where' "$stale/$variant.err" || { cat "$stale/$variant.err"; echo "FAIL: a sidecar whose file changed is not exit 2 saying it is stale (exit $sc)"; exit 1; }; fi
done
echo "ok   a sidecar over a changed file is exit 2 and says it is stale; over an unchanged one it is used"
# the reports: --where adds lines that start @spec (and @code), after the lines they annotate; the same run without it is the report the rows pinned (byte for byte, text and JSON)
where_fail=0
where_check() { # <label> <golden> <actual>
  if [[ ! -f "$2" ]]; then echo "FAIL: $1: no golden $2"; where_fail=$((where_fail + 1)); return; fi
  cmp -s "$2" "$3" || { echo "FAIL: $1: the --where report differs from $2"; diff "$2" "$3" | head -8; where_fail=$((where_fail + 1)); }
}
where_trace() { # <name> <trace> <program>
  local name="$1" trace="$2" program="$3" i
  "$spectron" trace "$trace" --spec "$program" --where --out "$work/where/$name.txt" >/dev/null 2>"$work/where/$name.err" || true
  where_check "trace $name --where" "ts/tests/where/$name.txt" "$work/where/$name.txt"
  for i in 2 3; do "$spectron" trace "$trace" --spec "$program" --where --out "$work/where/$name.$i.txt" >/dev/null 2>&1 || true; cmp -s "$work/where/$name.txt" "$work/where/$name.$i.txt" || { echo "FAIL: trace $name --where: run $i gave a different report"; where_fail=$((where_fail + 1)); }; done
  # without the flag: the text and the JSON of the row, which the rows loop pinned against the JVM kernel
  "$spectron" trace "$trace" --spec "$program" --out "$work/where/$name.plain.txt" >/dev/null 2>&1 || true
  sed '/^ *@spec /d' "$work/where/$name.txt" | cmp -s - "$work/where/$name.plain.txt" || { echo "FAIL: trace $name: --where changes a line it does not annotate"; where_fail=$((where_fail + 1)); }
  # its json is unchanged by --where
  cmp -s "$work/where/$name.txt.json" "$work/where/$name.plain.txt.json" || { echo "FAIL: trace $name: --where changes the JSON report"; where_fail=$((where_fail + 1)); }
}
where_trace trace-cancel-bad flows/cancel/traces/bad.jsonl flows/cancel/cancel.json
cmp -s "$work/where/trace-cancel-bad.plain.txt" out/trace-cancel-bad.txt || { echo "FAIL: the trace of flows/cancel/traces/bad.jsonl is not the committed report out/trace-cancel-bad.txt"; where_fail=$((where_fail + 1)); }
where_trace trace-cancel-rules-bad flows/cancel/traces/bad.jsonl flows/cancel-rules/cancel-rules.json
grep -q '@spec property cancel_final  flows/cancel/shared.cue:77' "$work/where/trace-cancel-bad.txt" || { echo "FAIL: the trace report does not point the violated property at flows/cancel/shared.cue:77"; where_fail=$((where_fail + 1)); }
# replay with --where: the report of the row, plus @spec lines (and, from an adapter that declares call sites and lines, @code lines). Every run is made three times (the same bytes), and the run without the flag is
# the report with its @spec and @code lines taken out (the line that says which adapter answered is the adapter's own: a golden does not pin it, as the rows loop does not compare it)
where_replay() { # <name> <host: jvm|py> <adapter> <program> <mode> <check> <wanted exit>
  local name="$1" host="$2" adapter="$3" program="$4" mode="$5" check="$6" want="$7" cmd i rc=0 out="$work/where/$1.$2.txt"
  if [[ "$host" == jvm ]]; then cmd="$lines_cmd"; else cmd="$py_cmd"; fi
  "$spectron" replay --adapter "$adapter" --adapter-cmd "$cmd" --spec "$program" --mode "$mode" --check "$check" --where --out "$out" >/dev/null 2>"$work/where/$name.$host.err" || rc=$?
  [[ "$rc" == "$want" ]] || { tail -4 "$work/where/$name.$host.err"; echo "FAIL: $name --where on the $host adapter: exit $rc, wanted $want"; where_fail=$((where_fail + 1)); return; }
  for i in 2 3; do "$spectron" replay --adapter "$adapter" --adapter-cmd "$cmd" --spec "$program" --mode "$mode" --check "$check" --where --out "$work/where/$name.$host.$i.txt" >/dev/null 2>&1 || true
    cmp -s "$out" "$work/where/$name.$host.$i.txt" || { echo "FAIL: $name --where on the $host adapter: run $i gave a different report"; where_fail=$((where_fail + 1)); }; done
  "$spectron" replay --adapter "$adapter" --adapter-cmd "$cmd" --spec "$program" --mode "$mode" --check "$check" --out "$work/where/$name.$host.plain.txt" >/dev/null 2>&1 || true
  sed -e '/^ *@spec /d' -e '/^ *@code /d' "$out" | cmp -s - "$work/where/$name.$host.plain.txt" || { echo "FAIL: $name --where on the $host adapter changes a line it does not annotate"; where_fail=$((where_fail + 1)); }
}
where_replay inter-cancel-v1 jvm cancel-v1 flows/cancel/cancel.json inter flows/cancel/check.json 1
where_replay inter-cancel-v1 py cancel-v1 flows/cancel/cancel.json inter flows/cancel/check.json 1
where_replay inter-cancel-rules-v1 jvm cancel-v1 flows/cancel-rules/cancel-rules.json inter flows/cancel-rules/check.json 1
where_replay seq-signup-v1-v2 jvm signup-v1 flows/signup/v2.json seq flows/signup/check.json 1
for g in inter-cancel-v1 inter-cancel-rules-v1 seq-signup-v1-v2; do
  sed '/^Adapter: /d' "$work/where/$g.jvm.txt" >"$work/where/$g.jvm.golden"
  where_check "$g --where on the JVM adapter" "ts/tests/where/$g.jvm.txt" "$work/where/$g.jvm.golden"
done
# the specification's side is the same whoever answers for the code: the Python adapter's report, less its @code lines and the adapter line, is the JVM adapter's, less the same
cmp -s <(sed -e '/^ *@code /d' -e '/^Adapter: /d' "$work/where/inter-cancel-v1.py.txt") <(sed -e '/^ *@code /d' -e '/^Adapter: /d' "$work/where/inter-cancel-v1.jvm.txt") || { echo "FAIL: inter-cancel-v1 --where: the @spec lines differ between the Python and the JVM adapter"; where_fail=$((where_fail + 1)); }
# the places the code says: the line of the stand-in's write, found in its own source, is where A was parked (and the JVM names its method, the Python adapter its function)
jvm_update="$(grep -n 'repository.update(order.id, OrderStatus.CANCELING)' kotlin/standin-cancel/src/main/kotlin/standin/cancel/Cancel.kt | head -1 | cut -d: -f1)"
py_update="$(grep -n 'self.repository.update(order.id, CANCELING)' adapters/python/standin_cancel/service.py | head -1 | cut -d: -f1)"
[[ -n "$jvm_update" && -n "$py_update" ]] || { echo "FAIL: the stand-ins' write lines are not found"; where_fail=$((where_fail + 1)); }
grep -qF "@code A parked before OrderRepository.update  kotlin/standin-cancel/src/main/kotlin/standin/cancel/Cancel.kt:$jvm_update " "$work/where/inter-cancel-v1.jvm.txt" || { echo "FAIL: inter-cancel-v1 --where on the JVM adapter does not say A was parked at Cancel.kt:$jvm_update"; where_fail=$((where_fail + 1)); }
grep -qF "@code A parked before OrderRepository.update  adapters/python/standin_cancel/service.py:$py_update _persist" "$work/where/inter-cancel-v1.py.txt" || { echo "FAIL: inter-cancel-v1 --where on the Python adapter does not say A was parked at service.py:$py_update"; where_fail=$((where_fail + 1)); }
# both hosts declare lines: A's part after the resume ran the write, and its part before the park did not run what is after it (the lines are a set per part; the Python ones are not byte-pinned, line events vary with the Python version)
covered() { # <report> <label> <file> <line>: the line is inside a range that the @code line gives for that file
  awk -v want="$2" -v file="$3" -v n="$4" 'index($0, "@code " want ": ") { s = substr($0, index($0, want ": ") + length(want) + 2); k = split(s, parts, "; ")
    for (p = 1; p <= k; p++) if (index(parts[p], file " ") == 1) { m = split(substr(parts[p], length(file) + 2), r, ", ")
      for (i = 1; i <= m; i++) { split(r[i], ab, "-"); lo = ab[1] + 0; hi = (ab[2] == "" ? lo : ab[2] + 0); if (n >= lo && n <= hi) f = 1 } } } END { exit f ? 0 : 1 }' "$1"
}
cancel_kt=kotlin/standin-cancel/src/main/kotlin/standin/cancel/Cancel.kt
covered "$work/where/inter-cancel-v1.py.txt" "A ran after resuming" adapters/python/standin_cancel/service.py "$py_update" || { echo "FAIL: inter-cancel-v1 --where on the Python adapter: A's lines after the resume do not include service.py:$py_update"; where_fail=$((where_fail + 1)); }
grep -qF "@code B ran: adapters/python/standin_cancel/service.py " "$work/where/inter-cancel-v1.py.txt" || { echo "FAIL: inter-cancel-v1 --where on the Python adapter: no lines for B"; where_fail=$((where_fail + 1)); }
covered "$work/where/inter-cancel-v1.jvm.txt" "A ran after resuming" "$cancel_kt" "$jvm_update" || { echo "FAIL: inter-cancel-v1 --where on the JVM lines host: A's lines after the resume do not include Cancel.kt:$jvm_update"; where_fail=$((where_fail + 1)); }
if covered "$work/where/inter-cancel-v1.jvm.txt" "A ran to the park" "$cancel_kt" "$jvm_update"; then echo "FAIL: inter-cancel-v1 --where on the JVM lines host: A's lines to the park include Cancel.kt:$jvm_update, the write it was parked before"; where_fail=$((where_fail + 1)); fi
grep -qF "@code B ran: $cancel_kt " "$work/where/inter-cancel-v1.jvm.txt" || { echo "FAIL: inter-cancel-v1 --where on the JVM lines host: no lines for B"; where_fail=$((where_fail + 1)); }
# the plain host still says it has no lines, and its report is the lines run's less its @code lines
"$spectron" replay --adapter cancel-v1 --adapter-cmd "$adapter_cmd" --spec flows/cancel/cancel.json --mode inter --check flows/cancel/check.json --where --out "$work/where/inter-cancel-v1.nolines.txt" >/dev/null 2>&1 || true
grep -qF "@code lines not reported (the adapter does not declare lines)" "$work/where/inter-cancel-v1.nolines.txt" || { echo "FAIL: inter-cancel-v1 --where on the JVM host without the agent does not say it reports no lines"; where_fail=$((where_fail + 1)); }
cmp -s <(grep -v -e '@code ran:' -e '@code A ran' -e '@code B ran' -e '@code lines not reported' -e '^Adapter: ' "$work/where/inter-cancel-v1.nolines.txt") <(grep -v -e '@code ran:' -e '@code A ran' -e '@code B ran' -e '@code lines not reported' -e '^Adapter: ' "$work/where/inter-cancel-v1.jvm.txt") || { echo "FAIL: the JVM host with and without lines differ beyond their lines"; where_fail=$((where_fail + 1)); }
[[ ! -e jacoco.exec && ! -e kotlin/jacoco.exec ]] || { echo "FAIL: the lines host wrote jacoco.exec"; where_fail=$((where_fail + 1)); }
# --html: one page, the same bytes each time, nothing loaded from outside, and the evidence it carries is the report's
mkdir -p "$work/html"
html_check() { # <name> <program> <replay or trace arguments...>
  local name="$1"; shift
  for i in 1 2; do "$spectron" "$@" --where --out "$work/html/$name.$i.txt" --html "$work/html/$name.$i.html" >/dev/null 2>&1 || true; done
  cmp -s "$work/html/$name.1.html" "$work/html/$name.2.html" || { echo "FAIL: $name --html: two runs gave different pages"; where_fail=$((where_fail + 1)); }
  grep -qE '(src|href)="(https?:)?//' "$work/html/$name.1.html" && { echo "FAIL: $name --html loads something from outside the page"; where_fail=$((where_fail + 1)); }
  grep -q 'Content-Security-Policy' "$work/html/$name.1.html" || { echo "FAIL: $name --html has no content security policy"; where_fail=$((where_fail + 1)); }
  sed -n 's/^<script type="application\/json" id="evidence">\(.*\)<\/script>$/\1/p' "$work/html/$name.1.html" | sed 's/<\\\//<\//g' >"$work/html/$name.evidence.json"
  jq -e . "$work/html/$name.evidence.json" >/dev/null || { echo "FAIL: $name --html: the evidence is not JSON"; where_fail=$((where_fail + 1)); }
}
html_check inter-cancel-v1-py replay --adapter cancel-v1 --adapter-cmd "$py_cmd" --spec flows/cancel/cancel.json --mode inter --check flows/cancel/check.json
jq -e --argjson n "$py_update" '([.steps[].id] | contains(["A", "B", "A2"]))
  and ([.steps[] | select(.id == "A2") | .lines[].ranges[] | select(.[0] <= $n and $n <= .[1])] | length > 0)
  and ([.steps[] | select(.id == "A") | .spec[].decisions[] | select(.guard == "isPermanent" and .file == "flows/cancel/cancel.cue" and .line == 14)] | length > 0)
  and ([.files[] | select(.role == "code" and .text != null)] | length > 0) and ([.files[] | select(.path == "flows/cancel/cancel.cue" and .text != null)] | length == 1)' "$work/html/inter-cancel-v1-py.evidence.json" >/dev/null || { echo "FAIL: inter-cancel-v1 --html: the evidence lacks A, B and A2, the write line in A's lines after the resume, or A's isPermanent decision at cancel.cue:14"; where_fail=$((where_fail + 1)); }
html_check trace-cancel-bad trace flows/cancel/traces/bad.jsonl --spec flows/cancel/cancel.json
jq -e '[.steps[].spec[].decisions[] | select(.file == "flows/cancel/shared.cue" and .line == 30)] | length > 0' "$work/html/trace-cancel-bad.evidence.json" >/dev/null || { echo "FAIL: trace-cancel-bad --html: the evidence does not point at flows/cancel/shared.cue:30"; where_fail=$((where_fail + 1)); }
# a run without --html writes no page, and --html does not change the text report beyond --where
cmp -s <(sed -e '/^ *@spec /d' -e '/^ *@code /d' "$work/html/inter-cancel-v1-py.1.txt") <(sed -e '/^ *@spec /d' -e '/^ *@code /d' "$work/where/inter-cancel-v1.py.txt") || { echo "FAIL: --html changes the text report beyond the @spec and @code lines"; where_fail=$((where_fail + 1)); }
((where_fail == 0)) || { echo "FAIL: $where_fail check(s) of --where"; exit 1; }
echo "ok   --where on trace: the violation points at the specification's lines; the report without it is the committed one"
echo "ok   --where on replay: @spec and @code lines pinned on the JVM adapter, grepped on the Python adapter (A parked at service.py:$py_update and, on the JVM lines host, at Cancel.kt:$jvm_update: its part after the resume ran it, its part before did not), the same bytes each time; --html: one page, two runs the same, nothing from outside, the evidence points at cancel.cue:14 and shared.cue:30"
echo
echo "== failing tests: replay --test exports a test that fails on the code it was found on and passes on the fixed code"
exp="$work/export"; mkdir -p "$exp/py" "$exp/jvm"; export_fail=0
export_one() { # <host> <adapter> <program> <mode> <check> <file the adapter names>
  local host="$1" adapter="$2" program="$3" mode="$4" check="$5" file="$6" cmd rc=0
  if [[ "$host" == jvm ]]; then cmd="$adapter_cmd"; else cmd="$py_cmd"; fi
  "$spectron" replay --adapter "$adapter" --adapter-cmd "$cmd" --spec "$program" --mode "$mode" --check "$check" --test "$exp/$host/$file" --out "$exp/$host/$file.txt" >/dev/null 2>"$exp/$host/$file.err" || rc=$?
  [[ "$rc" == 1 ]] || { tail -3 "$exp/$host/$file.err"; echo "FAIL: $adapter $mode --test: exit $rc, wanted 1"; export_fail=$((export_fail + 1)); return; }
  grep -qF "wrote a failing test to $exp/$host/$file (the adapter names it $file)" "$exp/$host/$file.err" || { echo "FAIL: $adapter $mode --test: the adapter does not name its test $file"; export_fail=$((export_fail + 1)); }
  "$spectron" replay --adapter "$adapter" --adapter-cmd "$cmd" --spec "$program" --mode "$mode" --check "$check" --out "$exp/$host/$file.plain.txt" >/dev/null 2>&1 || true
  cmp -s "$exp/$host/$file.txt" "$exp/$host/$file.plain.txt" || { echo "FAIL: $adapter $mode: --test changes the report"; export_fail=$((export_fail + 1)); }
  cmp -s "$exp/$host/$file" "ts/tests/export/$file" || { diff "ts/tests/export/$file" "$exp/$host/$file" | head -8; echo "FAIL: the exported $file differs from ts/tests/export/$file"; export_fail=$((export_fail + 1)); }
}
export_one py  cancel-v1     flows/cancel/cancel.json inter flows/cancel/check.json test_spectron_cancel_v1_inter.py
export_one jvm cancel-v1     flows/cancel/cancel.json inter flows/cancel/check.json SpectronCancelV1InterTest.kt
export_one jvm signup-v1     flows/signup/v2.json     seq   flows/signup/check.json SpectronSignupV1SeqTest.kt
export_one jvm signup-fixed2 flows/signup/v2.json     fault flows/signup/check.json SpectronSignupFixed2FaultTest.kt
# the same scenario gives the same bytes
"$spectron" replay --adapter cancel-v1 --adapter-cmd "$py_cmd" --spec flows/cancel/cancel.json --mode inter --check flows/cancel/check.json --test "$exp/py/again.py" >/dev/null 2>&1 || true
cmp -s "$exp/py/again.py" "$exp/py/test_spectron_cancel_v1_inter.py" || { echo "FAIL: two exports of one difference are not the same bytes"; export_fail=$((export_fail + 1)); }
# the Python test, as found: it fails by assertion (a failure, not an error: it found a difference, it did not break); on the fixed build it passes
PYTHONPATH=adapters/python python3 -B "$exp/py/test_spectron_cancel_v1_inter.py" >"$exp/py/found.log" 2>&1 && { echo "FAIL: the exported Python test passes on the code it was found on"; export_fail=$((export_fail + 1)); }
grep -q '^FAILED (failures=1)$' "$exp/py/found.log" || { tail -8 "$exp/py/found.log"; echo "FAIL: the exported Python test does not fail by assertion on the code it was found on"; export_fail=$((export_fail + 1)); }
SPECTRON_TEST_ADAPTERS="cancel-v1=cancel-fixed" PYTHONPATH=adapters/python python3 -B "$exp/py/test_spectron_cancel_v1_inter.py" >"$exp/py/fixed.log" 2>&1 || { tail -8 "$exp/py/fixed.log"; echo "FAIL: the exported Python test fails on the fixed build"; export_fail=$((export_fail + 1)); }
grep -q '^OK$' "$exp/py/fixed.log" || { tail -8 "$exp/py/fixed.log"; echo "FAIL: the exported Python test does not pass on the fixed build"; export_fail=$((export_fail + 1)); }
# the JVM tests: compiled once, run as found and on the builds that fix the code (one more Gradle start)
(cd kotlin && ./gradlew --max-workers=2 --console=plain -Pspectron.exported="$exp/jvm" -Pspectron.exported.builds="cancel-v1=cancel-fixed,signup-v1=signup-fixed,signup-fixed2=signup-fixed4" :adapter-jvm:exportedAsFound :adapter-jvm:exportedFixed) >"$exp/gradle.log" 2>&1 \
  || { grep -E '^e: |FAILED|BUILD|What went wrong' -A2 "$exp/gradle.log" | head -20; echo "FAIL: the exported JVM tests did not compile or run"; export_fail=$((export_fail + 1)); }
for c in SpectronCancelV1InterTest SpectronSignupV1SeqTest SpectronSignupFixed2FaultTest; do
  as_found="kotlin/adapter-jvm/build/exported/exportedAsFound/TEST-spectron.exported.$c.xml"; fixed="kotlin/adapter-jvm/build/exported/exportedFixed/TEST-spectron.exported.$c.xml"
  grep -q '<testsuite [^>]*tests="1"[^>]*failures="1"[^>]*errors="0"' "$as_found" 2>/dev/null || { echo "FAIL: $c does not fail by assertion on the code it was found on"; head -c 600 "$as_found" 2>/dev/null; export_fail=$((export_fail + 1)); }
  grep -q '<testsuite [^>]*tests="1"[^>]*skipped="0"[^>]*failures="0"[^>]*errors="0"' "$fixed" 2>/dev/null || { echo "FAIL: $c does not pass on the fixed build"; head -c 600 "$fixed" 2>/dev/null; export_fail=$((export_fail + 1)); }
done
# a row that conforms writes nothing
rc=0; "$spectron" replay --adapter cancel-fixed --adapter-cmd "$py_cmd" --spec flows/cancel/cancel.json --mode inter --check flows/cancel/check.json --test "$exp/none.py" >/dev/null 2>"$exp/none.err" || rc=$?
{ [[ "$rc" == 0 && -f "$exp/none.py" && ! -s "$exp/none.py" ]] && grep -qF "the code conforms" "$exp/none.err"; } || { echo "FAIL: a conforming row: exit $rc, the file is not empty or stderr does not say the code conforms"; export_fail=$((export_fail + 1)); }
((export_fail == 0)) || { echo "FAIL: $export_fail check(s) of --test"; exit 1; }
echo "ok   replay --test: 4 tests exported (inter on both hosts, seq and fault on the JVM), each fails on the code it was found on and passes on the fixed build"
echo "== 4. the table"
row_total="$(printf '%s\n' "${table[@]}" | wc -l | tr -d ' ')"
printf '%-30s | %-22s | %s | %s | %s | %s\n' "row" "expected" "got" "seconds (JVM)" "seconds (binary, JVM adapter)" "seconds (binary, Python adapter)"
printf '%s\n' "${table[@]}"
echo "spec, trace and oracle rows, which both implementations ran: the JVM kernel $sum_jvm s, the binary $sum_bin s"
echo "$inter_rows inter rows, in process on the JVM and through the adapter protocol on the binary: $sum_ijvm s and $sum_ibin s; the heaviest, $heavy_iname: $heavy_ijvm s and $heavy_ibin s"
echo "$py_rows rows through the Python adapter (python3 $py_version): $sum_py s, the same rows through the JVM adapter: $sum_pyjvm s"
echo "seq and fault rows, in process on the JVM and through the adapter protocol on the binary (each is its own start of the JVM): $sum_rjvm s and $sum_rbin s; the heaviest, $heavy_name: $heavy_rjvm s and $heavy_rbin s, $(jq -n --argjson a "$heavy_rjvm" --argjson b "$heavy_rbin" '($b / $a * 100 | round) / 100')x"
jq -en --argjson a "$heavy_rjvm" --argjson b "$heavy_rbin" '$b <= $a * 1.5' >/dev/null || echo "note: the heaviest row through the adapter protocol takes more than 1.5x the in-process replay (the run was not alone on the machine, or the batch is too small)"
echo
echo "== the binary: size, start, and the heaviest spec row against the JVM kernel's"
measure() { # <label> <command...>: wall seconds and peak resident memory of one run
  local label="$1" f="$work/measure.txt" m0 m1 rss; shift
  m0="$(now)"
  if [[ "$(uname)" == Darwin ]]; then /usr/bin/time -l "$@" >/dev/null 2>"$f" || true; rss="$(awk '/maximum resident set size/ { print int($1 / 1048576) }' "$f")"
  else /usr/bin/time -v "$@" >/dev/null 2>"$f" || true; rss="$(awk -F: '/Maximum resident set size/ { print int($2 / 1024) }' "$f")"; fi
  m1="$(now)"
  printf '%-34s %6s s   peak memory %5s MB\n' "$label" "$(since "$m0" "$m1" 1)" "$rss"
}
starts=()
for i in 1 2 3 4 5; do m0="$(now)"; "$spectron" spec flows/cancel/cancel.json >/dev/null 2>&1; starts+=("$(since "$m0" "$(now)" 2)"); done
echo "binary: $((bin_bytes / 1048576)) MB; cold start (spec-cancel, 27 worlds), median of 5: $(printf '%s\n' "${starts[@]}" | sort -n | sed -n 3p) s"
heavy="flows/signup/v2.json"   # the largest exploration of the spec rows: 382275 worlds
measure "JVM kernel, spec of $heavy" "$java" -cp "$CP" spectron.kernel.MainKt spec "$heavy"
measure "binary, spec of $heavy" "$spectron" spec "$heavy"
echo
echo "== counts per replay row"
printf '%s\n' "${counts[@]}"
echo
if ((failed)); then echo "FAIL: $failed row(s) do not match"; exit 1; fi
echo "unit tests: $unit_tests of the Kotlin modules, $ts_tests of the binary (TypeScript)"
echo "wall time (build, tests, rows): $(since "$t_inner" "$(now)" 0) s"
echo "ok: every one of the $row_total rows matches"
