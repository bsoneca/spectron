// `spectron adapter-test`: the conformance kit of the adapter protocol `spectron-adapter/1` (docs/adapter-protocol.md, docs/adapters.md).
//
// A scripted session against the adapter command it is given, with a program for the commands (the one named by --program, else a small built-in one): each check sends
// requests, reads the replies and says what the protocol requires of them. One line per check: `ok`, `FAIL` with the message, `n/a` for a capability the adapter does not
// declare (a capability it declares and the kit cannot exercise is a FAIL, never n/a), `warn` for what the protocol calls a warning. Exit 0 every check passed, 1 one failed,
// 2 the kit could not run (no adapter command, a program it cannot read, an adapter that cannot be started, a check named by --only that does not exist, no check run).
//
// WHAT IT CANNOT ESTABLISH is printed with the result: the kit talks to the adapter and compares the adapter with itself; it cannot see the code under test.
import { createHash } from "node:crypto";
import { AdapterError, ChildTransport, DEFAULT_TIMEOUT_MS, ENV_PARENT, goodCodePath, hangTooLong, splitCommand, TEST_FILE } from "./adapter.ts";
import { applyChanges, canonText, digestOf, outLine } from "./canon.ts";
import type { Changes, Observed } from "./canon.ts";
import { jsonCompact } from "./fmt.ts";
import { Kernel, cmdJson } from "./kernel.ts";
import { parseProgram } from "./program.ts";
import type { Program } from "./program.ts";
import { VERSION } from "./version.ts";

/** A small program the kit uses when it is given none: one machine of four states (the one of docs/transcripts). */
export const BUILT_IN_PROGRAM = `{"name":"chain","rules":"v1","coverage":{"m":"partial"},"machines":{"m":{"config":{"id":"m","initial":"opened","startIn":["opened"],"states":{"opened":{"on":{"send":[{"target":"sent"}]}},"sent":{"on":{"deliver":[{"target":"delivered"}]}},"delivered":{"on":{"ack":[{"target":"acked"}]}},"acked":{}}},"setup":{"types":{"key":"id","context":{"id":"int"},"spawnedBy":"outside","input":[],"events":{"send":{"tier":"outside","payload":{}},"deliver":{"tier":"env","payload":{}},"ack":{"tier":"outside","payload":{}}}},"reads":{},"guards":{},"actions":{}}}},"properties":{},"bounds":{"instances":1,"contacts":[],"clock":[0,1]}}`;

/** What this kit cannot establish, said in the output and in docs/adapters.md. */
export const CANNOT: string[] = [
  "that the adapter runs the code under test: an adapter that answers from a recording, skips a command, or reports a dry run's calls for a failed run is consistent with itself, and passes (docs/adapter-protocol.md, Trust)",
  "that what it observes is the code's state, or that its outside calls are the code's: the kit compares the adapter with itself (restore, determinism, calls, digests), never with the code",
  "that a held command is really held at an outside call, that B runs beside it, or that a `blocked`, a `hung` or a leak is told when it happens: it checks that the replies are consistent (the label, the world before the call, the calls after resume), and cannot make code hang",
  "that the adapter is what the report's sources digest says it is: the adapter is trusted code, reviewed and pinned like the specification",
  "that an exported test compiles, runs, or fails where the replay found a difference: run.sh checks that on the stand-ins; a project runs the test in its own build",
];

type Rec = Record<string, unknown>;
type Cmd = Rec;
type Act = { cmd: Cmd; now: number };
const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

class Fail extends Error {}
class Na extends Error {}
/** What the protocol calls a warning: reported, never a failure. */
class Warn extends Error {}
/** The channel is lost: the adapter wrote what is not a protocol line, or ended. */
class Lost extends Error {}

/** Numbers of a protocol line that are not written as integers (`7.0`, `7e0`), outside strings. */
function nonIntegerNumber(raw: string): string | null {
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '"') {
      for (i++; i < raw.length && raw[i] !== '"'; i++) if (raw[i] === "\\") i++;
      i++;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      let j = i + 1;
      while (j < raw.length && /[0-9.eE+-]/.test(raw[j])) j++;
      const tok = raw.slice(i, j);
      if (/[.eE]/.test(tok)) return tok;
      i = j;
    } else i++;
  }
  return null;
}

/** One adapter process and the channel to it: raw lines, checked as protocol lines. */
class Wire {
  private id = 100;
  lost: string | null = null;
  /** Every reply line, with the op it answers: the typing check reads them. */
  readonly log: { op: string; raw: string }[] = [];
  private constructor(readonly t: ChildTransport, readonly timeoutMs: number) {}

  static async start(cmd: string, channel: string, timeoutMs: number, argvWrap?: (argv: string[]) => string[]): Promise<Wire> {
    let argv = splitCommand(cmd);
    if (argvWrap) argv = argvWrap(argv);
    const t = channel === "stdio" ? ChildTransport.spawn(argv) : await ChildTransport.spawnPipes(argv);
    return new Wire(t, timeoutMs);
  }

  nextId(): number {
    this.id += 7;
    return this.id;
  }

  /** One request and its reply as the adapter wrote it; a reply that is not a line of the protocol, or none, loses the channel. */
  async call(op: string, fields: Rec = {}, opts: { id?: number; ms?: number } = {}): Promise<Rec> {
    const id = opts.id ?? this.nextId();
    await this.raw(JSON.stringify({ id, op, ...fields }), op);
    const r = await this.read(op, opts.ms ?? (op === "hello" ? Math.max(this.timeoutMs, DEFAULT_TIMEOUT_MS) : this.timeoutMs));
    if (r.id !== id) throw this.lose(`the adapter answered ${op} (request ${id}) with the id ${JSON.stringify(r.id)}: a reply echoes the id of its request`);
    return r;
  }

  async raw(line: string, op: string) {
    if (this.lost !== null) throw new Lost(this.lost);
    try {
      await this.t.send(line);
    } catch (e) {
      throw this.lose(`${op}: ${e instanceof Error ? e.message : e}`);
    }
  }

  async read(op: string, ms: number): Promise<Rec> {
    if (this.lost !== null) throw new Lost(this.lost);
    const got = await this.t.recv(ms);
    if (got === "timeout") throw this.lose(`the adapter did not answer ${op} within ${ms} ms${this.t.context()}`);
    if (got === null) { await this.t.settle(500); throw this.lose(`the adapter ended its output before it answered ${op}${this.t.context()}`); }
    let r: unknown;
    try { r = JSON.parse(got); } catch { throw this.lose(`${op}: a line that is not JSON on the channel (the channel carries protocol lines only): ${got.slice(0, 100)}`); }
    if (!isRec(r)) throw this.lose(`${op}: a line that is not a JSON object on the channel: ${got.slice(0, 100)}`);
    if (!("id" in r)) throw this.lose(`${op}: a JSON line with no id on the channel (a log line?): ${got.slice(0, 100)}`);
    this.log.push({ op, raw: got });
    return r;
  }

  lose(why: string): Lost {
    this.lost = why;
    return new Lost(why);
  }

  /** A request that must succeed: an error reply is a failure of the check. */
  async ok(op: string, fields: Rec = {}): Promise<Rec> {
    const r = await this.call(op, fields);
    if ("error" in r) throw new Fail(`${op} was answered with an error: ${JSON.stringify(r.error)}`);
    return r;
  }

  /** A request that must be refused, with this kind of error; the adapter goes on. */
  async refused(op: string, fields: Rec, kind: string, what = op): Promise<void> {
    const r = await this.call(op, fields);
    if (!isRec(r.error) || typeof r.error.kind !== "string" || typeof r.error.message !== "string") throw new Fail(`${what}: expected an error reply {kind, message} of kind ${kind}, got ${JSON.stringify(r).slice(0, 160)}`);
    if (r.error.kind !== kind) throw new Fail(`${what}: expected the error kind ${kind}, got ${r.error.kind}: ${r.error.message}`);
  }

  async end(): Promise<void> {
    await this.t.kill();
  }
}

function world(v: unknown, where: string): Observed {
  if (!isRec(v) || !isRec(v.rows) || !Array.isArray(v.outbox)) throw new Fail(`${where}: observe is not {rows, outbox}`);
  return v as unknown as Observed;
}

const same = (a: Observed, b: Observed) => canonText(a) === canonText(b);
const show = (o: Observed) => canonText(o).replaceAll("\t", " ").replaceAll("\n", " | ").slice(0, 160) || "(empty world)";

/** The doc's two test vectors of the canonical text and its digest: the kit's own canon is the one it checks the adapters against. */
function vectors() {
  const w1 = { rows: { "m/2": { state: "b", fields: { n: 5 } }, "m/10": { state: "a", fields: { ok: true, n: -3, x: null } } },
    outbox: [{ ref: "m/2", effect: "charge", payload: { amount: 7 } }, { ref: "m/10", effect: "charge", payload: {} }, { ref: "m/2", effect: "charge", payload: { amount: 7 } }] } as unknown as Observed;
  if (digestOf(w1) !== "970baf354f3b5da1cccdfb077a4a313d29042e12690476921e763878da752d84") throw new Fail("the kit's own digest of the second test vector is not the document's");
  if (digestOf({ rows: {}, outbox: [] }) !== "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855") throw new Fail("the kit's own digest of the empty world is not the document's");
}

type Step = { from: number | "current"; act: Act; variant?: string; points?: "none" | "record" | { fail: number } | { lose: number } | { late: number } | { stall: number; hangMs: number }; observe?: false | "changes"; fingerprint?: boolean; keep?: boolean; observeCalls?: boolean; sites?: boolean; lines?: boolean };

export type Options = {
  adapterCmd: string; adapter: string | null; channel: "pipes" | "stdio"; programText: string; programName: string; timeoutMs: number; hangMs: number; only: string[];
};

/** The commands of the program, as sequences of one and two: what the scripted session drives. */
function paths(program: Program): Act[][] {
  const kernel = new Kernel(program);
  const w0 = kernel.initialWorld();
  const out: Act[][] = [];
  let level1: Act[] = [];
  try {
    level1 = kernel.enabledCommands(w0).map((c) => ({ cmd: JSON.parse(jsonCompact(cmdJson(c))) as Cmd, now: w0.now })).slice(0, 8);
    const cmds = kernel.enabledCommands(w0).slice(0, 8);
    cmds.forEach((c, i) => {
      out.push([level1[i]]);
      const o = kernel.commit(w0, c);
      if (!o.applied) return;
      for (const c2 of kernel.enabledCommands(o.world).slice(0, 6)) out.push([level1[i], { cmd: JSON.parse(jsonCompact(cmdJson(c2))) as Cmd, now: o.world.now }]);
    });
  } catch { /* a guard that needs the author's rules: the commands found so far are what the kit drives */ }
  return out;
}

/** The checks every session runs, whatever --only says: the ones the others stand on (the handshake, the adapter opened, a first world, the commands run). */
export const ALWAYS = ["hello", "open", "reset", "steps"];

type Line = { id: string; status: "ok" | "FAIL" | "n/a" | "warn"; text: string };

export async function adapterTest(opt: Options, say: (line: string) => Promise<void>): Promise<number> {
  let program: Program;
  try { program = parseProgram(opt.programText, opt.programName); } catch (e) { throw new AdapterError(`${opt.programName}: ${e instanceof Error ? e.message : e}`); }
  const programSha = sha256(opt.programText);
  const tree = paths(program);
  if (tree.length === 0) throw new AdapterError(`${opt.programName}: the program has no command the kit can derive (no machine an outside create can start)`);
  const timeoutMs = opt.timeoutMs;
  const hangMs = opt.hangMs;
  // the kit starts and resumes commands as a row does, so it refuses the same hang wait a row refuses, before any adapter is started
  const tooLong = hangTooLong(hangMs, timeoutMs);
  if (tooLong !== null) throw new AdapterError(tooLong);
  const tally = { ok: 0, FAIL: 0, "n/a": 0, warn: 0 };
  const lines: Line[] = [];
  const emit = async (l: Line) => {
    tally[l.status]++;
    lines.push(l);
    await say(`${l.status.padEnd(4)} ${l.id.padEnd(22)} ${l.text}`);
  };
  const all = opt.only.length === 0;

  // ---- the main session (started once the checks are known)
  let wire!: Wire;
  const wires: Wire[] = [];
  const keepWire = (w: Wire) => { wires.push(w); return w; };
  const caps = new Set<string>();
  let name = "";
  /** The protocol the adapter said it speaks in its hello. */
  let helloProtocol = "";
  let info: Rec = {};
  const variantOf = new Map<string, string>();
  const handles = new Set<number>();
  let h0 = 0;
  let w0: Observed = { rows: {}, outbox: [] };
  const known = new Map<number, Observed>();
  /** The kit's picture of the adapter's results, for checks that compare two runs. */
  const sameResult = (a: Rec, b: Rec, what: string, fields = ["reply", "observe", "fingerprint", "calls", "injected", "digest"]) => {
    for (const f of fields) {
      if (JSON.stringify(a[f] === undefined ? null : f === "observe" ? canonText(a[f] as Observed) : a[f]) !== JSON.stringify(b[f] === undefined ? null : f === "observe" ? canonText(b[f] as Observed) : b[f])) {
        throw new Fail(`${what}: ${f} differs: ${JSON.stringify(a[f]).slice(0, 120)} then ${JSON.stringify(b[f]).slice(0, 120)}`);
      }
    }
  };

  const itemOf = (s: Step): Rec => {
    const it: Rec = { from: s.from, cmd: s.act.cmd, variant: s.variant ?? variantOf.get(JSON.stringify(s.act.cmd)) ?? "", now: s.act.now, points: s.points ?? "none" };
    if (s.observe !== undefined) it.observe = s.observe;
    if (s.fingerprint) it.fingerprint = true;
    if (s.keep) it.keep = true;
    if (s.observeCalls) it.observeCalls = true;
    if (s.sites) it.sites = true;
    if (s.lines) it.lines = true;
    return it;
  };
  const wantReply = (r: unknown, where: string) => {
    if (!isRec(r) || typeof r.kind !== "string" || !["applied", "refused", "aborted", "crashed"].includes(r.kind)) throw new Fail(`${where}: reply is not {kind: applied|refused|aborted|crashed}: ${JSON.stringify(r)}`);
    if (r.kind !== "applied" && typeof r.why !== "string") throw new Fail(`${where}: a ${r.kind} reply carries its why`);
  };
  /** The items in one `steps`, or one request an item where the adapter does not declare `batch` (the tool sends it one item at a time); `release` goes with the last. */
  const send = async (w: Wire, items: Rec[], release?: number[]): Promise<Rec[]> => {
    const windows = caps.has("batch") || items.length <= 1 ? [items] : items.map((i) => [i]);
    const out: Rec[] = [];
    for (const [n, win] of windows.entries()) {
      const fields: Rec = { items: win };
      if (release && n === windows.length - 1) fields.release = release;
      const r = await w.ok("steps", fields);
      if (!Array.isArray(r.results) || r.results.length !== win.length) throw new Fail(`steps: ${win.length} items, and ${Array.isArray(r.results) ? r.results.length : "no"} results`);
      out.push(...(r.results as Rec[]));
    }
    return out;
  };
  /** `steps`: the results, checked for their shape against what each item asked. */
  const steps = async (w: Wire, ss: Step[], release?: number[]): Promise<Rec[]> => {
    const results = await send(w, ss.map(itemOf), release);
    results.forEach((x, i) => {
      const where = `item ${i}`;
      if (!isRec(x)) throw new Fail(`${where}: the result is not an object`);
      wantReply(x.reply, where);
      const s = ss[i];
      if ((s.points ?? "none") !== "none" && !Array.isArray(x.calls)) throw new Fail(`${where}: an item with points carries calls`);
      if (s.observe === false || s.observe === "changes") { if (x.observe !== undefined) throw new Fail(`${where}: observe is present, and the item did not ask for the whole world`); }
      else x.observe = world(x.observe, where);
      if (s.fingerprint && typeof x.fingerprint !== "string") throw new Fail(`${where}: the item asked for the fingerprint, and the result has none`);
      if (s.keep) {
        if (!Number.isSafeInteger(x.snap)) throw new Fail(`${where}: the item asked to keep, and the result has no snap`);
        if (handles.has(x.snap as number)) throw new Fail(`${where}: the handle ${x.snap} is live already: a handle is unique while it lives`);
        handles.add(x.snap as number);
        if (isRec(x.observe)) known.set(x.snap as number, x.observe as unknown as Observed);
      } else if (x.snap !== undefined) throw new Fail(`${where}: a snap, and the item did not ask to keep`);
    });
    for (const h of release ?? []) { handles.delete(h); known.delete(h); }
    return results;
  };
  const drop = async (hs: number[]) => { if (hs.length) { await wire.ok("release", { snaps: hs }); for (const h of hs) { handles.delete(h); known.delete(h); } } };

  /** What the discovery found: the first command with outside calls (from which handle, how many, whether it can be held), and another command. */
  let callsFrom: { from: number; act: Act; calls: Rec[]; world: Observed } | null = null;
  let another: { act: Act } | null = null;
  const level1: { act: Act; snap: number; res: Rec }[] = [];
  const level2: { act: Act; snap: number; res: Rec; parent: { act: Act; snap: number; res: Rec } }[] = [];

  /** What a check that passed adds to its ok line. */
  let okNote = "";
  type Check = { id: string; what: string; needs?: string[]; main?: boolean; run: () => Promise<void> };
  const checks: Check[] = [];
  const add = (id: string, what: string, needs: string[] | undefined, run: () => Promise<void>, main = true) => { checks.push({ id, what, needs, run, main }); };
  const needs = (c: string) => { if (!caps.has(c)) throw new Na(`not declared: ${c}`); };

  // ---- the handshake
  add("hello", "hello is answered with the protocol, the names, capabilities and mutants it serves", undefined, async () => {
    const r = await wire.ok("hello", { protocol: "spectron-adapter/1", tool: VERSION, program: programSha });
    if (typeof r.protocol !== "string" || !/^spectron-adapter\/1(\.[0-9]+)?$/.test(r.protocol)) throw new Fail(`protocol is ${JSON.stringify(r.protocol)}, not spectron-adapter/1 or spectron-adapter/1.<n>`);
    if (r.program !== undefined && r.program !== programSha) throw new Fail(`program echoes ${JSON.stringify(r.program)}, the one sent is ${programSha}`);
    if (!isRec(r.adapters) || Object.keys(r.adapters).length === 0) throw new Fail("adapters is not an object naming what the process serves");
    for (const [n, a] of Object.entries(r.adapters)) {
      if (!isRec(a) || !Array.isArray(a.capabilities) || !a.capabilities.every((c) => typeof c === "string" && c !== "")) throw new Fail(`adapter ${n}: capabilities is not a list of names`);
      if (a.mutants !== undefined && !(Array.isArray(a.mutants) && a.mutants.every((c) => typeof c === "string"))) throw new Fail(`adapter ${n}: mutants is not a list of names`);
      if (a.sources !== undefined && !(isRec(a.sources) && Object.values(a.sources).every((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d)))) throw new Fail(`adapter ${n}: sources is not {name: sha-256 in hex}`);
      if (a.code !== undefined) {
        if (!(isRec(a.code) && Object.values(a.code).every((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d)))) throw new Fail(`adapter ${n}: code is not {path: sha-256 in hex}`);
        for (const f of Object.keys(a.code)) if (!goodCodePath(f)) throw new Fail(`adapter ${n}: the code path ${JSON.stringify(f)} is not relative to the working directory (names between /, no .. and no empty name)`);
      }
      for (const f of ["maxItems", "itemTimeoutMs"]) if (a[f] !== undefined && !(Number.isSafeInteger(a[f]) && (a[f] as number) >= 1)) throw new Fail(`adapter ${n}: ${f} is a whole number of 1 or more`);
    }
    const names = Object.keys(r.adapters);
    const pick = opt.adapter ?? (names.length === 1 ? names[0] : null);
    if (pick === null) throw new Fail(`the process serves ${names.join(", ")}: name one with --adapter`);
    if (!(pick in r.adapters)) throw new Fail(`the process does not serve ${pick}; it serves ${names.join(", ")}`);
    name = pick;
    helloProtocol = r.protocol;
    info = r.adapters[pick] as Rec;
    for (const c of info.capabilities as string[]) caps.add(c);
  });
  add("open", "open selects the adapter; an unknown adapter and an unknown mutant are `not-found`", undefined, async () => {
    await wire.refused("open", { adapter: `${name}-no-such-adapter` }, "not-found", "open of an unknown adapter");
    await wire.refused("open", { adapter: name, mutant: "no-such-mutant-flag" }, "not-found", "open of an unknown mutant");
    await wire.ok("open", { adapter: name });
  });
  add("reset", "reset returns a handle, a fingerprint and the initial world (no rows, no outbox)", undefined, async () => {
    const r = await wire.ok("reset");
    if (!Number.isSafeInteger(r.snap) || typeof r.fingerprint !== "string") throw new Fail("the reply has no snap (an integer) and fingerprint (text)");
    w0 = world(r.observe, "reset");
    if (Object.keys(w0.rows).length > 0 || w0.outbox.length > 0) throw new Fail(`the world after reset is not empty: ${show(w0)}`);
    h0 = r.snap as number;
    handles.add(h0);
    known.set(h0, w0);
    const o = world((await wire.ok("observe")).observe, "observe");
    if (!same(o, w0)) throw new Fail(`observe right after reset shows ${show(o)}, and reset showed ${show(w0)}: the code does not answer the same question the same way`);
  });
  add("reset-determinism", "a second reset gives the same world and fingerprint; observe equals what reset showed", undefined, async () => {
    const first = await wire.ok("reset");
    const second = await wire.ok("reset");
    handles.clear(); known.clear();
    if (!same(world(first.observe, "reset"), world(second.observe, "reset"))) throw new Fail("two resets showed different worlds");
    if (first.fingerprint !== second.fingerprint) throw new Fail(`two resets gave the fingerprints ${JSON.stringify(first.fingerprint)} and ${JSON.stringify(second.fingerprint)}`);
    h0 = second.snap as number;
    handles.add(h0); known.set(h0, w0);
    const o = world((await wire.ok("observe")).observe, "observe");
    if (!same(o, world(second.observe, "reset"))) throw new Fail(`observe after reset shows ${show(o)}, and reset showed ${show(world(second.observe, "reset"))}`);
  });
  add("variants", "variants gives one non-empty list of different names for each command", ["variants"], async () => {
    const cmds = [...new Map(tree.flat().map((a) => [JSON.stringify(a.cmd), a.cmd])).values()];
    const r = await wire.ok("variants", { cmds });
    const v = r.variants;
    if (!Array.isArray(v) || v.length !== cmds.length || !v.every((x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === "string") && new Set(x).size === x.length)) throw new Fail(`variants is not one non-empty list of different strings for each of the ${cmds.length} commands`);
    cmds.forEach((c, i) => variantOf.set(JSON.stringify(c), (v as string[][])[i][0]));
  });

  // ---- steps
  add("steps", "steps runs items in order from handles; replies, worlds, fingerprints and kept handles are as asked", undefined, async () => {
    const fp = caps.has("fingerprint");
    for (const p of tree.filter((p) => p.length === 1)) {
      const [res] = await steps(wire, [{ from: h0, act: p[0], keep: true, fingerprint: fp }]);
      level1.push({ act: p[0], snap: res.snap as number, res });
    }
    for (const p of tree.filter((p) => p.length === 2)) {
      const base = level1.find((l) => JSON.stringify(l.act.cmd) === JSON.stringify(p[0].cmd));
      if (!base || (base.res.reply as Rec).kind !== "applied") continue;
      if (level2.length >= 24) break;
      const [res] = await steps(wire, [{ from: base.snap, act: p[1], keep: true, fingerprint: fp }]);
      level2.push({ act: p[1], snap: res.snap as number, res, parent: base });
    }
    if (level1.length === 0) throw new Fail("no command ran");
  });
  add("steps-determinism", "the same command from the same handle gives the same reply, world and fingerprint, twice and in one batch", undefined, async () => {
    const fp = caps.has("fingerprint");
    for (const l of level1.slice(0, 3)) {
      const from = h0;
      const [a] = await steps(wire, [{ from, act: l.act, fingerprint: fp }]);
      const [b] = await steps(wire, [{ from, act: l.act, fingerprint: fp }]);
      sameResult(a, b, "two requests");
      const [c, d] = await steps(wire, [{ from, act: l.act, fingerprint: fp }, { from, act: l.act, fingerprint: fp }]);
      sameResult(a, c, caps.has("batch") ? "a request of two items" : "two requests"); sameResult(c, d, caps.has("batch") ? "two items of one request" : "two requests");
      sameResult(a, l.res, "the first run of the session", ["reply", "observe", "fingerprint"]);
    }
    const l2 = level2[0];
    if (l2) {
      const [a] = await steps(wire, [{ from: l2.parent.snap, act: l2.act, fingerprint: fp }]);
      const [b] = await steps(wire, [{ from: l2.parent.snap, act: l2.act, fingerprint: fp }]);
      sameResult(a, b, "two requests, from a handle that is not the first");
    }
  });
  add("steps-current", "from \"current\" continues from the state the previous item left", undefined, async () => {
    const fp = caps.has("fingerprint");
    const pair = level2[0];
    if (!pair) throw new Na("the program gave no sequence of two commands that took effect");
    const first = pair.parent;
    const [x, y] = await steps(wire, [{ from: h0, act: first.act, fingerprint: fp }, { from: "current", act: pair.act, fingerprint: fp }]);
    sameResult(x, first.res, "the first item", ["reply", "observe", "fingerprint"]);
    sameResult(y, pair.res, "the item from current, and the same from the kept handle", ["reply", "observe", "fingerprint"]);
  });
  add("snapshot-restore", "a handle restores its state: another command in between does not leave a trace", undefined, async () => {
    const fp = caps.has("fingerprint");
    const pair = level2[0];
    if (!pair) {
      const why = "the program gave no sequence of two commands that took effect";
      if (caps.has("snapshot")) throw new Fail(`the adapter declares snapshot, and ${why}: the capability cannot be checked`);
      throw new Na(why);
    }
    const a = pair.parent;
    const [r1] = await steps(wire, [{ from: a.snap, act: pair.act, fingerprint: fp }]);
    await steps(wire, [{ from: h0, act: a.act, observe: false }]);       // somewhere else
    await steps(wire, [{ from: h0, act: level1[level1.length - 1].act, observe: false }]);
    const [r2] = await steps(wire, [{ from: a.snap, act: pair.act, fingerprint: fp }]);
    sameResult(r1, r2, "from the same handle before and after other commands");
    const o = world((await wire.ok("observe")).observe, "observe");
    if (!same(o, r2.observe as Observed)) throw new Fail(`observe shows ${show(o)} after the last item, and the item showed ${show(r2.observe as Observed)}`);
  });
  add("steps-asked", "observe false, fingerprint and keep leave out what was not asked; an empty steps is answered {results: []}", undefined, async () => {
    const a = level1[0];
    const [r] = await steps(wire, [{ from: h0, act: a.act, observe: false }]);
    if (r.observe !== undefined || r.snap !== undefined || r.fingerprint !== undefined) throw new Fail(`a result carries what was not asked: ${Object.keys(r).join(", ")}`);
    const e = await wire.ok("steps", { items: [] });
    if (!Array.isArray(e.results) || e.results.length !== 0) throw new Fail(`an empty steps is answered ${JSON.stringify(e).slice(0, 80)}`);
  });
  add("batching", "a window of items is answered by as many results (the most the adapter's maxItems allows, up to 192)", ["batch"], async () => {
    const n = Math.min(192, Number.isSafeInteger(info.maxItems) ? (info.maxItems as number) : 192);
    const a = level1[0].act;
    const res = await steps(wire, Array.from({ length: n }, () => ({ from: h0, act: a, observe: false as const })));
    if (res.length !== n) throw new Fail(`${n} items, ${res.length} results`);
  });
  add("release", "release drops handles: a released handle is `not-found`, an unknown one is ignored; steps carries release too", undefined, async () => {
    const a = level1[0];
    const [kept] = await steps(wire, [{ from: h0, act: a.act, keep: true }]);
    const gone = kept.snap as number;
    const [kept2] = await steps(wire, [{ from: h0, act: a.act, keep: true }]);
    await steps(wire, [{ from: h0, act: a.act, observe: false }], [gone]);
    await wire.refused("steps", { items: [itemOf({ from: gone, act: a.act })] }, "not-found", "an item from a released handle");
    await drop([kept2.snap as number]);
    await wire.refused("steps", { items: [itemOf({ from: kept2.snap as number, act: a.act })] }, "not-found", "an item from a handle dropped by release");
    const r = await wire.ok("release", { snaps: [987654321] });
    if (r.ok !== true) throw new Fail(`release of a handle it does not hold is answered ${JSON.stringify(r).slice(0, 80)}, not {ok: true}`);
  });
  add("changes", "observe \"changes\": the changes applied to the world the item started from make the world, and the digest is its SHA-256", ["changes"], async () => {
    const run = (ss: Step[]) => send(wire, ss.map(itemOf));
    const base = level1[0];
    const items: Step[] = [
      { from: h0, act: base.act, observe: "changes", keep: true },
      ...level1.slice(1, 4).map((l) => ({ from: h0, act: l.act, observe: "changes" as const, keep: true })),
      { from: "current", act: level2[0]?.act ?? base.act, observe: "changes", keep: true },
    ];
    const res = await run(items);
    if (res.length !== items.length) throw new Fail(`${items.length} items, ${res.length} results`);
    const whole = await steps(wire, items.map((i) => ({ ...i, observe: undefined })));
    let cur: Observed = w0;
    res.forEach((x, i) => {
      const where = `item ${i}`;
      wantReply(x.reply, where);
      if (x.observe !== undefined) throw new Fail(`${where}: observe is present in the answer to observe "changes"`);
      const c = x.changes;
      const entries = (v: unknown) => Array.isArray(v) && v.every((o) => isRec(o) && typeof o.ref === "string" && typeof o.effect === "string" && isRec(o.payload));
      if (!isRec(c) || !isRec(c.rows) || !Array.isArray(c.removed) || !entries(c.outboxAdded) || !entries(c.outboxRemoved)) throw new Fail(`${where}: no changes {rows, removed, outboxAdded, outboxRemoved}`);
      if (typeof x.digest !== "string" || !/^[0-9a-f]{64}$/.test(x.digest)) throw new Fail(`${where}: no digest (64 lower-case hex digits)`);
      const from = items[i].from === "current" ? cur : w0;
      const w = applyChanges(from, c as unknown as Changes);
      if (typeof w === "string") throw new Fail(`${where}: the changes do not fit the world the item started from: ${w}`);
      if (!same(w, whole[i].observe as Observed)) throw new Fail(`${where}: the changes make ${show(w)}, and the whole world is ${show(whole[i].observe as Observed)}`);
      if (digestOf(w) !== x.digest) throw new Fail(`${where}: the digest ${x.digest} is not the digest of the world ${show(w)} (${digestOf(w)})`);
      if (!Number.isSafeInteger(x.snap)) throw new Fail(`${where}: kept, and no snap`);
      handles.add(x.snap as number);
      cur = w;
    });
    // an item that asks for changes where there is no world to be relative to
    const noWorld = [itemOf({ from: h0, act: base.act, observe: false }), itemOf({ from: "current", act: base.act, observe: "changes" })];
    if (!caps.has("batch")) await send(wire, [noWorld.shift()!]);
    const r = await wire.call("steps", { items: noWorld });
    if (!isRec(r.error) || r.error.kind !== "bad-request") throw new Fail(`changes after an item that did not observe is answered ${JSON.stringify(r).slice(0, 120)}, expected a bad-request error`);
  });

  // ---- discovery of a command with outside calls, for points, fault and pause
  /** A capability the adapter declares and the kit cannot exercise is a failure: an adapter that skips the code would otherwise pass with its checks n/a. */
  const noCalls = () => new Fail("the adapter declares points, and no command of the program made an outside call (the dry run of each reported none): the capability cannot be checked; an adapter that skips the code under test looks like this (give a program whose commands reach a port with --program)");
  const discover = async () => {
    if (callsFrom !== null || !caps.has("points")) return;
    // from the handle each command was run from: level 1 from h0, level 2 from the handle of its first command
    const starts: { from: number; act: Act }[] = [...level1.map((l) => ({ from: h0, act: l.act })), ...level2.map((l) => ({ from: l.parent.snap, act: l.act }))];
    for (const s of starts) {
      const [r] = await steps(wire, [{ from: s.from, act: s.act, points: "record", observeCalls: true, observe: false }]);
      const calls = r.calls as Rec[];
      if (calls.length > 0 && callsFrom === null) callsFrom = { from: s.from, act: s.act, calls, world: known.get(s.from) ?? w0 };
      else if (callsFrom !== null && another === null && JSON.stringify(s.act.cmd) !== JSON.stringify(callsFrom.act.cmd)) another = { act: s.act };
      if (callsFrom !== null && another !== null) break;
    }
    if (another === null) another = { act: level1[0].act };
  };
  add("points-record", "record: the outside calls come as [{label}], the same each time; with none, no calls", ["points"], async () => {
    await discover();
    if (callsFrom === null) throw noCalls();
    const c = callsFrom as { from: number; act: Act; calls: Rec[] };
    const dry = c.calls.map((x) => x.label);
    if (!dry.every((l) => typeof l === "string" && l !== "")) throw new Fail("a call has no label");
    const [again] = await steps(wire, [{ from: c.from, act: c.act, points: "record", observe: false }]);
    if (JSON.stringify((again.calls as Rec[]).map((x) => x.label)) !== JSON.stringify(dry)) throw new Fail(`the dry run made ${JSON.stringify(dry)}, then ${JSON.stringify((again.calls as Rec[]).map((x) => x.label))}`);
    const [none] = await steps(wire, [{ from: c.from, act: c.act, observe: false }]);
    if (none.calls !== undefined) throw new Fail("a result of an item with points none carries calls");
  });
  add("observe-calls", "observeCalls: each call comes with the world just before it; the first is the world the command started from", ["points"], async () => {
    await discover();
    if (callsFrom === null) throw noCalls();
    const c = callsFrom as { from: number; act: Act; calls: Rec[]; world: Observed };
    c.calls.forEach((x, i) => {
      world(x.observe, `call ${i + 1}`);
      if (x.pausable !== undefined && typeof x.pausable !== "boolean") throw new Fail(`call ${i + 1}: pausable is a boolean`);
    });
    const first = c.calls[0].observe as Observed;
    if (!same(first, c.world)) throw new Fail(`the world before the first call is ${show(first)}, and the command started from ${show(c.world)}`);
  });
  add("fault", "{fail:k}: calls are the dry run's first k and injected the k-th; a run that says applied leaves the world the command leaves without the failure; a retry from current is answered", ["points", "fault"], async () => {
    await discover();
    if (callsFrom === null) throw noCalls();
    const c = callsFrom as { from: number; act: Act; calls: Rec[] };
    const dry = c.calls.map((x) => x.label as string);
    const [plain] = await steps(wire, [{ from: c.from, act: c.act }]);
    for (let k = 1; k <= Math.min(dry.length, 4); k++) {
      const [f, retry] = await steps(wire, [{ from: c.from, act: c.act, points: { fail: k } }, { from: "current", act: c.act }]);
      const got = (f.calls as Rec[]).map((x) => x.label);
      if (JSON.stringify(got) !== JSON.stringify(dry.slice(0, k))) throw new Fail(`fail ${k}: the calls are ${JSON.stringify(got)}, the first ${k} of the dry run are ${JSON.stringify(dry.slice(0, k))}`);
      if (f.injected !== dry[k - 1]) throw new Fail(`fail ${k}: injected is ${JSON.stringify(f.injected)}, the ${k}th call is ${dry[k - 1]}`);
      // a reply of applied is the code's claim that the command took effect: the world after it is the one the command leaves without the failure (what replay compares with the specification's)
      if ((f.reply as Rec).kind === "applied") {
        if ((plain.reply as Rec).kind !== "applied") throw new Fail(`fail ${k}: the run says applied, and the same command without the failure is answered ${JSON.stringify(plain.reply)}`);
        if (!same(f.observe as Observed, plain.observe as Observed)) throw new Fail(`fail ${k}: the run says applied and leaves ${show(f.observe as Observed)}, and the command without the failure leaves ${show(plain.observe as Observed)}: applied claims the command took effect`);
      }
      wantReply(retry.reply, "the retry");
    }
    const [after] = await steps(wire, [{ from: c.from, act: c.act, points: { fail: 1 } }, { from: c.from, act: c.act }]).then((r) => [r[1]]);
    sameResult(plain, after, "a command after a failed run, from the same handle", ["reply", "observe"]);
  });

  // a call whose answer is lost after it took effect (`lose`), or that times out before it takes effect and is made after the command (`late`): one check for both, since what
  // each may leave is the same: the effect once
  const unreturned = (kind: "lose" | "late") => async () => {
    await discover();
    if (callsFrom === null) throw noCalls();
    // the commands with outside calls of level 1 and 2 (the list discover walks), up to 6, each call up to the 4th
    const starts: { from: number; act: Act }[] = [...level1.map((l) => ({ from: h0, act: l.act })), ...level2.map((l) => ({ from: l.parent.snap, act: l.act }))];
    const lines = (o: Observed) => o.outbox.map((e) => outLine(e));
    /** a minus b, as multisets of outbox lines. */
    const minus = (a: string[], b: string[]): string[] => { const rest = [...b]; return a.filter((l) => { const i = rest.indexOf(l); if (i < 0) return true; rest.splice(i, 1); return false; }); };
    const text = (ls: string[]) => ls.length === 0 ? "nothing" : ls.map((l) => l.trim().replaceAll("\t", " ")).join("; ");
    const points = (k: number): Step["points"] => kind === "lose" ? { lose: k } : { late: k };
    let tried = 0, differed = false;
    for (const s of starts) {
      if (tried >= 6) break;
      const [d] = await steps(wire, [{ from: s.from, act: s.act, points: "record", observe: false }]);
      const dry = (d.calls as Rec[]).map((x) => x.label as string);
      if (dry.length === 0) continue;
      tried++;
      const start = known.get(s.from) ?? w0;
      const [plain] = await steps(wire, [{ from: s.from, act: s.act }]);
      const made = minus(lines(plain.observe as Observed), lines(start));
      for (let k = 1; k <= Math.min(dry.length, 4); k++) {
        const [f, l, retry] = await steps(wire, [{ from: s.from, act: s.act, points: { fail: k } }, { from: s.from, act: s.act, points: points(k) }, { from: "current", act: s.act }]);
        const got = (l.calls as Rec[]).map((x) => x.label);
        if (JSON.stringify(got) !== JSON.stringify(dry.slice(0, k))) throw new Fail(`${kind} ${k}: the calls are ${JSON.stringify(got)}, the first ${k} of the dry run are ${JSON.stringify(dry.slice(0, k))}`);
        if (l.injected !== dry[k - 1]) throw new Fail(`${kind} ${k}: injected is ${JSON.stringify(l.injected)}, the ${k}th call is ${dry[k - 1]}`);
        if ((l.reply as Rec).kind === "applied") {
          if ((plain.reply as Rec).kind !== "applied") throw new Fail(`${kind} ${k}: the run says applied, and the same command without the failure is answered ${JSON.stringify(plain.reply)}`);
          if (!same(l.observe as Observed, plain.observe as Observed)) throw new Fail(`${kind} ${k}: the run says applied and leaves ${show(l.observe as Observed)}, and the command without the failure leaves ${show(plain.observe as Observed)}: applied claims the command took effect`);
        }
        const extra = minus(lines(l.observe as Observed), lines(f.observe as Observed));
        if (minus(extra, made).length > 0) throw new Fail(`${kind} ${k}: the run leaves ${text(extra)} in the outbox beyond the run whose call failed before it, and the command without a failure adds ${text(made)}: the ${kind === "lose" ? "call was made more than once, or made where the command does not make it" : "late call was made more than once, or made where the command does not make it"}`);
        if (!same(l.observe as Observed, f.observe as Observed)) differed = true;
        wantReply(retry.reply, "the retry");
      }
    }
    if (tried === 0) throw noCalls();
    if (!differed) {
      throw new Warn(kind === "lose"
        ? "a lost answer left the same world as a failure before the call at every call tried: the calls have no effect the adapter observes, or the adapter does not make them (a fault row that declares lost on them ends with exit 2)"
        : "a late call left the same world as a failure before the call at every call tried: the calls have no effect the adapter observes, or the adapter does not make them after the command (a fault row that declares late on them ends with exit 2)");
    }
  };
  add("lose", "{lose:k}: the k-th call is made and takes its effect, then the code sees it fail: calls are the dry run's first k, injected the k-th; a run that says applied leaves the world the command leaves without the failure; what it leaves in the outbox beyond the failure before the call is what the command adds (the call is made once); a retry from current is answered", ["points", "fault", "lose"], unreturned("lose"));
  add("late", "{late:k}: the k-th call times out before it takes effect and is made after the command, before the world is observed: calls are the dry run's first k, injected the k-th; a run that says applied leaves the world the command leaves without the failure; what it leaves in the outbox beyond the failure before the call is what the command adds (the late call is made once); a retry from current is answered", ["points", "fault", "late"], unreturned("late"));

  // a call that never answers (`stall`): the code gives it up by a deadline of its own (cancelled or abandoned), or does not within hangMs (hung)
  add("stall", "{stall:k,hangMs:t}: the k-th call never answers until the code gives it up: calls are the dry run's first k, injected the k-th, stall is cancelled, abandoned or hung, leaked is absent; a hung is said after hangMs, and what the run leaves is judged by the tool; a plain run from the same handle afterwards leaves what it left before", ["points", "fault", "stall"], async () => {
    await discover();
    if (callsFrom === null) throw noCalls();
    const starts: { from: number; act: Act }[] = [...level1.map((l) => ({ from: h0, act: l.act })), ...level2.map((l) => ({ from: l.parent.snap, act: l.act }))];
    let tried = 0, answered = 0, cancelled = 0, abandoned = 0, hung = 0;
    for (const st of starts) {
      if (tried >= 3) break;
      const [d] = await steps(wire, [{ from: st.from, act: st.act, points: "record", observe: false }]);
      const dry = (d.calls as Rec[]).map((x) => x.label as string);
      if (dry.length === 0) continue;
      tried++;
      const k = 1;
      const [plain] = await steps(wire, [{ from: st.from, act: st.act }]);
      const [f] = await steps(wire, [{ from: st.from, act: st.act, points: { fail: k } }]);
      const t0 = Date.now();
      const [x] = await steps(wire, [{ from: st.from, act: st.act, points: { stall: k, hangMs } }]);
      const took = Date.now() - t0;
      const got = (x.calls as Rec[]).map((c) => c.label);
      if (JSON.stringify(got) !== JSON.stringify(dry.slice(0, k))) throw new Fail(`stall ${k}: the calls are ${JSON.stringify(got)}, the first ${k} of the dry run are ${JSON.stringify(dry.slice(0, k))}`);
      if (x.injected !== dry[k - 1]) throw new Fail(`stall ${k}: injected is ${JSON.stringify(x.injected)}, the ${k}th call is ${dry[k - 1]}`);
      if (x.stall !== "cancelled" && x.stall !== "abandoned" && x.stall !== "hung") throw new Fail(`stall ${k}: stall is ${JSON.stringify(x.stall)}, expected cancelled, abandoned or hung`);
      if (x.leaked !== undefined && x.leaked !== false) throw new Fail(`stall ${k}: leaked is ${JSON.stringify(x.leaked)}: a thread or task of the command could not be ended`);
      const [again] = await steps(wire, [{ from: st.from, act: st.act }]);
      sameResult(plain, again, "after a stalled run the code's state from a handle is not what it was: something wrote after the run ended; the same command from the same handle", ["reply", "observe"]);
      if (x.stall === "hung") {
        hung++;
        if (took < hangMs) throw new Fail(`stall ${k}: hung after ${took} ms, below hangMs ${hangMs}: the adapter did not wait the time it was given`);
        // a code with no deadline at this call: the rest is not tried (each such call costs hangMs)
        okNote = ` (cancelled ${cancelled}, abandoned ${abandoned}, hung ${hung}; the code has no deadline at ${dry[k - 1]}: the rest is not tried)`;
        return;
      }
      if (x.stall === "cancelled") cancelled++; else abandoned++;
      if ((x.reply as Rec).kind === "applied" && (plain.reply as Rec).kind !== "applied") throw new Fail(`stall ${k}: the run says applied, and the same command without the failure is answered ${JSON.stringify(plain.reply)}`);
      answered += same(x.observe as Observed, plain.observe as Observed) && !same(f.observe as Observed, plain.observe as Observed) ? 1 : 0;
    }
    if (tried === 0) throw noCalls();
    okNote = ` (cancelled ${cancelled}, abandoned ${abandoned}, hung ${hung})`;
    if (answered === tried) {
      throw new Warn("a stalled call left the world the command leaves with no failure, at every call tried: the call was answered (the adapter does not stall it), or the code calls again after its deadline");
    }
  });

  // ---- interleavings
  const heldPair = async () => {
    await discover();
    if (callsFrom === null) throw noCalls();
    const c = callsFrom as { from: number; act: Act; calls: Rec[]; world: Observed };
    const k = c.calls.findIndex((x) => x.pausable !== false) + 1;
    if (k === 0) throw new Fail(`the adapter declares pause, and says it cannot hold the command before any of its calls (every call of the dry run is pausable false: ${JSON.stringify(c.calls.map((x) => x.label))}): the capability cannot be checked`);
    return { c, k, B: (another as { act: Act } | null)!.act };
  };
  /** A `hung` is said after the command made no progress for hangMs: one with an afterMs below it did not wait. */
  const early = (h: unknown) => {
    const after = isRec(h) ? h.afterMs : undefined;
    return Number.isSafeInteger(after) && (after as number) < hangMs ? `; afterMs ${after} is below hangMs ${hangMs}: the adapter did not wait the time it was given` : "";
  };
  const startOf = (run: number, c: { from: number; act: Act }, park: number): Rec => ({
    run, from: c.from, cmd: c.act.cmd, variant: variantOf.get(JSON.stringify(c.act.cmd)) ?? "", now: c.act.now, park, hangMs,
  });
  add("pause-run", "start holds A before its k-th call (the label, the world before it), B runs beside it, resume finishes A with the calls from k on", ["points", "pause"], async () => {
    const { c, k, B } = await heldPair();
    const dry = c.calls;
    const [bAlone] = await steps(wire, [{ from: c.from, act: B }]);
    const s = await wire.call("start", startOf(1, c, k));
    if (s.run !== 1) throw new Fail(`start answered the run ${JSON.stringify(s.run)}, and the run started is 1`);
    if (s.hung !== undefined) throw new Fail(`start: A made no progress for ${hangMs} ms (hung): ${JSON.stringify(s.hung)}${early(s.hung)}`);
    if (s.finished !== undefined) throw new Fail(`start: A ended before its call ${k} (it made ${JSON.stringify((s.finished as Rec).calls)} calls, the dry run ${dry.length})`);
    if (!isRec(s.parked) || s.parked.label !== dry[k - 1].label || s.parked.call !== k) throw new Fail(`start: parked is ${JSON.stringify(s.parked)}, the ${k}th call of the dry run is ${JSON.stringify(dry[k - 1].label)}`);
    const parked = world(s.observe, "start");
    if (!same(parked, dry[k - 1].observe as Observed)) throw new Fail(`start: the world A is held in is ${show(parked)}, the dry run's world before that call is ${show(dry[k - 1].observe as Observed)}: a call that was made, or a world another reader would not see`);
    const o = world((await wire.ok("observe")).observe, "observe while held");
    if (!same(o, parked)) throw new Fail(`observe while A is held shows ${show(o)}, and start showed ${show(parked)}`);
    const b = await wire.call("steps", { items: [itemOf({ from: "current", act: B })] });
    let bWorld = parked;
    const blocked = b.blocked !== undefined;
    if (blocked) {
      if (!isRec(b.blocked) || !Number.isSafeInteger(b.blocked.afterMs) || (b.blocked.afterMs as number) < 0) throw new Fail(`blocked is not {afterMs}: ${JSON.stringify(b.blocked)}`);
    } else {
      if ("error" in b) throw new Fail(`B was refused while A is held: ${JSON.stringify(b.error)}`);
      if (b.hung !== undefined) throw new Fail("a hung is not B's reply: B ends or is blocked");
      if (!Array.isArray(b.results) || b.results.length !== 1) throw new Fail(`B's step is answered ${JSON.stringify(b).slice(0, 120)}`);
      const rb = (b.results as Rec[])[0];
      wantReply(rb.reply, "B");
      bWorld = world(rb.observe, "B");
      if (k === 1 && (JSON.stringify(rb.reply) !== JSON.stringify(bAlone.reply) || !same(bWorld, bAlone.observe as Observed))) {
        throw new Fail(`B beside A held before its first call gives ${JSON.stringify(rb.reply)} and ${show(bWorld)}, and B alone from the same state gives ${JSON.stringify(bAlone.reply)} and ${show(bAlone.observe as Observed)}: nothing of A is visible yet`);
      }
    }
    const r = await wire.call("resume", { run: 1, observeCalls: true, fingerprint: caps.has("fingerprint"), keep: true });
    if (r.run !== 1) throw new Fail(`resume answered the run ${JSON.stringify(r.run)}, and the run is 1`);
    if (r.hung !== undefined) throw new Fail(`resume is answered hung (${JSON.stringify(r.hung)}${early(r.hung)}), and the kit's program cannot deadlock: the pair it runs takes no lock and waits for nothing`);
    if (!isRec(r.finished)) throw new Fail(`resume is answered ${JSON.stringify(r).slice(0, 120)}, not {run, finished}`);
    const f = r.finished;
    wantReply(f.reply, "A");
    world(f.observe, "resume");
    if (!Array.isArray(f.calls) || f.calls.length === 0) throw new Fail("resume with observeCalls carries the calls A made from the one it was held before on, at least one");
    const fc = f.calls as Rec[];
    if (fc[0].label !== dry[k - 1].label) throw new Fail(`the first call after resume is ${JSON.stringify(fc[0].label)}, A was held before ${JSON.stringify(dry[k - 1].label)}`);
    if (!same(world(fc[0].observe, "the first call after resume"), bWorld)) throw new Fail(`the world before the first call after resume is ${show(world(fc[0].observe, "call"))}, the world B left is ${show(bWorld)}`);
    if (blocked) { if (!isRec(f.b) || !isRec(f.b.reply)) throw new Fail("B was blocked and resume carries no b {reply}"); wantReply(f.b.reply, "b"); }
    else if (f.b !== undefined) throw new Fail("resume carries a b, and B was not blocked");
    if (!Number.isSafeInteger(f.snap) || handles.has(f.snap as number)) throw new Fail(`keep: snap is ${JSON.stringify(f.snap)}, a handle not live`);
    handles.add(f.snap as number);
  });
  add("pause-finished", "start with park beyond the calls is answered finished, with fewer calls", ["points", "pause"], async () => {
    const { c, k } = await heldPair();
    const s = await wire.call("start", startOf(2, c, c.calls.length + 1));
    if (s.run !== 2) throw new Fail(`start answered the run ${JSON.stringify(s.run)}, and the run started is 2`);
    if (!isRec(s.finished) || !Number.isSafeInteger(s.finished.calls) || (s.finished.calls as number) >= c.calls.length + 1) throw new Fail(`start with park ${c.calls.length + 1} is answered ${JSON.stringify(s).slice(0, 140)}, expected finished with calls < ${c.calls.length + 1}`);
    wantReply(s.finished.reply, "finished");
    // nothing is held: a second start is not refused
    const t = await wire.call("start", startOf(3, c, k));
    if (t.parked === undefined) throw new Fail(`a start after a finished one: ${JSON.stringify(t).slice(0, 120)}`);
    const a = await wire.call("abort", { run: 3 });
    if (a.ok !== true || a.run !== 3) throw new Fail(`abort is answered ${JSON.stringify(a)}, expected {run: 3, ok: true}`);
  });
  // ---- the code under test: where its calls were made (sites) and what ran (lines)
  const codeFiles = (): Set<string> => new Set(isRec(info.code) ? Object.keys(info.code) : []);
  const needCode = (what: string) => { if (codeFiles().size === 0) throw new Warn(`${what} is declared and no code is: the tool treats it as absent`); };
  const sitesOf = (r: Rec, where: string): (Rec | null)[] => (r.calls as Rec[]).map((c, i) => {
    if (c.site === undefined) return null;
    const st = c.site;
    if (!isRec(st) || typeof st.file !== "string" || !Number.isSafeInteger(st.line) || (st.line as number) < 1 || typeof st.function !== "string") throw new Fail(`${where}: call ${i + 1}: site is not {file, line (1 or more), function}: ${JSON.stringify(st)}`);
    if (!codeFiles().has(st.file)) throw new Fail(`${where}: call ${i + 1}: the site names ${JSON.stringify(st.file)}, which is not a file of code`);
    return st;
  });
  const linesOf = (v: unknown, where: string): Rec => {
    if (!isRec(v)) throw new Fail(`${where}: lines is not {file: [[from, to], ...]}: ${JSON.stringify(v)}`);
    const names = Object.keys(v);
    if (JSON.stringify(names) !== JSON.stringify([...names].sort())) throw new Fail(`${where}: the files of lines are not sorted`);
    for (const [f, rs] of Object.entries(v)) {
      if (!codeFiles().has(f)) throw new Fail(`${where}: lines names ${JSON.stringify(f)}, which is not a file of code`);
      if (!Array.isArray(rs)) throw new Fail(`${where}: the lines of ${f} are not a list of ranges`);
      let last = 0;
      for (const r of rs) {
        if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => Number.isSafeInteger(n) && n >= 1) || r[0] > r[1]) throw new Fail(`${where}: ${f}: a range is [from, to] with 1 <= from <= to: ${JSON.stringify(r)}`);
        if (r[0] <= last + 1 && last !== 0) throw new Fail(`${where}: ${f}: the ranges are not sorted and merged (${last} then ${r[0]})`);
        last = r[1];
      }
    }
    return v;
  };
  add("sites", "sites: with sites true each call of a record run carries site {file, line, function} in a file of code (or none), the same each time; without it none does", ["points", "sites"], async () => {
    needCode("sites");
    await discover();
    if (callsFrom === null) throw noCalls();
    const c = callsFrom as { from: number; act: Act; calls: Rec[] };
    const [a] = await steps(wire, [{ from: c.from, act: c.act, points: "record", sites: true, observe: false }]);
    const [b] = await steps(wire, [{ from: c.from, act: c.act, points: "record", sites: true, observe: false }]);
    const sa = sitesOf(a, "sites"), sb = sitesOf(b, "sites again");
    if (JSON.stringify(sa) !== JSON.stringify(sb)) throw new Fail(`the same run gave the sites ${JSON.stringify(sa)} and then ${JSON.stringify(sb)}`);
    if (JSON.stringify((a.calls as Rec[]).map((x) => x.label)) !== JSON.stringify(c.calls.map((x) => x.label))) throw new Fail("a run that asks for sites makes other calls than the dry run");
    const [none] = await steps(wire, [{ from: c.from, act: c.act, points: "record", observe: false }]);
    if ((none.calls as Rec[]).some((x) => x.site !== undefined)) throw new Fail("a call carries a site, and the item did not ask for sites");
  });
  add("lines", "lines: with lines true the result carries the lines of the code files that ran, sorted and merged, the same each time; a held run answers them in its three segments", ["lines"], async () => {
    needCode("lines");
    await discover();
    if (callsFrom === null) throw noCalls();
    const c = callsFrom as { from: number; act: Act; calls: Rec[] };
    const [a] = await steps(wire, [{ from: c.from, act: c.act, lines: true, observe: false }]);
    const [b] = await steps(wire, [{ from: c.from, act: c.act, lines: true, observe: false }]);
    const la = linesOf(a.lines, "lines"), lb = linesOf(b.lines, "lines again");
    if (JSON.stringify(la) !== JSON.stringify(lb)) throw new Fail(`the same run gave the lines ${JSON.stringify(la)} and then ${JSON.stringify(lb)}`);
    if (Object.keys(la).length === 0) throw new Fail("a command that makes outside calls ran no line of the code files: the adapter's lines are empty");
    const [none] = await steps(wire, [{ from: c.from, act: c.act, observe: false }]);
    if (none.lines !== undefined) throw new Fail("a result carries lines, and the item did not ask for them");
    if (!caps.has("pause") || !caps.has("points")) return;
    const k = c.calls.findIndex((x) => x.pausable !== false) + 1;
    if (k === 0) return;
    const run = 20;
    const s = await wire.call("start", { ...startOf(run, c, k), lines: true });
    if (!isRec(s.parked)) throw new Fail(`start: ${JSON.stringify(s).slice(0, 140)}`);
    linesOf(s.parked.lines, "parked.lines");
    const bItem = itemOf({ from: "current", act: (another as { act: Act }).act, lines: true });
    const bb = await wire.call("steps", { items: [bItem] });
    if (bb.blocked === undefined) linesOf(((bb.results as Rec[])[0]).lines, "B's lines");
    const r = await wire.call("resume", { run, lines: true });
    if (!isRec(r.finished)) throw new Fail(`resume: ${JSON.stringify(r).slice(0, 140)}`);
    // when B was blocked A and B ran together after the resume: an adapter that cannot tell their lines apart may leave both out (docs/adapter-protocol.md)
    if (bb.blocked === undefined || r.finished.lines !== undefined) linesOf(r.finished.lines, "resume lines");
    if (bb.blocked !== undefined) {
      if (!isRec(r.finished.b)) throw new Fail("B was blocked and resume carries no b");
      if ((r.finished.b as Rec).lines !== undefined) linesOf((r.finished.b as Rec).lines, "b.lines");
    }
  });
  add("pause-held", "while a run is held reset, open, a second start, a steps of two items and release of its handle are `bad-request`; observe works", ["points", "pause"], async () => {
    const { c, k } = await heldPair();
    const s = await wire.call("start", startOf(4, c, k));
    if (s.parked === undefined) throw new Fail(`start: ${JSON.stringify(s).slice(0, 140)}`);
    await wire.refused("reset", {}, "bad-request", "reset while a run is held");
    await wire.refused("open", { adapter: name }, "bad-request", "open while a run is held");
    await wire.refused("start", startOf(5, c, k), "bad-request", "a second start");
    const a = (another as { act: Act }).act;
    await wire.refused("steps", { items: [itemOf({ from: "current", act: a }), itemOf({ from: "current", act: a })] }, "bad-request", "a steps of two items beside a held run");
    await wire.refused("steps", { items: [itemOf({ from: c.from, act: a })] }, "bad-request", "a steps from a handle beside a held run");
    await wire.refused("release", { snaps: [c.from] }, "bad-request", "release of the handle the held run was started from");
    await wire.ok("observe");
    const r = await wire.call("resume", { run: 4 });
    if (!isRec(r.finished)) throw new Fail(`resume after those errors: ${JSON.stringify(r).slice(0, 140)}`);
  });
  add("pause-abort", "abort gives a held run up ({run, ok}); the code is restored from a handle and gives the same answer as before", ["points", "pause"], async () => {
    const { c, k } = await heldPair();
    const [before] = await steps(wire, [{ from: c.from, act: c.act }]);
    const s = await wire.call("start", startOf(6, c, k));
    if (s.parked === undefined) throw new Fail(`start: ${JSON.stringify(s).slice(0, 140)}`);
    const a = await wire.call("abort", { run: 6 });
    if (a.run !== 6 || a.ok !== true) throw new Fail(`abort is answered ${JSON.stringify(a)}, expected {run: 6, ok: true}`);
    if (a.leaked === true) throw new Fail("abort says a thread of the run was leaked");
    const [after] = await steps(wire, [{ from: c.from, act: c.act }]);
    sameResult(before, after, "the command from the same handle, before the held run and after its abort", ["reply", "observe"]);
    await wire.refused("resume", { run: 6 }, "not-found", "resume of a run that was given up");
  });
  add("mutants", "each mutant the adapter declares opens, and the base opens again", undefined, async () => {
    const ms = Array.isArray(info.mutants) ? (info.mutants as string[]) : [];
    if (ms.length === 0) throw new Na("the adapter declares no mutants");
    for (const m of ms) {
      await wire.ok("open", { adapter: name, mutant: m });
      await wire.ok("reset");
    }
    await wire.ok("open", { adapter: name });
    const r = await wire.ok("reset");
    h0 = r.snap as number;
    handles.clear(); known.clear();
    handles.add(h0); known.set(h0, w0);
  });
  add("bad-requests", "a request out of range or malformed is answered with an error of the right kind, and the adapter goes on", undefined, async () => {
    const a = level1[0].act;
    const base = (extra: Rec) => ({ ...itemOf({ from: h0, act: a }), ...extra });
    await wire.refused("steps", { items: "not a list" }, "bad-request", "items that is not a list");
    await wire.refused("steps", { items: [{ from: h0, variant: "", now: 0, points: "none" }] }, "bad-request", "an item without a command");
    await wire.refused("steps", { items: [base({ now: -1 })] }, "bad-request", "now below 0");
    await wire.refused("steps", { items: [base({ now: 2 ** 31 })] }, "bad-request", "now above 2^31 - 1");
    const [kind, body] = Object.entries(a.cmd)[0];
    if (isRec(body)) await wire.refused("steps", { items: [base({ cmd: { [kind]: { ...body, key: 2 ** 31 } } })] }, "bad-request", "a key beyond 32 bits");
    if (caps.has("fault")) await wire.refused("steps", { items: [base({ points: { fail: 0 } })] }, "bad-request", "fail 0");
    if (caps.has("lose")) await wire.refused("steps", { items: [base({ points: { lose: 0 } })] }, "bad-request", "lose 0");
    if (caps.has("late")) await wire.refused("steps", { items: [base({ points: { late: 0 } })] }, "bad-request", "late 0");
    if (caps.has("stall")) {
      await wire.refused("steps", { items: [base({ points: { stall: 0, hangMs: 100 } })] }, "bad-request", "stall 0");
      await wire.refused("steps", { items: [base({ points: { stall: 1 } })] }, "bad-request", "stall without hangMs");
    }
    await wire.refused("steps", { items: [base({ from: 987654321 })] }, "not-found", "an item from a handle it does not hold");
    await wire.refused("release", { snaps: "no" }, "bad-request", "release of no list");
    const o = await wire.ok("observe", { future: { fields: [1, 2] } });
    world(o.observe, "observe with a field the adapter does not know");
  });
  add("undeclared", "what the adapter does not declare is refused with `unsupported`: variants, pause, changes, points, fault, lose, late, stall", undefined, async () => {
    const left = ["variants", "pause", "changes", "points", "fault", "lose", "late", "stall"].filter((c) => !caps.has(c));
    if (left.length === 0) throw new Na("every capability the kit probes is declared");
    const a = level1[0].act;
    const probes: Record<string, () => Promise<void>> = {
      variants: () => wire.refused("variants", { cmds: [a.cmd] }, "unsupported", "variants"),
      pause: () => wire.refused("start", startOf(9, { from: h0, act: a }, 1), "unsupported", "start"),
      changes: () => wire.refused("steps", { items: [itemOf({ from: h0, act: a, observe: "changes" })] }, "unsupported", "observe changes"),
      points: () => wire.refused("steps", { items: [itemOf({ from: h0, act: a, points: "record" })] }, "unsupported", "points record"),
      fault: () => wire.refused("steps", { items: [itemOf({ from: h0, act: a, points: { fail: 1 } })] }, "unsupported", "points fail"),
      // an adapter of 1.1 or later that does not declare lose says `unsupported`; one of 1.0 does not know the item and may say `bad-request`
      lose: async () => {
        const r = await wire.call("steps", { items: [itemOf({ from: h0, act: a, points: { lose: 1 } })] });
        const kind = isRec(r.error) ? r.error.kind : undefined;
        if (kind === "unsupported" || (kind === "bad-request" && helloProtocol === "spectron-adapter/1")) return;
        throw new Fail(`points lose: expected an error reply of kind unsupported${helloProtocol === "spectron-adapter/1" ? " or bad-request" : ""}, got ${JSON.stringify(r).slice(0, 160)}`);
      },
      late: async () => {
        const r = await wire.call("steps", { items: [itemOf({ from: h0, act: a, points: { late: 1 } })] });
        const kind = isRec(r.error) ? r.error.kind : undefined;
        if (kind === "unsupported" || (kind === "bad-request" && helloProtocol === "spectron-adapter/1")) return;
        throw new Fail(`points late: expected an error reply of kind unsupported${helloProtocol === "spectron-adapter/1" ? " or bad-request" : ""}, got ${JSON.stringify(r).slice(0, 160)}`);
      },
      stall: async () => {
        const r = await wire.call("steps", { items: [itemOf({ from: h0, act: a, points: { stall: 1, hangMs } })] });
        const kind = isRec(r.error) ? r.error.kind : undefined;
        if (kind === "unsupported" || (kind === "bad-request" && helloProtocol === "spectron-adapter/1")) return;
        throw new Fail(`points stall: expected an error reply of kind unsupported${helloProtocol === "spectron-adapter/1" ? " or bad-request" : ""}, got ${JSON.stringify(r).slice(0, 160)}`);
      },
    };
    for (const c of left) await probes[c]();
  });
  add("observation-typing", "every observation is typed: integers within 2^53 - 1 written without a fraction or an exponent, booleans, no null, no string", undefined, async () => {
    let seen = 0;
    const check = (o: unknown, where: string) => {
      if (!isRec(o)) return;
      const value = (v: unknown, at: string) => {
        if (typeof v === "boolean") return;
        if (typeof v === "number") { if (!Number.isSafeInteger(v)) throw new Fail(`${where}: ${at} is ${v}, not an integer within 2^53 - 1`); return; }
        throw new Fail(`${where}: ${at} is ${v === null ? "null (an absent value is left out)" : JSON.stringify(v)}, not an integer or a boolean`);
      };
      if (isRec(o.rows)) for (const [ref, row] of Object.entries(o.rows)) {
        if (!isRec(row) || typeof row.state !== "string" || !isRec(row.fields)) throw new Fail(`${where}: the row ${ref} is not {state, fields}`);
        for (const [f, v] of Object.entries(row.fields)) value(v, `${ref}.${f}`);
      }
      if (Array.isArray(o.outbox)) for (const e of o.outbox) {
        if (!isRec(e) || typeof e.ref !== "string" || typeof e.effect !== "string" || !isRec(e.payload)) throw new Fail(`${where}: an outbox entry is not {ref, effect, payload}`);
        for (const [f, v] of Object.entries(e.payload)) value(v, `outbox ${e.effect}.${f}`);
      }
      seen++;
    };
    const walk = (v: unknown, where: string) => {
      if (Array.isArray(v)) v.forEach((x) => walk(x, where));
      else if (isRec(v)) {
        if ("rows" in v && "outbox" in v) check(v, where);
        if (isRec(v.changes)) { check({ rows: v.changes.rows, outbox: [...(v.changes.outboxAdded as unknown[] ?? []), ...(v.changes.outboxRemoved as unknown[] ?? [])] }, where); }
        for (const x of Object.values(v)) walk(x, where);
      }
    };
    for (const { op, raw } of wire.log) {
      const odd = nonIntegerNumber(raw);
      if (odd !== null) throw new Fail(`${op}: the number ${odd} is written with a fraction or an exponent: integers are written without`);
      walk(JSON.parse(raw), op);
    }
    if (seen === 0) throw new Fail("the session showed no observation");
  });
  add("digest-vectors", "the kit's canonical text and digest reproduce the two test vectors of docs/adapter-protocol.md (the adapter's digests are checked against them)", undefined, async () => { vectors(); }, false);

  // ---- the end of the main session, and the probes that need a process of their own
  add("bye", "bye is answered {ok: true}; the adapter ends within 2 s with status 0", undefined, async () => {
    await wire.ok("bye");
    const { ended, code } = await wire.t.finish(2000);
    if (!ended) throw new Fail("the adapter did not end within 2000 ms of bye and of its input closing");
    if (code !== null && code !== 0) throw new Warn(`the adapter ended with exit status ${code} after bye`);
  });
  const fresh = async (): Promise<Wire> => keepWire(await Wire.start(opt.adapterCmd, opt.channel, timeoutMs));
  const hello = (w: Wire, protocol = "spectron-adapter/1") => w.ok("hello", { protocol, tool: VERSION, program: programSha });
  add("handshake-versions", "hello of spectron-adapter/1.7 is accepted; another major version is `bad-request`; the adapter goes on", undefined, async () => {
    const w = await fresh();
    const r = await hello(w, "spectron-adapter/1.7");
    if (typeof r.protocol !== "string" || !/^spectron-adapter\/1(\.[0-9]+)?$/.test(r.protocol)) throw new Fail(`the reply speaks ${JSON.stringify(r.protocol)}`);
    await w.refused("hello", { protocol: "spectron-adapter/2", tool: VERSION, program: programSha }, "bad-request", "hello of another major version");
    await hello(w);
    await w.ok("bye");
    await w.t.finish(2000);
  }, false);
  add("before-open", "observe, reset, steps, variants, start, resume and abort before open are `bad-request`", undefined, async () => {
    const w = await fresh();
    await hello(w);
    await w.refused("observe", {}, "bad-request", "observe before open");
    await w.refused("reset", {}, "bad-request", "reset before open");
    await w.refused("steps", { items: [] }, "bad-request", "steps before open");
    if (caps.has("variants")) await w.refused("variants", { cmds: [] }, "bad-request", "variants before open");
    const a = tree[0][0];
    await w.refused("start", { run: 1, from: "current", cmd: a.cmd, variant: "", now: a.now, park: 1, hangMs }, "bad-request", "start before open");
    await w.refused("resume", { run: 1 }, "bad-request", "resume before open");
    await w.refused("abort", { run: 1 }, "bad-request", "abort before open");
    await w.ok("open", { adapter: name });
    await w.ok("bye");
    await w.t.finish(2000);
  }, false);
  add("unknown-op", "an op it does not know, and the reserved decide, are `unsupported` and do not end the adapter; unknown request fields are ignored", undefined, async () => {
    const w = await fresh();
    await hello(w);
    await w.refused("frobnicate", {}, "unsupported", "an unknown op");
    await w.refused("decide", { machine: "m" }, "unsupported", "decide");
    await w.ok("open", { adapter: name, future: [1, { two: 3 }] });
    await w.call("reset", { future: true }, { id: 9007199254740991 }).then((r) => { if ("error" in r) throw new Fail(`reset with an unknown field: ${JSON.stringify(r.error)}`); });
    await w.ok("bye");
    await w.t.finish(2000);
  }, false);
  add("unreadable-line", "a line it cannot read as a request is answered with an error reply with id null, and the adapter goes on", undefined, async () => {
    const w = await fresh();
    await hello(w);
    for (const line of ["{this is not json", `{"op":"observe"}`, "[1,2]"]) {
      await w.raw(line, "an unreadable line");
      const r = await w.read("an unreadable line", timeoutMs).catch((e) => { throw e instanceof Lost ? new Fail(`${line}: ${e.message}`) : e; });
      if (!isRec(r.error) || r.id !== null || r.error.kind !== "bad-request") throw new Fail(`${line}: answered ${JSON.stringify(r).slice(0, 140)}, expected {id: null, error: {kind: "bad-request", message}}`);
    }
    await w.ok("open", { adapter: name });
    await w.ok("bye");
    await w.t.finish(2000);
  }, false);
  add("input-closed", "when its input closes without bye the adapter ends within 2 s", undefined, async () => {
    const w = await fresh();
    await hello(w);
    const { ended } = await w.t.finish(2000);
    if (!ended) throw new Fail("the adapter did not end within 2000 ms of its input closing");
  }, false);
  add("parent-watch", "when the process that started it ends, the adapter ends within 3 s, even while the pipes stay open", undefined, async () => {
    const dir = Deno.makeTempDirSync({ prefix: "spectron-kit-" });
    try {
      const quoted = splitCommand(opt.adapterCmd).map((a) => `'${a.replaceAll("'", `'\\''`)}'`).join(" ");
      // sh stands in for the tool, so it names itself as the adapter's parent (the tool does the same with its own pid); else the adapter would watch this kit's pid, which stays alive
      const script = `${ENV_PARENT}=$$; export ${ENV_PARENT}; ${quoted} & echo $! > '${dir}/pid'; wait`;
      if (opt.channel === "stdio") throw new Na("on stdio the adapter ends with its input: the check is for the pipes channel");
      const w = keepWire(await Wire.start("sh", opt.channel, timeoutMs, () => ["sh", "-c", script]));
      await hello(w);
      const pid = Number(Deno.readTextFileSync(`${dir}/pid`).trim());
      const alive = () => new Deno.Command("kill", { args: ["-0", String(pid)], stdout: "null", stderr: "null" }).outputSync().success;
      if (!alive()) throw new Fail("the adapter was not running when its parent was ended");
      try { Deno.kill(w.t.pid, "SIGKILL"); } catch { /* ended */ }
      const until = Date.now() + 3000;
      while (alive() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      if (alive()) { try { Deno.kill(pid, "SIGKILL"); } catch { /* gone */ } throw new Fail(`the adapter (pid ${pid}) was still running 3 s after the process that started it was killed`); }
    } finally {
      try { Deno.removeSync(dir, { recursive: true }); } catch { /* gone */ }
    }
  }, false);
  add("bye-held", "bye with a run held gives the run up and ends the adapter within 2 s", ["points", "pause"], async () => {
    const w = await fresh();
    await hello(w);
    await w.ok("open", { adapter: name });
    const r = await w.ok("reset");
    const h = r.snap as number;
    // the commands that make a call need their own start: the same path as the discovery
    const c = callsFrom as { from: number; act: Act; calls: Rec[] } | null;
    if (c === null) throw noCalls();
    const path = tree.find((p) => JSON.stringify(p[p.length - 1].cmd) === JSON.stringify(c.act.cmd))!;
    let from = h;
    for (const a of path.slice(0, -1)) {
      const res = await w.ok("steps", { items: [itemOf({ from, act: a, keep: true })] });
      from = ((res.results as Rec[])[0]).snap as number;
    }
    const s = await w.call("start", startOf(1, { from, act: c.act }, 1));
    if (s.parked === undefined) throw new Fail(`start: ${JSON.stringify(s).slice(0, 140)}`);
    await w.ok("bye");
    const { ended } = await w.t.finish(2000);
    if (!ended) throw new Fail("the adapter did not end within 2000 ms of bye with a run held");
  }, false);

  // ---- the failing test of a path (capability `test`, protocol 1.3)
  // The scenario the kit asks for is built of what the session already saw: the commands, their real inputs, and the worlds the adapter itself observed (the kit does not judge
  // them, and never runs the code). One scenario of each kind the row can export.
  const seqScenario = (expected: Observed): Rec => ({
    kind: "seq", title: "the kit's path", found: "the kit does not judge", program: { path: "spec.json", sha256: programSha }, exclude: {},
    steps: [{ cmd: tree[0][0].cmd, variant: variantOf.get(JSON.stringify(tree[0][0].cmd)) ?? "", now: tree[0][0].now, reply: "applied", text: "one command" }], world: expected,
  });
  const faultScenario = (expected: Observed, before: Observed): Rec => ({
    kind: "fault", title: "the kit's path", found: "the kit does not judge", program: { path: "spec.json", sha256: programSha }, exclude: {},
    steps: [], fault: {
      cmd: (callsFrom as { act: Act }).act.cmd, variant: variantOf.get(JSON.stringify((callsFrom as { act: Act }).act.cmd)) ?? "", now: (callsFrom as { act: Act }).act.now, text: "one command",
      how: "fail", label: ((callsFrom as { calls: Rec[] }).calls[0]).label as string, occurrence: 1, call: 1, rule: "unchanged", spec: { reply: "refused", world: expected }, before,
    },
  });
  const interScenario = (expected: Observed): Rec => ({
    kind: "inter", title: "the kit's path", found: "the kit does not judge", program: { path: "spec.json", sha256: programSha }, exclude: {},
    steps: [], pair: {
      a: { cmd: (callsFrom as { act: Act }).act.cmd, variant: variantOf.get(JSON.stringify((callsFrom as { act: Act }).act.cmd)) ?? "", text: "one command", mayAbort: false },
      b: { cmd: another!.act.cmd, variant: variantOf.get(JSON.stringify(another!.act.cmd)) ?? "", text: "another command", mayAbort: false },
      now: (callsFrom as { act: Act }).act.now, park: 1, label: ((callsFrom as { calls: Rec[] }).calls[0]).label as string, causal: false, hangMs, outcomes: [],
    },
  });
  const asked = async (w: Wire, scenario: Rec): Promise<Rec> => {
    const r = await w.ok("test", { adapter: name, mutant: null, scenario });
    const t = r.test;
    if (!isRec(t) || typeof t.file !== "string" || typeof t.text !== "string") throw new Fail(`test: the reply's test is not {file, text}: ${JSON.stringify(r).slice(0, 160)}`);
    if (!TEST_FILE.test(t.file)) throw new Fail(`test: the file ${JSON.stringify(t.file)} is not a name (letters, digits, "_", "." and "-", 128 characters at most, never starting with a "-")`);
    if (t.text === "") throw new Fail("test: the text is empty");
    return t;
  };
  add("test", "test: a test of each kind it exports, the same text each time, a file name that is a name; an unknown kind is unsupported", ["test"], async () => {
    await discover();
    if (callsFrom === null) throw noCalls();
    const c = callsFrom as { from: number; act: Act; calls: Rec[]; world: Observed };
    // a session of its own (the checks before it ended the shared one): one command of the program, run and kept, the path a seq test runs, and the world the adapter says it left
    const w = await fresh();
    await hello(w);
    await w.ok("open", { adapter: name });
    const h = (await w.ok("reset")).snap as number;
    const [res] = await steps(w, [{ from: h, act: tree[0][0], keep: true }]);
    const askedKinds: string[] = [];
    for (const [kind, scenario] of [
      ["seq", seqScenario(world(res.observe, "the scenario"))],
      ...(caps.has("fault") ? [["fault", faultScenario(world(res.observe, "the scenario"), c.world)]] : []),
      ...(caps.has("pause") && another !== null ? [["inter", interScenario(c.world)]] : []),
    ] as [string, Rec][]) {
      const first = await asked(w, scenario);
      const again = await asked(w, scenario);
      if (first.text !== again.text || first.file !== again.file) throw new Fail(`${kind}: the same scenario was asked twice, and the adapter gave ${JSON.stringify(first.text).slice(0, 80)} and then ${JSON.stringify(again.text).slice(0, 80)}: a test is the same each time`);
      askedKinds.push(kind);
    }
    await w.refused("test", { adapter: name, mutant: null, scenario: { kind: "no-such-kind", steps: [] } }, "unsupported", "test of an unknown kind");
    await w.refused("test", { adapter: `${name}-no-such-adapter`, mutant: null, scenario: seqScenario(c.world) }, "not-found", "test of an unknown adapter");
    await w.ok("bye");
    okNote = ` (${askedKinds.join(", ")})`;
  });

  // ---- run
  // --only names checks by id: one the kit does not have is refused (a misspelt id would otherwise pass for nothing), and the session the others stand on always runs
  const ids = new Set(checks.map((c) => c.id));
  const unknown = opt.only.filter((id) => !ids.has(id));
  if (unknown.length > 0) throw new AdapterError(`--only names ${unknown.join(", ")}, which ${unknown.length === 1 ? "is not a check" : "are not checks"} of the kit; the checks are ${[...ids].join(", ")}`);
  const chosen = new Set([...ALWAYS, ...opt.only]);
  try {
    wire = await Wire.start(opt.adapterCmd, opt.channel, timeoutMs);
  } catch (e) {
    throw new AdapterError(`cannot start the adapter: ${e instanceof Error ? e.message : e}`);
  }
  wires.push(wire);
  await say(`adapter-test: ${opt.adapterCmd}  (channel ${opt.channel}; program ${opt.programName}; spectron ${VERSION})`);
  let lostAt: string | null = null;
  let exit = 0;
  try {
    for (const ch of checks) {
      if (!all && !chosen.has(ch.id)) continue;
      if (ch.main && lostAt !== null) { await emit({ id: ch.id, status: "FAIL", text: `${ch.what}: not run, the session with the adapter ended at ${lostAt}` }); continue; }
      try {
        if (ch.needs) for (const n of ch.needs) needs(n);
        okNote = "";
        await ch.run();
        await emit({ id: ch.id, status: "ok", text: ch.what + okNote });
      } catch (e) {
        if (e instanceof Na) await emit({ id: ch.id, status: "n/a", text: `${ch.what} (${e.message})` });
        else if (e instanceof Warn) await emit({ id: ch.id, status: "warn", text: `${ch.what}: ${e.message}` });
        else if (e instanceof Fail) {
          if (ch.id === "hello") lostAt = "hello";
          await emit({ id: ch.id, status: "FAIL", text: `${ch.what}: ${e.message}` });
        }
        else if (e instanceof Lost) {
          if (ch.main) lostAt = ch.id;
          await emit({ id: ch.id, status: "FAIL", text: `${ch.what}: ${e.message}` });
        } else if (e instanceof AdapterError) {
          await emit({ id: ch.id, status: "FAIL", text: `${ch.what}: ${e.message}` });
        } else await emit({ id: ch.id, status: "FAIL", text: `${ch.what}: the kit could not go on (${e instanceof Error ? e.message : e}); an earlier check failed, or the adapter's answer is not what the kit expects` });
      }
    }
  } finally {
    for (const w of wires) await w.end();
  }
  if (tally.FAIL > 0) exit = 1;
  await say(`${tally.ok} ok, ${tally.FAIL} failed, ${tally["n/a"]} not applicable, ${tally.warn} warnings`);
  // a session in which every check was n/a checked nothing: that is not a pass
  if (tally.ok + tally.FAIL + tally.warn === 0) { await say("no check ran: the kit checked nothing"); exit = 2; }
  await say("what this kit cannot establish:");
  for (const c of CANNOT) await say(`  - ${c}`);
  return exit;
}

