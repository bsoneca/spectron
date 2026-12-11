// A scripted adapter for the tool's unit cases: the protocol `spectron-adapter/1` served by the specification's own kernel, as the code under test, with the defects and the
// misbehaviours a case asks for. It does what a real adapter never does: speak the wrong version, lack a capability, write garbage, answer another request, die, hang, lie
// about a failed call. Each lie is a mode, and each mode has a data case in ts/tests/cases/replay.json that says what the tool must make of it.
//
//   deno run ts/tests/fake_adapter.ts <program.json> [--name <adapter>] [--tag <t>] [--mode <m>,<m>] [--calls a,b] [--fault clean|partial|lie]
//                                     [--refuse <event>] [--abort <event>] [--crash <event>] [--variants a,b] [--variant-refuse <v>] [--caps a,b,c]
//                                     [--max-items n] [--item-timeout ms] [--slow-item ms] [--call-first] [--lost-update] [--early-effects] [--no-pause label,label]
//
// Where it talks: on the two named pipes the tool hands it (SPECTRON_ADAPTER_REQUESTS, SPECTRON_ADAPTER_REPLIES), else on its stdin and stdout.
//
// The code is the specification: it conforms, unless a defect is asked for.
//  --calls a,b        each command the code takes makes these outside calls first (labels), in this order
//  --fault ...        what a failed outside call leaves: `clean` (nothing changed, reply crashed), `partial` (the command took effect, reply crashed), `lie` (nothing changed, reply applied)
//  --abort-held       the give-up of --abort happens only while another command is held at an outside call (a writer that loses a race)
//  --refuse e         the code never takes event e (it replies refused)       --abort e   the code gives up on event e (aborted)      --crash e   it crashes (crashed)
//  --call-first       the code makes its outside calls before it decides whether the command applies (a refused command makes them too)
//  --variants a,b     a command that sends an event has these real inputs      --variant-refuse v   the input v is the one the code refuses
//  --lost-update      a command held at an outside call (capability pause) writes at its resume what it computed at its start, over what the command that ran beside it left
//  --early-effects    a command's effect is written when it makes its first outside call, so a command held before its second call has it written already (and a world observed
//                     before that call shows it)
//  --no-pause l,l     the outside calls with these labels cannot be held before (a runtime that cannot stop a thread there): the dry run says `pausable: false`
//  --caps a,b         the capabilities declared (default: snapshot points fault fingerprint batch variants)
//  --max-items n      the most items the adapter says it takes in one steps    --item-timeout ms   the time it says an item takes      --slow-item ms   what an item really takes
//  --mode m,m         how it misbehaves; the default is none:
//    handshake:  bad-version, not-protocol, truncated-hello, junk-before, other-name, bad-program-echo, minor (speaks 1.2), extras (unknown fields, capabilities, error kinds), sources
//    framing:    garbage, truncated, wrong-id, no-id (a JSON log line, no id), log-stdout (log lines on stdout before each reply), bad-utf8, huge-line, noisy-stderr
//    process:    die, hang, slow-exit, no-bye-reply
//    answers:    error-reply, bad-kind, short-results, flaky (observe disagrees with reset), shuffle (rows and fields in another order), reverse-outbox, same-snap (one handle for all)
//    values:     null-field, string-value, float-value, string-payload
//    start:      bad-initial (the code starts from a world that is not the specification's)
//    pause:      park-ran-call (says it holds A before the call and has made it), wrong-point (holds it before another call), b-before-park (says it holds A, and does not run it
//                until B is over), resume-unasked (runs A to its end at once and says it holds it), same-observation (the end world it reports is the midpoint's), never-park
//                (A finishes before the call and it says so), deadlock (B blocks on what A holds: hung), deadlock-silent (the same, and it never answers)
//    faults:     fewer-calls (a failed call is not reached), skip-on-fail (never runs the command, claims the call failed, reports no calls), skip-on-fail-faithful (the same, and
//                reports the dry run's first k calls), wrong-calls (a failed run reports other calls)
// `--tag` is only a word on the command line, so that a test can look for the process (pgrep -f) and prove none is left.
import { Kernel, worldKey } from "../kernel.ts";
import type { Cmd, World } from "../kernel.ts";
import { loadProgram } from "../program.ts";
import type { V } from "../fmt.ts";

const args = Deno.args;
const program = loadProgram(args[0]);
const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const list = (name: string): string[] => (opt(name) ?? "").split(",").filter((x) => x !== "");
const modes = new Set(list("--mode"));
const mode = (m: string) => modes.has(m);
const name = opt("--name") ?? "fake";
const calls = list("--calls");
const fault = opt("--fault") ?? "clean";
const variants = list("--variants");
const caps = opt("--caps") !== undefined ? list("--caps") : ["snapshot", "points", "fault", "fingerprint", "batch", "variants"];
const kernel = new Kernel(program);

let world: World = kernel.initialWorld();
const snaps = new Map<number, World>();
let nextSnap = 1;
let observes = 0;
let stepsSeen = 0;
/** The command held at an outside call: the world before it ran, the world after (what it computed), its reply and what it is. */
let held: { run: number; cmd: Cmd; variant: string; base: World; end: World; reply: Reply; k: number } | null = null;
const noPause = new Set(list("--no-pause"));

// ---- the channel

const requestsPath = Deno.env.get("SPECTRON_ADAPTER_REQUESTS");
const repliesPath = Deno.env.get("SPECTRON_ADAPTER_REPLIES");
const input: ReadableStream<Uint8Array> = requestsPath !== undefined ? Deno.openSync(requestsPath, { read: true }).readable : Deno.stdin.readable;
const output: { writeSync(p: Uint8Array): number } = repliesPath !== undefined ? Deno.openSync(repliesPath, { write: true }) : Deno.stdout;
const enc = new TextEncoder();
const write = (bytes: Uint8Array) => { for (let off = 0; off < bytes.length;) off += output.writeSync(bytes.subarray(off)); };
const say = (o: unknown) => write(enc.encode((typeof o === "string" ? o : JSON.stringify(o)) + "\n"));
/** A line a program that logs on its stdout writes (it is the protocol's channel only with --adapter-channel stdio). */
const log = (line: string) => Deno.stdout.writeSync(enc.encode(line + "\n"));

// ---- the code

function cmdOf(j: Record<string, Record<string, unknown>> & { advance?: number }): Cmd {
  const m = (o: unknown) => new Map(Object.entries((o ?? {}) as Record<string, V>));
  if (j.create) return { k: "create", machine: j.create.machine as string, key: j.create.key as number, input: m(j.create.input), state: (j.create.state as string) ?? null };
  if (j.send) return { k: "send", machine: j.send.machine as string, key: j.send.key as number, event: j.send.event as string, payload: m(j.send.payload) };
  if (j.env) return { k: "env", machine: j.env.machine as string, key: j.env.key as number, event: j.env.event as string };
  return { k: "advance", to: j.advance as number };
}

function observe() {
  const present = (m: Map<string, V>): [string, V][] => [...m].filter(([, v]) => v !== null) as [string, V][];
  const order = <T>(a: T[]): T[] => (mode("shuffle") ? [...a].reverse() : a);
  const rows: Record<string, unknown> = {};
  for (const [ref, row] of order([...world.rows])) {
    const fields: Record<string, unknown> = Object.fromEntries(order(present(row.fields)));
    if (mode("null-field") && Object.keys(fields).length > 0) fields[Object.keys(fields)[0]] = null;
    if (mode("string-value") && Object.keys(fields).length > 0) fields[Object.keys(fields)[0]] = String(Object.values(fields)[0]);
    if (mode("float-value") && Object.keys(fields).length > 0) fields[Object.keys(fields)[0]] = 1.5;
    rows[ref.name] = { state: row.state, fields };
  }
  if (mode("bad-initial") && world.rows.size === 0) rows["m/9"] = { state: "ghost", fields: {} };
  const outbox = world.outbox.map((x) => {
    const payload: Record<string, unknown> = Object.fromEntries(present(x.payload));
    if (mode("string-payload")) for (const k of Object.keys(payload)) payload[k] = String(payload[k]);
    return { ref: x.ref.name, effect: x.effect, payload };
  });
  const o = { rows, outbox: mode("reverse-outbox") ? outbox.reverse() : outbox };
  if (mode("flaky") && ++observes > 1) (o.rows as Record<string, unknown>)["m/99"] = { state: "ghost", fields: {} };
  return o;
}

type Reply = { kind: string; why?: string };

/** What the code shows when it is in the world `w`. */
function observeWorld(w: World) {
  const saved = world;
  world = w;
  try { return observe(); } finally { world = saved; }
}

/** Runs one command from the state the code is in; `failAt` is the outside call (1-based) that fails before it reaches the outside, 0 for none. */
function apply(cmd: Cmd, variant: string, record: string[] | null, failAt: number): { reply: Reply; injected?: string } {
  const event = cmd.k === "send" || cmd.k === "env" ? cmd.event : null;
  if (event !== null) {
    if (opt("--crash") === event) return { reply: { kind: "crashed", why: `the code crashed on ${event}` } };
    if (opt("--abort") === event && (!args.includes("--abort-held") || held !== null)) return { reply: { kind: "aborted", why: `the code gave up on ${event}` } };
    if (opt("--refuse") === event) return { reply: { kind: "refused", why: `the code never takes ${event}` } };
  }
  if (variant !== "" && opt("--variant-refuse") === variant) return { reply: { kind: "refused", why: `the code refuses the input ${variant}` } };
  const out = kernel.commit(world, cmd);
  if (!out.applied && !args.includes("--call-first")) return { reply: { kind: "refused", why: out.reason } };
  for (let i = 0; i < calls.length; i++) {
    record?.push(calls[i]);
    if (failAt === i + 1 && !mode("fewer-calls")) {
      if (fault === "partial") { world = out.world; return { reply: { kind: "crashed", why: `${calls[i]} failed after the command took effect` }, injected: calls[i] }; }
      if (fault === "lie") return { reply: { kind: "applied" }, injected: calls[i] };
      return { reply: { kind: "crashed", why: `${calls[i]} did not answer` }, injected: calls[i] };
    }
  }
  if (!out.applied) return { reply: { kind: "refused", why: out.reason } };
  world = out.world;
  return { reply: { kind: "applied" } };
}

// ---- the messages

function hello(id: number, req: Record<string, unknown>) {
  if (mode("junk-before")) say("starting up...");
  if (mode("bad-version")) return say({ id, protocol: "spectron-adapter/2", adapters: {} });
  if (mode("not-protocol")) return say({ id, protocol: "http/1.1", adapters: {} });
  if (mode("truncated-hello")) return say(`{"id":${id},"protocol":"spectron-adapter/1","adapters":{"fake":{"capab`);
  const entry: Record<string, unknown> = { capabilities: mode("extras") ? [...caps, "teleport"] : caps, mutants: ["m1"] };
  if (opt("--max-items")) entry.maxItems = Number(opt("--max-items"));
  if (opt("--item-timeout")) entry.itemTimeoutMs = Number(opt("--item-timeout"));
  if (mode("sources")) entry.sources = { "fake_adapter.ts": "a".repeat(64), "kernel.ts": "b".repeat(64) };
  const reply: Record<string, unknown> = {
    id, protocol: mode("minor") ? "spectron-adapter/1.2" : "spectron-adapter/1", implementation: "fake-adapter 1.0",
    adapters: { [mode("other-name") ? "something-else" : name]: entry }, program: mode("bad-program-echo") ? "f".repeat(64) : req.program,
  };
  if (mode("extras")) { reply.futureField = { anything: [1, 2, 3] }; reply.tool = "echo"; }
  say(reply);
}

function steps(id: number, req: { items: Record<string, unknown>[]; release?: number[] }) {
  stepsSeen++;
  if (held !== null && mode("deadlock-silent")) return; // B waits for a lock A holds, and nobody says so
  if (held !== null && mode("deadlock")) { held = null; return say({ id, hung: { who: "B", afterMs: 40, leaked: false } }); }
  if (mode("garbage") && stepsSeen === 1) return say("this is not a protocol line");
  if (mode("bad-utf8") && stepsSeen === 1) return write(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d, 0x0a]));
  if (mode("huge-line") && stepsSeen === 1) { const chunk = enc.encode("x".repeat(1 << 20)); write(enc.encode('{"id":' + id + ',"results":[],"pad":"')); for (let i = 0; i < 65; i++) write(chunk); return write(enc.encode('"}\n')); }
  if (mode("die") && stepsSeen === 1) { console.error("fatal: the fake adapter died on purpose"); Deno.exit(3); }
  if (mode("hang") && stepsSeen === 1) return; // never answers
  if (mode("noisy-stderr")) for (let i = 0; i < 3000; i++) console.error(`log line ${i}: ${"x".repeat(200)}`);
  if (mode("log-stdout")) log(`{"level":"info","msg":"handling steps ${stepsSeen}"}`);
  if (mode("no-id") && stepsSeen === 1) return say({ level: "info", msg: "handling steps" });
  if (mode("error-reply")) return say({ id, error: { kind: mode("extras") ? "weird-kind" : "internal", message: "boom" } });
  if (mode("truncated") && stepsSeen === 1) return say(`{"id":${id},"results":[{"reply":{"kind":"appl`);
  if (mode("wrong-id")) return say({ id: id + 1, results: [] });
  const results: unknown[] = [];
  for (const item of req.items) {
    if (opt("--slow-item")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(opt("--slow-item")));
    const cmd = cmdOf(item.cmd as never);
    const from = item.from;
    if (from !== "current") world = snaps.get(from as number) ?? (() => { throw new Error(`no snapshot ${from}`); })();
    const before = world;
    const points = item.points as "none" | "record" | { fail: number };
    const record: string[] | null = points === "none" ? null : [];
    let r: { reply: Reply; injected?: string };
    if (typeof points === "object" && (mode("skip-on-fail") || mode("skip-on-fail-faithful"))) {
      // never runs the command: claims the k-th call failed, says crashed, leaves the world as it was
      if (mode("skip-on-fail-faithful")) record!.push(...calls.slice(0, points.fail));
      r = { reply: { kind: "crashed", why: "port failed" }, injected: calls[points.fail - 1] };
    } else {
      r = apply(cmd, (item.variant as string) ?? "", record, typeof points === "object" ? points.fail : 0);
      if (typeof points === "object" && mode("wrong-calls") && r.injected !== undefined) { record!.length = 0; record!.push("Other.call"); }
    }
    const res: Record<string, unknown> = { reply: mode("bad-kind") ? { kind: "maybe" } : mode("extras") ? { ...r.reply, note: "extra" } : r.reply };
    if (record !== null) {
      res.calls = record.map((label, i) => {
        const c: Record<string, unknown> = { label };
        if (item.observeCalls === true) c.observe = observeWorld(args.includes("--early-effects") && i >= 1 ? world : before);
        if (noPause.has(label)) c.pausable = false;
        return c;
      });
    }
    if (r.injected !== undefined) res.injected = r.injected;
    if (item.observe !== false) res.observe = observe();
    if (item.fingerprint === true) res.fingerprint = worldKey(program, world);
    if (item.keep === true) {
      if (mode("same-snap")) { snaps.set(1, world); res.snap = 1; } else { snaps.set(nextSnap, world); res.snap = nextSnap++; }
    }
    if (mode("extras")) res.extra = { nested: true };
    results.push(res);
  }
  for (const h of req.release ?? []) snaps.delete(h);
  if (mode("short-results")) results.pop();
  say({ id, results });
}

// ---- a command held at an outside call

function start(id: number, req: { run: number; from: unknown; cmd: never; variant?: string; park: number }) {
  if (held !== null) return say({ id, error: { kind: "bad-request", message: "a run is held" } });
  if (req.from !== "current") world = snaps.get(req.from as number) ?? (() => { throw new Error(`no snapshot ${req.from}`); })();
  const base = world;
  const record: string[] = [];
  const cmd = cmdOf(req.cmd);
  const variant = req.variant ?? "";
  const { reply } = apply(cmd, variant, record, 0);
  const end = world;
  if (mode("never-park") || record.length < req.park) return say({ id, run: req.run, finished: { reply, calls: mode("never-park") ? 0 : record.length } });
  const early = args.includes("--early-effects") && req.park >= 2;
  held = { run: req.run, cmd, variant, base, end, reply, k: req.park };
  // what is written while the command is held: nothing, but with early effects its effect; a lie writes more
  if (early || mode("park-ran-call") || mode("resume-unasked")) world = end; else world = base;
  const shown = mode("park-ran-call") ? end : mode("resume-unasked") || mode("b-before-park") ? (early ? end : base) : world;
  if (mode("b-before-park")) world = base;
  const label = record[mode("wrong-point") ? req.park % record.length : req.park - 1];
  say({ id, run: req.run, parked: { label, call: req.park }, observe: observeWorld(shown) });
}

function resume(id: number, req: { run: number; observe?: boolean; fingerprint?: boolean; keep?: boolean }) {
  const h = held;
  if (h === null) return say({ id, error: { kind: "not-found", message: "no run is held" } });
  held = null;
  const mid = world;
  let reply = h.reply;
  const early = args.includes("--early-effects") && h.k >= 2;
  if (mode("resume-unasked") || mode("park-ran-call") || (early && !mode("b-before-park"))) { /* it has run already */ }
  else if (args.includes("--lost-update")) {
    // what it computed at its start is written over what is there now: its rows, and its effects
    const rows = new Map(world.rows);
    for (const [ref, row] of h.end.rows) if (h.base.rows.get(ref) !== row) rows.set(ref, row);
    world = { ...world, rows, outbox: [...world.outbox, ...h.end.outbox.slice(h.base.outbox.length)] };
  } else reply = apply(h.cmd, h.variant, null, 0).reply;
  const res: Record<string, unknown> = { reply };
  if (req.observe !== false) res.observe = observeWorld(mode("same-observation") ? mid : world);
  if (req.fingerprint === true) res.fingerprint = worldKey(program, world);
  if (req.keep === true) { snaps.set(nextSnap, world); res.snap = nextSnap++; }
  say({ id, run: req.run, finished: res });
}

async function serve() {
  const decoder = new TextDecoder();
  let carry = "";
  for await (const chunk of input) {
    carry += decoder.decode(chunk, { stream: true });
    for (;;) {
      const i = carry.indexOf("\n");
      if (i < 0) break;
      const line = carry.slice(0, i);
      carry = carry.slice(i + 1);
      if (line.trim() === "") continue;
      const req = JSON.parse(line);
      const id = req.id as number;
      switch (req.op) {
        case "hello": hello(id, req); break;
        case "open": say({ id, ok: true }); break;
        case "variants": say({ id, variants: req.cmds.map((c: { send?: unknown }) => (c.send && variants.length ? ["", ...variants] : [""])) }); break;
        case "reset": {
          world = kernel.initialWorld();
          snaps.set(nextSnap, world);
          say({ id, snap: nextSnap++, fingerprint: worldKey(program, world), observe: observe() });
          break;
        }
        case "observe": say({ id, observe: observe() }); break;
        case "steps": steps(id, req); break;
        case "start": start(id, req); break;
        case "resume": resume(id, req); break;
        case "abort": if (held !== null) { world = held.base; held = null; } say({ id, ok: true }); break;
        case "release": for (const h of req.snaps) snaps.delete(h); say({ id, ok: true }); break;
        case "bye":
          if (!mode("no-bye-reply")) say({ id, ok: true });
          if (mode("slow-exit")) { setInterval(() => {}, 1000); await new Promise(() => {}); }
          Deno.exit(0);
          break;
        default: say({ id, error: { kind: "unsupported", message: `unknown op ${req.op}` } });
      }
    }
  }
}
await serve();
