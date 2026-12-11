// The text and JSON reports of check 3 (a trace, and a snapshot). A trace's report is written in pieces so that a long trace is never held: the head (it needs
// the counts of the whole run), each step as it is judged, and the tail (the verdict).
import { describeCmd } from "./kernel.ts";
import { jsonPretty } from "./fmt.ts";
import type { StepResult, TraceSummary } from "./tracecheck.ts";
import { defaultOptions, notAccepted, traceExit } from "./tracecheck.ts";
import type { TraceOptions } from "./tracecheck.ts";
import type { Header, TraceFile } from "./trace.ts";
import { isSnapshot, showRow, TraceError } from "./trace.ts";
import type { SnapshotResult } from "./snapshot.ts";
import { checkSnapshot, snapshotExit, snapshotRow } from "./snapshot.ts";
import { checkTrace } from "./tracecheck.ts";
import type { Program } from "./program.ts";
import type { Positions } from "./positions.ts";
import { decisions, decisionLine, explain } from "./why.ts";

/** The steps a report lists: the ones that are not plainly allowed (every step with --verbose); at most LISTED_MAX of them, the rest are counted. */
export const LISTED_MAX = 1000;
export type Listed = { all: boolean; steps: StepResult[]; omitted: number };
/** Allowed by the rules, with no move of others and no value the trace left out assumed, and no property broken. */
export const plain = (s: StepResult): boolean => s.verdict === "allowed" && s.assumed.length === 0 && s.assumedValues.length === 0 && s.broken.length === 0;

const plural = (n: number, one: string, many = one + "s"): string => `${n} ${n === 1 ? one : many}`;

export function traceHead(file: string, specShown: string, r: TraceSummary, header: Header): string {
  const p = r.program;
  const names = [...p.machines.keys()];
  const c = r.counts;
  return `Trace check of ${file}\n` +
    `specification: ${specShown} (${p.name}, rules ${p.rules})\n` +
    `covers: ${names.map((m) => `${m}=${header.covers.get(m) ?? "all"}`).join(", ")}; coverage: ${names.map((m) => `${m}=${p.isComplete(m) ? "complete" : "partial"}`).join(", ")}\n` +
    `${r.rows} rows, ${r.steps} steps checked${r.capped ? " (a world set was capped)" : ""}\n` +
    `steps: ${c.allowed} allowed, ${c["outside flow"]} outside flow, ${c["not covered"]} not covered, ${plural(c.VIOLATION, "violation")}; ` +
    `${r.assumedMoves} with unrecorded moves assumed, ${r.assumedValues} allowed assuming a value the trace left out\n\n`;
}

export function stepText(s: StepResult): string {
  const by = s.explainedBy.length > 0
    ? ": " + s.explainedBy.slice(0, 3).join(" | ") + (s.explainedBy.length > 3 ? ` (+${s.explainedBy.length - 3} more)` : "")
    : s.note !== null ? `: ${s.note}` : "";
  const assuming = s.assumedValues.length === 0 ? "" : `, assuming ${s.assumedValues.join(", ")}`;
  const assumed = s.assumed.length === 0 ? "" : `; after ${s.assumed.length} unrecorded move${s.assumed.length === 1 ? "" : "s"} assumed: ${s.assumed.join(", ")}`;
  const broken = s.broken.map((b) => `; the rules allow it, but it breaks property ${b.property}: ${b.detail}`).join("");
  return `  ${s.n}. t=${s.rows[0].at}  ${s.rows.map(showRow).join("; ")}\n       ${s.verdict}${assuming}${by}${assumed}${broken}\n`;
}

/** The steps, and the states the specification does not have: between the head and the verdict. */
export function traceBody(r: TraceSummary, listed: Listed): string {
  let out = listed.all ? "Every step:\n" : "Steps that are not plainly allowed (--verbose lists every step):\n";
  if (listed.steps.length === 0) out += "  none\n";
  for (const s of listed.steps) out += stepText(s);
  if (listed.omitted > 0) out += `  ... ${plural(listed.omitted, "more step")} not listed (the counts above are of every step)\n`;
  if (r.unknownStates.size > 0) {
    out += "\nStates a row names that the specification does not have (a step that names one is not covered when the machine's coverage is partial; --strict fails it):\n";
    for (const [k, n] of r.unknownStates) out += `  ${k}: ${plural(n, "row")}\n`;
  }
  return out;
}

/**
 * `--where`: for a violation, where the specification decides what it allows from the world before the step (one `@spec` line per distinct decision, in the order of the list
 * of commands, with the number of commands that make it when more than one); for a property broken, the property's line.
 */
export function whereBlock(r: TraceSummary, pos: Positions): string {
  const p = r.problem;
  if (p === null) return "";
  const lines: string[] = [];
  const property = (name: string) => `@spec property ${name}${pos.properties[name] === undefined ? "" : `  ${pos.properties[name]}`}`;
  if (p.verdict === "VIOLATION") {
    if (p.property !== null) lines.push(property(p.property));
    if (r.allowedAt !== null) {
      const seen = new Map<string, number>();
      for (const c of r.allowedAt.cmds) {
        const own = new Set(decisions(r.program, pos, explain(r.program, r.allowedAt.world, c)).map((d) => decisionLine(d)));
        for (const l of own) seen.set(l, (seen.get(l) ?? 0) + 1);
      }
      for (const [l, n] of seen) lines.push(n > 1 ? `${l}  (${n} commands)` : l);
    }
  } else for (const b of p.broken) lines.push(property(b.property));
  if (lines.length === 0) return "";
  return "  Where the specification decides this (--where):\n" + lines.map((l) => `    ${l}\n`).join("");
}

export function traceTail(r: TraceSummary, pos: Positions | null = null): string {
  let out = "\n";
  const p = r.problem;
  const capNote = (what: string) => (r.capped ? ` (the world set was capped: this may be a false ${what}; exit 2)` : "");
  if (p !== null && p.verdict === "VIOLATION") {
    out += `Verdict: VIOLATION at step ${p.n} (line ${p.rows[0].line}): ${p.rows.map(showRow).join("; ")}${capNote("violation")}\n`;
    if (p.property !== null) out += `  property ${p.property}\n`;
    out += `  ${p.reason}\n`;
    out += "  What the specification allows from the worlds before this step:\n";
    for (const l of r.allowedFrom) out += `    ${l}\n`;
    if (pos !== null) out += whereBlock(r, pos);
  } else if (p !== null) {
    out += `Verdict: PROPERTY BROKEN at step ${p.n} (${p.broken.map((b) => b.property).join(", ")})${capNote("finding")}\n`;
    for (const x of p.broken) out += `  ${x.property}: ${x.detail}\n`;
    out += "  The step is allowed by the rules, and the property is broken in every world the trace so far leaves.\n";
    if (pos !== null) out += whereBlock(r, pos);
  } else if (r.capped) {
    out += `Verdict: not decided: a world set was capped at ${r.options.cap} worlds, so the trace is neither accepted nor refused (exit 2)\n`;
  } else {
    const c = r.counts;
    const counts = `${r.steps} steps: ${c.allowed} allowed, ${c["outside flow"]} outside flow, ${c["not covered"]} not covered`;
    const no = notAccepted(r);
    if (no.length > 0) out += `Verdict: not accepted: ${no.join("; ")} (${counts})\n`;
    else out += `Verdict: no violation (${counts})\n`;
  }
  return out;
}

const verdictOf = (r: TraceSummary): string => {
  const p = r.problem;
  if (p !== null) return p.verdict === "VIOLATION" ? "violation" : "property broken";
  return r.capped ? "not decided" : notAccepted(r).length > 0 ? "not accepted" : "no violation";
};

export function traceJson(file: string, r: TraceSummary, listed: Listed): string {
  const p = r.problem;
  const c = r.counts;
  return jsonPretty({
    trace: file,
    program: r.program.name,
    verdict: verdictOf(r),
    exit: traceExit(r),
    capped: r.capped,
    counts: {
      rows: r.rows, steps: r.steps, allowed: c.allowed, outsideFlow: c["outside flow"], notCovered: c["not covered"], violations: c.VIOLATION,
      propertiesBroken: p !== null && p.verdict !== "VIOLATION" ? 1 : 0, assumedMoves: r.assumedMoves, assumedValues: r.assumedValues,
    },
    unknownStates: Object.fromEntries(r.unknownStates),
    notAccepted: p === null && !r.capped ? notAccepted(r) : [],
    problemAtStep: p?.n ?? null,
    property: p?.property ?? p?.broken[0]?.property ?? null,
    reason: p?.reason ?? p?.broken[0]?.detail ?? null,
    listed: { all: listed.all, steps: listed.steps.length, omitted: listed.omitted },
    steps: listed.steps.map(stepObj),
  }) + "\n";
}

export function stepObj(s: StepResult) {
  return {
    step: s.n, line: s.rows[0].line, rows: s.rows.map(showRow), verdict: s.verdict,
    explainedBy: s.explainedBy, assumed: s.assumed, assumedValues: s.assumedValues, worldsBefore: s.worldsBefore, worldsAfter: s.worldsAfter,
  };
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


/** Where a report goes: the text (the file, or stdout when there is none), the JSON (its file), and, when the text has a file, the verdict line on stdout. */
export interface Out {
  addText(s: string): void;
  addJson(s: string): void;
  verdict(line: string): void;
}

/** The line of a text report that gives its verdict. */
export const verdictLine = (text: string): string => text.split("\n").find((l) => l.startsWith("Verdict: ")) ?? "";

/**
 * Check 3 on a file: a snapshot when the header says so, else a trace, and the report written to `out`. The exit status is returned; an error is thrown, and nothing is written.
 * A trace is read once, line by line, never whole; the report lists the steps that are not plainly allowed (all of them with `verbose`), so it does not grow with the trace.
 */
export function check3(program: Program, file: TraceFile, specShown: string, out: Out, options: TraceOptions = defaultOptions, verbose = false, pos: Positions | null = null): number {
  const header = file.header();
  const name = file.path;
  if (isSnapshot(header)) {
    const rows = [];
    for (let r = file.next(); r !== null; r = file.next()) rows.push(r);
    if (rows.length === 0 && !options.allowEmpty) throw new TraceError(`${name}: the snapshot has no rows: an export that found nothing is not a pass (--allow-empty says an empty one is meant)`);
    const result = checkSnapshot(program, header, rows, name);
    const text = snapshotText(name, specShown, result);
    out.addText(text);
    out.addJson(snapshotJson(name, result));
    out.verdict(verdictLine(text));
    return snapshotExit(result);
  }
  const listed: Listed = { all: verbose, steps: [], omitted: 0 };
  const summary = checkTrace(program, file, (s) => {
    if (!verbose && plain(s)) return;
    if (verbose || listed.steps.length < LISTED_MAX) listed.steps.push(s);
    else listed.omitted++;
  }, options);
  const tail = traceTail(summary, pos);
  out.addText(traceHead(name, specShown, summary, header) + traceBody(summary, listed) + tail);
  out.addJson(traceJson(name, summary, listed));
  out.verdict(verdictLine(tail));
  return traceExit(summary);
}
