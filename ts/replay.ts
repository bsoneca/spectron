// Check 2, sequential and under faults: the code under test, behind an adapter (adapter.ts), is run on every command sequence within the bounds, and its replies and
// observed state are compared with the specification's. The tool owns the model, the enumeration, which outside call fails, the comparison and the verdict; the
// adapter only runs commands from a state and says what happened.
import { AdapterClient } from "./adapter.ts";
import type { Observed, Reply, StepItem, StepResult } from "./adapter.ts";
import type { FaultAfter } from "./flowcheck.ts";
import { cmdJson, describeCmd, Kernel, worldKey, worldLine } from "./kernel.ts";
import type { Cmd, Outcome, World } from "./kernel.ts";
import { cmpStr, jsonCompact, showList, showValues } from "./fmt.ts";
import type { V } from "./fmt.ts";
import type { Expr, Program, Spec } from "./program.ts";
import { AdapterError } from "./adapter.ts";
import { NO_REPORT, linesText, siteText } from "./reportopts.ts";
import type { ReportOptions, StepCode } from "./reportopts.ts";
import type { Site } from "./adapter.ts";
import { specLines } from "./why.ts";

/** A failure of the tool or of how it is used (a flag, an exclusion, a row that proves nothing): exit 2, never a verdict. */
export class ReplayError extends Error {}

export type Act = { cmd: Cmd; variant: string };
export type ReplayBounds = { depth: number; prefix: number; suffix: number };

export type SeqFailure = { k: "seq"; path: Act[]; lastReply: Reply; observedKey: string };
export type FaultFailure = {
  k: "fault"; prefix: Act[]; act: Act; call: number; label: string; after: FaultAfter; reply: Reply; retry: Reply | null; expected: Projection; observed: Projection;
  /** The outside calls the command made in its dry run, in order: the `call`-th of them is the one that failed, by `label`. */
  dryCalls: string[];
  /** The difference is in the first reply: the code said applied where the specification does not apply, or the world it left is not the specification's after an applied reply. */
  afterReply: boolean;
  /** The call took effect and its answer was lost (the other kind of fault): `after` is then retryable. */
  lost?: boolean;
  /** The call timed out before it took effect and took it after the command (the third kind of fault): `after` is then retryable. */
  late?: boolean;
  /** The call never answered: how it ended (`hung`: the code gave it up by no deadline within `bound` ms). `after` is then the label's own. */
  stall?: "cancelled" | "abandoned" | "hung";
  bound?: number;
};
/** NO_SERIAL_ORDER: the observed world is no serial order's; REPLIES_ONLY: it is, but a reply is not; HANG: a command made no progress; SUFFIX: the pair conforms, a sequential continuation does not; STAYS: a row sat in a `stays` state while A was parked and A's write then took it out. */
export type PairKind = "NO_SERIAL_ORDER" | "REPLIES_ONLY" | "HANG" | "SUFFIX" | "STAYS";
/** An interleaved difference: the prefix, then A held before its k-th call while B ran. */
export type InterFailure = {
  k: "inter"; kind: PairKind; prefix: Act[]; a: Act; b: Act; callNo: number; parkedAt: string; detail: string; suffix: Act[];
  /** The effect of A that B answers (B is a reaction): only the order A;B is serial. */
  reaction: string | null;
  /** B made no progress while A was held (it waits for what A holds): A ran first and B ended after it, so only the order A;B is serial. */
  blocked: boolean;
};
export type Failure = SeqFailure | FaultFailure | InterFailure;

export class Stats {
  states = 0;
  /** The same, for the sequential suffixes after conforming pairs (interleavings). */
  suffixStates = 0;
  commands = 0;
  /** Interleavings: (A, B) pairs; pair x point runs; A steps that make no outside call, so there is nothing to hold them at. */
  pairs = 0;
  runs = 0;
  noCall = 0;
  /** Pair x point runs not made because the adapter cannot hold A before that call, by the call's label. */
  pruned = new Map<string, number>();
  /** Reaction pairs (B answers an effect of A), and their runs. */
  reactionPairs = 0;
  reactionRuns = 0;
  /** How often each declared give-up (an env writer's abort that check.cue `aborts` names) happened. */
  giveUps = new Map<string, number>();
  faults = 0;
  /** Calls made and then given a lost answer. */
  lost = 0;
  /** Labels with a lost answer that left a world other than the one the same call failing before it reached the outside left. */
  lostTold = new Set<string>();
  /** Calls that timed out and took effect after the command. */
  late = 0;
  /** Labels with a late effect that left a world other than the one the same call failing before it reached the outside left. */
  lateTold = new Set<string>();
  /** Calls held unanswered until the code gave them up. */
  stalls = 0;
  /** The second pass (the stalls) ran. */
  stallPass = false;
  retries = 0;
  /** Injections by label. */
  injected = new Map<string, number>();
}

// ---- what can be compared

type RowView = { machine: string; key: number; state: string; fields: Map<string, V> };
type OutView = { ref: string; effect: string; payload: Map<string, V>; n: number };

/** Rows (without the fields left out and the absent ones) and the outbox as a multiset: what the code and the specification are compared on. */
export class Projection {
  constructor(readonly rows: Map<string, RowView>, readonly outbox: Map<string, OutView>, readonly key: string) {}

  /** Same rows and same outbox. */
  same(o: Projection): boolean {
    return this.key === o.key;
  }
}

export const refParts = (name: string): [string, number] => {
  const i = name.lastIndexOf("/");
  return [name.slice(0, i), Number(name.slice(i + 1))];
};
export const cmpRef = (a: string, b: string): number => {
  const [ma, ka] = refParts(a), [mb, kb] = refParts(b);
  return ma === mb ? ka - kb : cmpStr(ma, mb);
};

const valueKey = (v: V): string => (v === true ? "t" : v === false ? "f" : String(v));

function fieldsKey(f: Map<string, V>): string {
  let s = "";
  for (const k of [...f.keys()].sort(cmpStr)) s += k + "=" + valueKey(f.get(k)!) + ",";
  return s;
}

function build(rows: Map<string, RowView>, outbox: Map<string, OutView>): Projection {
  let key = "";
  for (const name of [...rows.keys()].sort(cmpRef)) { const r = rows.get(name)!; key += name + ":" + r.state + ":" + fieldsKey(r.fields) + "|"; }
  key += "#";
  for (const k of [...outbox.keys()].sort(cmpStr)) key += k + "x" + outbox.get(k)!.n + "|";
  return new Projection(rows, outbox, key);
}

export const outKey = (ref: string, effect: string, payload: Map<string, V>) => `${ref}.${effect}:${fieldsKey(payload)}`;

/** The specification's world, compared. */
export function project(w: World, exclude: Map<string, Set<string>>): Projection {
  const rows = new Map<string, RowView>();
  for (const [ref, row] of w.rows) {
    const ex = exclude.get(ref.machine);
    const fields = new Map<string, V>();
    for (const [k, v] of row.fields) if (v !== null && !(ex !== undefined && ex.has(k))) fields.set(k, v);
    rows.set(ref.name, { machine: ref.machine, key: ref.key, state: row.state, fields });
  }
  const outbox = new Map<string, OutView>();
  for (const o of w.outbox) {
    const payload = new Map<string, V>();
    for (const [k, v] of o.payload) if (v !== null) payload.set(k, v);
    const key = outKey(o.ref.name, o.effect, payload);
    const had = outbox.get(key);
    if (had) had.n++;
    else outbox.set(key, { ref: o.ref.name, effect: o.effect, payload, n: 1 });
  }
  return build(rows, outbox);
}

/** A value the adapter observed: an integer within ±2^53 or a boolean. An absent value is left out; `null`, a string and a number with a fraction are not values. */
function fieldValue(v: unknown, where: string, step: string): V {
  if (typeof v === "boolean") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  throw new AdapterError(`${step}: ${where} is ${JSON.stringify(v)}, and a value is an integer within ±2^53 or a boolean (an absent value is left out, never null)`);
}

/** What the adapter observed, compared in the same way. */
export function projectObserved(o: Observed, exclude: Map<string, Set<string>>, step: string): Projection {
  const rows = new Map<string, RowView>();
  for (const [name, row] of Object.entries(o.rows)) {
    if (!/^.+\/-?[0-9]+$/.test(name)) throw new AdapterError(`${step}: the row ${JSON.stringify(name)} is not <machine>/<key>`);
    if (typeof row?.state !== "string" || row.fields === null || typeof row.fields !== "object") throw new AdapterError(`${step}: the row ${name} is not {state, fields}`);
    const [machine, key] = refParts(name);
    const ex = exclude.get(machine);
    const fields = new Map<string, V>();
    for (const [k, v] of Object.entries(row.fields)) {
      const x = fieldValue(v, `${name}.${k}`, step);
      if (!(ex !== undefined && ex.has(k))) fields.set(k, x);
    }
    rows.set(name, { machine, key, state: row.state, fields });
  }
  const outbox = new Map<string, OutView>();
  for (const o2 of o.outbox) {
    if (typeof o2?.ref !== "string" || typeof o2.effect !== "string" || o2.payload === null || typeof o2.payload !== "object") throw new AdapterError(`${step}: an outbox entry is not {ref, effect, payload}`);
    const payload = new Map<string, V>();
    for (const [k, v] of Object.entries(o2.payload)) { payload.set(k, fieldValue(v, `outbox ${o2.ref} ${o2.effect}.${k}`, step)); }
    const key = outKey(o2.ref, o2.effect, payload);
    const had = outbox.get(key);
    if (had) had.n++;
    else outbox.set(key, { ref: o2.ref, effect: o2.effect, payload, n: 1 });
  }
  return build(rows, outbox);
}

/**
 * Whether what the adapter observed is, once what is not compared is left out, the world: the same rows in the same states with the same fields, and the same outbox
 * as a multiset. The same judgement as comparing two projections, without building them (the search asks it of every command).
 */
export function worldMatches(program: Program, w: World, o: Observed, exclude: Map<string, Set<string>>, step: string): boolean {
  let n = 0;
  for (const name in o.rows) {
    n++;
    const row = o.rows[name];
    const i = name.lastIndexOf("/");
    if (i <= 0) return false;
    const machine = name.slice(0, i);
    const key = Number(name.slice(i + 1));
    if (!program.machines.has(machine) || !Number.isInteger(key) || key < -(2 ** 31) || key >= 2 ** 31) return false;
    const spec = w.rows.get(program.ref(machine, key));
    if (spec === undefined || row.state !== spec.state) return false;
    const ex = exclude.get(machine);
    let seen = 0;
    for (const k in row.fields) {
      const v = row.fields[k];
      if (typeof v !== "boolean" && !(typeof v === "number" && Number.isSafeInteger(v))) fieldValue(v, `${name}.${k}`, step);
      if (ex !== undefined && ex.has(k)) continue;
      seen++;
      if (spec.fields.get(k) !== v) return false;
    }
    let want = 0;
    for (const [k, v] of spec.fields) if (v !== null && !(ex !== undefined && ex.has(k))) want++;
    if (seen !== want) return false;
  }
  if (n !== w.rows.size) return false;
  const so = w.outbox, oo = o.outbox;
  if (so.length !== oo.length) return false;
  if (so.length === 0) return true;
  const keyOf = (ref: string, effect: string, payload: Iterable<[string, unknown]>, observed: boolean): string => {
    const m = new Map<string, V>();
    for (const [k, v] of payload) {
      if (observed) fieldValue(v, `outbox ${ref} ${effect}.${k}`, step);
      if (v !== null) m.set(k, v as V);
    }
    return outKey(ref, effect, m);
  };
  const a = so.map((x) => keyOf(x.ref.name, x.effect, x.payload, false)).sort(cmpStr);
  const b = oo.map((x) => keyOf(x.ref, x.effect, Object.entries(x.payload ?? {}), true)).sort(cmpStr);
  return a.every((k, i) => k === b[i]);
}

// ---- exclusions the program refuses

/** Observation exclusions are refused when the program names the field: a read, guard, action or property needs it. */
export function refuseExclusions(program: Program, exclude: Map<string, Set<string>>) {
  const named = new Map<string, Map<string, string>>();
  const name = (machine: string, field: string, why: string) => {
    let m = named.get(machine);
    if (!m) named.set(machine, (m = new Map()));
    if (!m.has(field)) m.set(field, why);
  };
  const expr = (machine: string, e: Expr, why: string) => {
    if (e.k === "own") name(machine, e.name, why);
    else if (e.k === "read") name(program.machine(machine).reads.get(e.read)!.of, e.field, why);
  };
  const spec = (machine: string, s: Spec, why: string) => {
    switch (s.k) {
      case "field": name(machine, s.field, why); break;
      case "not": spec(machine, s.spec, why); break;
      case "all": case "any": for (const x of s.specs) spec(machine, x, why); break;
      case "cmp": expr(machine, s.a, why); expr(machine, s.b, why); break;
      // a rule is handed the whole context
      case "rule": for (const k of program.machine(machine).context.keys()) name(machine, k, why); break;
      default: break;
    }
  };
  for (const m of program.machines.values()) {
    for (const r of m.reads.values()) {
      const why = `read ${r.name}`;
      for (const [their, my] of r.match) { name(r.of, their, why); name(m.name, my, why); }
      if (r.within) name(r.of, r.within.field, why);
      if (r.orderBy !== null) name(r.of, r.orderBy, why);
    }
    for (const g of m.guards.values()) spec(m.name, g.spec, `guard ${g.name}`);
    for (const [an, steps] of m.actions) {
      const why = `action ${an}`;
      for (const s of steps) {
        switch (s.k) {
          case "set": name(m.name, s.field, why); expr(m.name, s.value, why); break;
          // a rule that writes fields is handed the whole context
          case "reduce": for (const k of m.context.keys()) name(m.name, k, why); break;
          case "effect": for (const [, e] of s.payload) expr(m.name, e, why); break;
          case "spawn": expr(m.name, s.key, why); for (const [n, e] of s.input) { name(s.machine, n, why); expr(m.name, e, why); } break;
          case "send": expr(m.name, s.key, why); break;
        }
      }
    }
  }
  for (const p of program.properties) {
    const why = `property ${p.name}`;
    if (p.k === "tracesTo" || p.k === "fresh") {
      name(p.machine, p.same, why); name(p.every.machine, p.same, why);
      if (p.every.where) spec(p.every.machine, p.every.where, why);
    }
  }
  for (const [machine, fields] of exclude) {
    const m = program.machines.get(machine);
    if (!m) throw new ReplayError(`observe.exclude: no machine ${machine}`);
    for (const f of fields) {
      if (!m.context.has(f)) throw new ReplayError(`observe.exclude: ${machine} has no field ${f}`);
      const why = named.get(machine)?.get(f);
      if (why !== undefined) throw new ReplayError(`observe.exclude: ${machine}.${f} is named by ${why}, so it cannot be left out of the comparison`);
    }
  }
}

// ---- the replay

type Handle = number;
type Seen = Map<string, number>;

export const replyKind = (r: Reply) => r.kind;
export const showReply = (r: Reply): string => (r.kind === "applied" ? "applied" : `${r.kind} (${r.why})`);

const matches = (r: Reply, out: Outcome): boolean => r.kind === "applied" ? out.applied : r.kind === "refused" ? !out.applied : false;

/** The items one request may carry: a window of the search is run in one round trip. */
export const BATCH_ITEMS = 192;

type Entry = { idx: number; world: World; /** `worldKey` of the world */ key: string; snap: Handle; remaining: number };
type Planned = { entry: Entry; act: Act; item: StepItem };
type Window = { planned: Planned[]; nodes: Entry[] };

export class Trace {
  /** The handle of the state the path ended in, when it was asked to be kept. */
  snap: Handle | undefined;
  /** What the code did in each step, as far as the adapter says (only a report with `--where` asks): its calls with their sites. */
  code: StepCode[] = [];
  constructor(
    readonly steps: Act[], readonly world: World, readonly codeReplies: Reply[], readonly specOutcomes: Outcome[], readonly worldsBefore: World[],
    readonly observed: Projection, readonly expected: Projection,
  ) {}
}

export class Replay {
  readonly kernel: Kernel;
  readonly stats = new Stats();
  /** What the report is asked to add (`--where`): set by the caller before the report is made. */
  report: ReportOptions = NO_REPORT;
  protected readonly variantsOf = new Map<string, string[]>();
  protected readonly pendingRelease: number[] = [];
  protected readonly batch: number;

  constructor(
    readonly program: Program,
    protected readonly client: AdapterClient,
    readonly adapterName: string,
    readonly exclude: Map<string, Set<string>>,
    readonly bounds: ReplayBounds,
    protected readonly faultRules: Map<string, FaultAfter> = new Map(),
    protected readonly caps: { batch: boolean; variants: boolean; fingerprint: boolean; maxItems?: number | null; /** the labels whose answer may also be lost after the call took effect */ lost?: Set<string>; /** the labels whose call may also time out and take effect after the command */ late?: Set<string>; /** the labels whose call may also never answer */ stall?: Set<string> } = { batch: true, variants: true, fingerprint: true },
  ) {
    this.kernel = new Kernel(program);
    // the items a request carries: what the adapter says it takes, and one when it does not batch
    this.batch = caps.batch ? Math.min(BATCH_ITEMS, caps.maxItems ?? BATCH_ITEMS) : 1;
    refuseExclusions(program, exclude);
  }

  protected async variants(cmds: { cmd: Cmd; wire: string }[], step: string) {
    const unknown = cmds.filter((c) => !this.variantsOf.has(c.wire));
    if (!this.caps.variants) { for (const c of unknown) this.variantsOf.set(c.wire, [""]); return; }
    const asked = [...new Map(unknown.map((c) => [c.wire, c])).values()];
    if (asked.length === 0) return;
    const got = await this.client.variants(asked.map((c) => c.wire), step);
    asked.forEach((c, i) => this.variantsOf.set(c.wire, got[i]));
  }

  /** Commands enabled in a world, each with its real inputs. */
  protected async acts(world: World, step: string): Promise<{ act: Act; wire: string }[]> {
    const cmds = this.kernel.enabledCommands(world).map((cmd) => ({ cmd, wire: jsonCompact(cmdJson(cmd)) }));
    await this.variants(cmds, step);
    const out: { act: Act; wire: string }[] = [];
    for (const c of cmds) for (const variant of this.variantsOf.get(c.wire)!) out.push({ act: { cmd: c.cmd, variant }, wire: c.wire });
    return out;
  }

  protected item(from: Handle | "current", wire: string, variant: string, now: number, points: StepItem["points"], observe: boolean, keep: boolean, fingerprint = false): StepItem {
    return { from, cmd: wire, variant, now, points, observe, fingerprint: fingerprint && this.caps.fingerprint, keep };
  }

  /** The place in the code of the k-th outside call of a command run from a state (the report's own dry run; the adapter names it, or does not). */
  async siteOf(snap: Handle, act: Act, now: number, k: number, step: string): Promise<Site | null> {
    const [r] = await this.run([{ ...this.item(snap, jsonCompact(cmdJson(act.cmd)), act.variant, now, "record", false, false), sites: true }], `${step}, the injected call's site`);
    return r.callSites?.[k - 1] ?? null;
  }

  /** The items, in order, in as many requests as the adapter's limit asks for (`current` is the state the code is in, whichever request left it). */
  protected async run(items: StepItem[], step: string): Promise<StepResult[]> {
    const limit = this.caps.batch ? (this.caps.maxItems ?? Infinity) : 1;
    if (items.length <= limit) return await this.client.steps(items, this.pendingRelease.splice(0), step);
    const out: StepResult[] = [];
    for (let at = 0; at < items.length; at += limit) out.push(...await this.client.steps(items.slice(at, at + limit), this.pendingRelease.splice(0), step));
    return out;
  }

  protected fingerprintOf(r: StepResult, step: string): string {
    if (this.caps.fingerprint) return r.fingerprint!;
    // an adapter with no fingerprint: what it observes stands for its state, and what it hides is not checked
    return JSON.stringify(r.observe);
  }

  /** A snapshot the search is done with: the adapter is told with the next request. */
  protected free(snap: Handle | undefined) {
    if (snap !== undefined && snap >= 0) this.pendingRelease.push(snap);
  }

    /** Breadth-first over (specification world, fingerprint); `seen` maps a product state to the depth still to go from it. */
  protected async bfs(
    world0: World, snap0: Handle, fp0: string, depth: number, seen: Seen, onNew: ((w: World, snap: Handle, path: Act[]) => Promise<Failure | null>) | null, step: string, suffix = false,
  ): Promise<Failure | null> {
    const parent: number[] = [];
    const steps: (Act | null)[] = [];
    const pathOf = (i: number): Act[] => {
      const out: Act[] = [];
      for (let j = i; parent[j] >= 0; j = parent[j]) out.push(steps[j]!);
      return out.reverse();
    };
    const mark = (key: string, remaining: number): boolean => {
      const prev = seen.get(key);
      if (prev !== undefined && prev >= remaining) return false;
      if (prev === undefined && this.counting) { if (suffix) this.stats.suffixStates++; else this.stats.states++; }
      seen.set(key, remaining);
      return true;
    };
    const key0 = worldKey(this.program, world0);
    if (!mark(key0 + "\u0001" + fp0, depth)) { this.free(snap0); return null; }
    parent.push(-1); steps.push(null);
    const queue: Entry[] = [];
    let head = 0;
    queue.push({ idx: 0, world: world0, key: key0, snap: snap0, remaining: depth });
    if (onNew !== null) { const f = await onNew(world0, snap0, []); if (f !== null) return f; }
    // a window of the queue, in its order, is run in one request: the results are then judged in the same order as one command at a time would be
    const take = async (): Promise<Window | null> => {
      const planned: Planned[] = [];
      const nodes: Entry[] = [];
      while (head < queue.length && planned.length < this.batch) {
        const e = queue[head++];
        queue[head - 1] = undefined as unknown as Entry;
        if (e.remaining === 0) { this.free(e.snap); continue; }
        nodes.push(e);
        const now = e.world.now;
        for (const { act, wire } of await this.acts(e.world, step)) {
          planned.push({ entry: e, act, item: this.item(e.snap, wire, act.variant, now, "none", true, e.remaining - 1 > 0 || onNew !== null, true) });
        }
      }
      if (planned.length === 0) { for (const n of nodes) this.free(n.snap); return null; }
      return { planned, nodes };
    };
    const judge = async (win: Window, res: StepResult[]): Promise<Failure | null> => {
      for (let i = 0; i < win.planned.length; i++) {
        const { entry: e, act } = win.planned[i];
        const r = res[i];
        if (this.counting) this.stats.commands++;
        const out = this.kernel.commit(e.world, act.cmd);
        const expected = out.applied ? out.world : e.world;
        if (!matches(r.reply, out) || !worldMatches(this.program, expected, r.observe!, this.exclude, step)) {
          return { k: "seq", path: [...pathOf(e.idx), act], lastReply: r.reply, observedKey: projectObserved(r.observe!, this.exclude, step).key };
        }
        const key = out.applied ? worldKey(this.program, out.world) : e.key;
        const fp = this.fingerprintOf(r, step);
        if (!mark(key + "\u0001" + fp, e.remaining - 1)) { this.free(r.snap); continue; }
        parent.push(e.idx); steps.push(act);
        const idx = parent.length - 1;
        queue.push({ idx, world: out.world, key, snap: r.snap ?? -1, remaining: e.remaining - 1 });
        if (onNew !== null) { const f = await onNew(out.world, r.snap!, pathOf(idx)); if (f !== null) return f; }
      }
      return null;
    };
    let cur = await take();
    if (cur === null) return null;
    let results = await this.run(cur.planned.map((p) => p.item), step);
    for (;;) {
      // the adapter is idle: the next window is sent before this one is judged, so that the code under test and the judging go on at the same time. There is still one
      // request outstanding at any moment. (A search that asks the adapter more while it judges, as faults do, runs one window at a time.)
      let next: Window | null = null;
      let nextRun: Promise<StepResult[]> | null = null;
      if (onNew === null) {
        for (const e of cur.nodes) this.free(e.snap);
        next = await take();
        if (next !== null) nextRun = this.run(next.planned.map((p) => p.item), step);
      }
      let failure: Failure | null = null;
      try {
        failure = await judge(cur, results);
      } catch (e) {
        // a request still outstanding ends before the error is told
        if (nextRun !== null) await nextRun.catch(() => {});
        throw e;
      }
      if (failure !== null) {
        if (nextRun !== null) await nextRun.catch(() => {});
        return failure;
      }
      if (nextRun !== null) results = await nextRun;
      if (onNew !== null) for (const e of cur.nodes) this.free(e.snap);
      if (next !== null) { cur = next; continue; }
      const again = await take();
      if (again === null) break;
      cur = again;
      results = await this.run(cur.planned.map((p) => p.item), step);
    }
    return null;
  }

  protected async start(step: string): Promise<{ snap: Handle; fp: string }> {
    const r = await this.client.reset(step);
    const again = await this.client.observe(step);
    // two observations of the same state are the same state, whatever order the adapter writes its rows in
    const first = projectObserved(r.observe, new Map(), step), second = projectObserved(again, new Map(), step);
    if (!first.same(second)) {
      await this.client.abandon();
      throw new AdapterError(`${step}: the adapter's observe after reset is not what reset reported (${difference(first, second, "reset", "observe").join("; ")}): it is not deterministic`);
    }
    // and the state the code starts in is the specification's initial world
    const initial = project(this.kernel.initialWorld(), this.exclude);
    const seen = projectObserved(r.observe, this.exclude, step);
    if (!seen.same(initial)) {
      await this.client.abandon();
      throw new AdapterError(`${step}: after reset the code is not in the specification's initial world (${difference(initial, seen).join("; ")}): the adapter does not start the code from nothing`);
    }
    return { snap: r.snap, fp: this.caps.fingerprint ? r.fingerprint : JSON.stringify(r.observe) };
  }

  async sequential(): Promise<Failure | null> {
    const step = "sequential replay";
    const { snap, fp } = await this.start(step);
    const failure = await this.bfs(this.kernel.initialWorld(), snap, fp, this.bounds.depth, new Map(), null, step);
    if (failure === null && this.stats.commands === 0) throw new ReplayError(`no command was replayed (replay depth ${this.bounds.depth}, and no command enabled at the start, or none within it): the row proves nothing`);
    return failure;
  }

  /** The labels declared lost (check.cue faults: lost). */
  protected get lost(): Set<string> { return this.caps.lost ?? new Set(); }

  /** Whether a lost answer is declared for some label. */
  get losesDeclared(): boolean { return this.lost.size > 0; }

  /** The labels declared stalled (check.cue faults: stall). */
  protected get stall(): Set<string> { return this.caps.stall ?? new Set(); }

  /** Whether a stall is declared for some label. */
  get stallsDeclared(): boolean { return this.stall.size > 0; }

  /** Whether the search counts its states and commands (the stall pass walks the same states again and does not). */
  protected counting = true;

  /** The labels declared late (check.cue faults: late). */
  protected get late(): Set<string> { return this.caps.late ?? new Set(); }

  /** Whether a late effect is declared for some label. */
  get latesDeclared(): boolean { return this.late.size > 0; }

  /** Fault mode: every command, at every product state up to the prefix depth, with each declared outside call failing in turn. */
  async faults(): Promise<Failure | null> {
    if (this.faultRules.size === 0) throw new ReplayError("no faults declared: pass --check with a `faults` section");
    const step = "fault injection";
    const { snap, fp } = await this.start(step);
    const failure = await this.bfs(this.kernel.initialWorld(), snap, fp, this.bounds.prefix, new Map(), (w, s, path) => this.faultsAt(w, s, path), step);
    if (failure === null && this.stats.faults === 0) {
      throw new ReplayError(`faults are declared (${[...this.faultRules.keys()].join(", ")}) but no outside call was made to fail: no command of this code makes one, so the row proves nothing about them`);
    }
    if (failure === null) {
      // each declared label must have been failed: a label no call of the code carries (a misspelling, another adapter's naming) would pass for nothing
      const never = [...this.faultRules.keys()].filter((l) => !this.stats.injected.has(l));
      if (never.length > 0) throw new ReplayError(`faults are declared for ${never.map((l) => JSON.stringify(l)).join(", ")}, and no outside call of ${never.length === 1 ? "that label was" : "those labels were"} made to fail: no command within the bounds makes ${never.length === 1 ? "such a call" : "such calls"} (a label is the adapter's own text, matched exactly), so the row proves nothing about ${never.length === 1 ? "it" : "them"}`);
      // each label declared lost must have shown a trace: a lost answer that left the world the failure before the call left proves nothing about a lost response
      const silent = [...this.lost].filter((l) => !this.stats.lostTold.has(l)).sort(cmpStr);
      if (silent.length > 0) {
        const one = silent.length === 1;
        throw new ReplayError(`lost responses are declared for ${silent.map((l) => JSON.stringify(l)).join(", ")} (check.cue faults lost), and no lost answer of ${one ? "that call" : "those calls"} left a world other than the one the same call failing before it reached the outside left: the ${one ? "call's" : "calls'"} effect is not seen (it has none the adapter observes, the code undoes it, or the adapter does not make the call), so the row proves nothing about a lost response`);
      }
      // the same for a late effect
      const quiet = [...this.late].filter((l) => !this.stats.lateTold.has(l)).sort(cmpStr);
      if (quiet.length > 0) {
        const one = quiet.length === 1;
        throw new ReplayError(`late effects are declared for ${quiet.map((l) => JSON.stringify(l)).join(", ")} (check.cue faults late), and no late call of ${one ? "that label" : "those labels"} left a world other than the one the same call failing before it reached the outside left: the late effect is not seen (it has none the adapter observes, the outside refuses it once the code gave up, or the adapter does not make the call after the command), so the row proves nothing about a late effect`);
      }
      // the stalls come last, once every other fault conforms: each costs the code's deadline in real time, and a report that differs above stays what it was
      if (this.stallsDeclared) {
        this.stats.stallPass = true;
        this.counting = false;
        try {
          const again = await this.start(step);
          return await this.bfs(this.kernel.initialWorld(), again.snap, again.fp, this.bounds.prefix, new Map(), (w, s, path) => this.stallsAt(w, s, path), step);
        } finally { this.counting = true; }
      }
    }
    return failure;
  }

  private async faultsAt(world: World, snap: Handle, prefix: Act[]): Promise<Failure | null> {
    const step = "fault injection";
    const now = world.now;
    const before = project(world, this.exclude);
    const acts = await this.acts(world, step);
    // the dry runs of every command, in one request: which outside calls each makes
    const dry = await this.run(acts.map(({ act, wire }) => this.item(snap, wire, act.variant, now, "record", false, false)), `${step}, dry runs`);
    // then each declared call of each command made to fail (and a retry after it, where the rule says so), in one request
    type Plan = { a: number; k: number; label: string; after: FaultAfter; at: number; lost: boolean; loseAt: number; late: boolean; lateAt: number };
    const plan: Plan[] = [];
    const items: StepItem[] = [];
    acts.forEach(({ act, wire }, a) => {
      dry[a].calls!.forEach((label, i) => {
        const after = this.faultRules.get(label);
        if (after === undefined) return;
        const lost = this.lost.has(label);
        const late = this.late.has(label);
        const at = items.length;
        items.push(this.item(snap, wire, act.variant, now, { fail: i + 1 }, true, false));
        if (after === "retryable") items.push(this.item("current", wire, act.variant, now, "none", true, false));
        // the same call made whole and its answer lost, from the same state, then the retry from where it left the code
        const loseAt = items.length;
        if (lost) {
          items.push(this.item(snap, wire, act.variant, now, { lose: i + 1 }, true, false));
          items.push(this.item("current", wire, act.variant, now, "none", true, false));
        }
        // the same call timing out before it takes effect, and made after the command, from the same state, then the retry
        const lateAt = items.length;
        if (late) {
          items.push(this.item(snap, wire, act.variant, now, { late: i + 1 }, true, false));
          items.push(this.item("current", wire, act.variant, now, "none", true, false));
        }
        plan.push({ a, k: i + 1, label, after, at, lost, loseAt, late, lateAt });
      });
    });
    const res = items.length ? await this.run(items, `${step}, failing calls`) : [];
    for (let a = 0; a < acts.length; a++) {
      const { act } = acts[a];
      const out = this.kernel.commit(world, act.cmd);
      const specAfter = out.applied ? project(out.world, this.exclude) : before;
      for (const p of plan.filter((x) => x.a === a)) {
        const r = res[p.at];
        this.checkInjected(r, act, p, dry[a].calls!, step, `failing calls`, "failed");
        this.stats.faults++;
        this.stats.injected.set(p.label, (this.stats.injected.get(p.label) ?? 0) + 1);
        const observed = projectObserved(r.observe!, this.exclude, `${step}, failing call ${p.k}`);
        const failObserved = observed;
        const f = await this.afterFailure(prefix, act, p, r, observed, out, specAfter, before, async () => res[p.at + 1], step, `failing call ${p.k}`, undefined, dry[a].calls!);
        if (f !== null) return f;
        if (p.lost) { const f = this.judgeUnreturned("lost", res, p.loseAt, p, act, dry[a].calls!, prefix, out, specAfter, failObserved, step); if (f !== null) return f; }
        if (p.late) { const f = this.judgeUnreturned("late", res, p.lateAt, p, act, dry[a].calls!, prefix, out, specAfter, failObserved, step); if (f !== null) return f; }
      }
    }
    return null;
  }

  /**
   * What must hold after the k-th call failed before it reached the outside, or never answered and was given up (`stall` says how): the label's own rule,
   * `unchanged` or `retryable` (the same command run again, which `retry` fetches). Null when it holds.
   */
  private async afterFailure(
    prefix: Act[], act: Act, p: { k: number; label: string; after: FaultAfter }, r: StepResult, observed: Projection, out: Outcome, specAfter: Projection, before: Projection,
    retry: () => Promise<StepResult>, step: string, what: string, stall: "cancelled" | "abandoned" | undefined, dryCalls: string[],
  ): Promise<FaultFailure | null> {
    const extra = stall === undefined ? {} : { stall, bound: this.client.hangMs };
    if (p.after === "unchanged") {
      const want = r.reply.kind === "applied" ? specAfter : before;
      // a reply of applied is the code's claim that the command took effect: the specification must apply it too
      if (!observed.same(want) || (r.reply.kind === "applied" && !out.applied)) {
        return { k: "fault", prefix, act, call: p.k, label: p.label, dryCalls, after: p.after, reply: r.reply, retry: null, expected: want, observed, afterReply: r.reply.kind === "applied" && !out.applied, ...extra };
      }
    } else {
      // a caller told "applied" never retries: that reply must already leave the specification's world
      if (r.reply.kind === "applied" && (!out.applied || !observed.same(specAfter))) {
        return { k: "fault", prefix, act, call: p.k, label: p.label, dryCalls, after: p.after, reply: r.reply, retry: null, expected: specAfter, observed, afterReply: true, ...extra };
      }
      // after a stalled call the code's own deadline may retry the call and succeed: told applied (and the world matches), the caller does not retry either
      if (stall !== undefined && r.reply.kind === "applied") return null;
      this.stats.retries++;
      const rr = await retry();
      this.stats.commands++;
      const seen = projectObserved(rr.observe!, this.exclude, `${step}, retry after ${what}`);
      if (!matches(rr.reply, out) || !seen.same(specAfter)) {
        return { k: "fault", prefix, act, call: p.k, label: p.label, dryCalls, after: p.after, reply: r.reply, retry: rr.reply, expected: specAfter, observed: seen, afterReply: false, ...extra };
      }
    }
    return null;
  }

  /** Stall pass: every command at every state, with each declared label's call held unanswered until the code gives it up by its own deadline. */
  private async stallsAt(world: World, snap: Handle, prefix: Act[]): Promise<Failure | null> {
    const step = "fault injection, stalls";
    const now = world.now;
    const before = project(world, this.exclude);
    const acts = await this.acts(world, step);
    const dry = await this.run(acts.map(({ act, wire }) => this.item(snap, wire, act.variant, now, "record", false, false)), `${step}, dry runs`);
    for (let a = 0; a < acts.length; a++) {
      const { act, wire } = acts[a];
      const out = this.kernel.commit(world, act.cmd);
      const specAfter = out.applied ? project(out.world, this.exclude) : before;
      for (const [i, label] of dry[a].calls!.entries()) {
        const after = this.faultRules.get(label);
        if (after === undefined || !this.stall.has(label)) continue;
        const p = { k: i + 1, label, after };
        // a stall item goes alone in its request, and its retry in the next
        const [r] = await this.run([this.item(snap, wire, act.variant, now, { stall: i + 1 }, true, false)], `${step}, stalled call ${p.k}`);
        this.checkInjected(r, act, p, dry[a].calls!, step, `stalled calls`, "stalled");
        if (r.leaked === true) throw new ReplayError(`the code kept running after its stalled call was ended (${describeCmd(act.cmd)}, call ${p.k} ${label}): it wrote, or could write, after the run was given up, so nothing more is run on it`);
        this.stats.stalls++;
        if (r.stall === "hung") {
          return { k: "fault", prefix, act, call: p.k, label, dryCalls: dry[a].calls!, after, reply: r.reply, retry: null, expected: before, observed: before, afterReply: false, stall: "hung", bound: this.client.hangMs };
        }
        const observed = projectObserved(r.observe!, this.exclude, `${step}, stalled call ${p.k}`);
        const f = await this.afterFailure(prefix, act, p, r, observed, out, specAfter, before, async () => (await this.run([this.item("current", wire, act.variant, now, "none", true, false)], `${step}, retry`))[0], step, `stalled call ${p.k}`, r.stall as "cancelled" | "abandoned", dry[a].calls!);
        if (f !== null) return f;
      }
    }
    return null;
  }

  /**
   * The k-th call of a command with its answer lost after it took effect ("lost"), or timed out before it took effect and made after the command ("late"), and
   * the retry: both are judged the same way, by retryable alone, on the world once the effect is there. The items are at `at` (the call) and `at + 1` (the retry).
   */
  private judgeUnreturned(kind: "lost" | "late", res: StepResult[], at: number, p: { k: number; label: string }, act: Act, dryCalls: string[], prefix: Act[], out: Outcome, specAfter: Projection, failObserved: Projection, step: string): Failure | null {
    const r = res[at];
    const isLate = kind === "late";
    this.checkInjected(r, act, p, dryCalls, step, isLate ? `late effects` : `lost answers`, kind);
    const what = isLate ? "late effect" : "lost answer";
    if (isLate) this.stats.late++; else this.stats.lost++;
    const observed = projectObserved(r.observe!, this.exclude, `${step}, ${what} of call ${p.k}`);
    if (!observed.same(failObserved)) (isLate ? this.stats.lateTold : this.stats.lostTold).add(p.label);
    const flag = isLate ? { late: true } : { lost: true };
    if (r.reply.kind === "applied" && (!out.applied || !observed.same(specAfter))) {
      return { k: "fault", prefix, act, call: p.k, label: p.label, dryCalls, after: "retryable", reply: r.reply, retry: null, expected: specAfter, observed, afterReply: true, ...flag };
    }
    // a caller told "applied" never retries: that reply already left the specification's world
    if (r.reply.kind === "applied") return null;
    this.stats.retries++;
    const rr = res[at + 1];
    this.stats.commands++;
    const seen = projectObserved(rr.observe!, this.exclude, `${step}, retry after the ${what} of call ${p.k}`);
    if (!matches(rr.reply, out) || !seen.same(specAfter)) {
      return { k: "fault", prefix, act, call: p.k, label: p.label, dryCalls, after: "retryable", reply: r.reply, retry: rr.reply, expected: specAfter, observed: seen, afterReply: false, ...flag };
    }
    return null;
  }

  /** What an item with a call made to fail (or its answer lost) must report: the call that was, and the first k calls the dry run's. */
  private checkInjected(r: StepResult, act: Act, p: { k: number; label: string }, dryCalls: string[], step: string, items: string, how: "failed" | "lost" | "late" | "stalled") {
    if (r.injected === undefined) {
      throw new ReplayError(`the command ${describeCmd(act.cmd)} made fewer outside calls than in its dry run (it did not reach its call ${p.k}): the code is nondeterministic, so the replay cannot say anything`);
    }
    if (r.injected !== p.label) throw new ReplayError(`the command ${describeCmd(act.cmd)} made ${r.injected} as its call ${p.k}, and ${p.label} in its dry run: the code is nondeterministic, so the replay cannot say anything`);
    // the calls the code made while its call k failed are its own: the first k are the dry run's, and the k-th is the one that failed
    const made = r.calls!;
    if (made.length < p.k || made.slice(0, p.k).some((l, i) => l !== dryCalls[i])) {
      const with_ = how === "failed" ? `its call ${p.k} failed` : how === "late" ? `its call ${p.k} timed out before it took effect` : how === "stalled" ? `its call ${p.k} stalled` : `the answer of its call ${p.k} lost`;
      const tail = how === "failed" ? "the failed call included (the call fails inside the code's port, and the command runs on from there)"
        : how === "late" ? "the late call included (the call times out inside the code's port, the command runs on, and the call is made after the command)"
        : how === "stalled" ? "the stalled call included (the call is held inside the code's port until the code gives it up)"
        : "the lost call included (the call is made whole inside the code's port, its answer is lost, and the command runs on from there)";
      throw new AdapterError(`${step}, ${items}: the adapter reports for the command ${describeCmd(act.cmd)} with ${with_} the outside calls [${made.join(", ")}], and its dry run made [${dryCalls.join(", ")}]: the first ${p.k} must be the same, ${tail}`);
    }
  }

  /**
   * The replies of the code and the specification along a path, for reports: the code is reset and run again, or restored to `from` (a handle, and the world the
   * specification is in there). With `keep`, the state the path ends in is kept and its handle is the trace's `snap`.
   */
  async trace(steps: Act[], step = "the report's replay", from?: { world: World; snap: Handle }, keep = false): Promise<Trace> {
    let w = from?.world ?? this.kernel.initialWorld();
    let observedRaw: Observed;
    let endSnap: Handle | undefined;
    if (from === undefined) {
      const r = await this.client.reset(step);
      if (keep && steps.length === 0) endSnap = r.snap; else this.free(r.snap);
      observedRaw = r.observe;
    } else observedRaw = null as unknown as Observed;
    const replies: Reply[] = [], outs: Outcome[] = [], befores: World[] = [];
    const codes: StepCode[] = [];
    if (steps.length) {
      const items = steps.map((s, i) => this.item(i === 0 && from !== undefined ? from.snap : "current", jsonCompact(cmdJson(s.cmd)), s.variant, 0, "none", i === steps.length - 1, keep && i === steps.length - 1));
      // a report that points at the code asks for each step's calls with their sites (the same replies and the same state: the points only record)
      if (this.report.sites) for (const it of items) { it.points = "record"; it.sites = true; }
      if (this.report.lines) for (const it of items) it.lines = true;
      // the clock the code is told is the specification's at that step
      let cur = w;
      items.forEach((it, i) => { it.now = cur.now; cur = this.kernel.commit(cur, steps[i].cmd).world; });
      const res = await this.run(items, step);
      observedRaw = res[res.length - 1].observe!;
      if (keep) endSnap = res[res.length - 1].snap;
      if (this.report.sites || this.report.lines) for (const r1 of res) codes.push({ calls: (r1.calls ?? []).map((label, j) => ({ label, site: r1.callSites?.[j] ?? null })), ...(r1.lines !== undefined ? { lines: r1.lines } : {}) });
      for (let i = 0; i < steps.length; i++) {
        befores.push(w);
        replies.push(res[i].reply);
        const o = this.kernel.commit(w, steps[i].cmd);
        outs.push(o);
        w = o.world;
      }
    } else if (from !== undefined) throw new ReplayError("a path run from a state has at least one step");
    const t = new Trace(steps, w, replies, outs, befores, projectObserved(observedRaw, this.exclude, step), project(w, this.exclude));
    t.snap = endSnap;
    t.code = codes;
    return t;
  }
}

// ---- the report

export const fieldsText = (m: Map<string, V>): string => m.size === 0 ? "" : " {" + [...m.keys()].sort(cmpStr).map((k) => `${k}=${valueKey2(m.get(k)!)}`).join(", ") + "}";
const valueKey2 = (v: V): string => String(v);
export const rowText = (r: RowView | undefined): string => r === undefined ? "(absent)" : `${r.state}${fieldsText(r.fields)}`;
const outText = (o: OutView, n: number): string => `${o.ref} ${o.effect}${fieldsText(o.payload)}` + (n > 1 ? ` x${n}` : "");
export const ordinal = (k: number): string => k === 1 ? "1st" : k === 2 ? "2nd" : k === 3 ? "3rd" : `${k}th`;
export const variantText = (s: Act): string => s.variant === "" ? "" : `  [input: ${s.variant}]`;
/** The text Kotlin's `toString` of an outbox entry gives: the order the report lists a difference in. */
const outSort = (o: OutView): string => `OutView(ref=${o.ref}, effect=${o.effect}, payload={${[...o.payload].map(([k, v]) => `${k}=${v}`).join(", ")}})`;

function outUnion(l: Projection, r: Projection): OutView[] {
  const seen = new Map<string, OutView>();
  for (const [k, o] of l.outbox) seen.set(k, o);
  for (const [k, o] of r.outbox) if (!seen.has(k)) seen.set(k, o);
  return [...seen.values()].sort((a, b) => cmpStr(outSort(a), outSort(b)));
}

function refUnion(l: Projection, r: Projection): string[] {
  return [...new Set([...l.rows.keys(), ...r.rows.keys()])].sort(cmpRef);
}

export function difference(e: Projection, o: Projection, left = "specification", right = "code"): string[] {
  const out: string[] = [];
  for (const ref of refUnion(e, o)) {
    const a = e.rows.get(ref), b = o.rows.get(ref);
    if (a !== undefined && b !== undefined && a.state === b.state && fieldsKey(a.fields) === fieldsKey(b.fields)) continue;
    if (a === undefined) out.push(`${ref}: ${left} has no row, ${right} has ${b!.state}`);
    else if (b === undefined) out.push(`${ref}: ${left} has ${a.state}, ${right} has no row`);
    else if (a.state !== b.state) out.push(`${ref}.state: ${left} ${a.state}, ${right} ${b.state}`);
    else {
      for (const k of [...new Set([...a.fields.keys(), ...b.fields.keys()])].sort(cmpStr)) {
        if (a.fields.get(k) !== b.fields.get(k)) out.push(`${ref}.${k}: ${left} ${a.fields.has(k) ? String(a.fields.get(k)) : "absent"}, ${right} ${b.fields.has(k) ? String(b.fields.get(k)) : "absent"}`);
      }
    }
  }
  for (const ov of outUnion(e, o)) {
    const key = outKey(ov.ref, ov.effect, ov.payload);
    const a = e.outbox.get(key)?.n ?? 0, b = o.outbox.get(key)?.n ?? 0;
    if (a !== b) out.push(`outbox ${ov.ref} ${ov.effect}: ${left} ${a}, ${right} ${b}`);
  }
  return out;
}

/** The two worlds side by side, one line per row and outbox entry; `!` marks a line that differs. */
export function sideBySide(out: string[], lt: string, l: Projection, rt: string, r: Projection) {
  const lines: [boolean, string, string][] = [];
  for (const ref of refUnion(l, r)) {
    const a = l.rows.get(ref), b = r.rows.get(ref);
    const differs = a === undefined || b === undefined || a.state !== b.state || fieldsKey(a.fields) !== fieldsKey(b.fields);
    lines.push([differs, `${ref} ${rowText(a)}`, `${ref} ${rowText(b)}`]);
  }
  for (const ov of outUnion(l, r)) {
    const key = outKey(ov.ref, ov.effect, ov.payload);
    const a = l.outbox.get(key), b = r.outbox.get(key);
    lines.push([(a?.n ?? 0) !== (b?.n ?? 0), a === undefined ? `(no outbox ${ov.ref} ${ov.effect})` : `outbox ${outText(a, a.n)}`, b === undefined ? `(no outbox ${ov.ref} ${ov.effect})` : `outbox ${outText(b, b.n)}`]);
  }
  const width = Math.max(lt.length, ...lines.map((x) => x[1].length), 0);
  out.push(`    ${lt.padEnd(width)}  | ${rt}`);
  for (const [diff, a, b] of lines) out.push(`  ${diff ? "!" : " "} ${a.padEnd(width)}  | ${b}`);
}

export const specKind = (o: Outcome): string => o.applied ? "applied" : "refused";

export function replyDifference(t: Trace, i: number): string | null {
  if (i < 0) return null;
  const spec = specKind(t.specOutcomes[i]);
  const code = t.codeReplies[i];
  return code.kind === spec ? null : `command ${i + 1}: specification ${spec}, code ${showReply(code)}`;
}

/** The `@code` lines of one step (or of A's part of a pair): each call with its site, and what the adapter does not report. */
export function codeLines(report: ReportOptions, code: StepCode | undefined): string[] {
  const out: string[] = [];
  if (!report.sites) out.push("@code call sites not reported (the adapter does not declare sites)");
  else for (const c of code?.calls ?? []) out.push(`@code call ${c.label}${c.site === null ? "" : `  ${siteText(c.site)}`}`);
  if (!report.lines) out.push("@code lines not reported (the adapter does not declare lines)");
  else out.push(`@code ran: ${linesText(code?.lines ?? {})}`);
  return out;
}

export function stepLines(out: string[], t: Trace, offset: number, r?: Replay) {
  t.steps.forEach((s, i) => {
    out.push(`  ${offset + i + 1}. ${describeCmd(s.cmd)}${s.variant === "" ? "" : `  [input: ${s.variant}]`}`);
    out.push(`       code: ${showReply(t.codeReplies[i])}; specification: ${specKind(t.specOutcomes[i])}${replyDifference(t, i) !== null ? "   <- the replies differ" : ""}`);
    if (r !== undefined && r.report.where) {
      for (const l of specLines(r.program, r.report.pos, t.worldsBefore[i], s.cmd)) out.push(`       ${l}`);
      for (const l of codeLines(r.report, t.code[i])) out.push(`       ${l}`);
    }
  });
}

export function sentence(out: string[], diffs: string[]) {
  if (diffs.length === 0) return;
  out.push(`Difference: ${diffs[0]}` + (diffs.length > 1 ? ` (and ${diffs.length - 1} more)` : ""));
}

/** The text report of a sequential or fault replay: the same words as the in-process replay of the JVM library. */
/** Who answered for the code: what the adapter calls itself and the digest of its sources, so that a gate can pin the adapter. */
export type AdapterIdentity = { implementation: string; sources: string | null };

export async function replayText(r: Replay, mode: "seq" | "fault", specPath: string, failure: Failure | null, adapter: AdapterIdentity | null = null): Promise<string> {
  const out: string[] = [];
  const p = r.program;
  const b = p.bounds;
  const rb = r.bounds;
  out.push(`Replay of ${r.adapterName} against ${p.name}, rules ${p.rules} (${specPath}), ${mode === "seq" ? "sequential" : "fault injection"}`);
  if (adapter !== null) out.push(`Adapter: ${adapter.implementation === "" ? "(unnamed)" : adapter.implementation}; sources ${adapter.sources === null ? "not declared" : `sha256:${adapter.sources}`}`);
  out.push(`bounds: ${b.instances} instances, contacts ${showList(b.contacts)}, clock ${showList(b.clock)}` + (b.values.size === 0 ? "" : `, values ${showValues(b.values)}`) +
    `, replay depth ${mode === "seq" ? rb.depth : `${rb.prefix} prefix`}`);
  if (r.exclude.size > 0) out.push(`not compared: ${[...r.exclude].map(([m, f]) => `${m}.${[...f].join(",")}`).join("; ")}`);
  const s = r.stats;
  out.push(mode === "seq" ? `product states visited: ${s.states}; commands replayed: ${s.commands}` : `product states visited: ${s.states}; commands replayed: ${s.commands}; faults injected: ${s.faults}; ${r.losesDeclared ? `lost responses injected: ${s.lost}; ` : ""}${r.latesDeclared ? `late effects injected: ${s.late}; ` : ""}${s.stallPass ? `stalls injected: ${s.stalls}; ` : ""}retries: ${s.retries}`);
  out.push("");
  if (failure === null) out.push("Verdict: CONFORMS (no difference within the bounds)");
  else if (failure.k === "seq") await sequentialText(out, r, failure);
  else if (failure.k === "fault") await faultText(out, r, failure);
  else throw new Error("an interleaved difference is reported by interText");
  return out.join("\n") + "\n";
}

export async function sequentialText(out: string[], r: Replay, f: SeqFailure) {
  out.push("Verdict: DIFFERS");
  out.push(`shortest sequence: ${f.path.length} commands`);
  out.push("");
  const t = await r.trace(f.path);
  // what the code did when the sequence was found, and what it does when it is run again for this report, must be the same: else it is not deterministic
  if (t.observed.key !== f.observedKey || showReply(t.codeReplies[t.codeReplies.length - 1]) !== showReply(f.lastReply)) {
    throw new AdapterError("the sequence that differs was run again for the report and did not give the same reply and state: the code behind the adapter is not deterministic");
  }
  stepLines(out, t, 0, r);
  out.push("");
  const last = t.steps.length - 1;
  const replyDiff = replyDifference(t, last);
  sideBySide(out, "expected (specification)", t.expected, "observed (code)", t.observed);
  sentence(out, [...(replyDiff === null ? [] : [replyDiff]), ...difference(t.expected, t.observed)]);
}

async function faultText(out: string[], r: Replay, f: FaultFailure) {
  out.push("Verdict: DIFFERS (fault)");
  out.push("");
  const pre = await r.trace(f.prefix, "the report's replay", undefined, r.report.sites);
  if (f.prefix.length === 0) out.push("prefix: none (the empty world)");
  else { out.push(`prefix: ${f.prefix.length} commands, each conforming`); stepLines(out, pre, 0, r); }
  out.push(`world after the prefix: ${worldLine(r.program, pre.world)}`);
  out.push("");
  out.push(`command: ${describeCmd(f.act.cmd)}${variantText(f.act)}`);
  if (r.report.where) out.push(...specLines(r.program, r.report.pos, pre.world, f.act.cmd));
  if (f.stall === "hung") {
    out.push(`its ${ordinal(f.call)} outside call (${f.label}) never answered (injected: the call stalled)`);
    out.push(`STALL: the code did not give up on the call within ${f.bound} ms (--hang-ms): it sets no deadline on it, or one longer than that (or it gave the call up and kept the command running past that time), so a caller waits for as long as the outside does not answer`);
    out.push("must hold (check.cue faults): stall (the code gives up on a call that never answers by a deadline of its own)");
    return;
  }
  out.push(`its ${ordinal(f.call)} outside call (${f.label}) ${f.stall !== undefined ? `never answered (injected: the call stalled), and the code gave up on it by its own deadline: ${f.stall === "cancelled" ? "it cancelled the call" : "it left the call waiting, and the outside ended it after the command"}` : f.late === true ? "timed out before it took effect, and took effect after the command (injected)" : f.lost === true ? "took effect, and its answer was lost (injected)" : "failed before it reached the outside (injected)"}`);
  if (r.report.where) {
    // the injected call's site: a report-only dry run of the command from the state after the prefix
    if (!r.report.sites) out.push("@code call sites not reported (the adapter does not declare sites)");
    else { const site = await r.siteOf(pre.snap!, f.act, pre.world.now, f.call, "the report's replay"); out.push(`@code call ${f.label}${site === null ? "" : `  ${siteText(site)}`}`); }
  }
  out.push(`code reply: ${showReply(f.reply)}`);
  out.push("must hold after (check.cue faults): " + (f.stall !== undefined ? "stall, then " : "") + (f.late === true
    ? "late: retryable (the call took effect after the code gave up on it; the same command, run again, gives the specification's reply and world after one application: its effect is not made twice)"
    : f.lost === true
    ? "lost: retryable (the call took effect; the same command, run again, gives the specification's reply and world after one application: its effect is not made twice)"
    : f.after === "unchanged"
    ? "unchanged (the world is the one before the command, unless the code replied applied; then it is the specification's)"
    : "retryable (the same command, run again without the failure, gives the specification's reply and world)"));
  if (f.retry !== null) out.push(`retry reply: ${showReply(f.retry)}`);
  out.push("");
  const spec = r.kernel.commit(pre.world, f.act.cmd).applied ? "applied" : "refused";
  if (f.afterReply) {
    sideBySide(out, "expected after the reply (specification)", f.expected, "observed after the reply (code)", f.observed);
    sentence(out, [
      spec !== "applied" ? `the code replied applied after the failure, the specification ${spec} the command` : "the code replied applied after the failure, and a caller told that does not retry, but the world is not the specification's after the command",
      ...difference(f.expected, f.observed),
    ]);
    return;
  }
  const retry = f.after === "retryable";
  sideBySide(out, retry ? "expected after the retry (specification)" : "expected (specification)", f.expected, retry ? "observed after the retry (code)" : "observed (code)", f.observed);
  const replyDiff = f.retry !== null && f.retry.kind !== spec ? `the retry: specification ${spec}, code ${showReply(f.retry)}` : null;
  sentence(out, [...difference(f.expected, f.observed), ...(replyDiff === null ? [] : [replyDiff])]);
}
