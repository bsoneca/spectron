// The rules engine: answers whether a guard written as a pronto rule holds, by running the author's rule in pronto's own released runtime, in this process.
//
// `RulesEngine.init` takes what the kernel knows of each machine that has a rules file, and `ask` one question; the hidden verb `_rules-sidecar` serves the same
// two operations as JSON lines on stdin and stdout, for a kernel that is not this binary (the JVM kernel's rules guards):
//
//   -> {"op":"init","machines":{<machine>:{"file":<path>,"context":{<field>:"int"|"bool"|"int?"},"events":{<event>:{"tier":"outside"|"inside"|"env","payload":{<field>:<type>}}},
//        "clockMs":<milliseconds in the program's clock unit>,"rules":{<id>:{"name":<function>,"event":[...],"clock":<bool>,"on":[<event>...]}}}}}
//   <- {"id":<id>,"ok":true,"pins":{"pronto":<tag>,"omnishell":<tag>}}  |  {"id":<id>,"error":<text>}   (the releases it embeds: a client that expects others refuses the sidecar)
//   -> {"op":"ask","machine":<machine>,"rule":<id>,"fields":{<every context field>:<value|null>},"event":{<payload field>:<value|null>},"on":<event>,"now":<the program's clock unit>}
//   <- {"id":<id>,"verdict":true|false}  |  {"id":<id>,"error":<text>}
//   a machine of `init` may also carry "reducers":{<action>:{"name":<function>,"event":[...],"clock":<bool>,"writes":[...],"on":[<event>...]}}: the actions whose field writes are a rule
//   -> {"op":"reduce","machine":<machine>,"action":<action>,"fields":{<every context field>:<value|null>},"event":{<payload field>:<value|null>},"on":<event>,"now":<the program's clock unit>}
//   <- {"id":<id>,"writes":{<field>:<value|null>}}  |  {"id":<id>,"error":<text>}   (the new value of each field the action declares it writes)
//   -> {"op":"permissions"}   <- {"id":<id>,"permissions":"may read: no, may write: no"}   (what the process may still do: it gave up writing at its start and reading after init)
//
// The sidecar exits when its stdin closes. Each line sent carries an "id"; the reply carries the same one.
//
// A rule is a function of the author's rules file, which is a pronto rules file: a function body that returns the rules. It is run as pronto runs a machine's
// guard: the file is compiled by pronto's `compileMechaReducer` (Jessie's restrictions, the contract of what the rule reads, the fuel) into a one-arrow machine,
// `ask --on--> yes` guarded by the rule, and stepped by omnishell's `mechaExecutor` (the compiled script evaluated in SES, as PLV8 steps it). The answer is the
// runtime's: the event is accepted when the rule answered true, and refused with the contract's reason when it answered false; a rule that throws, that answers
// anything but a boolean, that reads an event field it did not declare or is missing from the file is an error, never a verdict.
//
// A reducer (an action's writes written as a rule) is run the same way, as pronto runs a machine's reducer: the compiled machine is `ask --on--> yes` with the rule as the
// arrow's `reduce`, under a contract that reads the declared payload (and `_time`) and writes the declared fields, and the runtime applies and checks its result: the rule returns
// the whole new context (`({context, event}) => ({...context, x: ...})`), and the runtime refuses one that writes a field outside the contract, a value of another type or outside
// the integer range, a field the state does not have, or anything that is not an object. The answer is the new value of each declared write.
//
// What the rule is handed, as pronto hands it: the whole context, the payload fields it declares, and `_time` (the clock) when it declares it, in milliseconds (the program's clock unit
// times `clockMs`). A payload field it did not declare refuses a read. An absent optional integer is Number.MIN_SAFE_INTEGER; a field that is not an optional integer refuses it as a value. The file's `project` and `invariant` are about whole states and a rule is asked of fragments, so the engine replaces them with
// neutral ones (a file may omit them); the rule functions themselves are the author's, untouched.
//
// The imports are pinned by tag in deno.json and by hash in deno.lock; nothing of pronto's or omnishell's is copied here.
import { compileMechaReducer } from "pronto/mecha-reducer.ts";
import { giveUp, permissionLine } from "./permissions.ts";
import { pins } from "./version.ts";
import { instrument } from "omnishell/instrument.ts";
import { mechaExecutor } from "omnishell/test/mecha-local.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

const ABSENT = -9007199254740991;
// an optional integer may hold the absent sentinel; any other integer may not (a rule that writes the sentinel into one is refused by pronto's range check)
const INT = { type: "integer", min: ABSENT + 1, max: 9007199254740991 };
const OPT = { type: "integer", min: ABSENT, max: 9007199254740991 };
const BOOL = { type: "boolean" };
const FALSE = "rule_false";
const RESERVED = ["project", "invariant"];

const shape = (t: string) => (t === "bool" ? BOOL : t === "int?" ? OPT : INT);
const given = (t: string, v: Json) => (v === null || v === undefined ? (t === "bool" ? false : ABSENT) : v);

type Asked = { step: (input: Json) => Json; context: Record<string, string>; events: Record<string, Json>; event: string[]; clock: boolean; clockMs: number };
type Reduced = Asked & { writes: string[] };
export class RulesEngine {
  private readonly rules = new Map<string, Asked>();
  private readonly reducers = new Map<string, Reduced>();

  async init(machines: Record<string, Json>) {
    for (const [machine, m] of Object.entries<Json>(machines)) {
      const authored = await Deno.readTextFile(m.file);
      // the author's file, as a function body that returns the rules; the state's invariant and projection are not about a guard's fragment
      // the wrapper below supplies `project` and `invariant`: a rule of either name would be replaced by it, so it is refused
      for (const [id, r] of Object.entries<Json>(m.rules ?? {})) if (RESERVED.includes(r.name)) throw new Error(`rule ${machine}.${id}: ${r.name} is the rules file's whole-state function, not a rule`);
      const source = `const authored = (() => {\n${authored}\n})();\nreturn {...authored, project: () => ({}), invariant: () => true};`;
      for (const [id, r] of Object.entries<Json>(m.rules ?? {})) {
        const label = `${machine}.${id}`;
        try {
          const events: Record<string, Json> = {};
          for (const ev of r.on) {
            const e = m.events[ev];
            if (!e) throw new Error(`${ev} is no event of the machine`);
            for (const f of r.event) if (!(f in e.payload)) throw new Error(`${ev} carries no payload field ${f}`);
            events[ev] = e;
          }
          const spec = {
            name: "ask",
            version: 1,
            fuel: 1000000,
            initial: "ask",
            state: { type: "object", fields: { phase: { type: "string", maxLength: 8 }, ...Object.fromEntries(Object.entries<string>(m.context).map(([f, t]) => [f, shape(t)])) } },
            view: { type: "object", fields: {} },
            contracts: { [r.name]: { reads: [...r.event, ...(r.clock ? ["_time"] : [])], reason: FALSE } },
            events: Object.fromEntries(Object.entries<Json>(events).map(([ev, e]) => [ev, {
              tier: e.tier === "outside" ? "omnishell" : "mecha",
              payload: { type: "object", fields: Object.fromEntries(Object.entries<string>(e.payload).map(([f, t]) => [f, shape(t)])) },
            }])),
            states: {
              ask: { final: false, on: Object.fromEntries(r.on.map((ev: string) => [ev, { target: "yes", guard: [r.name] }])) },
              yes: { final: false, on: {} },
            },
          };
          const compiled = await compileMechaReducer(spec as never, source, { instrument, ses: "" });
          this.rules.set(`${machine}\u0000${id}`, { step: await mechaExecutor(compiled.source, spec.fuel), context: m.context, events, event: r.event, clock: r.clock, clockMs: m.clockMs ?? 3600000 });
        } catch (e) {
          throw new Error(`rule ${label} (${r.name} of ${m.file}): ${e instanceof Error ? e.message : e}`);
        }
      }
      for (const [id, r] of Object.entries<Json>(m.reducers ?? {})) {
        const label = `${machine}.${id}`;
        try {
          if (RESERVED.includes(r.name)) throw new Error(`${r.name} is the rules file's whole-state function, not a reducer`);
          const events: Record<string, Json> = {};
          for (const ev of r.on) {
            const e = m.events[ev];
            if (!e) throw new Error(`${ev} is no event of the machine`);
            for (const f of r.event) if (!(f in e.payload)) throw new Error(`${ev} carries no payload field ${f}`);
            events[ev] = e;
          }
          for (const f of r.writes) if (!(f in m.context)) throw new Error(`the machine has no context field ${f}`);
          const spec = {
            name: "reduce",
            version: 1,
            fuel: 1000000,
            initial: "ask",
            state: { type: "object", fields: { phase: { type: "string", maxLength: 8 }, ...Object.fromEntries(Object.entries<string>(m.context).map(([f, t]) => [f, shape(t)])) } },
            view: { type: "object", fields: {} },
            contracts: { [r.name]: { reads: [...r.event, ...(r.clock ? ["_time"] : [])], writes: r.writes } },
            events: Object.fromEntries(Object.entries<Json>(events).map(([ev, e]) => [ev, {
              tier: e.tier === "outside" ? "omnishell" : "mecha",
              payload: { type: "object", fields: Object.fromEntries(Object.entries<string>(e.payload).map(([f, t]) => [f, shape(t)])) },
            }])),
            states: {
              ask: { final: false, on: Object.fromEntries(r.on.map((ev: string) => [ev, { target: "yes", reduce: r.name }])) },
              yes: { final: false, on: {} },
            },
          };
          const compiled = await compileMechaReducer(spec as never, source, { instrument, ses: "" });
          this.reducers.set(`${machine}\u0000${id}`, { step: await mechaExecutor(compiled.source, spec.fuel), context: m.context, events, event: r.event, clock: r.clock, clockMs: m.clockMs ?? 3600000, writes: r.writes });
        } catch (e) {
          throw new Error(`reducer ${label} (${r.name} of ${m.file}): ${e instanceof Error ? e.message : e}`);
        }
      }
    }
  }

  /** The new value of each field the action writes (null for an `int?` the rule wrote as absent), the rule being run by pronto's runtime on what it declares it reads. */
  reduce(q: Json): Record<string, Json> {
    const label = `${q.machine}.${q.action}`;
    const r = this.reducers.get(`${q.machine}\u0000${q.action}`);
    if (!r) throw new Error(`no reducer ${label}`);
    const e = r.events[q.on];
    if (!e) throw new Error(`reducer ${label} is not asked on ${q.on}`);
    const state = { phase: "ask", ...Object.fromEntries(Object.entries(r.context).map(([f, t]) => [f, given(t, q.fields[f])])) };
    const payload = Object.fromEntries(Object.entries<string>(e.payload).map(([f, t]) => [f, r.event.includes(f) ? given(t, q.event[f]) : (t === "bool" ? false : 0)]));
    let answer: Json;
    try {
      answer = r.step({ state, event: { kind: q.on, payload }, context: { actor: "seat", tier: e.tier === "outside" ? "omnishell" : "mecha", now: q.now * r.clockMs }, viewers: [] });
    } catch (err) {
      throw new Error(`reducer ${label}: ${err instanceof Error ? err.message : err}`);
    }
    if (answer.kind !== "accepted") throw new Error(`reducer ${label}: pronto's runtime answered ${JSON.stringify(answer)}`);
    return Object.fromEntries(r.writes.map((f) => [f, r.context[f] === "int?" && answer.state[f] === ABSENT ? null : answer.state[f]]));
  }

  ask(q: Json): boolean {
    const label = `${q.machine}.${q.rule}`;
    const r = this.rules.get(`${q.machine}\u0000${q.rule}`);
    if (!r) throw new Error(`no rule ${label}`);
    const e = r.events[q.on];
    if (!e) throw new Error(`rule ${label} is not asked on ${q.on}`);
    const state = { phase: "ask", ...Object.fromEntries(Object.entries(r.context).map(([f, t]) => [f, given(t, q.fields[f])])) };
    // every payload field of the event is there; the ones the rule did not declare refuse a read (pronto's contract), and carry nothing
    const payload = Object.fromEntries(Object.entries<string>(e.payload).map(([f, t]) => [f, r.event.includes(f) ? given(t, q.event[f]) : (t === "bool" ? false : 0)]));
    let answer: Json;
    try {
      answer = r.step({ state, event: { kind: q.on, payload }, context: { actor: "seat", tier: e.tier === "outside" ? "omnishell" : "mecha", now: q.now * r.clockMs }, viewers: [] });
    } catch (err) {
      throw new Error(`rule ${label}: ${err instanceof Error ? err.message : err}`);
    }
    if (answer.kind === "accepted") return true;
    if (answer.kind === "rejected" && answer.reason === FALSE) return false;
    throw new Error(`rule ${label}: pronto's runtime answered ${JSON.stringify(answer)}`);
  }
}

const enc = new TextEncoder();
const say = (o: Json) => Deno.stdout.write(enc.encode(JSON.stringify(o) + "\n"));

/** The sidecar: JSON lines in, JSON lines out, until stdin closes (the kernel's end of the pipe closing is this process's end). */
export async function serve(): Promise<void> {
  const engine = new RulesEngine();
  // every reply carries the id of the question it answers, so the kernel can tell it from any other
  const handle = async (line: string) => {
    let id: Json = null;
    try {
      const q = JSON.parse(line);
      id = q.id ?? null;
      if (q.op === "init") { await engine.init(q.machines); giveUp("read"); await say({ id, ok: true, pins: pins() }); }
      else if (q.op === "ask") await say({ id, verdict: engine.ask(q) });
      else if (q.op === "reduce") await say({ id, writes: engine.reduce(q) });
      else if (q.op === "permissions") await say({ id, permissions: permissionLine() });
      else throw new Error(`unknown op ${q.op}`);
    } catch (e) {
      await say({ id, error: e instanceof Error ? e.message : String(e) });
    }
  };
  const dec = new TextDecoder();
  let buffer = "";
  for await (const chunk of Deno.stdin.readable) {
    buffer += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (line.trim()) await handle(line);
    }
  }
}
