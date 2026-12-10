#!/usr/bin/env bash
# Every check of spectron; exit 0 only when every row of the flows' check.cue files holds, with its key content.
#   1. the programs and the checks satisfy the schema; every #Flow's chart satisfies pronto's machine schema, and what the schema must refuse is refused (schema/testdata);
#      the committed exports (programs and flows/<flow>/check.json) are what the `cue` commands of flows/README.md export
#      (this step only CHECKS that: it never overwrites them);
#   2. every module's unit tests, built and run once;
#   3. every row (checks 1, 2 sequential, 2 interleaved, 2 faults, 3, gaps), its report in out/<row>.txt, timed and asserted;
#   4. the table `row | expected | got | seconds`.
# One Gradle start builds the tests and the run classpath; every row is then a `java -cp`. Run from anywhere.
# Needs: cue v0.18.0 exactly (the first run fetches the pinned pronto release from the CUE registry), jq, a JDK 21 (JAVA_HOME, or `java` on PATH), nothing else (jq also does the timing and the rows' regular expressions).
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
# the flows: every folder of flows/ with a check.cue
flows=(); for d in flows/*/; do [[ -f "$d/check.cue" ]] && flows+=("$(basename "$d")"); done
# every program is generated. In a flow's folder:
#   - a source is a `<name>.cue` that holds `flow: #Flow & {...}`; it lowers to `<name>.json`. Its `// with: <file>.cue` lines name files it is unified with (what several sources share);
#   - a patch is a `<name>.patch.cue` whose first line, `// patches: <source>.cue`, names the source it changes; it lowers to `<name>.json`.
# `discover <root>` prints one line per program, `<json>|<the files that lower to it>`, and fails for a program with no source (a JSON nothing generates)
# and for a file that mentions `#Flow` and is neither a source, a patch nor a shared file (what it holds would go unchecked).
discover() {
  local root="$1" src dir name target w shared=" " json
  local -a files=() recorded=()
  for src in "$root"/flows/*/*.cue; do
    [[ -e "$src" ]] || continue
    name="$(basename "$src")"; [[ "$name" == check*.cue || "$name" == *.patch.cue ]] && continue
    grep -Eq '^flow:[[:space:]]*#Flow[[:space:]]*&' "$src" || continue
    for w in $(sed -n 's|^//[[:space:]]*with:[[:space:]]*\([A-Za-z0-9_.-]*\.cue\)[[:space:]]*$|\1|p' "$src"); do shared+="$(dirname "$src")/$w "; done
  done
  for src in "$root"/flows/*/*.cue; do
    [[ -e "$src" ]] || continue
    dir="$(dirname "$src")"; name="$(basename "$src")"
    [[ "$name" == check*.cue ]] && continue
    if [[ "$name" == *.patch.cue ]]; then
      target="$(sed -n '1s|^//[[:space:]]*patches:[[:space:]]*\([A-Za-z0-9_.-]*\.cue\)[[:space:]]*$|\1|p' "$src")"
      if [[ -z "$target" || ! -f "$dir/$target" ]] || ! grep -Eq '^flow:[[:space:]]*#Flow[[:space:]]*&' "$dir/$target"; then echo "FAIL: $src must start with '// patches: <source>.cue', naming a source in its folder" >&2; return 1; fi
      files=(); for w in $(sed -n 's|^//[[:space:]]*with:[[:space:]]*\([A-Za-z0-9_.-]*\.cue\)[[:space:]]*$|\1|p' "$dir/$target"); do files+=("$dir/$w"); done
      files+=("$dir/$target" "$src"); json="$dir/${name%.patch.cue}.json"
    elif grep -Eq '^flow:[[:space:]]*#Flow[[:space:]]*&' "$src"; then
      files=(); for w in $(sed -n 's|^//[[:space:]]*with:[[:space:]]*\([A-Za-z0-9_.-]*\.cue\)[[:space:]]*$|\1|p' "$src"); do
        [[ -f "$dir/$w" ]] || { echo "FAIL: $src names $w in a '// with:' line, and it is not in its folder" >&2; return 1; }
        files+=("$dir/$w")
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
)
cue vet -c schema/program.cue schema/flow.cue schema/testdata/base.cue; echo "ok   schema/testdata/base.cue (the valid base of the cases below)"
cue vet -c schema/program.cue schema/flow.cue schema/testdata/flowbase.cue; echo "ok   schema/testdata/flowbase.cue (the valid base of the bad-flow-* cases)"
for n in "${negatives[@]}"; do
  case="${n%%|*}"; want="${n#*|}"; tbase=base; [[ "$case" == bad-flow-* ]] && tbase=flowbase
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
(cd kotlin && ./gradlew --max-workers=2 --console=plain test printClasspath 2>&1 | tee "$work/gradle.log" | grep -E "PASSED|FAILED|BUILD|tests completed" || true)
grep -q "^BUILD SUCCESSFUL" "$work/gradle.log" || { echo "FAIL: gradle build or tests"; exit 1; }
CP="$(grep '^CLASSPATH=' "$work/gradle.log" | sed 's/^CLASSPATH=//')"
if [[ -n "${JAVA_HOME:-}" ]]; then java="$JAVA_HOME/bin/java"; else java="$(command -v java)"; fi
mkdir -p out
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
    esac
    while IFS= read -r a; do [[ -z "$a" ]] || cmd+=("$a"); done < <(jq -r '.args[]?' <<<"$row")   # the row's own args, verbatim
    rm -f "$out" "$out.json"   # a row never passes on a stale committed report
    t0="$(now)"; code=0
    "${cmd[@]}" "${args[@]}" >/dev/null || code=$?
    t1="$(now)"
    secs="$(since "$t0" "$t1" 1)"
    problems=()
    [[ "$code" == "$want" ]] || problems+=("exit $code, wanted $want")
    while IFS= read -r s; do [[ -z "$s" ]] || grep -qF -- "$s" "$out" || problems+=("report lacks: $s"); done < <(jq -r '.contains[]?' <<<"$row")
    while IFS= read -r re; do [[ -z "$re" ]] || jq -e -Rs --arg re "$re" 'test($re; "p")' "$out" >/dev/null || problems+=("report does not match: $re"); done < <(jq -r '.matches[]?' <<<"$row")
    if [[ "$check" == inter || "$check" == seq || "$check" == fault || "$check" == gaps ]]; then
      # the scheduler is deterministic: the same row twice more gives the same report (gaps rows too: they run replay rows on mutants)
      for i in 2 3; do
        "${cmd[@]}" --out "$work/$name.$i.txt" >/dev/null || true
        cmp -s "$out" "$work/$name.$i.txt" || problems+=("run $i of the row gave a different report")
      done
      [[ "$check" == gaps ]] || counts+=("$name: $(grep -m1 '^product states visited' "$out")")
    fi
    case "$check:$want" in
      spec:*) expected="verdicts as asserted" ;;
      seq:0 | inter:0 | fault:0) expected="conforms" ;;
      seq:1 | inter:1 | fault:1) expected="differs" ;;
      gaps:0) expected="survivors as pinned" ;;
      gaps:1) expected="new or closed gap" ;;
      trace:0) expected="no violation" ;;
      trace:1) expected="VIOLATION" ;;
    esac
    if ((${#problems[@]})); then got="MISMATCH: ${problems[*]}"; failed=$((failed + 1)); else got="$expected, key content ok"; fi
    table+=("$(printf '%-30s | %-22s | %s | %s' "$name" "$expected" "$got" "$secs")")
    echo "   ${table[${#table[@]}-1]}"
  done
done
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
