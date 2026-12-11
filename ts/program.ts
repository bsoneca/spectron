// The program as data: the JSON a flow exports (schema/program.cue, #Program), loaded into plain values. Loading is tolerant of dangling names (the chart
// checks report them); the kernel is only run on a program whose chart checks pass. A field that is missing or of the wrong kind is a ProgramError
// that names the file and the field (`flows/x.json: machines.order.setup.types.key is missing`). Every number the program holds is an integer within ±2^53.
import type { V } from "./fmt.ts";
import { cmpStr, showList } from "./fmt.ts";
import type { Rules } from "./rules.ts";
import { NoRules } from "./rules.ts";

export class ProgramError extends Error {}

export type Ty = "int" | "bool" | "int?";
export type Tier = "outside" | "inside" | "env";

export type Expr =
  | { k: "now" }
  | { k: "event"; name: string }
  | { k: "own"; name: string }
  | { k: "read"; read: string; field: string }
  | { k: "lit"; value: V };
export const NOW: Expr = { k: "now" };

export type RuleS = { k: "rule"; machine: string; rule: string; event: string[]; clock: boolean };
export type Spec =
  | { k: "field"; field: string }
  | { k: "event"; event: string }
  | { k: "exists"; read: string }
  | { k: "not"; spec: Spec }
  | { k: "all"; specs: Spec[] }
  | { k: "any"; specs: Spec[] }
  /** Compares two values as ints; an absent (null) or non-int operand makes it false for every operator. */
  | { k: "cmp"; op: string; a: Expr; b: Expr }
  /** A guard written as a rule of the machine's rules file, run by pronto's runtime (rules.ts): it reads only what it declares. */
  | RuleS;

export const CMP_OPS = ["<", "<=", "==", "!=", ">=", ">"];
export const ruleId = (r: RuleS) => `${r.machine}.${r.rule}`;
export const sameRule = (a: RuleS, b: RuleS) =>
  a.machine === b.machine && a.rule === b.rule && a.clock === b.clock && showList(a.event) === showList(b.event);

/** An action's field writes written as a rule: the function `rule` of the machine's rules file, which gets the whole context, the declared `event` payload and `clock` and returns the new values of `writes`. */
export type ReduceS = { k: "reduce"; machine: string; action: string; rule: string; event: string[]; clock: boolean; writes: string[] };

export type Step =
  | { k: "set"; field: string; value: Expr }
  | ReduceS
  | { k: "effect"; name: string; payload: [string, Expr][] }
  | { k: "spawn"; machine: string; key: Expr; input: [string, Expr][] }
  | { k: "send"; machine: string; key: Expr; event: string };

export type Trans = { target: string; guard: string | null; actions: string[]; tag: string };
export type StateDef = { name: string; final: boolean; on: Map<string, Trans[]>; ignore: Set<string> };
export type Within = { field: string; hours: number };
export type ReadDef = { name: string; of: string; states: string[]; match: Map<string, string>; within: Within | null; orderBy: string | null };
export type GuardDef = { name: string; reads: string[]; spec: Spec; note: string };
export type EventDef = { name: string; tier: Tier; payload: Map<string, Ty> };

export type MachineDef = {
  name: string;
  key: string;
  context: Map<string, Ty>;
  /** The context's field names in string order: the order a world's key writes them. */
  sortedFields: string[];
  spawnedBy: Tier;
  input: string[];
  events: Map<string, EventDef>;
  initial: string;
  startIn: string[] | null;
  states: Map<string, StateDef>;
  reads: Map<string, ReadDef>;
  guards: Map<string, GuardDef>;
  actions: Map<string, Step[]>;
  /** The rules file (a path as the program names it), when some guard or action is a rule. */
  rules: string | null;
};

export type Every = { machine: string; state: string; where: Spec | null };

export type PropDef =
  | { k: "tracesTo"; name: string; note: string; every: Every; machine: string; event: string; guard: string; same: string; tag: string }
  | { k: "fresh"; name: string; note: string; every: Every; machine: string; event: string; guard: string; same: string; withinHours: number; tag: string }
  | { k: "atMost"; name: string; note: string; effect: string; machine: string; max: number }
  | { k: "stays"; name: string; note: string; machine: string; states: string[] };

export type Bounds = { instances: number; contacts: number[]; clock: number[]; clockMs: number; values: Map<string, number[]>; depth: number | null };

export type Ref = { readonly machine: string; readonly key: number; readonly name: string; readonly ord: number };

export class Program {
  /** Who answers the rule guards: set by `withRules` when some machine has a rules file, else nobody. */
  answers: Rules = NoRules;
  private readonly refs: Map<number, Ref>[];
  private readonly rank = new Map<string, number>();
  /** The properties that leave evidence, by the tag of the move they are about: `machine.event.guard` -> the fields they name. */
  readonly evidenceBy = new Map<string, string[]>();

  constructor(
    readonly name: string,
    readonly rules: string,
    readonly machines: Map<string, MachineDef>,
    readonly properties: PropDef[],
    readonly bounds: Bounds,
    readonly coverage: Map<string, string>,
    readonly source = "",
  ) {
    [...machines.keys()].sort(cmpStr).forEach((n, i) => this.rank.set(n, i));
    this.refs = [...machines.keys()].map(() => new Map());
    for (const p of properties) if (p.k === "tracesTo" || p.k === "fresh") (this.evidenceBy.get(p.tag) ?? this.evidenceBy.set(p.tag, []).get(p.tag)!).push(p.same);
  }

  /** The one `Ref` of a machine's instance: refs are interned, so they compare by identity and carry the position they sort at. */
  ref(machine: string, key: number): Ref {
    const rank = this.rank.get(machine);
    if (rank === undefined) throw new Error(`no machine ${machine}`);
    const cache = this.refs[rank];
    let r = cache.get(key);
    if (!r) {
      if (!Number.isInteger(key) || key < -(2 ** 31) || key >= 2 ** 31) throw new Error(`key ${key} is not an int`);
      r = { machine, key, name: `${machine}/${key}`, ord: rank * 2 ** 32 + key + 2 ** 31 };
      cache.set(key, r);
    }
    return r;
  }

  machine(name: string): MachineDef {
    const m = this.machines.get(name);
    if (!m) throw new Error(`no machine ${name}`);
    return m;
  }

  get now0(): number {
    return this.bounds.clock[0] ?? 0;
  }

  isComplete(machine: string): boolean {
    return (this.coverage.get(machine) ?? "complete") === "complete";
  }

  /** The domain a command enumerates for an int or bool input or payload field named `name`: the absent value first for an `int?`. */
  domain(name: string, ty: Ty): V[] {
    if (ty === "bool") return [false, true];
    const base = this.bounds.values.get(name) ?? this.bounds.contacts;
    return ty === "int?" ? [null, ...base] : base;
  }
}

// ---- loading -------------------------------------------------------------------------------

// deno-lint-ignore no-explicit-any
type Json = any;

const kind = (v: Json) => (v === null ? "null" : Array.isArray(v) ? "an array" : typeof v === "object" ? "an object" : `the ${typeof v} ${JSON.stringify(v)}`);

const MAX = Number.MAX_SAFE_INTEGER;

/** An integer of the JSON text beyond the range, as the text wrote it: parsing it as a number would have rounded it. */
class Huge {
  constructor(readonly written: string) {}
}

class Loader {
  constructor(readonly file: string) {}

  fail(path: string, what: string): never {
    throw new ProgramError(`${this.file}: ${path} ${what}`);
  }

  /** Every number is an integer within ±(2^53 - 1), the range both kernels and the schema share. */
  checkNumbers(v: Json, path: string) {
    if (v instanceof Huge) this.fail(path || "(the program)", `is ${v.written}, outside the integer range of a program (${-MAX} to ${MAX})`);
    else if (typeof v === "number") {
      if (!Number.isSafeInteger(v)) this.fail(path || "(the program)", `is ${v}: every number of a program is an integer within ±2^53`);
    } else if (Array.isArray(v)) v.forEach((x, i) => this.checkNumbers(x, `${path}.${i}`));
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) this.checkNumbers(x, path ? `${path}.${k}` : k);
  }

  obj(v: Json, path: string): Record<string, Json> {
    if (v === null || typeof v !== "object" || Array.isArray(v)) this.fail(path, `must be an object, and is ${kind(v)}`);
    return v;
  }
  req(o: Json, key: string, path: string): Json {
    if (o[key] === undefined || o[key] === null) this.fail(path === "" ? key : `${path}.${key}`, "is missing");
    return o[key];
  }
  str(v: Json, path: string): string {
    if (typeof v !== "string") this.fail(path, `must be a string, and is ${kind(v)}`);
    return v;
  }
  int(v: Json, path: string): number {
    if (typeof v !== "number") this.fail(path, `must be an integer, and is ${kind(v)}`);
    return v;
  }
  bool(v: Json, path: string): boolean {
    if (typeof v !== "boolean") this.fail(path, `must be a boolean, and is ${kind(v)}`);
    return v;
  }
  arr(v: Json, path: string): Json[] {
    if (!Array.isArray(v)) this.fail(path, `must be an array, and is ${kind(v)}`);
    return v;
  }
  strings(v: Json, path: string): string[] {
    return this.arr(v, path).map((x, i) => this.str(x, `${path}.${i}`));
  }
  ints(v: Json, path: string): number[] {
    return this.arr(v, path).map((x, i) => this.int(x, `${path}.${i}`));
  }
  entries(v: Json, path: string): [string, Json][] {
    return Object.entries(this.obj(v, path));
  }
  ty(v: Json, path: string): Ty {
    const s = this.str(v, path);
    if (s !== "int" && s !== "bool" && s !== "int?") this.fail(path, `is the type ${JSON.stringify(s)}: unknown type ${s} (int, bool or int?)`);
    return s;
  }
  tier(v: Json, path: string): Tier {
    const s = this.str(v, path);
    if (s !== "outside" && s !== "inside" && s !== "env") this.fail(path, `is the tier ${JSON.stringify(s)}: unknown tier ${s} (outside, inside or env)`);
    return s;
  }
  tys(v: Json, path: string): Map<string, Ty> {
    return new Map(this.entries(v, path).map(([k, t]) => [k, this.ty(t, `${path}.${k}`)]));
  }

  build(root: Json): Program {
    this.obj(root, "(the program)");
    this.checkNumbers(root, "");
    const machines = new Map<string, MachineDef>();
    for (const [name, m] of this.entries(this.req(root, "machines", ""), "machines")) machines.set(name, this.machine(name, m, `machines.${name}`));
    const properties = this.entries(this.req(root, "properties", ""), "properties").map(([n, p]) => this.property(n, p, `properties.${n}`));
    const b = this.obj(this.req(root, "bounds", ""), "bounds");
    const values = new Map<string, number[]>();
    if (b.values !== undefined) for (const [k, v] of this.entries(b.values, "bounds.values")) values.set(k, this.ints(v, `bounds.values.${k}`));
    const instances = this.int(this.req(b, "instances", "bounds"), "bounds.instances");
    if (instances < 0 || instances >= 1_000_000) this.fail("bounds.instances", `is ${instances}: it must be between 0 and 999999`);
    if (b.clockMs !== undefined && this.int(b.clockMs, "bounds.clockMs") < 1) this.fail("bounds.clockMs", `is ${b.clockMs}: a clock unit is at least a millisecond`);
    const bounds: Bounds = {
      instances,
      contacts: b.contacts === undefined ? [] : this.ints(b.contacts, "bounds.contacts"),
      clock: b.clock === undefined ? [] : this.ints(b.clock, "bounds.clock"),
      clockMs: b.clockMs === undefined ? 3600000 : this.int(b.clockMs, "bounds.clockMs"),
      values,
      depth: b.depth === undefined || b.depth === null ? null : this.int(b.depth, "bounds.depth"),
    };
    const coverage = new Map<string, string>();
    if (root.coverage !== undefined) for (const [k, v] of this.entries(root.coverage, "coverage")) coverage.set(k, this.str(v, `coverage.${k}`));
    return new Program(this.str(this.req(root, "name", ""), "name"), this.str(this.req(root, "rules", ""), "rules"), machines, properties, bounds, coverage, this.file);
  }

  machine(name: string, m: Json, p: string): MachineDef {
    this.obj(m, p);
    const cfg = this.obj(this.req(m, "config", p), `${p}.config`);
    const setup = this.obj(this.req(m, "setup", p), `${p}.setup`);
    const types = this.obj(this.req(setup, "types", `${p}.setup`), `${p}.setup.types`);
    const reads = new Map<string, ReadDef>();
    for (const [rn, r] of this.entries(this.req(setup, "reads", `${p}.setup`), `${p}.setup.reads`)) {
      const rp = `${p}.setup.reads.${rn}`;
      this.obj(r, rp);
      reads.set(rn, {
        name: rn,
        of: this.str(this.req(r, "of", rp), `${rp}.of`),
        states: this.strings(this.req(r, "states", rp), `${rp}.states`),
        match: new Map(this.entries(this.req(r, "match", rp), `${rp}.match`).map(([k, v]) => [k, this.str(v, `${rp}.match.${k}`)])),
        within: r.within === undefined || r.within === null ? null : { field: this.str(this.req(r.within, "field", `${rp}.within`), `${rp}.within.field`), hours: this.int(this.req(r.within, "hours", `${rp}.within`), `${rp}.within.hours`) },
        orderBy: r.orderBy === undefined || r.orderBy === null ? null : this.str(r.orderBy, `${rp}.orderBy`),
      });
    }
    const readNames = new Set(reads.keys());
    const states = new Map<string, StateDef>();
    for (const [sn, s] of this.entries(this.req(cfg, "states", `${p}.config`), `${p}.config.states`)) {
      const sp = `${p}.config.states.${sn}`;
      this.obj(s, sp);
      const on = new Map<string, Trans[]>();
      if (s.on !== undefined && s.on !== null) {
        for (const [ev, ts] of this.entries(s.on, `${sp}.on`)) {
          on.set(ev, this.arr(ts, `${sp}.on.${ev}`).map((t, i) => {
            const tp = `${sp}.on.${ev}.${i}`;
            this.obj(t, tp);
            const guard = t.guard === undefined || t.guard === null ? null : this.str(t.guard, `${tp}.guard`);
            return { target: this.str(this.req(t, "target", tp), `${tp}.target`), guard, actions: t.actions === undefined ? [] : this.strings(t.actions, `${tp}.actions`), tag: `${name}.${ev}.${guard}` };
          }));
        }
      }
      const ignore = s.meta?.ignore === undefined ? new Set<string>() : new Set(this.strings(s.meta.ignore, `${sp}.meta.ignore`));
      states.set(sn, { name: sn, final: s.type === "final", on, ignore });
    }
    const guards = new Map<string, GuardDef>();
    for (const [gn, g] of this.entries(this.req(setup, "guards", `${p}.setup`), `${p}.setup.guards`)) {
      const gp = `${p}.setup.guards.${gn}`;
      this.obj(g, gp);
      const spec: Spec = g.rule !== undefined && g.rule !== null
        ? { k: "rule", machine: name, rule: this.str(this.req(g.rule, "name", `${gp}.rule`), `${gp}.rule.name`), event: this.strings(this.req(g.rule, "event", `${gp}.rule`), `${gp}.rule.event`), clock: this.bool(this.req(g.rule, "clock", `${gp}.rule`), `${gp}.rule.clock`) }
        : this.spec(this.req(g, "spec", gp), readNames, `${gp}.spec`);
      guards.set(gn, { name: gn, reads: g.reads === undefined ? [] : this.strings(g.reads, `${gp}.reads`), spec, note: g.note === undefined ? "" : this.str(g.note, `${gp}.note`) });
    }
    const actions = new Map<string, Step[]>();
    for (const [an, steps] of this.entries(this.req(setup, "actions", `${p}.setup`), `${p}.setup.actions`)) {
      actions.set(an, this.arr(steps, `${p}.setup.actions.${an}`).flatMap((s, i) => this.step(s, readNames, `${p}.setup.actions.${an}.${i}`, name, an)));
    }
    const events = new Map<string, EventDef>();
    for (const [en, e] of this.entries(this.req(types, "events", `${p}.setup.types`), `${p}.setup.types.events`)) {
      const ep = `${p}.setup.types.events.${en}`;
      this.obj(e, ep);
      events.set(en, { name: en, tier: this.tier(this.req(e, "tier", ep), `${ep}.tier`), payload: this.tys(this.req(e, "payload", ep), `${ep}.payload`) });
    }
    const context = this.tys(this.req(types, "context", `${p}.setup.types`), `${p}.setup.types.context`);
    return {
      name,
      key: this.str(this.req(types, "key", `${p}.setup.types`), `${p}.setup.types.key`),
      context,
      sortedFields: [...context.keys()].sort(cmpStr),
      spawnedBy: this.tier(this.req(types, "spawnedBy", `${p}.setup.types`), `${p}.setup.types.spawnedBy`),
      input: this.strings(this.req(types, "input", `${p}.setup.types`), `${p}.setup.types.input`),
      events,
      initial: this.str(this.req(cfg, "initial", `${p}.config`), `${p}.config.initial`),
      startIn: cfg.startIn === undefined || cfg.startIn === null ? null : this.strings(cfg.startIn, `${p}.config.startIn`),
      states,
      reads,
      guards,
      actions,
      rules: m.rules === undefined || m.rules === null ? null : this.str(m.rules, `${p}.rules`),
    };
  }

  spec(n: Json, reads: Set<string>, p: string): Spec {
    this.obj(n, p);
    if ("field" in n) return { k: "field", field: this.str(n.field, `${p}.field`) };
    if ("event" in n) return { k: "event", event: this.str(n.event, `${p}.event`) };
    if ("exists" in n) return { k: "exists", read: this.str(n.exists, `${p}.exists`) };
    if ("not" in n) return { k: "not", spec: this.spec(n.not, reads, `${p}.not`) };
    if ("all" in n) return { k: "all", specs: this.arr(n.all, `${p}.all`).map((x, i) => this.spec(x, reads, `${p}.all.${i}`)) };
    if ("anyOf" in n) return { k: "any", specs: this.arr(n.anyOf, `${p}.anyOf`).map((x, i) => this.spec(x, reads, `${p}.anyOf.${i}`)) };
    if ("cmp" in n) {
      const c = n.cmp;
      if (!Array.isArray(c) || c.length !== 3 || !CMP_OPS.includes(c[0])) throw new ProgramError(`${this.file}: ${p}.cmp: cmp is [op, a, b] with op one of ${showList(CMP_OPS)}: ${JSON.stringify(c)}`);
      return { k: "cmp", op: c[0], a: this.expr(c[1], reads, `${p}.cmp.1`), b: this.expr(c[2], reads, `${p}.cmp.2`) };
    }
    return this.fail(p, `is not a spec: unknown spec ${JSON.stringify(n)}`);
  }

  expr(n: Json, reads: Set<string>, p: string): Expr {
    if (typeof n === "number") return { k: "lit", value: n };
    if (typeof n === "boolean") return { k: "lit", value: n };
    if (typeof n === "string") {
      if (n === "$now") return NOW;
      if (n.startsWith("$event.")) return { k: "event", name: n.slice("$event.".length) };
      const dot = n.indexOf(".");
      if (dot >= 0 && reads.has(n.slice(0, dot))) return { k: "read", read: n.slice(0, dot), field: n.slice(dot + 1) };
      return { k: "own", name: n };
    }
    return this.fail(p, `is not an expression: unknown expression ${JSON.stringify(n)}`);
  }

  exprs(n: Json, reads: Set<string>, p: string): [string, Expr][] {
    return this.entries(n, p).map(([k, e]) => [k, this.expr(e, reads, `${p}.${k}`)]);
  }

  step(n: Json, reads: Set<string>, p: string, machine: string, action: string): Step[] {
    this.obj(n, p);
    if ("reduce" in n) {
      const r = this.obj(n.reduce, `${p}.reduce`);
      return [{ k: "reduce", machine, action, rule: this.str(this.req(r, "name", `${p}.reduce`), `${p}.reduce.name`), event: this.strings(this.req(r, "event", `${p}.reduce`), `${p}.reduce.event`), clock: this.bool(this.req(r, "clock", `${p}.reduce`), `${p}.reduce.clock`), writes: this.strings(this.req(r, "writes", `${p}.reduce`), `${p}.reduce.writes`) }];
    }
    if ("set" in n) return this.entries(n.set, `${p}.set`).map(([f, e]) => ({ k: "set", field: f, value: this.expr(e, reads, `${p}.set.${f}`) }));
    if ("effect" in n) return [{ k: "effect", name: this.str(n.effect, `${p}.effect`), payload: n.payload === undefined || n.payload === null ? [] : this.exprs(n.payload, reads, `${p}.payload`) }];
    if ("spawn" in n) {
      const s = this.obj(n.spawn, `${p}.spawn`);
      return [{ k: "spawn", machine: this.str(this.req(s, "machine", `${p}.spawn`), `${p}.spawn.machine`), key: this.expr(this.req(s, "key", `${p}.spawn`), reads, `${p}.spawn.key`), input: s.input === undefined || s.input === null ? [] : this.exprs(s.input, reads, `${p}.spawn.input`) }];
    }
    if ("send" in n) {
      const s = this.obj(n.send, `${p}.send`);
      return [{ k: "send", machine: this.str(this.req(s, "machine", `${p}.send`), `${p}.send.machine`), key: this.expr(this.req(s, "key", `${p}.send`), reads, `${p}.send.key`), event: this.str(this.req(s, "event", `${p}.send`), `${p}.send.event`) }];
    }
    return this.fail(p, `is not an action step: unknown action step ${JSON.stringify(n)}`);
  }

  every(n: Json, p: string): Every {
    this.obj(n, p);
    return { machine: this.str(this.req(n, "machine", p), `${p}.machine`), state: this.str(this.req(n, "state", p), `${p}.state`), where: n.where === undefined || n.where === null ? null : this.spec(n.where, new Set(), `${p}.where`) };
  }

  property(name: string, pr: Json, p: string): PropDef {
    this.obj(pr, p);
    const note = pr.note === undefined ? "" : this.str(pr.note, `${p}.note`);
    const source = (key: string) => {
      const t = this.obj(pr[key], `${p}.${key}`);
      const machine = this.str(this.req(t, "machine", `${p}.${key}`), `${p}.${key}.machine`);
      const event = this.str(this.req(t, "event", `${p}.${key}`), `${p}.${key}.event`);
      const guard = this.str(this.req(t, "guard", `${p}.${key}`), `${p}.${key}.guard`);
      return { t, machine, event, guard, same: this.str(this.req(t, "same", `${p}.${key}`), `${p}.${key}.same`), tag: `${machine}.${event}.${guard}` };
    };
    if ("tracesTo" in pr) {
      const s = source("tracesTo");
      return { k: "tracesTo", name, note, every: this.every(this.req(pr, "every", p), `${p}.every`), machine: s.machine, event: s.event, guard: s.guard, same: s.same, tag: s.tag };
    }
    if ("fresh" in pr) {
      const s = source("fresh");
      return { k: "fresh", name, note, every: this.every(this.req(pr, "every", p), `${p}.every`), machine: s.machine, event: s.event, guard: s.guard, same: s.same, withinHours: this.int(this.req(s.t, "withinHours", `${p}.fresh`), `${p}.fresh.withinHours`), tag: s.tag };
    }
    if ("effect" in pr) return { k: "atMost", name, note, effect: this.str(pr.effect, `${p}.effect`), machine: this.str(this.req(pr, "machine", p), `${p}.machine`), max: this.int(this.req(pr, "max", p), `${p}.max`) };
    if ("stays" in pr) {
      const s = this.obj(pr.stays, `${p}.stays`);
      return { k: "stays", name, note, machine: this.str(this.req(s, "machine", `${p}.stays`), `${p}.stays.machine`), states: this.strings(this.req(s, "states", `${p}.stays`), `${p}.stays.states`) };
    }
    return this.fail(p, `is not a property: unknown property kind in ${name}`);
  }
}

/** A program from its JSON text; `source` is the file the text came from, named in every error. */
export function parseProgram(json: string, source = ""): Program {
  let root: Json;
  try {
    // deno-lint-ignore no-explicit-any
    root = JSON.parse(json, ((_key: string, value: Json, context?: { source?: string }) => {
      const written = context?.source;
      return typeof value === "number" && written !== undefined && /^-?[0-9]+$/.test(written) && (BigInt(written) > BigInt(MAX) || BigInt(written) < -BigInt(MAX)) ? new Huge(written) : value;
    }) as Json);
  } catch (e) {
    // the position only: the message of the parser quotes the text it stopped at, and a file that is not a program is not echoed
    const at = /position (\d+)/.exec(e instanceof Error ? e.message : "");
    throw new ProgramError(`${source}: not JSON${at === null ? "" : ` at position ${at[1]}`}`);
  }
  return new Loader(source).build(root);
}

export function loadProgram(path: string): Program {
  let text: string;
  try {
    text = Deno.readTextFileSync(path);
  } catch (e) {
    throw new ProgramError(`${path}: cannot read the program: ${e instanceof Error ? e.message : e}`);
  }
  return parseProgram(text, path);
}
