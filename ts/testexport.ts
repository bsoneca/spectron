// The failing test's scenario: what the replay found, as an adapter needs it to write a test of that path (schema/adapter.cue, #TestScenario, protocol 1.3).
// Kernel and projection only: nothing is run on the code here, and the adapter is not asked for anything. Every world is the specification's, canonical: the rows in
// one order, the excluded fields and the nulls left out, the outbox one entry per copy.
import { cmdJson, describeCmd } from "./kernel.ts";
import type { World } from "./kernel.ts";
import { cmpStr } from "./fmt.ts";
import type { V } from "./fmt.ts";
import type { Observed } from "./canon.ts";
import type { InterReplay } from "./interleave.ts";
import { cmpRef, project, variantText } from "./replay.ts";
import type { Act, FaultFailure, Failure, InterFailure, Projection, Replay, SeqFailure } from "./replay.ts";

/** The most a pair's hold may wait for a command to make progress, in milliseconds: the tool's own default (--hang-ms), as the replay ran it. */
export const HANG_MS = 2000;

/** One command of the path: as the kernel writes it, the instant the specification's clock was at, and what the specification answered it with. */
export type TestStep = { cmd: Record<string, unknown>; variant: string; now: number; reply: "applied" | "refused"; text: string };
/** One side of a pair. */
export type TestSide = { cmd: Record<string, unknown>; variant: string; text: string; mayAbort: boolean };
/** What the specification answers one command from the world the prefix left, and the world it leaves. */
export type TestSpec = { reply: "applied" | "refused"; world: Observed };
/** What the specification allows for one case of which commands ran. */
export type TestOutcome = { name: string; a: "applied" | "refused" | "aborted"; b: "applied" | "refused" | "aborted"; world: Observed };

export type TestScenario = {
  kind: "seq" | "fault" | "inter";
  title: string;
  found: string;
  program: { path: string; sha256: string };
  exclude: Record<string, string[]>;
  steps: TestStep[];
  /** seq only: the specification's world after the last step. */
  world?: Observed;
  fault?: { cmd: Record<string, unknown>; variant: string; now: number; text: string; how: "fail" | "lose" | "late"; label: string; occurrence: number; call: number; rule: "unchanged" | "retryable"; spec: TestSpec; before: Observed };
  pair?: { a: TestSide; b: TestSide; now: number; park: number; label: string; causal: boolean; hangMs: number; outcomes: TestOutcome[] };
};

/** A world the comparison is made on, as the protocol's `#Observed`: the rows in the order the report lists them, each with the fields it keeps, and the outbox, one entry per copy. */
export function observedOf(p: Projection): Observed {
  const rows: Record<string, { state: string; fields: Record<string, V> }> = {};
  for (const ref of [...p.rows.keys()].sort(cmpRef)) {
    const row = p.rows.get(ref)!;
    const fields: Record<string, V> = {};
    for (const k of [...row.fields.keys()].sort(cmpStr)) fields[k] = row.fields.get(k)!;
    rows[ref] = { state: row.state, fields };
  }
  const outbox: { ref: string; effect: string; payload: Record<string, V> }[] = [];
  for (const k of [...p.outbox.keys()].sort(cmpStr)) {
    const o = p.outbox.get(k)!;
    const payload: Record<string, V> = {};
    for (const n of [...o.payload.keys()].sort(cmpStr)) payload[n] = o.payload.get(n)!;
    // one entry per copy, so that a test that compares the outbox as a multiset sees the same world the comparison did
    for (let i = 0; i < o.n; i++) outbox.push({ ref: o.ref, effect: o.effect, payload });
  }
  return { rows, outbox };
}

/** The steps of a path, each at the instant the specification's clock was at before it, and the world the specification is in after the last one. */
function walk(r: Replay, path: Act[]): { steps: TestStep[]; world: World } {
  let w = r.kernel.initialWorld();
  const steps: TestStep[] = [];
  for (const a of path) {
    const now = w.now;
    const out = r.kernel.commit(w, a.cmd);
    w = out.world;
    steps.push({ cmd: cmdJson(a.cmd) as Record<string, unknown>, variant: a.variant, now, reply: out.applied ? "applied" : "refused", text: describeCmd(a.cmd) + variantText(a) });
  }
  return { steps, world: w };
}

const excludeOf = (r: Replay): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const m of [...r.exclude.keys()].sort(cmpStr)) out[m] = [...r.exclude.get(m)!].sort(cmpStr);
  return out;
};

/** The report's first "Difference: " line, without its prefix: what the row says the code did wrong. */
function foundOf(reportText: string): string {
  for (const line of reportText.split("\n")) {
    const i = line.indexOf("Difference: ");
    if (i >= 0) return line.slice(i + "Difference: ".length).trim();
  }
  return "";
}

/** A side of a pair: a writer's event check.cue declares may be given up on is one whose command may abort. */
function sideOf(r: Replay, inter: InterReplay, a: Act): TestSide {
  const c = a.cmd;
  const mayAbort = (c.k === "env" || c.k === "send") && inter.inter.aborts.has(c.event);
  return { cmd: cmdJson(c) as Record<string, unknown>, variant: a.variant, text: describeCmd(c) + variantText(a), mayAbort };
}

/** The specification's answers and worlds of a pair's commands, run from the world the prefix left, in one order. */
function outcome(r: Replay, pre: World, a: Act, b: Act, order: ("A" | "B" | null)[]): Omit<TestOutcome, "name"> {
  let w = pre, kindA: "applied" | "refused" | "aborted" = "aborted", kindB: "applied" | "refused" | "aborted" = "aborted";
  for (const who of order) {
    if (who === null) continue;
    const act = who === "A" ? a : b;
    const out = r.kernel.commit(w, act.cmd);
    w = out.world;
    if (who === "A") kindA = out.applied ? "applied" : "refused";
    else kindB = out.applied ? "applied" : "refused";
  }
  return { a: kindA, b: kindB, world: observedOf(project(w, r.exclude)) };
}

/** The scenario of a difference the replay found: what an adapter needs to write a failing test of that path. `{unsupported}` when this generator exports no test of that kind. */
export function scenarioOf(failure: Failure, r: Replay | InterReplay, specPath: string, programSha: string, reportText: string): TestScenario | { unsupported: string } {
  const p = r.program;
  const kindWord = failure.k === "seq" ? "sequential" : failure.k === "fault" ? "fault injection" : "interleaved";
  const head = {
    title: `${r.adapterName} against ${p.name}, rules ${p.rules} (${specPath}), ${kindWord}`,
    found: foundOf(reportText), program: { path: specPath, sha256: programSha }, exclude: excludeOf(r),
  };
  if (failure.k === "seq") {
    const f = failure as SeqFailure;
    const { steps, world } = walk(r, f.path);
    return { ...head, kind: "seq", steps, world: observedOf(project(world, r.exclude)) };
  }
  if (failure.k === "fault") {
    const f = failure as FaultFailure;
    // a call held unanswered until the code gave it up is a stall: no test of that kind is exported
    if (f.stall !== undefined) return { unsupported: "a stalled call is not exported" };
    const { steps, world } = walk(r, f.prefix);
    const before = observedOf(project(world, r.exclude));
    const commit = r.kernel.commit(world, f.act.cmd);
    const spec: TestSpec = { reply: commit.applied ? "applied" : "refused", world: observedOf(project(commit.applied ? commit.world : world, r.exclude)) };
    const lost = f.lost === true, late = f.late === true;
    // which call of the command it was: the occurrence-th of the label among the first `call` of its dry run's calls
    const occurrence = f.dryCalls.slice(0, f.call).filter((l) => l === f.label).length;
    return {
      ...head, kind: "fault", steps,
      fault: {
        cmd: cmdJson(f.act.cmd) as Record<string, unknown>, variant: f.act.variant, now: world.now, text: describeCmd(f.act.cmd) + variantText(f.act),
        how: late ? "late" : lost ? "lose" : "fail", label: f.label, occurrence, call: f.call,
        // a lost answer or a late effect is judged retryable, whatever the label's own rule says
        rule: lost || late ? "retryable" : f.after, spec, before,
      },
    };
  }
  const f = failure as InterFailure;
  if (f.kind === "HANG") return { unsupported: "a command that made no progress (HANG) is not exported" };
  if (f.kind === "STAYS") return { unsupported: "a row that left a stays state while A was held (STAYS) is not exported yet" };
  if (f.kind === "SUFFIX") return { unsupported: "a difference in the sequential suffix after a pair (SUFFIX) is not exported yet" };
  const inter = r as InterReplay;
  const { steps, world } = walk(r, f.prefix);
  const a = sideOf(r, inter, f.a), b = sideOf(r, inter, f.b);
  // the outcomes mirror the replay's serial orders, for each case of which commands ran: the test keeps the ones whose aborts match what it could run
  const causal = f.reaction !== null;
  const outcomes: TestOutcome[] = [];
  outcomes.push({ name: "A;B", ...outcome(r, world, f.a, f.b, ["A", "B"]) });
  if (!causal) outcomes.push({ name: "B;A", ...outcome(r, world, f.a, f.b, ["B", "A"]) });
  if (b.mayAbort) outcomes.push({ name: "A alone (B did not run)", ...outcome(r, world, f.a, f.b, ["A", null]) });
  if (a.mayAbort) outcomes.push({ name: "B alone (A did not run)", ...outcome(r, world, f.a, f.b, [null, "B"]) });
  if (a.mayAbort && b.mayAbort) outcomes.push({ name: "neither (both did not run)", ...outcome(r, world, f.a, f.b, [null, null]) });
  return { ...head, kind: "inter", steps, pair: { a, b, now: world.now, park: f.callNo, label: f.parkedAt, causal, hangMs: HANG_MS, outcomes } };
}