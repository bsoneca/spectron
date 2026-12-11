#!/usr/bin/env bash
# Every check of spectron; exit 0 only when every row of the flows' check.cue files holds, with its key content.
#   1. the programs and the checks satisfy the schema; every #Flow's chart satisfies pronto's machine schema, and what the schema must refuse is refused (schema/testdata);
#      the committed exports (programs and flows/<flow>/check.json) are what the `cue` commands of flows/README.md export
#      (this step only CHECKS that: it never overwrites them);
#   2. every module's unit tests, built and run once;
#   3. every row (checks 1, 2 sequential, 2 interleaved, 2 faults, 3, gaps, oracle), its report in out/<row>.txt, timed and asserted;
#   4. the table `row | expected | got | seconds`.
# One Gradle start builds the tests and the run classpath; every row is then a `java -cp`. Run from anywhere.
# Needs: cue v0.18.0 exactly (the first run fetches the pinned pronto release from the CUE registry), deno 2.9.7 exactly (`deno` on PATH, or DENO=<the binary>; the first run fetches
# pronto's and omnishell's released sources by tag, and a few npm packages, into Deno's cache), jq, a JDK 21 (JAVA_HOME, or `java` on PATH), nothing else (jq also does the timing and the rows' regular expressions).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"

now() { jq -n 'now * 1000 | floor / 1000'; }
since() { jq -n --argjson a "$1" --argjson b "$2" --argjson d "$3" '($b - $a) * pow(10; $d) | round / pow(10; $d)'; }

work="$(mktemp -d "${TMPDIR:-/tmp}/spectron-run.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# ---- 1
echo "== 1. programs and checks satisfy the schema; committed exports are what cue exports"
# the committed JSON is byte-compared with an export, and the export's key order is a property of the CUE evaluator
cue_wanted="v0.18.0"
[[ "$(cue version | sed -n 1p)" == "cue version $cue_wanted" ]] || { echo "FAIL: cue $cue_wanted is required (the committed exports were made with it); got: $(cue version | sed -n 1p)"; exit 1; }
# Deno runs pronto's released runtime (deno/oracle.ts): the version pronto pins (its .mise.toml), and the tags deno/deno.json imports are the versions the CUE pins resolve
deno_wanted="2.9.7"; deno="${DENO:-deno}"
[[ "$("$deno" --version 2>/dev/null | sed -n 1p | cut -d' ' -f2)" == "$deno_wanted" ]] || { echo "FAIL: deno $deno_wanted is required (pronto's pin; DENO=<binary> names another place); got: $("$deno" --version 2>&1 | sed -n 1p)"; exit 1; }
echo "ok   deno $deno_wanted"
export DENO="$deno"   # the kernel starts its rules sidecar with it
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
    [[ -e "$json" && "$(basename "$json")" != check.json ]] || continue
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
# the tags of deno/deno.json are the releases the CUE pins resolve: pronto's from this module, omnishell's from the pronto release's own module
pronto_tag="$(cue export cue.mod/module.cue -e 'deps."github.com/bonisoft3/pronto@v1".v' --out text)"
if [[ -n "${CUE_CACHE_DIR:-}" ]]; then cue_cache="$CUE_CACHE_DIR"; elif [[ "$(uname)" == Darwin ]]; then cue_cache="$HOME/Library/Caches/cue"; else cue_cache="${XDG_CACHE_HOME:-$HOME/.cache}/cue"; fi
pronto_mod="$cue_cache/mod/extract/github.com/bonisoft3/pronto@$pronto_tag/cue.mod/module.cue"
[[ -f "$pronto_mod" ]] || { echo "FAIL: the pronto release $pronto_tag is not in the CUE cache ($pronto_mod)"; exit 1; }
omnishell_tag="$(cue export "$pronto_mod" -e 'deps."github.com/bonisoft3/omnishell@v0".v' --out text)"
for pair in "pronto/|bonisoft3/pronto|$pronto_tag" "omnishell/|bonisoft3/omnishell|$omnishell_tag"; do
  IFS='|' read -r key repo tag <<<"$pair"
  want="https://raw.githubusercontent.com/$repo/$tag/"
  got="$(jq -r --arg k "$key" '.imports[$k] // empty' deno/deno.json)"
  [[ -n "$tag" && "$got" == "$want" ]] || { echo "FAIL: deno/deno.json imports $key as '$got', and the CUE pins resolve $repo to $tag ('$want')"; exit 1; }
done
echo "ok   deno/deno.json imports pronto $pronto_tag and omnishell $omnishell_tag, the releases the CUE pins resolve"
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
  "bad-flow-read-within|flowbase.checks.readWithinIsAField.0: undefined field: nosuch"
  "bad-flow-read-match|flowbase.checks.readMatchAreFields.0.0: undefined field: nosuch"
  "bad-flow-read-match-own|flowbase.checks.readMatchAreFields.0.1: undefined field: nosuch"
  "bad-flow-read-state|flowbase.checks.readStatesExist.0: undefined field: nosuch"
  "bad-flow-property|flowbase.checks.propertyMachinesExist.0.0: undefined field: nosuch"
  "bad-rule-both|rbase.guards.isBig.spec: field not allowed"
  "bad-rule-neither|rbase.guards.isBig: incomplete value"
  "bad-rule-no-file|rbase.checks.ruleGuardsNeedARulesFile.0: cannot reference optional field: rules"
  "bad-rule-unused-file|rbase.checks.rulesFileHasARuleGuard.0: incompatible list lengths (0 and 1)"
  "bad-rule-field|rbase.checks.ruleFieldsAreContextFields.0: undefined field: nosuch"
  "bad-rule-event|rbase.checks.ruleEventReadsAreCarried.0: undefined field: nosuch"
  "bad-rule-file-name|rbase.rules: invalid value \"rules.txt\" (out of bound"
  "bad-rule-name-invariant|rbase.guards.isBig.rule: conflicting values \"isBig\" and \"invariant\""
  "bad-rule-name-project|rbase.guards.isBig.rule: conflicting values \"isBig\" and \"project\""
)
cue vet -c schema/program.cue schema/flow.cue schema/testdata/base.cue; echo "ok   schema/testdata/base.cue (the valid base of the cases below)"
cue vet -c schema/program.cue schema/flow.cue schema/testdata/flowbase.cue; echo "ok   schema/testdata/flowbase.cue (the valid base of the bad-flow-* cases)"
cue vet -c schema/program.cue schema/flow.cue schema/testdata/rulesbase.cue; echo "ok   schema/testdata/rulesbase.cue (the valid base of the bad-rule-* cases)"
for n in "${negatives[@]}"; do
  case="${n%%|*}"; want="${n#*|}"; tbase=base; [[ "$case" == bad-flow-* ]] && tbase=flowbase; [[ "$case" == bad-rule-* ]] && tbase=rulesbase
  if out="$(cue vet -c schema/program.cue schema/flow.cue "schema/testdata/$tbase.cue" "schema/testdata/$case.cue" 2>&1)"; then echo "FAIL: schema/testdata/$case.cue passed: the schema accepts what it must refuse"; exit 1; fi
  grep -qF -- "$want" <<<"$out" || { echo "FAIL: schema/testdata/$case.cue was refused, but not with: $want"; echo "$out" | head -5; exit 1; }
  echo "ok   schema/testdata/$case.cue is refused ($want)"
done
if out="$(cue export schema/program.cue schema/flow.cue schema/testdata/base.cue schema/testdata/bad-lowered.cue -e lowered --out json 2>&1)"; then echo "FAIL: schema/testdata/bad-lowered.cue was exported: lowering must refuse what vet refuses"; exit 1; fi
grep -qF -- "undefined field: nosuch" <<<"$out" || { echo "FAIL: schema/testdata/bad-lowered.cue was refused, but not for the missing start state"; echo "$out" | head -5; exit 1; }
echo "ok   schema/testdata/bad-lowered.cue: an export is refused too"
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
echo "== 2. unit tests of every module, and the run classpath (one Gradle start)"
(cd kotlin && ./gradlew --max-workers=2 --console=plain cleanTest test printClasspath 2>&1 | tee "$work/gradle.log" | grep -E "PASSED|FAILED|BUILD|tests completed" || true)
grep -q "^BUILD SUCCESSFUL" "$work/gradle.log" || { echo "FAIL: gradle build or tests"; exit 1; }
# the tests that ran on this run (cleanTest forces them): the count is the XML reports' own
unit_tests="$(cat kotlin/*/build/test-results/test/*.xml | grep -o '<testsuite [^>]*tests="[0-9]*"' | sed 's/.*tests="\([0-9]*\)"/\1/' | paste -sd+ - | bc)"
echo "unit tests run: $unit_tests"
CP="$(grep '^CLASSPATH=' "$work/gradle.log" | sed 's/^CLASSPATH=//')"
if [[ -n "${JAVA_HOME:-}" ]]; then java="$JAVA_HOME/bin/java"; else java="$(command -v java)"; fi
mkdir -p out
# oracle_deno <table> <program.json> <report>: pronto's released runtime asked the questions of the table (deno/oracle.ts), with the narrowest permissions:
# the sources are fetched from the two release tags (and checked against deno.lock), SES reads its own LOCKDOWN_* settings, and the process
# reads the table, the program and the rules files the program names, and writes the one report file
oracle_deno() {
  local read="$1,$2" rules
  rules="$(jq -r '[.machines[].rules // empty] | join(",")' "$2")"   # the rules files of a program whose guards are rules
  [[ -z "$rules" ]] || read+=",$rules"
  "$deno" run --frozen --config deno/deno.json --allow-import=raw.githubusercontent.com --allow-env='LOCKDOWN_*' \
    --allow-read="$read" --allow-write="$3" deno/oracle.ts --program "$2" --table "$1" --out "$3"
}
# oracle_row <program.json> --out <report>: the kernel's table of the program's single-instance arrows, then oracle_deno
oracle_row() {
  local program="$1" report="$3" table
  table="$(mktemp "$work/table.XXXXXX")"
  "$java" -cp "$CP" spectron.kernel.MainKt table "$program" --out "$table" >/dev/null || return 2
  oracle_deno "$table" "$program" "$report"
}
echo
echo "== oracle self-test: what is not the kernel's table of the program is refused, and each kind of difference is reported"
"$java" -cp "$CP" spectron.kernel.MainKt table flows/cancel/cancel.json --out "$work/cancel.table.jsonl" >/dev/null
# oracle_expect <name> <wanted exit> <wanted text in the report or the error> <jq filter over the table's lines, slurped>
oracle_expect() {
  local name="$1" want="$2" text="$3" filter="$4" code=0
  jq -c --slurp "$filter" "$work/cancel.table.jsonl" >"$work/$name.jsonl"
  oracle_deno "$work/$name.jsonl" flows/cancel/cancel.json "$work/$name.txt" >/dev/null 2>"$work/$name.err" || code=$?
  if [[ "$code" == "$want" ]] && grep -qF -- "$text" "$work/$name.txt" "$work/$name.err" 2>/dev/null; then echo "ok   $name: exit $code, $text"
  else echo "FAIL: $name: exit $code, wanted $want with: $text"; cat "$work/$name.txt" 2>/dev/null; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/$name.err" | tail -5; exit 1; fi
}
oracle_expect tampered-target 1 "Verdict: DIFFER (1 of 360)" '.[0], (.[1:] | to_entries[] | if .key == 0 then (.value | .result.target = "error") else .value end)'
oracle_expect tampered-line 1 "x order/pending {id=1, shipped_at=-} now=0, cancel {permanent=false, canceled_at=-}: kernel error {id=1, shipped_at=-}, pronto canceling {id=1, shipped_at=-}" '.[0], (.[1:] | to_entries[] | if .key == 0 then (.value | .result.target = "error") else .value end)'
oracle_expect refused-to-applied 1 "Verdict: DIFFER (1 of 360)" '.[0], (.[1:] | (map(.result == "refused" and .state == "canceling" and .event == "cancel") | index(true)) as $i | to_entries[] | if .key == $i then (.value | .result = {target: .state, fields: .fields} | .reason = "") else .value end)'
oracle_expect changed-field 1 "Verdict: DIFFER (1 of 360)" '.[0], (.[1:] | to_entries[] | if .key == 0 then (.value | .result.fields.id = 2) else .value end)'
oracle_expect header-only 2 "questions are missing from the table" '.[0]'
oracle_expect truncated 2 "questions are missing from the table" '.[0], (.[1:][] | select(.state != "shipped"))'
oracle_expect forged-skip 2 "the pairs not comparable differ" '.[0], {kind: "skip", machine: "order", state: "pending", event: "cancel", why: ["reads"]}, (.[1:][] | select(.state != "pending" or .event != "cancel"))'
oracle_expect other-program 2 "the table is of" '.[0] | .program = "signup"'
oracle_expect bad-reason 2 "for another reason" '.[0], (.[1:] | (map(.result == "refused" and .state == "canceling" and .event == "cancel") | index(true)) as $i | to_entries[] | if .key == $i then (.value | .reason = "bad command") else .value end)'
echo "== oracle self-test: rule names cannot collide"
"$deno" run --frozen --config deno/deno.json --allow-import=raw.githubusercontent.com --allow-env='LOCKDOWN_*' deno/collision.ts 2>/dev/null || { echo "FAIL: two rules of one machine share a name"; exit 1; }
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
  else echo "FAIL: rules $file: exit $code, wanted 2 with: $guard, $why"; grep -v -e '^SES ' -e '^  Removing' -e '^  Tolerating' "$work/$file.err" | tail -5; exit 1; fi
done
# a kernel that sees no rules does not start deno at all: the data flow's spec row, with a deno that cannot run
code=0; DENO=/nonexistent/deno SPECTRON_RULES_TAG="spectron-selftest-$$-data" "$java" -cp "$CP" spectron.kernel.MainKt spec flows/cancel/cancel.json >/dev/null 2>&1 || code=$?
[[ "$code" == 0 ]] || { echo "FAIL: a flow with no rules needed deno (exit $code)"; exit 1; }
echo "ok   a flow with no rules does not start deno"
echo
echo "== 3. every row of the verdict table"
table=(); counts=(); failed=0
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
    table+=("$(printf '%-30s | %-22s | %s | %s' "$name" "$expected" "$got" "$secs")")
    echo "   ${table[${#table[@]}-1]}"
  done
done
echo
echo "== the cancel flow written with rules is the data flow's twin: the same verdicts, the same counts"
# every row of flows/cancel-rules has a twin in flows/cancel (the same name without "-rules") and every row of flows/cancel has one here, but its two suspend rows (the same code behind another door).
# The row's check, adapter, exit status and report lines it must contain are the twin's, and its report is the twin's byte for byte once the flow's name is taken out
# (the spec row's one line about the guards, and the gaps row's comparison mutants, which a rule has none of, are the differences; the gaps row's counts are compared with those mutants taken out).
twin_norm() { sed -e 's/cancel-rules/cancel/g' -e 's/cancel_rules/cancel/g' "$1"; }
twin_fail=0
for name in $(jq -r '.expect | keys_unsorted[]' flows/cancel-rules/check.json); do
  twin="${name/cancel-rules/cancel}"
  mine="$(jq -c --arg n "$name" '.expect[$n] | {check, adapter, all, exit, args, contains: (if .check == "gaps" then null else .contains end), matches: (if .check == "gaps" then null else .matches end)} | tojson | gsub("cancel-rules|cancel_rules"; "cancel")' flows/cancel-rules/check.json)"
  theirs="$(jq -c --arg n "$twin" '.expect[$n] | {check, adapter, all, exit, args, contains: (if .check == "gaps" then null else .contains end), matches: (if .check == "gaps" then null else .matches end)} | tojson' flows/cancel/check.json)"
  if [[ "$mine" != "$theirs" ]]; then echo "FAIL: $name is not the twin of $twin: $mine / $theirs"; twin_fail=$((twin_fail + 1)); continue; fi
  case "$name" in
    spec-*) a="$(twin_norm "out/$name.txt" | grep -v '^Guards: ')"; b="$(grep -v '^Guards: ' "out/$twin.txt")" ;;
    gaps-*)
      a="$(twin_norm "out/$name.txt" | grep -v -e 'flip-cmp' -e '^rows, cheapest first' -e '^specification mutants:' -e '^mutations that do not apply')"; b="$(grep -v -e 'flip-cmp' -e '^rows, cheapest first' -e '^specification mutants:' -e '^mutations that do not apply' "out/$twin.txt")"
      # the counts: the data side's, less its comparison mutants (killed, killed without the code, surviving), are the rules side's; the report says once why the comparison mutants are missing
      count_re='s/^specification mutants: \([0-9]*\); killed without the code (checks 1 and 3): \([0-9]*\); killed: \([0-9]*\); surviving: \([0-9]*\)$/\1 \2 \3 \4/p'
      read -r dn dw dk ds < <(sed -n "$count_re" "out/$twin.txt"); read -r rn rw rk rs < <(sed -n "$count_re" "out/$name.txt")
      ck="$(grep -c '^  flip-cmp .* | ' "out/$twin.txt" || true)"; cw="$(grep -c '^  flip-cmp .* | \(spec\|trace\)-' "out/$twin.txt" || true)"; cs="$(grep -c '^  flip-cmp [^|]*$' "out/$twin.txt" || true)"
      if [[ "$((dn - ck - cs)) $((dw - cw)) $((dk - ck)) $((ds - cs))" != "$rn $rw $rk $rs" ]]; then echo "FAIL: the mutant counts of $name ($rn/$rw/$rk/$rs: mutants, killed without the code, killed, surviving) are not $twin's ($dn/$dw/$dk/$ds) less its $((ck + cs)) comparison mutants"; twin_fail=$((twin_fail + 1)); continue; fi
      grep -qF 'comparison mutants (flip-cmp) cannot be made for rule guards' "out/$name.txt" || { echo "FAIL: $name does not say that comparison mutants cannot be made for rule guards"; twin_fail=$((twin_fail + 1)); continue; } ;;
    *) a="$(twin_norm "out/$name.txt")"; b="$(cat "out/$twin.txt")" ;;
  esac
  if [[ "$a" == "$b" ]]; then echo "ok   $name = $twin"; else echo "FAIL: the report of $name differs from $twin's:"; diff <(echo "$a") <(echo "$b") | head -10; twin_fail=$((twin_fail + 1)); fi
done
# and the other way: every row of the data flow has a rules twin, but the two suspend rows (the same code behind another door), named here
for name in $(jq -r '.expect | keys_unsorted[]' flows/cancel/check.json); do
  case "$name" in *-suspend) continue ;; esac
  jq -e --arg n "${name/cancel/cancel-rules}" '.expect | has($n)' flows/cancel-rules/check.json >/dev/null || { echo "FAIL: $name has no twin ${name/cancel/cancel-rules} in flows/cancel-rules"; twin_fail=$((twin_fail + 1)); }
done
failed=$((failed + twin_fail))
echo
echo "== 4. the table"
printf '%-30s | %-22s | %s | %s\n' "row" "expected" "got" "seconds"
printf '%s\n' "${table[@]}"
echo
echo "== counts per replay row"
printf '%s\n' "${counts[@]}"
echo
if ((failed)); then echo "FAIL: $failed row(s) do not match"; exit 1; fi
echo "wall time (build, tests, rows): $(since "$t_inner" "$(now)" 0) s"
echo "ok: every row matches"
