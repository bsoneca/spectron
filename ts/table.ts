// The table: what one instance's arrow does, for every state, every field value, every event and every payload within the bounds, as the kernel answers it.
// It exists so another implementation of the chart semantics can be asked the same questions (the oracle rows).
//
// A line is one commit on a world of one instance of one machine (key 1), no other instance. An event the state does not take, a final state, an
// `ignore` and a guard that holds for none of the alternatives are all `refused`. A (state, event) pair some alternative of which spawns, sends or reads
// another instance is not a single-instance arrow: it is listed as skipped, with why, and has no line.
// Effects (`effect` steps) are not part of a line: a line is the state and the fields after the commit.
import { jsonCompact } from "./fmt.ts";
import type { V } from "./fmt.ts";
import { Kernel, emptyWorld, env, send } from "./kernel.ts";
import type { World } from "./kernel.ts";
import type { EventDef, Program, Spec, StateDef, Tier, Trans } from "./program.ts";

/** One line: the instance before (`state`, `fields`, the clock `now`), the event and its payload, and the answer. */
export type TableLine = {
  machine: string;
  state: string;
  fields: Map<string, V>;
  now: number;
  event: string;
  tier: Tier;
  payload: Map<string, V>;
  /** The instance after the commit, or null when the commit was refused. */
  target: string | null;
  after: Map<string, V> | null;
  /** The kernel's reason for a refusal ("" when applied): the oracle accepts only an arrow's refusal, never a bad command or a cycle. */
  reason: string;
};

/** A (state, event) pair with no line, and why: some of "reads", "spawn", "send". */
export type TableSkip = { machine: string; state: string; event: string; why: string[] };

export type TableRun = { program: Program; lines: TableLine[]; skipped: TableSkip[] };

/** The key of the one instance a line is about. */
export const KEY = 1;

export function toJsonLines(t: TableRun): string {
  const out: string[] = [jsonCompact({ kind: "table", program: t.program.name, rules: t.program.rules })];
  for (const s of t.skipped) out.push(jsonCompact({ kind: "skip", machine: s.machine, state: s.state, event: s.event, why: s.why }));
  for (const l of t.lines) {
    out.push(jsonCompact({
      kind: "line", machine: l.machine, state: l.state, fields: l.fields, now: l.now, event: l.event, tier: l.tier, payload: l.payload,
      result: l.target !== null ? { target: l.target, fields: l.after } : "refused", reason: l.reason,
    }));
  }
  return out.join("\n") + "\n";
}

/** Every combination of the domains, the first domain varying slowest; an absent (null) field is kept as null. */
function product(domains: [string, V[]][]): Map<string, V>[] {
  let acc: Map<string, V>[] = [new Map()];
  for (const [name, values] of domains) acc = acc.flatMap((m) => values.map((v) => new Map(m).set(name, v)));
  return acc;
}

function usesRead(s: Spec): boolean {
  switch (s.k) {
    case "exists": return true;
    case "not": return usesRead(s.spec);
    case "all":
    case "any": return s.specs.some(usesRead);
    case "cmp": return s.a.k === "read" || s.b.k === "read";
    default: return false;
  }
}

function usesNow(s: Spec): boolean {
  switch (s.k) {
    case "not": return usesNow(s.spec);
    case "all":
    case "any": return s.specs.some(usesNow);
    case "cmp": return s.a.k === "now" || s.b.k === "now";
    case "rule": return s.clock;
    default: return false;
  }
}

export function buildTable(program: Program): TableRun {
  const kernel = new Kernel(program);
  const lines: TableLine[] = [];
  const skipped: TableSkip[] = [];
  for (const m of program.machines.values()) {
    // the arrows the kernel takes on an event: none for a final state or an ignored event
    const taken = (s: StateDef, e: string): Trans[] => (s.final || s.ignore.has(e) ? [] : s.on.get(e) ?? []);
    const why = (t: Trans): string[] => {
      const steps = t.actions.flatMap((a) => m.actions.get(a) ?? []);
      const g = t.guard !== null ? m.guards.get(t.guard) : undefined;
      const out: string[] = [];
      if (g && (g.reads.length > 0 || usesRead(g.spec))) out.push("reads");
      if (steps.some((x) => x.k === "spawn")) out.push("spawn");
      if (steps.some((x) => x.k === "send")) out.push("send");
      return out;
    };
    const single: [StateDef, EventDef][] = [];
    let now = false;
    for (const s of m.states.values()) for (const e of m.events.values()) {
      const alts = taken(s, e.name);
      const whys = alts.flatMap(why).filter((x, i, all) => all.indexOf(x) === i);
      if (whys.length) { skipped.push({ machine: m.name, state: s.name, event: e.name, why: whys }); continue; }
      single.push([s, e]);
      for (const t of alts) {
        if (t.guard !== null && usesNow(m.guards.get(t.guard)!.spec)) now = true;
        if (t.actions.some((a) => (m.actions.get(a) ?? []).some((x) => (x.k === "set" && x.value.k === "now") || (x.k === "reduce" && x.clock) || (x.k === "effect" && x.payload.some((p) => p[1].k === "now"))))) now = true;
      }
    }
    const clocks = now ? (program.bounds.clock.length ? program.bounds.clock : [0]) : [program.now0];
    const fieldDomains: [string, V[]][] = [...m.context].map(([n, ty]) => [n, n === m.key ? [KEY] : (program.domain(n, ty).length ? program.domain(n, ty) : [0])]);
    const fieldSets = product(fieldDomains);
    for (const s of m.states.values()) {
      const mine = single.filter((x) => x[0] === s).map((x) => x[1]);
      if (mine.length === 0) continue;
      for (const fields of fieldSets) for (const at of clocks) for (const e of mine) {
        const payloads = e.tier === "env" ? [new Map<string, V>()] : product([...e.payload].map(([n, t]) => [n, program.domain(n, t)]));
        for (const payload of payloads) {
          const ref = program.ref(m.name, KEY);
          const world: World = emptyWorld(at);
          world.rows.set(ref, { state: s.name, fields });
          const present = new Map([...payload].filter(([, v]) => v !== null));
          const o = e.tier === "outside" ? kernel.commit(world, send(m.name, KEY, e.name, present))
            : e.tier === "env" ? kernel.commit(world, env(m.name, KEY, e.name))
            : kernel.deliver(world, m.name, KEY, e.name, present);
          const row = o.world.rows.get(ref);
          lines.push({ machine: m.name, state: s.name, fields, now: at, event: e.name, tier: e.tier, payload, target: o.applied ? row?.state ?? null : null, after: o.applied ? row?.fields ?? null : null, reason: o.reason });
        }
      }
    }
  }
  return { program, lines, skipped };
}

