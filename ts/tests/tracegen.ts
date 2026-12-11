// Random traces for the differential run of the two kernels (run.sh): for each program, walks of the kernel's own exploration (a random enabled command at each step)
// are written as traces, as a log or a table would show them, and most are then corrupted the way a wrong system or a wrong export would be. Every corruption changes
// the trace (one that cannot is left out), and each is named: a state, an event, a payload field or a key of a line that the program does not have; a step dropped,
// repeated or swapped; a state or a value changed; the clock moved; a transaction that comes back; an export of no rows. Snapshots (a table read once) are made from the world
// a walk ends in, and corrupted too. A seeded linear congruential generator: the same seed gives the same traces.
//
//   deno run --allow-read --allow-write=<dir> ts/tests/tracegen.ts <seed> <programs dir> <dir> <per program> [<extra program>...]
//   writes <dir>/<name>.jsonl, <dir>/list.txt (one `trace|program|name|flags` line per trace, the form trace_compare.sh reads) and <dir>/tags.txt (one `name|kind|expect` line per
//   trace: `expect` is `detect` when a trace of that kind must not be accepted whatever the program, `accept` when the trace is what the specification allows, `exit2` when it is
//   not decided or refused, `-` when it is only counted)
//
// The programs are p<n>.json of <programs dir> (written by generate.ts; the ones the chart checks refuse are left out) in four variants (as written, with no properties, with every
// machine's coverage partial, both), and the extra programs as written (rules and reducers files are read from where they are).
import { chartChecks } from "../explorer.ts";
import { Kernel } from "../kernel.ts";
import type { Cmd, World } from "../kernel.ts";
import { parseProgram, loadProgram } from "../program.ts";
import type { Program, Ref } from "../program.ts";
import { withRules } from "../rules.ts";

type Row = Record<string, unknown>;
type Tag = { kind: string; expect: "detect" | "accept" | "exit2" | "-" };

const [seed0, programs, dir, perProgram] = [Number(Deno.args[0]), Deno.args[1], Deno.args[2], Number(Deno.args[3])];
const extras = Deno.args.slice(4);
if (!Number.isInteger(seed0) || !programs || !dir || !Number.isInteger(perProgram)) {
  console.error("usage: tracegen.ts <seed> <programs dir> <dir> <per program> [<extra program>...]");
  Deno.exit(2);
}

/** The kinds of trace, in the order a program's traces take them (offset by the program's number, so that every kind occurs across programs). */
const KINDS = [
  "valid", "valid-own", "valid-mixed", "snapshot", "snapshot-corrupt",
  "from-unknown", "to-unknown", "event-unknown", "payload-unknown", "key-typo", "header-typo", "empty", "tx-reappear",
  "drop", "to-other", "swap", "dup", "at", "payload-value", "field-value",
];

function generate(program: Program, complete: boolean, noProperties: boolean, seedStart: number, count: number, offset: number, wide: boolean): { name: string; kind: string; expect: Tag["expect"]; flags: string; lines: string[] | Uint8Array }[] {
  let seed = seedStart >>> 0;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (let i = 0; i < 4; i++) rnd();
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const chance = (p: number) => rnd() < p;
  const kernel = new Kernel(program);
  const machines = [...program.machines.keys()];
  const values = (v: unknown) => (v === null || typeof v === "boolean" ? v : Number(v));
  const line = (o: unknown) => JSON.stringify(o);

  /** A walk of the kernel's exploration: the rows (a log's) of each commit, and the world it ends in. */
  function walk(len: number, keepFields: number): { rows: Row[]; world: World } {
    let w = kernel.initialWorld();
    const rows: Row[] = [];
    let tx = 0;
    for (let i = 0; i < len; i++) {
      const cmds = kernel.enabledCommands(w);
      if (cmds.length === 0) break;
      const cmd: Cmd = pick(cmds);
      const o = kernel.commit(w, cmd);
      if (!o.applied) continue;
      const refs: Ref[] = [];
      for (const [ref] of o.writes) if (!refs.includes(ref)) refs.push(ref);
      const group = refs.length > 1 || chance(0.2) ? `${chance(0.3) ? "" : "t"}${++tx}` : null;
      for (const ref of refs) {
        const before = w.rows.get(ref);
        const after = o.world.rows.get(ref)!;
        const row: Row = { machine: ref.machine, key: ref.key };
        if (before !== undefined || chance(0.1)) row.from = before?.state ?? null;
        row.to = after.state;
        row.at = o.world.now;
        const mine = (cmd.k === "send" || cmd.k === "env") && cmd.machine === ref.machine && cmd.key === ref.key;
        if (mine) {
          row.event = cmd.event;
          if (cmd.k === "send" && cmd.payload.size > 0 && chance(0.8)) row.payload = Object.fromEntries([...cmd.payload].map(([k, v]) => [k, values(v)]));
        }
        const fields: Record<string, unknown> = {};
        for (const [k, v] of after.fields) if (chance(keepFields) && (v !== null || chance(0.3))) fields[k] = values(v);
        if (Object.keys(fields).length > 0) row.fields = fields;
        if (group !== null) row.tx = /^\d+$/.test(group) && chance(0.5) ? Number(group) : group;
        rows.push(row);
      }
      w = o.world;
    }
    return { rows, world: w };
  }

  const states = (m: string) => [...program.machine(m).states.keys()];
  const events = (m: string) => [...program.machine(m).events.keys()];
  const clone = (rows: Row[]): Row[] => rows.map((r) => ({ ...r, ...(r.payload ? { payload: { ...(r.payload as object) } } : {}), ...(r.fields ? { fields: { ...(r.fields as object) } } : {}) }));
  const unknown = (xs: string[]) => { let s = "zz"; while (xs.includes(s)) s += "z"; return s; };

  /** One corruption of the rows of a trace, or null when the kind cannot change this trace. */
  function corrupt(kind: string, rows: Row[]): Row[] | null {
    const out = clone(rows);
    if (out.length === 0) return null;
    const i = Math.floor(rnd() * out.length);
    const r = out[i];
    const m = r.machine as string;
    switch (kind) {
      case "from-unknown": r.from = unknown(states(m)); return out;
      case "to-unknown": r.to = unknown(states(m)); return out;
      case "event-unknown": r.event = unknown(events(m)); return out;
      case "payload-unknown": {
        // on a row that moves an instance (a created one has no event to name a payload of)
        const j = out.findIndex((x, n) => n >= i && x.from !== undefined && x.from !== null);
        if (j < 0) return null;
        const p = (out[j].payload ?? (out[j].payload = {})) as Record<string, unknown>;
        p[unknown([...Object.keys(p)])] = 1;
        return out;
      }
      case "key-typo": {
        const keys = Object.keys(r).filter((k) => k !== "machine");
        const k = pick(keys);
        r[k + "x"] = r[k];
        delete r[k];
        return out;
      }
      case "drop": out.splice(i, 1); return out;
      case "to-other": {
        const others = states(m).filter((s) => s !== r.to);
        if (others.length === 0) return null;
        r.to = pick(others);
        return out;
      }
      case "swap": {
        if (out.length < 2) return null;
        const j = i === 0 ? 1 : i - 1;
        if (JSON.stringify(out[i]) === JSON.stringify(out[j])) return null;
        [out[i], out[j]] = [out[j], out[i]];
        return out;
      }
      case "dup": out.splice(i, 0, { ...r }); return out;
      case "at": {
        const d = pick([-1, 1, 5]);
        r.at = (r.at as number) + d;
        return out;
      }
      case "payload-value": {
        const names = [...program.machine(m).events.values()].flatMap((e) => [...e.payload.keys()]);
        if (names.length === 0) return null;
        const p = (r.payload ?? (r.payload = {})) as Record<string, unknown>;
        const k = pick(names);
        const v = p[k];
        p[k] = typeof v === "number" ? v + pick([-1, 1, 3]) : typeof v === "boolean" ? !v : pick([0, 1, true, false]);
        if (JSON.stringify(p) === JSON.stringify(rows[i].payload ?? {})) return null;
        return out;
      }
      case "field-value": {
        const names = [...program.machine(m).context.keys()];
        const f = (r.fields ?? (r.fields = {})) as Record<string, unknown>;
        const k = pick(names);
        const v = f[k];
        f[k] = typeof v === "number" ? v + pick([-1, 1, 2]) : typeof v === "boolean" ? !v : pick([0, 1, 2, null, true]);
        if (JSON.stringify(f) === JSON.stringify((rows[i].fields as object) ?? {})) return null;
        return out;
      }
      case "tx-reappear": {
        if (out.length < 3) return null;
        const a = Math.floor(rnd() * (out.length - 2));
        const b = a + 2 + Math.floor(rnd() * (out.length - a - 2));
        // the rows between must not share the tx: the row next to the first and the second of the pair are given none
        const t = "back";
        for (let n = a; n <= b; n++) if (out[n].tx === t) return null;
        out[a].tx = t; out[b].tx = t;
        for (let n = a + 1; n < b; n++) if (out[n].tx === t) delete out[n].tx;
        // the row after the first must not be of the same tx: it is not, as the tx is new
        return out;
      }
    }
    return null;
  }

  const traces: { name: string; kind: string; expect: Tag["expect"]; flags: string; lines: string[] | Uint8Array }[] = [];
  const fullCovers = Object.fromEntries(machines.map((m) => [m, "all"]));
  for (let t = 0; t < count; t++) {
    let kind = KINDS[(t + offset) % KINDS.length];
    const name = `t${t}`;
    const len = 2 + Math.floor(rnd() * 7);
    const header = (covers: Record<string, string>) => line({ covers });
    // a header is left out now and then (every machine is then `all`)
    const headerLines = (covers: Record<string, string>): string[] => (Object.values(covers).every((c) => c === "all") && chance(0.05) ? [] : [header(covers)]);
    const emit = (k: string, expect: Tag["expect"], lines: string[] | Uint8Array, flags = "--verbose") => traces.push({ name, kind: k, expect, flags, lines });

    if (wide) {
      // the input of the created instance left out: a thousand worlds and more, which the check cannot hold
      const { rows } = walk(2, 0);
      const bare = rows.map((r) => { const c = { ...r }; delete c.fields; return c });
      emit("capped", "exit2", [header(fullCovers), ...bare.map(line)]);
      continue;
    }
    if (kind === "snapshot" || kind === "snapshot-corrupt") {
      const { world } = walk(2 + Math.floor(rnd() * 6), 0);
      let rows: Row[] = [...world.rows].map(([ref, row]) => {
        const r: Row = { machine: ref.machine, key: ref.key, to: row.state };
        const fields: Record<string, unknown> = {};
        for (const [k, v] of row.fields) if (chance(0.6) && (v !== null || chance(0.4))) fields[k] = values(v);
        if (Object.keys(fields).length > 0) r.fields = fields;
        if (chance(0.3)) r.at = world.now;
        return r;
      });
      let k = "snapshot";
      if (kind === "snapshot-corrupt") {
        const c = corruptSnapshot(rows);
        if (c !== null) { rows = c; k = "snapshot-corrupt"; }
      }
      const all = Object.fromEntries(machines.map((m) => [m, "snapshot"]));
      if (chance(0.1)) delete all[pick(machines)];
      emit(k, "-", [line({ covers: all }), ...rows.map(line)], "");
      continue;
    }
    if (kind === "empty") {
      emit("empty", "exit2", chance(0.5) ? [header(fullCovers)] : new Uint8Array(0), "");
      continue;
    }
    if (kind === "header-typo") {
      const { rows } = walk(len, 0.5);
      if (rows.length === 0) { kind = "valid"; } else {
        // a header whose key is misspelt, or a headerless trace whose first row has no `machine`
        if (chance(0.5)) emit("header-typo", "exit2", [line({ cover: fullCovers }), ...rows.map(line)], "");
        else { const first = { ...rows[0] }; first.mashine = first.machine; delete first.machine; emit("header-typo", "exit2", [line(first), ...rows.slice(1).map(line)], ""); }
        continue;
      }
    }
    const own = kind === "valid-own";
    const covers: Record<string, string> = own ? Object.fromEntries(machines.map((m) => [m, "own"]))
      : kind === "valid-mixed" ? Object.fromEntries(machines.map((m) => [m, pick(["own", "creation", "all"])])) : fullCovers;
    const { rows } = walk(len, kind === "valid-mixed" ? 0.8 : pick([0.5, 1]));
    if (kind.startsWith("valid")) {
      // what the specification itself did, said as a log would say it: nothing in it is a violation (the properties may be broken by the walk itself, so a program with
      // none is where it is certain)
      emit(kind, noProperties && rows.length > 0 ? "accept" : "-", [...headerLines(covers), ...rows.map(line)]);
      continue;
    }
    const bad = corrupt(kind, rows);
    if (bad === null) { emit("valid", noProperties && rows.length > 0 ? "accept" : "-", [...headerLines(fullCovers), ...rows.map(line)]); continue; }
    // certain: a name the program does not have is refused or judged, whatever the coverage; a state that is no state is no outcome of any command when coverage is complete
    const certain = new Set(["from-unknown", "event-unknown", "payload-unknown", "key-typo", "tx-reappear"]);
    if (complete) certain.add("to-unknown");
    emit(kind, certain.has(kind) ? "detect" : "-", [header(fullCovers), ...bad.map(line)]);
  }

  /** One corruption of the rows of a snapshot. */
  function corruptSnapshot(rows: Row[]): Row[] | null {
    const out = clone(rows);
    if (out.length === 0) return null;
    const i = Math.floor(rnd() * out.length);
    const r = out[i];
    switch (pick(["drop", "to", "field", "key", "dup"])) {
      case "drop": out.splice(i, 1); return out;
      case "to": { const o = states(r.machine as string).filter((s) => s !== r.to); if (o.length === 0) return null; r.to = pick(o); return out; }
      case "field": {
        const f = (r.fields ?? (r.fields = {})) as Record<string, unknown>;
        const k = pick([...program.machine(r.machine as string).context.keys()]);
        const v = f[k];
        f[k] = typeof v === "number" ? v + pick([-1, 1, 2]) : typeof v === "boolean" ? !v : pick([0, 1, 2, null, true]);
        return out;
      }
      case "key": r.key = (r.key as number) + pick([1, 2, 5]); return out;
      default: out.splice(i, 0, { ...r }); return out;
    }
  }
  return traces;
}

Deno.mkdirSync(dir, { recursive: true });
const list: string[] = [];
const tags: string[] = [];
const write = (spec: string, id: string, traces: ReturnType<typeof generate>) => {
  for (const t of traces) {
    const name = `${id}.${t.name}`;
    const bytes = t.lines instanceof Uint8Array ? t.lines : new TextEncoder().encode(t.lines.join("\n") + "\n");
    Deno.writeFileSync(`${dir}/${name}.jsonl`, bytes);
    list.push(`${dir}/${name}.jsonl|${spec}|${name}|${t.flags}`);
    tags.push(`${name}|${t.kind}|${t.expect}`);
  }
};
const complete = (p: Program) => [...p.machines.keys()].every((m) => p.isComplete(m));

const files = [...Deno.readDirSync(programs)].filter((e) => /^p\d+\.json$/.test(e.name)).map((e) => e.name).sort((a, b) => Number(a.slice(1, -5)) - Number(b.slice(1, -5)));
let used = 0;
for (const f of files) {
  const text = Deno.readTextFileSync(`${programs}/${f}`);
  let program: Program;
  try {
    program = parseProgram(text, f);
  } catch (_e) {
    continue; // refused by both kernels' loaders
  }
  if (!chartChecks(program).every((c) => c.ok)) continue;
  used++;
  const id = f.slice(0, -5);
  for (let t = 0; t < perProgram; t++) {
    // the program as it is, with no properties (so that a walk runs on past the first step that breaks one), with its machines' coverage partial (a step nothing explains
    // is then only not covered), or both: a variant for each trace
    const variant = t % 4;
    let spec = `${programs}/${f}`;
    let p = program;
    if (variant > 0) {
      const j = JSON.parse(text);
      if (variant & 1) j.properties = {};
      if (variant & 2) j.coverage = Object.fromEntries(Object.keys(j.machines).map((m) => [m, "partial"]));
      spec = `${dir}/${id}.v${variant}.program.json`;
      Deno.writeTextFileSync(spec, JSON.stringify(j) + "\n");
      p = parseProgram(JSON.stringify(j), spec);
    }
    write(spec, id, generate(p, complete(p), (variant & 1) === 1, seed0 + Number(id.slice(1)) * 7919 + t * 104729, 1, t + Number(id.slice(1)), false).map((x) => ({ ...x, name: `t${t}` })));
  }
}
// the extra programs (a flow written with rules, and with reducers; a program that makes a world set too big to hold) as written
for (const e of extras) {
  const p = await withRules(loadProgram(e));
  const id = e.replace(/^.*\//, "").replace(/\.json$/, "");
  const wide = id === "wide";
  if (!wide && !chartChecks(p).every((c) => c.ok)) continue;
  used++;
  for (let t = 0; t < perProgram * 2; t++) {
    write(e, id, generate(p, complete(p), false, seed0 + 31 * t + id.length, 1, t, wide).map((x) => ({ ...x, name: `t${t}` })));
  }
}
Deno.writeTextFileSync(`${dir}/list.txt`, list.join("\n") + "\n");
Deno.writeTextFileSync(`${dir}/tags.txt`, tags.join("\n") + "\n");
console.log(`${list.length} traces of ${used} programs`);
