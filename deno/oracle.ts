// The oracle: pronto's own released runtime, asked every question the kernel's table answers, and the two answers compared.
//
//   deno run --frozen --config deno/deno.json --allow-read=<table>,<program> --allow-write=<report> deno/oracle.ts \
//     --program <program.json> --table <table.jsonl> --out <report.txt>
//
// The table is what `kernel table` wrote (kotlin/kernel, Table.kt): one line per single-instance commit, with the kernel's answer. Here each
// machine of the program is turned into a pronto machine (reducer.ts), compiled with pronto's released `compileMechaReducer`, and each line is run
// with omnishell's released `mechaExecutor` (the compiled script evaluated in SES, as PLV8 steps it). A disagreement is a finding about one of the
// two implementations of the chart semantics. Exit 0: every line agrees; 1: some differ; 2: an error (nothing was compared).
//
// The imports are pinned by tag in deno.json and by hash in deno.lock; nothing of pronto's or omnishell's is copied here.
import { compileMechaReducer } from "pronto/mecha-reducer.ts";
import { instrument } from "omnishell/instrument.ts";
import { mechaExecutor } from "omnishell/test/mecha-local.ts";
import { build, SENTINEL } from "./reducer.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

const arg = (name: string): string => {
  const i = Deno.args.indexOf(name);
  if (i < 0 || !Deno.args[i + 1]) throw new Error(`usage: oracle.ts --program <program.json> --table <table.jsonl> --out <report.txt> (missing ${name})`);
  return Deno.args[i + 1];
};

// a value as the kernel prints it, and as the reducer holds it
const toState = (v: Json) => (v === null ? SENTINEL : v);
const fromState = (v: Json) => (v === SENTINEL ? null : v);
const canon = (o: Record<string, Json>) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
const show = (o: Record<string, Json>) => "{" + Object.entries(o).map(([k, v]) => `${k}=${v === null ? "-" : v}`).join(", ") + "}";
const version = (spec: string) => /\/(v[0-9][^/]*)\/[^/]*$/.exec(import.meta.resolve(spec))?.[1] ?? "?";

async function main(): Promise<number> {
  const program = JSON.parse(await Deno.readTextFile(arg("--program")));
  const rows = (await Deno.readTextFile(arg("--table"))).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const lines = rows.filter((r) => r.kind === "line");
  const skips = rows.filter((r) => r.kind === "skip");
  const out: string[] = [];
  const pronto = version("pronto/mecha-reducer.ts"), omnishell = version("omnishell/instrument.ts");
  out.push(`Oracle: pronto's runtime stepped against the kernel's table`);
  out.push(`program ${program.name}, rules ${program.rules}; pronto ${pronto} (mecha-reducer compiler, mecha-runtime), omnishell ${omnishell} (statechart, SES)`);

  const differ: string[] = [];
  let total = 0, agreed = 0, notComparable = 0;
  for (const [name, machine] of Object.entries<Json>(program.machines)) {
    const mine = lines.filter((l) => l.machine === name);
    const gone = skips.filter((s) => s.machine === name);
    out.push("");
    out.push(`machine ${name}`);
    const built = build(machine, new Set(gone.map((s) => `${s.state}\u0000${s.event}`)));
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
      const answer = step({ state, event: { kind: l.event, payload }, context: { actor: "seat", tier: l.tier === "outside" ? "omnishell" : "mecha", now: l.now }, viewers: [] }) as Json;
      const theirs = answer.kind === "accepted"
        ? { target: answer.state.phase, fields: Object.fromEntries(Object.entries<Json>(answer.state).filter(([k]) => k !== "phase").map(([k, v]) => [k, fromState(v)])) }
        : answer.kind === "rejected" ? "refused" : null;
      if (theirs === null) throw new Error(`${name}: pronto answered ${JSON.stringify(answer)}`);
      if (answer.kind === "rejected") reasons.set(answer.reason, (reasons.get(answer.reason) ?? 0) + 1);
      const same = l.result === "refused" ? theirs === "refused" : theirs !== "refused" && theirs.target === l.result.target && canon(theirs.fields) === canon(l.result.fields);
      if (l.result === "refused") refused++; else applied++;
      if (same) { ok++; continue; }
      const verdict = (r: Json) => (r === "refused" ? "refused" : `${r.target} ${show(r.fields)}`);
      bad.push(`  x ${name}/${l.state} ${show(l.fields)} now=${l.now}, ${l.event} ${show(l.payload)}: kernel ${verdict(l.result)}, pronto ${verdict(theirs)}`);
    }
    total += mine.length; agreed += ok; notComparable += gone.length;
    differ.push(...bad);
    out.push(`  compared: ${mine.length} single-instance commits (kernel: ${applied} applied, ${refused} refused)`);
    out.push(`  agree: ${ok}; differ: ${bad.length}`);
    out.push(`  pronto's refusals: ${[...reasons].sort(([a], [b]) => (a < b ? -1 : 1)).map(([r, n]) => `${r} ${n}`).join(", ") || "none"}`);
    out.push(`  not comparable: ${gone.length} (state, event) pairs${gone.length ? " (the kernel's table lists them as skipped)" : ""}`);
    for (const s of gone) out.push(`    ${name}.${s.state} on ${s.event}: ${s.why.join("+")}`);
    if (bad.length) { out.push("  differences:"); out.push(...bad.slice(0, 40)); if (bad.length > 40) out.push(`  ... and ${bad.length - 40} more`); }
  }
  out.push("");
  out.push(`Totals: ${total} single-instance commits compared, ${agreed} agree, ${total - agreed} differ; ${notComparable} (state, event) pairs not comparable`);
  out.push(differ.length ? `Verdict: DIFFER (${total - agreed} of ${total})` : `Verdict: AGREE (${agreed} of ${total})`);
  await Deno.writeTextFile(arg("--out"), out.join("\n") + "\n");
  return differ.length ? 1 : 0;
}

try {
  Deno.exit(await main());
} catch (e) {
  console.error(`error: ${e instanceof Error ? e.stack ?? e.message : e}`);
  Deno.exit(2);
}
