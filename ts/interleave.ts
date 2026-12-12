// Check 2, interleaved: two commands, A and B, run with one preemption. A runs until just before one of its outside calls and is held there; B runs to its end; A goes on.
// The tool owns the choice of pairs and of points, the comparison of what the code left with each serial order, the sequential search that goes on from a conforming pair,
// the declared give-ups and the verdict. The adapter (docs/adapter-protocol.md, capability `pause`) only starts A, holds it at the k-th call it is told to, runs B beside it,
// says what the code holds, and resumes or aborts. What the search does, in which order, is the JVM replay's, so that the two give the same report.
import { AdapterError } from "./adapter.ts";
import type { AdapterClient, Hung, Observed, Reply } from "./adapter.ts";
import type { FlowCheck } from "./flowcheck.ts";
import { cmdJson, describeCmd, worldLine } from "./kernel.ts";
import type { Cmd, World } from "./kernel.ts";
import { cmpStr, jsonCompact, showList, showValues } from "./fmt.ts";
import type { Program } from "./program.ts";
import { difference, ordinal, project, projectObserved, ReplayError, Replay, replyDifference, sentence, sequentialText, showReply, sideBySide, stepLines, variantText } from "./replay.ts";
import type { Act, Failure, InterFailure, Projection, ReplayBounds } from "./replay.ts";
import type { PairKind } from "./replay.ts";
import { specLines } from "./why.ts";
import { linesText, siteText } from "./reportopts.ts";
import type { CodeLines, Site } from "./adapter.ts";

/** A command made no progress while the adapter waited for it: a finding (HANG), with the words the JVM replay uses. */
class HangSignal extends Error {}

export type InterOptions = {
  /** Do not stop at the first world difference: count every differing pair x point run by its first difference. */
  all: boolean;
  /** Events the outside world sends only in answer to an effect, to the instance that emitted it. */
  reactions: { effect: string; event: string }[];
  /** Events whose sender may give up on a lost race (check.cue `aborts`). */
  aborts: Set<string>;
  /** Outside-call labels a command cannot be held before (check.cue `unpausable`): points the row may leave undecided. */
  unpausable: Set<string>;
};

export const interOptions = (check: FlowCheck | null, all: boolean): InterOptions => ({ all, reactions: check?.reactions ?? [], aborts: check?.aborts ?? new Set(), unpausable: check?.unpausable ?? new Set() });

type Handle = number;
type Serial = { name: string; replies: [string, string][]; world: World; conforms: boolean };
/** What the dry run of A (from a state) said: its outside calls, the world just before each, and which of them A can be held before. */
type Dry = { labels: string[]; worlds: Observed[]; pausable: boolean[]; /** with `sites`: where each call is made */ sites?: (Site | null)[] };
type Ran = {
  ra: Reply; rb: Reply; observed: Projection; giveUps: string[];
  /** What the code held while A was parked, after B; null when B was blocked (it ended after A). */
  mid: Projection | null;
  /** B made no progress while A was held: A ran first, B ended after it. */
  blocked: boolean;
  /** The state the pair left, kept, and its fingerprint: where the sequential suffix goes on from. */
  endSnap: Handle; endFp: string;
  /** What the code said of itself in a report's rerun (`--where`): the calls A made before it was parked, where it was parked, and the calls after it was resumed. */
  /** The lines of the code files each part of the pair ran (`--where` with an adapter that declares `lines`): A up to the park, B, A after it was resumed. B's and A's after it are null when B was blocked and the adapter left them out: the two ran together after the resume, and it cannot tell them apart. */
  ranLines?: { a1: CodeLines; b: CodeLines | null; a2: CodeLines | null };
  code?: { before: { label: string; site: Site | null }[]; parked: Site | null; after: { label: string; site: Site | null }[] };
};
type Judged = { all: Serial[]; conforming: Serial | undefined; worldIsSerial: boolean; stays: string | null; kind: "STAYS" | "CONFORMS" | "REPLIES_ONLY" | "NO_SERIAL_ORDER" };

const ran = (r: Reply) => r.kind === "applied" || r.kind === "refused";

/** The error when a command went on after it was cancelled: the world may be written after the run was given up. */
export const keptText = (a: Act, b: Act): string =>
  `the code kept running after it was cancelled (A: ${describeCmd(a.cmd)}; B: ${describeCmd(b.cmd)}): it wrote, or could write, after the run was given up, so nothing more is run on it`;

function hangText(where: "start" | "side" | "resume", h: Hung, k: number, label: string): string {
  if (where === "start") return `A made no progress for ${h.afterMs} ms before its call number ${k}`;
  if (where === "side") return `B made no progress for ${h.afterMs} ms`;
  return `A made no progress for ${h.afterMs} ms after it was resumed before ${label}`;
}

export class InterReplay extends Replay {
  /** With `all`: how often each distinct difference was seen, in the order first seen. */
  readonly distinct = new Map<string, number>();
  /** The first difference in replies alone (null if none): reported beside, or when, no world differs. */
  repliesOnly: InterFailure | null = null;
  private firstWorldFailure: InterFailure | null = null;
  private readonly suffixSeen = new Map<string, number>();

  constructor(
    program: Program, client: AdapterClient, adapterName: string, exclude: Map<string, Set<string>>, bounds: ReplayBounds,
    caps: { batch: boolean; variants: boolean; fingerprint: boolean; maxItems?: number | null }, readonly inter: InterOptions,
  ) {
    super(program, client, adapterName, exclude, bounds, new Map(), caps);
  }

  async interleaved(): Promise<Failure | null> {
    const step = "interleaved replay";
    const { snap, fp } = await this.start(step);
    const failure = (await this.bfs(this.kernel.initialWorld(), snap, fp, this.bounds.prefix, new Map(), (w, s, path) => this.pairs(w, s, path), step)) ?? this.firstWorldFailure ?? this.repliesOnly;
    // a run that finished conforming with reactions declared must have run a reaction pair; one that stopped at a difference need not have got there
    if (failure === null && this.inter.reactions.length > 0 && this.stats.reactionRuns === 0) {
      throw new ReplayError(`reactions are declared (${this.inter.reactions.map((r) => `${r.event} answers ${r.effect}`).join(", ")}) but no reaction pair ran: no command of this code made the effect, so the row proves nothing about them`);
    }
    // a run that found no difference and interleaved no pair at no point tried nothing
    if (failure === null && this.stats.runs === 0) {
      const pruned = [...this.stats.pruned].reduce((n, [, c]) => n + c, 0);
      throw new ReplayError(`no pair was interleaved: no command within the prefix depth ${this.bounds.prefix} makes an outside call to stop at (${this.stats.noCall} A steps made none${pruned > 0 ? `, and ${pruned} points are not ones the adapter can hold a command at: ${this.prunedText()}` : ""}), so there is no pair and no preemption point, and the row proves nothing`);
    }
    // a point no run was made at, and that check.cue does not declare, leaves the row undecided: a difference could be there
    if (failure === null) {
      const undeclared = [...this.stats.pruned.keys()].filter((l) => !this.inter.unpausable.has(l)).sort(cmpStr);
      if (undeclared.length > 0) {
        throw new ReplayError(`the row is not decided: the adapter cannot hold a command before ${undeclared.map((l) => `${l} x${this.stats.pruned.get(l)}`).join(", ")}, and check.cue does not declare them in \`unpausable\``);
      }
    }
    return failure;
  }

  /** The points no run was made at, because the adapter cannot hold a command before them, by label. */
  prunedText(): string {
    return [...this.stats.pruned].sort((a, b) => cmpStr(a[0], b[0])).map(([l, n]) => `${l} x${n}`).join(", ");
  }

  /** The commands enabled in a world that can be A or B (a command of the clock is neither), each with its real inputs. */
  private async pairActs(world: World, step: string): Promise<{ act: Act; wire: string }[]> {
    const cmds = this.kernel.enabledCommands(world).filter((c) => c.k !== "advance").map((cmd) => ({ cmd, wire: jsonCompact(cmdJson(cmd)) }));
    await this.variants(cmds, step);
    const out: { act: Act; wire: string }[] = [];
    for (const c of cmds) for (const variant of this.variantsOf.get(c.wire)!) out.push({ act: { cmd: c.cmd, variant }, wire: c.wire });
    return out;
  }

  private async pairs(world: World, snap: Handle, prefix: Act[]): Promise<Failure | null> {
    const step = "interleaved replay";
    const now = world.now;
    const steps = await this.pairActs(world, step);
    if (steps.length === 0) return null;
    // the dry runs of every A, in one request: its outside calls, and the world the code holds just before each (what a held A must show)
    const res = await this.run(steps.map(({ wire, act }) => ({ ...this.item(snap, wire, act.variant, now, "record", false, false), observeCalls: true })), `${step}, dry runs`);
    for (let ai = 0; ai < steps.length; ai++) {
      const a = steps[ai].act;
      const r = res[ai];
      const dry: Dry = { labels: r.calls!, worlds: r.callWorlds!, pausable: r.callPausable! };
      if (dry.labels.length === 0) { this.stats.noCall++; continue; }
      for (const { act: b } of steps) {
        this.stats.pairs++;
        for (let k = 1; k <= dry.labels.length; k++) {
          if (!dry.pausable[k - 1]) { this.stats.pruned.set(dry.labels[k - 1], (this.stats.pruned.get(dry.labels[k - 1]) ?? 0) + 1); continue; }
          this.stats.runs++;
          const f = await this.runPair(world, snap, prefix, a, b, k, dry, null);
          if (f !== null) return f;
        }
      }
      if (this.inter.reactions.length > 0) {
        const f = await this.reactionPairs(world, snap, prefix, a, dry);
        if (f !== null) return f;
      }
    }
    return null;
  }

  /**
   * B answers an effect A makes: the `Send`s the specification enables after A to the instance that emitted the effect, run only at the points where the code has
   * already made it (the world before the call carries the effect), and judged against the order A;B alone.
   */
  private async reactionPairs(world: World, snap: Handle, prefix: Act[], a: Act, dry: Dry): Promise<Failure | null> {
    const step = "interleaved replay";
    const out = this.kernel.commit(world, a.cmd);
    if (!out.applied) return null;
    const specCount = (l: World["outbox"], ref: string, effect: string) => l.filter((o) => o.ref.name === ref && o.effect === effect).length;
    const codeCount = (o: Observed, ref: string, effect: string) => o.outbox.filter((x) => x.ref === ref && x.effect === effect).length;
    const seen = new Set<string>();
    const effects = out.world.outbox.filter((e) => specCount(out.world.outbox, e.ref.name, e.effect) > specCount(world.outbox, e.ref.name, e.effect)).filter((e) => {
      const k = e.ref.name + "\u0000" + e.effect;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    for (const effect of effects) {
      for (const r of this.inter.reactions.filter((x) => x.effect === effect.effect)) {
        const cmds = this.kernel.enabledCommands(out.world).filter((c): c is Extract<Cmd, { k: "send" }> => c.k === "send" && c.machine === effect.ref.machine && c.key === effect.ref.key && c.event === r.event)
          .map((cmd) => ({ cmd, wire: jsonCompact(cmdJson(cmd)) }));
        await this.variants(cmds, step);
        const bs: Act[] = [];
        for (const c of cmds) for (const variant of this.variantsOf.get(c.wire)!) bs.push({ cmd: c.cmd, variant });
        for (const b of bs) {
          this.stats.reactionPairs++;
          for (let k = 1; k <= dry.labels.length; k++) {
            // A has not made the effect yet: the world before its call does not carry it
            if (codeCount(dry.worlds[k - 1], effect.ref.name, effect.effect) <= specCount(world.outbox, effect.ref.name, effect.effect)) continue;
            if (!dry.pausable[k - 1]) { this.stats.pruned.set(dry.labels[k - 1], (this.stats.pruned.get(dry.labels[k - 1]) ?? 0) + 1); continue; }
            this.stats.reactionRuns++;
            const f = await this.runPair(world, snap, prefix, a, b, k, dry, r.effect);
            if (f !== null) return f;
          }
        }
      }
    }
    return null;
  }

  /** An abort of an env event is a legal give-up only where check.cue declares it (`aborts`); the report then names it. Any other is a crash. */
  judged(act: Act, reply: Reply): Reply {
    const c = act.cmd;
    if (reply.kind !== "aborted" || (c.k !== "env" && c.k !== "send")) return reply;
    return this.inter.aborts.has(c.event)
      ? { kind: "aborted", why: `${reply.why}; declared give-up: check.cue aborts ${c.event}` }
      : { kind: "crashed", why: `${c.k === "env" ? "the writer of" : "the command"} ${c.event} gave up (${reply.why}), which check.cue does not declare in \`aborts\`` };
  }

  /** The event whose sender gave up and check.cue declares it may; null for any other reply. */
  private giveUp(act: Act, reply: Reply): string | null {
    const c = act.cmd;
    return reply.kind === "aborted" && (c.k === "env" || c.k === "send") && this.inter.aborts.has(c.event) ? c.event : null;
  }

  /** A held run is given up where the tool stops with it held (an error): the adapter is told, so that A leaves its port and no thread is left. What the adapter says of it is returned, if it is wrong. */
  private async dropRun(step: string): Promise<string | null> {
    if (this.client.held === null) return null;
    try {
      return await this.client.abort(step) ? "the code kept running after it was cancelled: the adapter reports a thread left running" : null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** A command made no progress (a finding), or the code kept running after it was cancelled (the world is dirty: nothing more is run on it). */
  private over(h: Hung, where: "start" | "side" | "resume", k: number, label: string, a: Act, b: Act): never {
    if (h.leaked) throw new ReplayError(keptText(a, b));
    throw new HangSignal(hangText(where, h, k, label));
  }

  /**
   * The dry run of A from a state: its outside calls and the world before each. (The search has them already; a report asks again.)
   */
  async dryRun(snap: Handle, a: Act, now: number, step: string, sites = false): Promise<Dry> {
    const wire = jsonCompact(cmdJson(a.cmd));
    const [r] = await this.run([{ ...this.item(snap, wire, a.variant, now, "record", false, false), observeCalls: true, ...(sites ? { sites: true } : {}) }], `${step}, dry run`);
    return { labels: r.calls!, worlds: r.callWorlds!, pausable: r.callPausable!, sites: r.callSites };
  }

  /**
   * Runs the pair once from the state `snap`, A held before its k-th outside call: A is started, B runs beside it, A is resumed. The adapter is told to hold A and the tool
   * checks what it says it holds: the call A is held before is the dry run's k-th, and the world it holds there is the one the dry run held just before that call (the call has
   * not been made, and no effect of it is seen). A command that makes no progress is a HANG.
   */
  async runPairOnce(snap: Handle, now: number, a: Act, b: Act, k: number, dry?: Dry, opts?: { sites?: boolean; lines?: boolean }): Promise<Ran> {
    const step = `interleaved replay, A held before its call ${k}`;
    const d = dry ?? await this.dryRun(snap, a, now, step, opts?.sites ?? false);
    const label = d.labels[k - 1];
    const wireA = jsonCompact(cmdJson(a.cmd)), wireB = jsonCompact(cmdJson(b.cmd));
    const st = await this.client.start({ from: snap, cmd: wireA, variant: a.variant, now }, k, step, opts?.lines ?? false);
    if (st.k === "hung") this.over(st.hung, "start", k, label, a, b);
    if (st.k === "finished") {
      await this.client.abandon();
      throw new ReplayError(`A made fewer outside calls than in its dry run (it was not parked at its call ${k} of ${describeCmd(a.cmd)}): the code is nondeterministic, so the replay cannot say anything`);
    }
    let held: Projection;
    try {
      if (st.label !== label) throw new AdapterError(`${step}: the adapter holds A before ${JSON.stringify(st.label)}, and the call ${k} of its dry run is ${JSON.stringify(label)}: it did not stop where it was told to`);
      const dryWorld = projectObserved(d.worlds[k - 1], this.exclude, step);
      held = projectObserved(st.observe, this.exclude, step);
      if (!held.same(dryWorld)) {
        throw new AdapterError(`${step}: the world the adapter holds with A stopped before call ${k} (${label}) is not the one its dry run held just before that call (${difference(dryWorld, held, "dry run", "held").join("; ")}): the call has been made, or A did not stop where it was told to`);
      }
      // the world as another client reads it, between start and B: the same one
      const again = projectObserved(await this.client.observe(step), this.exclude, step);
      if (!again.same(held)) {
        throw new AdapterError(`${step}: an observe while A is held shows another world than the one start reported (${difference(held, again, "start", "observe").join("; ")}): the adapter shows the held run's world in one place and not in the other`);
      }
    } catch (e) {
      const also = await this.dropRun(step);
      await this.client.abandon();
      throw also === null || !(e instanceof Error) ? e : new AdapterError(`${e.message}; also, ${also}`);
    }
    const side = await this.client.side({ cmd: wireB, variant: b.variant, now, observe: true, ...(opts?.lines ? { lines: true } : {}) }, step);
    const blocked = side.k === "blocked";
    const mid = side.k === "done" ? projectObserved(side.result.observe!, this.exclude, step) : null;
    const res = await this.client.resume({ observe: true, fingerprint: this.caps.fingerprint, keep: true, ...(opts?.sites ? { sites: true } : {}), ...(opts?.lines ? { lines: true } : {}) }, step);
    if (res.k === "hung") this.over(res.hung, res.hung.who === "B" ? "side" : "resume", k, label, a, b);
    const x = res.result;
    // the calls A made from the one it was held before: the first is that one, and the world before it is the one B left (A's own, with B not run, when B was blocked)
    const first = res.calls!;
    if (first.labels.length < 1 || first.labels[0] !== label) {
      await this.client.abandon();
      throw new AdapterError(`${step}: the calls the adapter says A made after it was resumed begin with ${first.labels.length === 0 ? "nothing" : JSON.stringify(first.labels[0])}, and A was held before ${JSON.stringify(label)}: it did not resume A at the call it was held before`);
    }
    const before = projectObserved(first.worlds[0], this.exclude, step);
    const want = mid ?? held;
    if (!before.same(want)) {
      await this.client.abandon();
      throw new AdapterError(`${step}: the world before A's call ${k} (${label}) after it was resumed is not the one B left (${difference(want, before, "B left", "before the call").join("; ")}): A did not go on from where it was held, or B's effect is not in the code's state`);
    }
    const ra = this.judged(a, x.reply);
    // A's own reply is the one `resume` carries; B's is the one its step carried, or, when B was blocked, the one `resume` carries after A's
    const rbRaw = side.k === "done" ? side.result.reply : res.b!.reply;
    const rb = this.judged(b, rbRaw);
    // the lines of each part: an adapter may leave a part out only when B was blocked, whose two parts (B's, and A's after the resume) ran together after it; anywhere else a part left out is a lie of the adapter
    const leftOut = (what: string): never => {
      throw new AdapterError(`${step}: the adapter left the lines out of ${what}, and it answers the lines of a part only when B was blocked, whose two parts ran together after the resume`);
    };
    let ranLines: Ran["ranLines"];
    if (opts?.lines) {
      try {
        const bLines = side.k === "done" ? side.result.lines : res.b?.lines;
        ranLines = { a1: st.lines ?? leftOut("A up to the park"), b: bLines ?? (blocked ? null : leftOut("B")), a2: x.lines ?? (blocked ? null : leftOut("A after it was resumed")) };
      } catch (e) {
        this.free(x.snap);
        throw e;
      }
    }
    return {
      ra, rb, observed: projectObserved(x.observe!, this.exclude, step), mid, blocked, giveUps: [this.giveUp(a, x.reply), this.giveUp(b, rbRaw)].filter((g): g is string => g !== null),
      endSnap: x.snap!, endFp: this.fingerprintOf(x, step),
      ...(ranLines === undefined ? {} : { ranLines }),
      ...(opts?.sites ? { code: {
        before: d.labels.slice(0, k - 1).map((label, i) => ({ label, site: d.sites?.[i] ?? null })),
        parked: d.sites?.[k - 1] ?? null,
        after: first.labels.slice(1).map((label, i) => ({ label, site: first.sites?.[i + 1] ?? null })),
      } } : {}),
    };
  }

  /** What running a pair serially, in each order the non-aborted commands allow, predicts. */
  serials(world: World, a: Act, b: Act, ra: Reply, rb: Reply, observed: Projection, causal = false): Serial[] {
    const orders: [string, string[]][] = ran(ra) && ran(rb)
      ? (causal ? [["A;B", ["A", "B"]]] : [["A;B", ["A", "B"]], ["B;A", ["B", "A"]]])
      : ran(ra) ? [["A alone (B did not run)", ["A"]]]
      : ran(rb) ? [["B alone (A did not run)", ["B"]]]
      : [["neither (both did not run)", []]];
    return orders.map(([name, order]) => {
      let w = world;
      const replies: [string, string][] = order.map((who) => {
        const o = this.kernel.commit(w, (who === "A" ? a : b).cmd);
        w = o.world;
        return [who, o.applied ? "applied" : "refused"];
      });
      const sameReplies = replies.every(([who, kind]) => (who === "A" ? ra : rb).kind === kind);
      return { name, replies, world: w, conforms: sameReplies && ra.kind !== "crashed" && rb.kind !== "crashed" && project(w, this.exclude).same(observed) };
    });
  }

  /** A row that sat in a `stays` state while A was parked (after B) and is in another at the end: "<property>: <ref> left <state> for <state>". */
  stayBroken(mid: Projection, end: Projection): string | null {
    for (const p of this.program.properties) {
      if (p.k !== "stays") continue;
      for (const [ref, row] of mid.rows) {
        if (row.machine !== p.machine || !p.states.includes(row.state)) continue;
        const after = end.rows.get(ref)?.state ?? "(absent)";
        if (after !== row.state) return `${p.name}: ${ref} left ${row.state} for ${after}`;
      }
    }
    return null;
  }

  /** How a run's outcome compares with the serial orders. */
  judge(world: World, a: Act, b: Act, r: Ran, reaction: string | null): Judged {
    const all = this.serials(world, a, b, r.ra, r.rb, r.observed, reaction !== null || r.blocked);
    const conforming = all.find((s) => s.conforms);
    const worldIsSerial = r.ra.kind !== "crashed" && r.rb.kind !== "crashed" && all.some((s) => project(s.world, this.exclude).same(r.observed));
    const stays = (conforming !== undefined || worldIsSerial) && r.mid !== null ? this.stayBroken(r.mid, r.observed) : null;
    const kind = stays !== null ? "STAYS" : conforming !== undefined ? "CONFORMS" : worldIsSerial ? "REPLIES_ONLY" : "NO_SERIAL_ORDER";
    return { all, conforming, worldIsSerial, stays, kind };
  }

  private failure(kind: PairKind, prefix: Act[], a: Act, b: Act, k: number, label: string, reaction: string | null, detail = "", suffix: Act[] = [], blocked = false): InterFailure {
    return { k: "inter", kind, prefix, a, b, callNo: k, parkedAt: label, detail, suffix, reaction, blocked };
  }

  private async runPair(world: World, snap: Handle, prefix: Act[], a: Act, b: Act, k: number, dry: Dry, reaction: string | null): Promise<Failure | null> {
    const label = dry.labels[k - 1];
    let r: Ran;
    try {
      r = await this.runPairOnce(snap, world.now, a, b, k, dry);
    } catch (e) {
      if (e instanceof HangSignal) return this.failure("HANG", prefix, a, b, k, label, reaction, e.message);
      throw e;
    }
    for (const e of r.giveUps) this.stats.giveUps.set(e, (this.stats.giveUps.get(e) ?? 0) + 1);
    const j = this.judge(world, a, b, r, reaction);
    if (j.kind !== "CONFORMS") this.free(r.endSnap);
    if (j.stays !== null) {
      const f = this.failure("STAYS", prefix, a, b, k, label, reaction, j.stays, [], r.blocked);
      if (!this.inter.all) return f;
      this.firstWorldFailure ??= f;
      this.distinct.set(j.stays, (this.distinct.get(j.stays) ?? 0) + 1);
      return null;
    }
    if (j.conforming === undefined) {
      // A world that is some serial order's with a reply that is not (two commands both claim the write) is the weaker difference: the first one is kept and the
      // search goes on for a world no serial order explains.
      if (j.worldIsSerial) {
        this.repliesOnly ??= this.failure("REPLIES_ONLY", prefix, a, b, k, label, reaction, "", [], r.blocked);
        if (this.inter.all) {
          const first = j.all[0].replies.find(([who, kind]) => (who === "A" ? r.ra : r.rb).kind !== kind)!;
          const text = `reply to ${describeCmd((first[0] === "A" ? a : b).cmd)}: specification ${first[1]}, code ${(first[0] === "A" ? r.ra : r.rb).kind}`;
          this.distinct.set(text, (this.distinct.get(text) ?? 0) + 1);
        }
        return null;
      }
      const f = this.failure("NO_SERIAL_ORDER", prefix, a, b, k, label, reaction, "", [], r.blocked);
      if (!this.inter.all) return f;
      this.firstWorldFailure ??= f;
      const crashes = [r.ra.kind === "crashed" ? `A crashed: ${showReply(r.ra)}` : null, r.rb.kind === "crashed" ? `B crashed: ${showReply(r.rb)}` : null].filter((x): x is string => x !== null);
      const text = difference(project(j.all[0].world, this.exclude), r.observed)[0] ?? crashes[0];
      this.distinct.set(text, (this.distinct.get(text) ?? 0) + 1);
      return null;
    }
    const failure = await this.bfs(j.conforming.world, r.endSnap, r.endFp, this.bounds.suffix, this.suffixSeen, null, "interleaved replay, the sequential suffix", true);
    if (failure === null) return null;
    if (failure.k !== "seq") throw new Error("a suffix search ends in a sequential difference");
    return this.failure("SUFFIX", prefix, a, b, k, label, reaction, j.conforming.name, failure.path, r.blocked);
  }
}

// ---- the report

/** The text a world's rows give in a line: `<ref> <state>` each, in the order the code lists them. */
const worldLineOf = (p: Projection): string => p.rows.size === 0 ? "(no rows)" : [...p.rows].map(([ref, row]) => `${ref} ${row.state}`).join("; ");

const sameAct = (x: Act, y: Act) => jsonCompact(cmdJson(x.cmd)) === jsonCompact(cmdJson(y.cmd)) && x.variant === y.variant;
const sameFailure = (x: InterFailure, y: InterFailure) =>
  x === y || (x.kind === y.kind && x.callNo === y.callNo && x.parkedAt === y.parkedAt && x.detail === y.detail && x.reaction === y.reaction && sameAct(x.a, y.a) && sameAct(x.b, y.b) &&
    x.prefix.length === y.prefix.length && x.prefix.every((p, i) => sameAct(p, y.prefix[i])) && x.suffix.length === y.suffix.length && x.suffix.every((p, i) => sameAct(p, y.suffix[i])));

const predicts = (s: Serial) => (s.replies.map(([who, k]) => `${who} ${k}`).join(", ") || "nothing");

export function prunedLine(r: InterReplay): string {
  if (r.stats.pruned.size === 0) return "none pruned";
  const n = [...r.stats.pruned].reduce((t, [, c]) => t + c, 0);
  const undeclared = [...r.stats.pruned.keys()].filter((l) => !r.inter.unpausable.has(l)).sort(cmpStr);
  return `${n} pruned, the adapter cannot hold a command before them: ${r.prunedText()}; ` + (undeclared.length === 0 ? "declared in check.cue unpausable" : `not declared in check.cue unpausable: ${undeclared.join(", ")}`);
}

/** The text report of an interleaved replay: the same words as the in-process replay of the JVM library. */
export async function interText(
  r: InterReplay, specPath: string, failure: Failure | null, adapter: { implementation: string; sources: string | null } | null = null,
): Promise<string> {
  const out: string[] = [];
  const p = r.program, b = p.bounds, rb = r.bounds, s = r.stats;
  out.push(`Replay of ${r.adapterName} against ${p.name}, rules ${p.rules} (${specPath}), interleaved (one preemption)`);
  if (adapter !== null) out.push(`Adapter: ${adapter.implementation === "" ? "(unnamed)" : adapter.implementation}; sources ${adapter.sources === null ? "not declared" : `sha256:${adapter.sources}`}`);
  out.push(`bounds: ${b.instances} instances, contacts ${showList(b.contacts)}, clock ${showList(b.clock)}` + (b.values.size === 0 ? "" : `, values ${showValues(b.values)}`) + `, replay depth ${rb.prefix} prefix + ${rb.suffix} suffix`);
  if (r.exclude.size > 0) out.push(`not compared: ${[...r.exclude].map(([m, f]) => `${m}.${[...f].join(",")}`).join("; ")}`);
  out.push(`product states visited: ${s.states} in the prefix search + ${s.suffixStates} in suffixes; commands replayed: ${s.commands}; pairs run: ${s.pairs}, as ${s.runs} pair x point runs (${prunedLine(r)}); A steps with no outside call: ${s.noCall}` +
    (r.inter.reactions.length === 0 ? "" : `; reaction pairs: ${s.reactionPairs}, as ${s.reactionRuns} runs`));
  if (r.inter.aborts.size > 0) out.push(giveUpsLine(r));
  out.push("");
  if (failure === null) out.push("Verdict: CONFORMS (no difference within the bounds)");
  else if (failure.k === "seq") await sequentialText(out, r, failure);
  else if (failure.k === "inter") {
    out.push("Verdict: DIFFERS (interleaved)");
    out.push("");
    await body(out, r, failure);
    const weaker = r.repliesOnly;
    if (weaker !== null && !sameFailure(weaker, failure)) {
      out.push("");
      out.push("Also, found earlier in the search, a difference in replies alone (the world is some serial order's):");
      out.push("");
      await body(out, r, weaker);
    }
  } else throw new Error("an interleaved replay has no fault failure");
  if (r.distinct.size > 0) {
    out.push("");
    out.push(`All differing pair x point runs, by their first difference (${[...r.distinct.values()].reduce((a, c) => a + c, 0)} runs):`);
    for (const [d, n] of r.distinct) out.push(`  ${n} x ${d}`);
  }
  return out.join("\n") + "\n";
}

/** The give-ups check.cue declares (`aborts`), and which of them this run saw: a declaration nothing used is a claim nothing tested. */
function giveUpsLine(r: InterReplay): string {
  const declared = [...r.inter.aborts].sort(cmpStr);
  const seen = declared.filter((e) => (r.stats.giveUps.get(e) ?? 0) > 0), never = declared.filter((e) => (r.stats.giveUps.get(e) ?? 0) === 0);
  const head = "declared give-ups (check.cue aborts): ";
  if (seen.length === 0) return head + `none happened in this run (declared: ${never.join(", ")})`;
  return head + seen.map((e) => `${e} x${r.stats.giveUps.get(e)}`).join("; ") + (never.length === 0 ? "" : `; declared and never seen: ${never.join(", ")}`);
}

/** `--where`: what the specification decided for each command of a serial order, run from the world after the prefix; A or B leads each line. */
function orderLines(r: InterReplay, world: World, s: Serial, a: Act, b: Act): string[] {
  if (!r.report.where) return [];
  const out: string[] = [];
  let w = world;
  for (const [who] of s.replies) {
    const act = who === "A" ? a : b;
    out.push(...specLines(r.program, r.report.pos, w, act.cmd, who));
    w = r.kernel.commit(w, act.cmd).world;
  }
  return out;
}

/** A's part of a pair, as a report with `--where` tells it: the calls before the park, where it was parked, then what it did after it resumed. */
function pairCodeLines(r: InterReplay, f: InterFailure, ran: Ran): string[] {
  const out: string[] = [];
  const at = (c: { label: string; site: Site | null }) => `@code call ${c.label}${c.site === null ? "" : `  ${siteText(c.site)}`}`;
  if (!r.report.sites || ran.code === undefined) out.push("@code call sites not reported (the adapter does not declare sites)");
  else {
    for (const c of ran.code.before) out.push(at(c));
    out.push(`@code A parked before ${f.parkedAt}${ran.code.parked === null ? "" : `  ${siteText(ran.code.parked)}`}`);
    for (const c of ran.code.after) out.push(at(c));
  }
  if (!r.report.lines || ran.ranLines === undefined) out.push("@code lines not reported (the adapter does not declare lines)");
  else {
    out.push(`@code A ran to the park: ${linesText(ran.ranLines.a1)}`);
    const unattributed = (part: string, other: string) => `@code ${part}: not reported (the adapter could not tell these lines from ${other}: B waited for what A held, and both ran after the resume)`;
    out.push(ran.ranLines.b === null ? unattributed("B ran", "A's") : `@code B ran: ${linesText(ran.ranLines.b)}`);
    out.push(ran.ranLines.a2 === null ? unattributed("A ran after resuming", "B's") : `@code A ran after resuming: ${linesText(ran.ranLines.a2)}`);
  }
  return out;
}

/** The parked site of a hung pair: where A is held, from a dry run of A with sites. */
async function parkedLines(r: InterReplay, pre: Awaited<ReturnType<InterReplay["trace"]>>, f: InterFailure): Promise<string[]> {
  const d = await r.dryRun(pre.snap!, f.a, pre.world.now, "the report's replay", true);
  const site = d.sites?.[f.callNo - 1] ?? null;
  return [`@code A parked before ${f.parkedAt}${site === null ? "" : `  ${siteText(site)}`}`];
}

async function body(out: string[], r: InterReplay, f: InterFailure) {
  const pre = await r.trace(f.prefix, "the report's replay", undefined, true);
  if (f.prefix.length === 0) out.push("prefix: none (the empty world)");
  else { out.push(`prefix: ${f.prefix.length} commands, each conforming`); stepLines(out, pre, 0, r); }
  out.push(`world after the prefix: ${worldLine(r.program, pre.world)}`);
  out.push("");
  out.push(`A: ${describeCmd(f.a.cmd)}${variantText(f.a)}`);
  out.push(`B: ${describeCmd(f.b.cmd)}${variantText(f.b)}`);
  out.push(`A was parked before its ${ordinal(f.callNo)} outside call (${f.parkedAt})` + (f.kind === "HANG" ? "." : f.blocked ? "; B made no progress while A was held, so A resumed first and B ended after it (only the order A;B is serial)." : "; B ran to completion; then A resumed."));
  if (f.reaction !== null) out.push(`B answers A's effect ${f.reaction}, so only the order A;B is serial.`);
  if (f.kind === "HANG") {
    out.push(`HANG: ${f.detail}`);
    // the parked site only: a report-only dry run of A, with sites
    if (r.report.where) out.push(...(r.report.sites ? await parkedLines(r, pre, f) : ["@code call sites not reported (the adapter does not declare sites)"]));
    return;
  }
  const ranAgain = await r.runPairOnce(pre.snap!, pre.world.now, f.a, f.b, f.callNo, undefined, { sites: r.report.sites, lines: r.report.lines });
  // what the code did when the pair was found, and what it does when it is run again for this report, must be the same kind of outcome: else it is not deterministic
  const j = r.judge(pre.world, f.a, f.b, ranAgain, f.reaction);
  const wanted = f.kind === "SUFFIX" ? "CONFORMS" : f.kind;
  if (j.kind !== wanted || (f.kind === "STAYS" && j.stays !== f.detail)) {
    throw new AdapterError("the pair that differs was run again for the report and did not give the same outcome: the code behind the adapter is not deterministic");
  }
  if (r.report.where) out.push(...pairCodeLines(r, f, ranAgain));
  out.push(`code replies: A ${showReply(ranAgain.ra)}; B ${showReply(ranAgain.rb)}`);
  out.push("");
  const serials = j.all;
  if (f.kind === "STAYS") {
    out.push("While A was parked, after B: " + worldLineOf(ranAgain.mid!));
    out.push("When A resumed and finished: " + worldLineOf(ranAgain.observed));
    out.push("");
    for (const s of serials) {
      out.push(`serial order ${s.name} predicts: ${predicts(s)}` + (s.conforms ? " (the pair conforms to it)" : project(s.world, r.exclude).same(ranAgain.observed) ? " (the same world, other replies)" : ""));
      out.push(...orderLines(r, pre.world, s, f.a, f.b));
    }
    out.push("");
    out.push("The end world is a serial order's, but a row left a state it must stay in while A was parked.");
    sentence(out, [f.detail]);
    return;
  }
  if (f.kind === "SUFFIX") {
    const s = serials.find((x) => x.conforms)!;
    out.push(`The pair conforms to the serial order ${s.name}: ` + s.replies.map(([who, k]) => `${who} ${k}`).join(", "));
    out.push(`Continuing sequentially from there, the code differs; shortest sequence after the pair: ${f.suffix.length} commands`);
    out.push("");
    const t = await r.trace(f.suffix, "the report's replay", { world: s.world, snap: ranAgain.endSnap });
    stepLines(out, t, f.prefix.length + 2, r);
    out.push("");
    sideBySide(out, "expected (specification)", t.expected, "observed (code)", t.observed);
    const last = replyDifference(t, t.steps.length - 1);
    sentence(out, [...(last === null ? [] : [last]), ...difference(t.expected, t.observed)]);
    return;
  }
  const diffsBy: [Serial, string[]][] = serials.map((s): [Serial, string[]] => [s, [
    ...s.replies.flatMap(([who, k]) => { const c = who === "A" ? ranAgain.ra : ranAgain.rb; return c.kind === k ? [] : [`${who}: specification ${k}, code ${showReply(c)}`]; }),
    ...difference(project(s.world, r.exclude), ranAgain.observed),
  ]]);
  for (const [s] of diffsBy) {
    out.push(`serial order ${s.name} predicts: ${predicts(s)}`);
    out.push(...orderLines(r, pre.world, s, f.a, f.b));
    sideBySide(out, "predicted", project(s.world, r.exclude), "observed", ranAgain.observed);
    out.push("");
  }
  const crashes = [ranAgain.ra.kind === "crashed" ? `A crashed: ${showReply(ranAgain.ra)}` : null, ranAgain.rb.kind === "crashed" ? `B crashed: ${showReply(ranAgain.rb)}` : null].filter((x): x is string => x !== null);
  const closest = diffsBy.reduce((best, cur) => (cur[1].length < best[1].length ? cur : best));
  out.push(f.kind === "REPLIES_ONLY" ? "The observed world is a serial order's, but its replies are not." : "The observed outcome matches no serial order.");
  sentence(out, [...crashes, ...closest[1]]);
}
