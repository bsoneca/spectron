// A lowered machine (schema/program.cue, #Machine) as what pronto's reducer compiler and runtime accept: a `MechaReducerMachine`
// and the Jessie source of its rules. Nothing here is pronto's: it is written from the lowered program, which is data.
//
//  - a guard's spec becomes a boolean rule, one per (guard, event), so each rule's contract reads only what its event carries;
//  - an action's `set` steps become one `reduce` rule per (event, action list), a single object expression in which a field set earlier
//    in the list is read back as what was set, as the kernel's steps do;
//  - an `int?` field is an integer that holds SENTINEL while it is absent, in the state and in a payload: a comparison on it is false
//    for an absent operand, as the kernel's is;
//  - the ordered guarded alternatives of an event are ONE arrow to a transit state (guarded by the disjunction of the alternatives'
//    guards), and the transit state's `always` list carries the alternatives in order, each with its own target and reduce. XState takes
//    the first `always` arrow whose guard holds, so the first alternative that holds wins, as in the kernel; when none holds the first arrow's guard
//    refuses the event. pronto's runtime hands an `always` arrow the same event it hands the first arrow, so the rules read the payload.
//
//  - a guard that is a rule (`rule`, in the machine's rules file) is not translated: the author's rule is called, from a one-line rule of this machine's
//    contract (the same payload fields and clock it declares). The file's own `project` and `invariant` are about whole states and are replaced by neutral ones.
//  - an action that is a rule (`reduce`) is the arrow's own reducer: the author's function is called with the whole state, as pronto calls a machine's reducer,
//    under a contract that reads the declared payload (and `_time`) and writes the declared fields. The kernel hands the same function only what it declares reading.
//
// Time: pronto's `_time` is in milliseconds, as a rule is handed it; `$now` is the step's time in the program's own unit (`bounds.clockMs` milliseconds), so a data spec reads `_time / clockMs`.
// Not translated: `exists` guards, reads, spawn and send. A (state, event) pair whose alternatives use one is left out of the machine;
// the kernel names it in its table as skipped, and the oracle compares nothing there.

export const SENTINEL = -9007199254740991;
const INT = { type: "integer", min: -9007199254740991, max: 9007199254740991 };
const BOOL = { type: "boolean" };

type Ty = "int" | "bool" | "int?";
// deno-lint-ignore no-explicit-any
type Json = any;

export type Built = {
  // the machine as pronto's reducer compiler takes it
  spec: Json;
  // the Jessie source of its rules
  source: string;
  // the phase a step lands in is a state of the program, or a transit state
  transit: Set<string>;
  // each (state, event) pair of the program that the machine takes an arrow for
  pairs: Set<string>;
};

const ident = (s: string) => /^[A-Za-z_$][\w$]*$/.test(s);

/** `authored` is the text of the machine's rules file, when it has one: a function body that returns the rules. */
export function build(machine: Json, skipped: Set<string>, authored?: string, clockMs = 3600000): Built {
  const types = machine.setup.types;
  const ctx: Record<string, Ty> = types.context;
  const events: Record<string, { tier: string; payload: Record<string, Ty> }> = types.events;
  const guards: Record<string, { spec?: Json; rule?: { name: string; event: string[]; clock: boolean } }> = machine.setup.guards;
  if ((Object.values(guards).some((g) => g.rule) || Object.values(machine.setup.actions as Record<string, Json[]>).some((steps) => steps.some((x) => "reduce" in x))) && authored === undefined) throw new Error(`${machine.config.id}: a guard is a rule, and the rules file was not given`);
  /** The guard's truth as an expression over `context` and `event`: a spec translated, or the author's rule called. */
  const truth = (guard: string, event: string, uses: Set<string>): string => {
    const g = guards[guard];
    if (g.rule) {
      for (const f of g.rule.event) uses.add(f);
      if (g.rule.clock) uses.add("_time");
      return `authored.${g.rule.name}({context, event}) === true`;
    }
    return spec(g.spec, event, uses);
  };
  const actions: Record<string, Json[]> = machine.setup.actions;
  const shape = (t: Ty) => (t === "bool" ? BOOL : INT);
  if ("phase" in ctx) throw new Error(`${machine.config.id}: a context field named phase`);

  // A rule is named by its place in this list, and found again by what it is (its kind, event, and guard or actions, or state): two rules
  // that differ never share a name, whatever their parts are called.
  const rules = new Map<string, string>(); // name -> source of the arrow function
  const names = new Map<string, string>(); // structural identity -> name
  const nameOf = (identity: unknown[]): [string, boolean] => {
    const key = JSON.stringify(identity);
    const known = names.get(key);
    if (known) return [known, true];
    const name = `${identity[0]}${names.size}`;
    names.set(key, name);
    return [name, false];
  };
  const contracts: Record<string, { reads: string[]; writes?: string[]; reason?: string }> = {};

  // ---- expressions
  type Operand = { js: string; ty: "int" | "bool"; present?: string };
  const operand = (e: string | number | boolean, event: string, own: Map<string, Operand>, uses: Set<string>): Operand => {
    if (typeof e === "number") return { js: String(e), ty: "int" };
    if (typeof e === "boolean") return { js: String(e), ty: "bool" };
    if (e === "$now") { uses.add("_time"); return { js: clockMs === 1 ? "event._time" : `(event._time / ${clockMs})`, ty: "int" }; }
    if (e.startsWith("$event.")) {
      const f = e.slice("$event.".length);
      const t = events[event]?.payload[f];
      if (t === undefined) throw new Error(`${machine.config.id}: ${e} is no payload field of ${event}`);
      uses.add(f);
      return t === "bool" ? { js: `event.${f}`, ty: "bool" } : { js: `event.${f}`, ty: "int", present: `event.${f} !== ${SENTINEL}` };
    }
    if (e.includes(".") && !(e in ctx)) throw new Error(`${machine.config.id}: ${e} reads another instance`);
    const t = ctx[e];
    if (t === undefined) throw new Error(`${machine.config.id}: ${e} is no field of the context`);
    const set = own.get(e);
    if (set) return set;
    return t === "bool" ? { js: `context.${e}`, ty: "bool" } : { js: `context.${e}`, ty: "int", present: `context.${e} !== ${SENTINEL}` };
  };
  const cmp: Record<string, string> = { "<": "<", "<=": "<=", "==": "===", "!=": "!==", ">=": ">=", ">": ">" };
  const spec = (s: Json, event: string, uses: Set<string>): string => {
    const none = new Map<string, Operand>();
    if ("field" in s) return ctx[s.field] === "bool" ? `context.${s.field} === true` : "false";
    if ("event" in s) {
      const t = events[event]?.payload[s.event];
      if (t === "bool") { uses.add(s.event); return `event.${s.event} === true`; }
      return "false";
    }
    if ("not" in s) return `!(${spec(s.not, event, uses)})`;
    if ("all" in s) return s.all.length ? `(${s.all.map((x: Json) => spec(x, event, uses)).join(" && ")})` : "true";
    if ("anyOf" in s) return s.anyOf.length ? `(${s.anyOf.map((x: Json) => spec(x, event, uses)).join(" || ")})` : "false";
    if ("cmp" in s) {
      const [op, a, b] = s.cmp;
      const x = operand(a, event, none, uses), y = operand(b, event, none, uses);
      if (x.ty !== "int" || y.ty !== "int") return "false"; // the kernel compares ints only
      return `(${[x.present, y.present, `${x.js} ${cmp[op]} ${y.js}`].filter(Boolean).join(" && ")})`;
    }
    throw new Error(`${machine.config.id}: ${JSON.stringify(s)} is a guard the oracle does not translate`);
  };

  // ---- rules
  const guardRule = (guard: string, event: string): string => {
    const [name, known] = nameOf(["g", event, guard]);
    if (!known) {
      const uses = new Set<string>();
      const body = truth(guard, event, uses);
      rules.set(name, `({context, event}) => ${body}`);
      contracts[name] = { reads: [...uses].sort(), reason: guard };
    }
    return name;
  };
  const reduceRule = (acts: string[], event: string): string | undefined => {
    const steps = acts.flatMap((a) => actions[a] ?? []);
    const sets = steps.filter((s) => "set" in s);
    for (const s of steps) if ("spawn" in s || "send" in s) throw new Error(`${machine.config.id}: ${JSON.stringify(s)} is an action the oracle does not translate`);
    const reduces = steps.filter((s) => "reduce" in s);
    if (reduces.length) {
      // an action's writes written as a rule: the author's rule is the arrow's reducer, called as it is with the whole state and the event
      if (reduces.length > 1 || sets.length) throw new Error(`${machine.config.id}: ${JSON.stringify(acts)} writes fields more than once in one move`);
      if (authored === undefined) throw new Error(`${machine.config.id}: an action is a rule, and the rules file was not given`);
      const r = reduces[0].reduce as { name: string; event: string[]; clock: boolean; writes: string[] };
      const [name, known] = nameOf(["do", event, acts]);
      if (!known) {
        rules.set(name, `({context, event}) => authored.${r.name}({context, event})`);
        contracts[name] = { reads: [...new Set([...r.event, ...(r.clock ? ["_time"] : [])])].sort(), writes: [...r.writes] };
      }
      return name;
    }
    if (!sets.length) return undefined;
    const [name, known] = nameOf(["do", event, acts]);
    if (!known) {
      const uses = new Set<string>();
      const own = new Map<string, Operand>();
      const writes: string[] = [];
      for (const s of sets) {
        for (const [f, e] of Object.entries(s.set as Record<string, string | number | boolean>)) {
          if (ctx[f] === undefined) throw new Error(`${machine.config.id}: set ${f} is no field of the context`);
          const v = operand(e, event, own, uses);
          // what a field holds once set, for the steps after it: the value, as a copy of its expression
          own.set(f, { js: `(${v.js})`, ty: ctx[f] === "bool" ? "bool" : "int", present: ctx[f] === "bool" ? undefined : `(${v.js}) !== ${SENTINEL}` });
          if (!writes.includes(f)) writes.push(f);
        }
      }
      const fields = writes.map((f) => `${f}: ${own.get(f)!.js}`).join(", ");
      rules.set(name, `({context, event}) => ({...context, ${fields}})`);
      contracts[name] = { reads: [...uses].sort(), writes };
    }
    return name;
  };

  // ---- the chart
  const states: Record<string, Json> = {};
  const transit = new Set<string>();
  const pairs = new Set<string>();
  const config = machine.config;
  for (const [name, st] of Object.entries<Json>(config.states)) {
    const final = st.type === "final";
    const ignore = new Set<string>(st.meta?.ignore ?? []);
    const on: Record<string, Json> = {};
    if (!final) {
      for (const [event, alts] of Object.entries<Json[]>(st.on ?? {})) {
        if (ignore.has(event) || skipped.has(`${name}\u0000${event}`)) continue;
        if (!events[event]) throw new Error(`${machine.config.id}: ${name} takes ${event}, which is no event`);
        pairs.add(`${name}\u0000${event}`);
        const arrow = (t: Json) => ({
          target: t.target,
          ...(t.guard ? { guard: [guardRule(t.guard, event)] } : {}),
          ...(reduce(t) ? { reduce: reduce(t) } : {}),
        });
        const reduce = (t: Json) => reduceRule(t.actions ?? [], event);
        if (alts.length === 1) {
          on[event] = arrow(alts[0]);
        } else if (alts.length > 1) {
          const via = `${name}__${event}`;
          if (via in config.states || transit.has(via)) throw new Error(`${machine.config.id}: ${via} is a state already`);
          transit.add(via);
          // the first arrow holds when any alternative does; the alternatives are then tried in order
          const unguarded = alts.some((t) => !t.guard);
          const [any] = nameOf(["any", event, name]);
          const uses = new Set<string>();
          if (!unguarded) {
            rules.set(any, `({context, event}) => (${alts.map((t) => truth(t.guard, event, uses)).join(" || ")})`);
            contracts[any] = { reads: [...uses].sort(), reason: "no_alternative" };
          }
          on[event] = { target: via, ...(unguarded ? {} : { guard: [any] }) };
          states[via] = { final: false, on: {}, always: alts.map(arrow) };
        }
      }
    }
    states[name] = { final, on };
  }
  // an event of a state is the arrow or nothing; ordering the transit states after the program's keeps the spec stable
  const order = [...Object.keys(config.states), ...transit];
  const orderedStates = Object.fromEntries(order.map((n) => [n, states[n]]));

  const specOut = {
    name: config.id,
    version: 1,
    fuel: 1000000,
    initial: config.initial,
    state: { type: "object", fields: { phase: { type: "string", maxLength: 128 }, ...Object.fromEntries(Object.entries(ctx).map(([f, t]) => [f, shape(t)])) } },
    view: { type: "object", fields: {} },
    contracts,
    events: Object.fromEntries(Object.entries(events).map(([n, e]) => [n, {
      tier: e.tier === "outside" ? "omnishell" : "mecha",
      payload: { type: "object", fields: Object.fromEntries(Object.entries(e.payload).map(([f, t]) => [f, shape(t)])) },
    }])),
    states: orderedStates,
  };
  for (const n of rules.keys()) if (!ident(n)) throw new Error(`${n} is not a rule name`);
  const body = [...rules].map(([n, f]) => `const ${n} = ${f};`).join("\n");
  const author = authored === undefined ? "" : `const authored = (() => {\n${authored}\n})();\n`;
  const source = `${author}const project = () => ({});\nconst invariant = () => true;\n${body}\nreturn {project, invariant${[...rules.keys()].map((n) => `, ${n}`).join("")}};`;
  return { spec: specOut, source, transit, pairs };
}
