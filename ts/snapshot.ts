// Check 3, `covers: snapshot`: a table read once (each instance with its fields and its current state, no history). The question is only: does some world the
// specification reaches within its bounds show these rows? A breadth-first search from the empty world, so the witness is a shortest command sequence. Order, path,
// the outbox and the properties are not judged (check 1 judges properties).
import { digest, Kernel } from "./kernel.ts";
import type { Cmd, World } from "./kernel.ts";
import { cmpStr, show } from "./fmt.ts";
import type { Header, TraceRow } from "./trace.ts";
import { TraceError } from "./trace.ts";
import type { Program, Ref } from "./program.ts";

export type SnapshotResult = {
  program: Program;
  header: Header;
  rows: TraceRow[];
  /** The commands that lead to a world showing every row (empty when the snapshot is the empty world); null when none was found. */
  witness: Cmd[] | null;
  worlds: number;
  /** Rows that no world searched shows, even on their own. */
  unmatched: TraceRow[];
  /** Why the snapshot cannot be searched with these bounds (exit 2). */
  outOfBounds: string | null;
};

export const snapshotExit = (r: SnapshotResult): number => (r.outOfBounds !== null ? 2 : r.witness !== null ? 0 : 1);

type Shown = { state: string; fields: ReadonlyMap<string, number | boolean | null> } | undefined;

export function checkSnapshot(program: Program, header: Header, rows: TraceRow[], path: string): SnapshotResult {
  const kernel = new Kernel(program);
  const undecided = (outOfBounds: string): SnapshotResult => ({ program, header, rows, witness: null, worlds: 0, unmatched: [], outOfBounds });
  const shows = (row: Shown, r: TraceRow): boolean => row !== undefined && row.state === r.to && [...r.fields].every(([k, v]) => (row.fields.get(k) ?? null) === v);

  for (const r of rows) if (!program.machines.has(r.machine)) throw new TraceError(`${path}:${r.line}: no machine ${r.machine} in the specification`);
  for (const c of header.covers.keys()) if (!program.machines.has(c)) throw new TraceError(`${path}:${header.line}: covers names the machine ${c}, which is not in the specification`);
  // every machine of the program must be named: an unlisted one would be an empty table, and every world with one of its rows would be pruned
  for (const mn of program.machines.keys()) {
    if (!header.covers.has(mn)) throw new TraceError(`${path}:${header.line}: the header's covers does not list the machine ${mn}: a snapshot names every machine of the specification (one left out would be taken as an empty table)`);
  }
  const refOf = (r: TraceRow): Ref => program.ref(r.machine, r.key);
  const seenRefs = new Set<Ref>();
  for (const r of rows) if (seenRefs.size === seenRefs.add(refOf(r)).size) throw new TraceError(`${path}:${r.line}: ${refOf(r).name} appears twice: a snapshot holds each instance once`);
  // outside-spawned instances are created with the next unused key, up to the bound
  for (const [mn, m] of program.machines) {
    const mine = rows.filter((r) => r.machine === mn);
    if (m.spawnedBy === "outside" && mine.length > program.bounds.instances) return undecided(`the snapshot has ${mine.length} ${mn} rows and the bounds allow ${program.bounds.instances}`);
    const keys = mine.map((r) => r.key).sort((a, b) => a - b);
    if (m.spawnedBy === "outside" && !keys.every((k, i) => k === i + 1)) {
      return undecided(`the keys of ${mn} are [${keys.join(", ")}], and the specification creates keys 1..n in order`);
    }
  }
  // a value no world within the bounds can hold is not a violation of the specification: the search cannot decide it
  for (const r of rows) {
    const why = outsideBounds(program, r);
    if (why !== null) return undecided(why);
  }
  const byRef = new Map<Ref, TraceRow>(rows.map((r) => [refOf(r), r]));
  const finals = new Map<string, Set<string>>();
  for (const [mn, m] of program.machines) finals.set(mn, new Set([...m.states.values()].filter((s) => s.final).map((s) => s.name)));
  const everShown = new Set<TraceRow>();
  const limit = program.bounds.depth;

  const parent: number[] = [];
  const cmds: (Cmd | null)[] = [];
  const depths: number[] = [];
  const seen = new Set<string>();
  const queue: [number, World][] = [];
  let head = 0;
  let found = -1;
  let cut: number | null = null; // the first state the depth bound left unexpanded although a command could still move it

  const witnessOf = (i: number): Cmd[] => {
    const out: Cmd[] = [];
    let k = i;
    while (parent[k] >= 0) {
      const c = cmds[k];
      if (c) out.push(c);
      k = parent[k];
    }
    return out.reverse();
  };
  // returns true when the world shows every row (the search ends)
  const add = (w: World, par: number, cmd: Cmd | null): boolean => {
    const d = digest(program, w);
    if (seen.has(d)) return false;
    seen.add(d);
    parent.push(par);
    cmds.push(cmd);
    depths.push(par < 0 ? 0 : depths[par] + 1);
    const idx = parent.length - 1;
    for (const r of rows) if (!everShown.has(r) && shows(w.rows.get(refOf(r)), r)) everShown.add(r);
    if (rows.every((r) => shows(w.rows.get(refOf(r)), r)) && w.rows.size === rows.length) { found = idx; return true; }
    // prune: an instance the snapshot does not have, or a finished one that differs from the snapshot's
    for (const ref of w.rows.keys()) if (!byRef.has(ref)) return false;
    for (const [ref, row] of w.rows) if (finals.get(ref.machine)!.has(row.state) && row.state !== byRef.get(ref)!.to) return false;
    queue.push([idx, w]);
    return false;
  };

  if (!add(kernel.initialWorld(), -1, null)) {
    search: while (head < queue.length) {
      const [index, world] = queue[head++];
      if (limit !== null && depths[index] >= limit) {
        if (cut === null && kernel.enabledCommands(world).some((c) => { const o = kernel.commit(world, c); return o.applied && !seen.has(digest(program, o.world)); })) cut = limit;
        continue;
      }
      for (const cmd of kernel.enabledCommands(world)) {
        const o = kernel.commit(world, cmd);
        if (!o.applied) continue;
        if (add(o.world, index, cmd)) break search;
      }
    }
  }
  const unmatched = found >= 0 ? [] : rows.filter((r) => !everShown.has(r));
  if (found < 0 && cut !== null) {
    return { program, header, rows, witness: null, worlds: parent.length, unmatched, outOfBounds: `the search was cut by bounds.depth ${cut} before it ended: no world within ${cut} commands shows these rows, and a longer one might` };
  }
  return { program, header, rows, witness: found >= 0 ? witnessOf(found) : null, worlds: parent.length, unmatched, outOfBounds: null };
}

/** Why a row's field value cannot be in any world within the bounds (null when it can): an input field takes its domain, any other int the clock or an instance key. */
function outsideBounds(program: Program, r: TraceRow): string | null {
  const m = program.machine(r.machine);
  const b = program.bounds;
  const keys = Array.from({ length: Math.max(b.instances, 0) }, (_, i) => i + 1);
  for (const [name, v] of r.fields) {
    if (v === null || typeof v === "boolean") continue;
    const ty = m.context.get(name);
    const allowed = new Set<number>(
      m.input.includes(name) ? program.domain(name, ty ?? "int").filter((x): x is number => x !== null)
        : name === m.key ? keys
        : b.values.get(name) ?? [...b.clock, ...keys],
    );
    if (!allowed.has(v)) {
      const listed = [...allowed].map(String).sort(cmpStr).join(", ");
      return `line ${r.line}: ${r.machine}/${r.key} ${name}=${v} is outside the bounds (${m.input.includes(name) ? `values of ${name}` : `clock [${b.clock.join(", ")}] and keys 1..${b.instances}`}: ${listed})`;
    }
  }
  return null;
}

export const snapshotRow = (r: TraceRow): string =>
  `${r.machine}/${r.key} ${r.to}` + (r.fields.size === 0 ? "" : ` {${[...r.fields].map(([k, v]) => `${k}=${show(v)}`).join(", ")}}`);
