// The questions the oracle asks, derived from the program alone: which (state, event) pairs are one instance's own, and every
// (machine, state, fields, now, event, payload) within the bounds. The kernel's table must hold exactly these questions, no more and no fewer;
// nothing here reads the table.

// deno-lint-ignore no-explicit-any
type Json = any;

const usesRead = (s: Json, reads: Set<string>): boolean => {
  if ("exists" in s) return true;
  if ("not" in s) return usesRead(s.not, reads);
  if ("all" in s) return s.all.some((x: Json) => usesRead(x, reads));
  if ("anyOf" in s) return s.anyOf.some((x: Json) => usesRead(x, reads));
  if ("cmp" in s) return [s.cmp[1], s.cmp[2]].some((e) => typeof e === "string" && e.includes(".") && !e.startsWith("$") && reads.has(e.slice(0, e.indexOf("."))));
  return false;
};
/** Whether the guard reads the clock: a spec comparing `$now`, or a rule that declares it. */
export const usesNowGuard = (g: Json): boolean => (g.rule ? g.rule.clock : usesNowSpec(g.spec));
const usesNowSpec = (s: Json): boolean => {
  if ("not" in s) return usesNowSpec(s.not);
  if ("all" in s) return s.all.some(usesNowSpec);
  if ("anyOf" in s) return s.anyOf.some(usesNowSpec);
  if ("cmp" in s) return s.cmp[1] === "$now" || s.cmp[2] === "$now";
  return false;
};

/** The arrows the kernel takes on an event in a state: none for a final state or an ignored event. */
export const taken = (st: Json, event: string): Json[] => (st.type === "final" || (st.meta?.ignore ?? []).includes(event) ? [] : st.on?.[event] ?? []);

/** The (state, event) pairs that are not one instance's own, with why (sorted): some alternative reads, spawns or sends. */
export function notComparable(machine: Json): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const reads = new Set<string>(Object.keys(machine.setup.reads ?? {}));
  for (const [state, st] of Object.entries<Json>(machine.config.states)) {
    for (const event of Object.keys(machine.setup.types.events)) {
      const why = new Set<string>();
      for (const alt of taken(st, event)) {
        const g = alt.guard ? machine.setup.guards[alt.guard] : undefined;
        if (g && ((g.reads ?? []).length > 0 || (g.spec && usesRead(g.spec, reads)))) why.add("reads");
        const steps = (alt.actions ?? []).flatMap((a: string) => machine.setup.actions[a] ?? []);
        if (steps.some((x: Json) => "spawn" in x)) why.add("spawn");
        if (steps.some((x: Json) => "send" in x)) why.add("send");
      }
      if (why.size) out.set(`${state}\u0000${event}`, [...why].sort());
    }
  }
  return out;
}

const canon = (o: Record<string, Json>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
/** A question as a string: the same for the same question, whatever the order of its keys. */
export const keyOf = (q: { machine: string; state: string; fields: Record<string, Json>; now: number; event: string; payload: Record<string, Json> }) =>
  JSON.stringify([q.machine, q.state, canon(q.fields), q.now, q.event, canon(q.payload)]);

const product = (domains: [string, Json[]][]): Record<string, Json>[] =>
  domains.reduce<Record<string, Json>[]>((acc, [n, vs]) => acc.flatMap((m) => vs.map((v) => ({ ...m, [n]: v }))), [{}]);

/** Every question within the bounds, for the pairs that are one instance's own. */
export function questions(program: Json, name: string, machine: Json, skipped: Map<string, string[]>): string[] {
  const b = program.bounds;
  const domain = (n: string, ty: string): Json[] => {
    const base: number[] = b.values?.[n] ?? b.contacts ?? [];
    return ty === "bool" ? [false, true] : ty === "int?" ? [null, ...base] : base;
  };
  const types = machine.setup.types;
  const fieldSets = product(Object.entries<string>(types.context).map(([n, ty]) => [n, n === types.key ? [1] : (() => { const d = domain(n, ty); return d.length ? d : [0]; })()]));
  const pairs: [Json, string][] = [];
  let usesNow = false;
  for (const [state, st] of Object.entries<Json>(machine.config.states)) {
    for (const event of Object.keys(types.events)) {
      if (skipped.has(`${state}\u0000${event}`)) continue;
      pairs.push([state, event]);
      for (const alt of taken(st, event)) {
        if (alt.guard && usesNowGuard(machine.setup.guards[alt.guard])) usesNow = true;
        for (const step of (alt.actions ?? []).flatMap((a: string) => machine.setup.actions[a] ?? [])) {
          if ("set" in step && Object.values(step.set).includes("$now")) usesNow = true;
          if ("reduce" in step && step.reduce.clock) usesNow = true;
          if ("effect" in step && Object.values(step.payload ?? {}).includes("$now")) usesNow = true;
        }
      }
    }
  }
  const clock: number[] = b.clock ?? [];
  const clocks = usesNow ? (clock.length ? clock : [0]) : [clock[0] ?? 0];
  const out: string[] = [];
  for (const state of Object.keys(machine.config.states)) {
    for (const fields of fieldSets) for (const now of clocks) for (const [s, event] of pairs) {
      if (s !== state) continue;
      const e = types.events[event];
      const payloads = e.tier === "env" ? [{}] : product(Object.entries<string>(e.payload).map(([n, ty]) => [n, domain(n, ty)]));
      for (const payload of payloads) out.push(keyOf({ machine: name, state, fields, now, event, payload }));
    }
  }
  return out;
}
