// Check 1: the specification alone. The chart checks of every machine together, then a breadth-first exploration from the empty world (so each counterexample
// is a shortest sequence), counting every guard evaluation.
import { Kernel, NO_DROPPED_TRIGGERS, digest } from "./kernel.ts";
import type { Cmd, World } from "./kernel.ts";
import type { Expr, GuardDef, MachineDef, Program, ReduceS, Spec, Step } from "./program.ts";
import { sameRule } from "./program.ts";
import { ruleOf } from "./rules.ts";

export type ChartCheck = { check: string; ok: boolean; detail: string };
export type PropResult = { ok: boolean; ledger: Cmd[] | null; detail: string | null };

export type SpecResult = {
  program: Program;
  worlds: number;
  commits: number;
  chart: ChartCheck[];
  guardEvaluations: number;
  unreached: string[];
  properties: Map<string, PropResult>;
  /** False when the chart checks failed and exploration was skipped. */
  explored: boolean;
  /** True when `bounds.depth` stopped the exploration before a fixpoint. */
  depthLimited: boolean;
};

const holds = (): PropResult => ({ ok: true, ledger: null, detail: null });

export function explore(program: Program): SpecResult {
  const chart = chartChecks(program);
  if (!chart.every((c) => c.ok)) {
    const props = new Map<string, PropResult>();
    for (const n of [...program.properties.map((p) => p.name), NO_DROPPED_TRIGGERS]) props.set(n, holds());
    return { program, worlds: 0, commits: 0, chart, guardEvaluations: 0, unreached: [], properties: props, explored: false, depthLimited: false };
  }
  return run(program, chart);
}

function run(program: Program, chart: ChartCheck[]): SpecResult {
  const kernel = new Kernel(program);
  const parent: number[] = [];
  const cmds: (Cmd | null)[] = [];
  const depths: number[] = [];
  const seen = new Set<string>();
  const queue: (World | undefined)[] = [];
  const add = (world: World, par: number, cmd: Cmd | null) => {
    const d = digest(program, world);
    if (seen.has(d)) return;
    seen.add(d);
    parent.push(par);
    cmds.push(cmd);
    depths.push(par < 0 ? 0 : depths[par] + 1);
    queue.push(world);
  };
  const ledger = (index: number, last: Cmd | null): Cmd[] => {
    const out: Cmd[] = [];
    if (last) out.push(last);
    let i = index;
    while (parent[i] >= 0) {
      const c = cmds[i];
      if (c) out.push(c);
      i = parent[i];
    }
    return out.reverse();
  };

  const properties = new Map<string, PropResult>();
  for (const p of program.properties) properties.set(p.name, holds());
  properties.set(NO_DROPPED_TRIGGERS, holds());
  const witnesses = new Set<string>();
  let commits = 0;
  let depthLimited = false;
  const limit = program.bounds.depth;

  add(kernel.initialWorld(), -1, null);
  for (let head = 0; head < queue.length; head++) {
    const world = queue[head]!;
    queue[head] = undefined;
    if (limit !== null && depths[head] >= limit) { depthLimited = true; continue; }
    for (const cmd of kernel.enabledCommands(world)) {
      const o = kernel.commit(world, cmd);
      if (!o.applied) continue;
      commits++;
      for (const v of o.violations) if (properties.get(v.property)?.ok === true) properties.set(v.property, { ok: false, ledger: ledger(head, cmd), detail: v.detail });
      for (const [ref, st] of o.writes) witnesses.add(`${ref.machine}.${st}`);
      add(o.world, head, cmd);
    }
  }
  const unreached = [...program.machines.values()].flatMap((m) => [...m.states.keys()].map((s) => `${m.name}.${s}`)).filter((s) => !witnesses.has(s));
  return { program, worlds: parent.length, commits, chart, guardEvaluations: kernel.guardEvaluations, unreached, properties, explored: true, depthLimited };
}

// ---- chart checks ------------------------------------------------------------------------

const distinct = (xs: string[]) => xs.filter((x, i) => xs.indexOf(x) === i);

export function chartChecks(program: Program): ChartCheck[] {
  const machines = [...program.machines.values()];
  const check = (name: string, f: () => string[]): ChartCheck => {
    const problems = f();
    return { check: name, ok: problems.length === 0, detail: problems.length === 0 ? "ok" : problems.join("; ") };
  };
  return [
    check("1 reachable states, targets exist", () => reachable(machines)),
    check("2 final states have no moves", () => finals(machines)),
    check("3 every (state, event) is a move or an ignore, never both", () => complete(machines)),
    check("4 names, reads and read references resolve", () => names(program, machines)),
    check("5 inside events have senders, inside spawns a spawner", () => triggers(program, machines)),
    check("6 reads are used, properties name what exists", () => properties(program, machines)),
  ];
}

function reachable(machines: MachineDef[]): string[] {
  return machines.flatMap((m) => {
    const problems: string[] = [];
    if (!m.states.has(m.initial)) problems.push(`${m.name}: initial ${m.initial} is not a state`);
    for (const s of m.startIn ?? []) if (!m.states.has(s)) problems.push(`${m.name}: startIn ${s} is not a state`);
    for (const s of m.states.values()) for (const [ev, ts] of s.on) for (const t of ts) if (!m.states.has(t.target)) problems.push(`${m.name}: ${s.name}.${ev} targets ${t.target}, not a state of ${m.name}`);
    // seeds: where an instance can be born (initial, and every startIn state)
    const seeds = new Set([m.initial, ...(m.startIn ?? [])].filter((s) => m.states.has(s)));
    const seen = new Set(seeds);
    const todo = [...seeds];
    while (todo.length) {
      const s = todo.shift()!;
      for (const ts of m.states.get(s)?.on.values() ?? []) for (const t of ts) if (m.states.has(t.target) && !seen.has(t.target)) { seen.add(t.target); todo.push(t.target); }
    }
    for (const s of m.states.keys()) if (!seen.has(s)) problems.push(`${m.name}: state ${s} is not reachable from ${m.initial}`);
    return problems;
  });
}

function finals(machines: MachineDef[]): string[] {
  return machines.flatMap((m) => [...m.states.values()].filter((s) => s.final).flatMap((s) => [...s.on.keys()].map((ev) => `${m.name}: final state ${s.name} has a move on ${ev}`)));
}

function complete(machines: MachineDef[]): string[] {
  return machines.flatMap((m) => {
    const problems: string[] = [];
    for (const s of [...m.states.values()].filter((x) => !x.final)) for (const e of m.events.values()) {
      const moved = s.on.has(e.name);
      const ignored = s.ignore.has(e.name);
      // An env event is the rest of the row's life: a state with no arrow for it simply has none.
      if (!moved && !ignored && e.tier !== "env") problems.push(`${m.name}: ${s.name} neither moves nor ignores ${e.name}`);
      if (moved && ignored) problems.push(`${m.name}: ${s.name} both moves and ignores ${e.name}`);
    }
    return problems;
  });
}

function specNames(s: Spec): Spec[] {
  switch (s.k) {
    case "not": return [s, ...specNames(s.spec)];
    case "all":
    case "any": return [s, ...s.specs.flatMap(specNames)];
    default: return [s];
  }
}

function exprs(s: Step): Expr[] {
  switch (s.k) {
    case "set": return [s.value];
    case "reduce": return [];
    case "effect": return s.payload.map((p) => p[1]);
    case "spawn": return [s.key, ...s.input.map((p) => p[1])];
    case "send": return [s.key];
  }
}

function names(program: Program, machines: MachineDef[]): string[] {
  return machines.flatMap((m) => {
    const problems: string[] = [];
    if (!m.context.has(m.key)) problems.push(`${m.name}: key ${m.key} is not a field`);
    for (const n of m.input) if (!m.context.has(n)) problems.push(`${m.name}: input ${n} is not a field`);
    for (const r of m.reads.values()) {
      const of = program.machines.get(r.of);
      if (!of) { problems.push(`${m.name}.${r.name}: reads machine ${r.of}, not in the program`); continue; }
      for (const s of r.states) if (!of.states.has(s)) problems.push(`${m.name}.${r.name}: ${s} is not a state of ${of.name}`);
      for (const [their, my] of r.match) {
        if (!of.context.has(their)) problems.push(`${m.name}.${r.name}: ${their} is not a field of ${of.name}`);
        if (!m.context.has(my)) problems.push(`${m.name}.${r.name}: ${my} is not a field of ${m.name}`);
      }
      if (r.within && !of.context.has(r.within.field)) problems.push(`${m.name}.${r.name}: ${r.within.field} is not a field of ${of.name}`);
      if (r.orderBy !== null) {
        if (!of.context.has(r.orderBy)) problems.push(`${m.name}.${r.name}: orderBy ${r.orderBy} is not a field of ${of.name}`);
        else if (of.context.get(r.orderBy) === "bool") problems.push(`${m.name}.${r.name}: orderBy ${r.orderBy} is not an int field of ${of.name}`);
      }
    }
    for (const g of m.guards.values()) {
      for (const r of g.reads) if (!m.reads.has(r)) problems.push(`${m.name}.${g.name}: names a read ${r} that ${m.name} does not declare`);
      for (const s of specNames(g.spec)) {
        switch (s.k) {
          case "field":
            if (m.context.get(s.field) !== "bool") problems.push(`${m.name}.${g.name}: field ${s.field} is not a bool of ${m.name}`);
            break;
          case "exists":
            if (!g.reads.includes(s.read)) problems.push(`${m.name}.${g.name}: exists ${s.read}, which the guard does not read`);
            break;
          case "cmp":
            for (const e of [s.a, s.b]) {
              if (e.k === "own") {
                if (!m.context.has(e.name)) problems.push(`${m.name}.${g.name}: cmp names ${e.name}, not a field of ${m.name}`);
              } else if (e.k === "read") {
                const read = m.reads.get(e.read);
                if (!g.reads.includes(e.read)) problems.push(`${m.name}.${g.name}: cmp names ${e.read}.${e.field}, but the guard does not read ${e.read}`);
                else if (read && program.machines.get(read.of)?.context.has(e.field) === false) problems.push(`${m.name}.${g.name}: cmp names ${e.read}.${e.field}, not a field of ${read.of}`);
              }
            }
            break;
          case "rule":
            if (m.rules === null) problems.push(`${m.name}.${g.name}: is a rule, and ${m.name} names no rules file`);
            for (const f of s.fields) if (!m.context.has(f)) problems.push(`${m.name}.${g.name}: rule ${s.rule} reads ${f}, not a field of ${m.name}`);
            if (g.reads.length) problems.push(`${m.name}.${g.name}: a rule reads nothing of other instances`);
            break;
        }
      }
    }
    for (const g of m.guards.values()) {
      const r = ruleOf(g.spec);
      if (!r) continue;
      let other: { name: string } | undefined;
      for (const o of m.guards.values()) {
        const or = ruleOf(o.spec);
        if (o.name < g.name && or && or.rule === r.rule && !sameRule(or, r)) { other = o; break; }
      }
      if (other) problems.push(`${m.name}.${g.name}: names rule ${r.rule} with other reads than ${other.name} does`);
    }
    if (m.rules !== null && ![...m.guards.values()].some((g) => ruleOf(g.spec) !== null) && ![...m.actions.values()].some((steps) => steps.some((x) => x.k === "reduce"))) problems.push(`${m.name}: names the rules file ${m.rules} and no guard or action is a rule`);
    for (const [a, steps] of m.actions) {
      const reduces = steps.filter((x): x is ReduceS => x.k === "reduce");
      if (reduces.length > 1) problems.push(`${m.name}.${a}: is more than one rule: an action's writes are one rule`);
      if (reduces.length && steps.some((x) => x.k === "set")) problems.push(`${m.name}.${a}: writes both as a rule and as set steps: an action's writes are one or the other`);
      for (const x of reduces) {
        if (m.rules === null) problems.push(`${m.name}.${a}: is a rule, and ${m.name} names no rules file`);
        for (const f of x.fields) if (!m.context.has(f)) problems.push(`${m.name}.${a}: rule ${x.rule} reads ${f}, not a field of ${m.name}`);
        if (x.writes.length === 0) problems.push(`${m.name}.${a}: rule ${x.rule} writes no field`);
        for (const f of x.writes) if (!m.context.has(f)) problems.push(`${m.name}.${a}: rule ${x.rule} writes ${f}, not a field of ${m.name}`);
      }
    }
    for (const st of m.states.values()) {
      for (const e of st.ignore) if (!m.events.has(e)) problems.push(`${m.name}: ${st.name} ignores ${e}, not an event of ${m.name}`);
      for (const [ev, ts] of st.on) {
        const event = m.events.get(ev);
        if (!event) { problems.push(`${m.name}: ${st.name}.${ev} is not an event of ${m.name}`); continue; }
        for (const t of ts) {
          let g: GuardDef | null = null;
          if (t.guard !== null) {
            g = m.guards.get(t.guard) ?? null;
            if (g === null) problems.push(`${m.name}: ${st.name}.${ev} names guard ${t.guard}, not a guard of ${m.name}`);
          }
          if (g) for (const s of specNames(g.spec)) {
            if (s.k === "event" && !event.payload.has(s.event)) problems.push(`${m.name}.${g.name}: payload ${s.event} is not carried by ${ev}`);
            if (s.k === "cmp") for (const e of [s.a, s.b]) if (e.k === "event" && !event.payload.has(e.name)) problems.push(`${m.name}.${g.name}: cmp names payload ${e.name}, not carried by ${ev}`);
            if (s.k === "rule") for (const f of s.event) if (!event.payload.has(f)) problems.push(`${m.name}.${g.name}: rule ${s.rule} reads payload ${f}, not carried by ${ev}`);
          }
          if (t.actions.filter((a) => m.actions.get(a)?.some((x) => x.k === "reduce")).length > 0 && t.actions.filter((a) => m.actions.get(a)?.some((x) => x.k === "reduce" || x.k === "set")).length > 1) problems.push(`${m.name}: ${st.name}.${ev} runs an action that is a rule and another that writes fields: an event updates the context once`);
          for (const a of t.actions) {
            const steps = m.actions.get(a);
            if (!steps) { problems.push(`${m.name}: ${st.name}.${ev} names action ${a}, not an action of ${m.name}`); continue; }
            for (const step of steps) {
              if (step.k === "reduce") for (const f of step.event) if (!event.payload.has(f)) problems.push(`${m.name}.${a}: rule ${step.rule} reads payload ${f}, not carried by ${ev}`);
              for (const e of exprs(step)) {
                if (e.k === "own") { if (!m.context.has(e.name)) problems.push(`${m.name}.${a}: ${e.name} is not a field of ${m.name}`); }
                else if (e.k === "read") { if (!g?.reads.includes(e.read)) problems.push(`${m.name}.${a}: reads ${e.read}, which the guard of ${st.name}.${ev} does not declare`); }
                else if (e.k === "event") { if (!event.payload.has(e.name)) problems.push(`${m.name}.${a}: payload ${e.name} is not carried by ${ev}`); }
              }
              if (step.k === "set" && !m.context.has(step.field)) problems.push(`${m.name}.${a}: sets ${step.field}, not a field of ${m.name}`);
            }
          }
        }
      }
    }
    return distinct(problems);
  });
}

function triggers(program: Program, machines: MachineDef[]): string[] {
  const problems: string[] = [];
  const steps: Step[] = machines.flatMap((m) => [...m.states.values()].flatMap((st) => [...st.on.values()].flat().flatMap((t) => t.actions.flatMap((a) => m.actions.get(a) ?? []))));
  for (const s of steps) {
    if (s.k === "send") {
      const tm = program.machines.get(s.machine);
      const e = tm?.events.get(s.event);
      if (!tm) problems.push(`send targets ${s.machine}, not a machine of the program`);
      else if (!e) problems.push(`send ${s.machine}.${s.event}: not an event of ${s.machine}`);
      else if (e.tier !== "inside") problems.push(`send ${s.machine}.${s.event}: not an inside event`);
    }
    if (s.k === "spawn") {
      const tm = program.machines.get(s.machine);
      if (!tm) { problems.push(`spawn targets ${s.machine}, not a machine of the program`); continue; }
      if (tm.spawnedBy !== "inside") problems.push(`spawn ${s.machine}: not an inside-spawned machine`);
      const supplied = s.input.map((p) => p[0]);
      for (const n of tm.input) if (tm.context.get(n) === "int" && !supplied.includes(n)) problems.push(`spawn ${s.machine}: does not supply required input ${n}`);
      for (const n of supplied) if (!tm.input.includes(n)) problems.push(`spawn ${s.machine}: supplies ${n}, which is not an input of ${s.machine}`);
    }
  }
  for (const m of machines) {
    for (const e of m.events.values()) {
      if (e.tier === "inside" && !steps.some((s) => s.k === "send" && s.machine === m.name && s.event === e.name)) problems.push(`${m.name}.${e.name} is inside but nothing sends it`);
      if (e.tier === "env" && e.payload.size > 0) problems.push(`${m.name}.${e.name} is an env event and carries a payload`);
    }
    if (m.spawnedBy === "inside" && !steps.some((s) => s.k === "spawn" && s.machine === m.name)) problems.push(`${m.name} is spawned from inside but nothing spawns it`);
  }
  return problems;
}

function properties(program: Program, machines: MachineDef[]): string[] {
  const problems: string[] = [];
  for (const m of machines) for (const r of m.reads.values()) if (![...m.guards.values()].some((g) => g.reads.includes(r.name))) problems.push(`${m.name}.${r.name}: no guard uses this read`);
  for (const c of program.coverage.keys()) if (!program.machines.has(c)) problems.push(`coverage names ${c}, not a machine`);
  const whereFields = (machine: MachineDef, s: Spec | null): string[] => {
    if (s === null) return [];
    switch (s.k) {
      case "field": return machine.context.has(s.field) ? [] : [`${machine.name} has no field ${s.field}`];
      case "not": return whereFields(machine, s.spec);
      case "all":
      case "any": return s.specs.flatMap((x) => whereFields(machine, x));
      default: return [`a where clause may only name fields: ${describeSpec(s)}`];
    }
  };
  for (const p of program.properties) {
    const source = (machine: string, event: string, guard: string, same: string, every: { machine: string; state: string; where: Spec | null }) => {
      const sm = program.machines.get(machine);
      if (!sm) { problems.push(`${p.name}: machine ${machine} is not in the program`); return; }
      if (!sm.events.has(event)) problems.push(`${p.name}: ${event} is not an event of ${machine}`);
      if (!sm.guards.has(guard)) problems.push(`${p.name}: ${guard} is not a guard of ${machine}`);
      if (!sm.context.has(same)) problems.push(`${p.name}: ${machine} has no field ${same}`);
      const em = program.machines.get(every.machine);
      if (!em) { problems.push(`${p.name}: machine ${every.machine} is not in the program`); return; }
      if (!em.context.has(same)) problems.push(`${p.name}: ${em.name} has no field ${same}`);
      if (!em.states.has(every.state)) problems.push(`${p.name}: ${every.state} is not a state of ${em.name}`);
      if (![...sm.states.values()].some((st) => st.on.get(event)?.some((t) => t.guard === guard))) problems.push(`${p.name}: no move of ${machine} on ${event} uses ${guard}`);
      problems.push(...whereFields(em, every.where).map((x) => `${p.name}: ${x}`));
    };
    switch (p.k) {
      case "tracesTo":
      case "fresh":
        source(p.machine, p.event, p.guard, p.same, p.every);
        break;
      case "atMost": {
        const pm = program.machines.get(p.machine);
        if (!pm) problems.push(`${p.name}: machine ${p.machine} is not in the program`);
        else if (![...pm.states.values()].some((st) => [...st.on.values()].flat().some((t) => t.actions.some((a) => pm.actions.get(a)?.some((x) => x.k === "effect" && x.name === p.effect))))) problems.push(`${p.name}: no move of ${p.machine} emits ${p.effect}`);
        break;
      }
      case "stays": {
        const pm = program.machines.get(p.machine);
        if (!pm) problems.push(`${p.name}: machine ${p.machine} is not in the program`);
        else for (const s of p.states) if (!pm.states.has(s)) problems.push(`${p.name}: ${s} is not a state of ${p.machine}`);
        break;
      }
    }
  }
  return distinct(problems);
}

/** A spec as the reference kernel's data classes print it, for the one message that shows one (`a where clause may only name fields`). */
function describeSpec(s: Spec): string {
  const ex = (e: Expr): string => {
    switch (e.k) {
      case "now": return "Now";
      case "event": return `EventField(name=${e.name})`;
      case "own": return `OwnField(name=${e.name})`;
      case "read": return `ReadField(read=${e.read}, field=${e.field})`;
      case "lit": return `Lit(value=${e.value})`;
    }
  };
  switch (s.k) {
    case "field": return `FieldS(field=${s.field})`;
    case "event": return `EventS(event=${s.event})`;
    case "exists": return `ExistsS(read=${s.read})`;
    case "not": return `NotS(spec=${describeSpec(s.spec)})`;
    case "all": return `AllS(specs=[${s.specs.map(describeSpec).join(", ")}])`;
    case "any": return `AnyS(specs=[${s.specs.map(describeSpec).join(", ")}])`;
    case "cmp": return `CmpS(op=${s.op}, a=${ex(s.a)}, b=${ex(s.b)})`;
    case "rule": return `RuleS(machine=${s.machine}, rule=${s.rule}, fields=[${s.fields.join(", ")}], event=[${s.event.join(", ")}], clock=${s.clock})`;
  }
}


/** The exit status of check 1: 0 when every chart check passes and every property holds, 1 when one does not. */
export function specExit(r: SpecResult): number {
  return r.chart.every((c) => c.ok) && [...r.properties.values()].every((p) => p.ok) ? 0 : 1;
}
