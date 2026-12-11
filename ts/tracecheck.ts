// Check 3: a trace of what the code did (rows seen in a log or a table) against the specification.
//
// The checker keeps the set of specification worlds consistent with the trace so far. A step is a row, or several rows that share a `tx` (one transaction: a commit
// of the specification moves several rows at once, a log shows them one by one). For each step, from every world it advances to `at` and tries every outside and
// env command that touches the step's keys (or creates them), keeping the results whose covered rows changed exactly as the step says.
//
// The rows are read one step at a time: only the worlds consistent with the trace so far, and the step in hand, are held. Every step is handed to `onStep` and
// dropped; what is kept is the summary a report needs (the counts, the step that is a problem, what the specification allowed there).
import { fullKey, Kernel, worldLine, describeCmd, product, create, send, env, advance } from "./kernel.ts";
import type { Cmd, Violation, World } from "./kernel.ts";
import type { V } from "./fmt.ts";
import { show, showMap } from "./fmt.ts";
import type { MachineDef, Program, Ref, Ty } from "./program.ts";
import type { Header, TraceFile, TraceRow } from "./trace.ts";
import { showRow, TraceError, TraceParseError } from "./trace.ts";
import { RulesError } from "./rules.ts";

export type Verdict = "allowed" | "outside flow" | "not covered" | "VIOLATION";

export type StepResult = {
  n: number;
  rows: TraceRow[];
  verdict: Verdict;
  explainedBy: string[];
  reason: string | null;
  property: string | null;
  worldsBefore: number;
  worldsAfter: number;
  note: string | null;
  /** Properties broken in EVERY world consistent with the trace up to and including this (accepted) step. */
  broken: Violation[];
  /** Unrecorded moves of others (declared env commands) assumed to bridge a gap in a `covers: own` machine. */
  assumed: string[];
  /** Values the trace left out that the step is allowed only for (`machine/key.field=value`): the worlds with another value are refused by it. */
  assumedValues: string[];
};

/** What a run is asked: the cap of the world set, and what makes a run that found no violation fail all the same. */
export type TraceOptions = {
  cap: number;
  /** Every step that is not covered, or allowed only by a value the trace left out, fails the run. */
  strict: boolean;
  /** The run fails when more steps than this are not covered. */
  maxNotCovered: number | null;
  /** A trace of no rows is an error unless this says it is meant. */
  allowEmpty: boolean;
};
export const defaultOptions: TraceOptions = { cap: 1000, strict: false, maxNotCovered: null, allowEmpty: false };

/** The transactions remembered, to say that one came back after another: the most recent this many. */
export const TX_WINDOW = 100000;

export type TraceSummary = {
  program: Program;
  /** The rows of the whole file, those after a violation included (they are read to be checked as text). */
  rows: number;
  steps: number;
  counts: Record<Verdict, number>;
  /** Steps that bridged a gap by unrecorded moves of others, and steps allowed only for a value the trace left out. */
  assumedMoves: number;
  assumedValues: number;
  /** States a row names that the program's machine does not have, as `machine.state`, with the number of rows that name each (in the order they first appear). */
  unknownStates: Map<string, number>;
  capped: boolean;
  options: TraceOptions;
  /** The first step that is a problem (forbidden, or allowed but breaking a property); the check stops there. */
  problem: StepResult | null;
  /** For a violation: what the specification allows from (the first of) the worlds before the step. */
  allowedFrom: string[];
  /** The same, as what `--where` asks the kernel about: the first world before the step and the commands listed above, in their order. Read only when a report is asked to say where. */
  allowedAt: { world: World; cmds: Cmd[] } | null;
};

/** The reasons a run that found no violation is not accepted (--strict, --max-not-covered); empty when it is. */
export function notAccepted(r: TraceSummary): string[] {
  const out: string[] = [];
  const c = r.counts["not covered"];
  const o = r.options;
  if (o.strict && c > 0) out.push(`${c} step${c === 1 ? "" : "s"} not covered (--strict)`);
  if (o.strict && r.assumedValues > 0) out.push(`${r.assumedValues} step${r.assumedValues === 1 ? "" : "s"} allowed only for a value the trace left out (--strict)`);
  if (o.maxNotCovered !== null && c > o.maxNotCovered) out.push(`${c} step${c === 1 ? "" : "s"} not covered, more than --max-not-covered ${o.maxNotCovered}`);
  return out;
}

/** 0 no violation, 1 a violation, a property broken, or a run that is not accepted, 2 a capped world set (the finding is unsure either way) . */
export const traceExit = (r: TraceSummary): number => (r.capped ? 2 : r.problem !== null || notAccepted(r).length > 0 ? 1 : 0);

type Gap = { worlds: World[]; assumed: string[]; property: string | null; reason: string | null; note: string | null };

export function checkTrace(program: Program, file: TraceFile, onStep: ((s: StepResult) => void) | null, options: TraceOptions = defaultOptions): TraceSummary {
  const header = file.header();
  const summary: TraceSummary = {
    program, rows: 0, steps: 0, capped: false, problem: null, allowedFrom: [], allowedAt: null, options,
    counts: { allowed: 0, "outside flow": 0, "not covered": 0, VIOLATION: 0 }, assumedMoves: 0, assumedValues: 0, unknownStates: new Map(),
  };
  const check = new Check(program, header, file, summary, onStep, options.cap);
  try {
    check.run();
  } catch (e) {
    // the whole file is read before it is judged: an error in the text of a later line wins over an error found in judging an earlier one
    if (!(e instanceof TraceParseError)) {
      try {
        while (file.next() !== null);
      } catch (e2) {
        if (e2 instanceof TraceParseError) throw e2;
      }
    }
    throw e;
  }
  check.drain(); // the rest of the file, after a violation, is read as text
  summary.rows = file.rows;
  if (file.rows === 0 && !options.allowEmpty) throw new TraceError(`${file.path}: the trace has no rows: an export that found nothing is not a pass (--allow-empty says an empty trace is meant)`);
  return summary;
}

class Check {
  private readonly kernel: Kernel;
  private carry: TraceRow | null = null;
  /** The transactions already closed (the most recent TX_WINDOW): one that comes back after another transaction would be split in two silently. */
  private readonly closed = new Set<string>();

  constructor(
    private readonly program: Program,
    private readonly header: Header,
    private readonly file: TraceFile,
    private readonly summary: TraceSummary,
    private readonly onStep: ((s: StepResult) => void) | null,
    private readonly cap: number,
  ) {
    this.kernel = new Kernel(program);
  }

  private covered(machine: string): string {
    return this.header.covers.get(machine) ?? "all";
  }

  private machine(name: string): MachineDef {
    return this.program.machine(name);
  }

  /** Counts the states a row names that its machine does not have (a row of a machine the program lacks is an error, found when it is judged). */
  private tally(r: TraceRow) {
    const m = this.program.machines.get(r.machine);
    if (m === undefined) return;
    for (const st of [r.from, r.to]) {
      if (st === null || m.states.has(st)) continue;
      const k = `${r.machine}.${st}`;
      this.summary.unknownStates.set(k, (this.summary.unknownStates.get(k) ?? 0) + 1);
    }
  }

  private read(): TraceRow | null {
    const r = this.file.next();
    if (r !== null) this.tally(r);
    return r;
  }

  /** The rest of the file (after a violation) is read, as text and for the count of unknown states. */
  drain() {
    if (this.carry !== null) this.carry = null;
    while (this.read() !== null);
  }

  private group(): TraceRow[] | null {
    const first = this.carry ?? this.read();
    this.carry = null;
    if (first === null) return null;
    const g = [first];
    if (first.tx !== null) {
      if (this.closed.has(first.tx)) throw new TraceError(`${this.file.path}:${first.line}: tx ${first.tx} comes back after another transaction: the rows of one tx must be next to each other`);
      for (;;) {
        const r = this.read();
        if (r === null) break;
        if (r.tx !== null && r.tx === first.tx) g.push(r);
        else { this.carry = r; break; }
      }
      this.closed.add(first.tx);
      if (this.closed.size > TX_WINDOW) this.closed.delete(this.closed.values().next().value as string);
    }
    return g;
  }

  run() {
    const program = this.program;
    for (const c of this.header.covers.keys()) if (!program.machines.has(c)) throw new TraceError(`${this.file.path}:${this.header.line}: covers names the machine ${c}, which is not in the specification`);
    let worlds: World[] = [this.kernel.initialWorld()];
    let lastAt = -Infinity;
    for (let g = this.group(), idx = 0; g !== null; g = this.group(), idx++) {
      const n = idx + 1;
      const at = g[0].at;
      for (const r of g) if (r.at !== at) throw new TraceError(`${this.file.path}:${r.line}: rows of one tx must share \`at\``);
      if (at < lastAt) throw new TraceError(`${this.file.path}:${g[0].line}: \`at\` ${at} goes back in time (previous ${lastAt})`);
      lastAt = at;
      for (const r of g) if (!program.machines.has(r.machine)) throw new TraceError(`${this.file.path}:${r.line}: no machine ${r.machine} in the specification`);
      for (const r of g) this.names(r);

      let pre: World[] = [];
      for (const w0 of worlds) {
        const w = at > w0.now ? this.kernel.commit(w0, advance(at)).world : w0;
        for (const x of this.seed(w, g)) pre.push(x);
      }
      let assumed: string[] = [];
      let gapNote: string | null = null;
      const ownRows = g.filter((r) => this.covered(r.machine) === "own" && r.from !== null);
      if (ownRows.length > 0) {
        const gap = this.ownGap(pre, ownRows);
        if (gap.reason !== null) {
          this.finish({ n, rows: g, verdict: "VIOLATION", explainedBy: [], reason: gap.reason, property: gap.property, worldsBefore: pre.length, worldsAfter: 0, note: null, broken: [], assumed: [], assumedValues: [] }, pre.slice(0, 3), g);
          return;
        }
        pre = gap.worlds; assumed = gap.assumed; gapNote = gap.note;
      }
      const contra = this.contradiction(pre, g);
      if (contra !== null) {
        this.finish({ n, rows: g, verdict: "VIOLATION", explainedBy: [], reason: contra, property: null, worldsBefore: pre.length, worldsAfter: 0, note: null, broken: [], assumed: [], assumedValues: [] }, pre.slice(0, 3), g);
        return;
      }
      const matched = new Map<string, World>();
      const broken = new Map<string, Violation[]>();
      const flow = new Set<string>(), envs = new Set<string>();
      const cands = this.candidates(g, pre);
      const sources = new Set<World>();
      for (const w of pre) for (const cmd of cands) {
        const o = this.commit(w, cmd);
        if (!o.applied || !this.matches(g, w, o.world)) continue;
        sources.add(w);
        const k = fullKey(program, o.world);
        if (!matched.has(k)) { matched.set(k, o.world); broken.set(k, o.violations); }
        (cmd.k === "env" ? envs : flow).add(describeCmd(cmd));
      }
      if (matched.size > 0) {
        const all = [...matched.values()];
        if (all.length > this.cap) this.summary.capped = true;
        worlds = all.slice(0, this.cap);
        const [v, by] = flow.size > 0 ? (["allowed", flow] as const) : (["outside flow", envs] as const);
        // a property broken in every consistent world is reported on this step
        let names = null as Set<string> | null;
        for (const vs of broken.values()) {
          const mine = new Set(vs.map((x) => x.property));
          names = names === null ? mine : new Set([...names].filter((x) => mine.has(x)));
        }
        const hit: Violation[] = [];
        for (const n2 of names ?? []) {
          for (const vs of broken.values()) {
            const found = vs.find((x) => x.property === n2);
            if (found) { hit.push(found); break; }
          }
        }
        const assumedValues = pre.length > sources.size ? this.assumedValues(g, pre, sources) : [];
        const step: StepResult = { n, rows: g, verdict: v, explainedBy: [...by], reason: null, property: null, worldsBefore: pre.length, worldsAfter: worlds.length, note: gapNote, broken: hit, assumed, assumedValues };
        this.emit(step);
        if (hit.length > 0) { this.summary.problem = step; return; }
        continue;
      }
      // nothing explains it
      const [property, reason] = this.violationReason(g, pre);
      if (reason !== null) {
        this.finish({ n, rows: g, verdict: "VIOLATION", explainedBy: [], reason, property, worldsBefore: pre.length, worldsAfter: 0, note: gapNote, broken: [], assumed: [], assumedValues: [] }, pre.slice(0, 3), g);
        return;
      }
      worlds = pre.map((w) => this.observe(w, g));
      this.emit({
        n, rows: g, verdict: "not covered", explainedBy: [], reason: null, property: null, worldsBefore: pre.length, worldsAfter: worlds.length, broken: [], assumed: [], assumedValues: [],
        note: (gapNote === null ? "" : `${gapNote}; `) + `no declared arrow explains it and ${[...new Set(g.map((r) => r.machine))].join(", ")} is partial: the observed rows are taken as they are`,
      });
    }
  }

  /**
   * One command in one world. A world can hold an instance in a state its machine does not have (a row of a partially covered machine that named one is taken as it is):
   * the kernel cannot move it, so a command that needs it is refused.
   */
  private commit(w: World, cmd: Cmd): ReturnType<Kernel["commit"]> {
    try {
      return this.kernel.commit(w, cmd);
    } catch (e) {
      if (e instanceof Error && !(e instanceof RulesError) && e.message.startsWith("no state ")) {
        return { world: w, applied: false, reason: "an instance is in a state its machine does not have", violations: [], dropped: [], writes: [] };
      }
      throw e;
    }
  }

  /** An event the machine does not have, and a payload field the event does not have, are errors: a misspelt name must not make a row that is judged by nothing. */
  private names(r: TraceRow) {
    if (r.event === null) return;
    const m = this.machine(r.machine);
    const e = m.events.get(r.event);
    if (e === undefined) throw new TraceError(`${this.file.path}:${r.line}: event ${r.event} is not an event of ${r.machine}`);
    for (const k of r.payload.keys()) if (!e.payload.has(k)) throw new TraceError(`${this.file.path}:${r.line}: payload.${k} is not a payload field of ${r.machine}.${r.event}`);
  }

  private emit(s: StepResult) {
    this.summary.steps++;
    if (s.assumed.length > 0) this.summary.assumedMoves++;
    if (s.assumedValues.length > 0) this.summary.assumedValues++;
    this.summary.counts[s.verdict]++;
    this.onStep?.(s);
  }

  /** A violation: the step is the last, and what the specification allowed before it is kept. */
  private finish(s: StepResult, worlds: World[], g: TraceRow[]) {
    this.emit(s);
    this.summary.problem = s;
    this.summary.allowedFrom = this.allowedFrom(worlds, g);
  }

  /** Worlds reached from `w` by the shortest chain of declared env commands on `ref` (at most as many steps as the machine has states) that leaves the row in `to`. */
  private bridge(w: World, ref: Ref, to: string): [World, Cmd[]][] {
    const m = this.machine(ref.machine);
    const envs = [...m.events.values()].filter((e) => e.tier === "env");
    let frontier: [World, Cmd[]][] = [[w, []]];
    const seen = new Set<string>([fullKey(this.program, w)]);
    for (let depth = 1; depth <= m.states.size; depth++) {
      const next: [World, Cmd[]][] = [];
      for (const [x, path] of frontier) for (const e of envs) {
        const c = env(ref.machine, ref.key, e.name);
        const o = this.commit(x, c);
        if (!o.applied) continue;
        const k = fullKey(this.program, o.world);
        if (seen.has(k)) continue;
        seen.add(k);
        next.push([o.world, [...path, c]]);
      }
      const hit = next.filter(([x]) => x.rows.get(ref)?.state === to);
      if (hit.length > 0) return hit;
      frontier = next;
    }
    return [];
  }

  /** `covers: own`: a row whose `from` is not the tracked state is a gap (others' unrecorded writes): bridged by declared env commands, or judged. */
  private ownGap(pre: World[], rows: TraceRow[]): Gap {
    let ws = pre;
    const assumed = new Set<string>();
    const notes: string[] = [];
    const seenRefs = new Set<Ref>();
    for (const r of rows) {
      const ref = this.program.ref(r.machine, r.key);
      if (seenRefs.has(ref)) continue;
      seenRefs.add(ref);
      const before = ws;
      const kept: World[] = [];
      for (const w of before) {
        const st = w.rows.get(ref)?.state;
        if (st === undefined || st === r.from) { kept.push(w); continue; }
        for (const [bw, path] of this.bridge(w, ref, r.from!)) { kept.push(bw); for (const c of path) assumed.add(describeCmd(c)); }
      }
      if (kept.length > 0) { ws = kept; continue; }
      // no env path from any tracked state: judge the gap
      const m = this.machine(r.machine);
      const tracked = [...new Set(before.map((w) => w.rows.get(ref)?.state).filter((x): x is string => x !== undefined))];
      const s = tracked.join(" or ");
      for (const p of this.program.properties) {
        if (p.k === "stays" && p.machine === r.machine && tracked.every((t) => p.states.includes(t))) {
          return { worlds: [], assumed: [], property: p.name, reason: `${ref.name} left ${s} for ${r.from} by a write the trace did not record, and ${p.name} says a ${p.states.join(" or ")} instance stays`, note: null };
        }
      }
      if (tracked.every((t) => this.owned(m).has(t))) {
        return { worlds: [], assumed: [], property: null, reason: `an unrecorded write moved ${ref.name} from ${s}, which the flow owns, to ${r.from}: no declared env arrow leads from ${s} to ${r.from}`, note: null };
      }
      if (this.program.isComplete(r.machine)) {
        return { worlds: [], assumed: [], property: null, reason: `${ref.name} was ${s} and the trace says from ${r.from}: no declared env arrow leads there, and coverage of ${r.machine} is complete`, note: null };
      }
      // neither a violation nor bridged: the row is taken to have been in `from` (the gap is noted), and is judged as a step
      notes.push(`${ref.name} was ${s} and the trace says from ${r.from}: no declared env arrow leads there, so it is taken to have been in ${r.from}`);
      ws = before.map((w) => {
        const row = w.rows.get(ref);
        if (!row) return w;
        const rows = new Map(w.rows);
        rows.set(ref, { state: r.from!, fields: row.fields });
        return { ...w, rows };
      });
    }
    return { worlds: ws, assumed: [...assumed], property: null, reason: null, note: notes.length === 0 ? null : notes.join("; ") };
  }

  /**
   * The values the trace left out that this step is allowed only for: a field of a row the step touches that the step does not give, which the worlds
   * the step is allowed from hold in fewer values than the worlds before it. (The worlds differ because an input was not given when the instance was created.)
   */
  private assumedValues(g: TraceRow[], pre: World[], sources: Set<World>): string[] {
    const out: string[] = [];
    const seen = new Set<Ref>();
    for (const r of g) {
      const ref = this.program.ref(r.machine, r.key);
      if (seen.has(ref)) continue;
      seen.add(ref);
      const given = new Set<string>();
      for (const x of g) if (x.machine === r.machine && x.key === r.key) for (const k of x.fields.keys()) given.add(k);
      const names = new Set<string>();
      for (const w of pre) for (const k of w.rows.get(ref)?.fields.keys() ?? []) names.add(k);
      for (const f of names) {
        if (given.has(f)) continue;
        const all = new Set<string>(), kept: string[] = [];
        for (const w of pre) { const row = w.rows.get(ref); if (row !== undefined) all.add(show(row.fields.get(f) ?? null)); }
        for (const w of sources) { const row = w.rows.get(ref); if (row !== undefined) { const v = show(row.fields.get(f) ?? null); if (!kept.includes(v)) kept.push(v); } }
        if (kept.length > 0 && kept.length < all.size) for (const v of kept) out.push(`${ref.name}.${f}=${v}`);
      }
    }
    return out;
  }

  private createInputs(m: MachineDef, given: ReadonlyMap<string, V>): Map<string, V>[] {
    return product(m.input.map((n): [string, V[]] => {
      const g = given.get(n);
      return [n, g !== undefined && g !== null ? [g] : this.program.domain(n, m.context.get(n) ?? "int")];
    }));
  }

  /** A row first seen with a `from` state under `startIn`: the instance was already there, in that state. */
  private seed(w: World, g: TraceRow[]): World[] {
    let ws = [w];
    const seen = new Set<Ref>();
    for (const r of g) {
      const ref = this.program.ref(r.machine, r.key);
      if (seen.has(ref)) continue;
      seen.add(ref);
      const m = this.machine(r.machine);
      if (r.from === null || m.startIn === null || !m.startIn.includes(r.from) || m.spawnedBy !== "outside") continue;
      const from = r.from;
      const next: World[] = [];
      for (const x of ws) {
        if (x.rows.has(ref)) next.push(x);
        else for (const input of this.createInputs(m, r.fields)) {
          const o = this.kernel.commit(x, create(m.name, r.key, input, from));
          if (o.applied) next.push(o.world);
        }
      }
      ws = next;
    }
    return ws;
  }

  /**
   * The commands that may explain the step. With `tracked` (the worlds before it), an event no tracked state of the row's instance has an arrow for is left out:
   * the kernel refuses it in every one of those worlds. A row that has a payload and no event leaves out the events that lack one of its fields.
   */
  private candidates(g: TraceRow[], tracked: World[] | null = null): Cmd[] {
    const out: Cmd[] = [];
    const seen = new Set<Ref>();
    for (const r of g) {
      const ref = this.program.ref(r.machine, r.key);
      if (seen.has(ref)) continue;
      seen.add(ref);
      const m = this.machine(r.machine);
      if (r.from === null) {
        if (m.spawnedBy !== "outside") continue;
        for (const input of this.createInputs(m, r.fields)) for (const s of [null, ...(m.startIn ?? [])]) out.push(create(m.name, r.key, input, s));
      } else {
        const states = tracked === null ? null : new Set(tracked.map((w) => w.rows.get(ref)?.state).filter((x): x is string => x !== undefined));
        for (const e of m.events.values()) {
          if (r.event !== null && e.name !== r.event) continue;
          if (r.event === null) { let fits = true; for (const k of r.payload.keys()) if (!e.payload.has(k)) fits = false; if (!fits) continue; }
          if (states !== null && ![...states].some((st) => (m.states.get(st)?.on.get(e.name)?.length ?? 0) > 0)) continue;
          if (e.tier === "outside") {
            for (const p of product([...e.payload].map(([n, t]): [string, V[]] => {
              const v = r.payload.get(n);
              return [n, v !== undefined && v !== null ? [v] : this.program.domain(n, t as Ty)];
            }))) out.push(send(m.name, r.key, e.name, p));
          } else if (e.tier === "env") out.push(env(m.name, r.key, e.name));
        }
      }
    }
    return out;
  }

  /** What a covered row shows: all of it, or (creation) that it exists with its input fields. */
  private view(machine: string, row: { state: string; fields: ReadonlyMap<string, V> } | undefined): string | null {
    if (row === undefined) return null;
    const m = this.machine(machine);
    if (this.covered(machine) === "creation") return "creation|" + m.input.map((n) => show(row.fields.get(n) ?? null)).join(",");
    return `${row.state}|` + [...row.fields].filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).sort().join(",");
  }

  private matches(g: TraceRow[], pre: World, post: World): boolean {
    const refs = new Set<Ref>(g.map((r) => this.program.ref(r.machine, r.key)));
    for (const r of g) {
      const ref = this.program.ref(r.machine, r.key);
      const a = pre.rows.get(ref);
      const b = post.rows.get(ref);
      if (b === undefined) return false;
      const creation = this.covered(r.machine) === "creation";
      if (r.from === null) { if (a !== undefined) return false; } else if (a === undefined || (!creation && a.state !== r.from)) return false;
      if (!creation && b.state !== r.to) return false;
      for (const [k, v] of r.fields) if ((b.fields.get(k) ?? null) !== v) return false;
    }
    for (const ref of new Set([...pre.rows.keys(), ...post.rows.keys()])) {
      if (refs.has(ref) || !this.program.machines.has(ref.machine)) continue;
      if (this.view(ref.machine, pre.rows.get(ref)) !== this.view(ref.machine, post.rows.get(ref))) return false;
    }
    return true;
  }

  /** A row whose `from` is not the state tracked in ANY consistent world: the code (or someone) wrote what the trace did not record. */
  private contradiction(pre: World[], g: TraceRow[]): string | null {
    if (pre.length === 0) return null;
    for (const r of g) {
      if (this.covered(r.machine) === "creation") continue;
      const ref = this.program.ref(r.machine, r.key);
      const tracked = pre.map((w) => w.rows.get(ref)?.state);
      if (r.from !== null && this.covered(r.machine) !== "own" && tracked.every((t) => t !== r.from)) {
        if (tracked.every((t) => t === undefined)) return `${ref.name}: the trace says from ${r.from}, but no row created the instance and startIn does not allow ${r.from}: a write the trace did not record`;
        return `${ref.name}: the trace says from ${r.from}, but the instance was ${[...new Set(tracked.map((t) => t ?? "absent"))].join(" or ")}: a write the trace did not record`;
      }
      if (r.from === null && tracked.every((t) => t !== undefined)) {
        return `${ref.name}: the trace creates it, but the instance already was ${[...new Set(tracked)].join(" or ")}: a write the trace did not record`;
      }
    }
    return null;
  }

  /** The states a flow (outside or inside) arrow leads into: the flow owns them, so it must be the one to move a row there. */
  private owned(m: MachineDef): Set<string> {
    const out = new Set<string>();
    for (const st of m.states.values()) for (const [ev, ts] of st.on) if (m.events.get(ev)?.tier !== "env") for (const t of ts) out.add(t.target);
    return out;
  }

  /** What the rules do with the row's own event (and payload, when it names one) from the tracked state. */
  private rulesGive(pre: World[], r: TraceRow): string {
    const w = pre[0];
    const ref = this.program.ref(r.machine, r.key);
    const outs: string[] = [];
    for (const c of this.candidates([r])) {
      if (c.k === "create") continue;
      const o = this.commit(w, c);
      const s = o.applied ? `${o.world.rows.get(ref)?.state}` : `a refusal (${o.reason})`;
      if (!outs.includes(s)) outs.push(s);
    }
    return outs.join(" or ");
  }

  /** (property, reason) when nothing explaining the step is a violation; (null, null) when it is only not covered. */
  private violationReason(g: TraceRow[], pre: World[]): [string | null, string | null] {
    // `stays` is judged against the tracked state, not the row's own `from`
    for (const r of g) for (const p of this.program.properties) {
      if (p.k === "stays" && p.machine === r.machine) {
        const ref = this.program.ref(r.machine, r.key);
        const tracked = pre.map((w) => w.rows.get(ref)?.state).filter((x): x is string => x !== undefined);
        if (tracked.length > 0 && tracked.every((t) => p.states.includes(t) && t !== r.to)) {
          return [p.name, `${ref.name} left ${[...new Set(tracked)].join(" or ")} for ${r.to}, and ${p.name} says a ${p.states.join(" or ")} instance stays`];
        }
      }
    }
    // a row that names an event says the code did it by that event: the rules, with that payload, must give the row's `to`
    for (const r of g) {
      if (r.from !== null && r.event !== null) {
        const m = this.machine(r.machine);
        const e = m.events.get(r.event);
        if (e !== undefined && e.tier !== "inside") {
          if (pre.length === 0) throw new TraceError(`${this.file.path}:${r.line}: ${r.machine}/${r.key}: no world of the specification has the instance in ${r.from}, so the rules cannot be asked`);
          return [null, `${r.machine}/${r.key}: ${r.event}${r.payload.size === 0 ? "" : " " + showMap(r.payload)} from ${r.from}: the rules give ${this.rulesGive(pre, r)}, the trace says ${r.to}`];
        }
      }
    }
    // a row that gives a payload and names no event: nothing explained it, and no event may be taken to have been the one with that payload
    for (const r of g) {
      if (r.from !== null && r.event === null && r.payload.size > 0) {
        return [null, `${r.machine}/${r.key}: no event of ${r.machine} explains ${r.from} -> ${r.to} with the payload ${showMap(r.payload)}`];
      }
    }
    // the flow owns the states its arrows lead into
    for (const r of g) {
      if (r.from !== null) {
        const m = this.machine(r.machine);
        const anyArrow = [...(m.states.get(r.from)?.on.values() ?? [])].some((ts) => ts.some((t) => t.target === r.to));
        if (this.owned(m).has(r.to) && !anyArrow) {
          return [null, `${r.machine}/${r.key}: ${r.to} is owned by the flow (its arrows lead into it), and no declared arrow of any tier moves ${r.from} to ${r.to}`];
        }
      }
    }
    // 3b: leaving a state the flow owns by no declared arrow (another writer overwrote the flow's write)
    for (const r of g) {
      if (r.from !== null) {
        const m = this.machine(r.machine);
        const ref = this.program.ref(r.machine, r.key);
        const tracked = [...new Set(pre.map((w) => w.rows.get(ref)?.state).filter((x): x is string => x !== undefined))];
        const s = tracked.length === 1 ? tracked[0] : r.from;
        const anyArrow = [...(m.states.get(s)?.on.values() ?? [])].some((ts) => ts.some((t) => t.target === r.to));
        if (this.owned(m).has(s) && !anyArrow) {
          return [null, `${ref.name} left ${s}, which the flow owns, for ${r.to}, and no declared arrow of any tier moves ${s} to ${r.to}`];
        }
      }
    }
    const complete = [...new Set(g.map((r) => r.machine))].filter((m) => this.program.isComplete(m));
    if (complete.length > 0) return [null, `no outside or env command of the specification explains ${g.map(showRow).join("; ")}, and coverage of ${complete.join(", ")} is complete`];
    return [null, null];
  }

  private observe(w: World, g: TraceRow[]): World {
    const rows = new Map(w.rows);
    const entered = new Map(w.entered);
    for (const r of g) {
      const m = this.machine(r.machine);
      const ref = this.program.ref(r.machine, r.key);
      const old = rows.get(ref);
      const fields = new Map<string, V>(old !== undefined ? old.fields : [...m.context].map(([k, t]): [string, V] => [k, t === "bool" ? false : null]));
      fields.set(m.key, r.key);
      for (const [k, v] of r.fields) fields.set(k, v);
      rows.set(ref, { state: r.to, fields });
      entered.set(ref, w.now);
    }
    return { ...w, rows, entered };
  }

  /** What the specification allows, before a violating step, for the keys the step touches. */
  private allowedFrom(worlds: World[], g: TraceRow[]): string[] {
    const out: string[] = [];
    const listed: Cmd[] = [];
    out.push(`worlds before the step: ${worlds.length}${worlds.length === 3 ? " or more (the first is shown)" : ""}`);
    const w = worlds[0];
    if (w === undefined) return out;
    out.push(worldLine(this.program, w));
    const seen = new Set<Ref>();
    for (const r of g) {
      const ref = this.program.ref(r.machine, r.key);
      if (seen.has(ref)) continue;
      seen.add(ref);
      const m = this.machine(r.machine);
      const row = w.rows.get(ref);
      if (row === undefined) {
        out.push(`${ref.name} does not exist` + (m.startIn !== null ? `; it can be created in ${m.startIn.join(", ")}` : m.spawnedBy === "outside" ? "; it can be created" : ""));
        continue;
      }
      out.push(`from ${ref.name} ${row.state}:`);
      for (const e of m.events.values()) {
        let cmds: Cmd[] = [];
        if (e.tier === "outside") cmds = product([...e.payload].map(([n, t]): [string, V[]] => [n, this.program.domain(n, t)])).map((p) => send(m.name, r.key, e.name, p));
        else if (e.tier === "env") cmds = [env(m.name, r.key, e.name)];
        for (const c of cmds) {
          listed.push(c);
          const o = this.commit(w, c);
          out.push(`  ${describeCmd(c)}: ` + (o.applied ? `-> ${o.world.rows.get(ref)?.state}` : `refused (${o.reason})`));
        }
      }
    }
    this.summary.allowedAt = { world: w, cmds: listed };
    return out;
  }
}
