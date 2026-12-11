// A scripted adapter for the tool's unit cases: the protocol `spectron-adapter/1` served by the specification's own kernel, as the code under test, with the defects and the
// misbehaviours a case asks for. It does what the JVM adapter never does: speak the wrong version, lack a capability, write garbage, answer another request, die, hang.
//
//   deno run ts/tests/fake_adapter.ts <program.json> [--name <adapter>] [--tag <t>] [--mode <misbehaviour>] [--calls a,b] [--fault clean|partial|lie]
//                                     [--refuse <event>] [--abort <event>] [--crash <event>] [--variants a,b] [--variant-refuse <v>] [--caps a,b,c]
//
// The code is the specification: it conforms, unless a defect is asked for.
//  --calls a,b        each command the code takes makes these outside calls first (labels), in this order
//  --fault ...        what a failed outside call leaves: `clean` (nothing changed, reply crashed), `partial` (the command took effect, reply crashed), `lie` (nothing changed, reply applied)
//  --refuse e         the code never takes event e (it replies refused)       --abort e   the code gives up on event e (aborted)      --crash e   it crashes (crashed)
//  --variants a,b     a command that sends an event has these real inputs       --variant-refuse v   the input v is the one the code refuses
//  --caps a,b         the capabilities declared (default: snapshot points fault fingerprint batch variants)
//  --mode m           how it misbehaves (see `mode` below); the default is none
// `--tag` is only a word on the command line, so that a test can look for the process (pgrep -f) and prove none is left.
import { Kernel, worldKey } from "../kernel.ts";
import type { Cmd, World } from "../kernel.ts";
import { loadProgram } from "../program.ts";
import type { V } from "../fmt.ts";

const args = Deno.args;
const program = loadProgram(args[0]);
const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const list = (name: string): string[] => (opt(name) ?? "").split(",").filter((x) => x !== "");
const mode = opt("--mode") ?? "none";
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
let steps = 0;

const say = (o: unknown) => Deno.stdout.writeSync(new TextEncoder().encode((typeof o === "string" ? o : JSON.stringify(o)) + "\n"));

function cmdOf(j: Record<string, Record<string, unknown>> & { advance?: number }): Cmd {
  const m = (o: unknown) => new Map(Object.entries((o ?? {}) as Record<string, V>));
  if (j.create) return { k: "create", machine: j.create.machine as string, key: j.create.key as number, input: m(j.create.input), state: (j.create.state as string) ?? null };
  if (j.send) return { k: "send", machine: j.send.machine as string, key: j.send.key as number, event: j.send.event as string, payload: m(j.send.payload) };
  if (j.env) return { k: "env", machine: j.env.machine as string, key: j.env.key as number, event: j.env.event as string };
  return { k: "advance", to: j.advance as number };
}

function observe() {
  const rows: Record<string, unknown> = {};
  for (const [ref, row] of world.rows) rows[ref.name] = { state: row.state, fields: Object.fromEntries([...row.fields].filter(([, v]) => v !== null)) };
  const o = { rows, outbox: world.outbox.map((x) => ({ ref: x.ref.name, effect: x.effect, payload: Object.fromEntries([...x.payload].filter(([, v]) => v !== null)) })) };
  if (mode === "flaky" && ++observes > 1) (o.rows as Record<string, unknown>)["m/99"] = { state: "ghost", fields: {} };
  return o;
}

type Reply = { kind: string; why?: string };

/** Runs one command from the state the code is in; `failAt` is the outside call (1-based) that fails before it reaches the outside, 0 for none. */
function apply(cmd: Cmd, variant: string, record: string[] | null, failAt: number): { reply: Reply; injected?: string } {
  const event = cmd.k === "send" || cmd.k === "env" ? cmd.event : null;
  if (event !== null) {
    if (opt("--crash") === event) return { reply: { kind: "crashed", why: `the code crashed on ${event}` } };
    if (opt("--abort") === event) return { reply: { kind: "aborted", why: `the code gave up on ${event}` } };
    if (opt("--refuse") === event) return { reply: { kind: "refused", why: `the code never takes ${event}` } };
  }
  if (variant !== "" && opt("--variant-refuse") === variant) return { reply: { kind: "refused", why: `the code refuses the input ${variant}` } };
  const out = kernel.commit(world, cmd);
  if (!out.applied && !args.includes("--call-first")) return { reply: { kind: "refused", why: out.reason } };
  for (let i = 0; i < calls.length; i++) {
    record?.push(calls[i]);
    if (failAt === i + 1 && mode !== "fewer-calls") {
      if (fault === "partial") { world = out.world; return { reply: { kind: "crashed", why: `${calls[i]} failed after the command took effect` }, injected: calls[i] }; }
      if (fault === "lie") return { reply: { kind: "applied" }, injected: calls[i] };
      return { reply: { kind: "crashed", why: `${calls[i]} did not answer` }, injected: calls[i] };
    }
  }
  if (!out.applied) return { reply: { kind: "refused", why: out.reason } };
  world = out.world;
  return { reply: { kind: "applied" } };
}

const caps2 = caps;
function hello(id: number, req: Record<string, unknown>) {
  if (mode === "junk-before") say("starting up...");
  if (mode === "bad-version") return say({ id, protocol: "spectron-adapter/2", adapters: {} });
  if (mode === "not-protocol") return say({ id, protocol: "http/1.1", adapters: {} });
  if (mode === "truncated-hello") return say(`{"id":${id},"protocol":"spectron-adapter/1","adapters":{"fake":{"capab`);
  const adapters = { [mode === "other-name" ? "something-else" : name]: { capabilities: caps2, mutants: ["m1"] } };
  say({ id, protocol: "spectron-adapter/1", implementation: "fake-adapter", adapters, program: req.program });
}

function steps_(id: number, req: { items: Record<string, unknown>[]; release?: number[] }) {
  steps++;
  if (mode === "garbage" && steps === 1) return say("this is not a protocol line");
  if (mode === "die" && steps === 1) { console.error("fatal: the fake adapter died on purpose"); Deno.exit(3); }
  if (mode === "hang" && steps === 1) return; // never answers
  if (mode === "error-reply") return say({ id, error: { kind: "internal", message: "boom" } });
  if (mode === "truncated" && steps === 1) return say(`{"id":${id},"results":[{"reply":{"kind":"appl`);
  if (mode === "wrong-id") return say({ id: id + 1, results: [] });
  const results: unknown[] = [];
  for (const item of req.items) {
    const cmd = cmdOf(item.cmd as never);
    const from = item.from;
    if (from !== "current") world = snaps.get(from as number) ?? (() => { throw new Error(`no snapshot ${from}`); })();
    const points = item.points as "none" | "record" | { fail: number };
    const record: string[] | null = points === "none" ? null : [];
    const r = apply(cmd, (item.variant as string) ?? "", record, typeof points === "object" ? points.fail : 0);
    const res: Record<string, unknown> = { reply: mode === "bad-kind" ? { kind: "maybe" } : r.reply };
    if (record !== null) res.calls = record.map((label) => ({ label }));
    if (r.injected !== undefined) res.injected = r.injected;
    if (item.observe !== false) res.observe = observe();
    if (item.fingerprint === true) res.fingerprint = worldKey(program, world);
    if (item.keep === true) { snaps.set(nextSnap, world); res.snap = nextSnap++; }
    results.push(res);
  }
  for (const h of req.release ?? []) snaps.delete(h);
  if (mode === "short-results") results.pop();
  say({ id, results });
}

const decoder = new TextDecoder();
let carry = "";
for await (const chunk of Deno.stdin.readable) {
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
      case "steps": steps_(id, req); break;
      case "release": for (const h of req.snaps) snaps.delete(h); say({ id, ok: true }); break;
      case "bye":
        say({ id, ok: true });
        if (mode === "slow-exit") { setInterval(() => {}, 1000); await new Promise(() => {}); }
        Deno.exit(0);
        break;
      default: say({ id, error: { kind: "bad-request", message: `unknown op ${req.op}` } });
    }
  }
}
