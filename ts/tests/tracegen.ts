// Random traces for the differential run of the two kernels (run.sh): for each program ts/tests/generate.ts wrote, walks of the kernel's own exploration (a random
// enabled command at each step) are written as traces, as a log or a table would show them, and some are corrupted the way a wrong system would be: a step dropped,
// a state or a field changed, two steps swapped, a payload that does not fit, a step repeated, the clock moved. Snapshots (a table read once) are made from the world
// a walk ends in, and corrupted too. A seeded linear congruential generator: the same seed gives the same traces.
//
//   deno run --allow-read --allow-write=<dir> ts/tests/tracegen.ts <seed> <programs dir> <dir> <per program>
//   writes <dir>/<program>.<n>.jsonl, and <dir>/list.txt: one `trace|program|name` line per trace
//
// A program the chart checks refuse is skipped (the kernels are not asked about a program they do not run).
import { chartChecks } from "../explorer.ts";
import { Kernel } from "../kernel.ts";
import type { Cmd, World } from "../kernel.ts";
import { parseProgram } from "../program.ts";
import type { Program, Ref } from "../program.ts";

type Row = Record<string, unknown>;

const [seed0, programs, dir, perProgram] = [Number(Deno.args[0]), Deno.args[1], Deno.args[2], Number(Deno.args[3])];
if (!Number.isInteger(seed0) || !programs || !dir || !Number.isInteger(perProgram)) {
  console.error("usage: tracegen.ts <seed> <programs dir> <dir> <per program>");
  Deno.exit(2);
}

function generate(program: Program, seedStart: number, from: number, n: number): { name: string; lines: string[] }[] {
  let seed = seedStart >>> 0;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const chance = (p: number) => rnd() < p;
  const kernel = new Kernel(program);
  const machines = [...program.machines.keys()];
  const values = (v: unknown) => (v === null || typeof v === "boolean" ? v : Number(v));

  /** A walk of the kernel's exploration: the world after each commit and the rows (a log's) it wrote. */
  function walk(len: number, covers: Record<string, string>): { rows: Row[]; world: World } {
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
        for (const [k, v] of after.fields) if (chance(covers[ref.machine] === "creation" ? 0.8 : 0.5) && (v !== null || chance(0.3))) fields[k] = values(v);
        if (Object.keys(fields).length > 0) row.fields = fields;
        if (group !== null) row.tx = group === null ? null : /^\d+$/.test(group) && chance(0.5) ? Number(group) : group;
        rows.push(row);
      }
      w = o.world;
    }
    return { rows, world: w };
  }

  const states = (m: string) => [...program.machine(m).states.keys()];
  const events = (m: string) => [...program.machine(m).events.keys()];
  /** One corruption of a list of rows (a trace's, or a snapshot's). */
  function corrupt(rows: Row[], snapshot: boolean): Row[] {
    const out = rows.map((r) => ({ ...r, ...(r.payload ? { payload: { ...(r.payload as object) } } : {}), ...(r.fields ? { fields: { ...(r.fields as object) } } : {}) }));
    if (out.length === 0) return out;
    const i = Math.floor(rnd() * out.length);
    const r = out[i];
    const ops = snapshot ? ["drop", "to", "field", "key", "dup"] : ["drop", "to", "from", "field", "swap", "payload", "event", "dup", "at", "tx"];
    switch (pick(ops)) {
      case "drop": out.splice(i, 1); break;
      case "to": r.to = pick(states(r.machine as string)); break;
      case "from": r.from = chance(0.2) ? null : pick(states(r.machine as string)); break;
      case "field": {
        const f = (r.fields ?? (r.fields = {})) as Record<string, unknown>;
        const names = [...program.machine(r.machine as string).context.keys()];
        const k = pick(names);
        const v = f[k];
        f[k] = typeof v === "number" ? v + pick([-1, 1, 2]) : typeof v === "boolean" ? !v : pick([0, 1, 2, null, true]);
        break;
      }
      case "key": r.key = (r.key as number) + pick([1, 2, 5]); break;
      case "swap": if (out.length > 1) { const j = i === 0 ? 1 : i - 1; [out[i], out[j]] = [out[j], out[i]]; } break;
      case "payload": {
        const p = (r.payload ?? (r.payload = {})) as Record<string, unknown>;
        const names = [...program.machine(r.machine as string).events.values()].flatMap((e) => [...e.payload.keys()]);
        if (names.length > 0) { const k = pick(names); const v = p[k]; p[k] = typeof v === "number" ? v + pick([-1, 1, 3]) : typeof v === "boolean" ? !v : pick([0, 1, true, false]); }
        break;
      }
      case "event": r.event = pick(events(r.machine as string)); break;
      case "dup": out.splice(i, 0, { ...r }); break;
      case "at": r.at = (r.at as number) + pick([-1, 1, 5]); break;
      case "tx": r.tx = r.tx === undefined ? "g" : undefined; if (r.tx === undefined) delete r.tx; break;
    }
    return out;
  }

  const line = (o: unknown) => JSON.stringify(o);
  const traces: { name: string; lines: string[] }[] = [];
  for (let t = from; t < from + n; t++) {
    const covers: Record<string, string> = {};
    const mode = t % 7;
    for (const m of machines) covers[m] = mode === 4 ? pick(["own", "creation", "all"]) : mode === 5 ? "own" : "all";
    if (mode === 6) {
      // a snapshot: the world a walk ends in, as a table shows it (each instance once)
      const { world } = walk(2 + Math.floor(rnd() * 6), {});
      let rows: Row[] = [...world.rows].map(([ref, row]) => {
        const r: Row = { machine: ref.machine, key: ref.key, to: row.state };
        const fields: Record<string, unknown> = {};
        for (const [k, v] of row.fields) if (chance(0.6) && (v !== null || chance(0.4))) fields[k] = values(v);
        if (Object.keys(fields).length > 0) r.fields = fields;
        if (chance(0.3)) r.at = world.now;
        return r;
      });
      if (chance(0.5)) rows = corrupt(rows, true);
      const all = Object.fromEntries(machines.map((m) => [m, "snapshot"]));
      if (chance(0.1)) delete all[pick(machines)];
      traces.push({ name: `t${t}`, lines: [line({ covers: all }), ...rows.map(line)] });
      continue;
    }
    let { rows } = walk(2 + Math.floor(rnd() * 7), covers);
    if (t >= 1 && t % 7 >= 2 && t % 7 !== 6 && chance(0.7)) rows = corrupt(rows, false);
    else if (t % 7 === 1) rows = corrupt(rows, false);
    // a trace may be left without a header, or with covers only for some of the machines
    const header = chance(0.05) ? [] : [line({ covers: chance(0.15) ? Object.fromEntries(Object.entries(covers).filter(() => chance(0.5))) : covers })];
    traces.push({ name: `t${t}`, lines: [...header, ...rows.map(line)] });
  }
  return traces;
}

Deno.mkdirSync(dir, { recursive: true });
const list: string[] = [];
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
    // the program itself, with no properties (so that a trace runs on past the first step that breaks one), with its machines' coverage partial (a step nothing explains is then
    // only not covered), or both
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
    for (const tr of generate(p, seed0 + Number(id.slice(1)) * 7919 + t * 104729, t, 1)) {
      const name = `${id}.${tr.name}`;
      Deno.writeTextFileSync(`${dir}/${name}.jsonl`, tr.lines.join("\n") + "\n");
      list.push(`${dir}/${name}.jsonl|${spec}|${name}`);
    }
  }
}
Deno.writeTextFileSync(`${dir}/list.txt`, list.join("\n") + "\n");
console.log(`${list.length} traces of ${used} programs`);
