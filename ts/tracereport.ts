// The text and JSON reports of check 3 (a trace, and a snapshot). A trace's report is written in pieces so that a long trace is never held: the head (it needs
// the counts of the whole run), each step as it is judged, and the tail (the verdict).
import { describeCmd } from "./kernel.ts";
import { jsonPretty } from "./fmt.ts";
import type { StepResult, TraceSummary } from "./tracecheck.ts";
import { traceExit } from "./tracecheck.ts";
import type { Header, TraceFile } from "./trace.ts";
import { isSnapshot, showRow, TraceError } from "./trace.ts";
import type { SnapshotResult } from "./snapshot.ts";
import { checkSnapshot, snapshotExit, snapshotRow } from "./snapshot.ts";
import { checkTrace } from "./tracecheck.ts";
import type { Program } from "./program.ts";

export function traceHead(file: string, specShown: string, r: TraceSummary, header: Header): string {
  const p = r.program;
  const names = [...p.machines.keys()];
  return `Trace check of ${file}\n` +
    `specification: ${specShown} (${p.name}, rules ${p.rules})\n` +
    `covers: ${names.map((m) => `${m}=${header.covers.get(m) ?? "all"}`).join(", ")}; coverage: ${names.map((m) => `${m}=${p.isComplete(m) ? "complete" : "partial"}`).join(", ")}\n` +
    `${r.rows} rows, ${r.steps} steps checked${r.capped ? " (a world set was capped)" : ""}\n\n`;
}

export function stepText(s: StepResult): string {
  const by = s.explainedBy.length > 0
    ? ": " + s.explainedBy.slice(0, 3).join(" | ") + (s.explainedBy.length > 3 ? ` (+${s.explainedBy.length - 3} more)` : "")
    : s.note !== null ? `: ${s.note}` : "";
  const assumed = s.assumed.length === 0 ? "" : `; after ${s.assumed.length} unrecorded move${s.assumed.length === 1 ? "" : "s"} assumed: ${s.assumed.join(", ")}`;
  const broken = s.broken.map((b) => `; the rules allow it, but it breaks property ${b.property}: ${b.detail}`).join("");
  return `  ${s.n}. t=${s.rows[0].at}  ${s.rows.map(showRow).join("; ")}\n       ${s.verdict}${by}${assumed}${broken}\n`;
}

export function traceTail(r: TraceSummary): string {
  let out = "\n";
  const p = r.problem;
  const capNote = (what: string) => (r.capped ? ` (the world set was capped: this may be a false ${what}; exit 2)` : "");
  if (p !== null && p.verdict === "VIOLATION") {
    out += `Verdict: VIOLATION at step ${p.n} (line ${p.rows[0].line}): ${p.rows.map(showRow).join("; ")}${capNote("violation")}\n`;
    if (p.property !== null) out += `  property ${p.property}\n`;
    out += `  ${p.reason}\n`;
    out += "  What the specification allows from the worlds before this step:\n";
    for (const l of r.allowedFrom) out += `    ${l}\n`;
  } else if (p !== null) {
    out += `Verdict: PROPERTY BROKEN at step ${p.n} (${p.broken.map((b) => b.property).join(", ")})${capNote("finding")}\n`;
    for (const x of p.broken) out += `  ${x.property}: ${x.detail}\n`;
    out += "  The step is allowed by the rules, and the property is broken in every world the trace so far leaves.\n";
  } else {
    const c = r.counts;
    out += `Verdict: no violation (${r.steps} steps: ${c.allowed} allowed, ${c["outside flow"]} outside flow, ${c["not covered"]} not covered)\n`;
  }
  return out;
}

const STEPS = "@@steps@@";

/** The JSON report, cut where the steps go: [the part before, the part after]. */
function jsonParts(file: string, r: TraceSummary): [string, string] {
  const p = r.problem;
  const text = jsonPretty({
    trace: file,
    program: r.program.name,
    verdict: p === null ? "no violation" : p.verdict === "VIOLATION" ? "violation" : "property broken",
    exit: traceExit(r),
    capped: r.capped,
    problemAtStep: p?.n ?? null,
    property: p?.property ?? p?.broken[0]?.property ?? null,
    reason: p?.reason ?? p?.broken[0]?.detail ?? null,
    steps: r.steps === 0 ? [] : STEPS,
  }) + "\n";
  if (r.steps === 0) return [text, ""];
  const i = text.indexOf(`"${STEPS}"`);
  return [text.slice(0, i) + "[ ", text.slice(i + STEPS.length + 2)];
}

export const traceJsonHead = (file: string, r: TraceSummary): string => jsonParts(file, r)[0];
export const traceJsonTail = (file: string, r: TraceSummary): string => (r.steps === 0 ? "" : " ]" + jsonParts(file, r)[1]);

export function stepJson(s: StepResult): string {
  return jsonPretty({
    step: s.n, line: s.rows[0].line, rows: s.rows.map(showRow), verdict: s.verdict,
    explainedBy: s.explainedBy, assumed: s.assumed, worldsBefore: s.worldsBefore, worldsAfter: s.worldsAfter,
  }, 1);
}

// ---- a snapshot

export function snapshotText(file: string, specShown: string, r: SnapshotResult): string {
  const p = r.program;
  let out = `Snapshot check of ${file}\n`;
  out += `specification: ${specShown} (${p.name}, rules ${p.rules})\n`;
  out += `covers: ${[...p.machines.keys()].map((m) => `${m}=${r.header.covers.get(m) ?? "snapshot"}`).join(", ")}\n`;
  out += `${r.rows.length} rows, one world wanted that shows every one of them\n`;
  for (const x of r.rows) out += `  ${snapshotRow(x)}\n`;
  out += "\n";
  if (r.outOfBounds !== null) out += `Verdict: not decided: ${r.outOfBounds}\n`;
  else if (r.witness !== null) {
    out += `Verdict: reachable: a world the specification reaches shows these rows (witness: ${r.witness.length} commands)\n`;
    r.witness.forEach((c, i) => { out += `  ${i + 1}. ${describeCmd(c)}\n`; });
  } else {
    out += `Verdict: VIOLATION: no world the specification reaches within the bounds shows these rows (${r.worlds} worlds searched)\n`;
    if (r.unmatched.length === 0) out += "  every row is shown by some reached world, but no reached world shows them all together\n";
    for (const x of r.unmatched) out += `  no reached world shows: ${snapshotRow(x)}\n`;
  }
  return out;
}

export function snapshotJson(file: string, r: SnapshotResult): string {
  return jsonPretty({
    trace: file,
    program: r.program.name,
    kind: "snapshot",
    verdict: r.outOfBounds !== null ? "not decided" : r.witness !== null ? "reachable" : "violation",
    exit: snapshotExit(r),
    worlds: r.worlds,
    witness: r.witness === null ? null : r.witness.map(describeCmd),
    unmatched: r.unmatched.map(snapshotRow),
    outOfBounds: r.outOfBounds,
  }) + "\n";
}


/** Where a report goes: the text (stdout and its file) and the JSON (its file), in pieces. */
export interface Out {
  addText(s: string): void;
  addJson(s: string): void;
}

/**
 * Check 3 on a file: a snapshot when the header says so, else a trace, and the report written to `out`. The exit status is returned; an error is thrown, and nothing is written.
 * A trace is read twice, by line, never whole: once for the counts the head of the report states (rows, steps, whether a world set was capped), and once to write each step as it is judged.
 */
export function check3(program: Program, file: TraceFile, specShown: string, out: Out, cap = 1000): number {
  const header = file.header();
  const name = file.path;
  if (isSnapshot(header)) {
    const rows = [];
    for (let r = file.next(); r !== null; r = file.next()) rows.push(r);
    const result = checkSnapshot(program, header, rows, name);
    out.addText(snapshotText(name, specShown, result));
    out.addJson(snapshotJson(name, result));
    return snapshotExit(result);
  }
  const first = checkTrace(program, file, null, cap);
  file.rewind();
  out.addText(traceHead(name, specShown, first, header));
  out.addJson(traceJsonHead(name, first));
  let n = 0;
  const second = checkTrace(program, file, (s) => {
    out.addText(stepText(s));
    out.addJson((n++ === 0 ? "" : ", ") + stepJson(s));
  }, cap);
  if (second.steps !== first.steps || second.rows !== first.rows) throw new TraceError(`${name}: the trace changed while it was read`);
  out.addText(traceTail(second));
  out.addJson(traceJsonTail(name, second));
  return traceExit(second);
}
