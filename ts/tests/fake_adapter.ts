// A scripted adapter for the tool's unit cases: the protocol `spectron-adapter/1` (1.1 when it declares `lose`, `late` or `stall`) served by the specification's own kernel, as the code under test, with the defects and the
// misbehaviours a case asks for. It does what a real adapter never does: speak the wrong version, lack a capability, write garbage, answer another request, die, hang, lie
// about a failed call. Each lie is a mode, and each mode has a data case in ts/tests/cases/replay.json that says what the tool must make of it.
//
//   deno run ts/tests/fake_adapter.ts <program.json> [--name <adapter>] [--tag <t>] [--mode <m>,<m>] [--calls a,b] [--fault clean|partial|lie]
//                                     [--refuse <event>] [--abort <event>] [--crash <event>] [--variants a,b] [--variant-refuse <v>] [--caps a,b,c]
//                                     [--max-items n] [--item-timeout ms] [--slow-item ms] [--call-first] [--lost-update] [--early-effects] [--no-pause label,label]
//                                     [--lock] [--abort-log <file>] [--lax-caps] [--resend] [--reconcile] [--no-deadline] [--abandon] [--stall-retries] [--stall-fault clean|partial|lie]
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
//  --lock             a held command holds a lock the command that runs beside it needs: B is `blocked` while A is held, A is resumed, and B ends after it (the order A;B)
//  --lax-caps         answers the ops of a capability it does not declare (a conforming adapter says `unsupported`)
//  --resend           the provider the calls go to keeps no memory of what it was sent: after a lost answer (`{lose:k}`) the retry makes the effect again (the defect a lost answer finds)
//  --reconcile        a code that, after a call timed out, looks at the provider: a lost answer (`{lose:k}`) shows it the effect, so it finishes (reply applied, the effect once, nothing
//                     left for a retry to repeat); a late call (`{late:k}`) shows it nothing yet, so it gives up as it does for a failure and the effect lands after it
//  --no-deadline      the code sets no deadline on its outside calls: a stalled call (`{stall:k,hangMs:t}`) is waited for the whole of hangMs, and the run is hung
//  --stall-retries    the code's deadline cancels the stalled call and makes it again, and that call succeeds: the reply is applied, the command took effect (stall `cancelled`)
//  --abandon          the code's deadline gives the stalled call up without cancelling it: the outside ends it after the command (stall `abandoned`)
//  --stall-fault ...  what the code's own deadline leaves when it gives a stalled call up: `clean`, `partial` or `lie`, as --fault does for a failed call (default: --fault)
//  --abort-log f      each `abort` received is written to the file f (a case proves the tool sent it)
//  --caps a,b         the capabilities declared (default: snapshot points fault fingerprint batch variants); `sites` and `lines` declare the code file fake/code.ts: the k-th call of a command is
//                     made at line k of it, in the function named by its label's port, and a command ran the lines 1 to its calls + 1 of it
//  --max-items n      the most items the adapter says it takes in one steps    --item-timeout ms   the time it says an item takes      --slow-item ms   what an item really takes
//  --slow-hello ms    how long it takes to answer hello (a start-up that is slow)
//  --mode m,m         how it misbehaves; the default is none:
//    handshake:  bad-version, not-protocol, truncated-hello, junk-before, other-name, bad-program-echo, minor (speaks 1.2), extras (unknown fields, capabilities, error kinds), sources
//    framing:    garbage, truncated, wrong-id, no-id (a JSON log line, no id), log-stdout (log lines on stdout before each reply), bad-utf8, huge-line, noisy-stderr
//    process:    die, hang, slow-exit, no-bye-reply
//    answers:    error-reply, bad-kind, short-results, flaky (observe disagrees with reset), shuffle (rows and fields in another order), reverse-outbox, same-snap (one handle for all)
//    values:     null-field, string-value, float-value, string-payload
//    start:      bad-initial (the code starts from a world that is not the specification's)
//    pause:      park-ran-call (says it holds A before the call and has made it), wrong-point (holds it before another call), b-before-park (says it holds A, and does not run it
//                until B is over), resume-unasked (runs A to its end at once and says it holds it), same-observation (the end world it reports is the midpoint's), never-park
//                (A finishes before the call and it says so), deadlock (with --lock: A and B wait for each other, so after A is resumed A is hung), b-never-ends (with --lock: B is
//                blocked and still is after A ended: hung B), kept-running (with --lock: the hung reply says a thread was leaked), deadlock-silent (B never answers),
//                start-hung (start replies hung, with its run), start-hung-no-run (the same without the run), resume-wrong-label (the calls after resume begin with another call),
//                noise-held (the world a held run shows differs from the dry run's in the field id), resume-stale-world (the world before the first call after resume is the world before B ran), no-abort-echo (abort's reply names no run)
//    code:       bad-site (a call's site names a file the adapter did not declare in code), bad-lines (the ranges of lines are not merged), lines-unattributed (resume leaves the lines out of `finished` and `b`: a part the adapter could not tell from the other command's)
//    test:       bad-test-file (the test it names is not a name: "../x")
//    changes:    wrong-changes (with the capability `changes`: the outbox entries added are left out of the changes, and the rows are right), wrong-digest (the digest is of another world)
//    lose:       lose-skip-call (on {lose:k} it behaves as a failure before the call: the effect never lands), lose-twice (the lost call's effect lands twice)
//    late:       late-skip-call (on {late:k} the call is never made after the command: the effect never lands), late-twice (the late call's effect lands twice)
//    stall:      stall-returns (the stalled call is answered: the command completes as without a failure, and says cancelled), stall-no-field (the result has no stall), stall-leaked
//                (hung, with leaked true), stall-early-hung (hung at once, without waiting hangMs), stall-never-ends (a request with a stalled item is never answered)
//    faults:     fewer-calls (a failed call is not reached), skip-on-fail (never runs the command, claims the call failed, reports no calls), skip-on-fail-faithful (the same, and
//                reports the dry run's first k calls), wrong-calls (a failed run reports other calls)
// A lost answer (`{lose:k}`, capability `lose`): the k-th call is made and its effect lands (the outbox entries the command adds), then the code sees it fail (reply crashed,
// injected the call), and the world is the rows before the command with the outbox after it. The provider remembers what landed (`landed`, cleared whenever an item restores
// a handle): a later command does not add again an entry it holds, it consumes it, so a retry leaves the effect once. With --resend it has no memory and adds it again.
// A late effect (`{late:k}`, capability `late`): the k-th call times out before it takes effect (reply crashed, injected the call), the command ends, and then the call is made:
// its effect lands (the outbox entries the command would add), kept by the provider as for a lost answer, so a retry leaves the effect once. With --resend it is made again.
// A stalled call (`{stall:k,hangMs:t}`, capability `stall`): the k-th call never answers. The code gives it up by a deadline of its own (reply as for a failure of --stall-fault, injected the call,
// stall `cancelled`, or `abandoned` with --abandon); with --no-deadline it waits hangMs, and the stall is `hung`.
// `--tag` is only a word on the command line, so that a test can look for the process (pgrep -f) and prove none is left.
import { Kernel, worldKey } from "../kernel.ts";
import type { Cmd, World } from "../kernel.ts";
import { loadProgram } from "../program.ts";
import type { V } from "../fmt.ts";
import { jsonCompact } from "../fmt.ts";
import { canonText, digestOf, outLine } from "../canon.ts";
import type { Observed } from "../canon.ts";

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
const CODE = "fake/code.ts";
const hasCode = caps.includes("sites") || caps.includes("lines");
/** The lines a command ran, with `n` outside calls: 1 to n + 1 of the one code file. */
const linesFor = (n: number) => ({ [CODE]: mode("bad-lines") ? [[3, 4], [4, 6]] : [[1, n + 1]] });

let world: World = kernel.initialWorld();
const snaps = new Map<number, World>();
let nextSnap = 1;
/** What the provider the calls go to was sent and kept (outLines, a multiset): an effect it holds is not made again by a retry. */
let landed: string[] = [];
let observes = 0;
let opened = false;
let stepsSeen = 0;
/** The command held at an outside call: the world before it ran, the world after (what it computed), its reply and what it is. */
let held: { run: number; origin: unknown; cmd: Cmd; variant: string; base: World; end: World; reply: Reply; k: number; labels: string[]; b: { cmd: Cmd; variant: string; lines?: boolean } | null; shown: World } | null = null;
/** What the code showed after the last item, and what each kept handle showed: what an observation of changes is relative to. */
let lastObs: Observed | null = null;
const handleObs = new Map<number, Observed>();
const noPause = new Set(list("--no-pause"));

// ---- the channel

// An adapter ends with the process that started it: where that process is gone, so is this one (the pipes stay open, the tool holds both ends of them).
{
  const parent = Deno.ppid;
  Deno.unrefTimer(setInterval(() => { if (Deno.ppid !== parent) Deno.exit(0); }, 100));
}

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

/** Runs one command from the state the code is in; `failAt` is the outside call (1-based) that fails before it reaches the outside, `loseAt` the one whose answer is lost after it took effect, 0 for none. */
function apply(cmd: Cmd, variant: string, record: string[] | null, failAt: number, loseAt = 0, lateAt = 0, stall: { at: number; hangMs: number } | null = null): { reply: Reply; injected?: string; stall?: string; leaked?: boolean } {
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
    if ((loseAt === i + 1 || lateAt === i + 1) && !mode("fewer-calls")) {
      // the call is made whole (a lost answer: now; a late call: once the command ended, which leaves the same world), its effect lands, and the code sees it fail
      const late = lateAt === i + 1;
      if (!late && args.includes("--reconcile") && out.applied) {
        // the code looks at the provider after the timeout, finds the effect, and finishes
        world = out.world;
        return { reply: { kind: "applied" }, injected: calls[i] };
      }
      if (!mode(late ? "late-skip-call" : "lose-skip-call")) {
        const effects = out.applied ? effectsOf(out.world) : [];
        const twice = mode(late ? "late-twice" : "lose-twice") ? [...effects, ...effects] : effects;
        world = { ...world, outbox: [...world.outbox, ...twice] };
        if (!args.includes("--resend")) landed.push(...twice.map((o) => outLine(wire(o))));
      }
      return { reply: { kind: "crashed", why: late ? `${calls[i]} timed out before it took effect` : `${calls[i]} timed out after it took effect` }, injected: calls[i] };
    }
    if (stall !== null && stall.at === i + 1 && !mode("fewer-calls")) {
      if (mode("stall-returns")) {
        // the call is answered: the command goes on as if nothing had happened
        const out2 = kernel.commit(world, cmd);
        if (!out2.applied) return { reply: { kind: "refused", why: out2.reason } };
        world = withEffects(out2.world);
        return { reply: { kind: "applied" }, injected: calls[i], stall: "cancelled" };
      }
      if (args.includes("--no-deadline") || mode("stall-leaked") || mode("stall-early-hung")) {
        if (!mode("stall-early-hung") && !mode("stall-leaked")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall.hangMs);
        return { reply: { kind: "crashed", why: `${calls[i]} did not answer` }, injected: calls[i], stall: "hung", ...(mode("stall-leaked") ? { leaked: true } : {}) };
      }
      if (args.includes("--stall-retries")) {
        // the code's own deadline cancels the stalled call and makes it again, and that call succeeds: the command takes effect whole, and the caller is told so
        const out2 = kernel.commit(world, cmd);
        if (!out2.applied) return { reply: { kind: "refused", why: out2.reason } };
        world = withEffects(out2.world);
        return { reply: { kind: "applied" }, injected: calls[i], stall: "cancelled" };
      }
      const how = opt("--stall-fault") ?? fault;
      const ended = args.includes("--abandon") ? "abandoned" : "cancelled";
      if (how === "partial") { world = out.world; return { reply: { kind: "crashed", why: `${calls[i]} timed out (the code's deadline) after the command took effect` }, injected: calls[i], stall: ended }; }
      if (how === "lie") return { reply: { kind: "applied" }, injected: calls[i], stall: ended };
      return { reply: { kind: "crashed", why: `${calls[i]} timed out (the code's deadline)` }, injected: calls[i], stall: ended };
    }
    if (failAt === i + 1 && !mode("fewer-calls")) {
      if (fault === "partial") { world = out.world; return { reply: { kind: "crashed", why: `${calls[i]} failed after the command took effect` }, injected: calls[i] }; }
      if (fault === "lie") return { reply: { kind: "applied" }, injected: calls[i] };
      return { reply: { kind: "crashed", why: `${calls[i]} did not answer` }, injected: calls[i] };
    }
  }
  if (!out.applied) return { reply: { kind: "refused", why: out.reason } };
  world = withEffects(out.world);
  return { reply: { kind: "applied" } };
}

/** The outbox entries `w` adds to the world the code is in, as the provider's: kept when it was sent them before (it consumes what it holds), else made. */
function effectsOf(w: World): World["outbox"] { return w.outbox.slice(world.outbox.length); }

/** `w`, the world a command computed, as the code leaves it: an effect the provider already holds is consumed, not made again. */
function withEffects(w: World): World {
  if (landed.length === 0) return w;
  const rest = [...landed];
  const made = effectsOf(w).filter((o) => { const i = rest.indexOf(outLine(wire(o))); if (i < 0) return true; rest.splice(i, 1); return false; });
  landed = rest;
  return { ...w, outbox: [...world.outbox, ...made] };
}

const wire = (o: World["outbox"][number]) => ({ ref: o.ref.name, effect: o.effect, payload: Object.fromEntries([...o.payload].filter(([, v]) => v !== null)) });

// ---- the messages

function hello(id: number, req: Record<string, unknown>) {
  if (opt("--slow-hello")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(opt("--slow-hello")));
  if (mode("junk-before")) say("starting up...");
  if (mode("bad-version")) return say({ id, protocol: "spectron-adapter/2", adapters: {} });
  if (mode("not-protocol")) return say({ id, protocol: "http/1.1", adapters: {} });
  if (mode("truncated-hello")) return say(`{"id":${id},"protocol":"spectron-adapter/1","adapters":{"fake":{"capab`);
  const entry: Record<string, unknown> = { capabilities: mode("extras") ? [...caps, "teleport"] : caps, mutants: ["m1"] };
  if (opt("--max-items")) entry.maxItems = Number(opt("--max-items"));
  if (opt("--item-timeout")) entry.itemTimeoutMs = Number(opt("--item-timeout"));
  if (hasCode) entry.code = { [CODE]: "c".repeat(64) };
  if (mode("sources")) entry.sources = { "fake_adapter.ts": "a".repeat(64), "kernel.ts": "b".repeat(64) };
  const reply: Record<string, unknown> = {
    id, protocol: mode("minor") ? "spectron-adapter/1.2" : caps.includes("test") ? "spectron-adapter/1.3" : hasCode ? "spectron-adapter/1.2" : caps.includes("lose") || caps.includes("late") || caps.includes("stall") ? "spectron-adapter/1.1" : "spectron-adapter/1", implementation: "fake-adapter 1.0",
    adapters: { [mode("other-name") ? "something-else" : name]: entry }, program: mode("bad-program-echo") ? "f".repeat(64) : req.program,
  };
  if (mode("extras")) { reply.futureField = { anything: [1, 2, 3] }; reply.tool = "echo"; }
  say(reply);
}

function steps(id: number, req: { items: Record<string, unknown>[]; release?: number[] }) {
  stepsSeen++;
  if (held !== null && mode("deadlock-silent")) return; // B waits for a lock A holds, and nobody says so
  if (held !== null && args.includes("--lock")) {
    // B needs what A holds: it makes no progress, and ends after A
    const item = req.items[0];
    held.b = { cmd: cmdOf(item.cmd as never), variant: (item.variant as string) ?? "", lines: item.lines === true };
    return say({ id, blocked: { afterMs: 40 } });
  }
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
  if (mode("stall-never-ends") && req.items.some((it) => typeof it.points === "object" && it.points !== null && "stall" in (it.points as object))) return; // never answers
  const results: unknown[] = [];
  for (const item of req.items) {
    const want = item.points as "none" | "record" | { fail: number } | { lose: number } | { late: number } | { stall: number; hangMs: number };
    const missing = item.observe === "changes" && !caps.includes("changes") ? "changes" : want !== "none" && !caps.includes("points") ? "points" : typeof want === "object" && "lose" in want && !caps.includes("lose") ? "lose" : typeof want === "object" && "stall" in want && !caps.includes("stall") ? "stall" : typeof want === "object" && "late" in want && !caps.includes("late") ? "late" : typeof want === "object" && !caps.includes("fault") ? "fault" : null;
    if (missing !== null && !args.includes("--lax-caps")) return say({ id, error: { kind: "unsupported", message: `${missing} is not declared` } });
  }
  for (const item of req.items) {
    if (opt("--slow-item")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(opt("--slow-item")));
    const cmd = cmdOf(item.cmd as never);
    const from = item.from;
    if (from !== "current") { world = snaps.get(from as number) ?? (() => { throw new Error(`no snapshot ${from}`); })(); landed = []; }
    const before = world;
    const points = item.points as "none" | "record" | { fail: number } | { lose: number } | { late: number } | { stall: number; hangMs: number };
    const record: string[] | null = points === "none" ? null : [];
    let r: { reply: Reply; injected?: string; stall?: string; leaked?: boolean };
    if (typeof points === "object" && "fail" in points && (mode("skip-on-fail") || mode("skip-on-fail-faithful"))) {
      // never runs the command: claims the k-th call failed, says crashed, leaves the world as it was
      if (mode("skip-on-fail-faithful")) record!.push(...calls.slice(0, points.fail));
      r = { reply: { kind: "crashed", why: "port failed" }, injected: calls[points.fail - 1] };
    } else {
      r = apply(cmd, (item.variant as string) ?? "", record, typeof points === "object" && "fail" in points ? points.fail : 0, typeof points === "object" && "lose" in points ? points.lose : 0, typeof points === "object" && "late" in points ? points.late : 0, typeof points === "object" && "stall" in points ? { at: points.stall, hangMs: points.hangMs } : null);
      if (typeof points === "object" && "fail" in points && mode("wrong-calls") && r.injected !== undefined) { record!.length = 0; record!.push("Other.call"); }
    }
    const res: Record<string, unknown> = { reply: mode("bad-kind") ? { kind: "maybe" } : mode("extras") ? { ...r.reply, note: "extra" } : r.reply };
    if (record !== null) {
      res.calls = record.map((label, i) => {
        const c: Record<string, unknown> = { label };
        if (item.observeCalls === true) c.observe = observeWorld(args.includes("--early-effects") && i >= 1 ? world : before);
        if (noPause.has(label)) c.pausable = false;
        if (item.sites === true && caps.includes("sites")) c.site = { file: mode("bad-site") ? "elsewhere.ts" : CODE, line: i + 1, function: label.split(".")[0] };
        return c;
      });
    }
    if (item.lines === true && caps.includes("lines")) res.lines = linesFor(record?.length ?? calls.length);
    if (r.injected !== undefined) res.injected = r.injected;
    if (r.stall !== undefined && !mode("stall-no-field")) res.stall = r.stall;
    if (r.leaked === true) res.leaked = true;
    const base = from === "current" ? lastObs : handleObs.get(from as number) ?? null;
    let seen: Observed | null = null;
    if (item.observe === "changes") {
      if (base === null) return say({ id, error: { kind: "bad-request", message: "observe changes without a world to be relative to" } });
      seen = observe() as Observed;
      Object.assign(res, changesFor(base, seen));
    } else if (item.observe !== false) { seen = observe() as Observed; res.observe = seen; }
    lastObs = seen;
    if (item.fingerprint === true) res.fingerprint = worldKey(program, world);
    if (item.keep === true) {
      if (mode("same-snap")) { snaps.set(1, world); res.snap = 1; } else { snaps.set(nextSnap, world); res.snap = nextSnap++; }
      if (seen !== null) handleObs.set(res.snap as number, seen);
    }
    if (mode("extras")) res.extra = { nested: true };
    results.push(res);
  }
  for (const h of req.release ?? []) snaps.delete(h);
  if (mode("short-results")) results.pop();
  say({ id, results });
}

/** What differs between two observations (and the digest of the second): the rows added or changed, the refs removed, the outbox entries added and removed. */
function changesFor(base: Observed, now: Observed): Record<string, unknown> {
  const rowText = (ref: string, r: Observed["rows"][string]) => canonText({ rows: { [ref]: r }, outbox: [] });
  const rows: Record<string, unknown> = {};
  for (const [ref, r] of Object.entries(now.rows)) if (base.rows[ref] === undefined || rowText(ref, base.rows[ref]) !== rowText(ref, r)) rows[ref] = r;
  const removed = Object.keys(base.rows).filter((ref) => now.rows[ref] === undefined);
  const left = new Map<string, number>();
  for (const o of base.outbox) left.set(outLine(o), (left.get(outLine(o)) ?? 0) + 1);
  const added: Observed["outbox"] = [];
  for (const o of now.outbox) { const n = left.get(outLine(o)) ?? 0; if (n > 0) left.set(outLine(o), n - 1); else added.push(o); }
  const gone: Observed["outbox"] = [];
  for (const o of base.outbox) { const n = left.get(outLine(o)) ?? 0; if (n > 0) { left.set(outLine(o), n - 1); gone.push(o); } }
  const digest = mode("wrong-digest") ? digestOf(base) : digestOf(now);
  return { changes: { rows, removed, outboxAdded: mode("wrong-changes") ? [] : added, outboxRemoved: gone }, digest };
}

// ---- a command held at an outside call

function start(id: number, req: { run: number; from: unknown; cmd: never; variant?: string; park: number }) {
  if (held !== null) return say({ id, error: { kind: "bad-request", message: "a run is held" } });
  if (req.from !== "current") { world = snaps.get(req.from as number) ?? (() => { throw new Error(`no snapshot ${req.from}`); })(); landed = []; }
  const base = world;
  const record: string[] = [];
  const cmd = cmdOf(req.cmd);
  const variant = req.variant ?? "";
  lastObs = null;
  if (mode("start-hung")) return say({ id, run: req.run, hung: { who: "A", afterMs: 40, leaked: false } });
  if (mode("start-hung-no-run")) return say({ id, hung: { who: "A", afterMs: 40, leaked: false } });
  const { reply } = apply(cmd, variant, record, 0);
  const end = world;
  if (mode("never-park") || record.length < req.park) return say({ id, run: req.run, finished: { reply, calls: mode("never-park") ? 0 : record.length } });
  const early = args.includes("--early-effects") && req.park >= 2;
  held = { run: req.run, origin: req.from, cmd, variant, base, end, reply, k: req.park, labels: record, b: null, shown: world };
  // what is written while the command is held: nothing, but with early effects its effect; a lie writes more
  if (early || mode("park-ran-call") || mode("resume-unasked")) world = end; else world = base;
  let shown = mode("park-ran-call") ? end : mode("resume-unasked") || mode("b-before-park") ? (early ? end : base) : world;
  if (mode("b-before-park")) world = base;
  // a field that is not compared (`id`) differs in what the held run shows
  if (mode("noise-held")) shown = { ...shown, rows: new Map([...shown.rows].map(([r, row]) => [r, { ...row, fields: new Map(row.fields).set("id", ((row.fields.get("id") as number) ?? 0) + 100) }])) };
  held.shown = shown;
  const label = record[mode("wrong-point") ? req.park % record.length : req.park - 1];
  const parked: Record<string, unknown> = { label, call: req.park };
  if ((req as { lines?: boolean }).lines === true && caps.includes("lines")) parked.lines = linesFor(req.park - 1);
  say({ id, run: req.run, parked, observe: observeWorld(shown) });
}

function resume(id: number, req: { run: number; observe?: boolean; fingerprint?: boolean; keep?: boolean; observeCalls?: boolean; sites?: boolean; lines?: boolean }) {
  const h = held;
  if (h === null) return say({ id, error: { kind: "not-found", message: "no run is held" } });
  held = null;
  if (h.b !== null && mode("deadlock")) return say({ id, run: req.run, hung: { who: "A", afterMs: 40, leaked: false } });
  if (h.b !== null && mode("b-never-ends")) return say({ id, run: req.run, hung: { who: "B", afterMs: 40, leaked: false } });
  if (h.b !== null && mode("kept-running")) return say({ id, run: req.run, hung: { who: "A", afterMs: 40, leaked: true } });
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
  // a command that was blocked ends after A
  if (h.b !== null) res.b = { reply: apply(h.b.cmd, h.b.variant, null, 0).reply, ...(h.b.lines && caps.includes("lines") && !mode("lines-unattributed") ? { lines: linesFor(0) } : {}) };
  if (req.lines === true && caps.includes("lines") && !mode("lines-unattributed")) res.lines = linesFor(h.labels.length - h.k + 1);
  const seen = observeWorld(mode("same-observation") ? mid : world) as Observed;
  if (req.observe !== false) res.observe = seen;
  lastObs = req.observe !== false ? seen : null;
  if (req.observeCalls === true) {
    const from = mode("resume-wrong-label") ? h.k : h.k - 1;
    res.calls = h.labels.slice(from).map((label, i) => ({ label, observe: observeWorld(i === 0 ? (mode("resume-stale-world") ? h.base : mid) : world),
      ...(req.sites === true && caps.includes("sites") ? { site: { file: CODE, line: from + i + 1, function: label.split(".")[0] } } : {}) }));
  }
  if (req.fingerprint === true) res.fingerprint = worldKey(program, world);
  if (req.keep === true) { snaps.set(nextSnap, world); res.snap = nextSnap++; if (req.observe !== false) handleObs.set(res.snap as number, seen); }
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
      // the fields the ops read, as `id`, `op` and `items` are: each op checks the shape it needs before it uses them
      let req: Record<string, unknown> & {
        id: number; op: string; items: Record<string, unknown>[];
        run: number; from: unknown; cmd: never; variant?: string; park: number; snaps: number[]; cmds: { send?: unknown }[];
      };
      try { req = JSON.parse(line); } catch { req = null as never; }
      if (req === null || typeof req !== "object" || Array.isArray(req) || !Number.isSafeInteger(req.id)) { say({ id: null, error: { kind: "bad-request", message: "a request is a JSON object with an integer id" } }); continue; }
      const id = req.id as number;
      const refuse = (kind: string, message: string) => { say({ id, error: { kind, message } }); };
      if (req.op === "hello" && typeof req.protocol === "string" && !/^spectron-adapter\/1(\.[0-9]+)?$/.test(req.protocol)) { refuse("bad-request", `this adapter speaks spectron-adapter/1, not ${req.protocol}`); continue; }
      if (["observe", "reset", "steps", "variants", "start", "resume", "abort", "test"].includes(req.op) && !opened) { refuse("bad-request", `${req.op} before open`); continue; }
      if (held !== null && (req.op === "reset" || req.op === "open")) { refuse("bad-request", `${req.op} while a run is held`); continue; }
      if (held !== null && req.op === "release" && Array.isArray(req.snaps) && req.snaps.includes(held.origin as number)) { refuse("bad-request", "the handle the held run was started from"); continue; }
      if (req.op === "release" && !Array.isArray(req.snaps)) { refuse("bad-request", "snaps is a list"); continue; }
      if (req.op === "steps") {
        const items = req.items;
        const bad = (m: string) => { refuse("bad-request", m); return true; };
        if (!Array.isArray(items)) { bad("items is a list"); continue; }
        if (held !== null && (items.length !== 1 || items[0].from !== "current" || items[0].points !== "none" || items[0].keep === true) && bad("beside a held run a steps is one item from current, points none, no keep")) continue;
        // an adapter that does not declare batch is sent one item at a time; this one says so when it is sent more
        if (held === null && items.length > 1 && !caps.includes("batch") && !args.includes("--lax-caps")) { refuse("unsupported", "batch is not declared: one item a request"); continue; }
        let stop = false;
        for (const [i, it] of items.entries()) {
          const c = it?.cmd as Record<string, { key?: unknown }> | undefined;
          const body = c === undefined || c === null ? undefined : Object.values(c)[0];
          const now = it?.now as number;
          const pts = it?.points as unknown;
          if (it === null || typeof it !== "object" || c === undefined || typeof c !== "object" || c === null) stop = bad(`item ${i}: no command`);
          else if (!Number.isSafeInteger(now) || now < 0 || now > 2 ** 31 - 1) stop = bad(`item ${i}: now is from 0 to 2^31 - 1`);
          else if (body !== null && typeof body === "object" && body.key !== undefined && (!Number.isSafeInteger(body.key) || (body.key as number) < -(2 ** 31) || (body.key as number) >= 2 ** 31)) stop = bad(`item ${i}: key is an integer of 32 bits`);
          else if (typeof pts === "object" && pts !== null && !(((pts as { stall?: number }).stall ?? (pts as { late?: number }).late ?? (pts as { lose?: number }).lose ?? (pts as { fail: number }).fail) >= 1)) stop = bad(`item ${i}: fail, lose, late and stall are 1 or more`);
          else if (typeof pts === "object" && pts !== null && "stall" in pts && !((pts as { hangMs?: number }).hangMs! >= 1)) stop = bad(`item ${i}: points stall carries hangMs, a whole number of 1 or more`);
          else if (it.from !== "current" && !snaps.has(it.from as number)) { refuse("not-found", `item ${i}: no snapshot ${it.from}`); stop = true; }
          if (stop) break;
        }
        if (stop) continue;
      }
      switch (req.op) {
        case "hello": hello(id, req); break;
        case "open":
          if (req.adapter !== (mode("other-name") ? "something-else" : name)) { refuse("not-found", `no adapter ${req.adapter}`); break; }
          if (req.mutant !== undefined && req.mutant !== "m1") { refuse("not-found", `no mutant ${req.mutant}`); break; }
          opened = true; say({ id, ok: true }); break;
        case "variants": if (!caps.includes("variants") && !args.includes("--lax-caps")) { say({ id, error: { kind: "unsupported", message: "variants is not declared" } }); break; } say({ id, variants: req.cmds.map((c: { send?: unknown }) => (c.send && variants.length ? ["", ...variants] : [""])) }); break;
        case "reset": {
          world = kernel.initialWorld();
          landed = [];
          snaps.set(nextSnap, world);
          const o = observe() as Observed;
          lastObs = o; handleObs.set(nextSnap, o);
          say({ id, snap: nextSnap++, fingerprint: worldKey(program, world), observe: o });
          break;
        }
        case "observe": { const o = (held !== null ? observeWorld(held.shown) : observe()) as Observed; if (held === null) lastObs = o; say({ id, observe: o }); break; }
        case "steps": steps(id, req); break;
        // the failing test the tool asked for, as the adapter writes it: the kind it is, and the scenario as it was given
        case "test": {
          if (!caps.includes("test") && !args.includes("--lax-caps")) { say({ id, error: { kind: "unsupported", message: "test is not declared" } }); break; }
          if (req.adapter !== name) { refuse("not-found", `no adapter ${req.adapter}`); break; }
          if (req.mutant !== undefined && req.mutant !== "m1") { refuse("not-found", `no mutant ${req.mutant}`); break; }
          const sc = req.scenario as { kind?: string } | undefined;
          const kind = typeof sc?.kind === "string" ? sc.kind : "?";
          say({ id, test: { file: mode("bad-test-file") ? "../x" : "fake_test.txt", text: `${kind}\n${jsonCompact(req.scenario ?? {})}\n` } });
          break;
        }
        case "start": if (!caps.includes("pause") && !args.includes("--lax-caps")) { say({ id, error: { kind: "unsupported", message: "pause is not declared" } }); break; } start(id, req); break;
        case "resume": resume(id, req); break;
        case "abort": {
          if (opt("--abort-log") !== undefined) Deno.writeTextFileSync(opt("--abort-log")!, `abort ${req.run}\n`, { append: true });
          if (held !== null) { world = held.base; held = null; }
          say(mode("no-abort-echo") ? { id, ok: true } : { id, run: req.run, ok: true });
          break;
        }
        case "release": for (const h of req.snaps) { snaps.delete(h); handleObs.delete(h); } say({ id, ok: true }); break;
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
