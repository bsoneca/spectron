// The kernel: a pure function from (world, command) to a commit or a refusal. It runs on the program JSON; a `create` may name a start state (program
// `startIn`); `env` sends (tier "env", a move another writer makes); a read may order by a field; the property kind `stays`.
import { createHash } from "node:crypto";
import { cmpStr, show, showMap } from "./fmt.ts";
import type { V } from "./fmt.ts";
import type { EventDef, Expr, MachineDef, Program, ReadDef, ReduceS, Ref, Spec, Trans } from "./program.ts";
import { RulesError } from "./rules.ts";
import type { Rules } from "./rules.ts";

export type Cmd =
  | { k: "create"; machine: string; key: number; input: Map<string, V>; state: string | null }
  | { k: "send"; machine: string; key: number; event: string; payload: Map<string, V> }
  | { k: "env"; machine: string; key: number; event: string }
  | { k: "advance"; to: number };

export const create = (machine: string, key: number, input: Map<string, V> = new Map(), state: string | null = null): Cmd => ({ k: "create", machine, key, input, state });
export const send = (machine: string, key: number, event: string, payload: Map<string, V> = new Map()): Cmd => ({ k: "send", machine, key, event, payload });
export const env = (machine: string, key: number, event: string): Cmd => ({ k: "env", machine, key, event });
export const advance = (to: number): Cmd => ({ k: "advance", to });

export function describeCmd(c: Cmd): string {
  switch (c.k) {
    case "create": return `create ${c.machine}/${c.key} ${showMap(c.input)}` + (c.state !== null ? ` in ${c.state}` : "");
    case "send": return `send ${c.machine}/${c.key} ${c.event}` + (c.payload.size === 0 ? "" : ` ${showMap(c.payload)}`);
    case "env": return `env ${c.machine}/${c.key} ${c.event}`;
    case "advance": return `advance the clock to ${c.to}`;
  }
}

/** A command as the reports' JSON shows it. */
export function cmdJson(c: Cmd): Record<string, unknown> {
  switch (c.k) {
    case "create": return { create: { machine: c.machine, key: c.key, input: c.input, ...(c.state !== null ? { state: c.state } : {}) } };
    case "send": return { send: { machine: c.machine, key: c.key, event: c.event, payload: c.payload } };
    case "env": return { env: { machine: c.machine, key: c.key, event: c.event } };
    case "advance": return { advance: c.to };
  }
}

export type Violation = { property: string; detail: string };

/** A row: its state and its fields (an integer, a boolean, or null for an absent `int?`). */
export type Row = { state: string; fields: Map<string, V> };
export type Out = { ref: Ref; effect: string; payload: Map<string, V> };
/** Ghost: where a proof came from. `source` is the property source tag (machine.event.guard); `key` is what a world's key writes of it. */
export type Evid = { source: string; from: Ref; same: V; at: number; key: string };

/** The world: `now` (hours), the rows of every machine (insertion order kept), the outbox, and the ghost (when each row was entered; the evidence each holds). */
export type World = { now: number; rows: Map<Ref, Row>; outbox: Out[]; entered: Map<Ref, number>; evidence: Map<Ref, Evid[]> };

export const emptyWorld = (now: number): World => ({ now, rows: new Map(), outbox: [], entered: new Map(), evidence: new Map() });

const byOrd = (a: Ref, b: Ref) => a.ord - b.ord;
const payloadKey = (m: Map<string, V>): string => {
  let s = "";
  const names = [...m.keys()].sort(cmpStr);
  for (let i = 0; i < names.length; i++) s += (i ? "," : "") + names[i] + "=" + (m.get(names[i]) ?? "_");
  return s;
};

/** Canonical text of now, rows and the outbox as a multiset: equal keys, equal comparable worlds. */
export function worldKey(program: Program, w: World): string {
  let s = w.now + "|";
  const refs = [...w.rows.keys()].sort(byOrd);
  for (const ref of refs) {
    const r = w.rows.get(ref)!;
    s += ref.name + ":" + r.state + ":";
    const names = program.machine(ref.machine).sortedFields;
    for (let i = 0; i < names.length; i++) s += (i ? "," : "") + names[i] + "=" + (r.fields.get(names[i]) ?? "_");
    s += "|";
  }
  if (w.outbox.length) {
    const counts = new Map<string, number>();
    for (const o of w.outbox) {
      const k = `${o.ref.name}.${o.effect}:${payloadKey(o.payload)}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const k of [...counts.keys()].sort(cmpStr)) s += k + "x" + counts.get(k) + "|";
  }
  return s;
}

/** `worldKey` plus the ghost (entered, evidence): what exploration deduplicates on. */
export function fullKey(program: Program, w: World): string {
  let s = worldKey(program, w) + "#";
  for (const ref of [...w.entered.keys()].sort(byOrd)) s += ref.name + "@" + w.entered.get(ref) + ";";
  s += "#";
  for (const ref of [...w.evidence.keys()].sort(byOrd)) {
    const ev = w.evidence.get(ref)!;
    if (ev.length === 0) continue;
    s += ref.name + "=" + ev.map((e) => e.key).sort(cmpStr).join(";") + "|";
  }
  return s;
}

/** 128 bits of `fullKey`, so exploration keeps no strings. */
export const digest = (program: Program, w: World): string => createHash("md5").update(fullKey(program, w)).digest("base64");

/** One line per instance, in a report: the clock, then each row with its state and its fields (the key and absent ones left out), then the outbox. */
export function worldLine(program: Program, w: World): string {
  let s = `t=${w.now}  ` + [...w.rows.keys()].sort(byOrd).map((ref) => {
    const row = w.rows.get(ref)!;
    const key = program.machines.get(ref.machine)?.key;
    const shown = [...row.fields].filter(([k, v]) => k !== key && v !== null);
    return `${ref.name} ${row.state}` + (shown.length === 0 ? "" : " {" + shown.map(([k, v]) => `${k}=${show(v)}`).join(", ") + "}");
  }).join("  ");
  for (const o of w.outbox) s += `  [outbox ${o.ref.name} ${o.effect}]`;
  return s;
}

export type Outcome = {
  world: World;
  applied: boolean;
  /** "" when applied. */
  reason: string;
  violations: Violation[];
  dropped: string[];
  /** Every instance a commit wrote into (inserted or moved), in order, with the state it was entered in. */
  writes: [Ref, string][];
};

/** A guard evaluated while a delivery chose its arrow: the arrow it guards, its verdict and the values it was evaluated on (what `--where` reports; nothing is kept unless an observer is set). */
export type Tried = { arrow: number; guard: string; holds: boolean; fields: ReadonlyMap<string, V>; payload: ReadonlyMap<string, V>; reads: Map<string, Found>; now: number };
/** What the kernel did with one delivery: an instance spawned, or an event sent to one, with the arrows it tried. */
export type Delivery =
  | { k: "spawn"; ref: Ref; state: string; by: Ref | null }
  | { k: "send"; ref: Ref; state: string; event: string; by: Ref | null; outcome: "taken" | "ignored" | "final" | "no-arrow" | "none-held"; arrow: number | null; target: string | null; tried: Tried[] };

export const MAX_DELIVERIES = 16;
export const NO_DROPPED_TRIGGERS = "no_dropped_triggers";

class Refuse {
  constructor(readonly reason: string) {}
}

type SpawnD = { spawn: true; machine: MachineDef; key: number; input: Map<string, V>; cause: Ref | null; state: string | null };
type SendD = { spawn: false; machine: MachineDef; key: number; event: EventDef; payload: Map<string, V>; cause: Ref | null; fromOutside: boolean };
type Queued = SpawnD | SendD;
export type Found = [Ref, Row][];
const NO_READS: Map<string, Found> = new Map();
const NO_EVIDENCE: Evid[] = [];

function norm(v: unknown): V {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v;
  throw new Refuse(`value ${v} is neither an int nor a bool`);
}
function normMap(m: Map<string, V>): Map<string, V> {
  for (const v of m.values()) if (v !== null && typeof v !== "number" && typeof v !== "boolean") norm(v);
  return m;
}

export class Kernel {
  /** Every guard evaluation, refused commits included. */
  guardEvaluations = 0;
  /** Told of every delivery as it is made (a refused one included): null, and so free, unless a report asks (why.ts). */
  observer: ((d: Delivery) => void) | null = null;
  private readonly rules: Rules;
  private readonly payloads = new Map<EventDef, Map<string, V>[]>();
  private readonly inputs = new Map<MachineDef, Map<string, V>[]>();

  constructor(readonly program: Program, rules?: Rules) {
    this.rules = rules ?? program.answers;
  }

  initialWorld(): World {
    return emptyWorld(this.program.now0);
  }

  commit(world: World, cmd: Cmd): Outcome {
    try {
      return new Run(this, world).run(cmd);
    } catch (e) {
      if (e instanceof Refuse) return { world, applied: false, reason: e.reason, violations: [], dropped: [], writes: [] };
      throw e;
    }
  }

  /** One delivery of an event of any tier to an instance, as a `send` action would make it, with a refusal for an event the state does not take (a table line). */
  deliver(world: World, machine: string, key: number, event: string, payload: Map<string, V> = new Map()): Outcome {
    try {
      return new Run(this, world).delivery(machine, key, event, payload);
    } catch (e) {
      if (e instanceof Refuse) return { world, applied: false, reason: e.reason, violations: [], dropped: [], writes: [] };
      throw e;
    }
  }

  /** The worlds after each command of a sequence (refusals keep the world), for reports. */
  replay(cmds: Cmd[], from: World = this.initialWorld()): [Outcome, World][] {
    let w = from;
    return cmds.map((c) => {
      const o = this.commit(w, c);
      w = o.world;
      return [o, w];
    });
  }

  /** Commands enabled in a world, within bounds: creates (next unused key, in order; every start state), every outside event with every payload, env events, advances. */
  enabledCommands(world: World): Cmd[] {
    const p = this.program;
    const b = p.bounds;
    const out: Cmd[] = [];
    const refs = new Map<string, Ref[]>();
    for (const ref of world.rows.keys()) (refs.get(ref.machine) ?? refs.set(ref.machine, []).get(ref.machine)!).push(ref);
    for (const m of p.machines.values()) {
      const mine = refs.get(m.name) ?? [];
      if (m.spawnedBy === "outside" && mine.length < b.instances) {
        const states: (string | null)[] = m.startIn ?? [null];
        for (const input of this.inputsOf(m)) for (const s of states) out.push({ k: "create", machine: m.name, key: mine.length + 1, input, state: s });
      }
      for (const ref of mine) {
        for (const e of m.events.values()) {
          if (e.tier === "outside") for (const payload of this.payloadsOf(e)) out.push({ k: "send", machine: m.name, key: ref.key, event: e.name, payload });
          else if (e.tier === "env") out.push({ k: "env", machine: m.name, key: ref.key, event: e.name });
        }
      }
    }
    for (const c of b.clock) if (c > world.now) out.push({ k: "advance", to: c });
    return out;
  }

  private inputsOf(m: MachineDef): Map<string, V>[] {
    let v = this.inputs.get(m);
    if (!v) this.inputs.set(m, (v = product(m.input.map((n) => [n, this.program.domain(n, m.context.get(n) ?? "int")]))));
    return v;
  }

  private payloadsOf(e: EventDef): Map<string, V>[] {
    let v = this.payloads.get(e);
    if (!v) this.payloads.set(e, (v = product([...e.payload].map(([n, t]) => [n, this.program.domain(n, t)]))));
    return v;
  }

  /** The program the kernel runs, and the rules it asks. */
  rulesOf(): Rules {
    return this.rules;
  }

  /** @internal */
  evalGuard(s: Spec, event: string | null, fields: ReadonlyMap<string, V>, payload: ReadonlyMap<string, V>, rr: Map<string, Found>, now: number): boolean {
    switch (s.k) {
      case "cmp": {
        const a = this.operand(s.a, fields, payload, rr, now), b = this.operand(s.b, fields, payload, rr, now);
        if (typeof a !== "number" || typeof b !== "number") return false;
        switch (s.op) {
          case "<": return a < b;
          case "<=": return a <= b;
          case "==": return a === b;
          case "!=": return a !== b;
          case ">=": return a >= b;
          case ">": return a > b;
          default: throw new Error(`cmp operator ${s.op}`);
        }
      }
      case "field": return fields.get(s.field) === true;
      case "event": return payload.get(s.event) === true;
      case "exists": return (rr.get(s.read) ?? []).length > 0;
      case "not": return !this.evalGuard(s.spec, event, fields, payload, rr, now);
      case "all": return s.specs.every((x) => this.evalGuard(x, event, fields, payload, rr, now));
      case "any": return s.specs.some((x) => this.evalGuard(x, event, fields, payload, rr, now));
      case "rule":
        if (event === null) throw new Error("a rule is asked on an event");
        return this.rules.verdict(s, event, fields, payload, now);
    }
  }

  /** The new value of each field an action written as a rule writes (the rule is pronto's runtime's), the rule seeing only what it declares. @internal */
  reduce(step: ReduceS, event: string, fields: ReadonlyMap<string, V>, payload: ReadonlyMap<string, V>, now: number): Map<string, V> {
    return this.rules.reduce(step, event, fields, payload, now);
  }

  /** @internal */
  operand(e: Expr, fields: ReadonlyMap<string, V>, payload: ReadonlyMap<string, V>, rr: Map<string, Found>, now: number): V {
    switch (e.k) {
      case "now": return now;
      case "event": return payload.get(e.name) ?? null;
      case "own": return fields.get(e.name) ?? null;
      case "read": {
        const found = rr.get(e.read);
        if (!found) throw new Error(`read ${e.read} is not one of the guard's reads`);
        return found[0]?.[1].fields.get(e.field) ?? null;
      }
      case "lit": return e.value;
    }
  }
}

/** Every combination of the domains; a null value (an absent `int?`) leaves its key out of the map. */
export function product(domains: [string, V[]][]): Map<string, V>[] {
  let acc: Map<string, V>[] = [new Map()];
  for (const [name, values] of domains) {
    const next: Map<string, V>[] = [];
    for (const m of acc) for (const v of values) {
      if (v === null) next.push(m);
      else { const c = new Map(m); c.set(name, v); next.push(c); }
    }
    acc = next;
  }
  return acc;
}

class Run {
  private readonly rows: Map<Ref, Row>;
  private readonly entered: Map<Ref, number>;
  private readonly evidence: Map<Ref, Evid[]>;
  private readonly outboxNew: Out[] = [];
  private readonly dropped: string[] = [];
  /** refs written in this commit -> the state they are in now */
  private readonly touched = new Map<Ref, string>();
  /** refs that moved: first state before this commit */
  private readonly moved = new Map<Ref, string>();
  private readonly writes: [Ref, string][] = [];
  private readonly created = new Set<Ref>();
  private readonly now: number;
  private readonly program: Program;

  constructor(private readonly kernel: Kernel, private readonly start: World) {
    this.program = kernel.program;
    this.rows = new Map(start.rows);
    this.entered = new Map(start.entered);
    this.evidence = new Map(start.evidence);
    this.now = start.now;
  }

  run(cmd: Cmd): Outcome {
    const queue: Queued[] = [];
    switch (cmd.k) {
      case "advance":
        if (cmd.to <= this.now) throw new Refuse(`advance to ${cmd.to} is not after now=${this.now}`);
        return { world: { ...this.start, now: cmd.to }, applied: true, reason: "", violations: [], dropped: [], writes: [] };
      case "create": {
        const m = this.machine(cmd.machine);
        if (m.spawnedBy !== "outside") throw new Refuse(`${m.name} is spawned from inside`);
        for (const n of cmd.input.keys()) if (!m.input.includes(n)) throw new Refuse(`${n} is not an input of ${m.name}`);
        if (cmd.state !== null && (m.startIn === null || !m.startIn.includes(cmd.state))) throw new Refuse(`${m.name} cannot start in ${cmd.state}`);
        queue.push({ spawn: true, machine: m, key: cmd.key, input: normMap(cmd.input), cause: null, state: cmd.state });
        break;
      }
      case "send": {
        const m = this.machine(cmd.machine);
        const e = m.events.get(cmd.event);
        if (!e) throw new Refuse(`${m.name} has no event ${cmd.event}`);
        if (e.tier !== "outside") throw new Refuse(`${m.name}.${e.name} is not an outside event`);
        queue.push({ spawn: false, machine: m, key: cmd.key, event: e, payload: normMap(cmd.payload), cause: null, fromOutside: true });
        break;
      }
      case "env": {
        const m = this.machine(cmd.machine);
        const e = m.events.get(cmd.event);
        if (!e) throw new Refuse(`${m.name} has no event ${cmd.event}`);
        if (e.tier !== "env") throw new Refuse(`${m.name}.${e.name} is not an env event`);
        queue.push({ spawn: false, machine: m, key: cmd.key, event: e, payload: new Map(), cause: null, fromOutside: true });
        break;
      }
    }
    return this.drain(queue);
  }

  delivery(machineName: string, key: number, event: string, payload: Map<string, V>): Outcome {
    const m = this.machine(machineName);
    const e = m.events.get(event);
    if (!e) throw new Refuse(`${m.name} has no event ${event}`);
    return this.drain([{ spawn: false, machine: m, key, event: e, payload: normMap(payload), cause: null, fromOutside: true }]);
  }

  private drain(queue: Queued[]): Outcome {
    let deliveries = 0;
    for (let head = 0; head < queue.length; head++) {
      if (++deliveries > MAX_DELIVERIES) throw new Refuse(`trigger cycle: more than ${MAX_DELIVERIES} deliveries`);
      const d = queue[head];
      if (d.spawn) this.spawn(d);
      else this.sendTo(d, queue);
    }
    const world: World = {
      now: this.now,
      rows: this.rows,
      outbox: this.outboxNew.length ? [...this.start.outbox, ...this.outboxNew] : this.start.outbox,
      entered: this.entered,
      evidence: this.evidence,
    };
    return { world, applied: true, reason: "", violations: this.violations(), dropped: this.dropped, writes: this.writes };
  }

  private machine(name: string): MachineDef {
    const m = this.program.machines.get(name);
    if (!m) throw new Refuse(`no machine ${name}`);
    return m;
  }

  private spawn(d: SpawnD) {
    const ref = this.program.ref(d.machine.name, d.key);
    if (this.rows.has(ref)) throw new Refuse(`${ref.name} already exists`);
    const fields = new Map<string, V>();
    for (const [name, ty] of d.machine.context) {
      if (name === d.machine.key) fields.set(name, d.key);
      else if (d.input.has(name)) fields.set(name, d.input.get(name)!);
      else if (ty === "bool") fields.set(name, false);
      else if (ty === "int?") fields.set(name, null);
      else throw new Refuse(`${d.machine.name}.${name} is a required int that is neither the key nor an input`);
    }
    const state = d.state ?? d.machine.initial;
    this.kernel.observer?.({ k: "spawn", ref, state, by: d.cause });
    this.rows.set(ref, { state, fields });
    this.entered.set(ref, this.now);
    this.evidence.set(ref, d.cause ? this.evidence.get(d.cause) ?? NO_EVIDENCE : NO_EVIDENCE);
    this.touched.set(ref, state);
    this.created.add(ref);
    this.writes.push([ref, state]);
  }

  private sendTo(d: SendD, queue: Queued[]) {
    const ref = this.program.ref(d.machine.name, d.key);
    const inst = this.rows.get(ref);
    if (!inst) throw new Refuse(`no instance ${ref.name}`);
    const state = d.machine.states.get(inst.state);
    if (!state) throw new Error(`no state ${inst.state} in ${d.machine.name}`);
    let taken: Trans | null = null;
    let gRows = NO_READS;
    const tried: Tried[] | null = this.kernel.observer ? [] : null;
    let arrow: number | null = null;
    if (!state.final && !state.ignore.has(d.event.name)) {
      const arrows = state.on.get(d.event.name) ?? [];
      for (let ti = 0; ti < arrows.length; ti++) {
        const t = arrows[ti];
        if (t.guard === null) { taken = t; arrow = ti; break; }
        const g = d.machine.guards.get(t.guard);
        if (!g) throw new Error(`no guard ${t.guard} in ${d.machine.name}`);
        let rr = NO_READS;
        if (g.reads.length) {
          rr = new Map();
          for (const r of g.reads) {
            const def = d.machine.reads.get(r);
            if (!def) throw new Error(`no read ${r} in ${d.machine.name}`);
            rr.set(r, this.query(def, ref, inst.fields));
          }
        }
        this.kernel.guardEvaluations++;
        let holds: boolean;
        try {
          holds = this.kernel.evalGuard(g.spec, d.event.name, inst.fields, d.payload, rr, this.now);
        } catch (e) {
          if (e instanceof RulesError) throw new RulesError(`guard ${g.name} of ${d.machine.name}: ${e.message}`);
          throw e;
        }
        tried?.push({ arrow: ti, guard: g.name, holds, fields: inst.fields, payload: d.payload, reads: rr, now: this.now });
        if (holds) { taken = t; arrow = ti; gRows = rr; break; }
      }
    }
    if (tried !== null) {
      const outcome = state.final ? "final" : state.ignore.has(d.event.name) ? "ignored" : (state.on.get(d.event.name) ?? []).length === 0 ? "no-arrow" : taken === null ? "none-held" : "taken";
      this.kernel.observer!({ k: "send", ref, state: inst.state, event: d.event.name, by: d.cause, outcome, arrow, target: taken === null ? null : taken.target, tried });
    }
    if (taken === null) {
      const why = `${inst.state} ignores ${d.event.name}`;
      if (d.fromOutside) throw new Refuse(why);
      this.dropped.push(`dropped trigger: ${ref.name} ${why}`);
      return;
    }
    const fields = new Map(inst.fields);
    const value = (e: Expr): V => this.kernel.operand(e, fields, d.payload, gRows, this.now);
    for (const a of taken.actions) {
      const steps = d.machine.actions.get(a);
      if (!steps) throw new Error(`no action ${a} in ${d.machine.name}`);
      for (const step of steps) {
        switch (step.k) {
          case "set": fields.set(step.field, value(step.value)); break;
          case "reduce": {
            let written: Map<string, V>;
            try {
              written = this.kernel.reduce(step, d.event.name, fields, d.payload, this.now);
            } catch (e) {
              if (e instanceof RulesError) throw new RulesError(`action ${a} of ${d.machine.name}: ${e.message}`);
              throw e;
            }
            for (const [f, v] of written) fields.set(f, v);
            break;
          }
          case "effect": this.outboxNew.push({ ref, effect: step.name, payload: new Map(step.payload.map(([n, e]) => [n, value(e)])) }); break;
          case "spawn": queue.push({ spawn: true, machine: this.machine(step.machine), key: this.keyOf(value(step.key)), input: new Map(step.input.map(([n, e]) => [n, value(e)])), cause: ref, state: null }); break;
          case "send": {
            const tm = this.machine(step.machine);
            const ev = tm.events.get(step.event);
            if (!ev) throw new Error(`no event ${step.event} in ${tm.name}`);
            queue.push({ spawn: false, machine: tm, key: this.keyOf(value(step.key)), event: ev, payload: new Map(), cause: ref, fromOutside: false });
            break;
          }
        }
      }
    }
    // the evidence this row now holds: its own, its cause's and what the guard's reads hold (a set, in the order first met), and a proof of its own for each property that names this move
    let ev: Evid[] = this.evidence.get(ref) ?? NO_EVIDENCE;
    const more: Evid[][] = [];
    if (d.cause) { const c = this.evidence.get(d.cause); if (c && c.length) more.push(c); }
    for (const found of gRows.values()) for (const [r] of found) { const c = this.evidence.get(r); if (c && c.length) more.push(c); }
    const sames = this.program.evidenceBy.get(taken.tag);
    if (more.length || sames) {
      const seen = new Set<string>();
      const merged: Evid[] = [];
      for (const e of ev) if (!seen.has(e.key)) { seen.add(e.key); merged.push(e); }
      for (const list of more) for (const e of list) if (!seen.has(e.key)) { seen.add(e.key); merged.push(e); }
      for (const same of sames ?? []) {
        const v = fields.get(same) ?? null;
        const e: Evid = { source: taken.tag, from: ref, same: v, at: this.now, key: `${taken.tag}@${ref.name}/${show(v)}/${this.now}` };
        if (!seen.has(e.key)) { seen.add(e.key); merged.push(e); }
      }
      ev = merged;
    }
    this.rows.set(ref, { state: taken.target, fields });
    this.entered.set(ref, this.now);
    this.evidence.set(ref, ev);
    if (!this.created.has(ref) && !this.moved.has(ref)) this.moved.set(ref, inst.state);
    this.touched.set(ref, taken.target);
    this.writes.push([ref, taken.target]);
  }

  private keyOf(v: V): number {
    if (typeof v !== "number" || v < -(2 ** 31) || v >= 2 ** 31) throw new Refuse(`key ${show(v)} is not an int`);
    return v;
  }

  /** The read, against the rows as this commit has written them so far. */
  private query(read: ReadDef, self: Ref, mine: ReadonlyMap<string, V>): Found {
    const out: Found = [];
    for (const [r, i] of this.rows) if (r !== self && r.machine === read.of && this.matches(read, i, mine)) out.push([r, i]);
    const ob = read.orderBy;
    out.sort((x, y) => {
      if (ob !== null) {
        // a value that is not an int (absent, or a flag) is the lowest: its rows tie, and the key decides
        const vx = x[1].fields.get(ob), vy = y[1].fields.get(ob);
        const a = typeof vx === "number" ? vx : -Infinity, b = typeof vy === "number" ? vy : -Infinity;
        if (a !== b) return a < b ? 1 : -1;
      }
      return y[0].key - x[0].key;
    });
    return out;
  }

  private matches(read: ReadDef, row: Row, mine: ReadonlyMap<string, V>): boolean {
    if (!read.states.includes(row.state)) return false;
    for (const [their, my] of read.match) {
      const a = row.fields.get(their) ?? null, b = mine.get(my) ?? null;
      if (a === null || b === null || a !== b) return false;
    }
    if (read.within) {
      const at = row.fields.get(read.within.field);
      if (typeof at !== "number") return false;
      if (at + read.within.hours <= this.now) return false;
    }
    return true;
  }

  private violations(): Violation[] {
    const out: Violation[] = [];
    const evidenceOf = (ref: Ref) => this.evidence.get(ref) ?? NO_EVIDENCE;
    for (const p of this.program.properties) {
      switch (p.k) {
        case "tracesTo":
          for (const ref of this.enteredInto(p.every)) {
            const r = this.rows.get(ref)!;
            const same = r.fields.get(p.same) ?? null;
            if (!evidenceOf(ref).some((e) => e.source === p.tag && e.same === same))
              out.push({ property: p.name, detail: `${ref.name} entered ${p.every.state} with no ${p.tag} evidence for ${p.same}=${show(same)}` });
          }
          break;
        case "fresh":
          for (const ref of this.enteredInto(p.every)) {
            const r = this.rows.get(ref)!;
            const same = r.fields.get(p.same) ?? null;
            let newest: Evid | null = null;
            for (const e of evidenceOf(ref)) if (e.source === p.tag && e.same === same && (newest === null || e.at > newest.at)) newest = e;
            if (newest === null) continue;
            if (this.now - newest.at >= p.withinHours)
              out.push({ property: p.name, detail: `${ref.name} entered ${p.every.state} at ${this.now} on a proof from ${newest.from.name} at ${newest.at}: ${this.now - newest.at}h old, limit ${p.withinHours}h` });
          }
          break;
        case "atMost": {
          const refs: Ref[] = [];
          for (const o of this.outboxNew) if (o.effect === p.effect && o.ref.machine === p.machine && !refs.includes(o.ref)) refs.push(o.ref);
          for (const ref of refs) {
            let n = 0;
            for (const o of this.start.outbox) if (o.ref === ref && o.effect === p.effect) n++;
            for (const o of this.outboxNew) if (o.ref === ref && o.effect === p.effect) n++;
            if (n > p.max) out.push({ property: p.name, detail: `${ref.name} emitted ${n} ${p.effect}, limit ${p.max}` });
          }
          break;
        }
        case "stays":
          for (const [ref, before] of this.moved) {
            const after = this.rows.get(ref)!.state;
            if (ref.machine === p.machine && p.states.includes(before) && after !== before) out.push({ property: p.name, detail: `${ref.name} left ${before} for ${after}` });
          }
          break;
      }
    }
    if (this.dropped.length) out.push({ property: NO_DROPPED_TRIGGERS, detail: this.dropped[0] });
    return out;
  }

  private enteredInto(e: { machine: string; state: string; where: Spec | null }): Ref[] {
    const out: Ref[] = [];
    for (const ref of this.touched.keys()) {
      const r = this.rows.get(ref);
      if (!r) continue;
      if (ref.machine === e.machine && r.state === e.state && (e.where === null || this.kernel.evalGuard(e.where, null, r.fields, EMPTY, NO_READS, this.now))) out.push(ref);
    }
    return out;
  }
}

const EMPTY: ReadonlyMap<string, V> = new Map();
