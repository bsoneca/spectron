#!/usr/bin/env bash
# Every check of spectron; exit 0 only when every row of the flows' check.cue files holds, with its key content.
#   1. the programs and the checks satisfy the schema; cancel's chart satisfies pronto's machine schema (and a chart that does not is refused);
#      the committed exports (programs and flows/<flow>/check.json) are what the `cue` commands of flows/README.md export
#      (this step only CHECKS that: it never overwrites them);
#   2. every module's unit tests, built and run once;
#   3. every row (checks 1, 2 sequential, 2 interleaved, 2 faults, 3, gaps), its report in out/<row>.txt, timed and asserted;
#   4. the table `row | expected | got | seconds`.
# One Gradle start builds the tests and the run classpath; every row is then a `java -cp`. Run from anywhere.
# Needs: cue >= 0.18.0 (the first run fetches the pinned pronto release from the CUE registry), jq, a JDK 21 (JAVA_HOME, or `java` on PATH), nothing else (jq also does the timing and the rows' regular expressions).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"

now() { jq -n 'now * 1000 | floor / 1000'; }
since() { jq -n --argjson a "$1" --argjson b "$2" --argjson d "$3" '($b - $a) * pow(10; $d) | round / pow(10; $d)'; }

work="$(mktemp -d "${TMPDIR:-/tmp}/spectron-run.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# ---- 1
echo "== 1. programs and checks satisfy the schema; committed exports are what cue exports"
for f in flows/signup/v1.json flows/signup/v1-keyed.json flows/signup/v2.json flows/cancel/cancel.json; do
  cue vet -c -d '#Program' schema/program.cue "$f"; echo "ok   $f"
done
cue vet -c schema/program.cue schema/flow.cue flows/cancel/cancel.cue; echo "ok   flows/cancel/cancel.cue (the chart is a pronto machine)"
if cue vet -c schema/program.cue schema/flow.cue schema/testdata/bad-chart.cue >"$work/bad-chart.txt" 2>&1; then echo "FAIL: schema/testdata/bad-chart.cue passed: pronto's machine schema is not in force"; exit 1; fi
grep -q "startIn: field not allowed" "$work/bad-chart.txt" || { echo "FAIL: schema/testdata/bad-chart.cue was refused, but not for the field pronto's schema forbids:"; cat "$work/bad-chart.txt"; exit 1; }
echo "ok   schema/testdata/bad-chart.cue is refused (a field pronto's schema forbids)"
for flow in signup cancel; do
  cue vet schema/program.cue schema/check.cue flows/$flow/check*.cue; echo "ok   flows/$flow/check*.cue"
done
cue export flows/signup/v1-keyed.json flows/signup/v1.patch.cue --out json | diff -u flows/signup/v1.json - >/dev/null || { echo "FAIL: flows/signup/v1.json drifted from its cue export (flows/README.md)"; exit 1; }
cue export schema/program.cue schema/flow.cue flows/cancel/cancel.cue -e lowered --out json | diff -u flows/cancel/cancel.json - >/dev/null || { echo "FAIL: flows/cancel/cancel.json drifted from its cue export (flows/README.md)"; exit 1; }
echo "ok   exports are current"

for flow in signup cancel; do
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
for flow in signup cancel; do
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
