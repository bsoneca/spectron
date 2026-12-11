// The oracle: pronto's own released runtime, asked every question the kernel's table answers, and the two answers compared.
//
//   spectron oracle <program.json> [--table <table.jsonl>] [--out <report.txt>]
//
// The table is what `spectron table` writes: one line per single-instance commit, with the kernel's answer; without `--table` the kernel computes it in this
// process (table.ts). The questions are not taken from it: they are derived here from the program (questions.ts), and the table must hold exactly those,
// with the same pairs not comparable (exit 2 otherwise, naming the first one missing or extra). Here each machine of the program is turned into a pronto
// machine (reducer.ts), compiled with pronto's released `compileMechaReducer`, and each line is run with omnishell's released `mechaExecutor` (the compiled
// script evaluated in SES, as PLV8 steps it). A disagreement is a finding about one of the two implementations of the chart semantics. Exit 0: every line
// agrees; 1: some differ; 2: an error (nothing was compared).
//
// The imports are pinned by tag in deno.json and by hash in deno.lock; nothing of pronto's or omnishell's is copied here.
import { compileMechaReducer } from "pronto/mecha-reducer.ts";
import { instrument } from "omnishell/instrument.ts";
import { mechaExecutor } from "omnishell/test/mecha-local.ts";
import { build, SENTINEL } from "./reducer.ts";
import { keyOf, notComparable, questions } from "./questions.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

// a value as the kernel prints it, and as the reducer holds it
const toState = (v: Json) => (v === null ? SENTINEL : v);
const fromState = (v: Json) => (v === SENTINEL ? null : v);
const canon = (o: Record<string, Json>) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
const show = (o: Record<string, Json>) => "{" + Object.entries(o).map(([k, v]) => `${k}=${v === null ? "-" : v}`).join(", ") + "}";
const version = (spec: string) => /\/(v[0-9][^/]*)\/[^/]*$/.exec(import.meta.resolve(spec))?.[1] ?? "?";

/** The oracle's report and exit status for the program at `programPath`, against the table in `tableText` (JSON lines). `loaded` is called once everything it reads has been read. */
export async function oracle(programPath: string, tableText: string, loaded: () => void = () => {}): Promise<{ exit: number; report: string }> {
  const program = JSON.parse(await Deno.readTextFile(programPath));
  const rows = tableText.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const header = rows[0];
  if (header?.kind !== "table") throw new Error("the table has no header line");
  if (header.program !== program.name || header.rules !== program.rules) throw new Error(`the table is of ${header.program} (rules ${header.rules}), and the program is ${program.name} (rules ${program.rules})`);
  const lines = rows.filter((r) => r.kind === "line");
  const skips = rows.filter((r) => r.kind === "skip");
  for (const r of [...lines, ...skips]) if (!(r.machine in program.machines)) throw new Error(`the table names the machine ${r.machine}, which the program does not have`);
  if (rows.some((r) => !["table", "line", "skip"].includes(r.kind))) throw new Error("the table holds a line of an unknown kind");
  const authoredFiles = new Map<string, string>();
  for (const machine of Object.values<Json>(program.machines)) if (machine.rules !== undefined) authoredFiles.set(machine.rules, await Deno.readTextFile(machine.rules));
  loaded();
  const out: string[] = [];
  const pronto = version("pronto/mecha-reducer.ts"), omnishell = version("omnishell/instrument.ts");
  out.push(`Oracle: pronto's runtime stepped against the kernel's table`);
  out.push(`program ${program.name}, rules ${program.rules}; pronto ${pronto} (mecha-reducer compiler, mecha-runtime), omnishell ${omnishell} (statechart, SES)`);

  const differ: string[] = [];
  let total = 0, agreed = 0, notCount = 0;
  for (const [name, machine] of Object.entries<Json>(program.machines)) {
    const mine = lines.filter((l) => l.machine === name);
    const gone = skips.filter((s) => s.machine === name);
    out.push("");
    out.push(`machine ${name}`);
    // the pairs not comparable, and the questions, as this program says them
    const mustSkip = notComparable(machine);
    const theirSkips = new Map<string, string[]>(gone.map((s) => [`${s.state}\u0000${s.event}`, [...s.why].sort()]));
    const skipText = (m: Map<string, string[]>) => [...m].map(([k, v]) => `${k.replace("\u0000", " on ")}: ${v.join("+")}`).sort();
    const a = skipText(mustSkip), b = skipText(theirSkips);
    if (a.join("\n") !== b.join("\n")) throw new Error(`${name}: the pairs not comparable differ: ${[...a.filter((x) => !b.includes(x)).map((x) => `missing from the table: ${x}`), ...b.filter((x) => !a.includes(x)).map((x) => `extra in the table: ${x}`)][0]}`);
    const asked = new Map<string, number>();
    for (const l of mine) asked.set(keyOf(l), (asked.get(keyOf(l)) ?? 0) + 1);
    const wanted = questions(program, name, machine, mustSkip);
    const wantedSet = new Set(wanted);
    if (wantedSet.size !== wanted.length) throw new Error(`${name}: the program asks one question twice`);
    const missing = wanted.filter((k) => !asked.has(k)).sort(), extra = [...asked.keys()].filter((k) => !wantedSet.has(k)).sort();
    const twice = [...asked].filter(([, n]) => n > 1).map(([k]) => k).sort();
    if (missing.length) throw new Error(`${name}: ${missing.length} questions are missing from the table, the first ${missing[0]}`);
    if (extra.length) throw new Error(`${name}: ${extra.length} lines are no question of the program, the first ${extra[0]}`);
    if (twice.length) throw new Error(`${name}: a question is answered twice, the first ${twice[0]}`);
    const authored = machine.rules === undefined ? undefined : authoredFiles.get(machine.rules);
    const built = build(machine, new Set(mustSkip.keys()), authored, program.bounds.clockMs);
    const compiled = await compileMechaReducer(built.spec, built.source, { instrument, ses: "" });
    const step = await mechaExecutor(compiled.source, built.spec.fuel);
    let ok = 0, applied = 0, refused = 0;
    const reasons = new Map<string, number>();
    const bad: string[] = [];
    for (const l of mine) {
      if (!built.pairs.has(`${l.state}\u0000${l.event}`) && l.result !== "refused") throw new Error(`${name}: the kernel moves ${l.state} on ${l.event}, and the pronto machine has no arrow for it`);
      const types = machine.setup.types;
      const state = { phase: l.state, ...Object.fromEntries(Object.entries<Json>(l.fields).map(([k, v]) => [k, toState(v)])) };
      const payload = Object.fromEntries(Object.keys(types.events[l.event].payload).map((f) => [f, toState(l.payload[f] ?? null)]));
      const answer = step({ state, event: { kind: l.event, payload }, context: { actor: "seat", tier: l.tier === "outside" ? "omnishell" : "mecha", now: l.now * program.bounds.clockMs }, viewers: [] }) as Json;
      const theirs = answer.kind === "accepted"
        ? { target: answer.state.phase, fields: Object.fromEntries(Object.entries<Json>(answer.state).filter(([k]) => k !== "phase").map(([k, v]) => [k, fromState(v)])) }
        : answer.kind === "rejected" ? "refused" : null;
      if (theirs === null) throw new Error(`${name}: pronto answered ${JSON.stringify(answer)}`);
      if (answer.kind === "rejected") reasons.set(answer.reason, (reasons.get(answer.reason) ?? 0) + 1);
      const same = l.result === "refused" ? theirs === "refused" : theirs !== "refused" && theirs.target === l.result.target && canon(theirs.fields) === canon(l.result.fields);
      // a refusal is an arrow's: the kernel's reason names the state and the event, never a bad command or a cycle
      if (l.result === "refused" && l.reason !== `${l.state} ignores ${l.event}`) throw new Error(`${name}: the kernel refused ${l.state} on ${l.event} for another reason: ${l.reason}`);
      if (l.result !== "refused" && l.reason !== "") throw new Error(`${name}: the kernel applied ${l.state} on ${l.event} with a reason: ${l.reason}`);
      if (l.result === "refused") refused++; else applied++;
      if (same) { ok++; continue; }
      const verdict = (r: Json) => (r === "refused" ? "refused" : `${r.target} ${show(r.fields)}`);
      bad.push(`  x ${name}/${l.state} ${show(l.fields)} now=${l.now}, ${l.event} ${show(l.payload)}: kernel ${verdict(l.result)}, pronto ${verdict(theirs)}`);
    }
    // the tier: an event sent by the other tier is refused by pronto's runtime, for every event that has a line
    let tiers = 0, tiersOk = 0;
    for (const event of new Set(mine.map((l) => l.event as string))) {
      const l = mine.find((x) => x.event === event)!;
      const state = { phase: l.state, ...Object.fromEntries(Object.entries<Json>(l.fields).map(([k, v]) => [k, toState(v)])) };
      const payload = Object.fromEntries(Object.keys(machine.setup.types.events[event].payload).map((f) => [f, toState(l.payload[f] ?? null)]));
      tiers++;
      try {
        step({ state, event: { kind: event, payload }, context: { actor: "seat", tier: l.tier === "outside" ? "mecha" : "omnishell", now: l.now * program.bounds.clockMs }, viewers: [] });
      } catch (e) {
        if (e instanceof Error && e.message.includes("event belongs to another tier")) tiersOk++;
      }
    }
    if (tiersOk !== tiers) throw new Error(`${name}: pronto's runtime took an event from the other tier (${tiers - tiersOk} of ${tiers})`);
    total += mine.length; agreed += ok; notCount += gone.length;
    differ.push(...bad);
    out.push(`  compared: ${mine.length} single-instance commits (kernel: ${applied} applied, ${refused} refused)`);
    out.push(`  questions: ${wanted.length} derived from the bounds, each answered once by the table`);
    out.push(`  agree: ${ok}; differ: ${bad.length}`);
    out.push(`  tier: ${tiersOk} of ${tiers} events refused by pronto's runtime when sent by the other tier`);
    out.push(`  pronto's refusals: ${[...reasons].sort(([a], [b]) => (a < b ? -1 : 1)).map(([r, n]) => `${r} ${n}`).join(", ") || "none"}`);
    out.push(`  not comparable: ${gone.length} (state, event) pairs${gone.length ? " (the kernel's table lists them as skipped)" : ""}`);
    for (const s of gone) out.push(`    ${name}.${s.state} on ${s.event}: ${s.why.join("+")}`);
    if (bad.length) { out.push("  differences:"); out.push(...bad.slice(0, 40)); if (bad.length > 40) out.push(`  ... and ${bad.length - 40} more`); }
  }
  out.push("");
  out.push(`Totals: ${total} single-instance commits compared, ${agreed} agree, ${total - agreed} differ; ${notCount} (state, event) pairs not comparable`);
  out.push(differ.length ? `Verdict: DIFFER (${total - agreed} of ${total})` : `Verdict: AGREE (${agreed} of ${total})`);
  return { exit: differ.length ? 1 : 0, report: out.join("\n") + "\n" };
}
