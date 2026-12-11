// Random programs for the differential run of the two kernels (run.sh): each is small enough to explore in a moment, and uses what a program can say: reads with
// `orderBy`, `within` and `match`, spawns, sends, effects, env events, `startIn`, `ignore`, final states, the four kinds of property, depth bounds and, in a program
// of `big` kind, integers beyond 32 bits up to the limit of the range. The generator is a seeded linear congruential one: the same seed gives the same programs.
//
//   deno run --allow-write=<dir> ts/tests/generate.ts <seed> <count> <dir>     writes <dir>/p<n>.json, n from 0; odd n are of the `big` kind
//
// A program the chart checks refuse is a program like another (both kernels must refuse it alike), so nothing is filtered out.

function program(seedStart: number, big: boolean): string {
  let seed = seedStart >>> 0;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
  const chance = (p: number) => rnd() < p;
  // the first outputs of a linear congruential generator seeded with consecutive numbers are close together: they are dropped, so that every number of machines occurs
  for (let i = 0; i < 4; i++) rnd();

  const nM = 1 + Math.floor(rnd() * 3);
  const names = Array.from({ length: nM }, (_, i) => `m${i}`);
  type M = any;
  const ms: Record<string, M> = {};
  const spawned: Record<string, string> = {};
  for (const n of names) spawned[n] = n === "m0" ? "outside" : pick(["outside", "inside"]);
  const ctx: Record<string, Record<string, string>> = {};
  const evs: Record<string, Record<string, any>> = {};
  const states: Record<string, string[]> = {};
  for (const n of names) {
    const c: Record<string, string> = { id: "int" };
    const nf = Math.floor(rnd() * 3);
    for (let i = 0; i < nf; i++) c[`f${i}`] = pick(["int", "bool", "int?"]);
    ctx[n] = c;
    const e: Record<string, any> = {};
    const ne = 1 + Math.floor(rnd() * 3);
    for (let i = 0; i < ne; i++) {
      const tier = pick(["outside", "outside", "inside", "env"]);
      const payload: Record<string, string> = {};
      if (tier === "outside" && chance(0.5)) payload[`p${i}`] = pick(["int", "bool", "int?"]);
      e[`e${i}`] = { tier, payload };
    }
    evs[n] = e;
    states[n] = ["s0", "s1", ...(chance(0.5) ? ["s2"] : []), ...(chance(0.4) ? ["fz"] : [])];
  }
  const lit = () => (big ? pick([0, 1, 2, 2147483648, 4294967297, 9007199254740991, -9007199254740991, -1]) : pick([0, 1, 2]));
  function expr(n: string, payload: Record<string, string>, reads: Record<string, any>, readList: string[]): any {
    const opts: any[] = [lit(), "$now"];
    for (const f of Object.keys(ctx[n])) opts.push(f);
    for (const p of Object.keys(payload)) opts.push(`$event.${p}`);
    for (const r of readList) for (const f of Object.keys(ctx[reads[r].of])) opts.push(`${r}.${f}`);
    return pick(opts);
  }
  function spec(n: string, payload: Record<string, string>, reads: Record<string, any>, readList: string[], d: number): any {
    const k = pick(d > 1 ? ["cmp", "cmp", "field", "event", "exists"] : ["cmp", "cmp", "field", "event", "exists", "not", "all", "anyOf"]);
    if (k === "cmp") return { cmp: [pick(["<", "<=", "==", "!=", ">=", ">"]), expr(n, payload, reads, readList), expr(n, payload, reads, readList)] };
    if (k === "field") { const bs = Object.entries(ctx[n]).filter(([, t]) => t === "bool").map(([f]) => f); return bs.length ? { field: pick(bs) } : { cmp: ["==", lit(), lit()] }; }
    if (k === "event") { const bs = Object.entries(payload).filter(([, t]) => t === "bool").map(([f]) => f); return bs.length ? { event: pick(bs) } : { cmp: ["<", "$now", lit()] }; }
    if (k === "exists") return readList.length ? { exists: pick(readList) } : { cmp: [">=", "$now", 0] };
    if (k === "not") return { not: spec(n, payload, reads, readList, d + 1) };
    return { [k]: [spec(n, payload, reads, readList, d + 1), spec(n, payload, reads, readList, d + 1)] };
  }
  const sends: [string, string][] = [];
  const spawns: string[] = [];
  for (const n of names) {
    const reads: Record<string, any> = {};
    if (chance(0.5)) {
      const of = pick(names);
      const r: any = { of, states: states[of].filter(() => chance(0.6)), match: {} };
      if (r.states.length === 0) r.states = ["s0"];
      const intsOf = Object.entries(ctx[of]).filter(([, t]) => t !== "bool").map(([f]) => f);
      if (chance(0.4)) r.orderBy = pick(Object.keys(ctx[of]));
      if (chance(0.3) && intsOf.length) r.within = { field: pick(intsOf), hours: pick([1, 2]) };
      if (chance(0.3)) { const mine = Object.keys(ctx[n]); const theirs = Object.keys(ctx[of]); r.match = { [pick(theirs)]: pick(mine) }; }
      reads.r0 = r;
    }
    const guards: Record<string, any> = {};
    const actions: Record<string, any[]> = {};
    const cfgStates: Record<string, any> = {};
    let gi = 0, ai = 0;
    for (const s of states[n]) {
      if (s === "fz") { cfgStates[s] = { type: "final" }; continue; }
      const on: Record<string, any[]> = {};
      const ignore: string[] = [];
      for (const [en, e] of Object.entries(evs[n])) {
        const r = rnd();
        if (r < 0.2 && e.tier !== "env") { ignore.push(en); continue; }
        if (r < 0.3 && e.tier === "env") continue;
        const alts: any[] = [];
        const na = 1 + (chance(0.3) ? 1 : 0);
        for (let i = 0; i < na; i++) {
          const t: any = { target: pick(states[n]) };
          if (chance(0.7)) {
            const g = `g${gi++}`;
            const rl = Object.keys(reads).filter(() => chance(0.7));
            guards[g] = { reads: rl, spec: spec(n, e.payload, reads, rl, 0), note: "t" };
            t.guard = g;
          }
          if (chance(0.6)) {
            const a = `a${ai++}`;
            const steps: any[] = [];
            const rl = t.guard ? guards[t.guard].reads : [];
            const fields = Object.keys(ctx[n]).filter((f) => f !== "id");
            if (fields.length && chance(0.7)) steps.push({ set: { [pick(fields)]: expr(n, e.payload, reads, rl) } });
            if (chance(0.4)) steps.push({ effect: pick(["x", "y"]), payload: chance(0.5) ? { v: expr(n, e.payload, reads, rl) } : {} });
            if (chance(0.25)) {
              const tm = pick(names);
              const inside = Object.entries(evs[tm]).filter(([, x]) => x.tier === "inside").map(([k]) => k);
              if (inside.length) { const ev = pick(inside); steps.push({ send: { machine: tm, key: pick(["id", 1, 2, ...(big ? [4294967297, 9007199254740991] : [])]), event: ev } }); sends.push([tm, ev]); }
            }
            if (chance(0.25)) {
              const tm = pick(names);
              if (spawned[tm] === "inside") {
                const input: Record<string, any> = {};
                for (const [f, ty] of Object.entries(ctx[tm])) if (f !== "id" && ty === "int") input[f] = expr(n, e.payload, reads, rl);
                steps.push({ spawn: { machine: tm, key: pick(["id", 1, 2, "$now", ...(big ? [2147483648, 9007199254740991] : [])]), input } });
                spawns.push(tm);
              }
            }
            actions[a] = steps;
            t.actions = [a];
          }
          alts.push(t);
        }
        on[en] = alts;
      }
      cfgStates[s] = { on, ...(ignore.length ? { meta: { ignore } } : {}) };
    }
    const input = spawned[n] === "inside" ? Object.entries(ctx[n]).filter(([f, t]) => f !== "id" && t === "int").map(([f]) => f)
      : Object.keys(ctx[n]).filter((f) => f !== "id" && (ctx[n][f] === "int" || chance(0.5)));
    const startIn = spawned[n] === "outside" && chance(0.3) ? { startIn: ["s0", "s1"] } : {};
    ms[n] = {
      config: { id: n, initial: "s0", ...startIn, states: cfgStates },
      setup: { types: { key: "id", context: ctx[n], spawnedBy: spawned[n], input, events: evs[n] }, reads, guards, actions },
    };
  }
  // repair what the chart checks would refuse: an inside event nobody sends becomes outside; an inside machine nobody spawns, outside
  for (const n of names) {
    for (const [en, e] of Object.entries(evs[n])) if (e.tier === "inside" && !sends.some(([m, x]) => m === n && x === en)) e.tier = "outside";
    if (spawned[n] === "inside" && !spawns.includes(n)) ms[n].setup.types.spawnedBy = "outside";
    // a read no guard uses
    for (const r of Object.keys(ms[n].setup.reads)) if (!Object.values<any>(ms[n].setup.guards).some((g) => g.reads.includes(r))) delete ms[n].setup.reads[r];
  }
  const props: Record<string, any> = {};
  const m0 = names[Math.floor(rnd() * names.length)];
  props.st = { stays: { machine: m0, states: ["s1"] }, note: "t" };
  const effs = Object.values<any>(ms[m0].setup.actions).flat().filter((s: any) => s.effect);
  if (effs.length) props.am = { effect: effs[0].effect, machine: m0, max: 1, note: "t" };
  // tracesTo / fresh on a guarded move
  for (const n of names) for (const s of Object.values<any>(ms[n].config.states)) for (const [en, ts] of Object.entries<any>(s.on ?? {})) for (const t of ts) if (t.guard && !props.tr) {
    const same = "id";
    const every = { machine: pick(names), state: pick(["s1", "s2"].filter((x) => states[n].includes(x))) };
    if (states[every.machine].includes(every.state)) {
      props.tr = { every, tracesTo: { machine: n, event: en, guard: t.guard, same }, note: "t" };
      props.fr = { every, fresh: { machine: n, event: en, guard: t.guard, same, withinHours: 1 }, note: "t" };
    }
  }
  const bounds: any = { instances: pick([1, 2]), contacts: [0, 1], clock: big ? [0, 1, 3000000000, 9007199254740991] : pick([[0], [0, 1], [0, 1, 2]]) };
  const vals: Record<string, number[]> = {};
  if (chance(0.5)) vals.f0 = big ? [1, 4294967297, 9007199254740991] : [1, 2];
  if (Object.keys(vals).length) bounds.values = vals;
  bounds.depth = pick([3, 4, 5]);
  return JSON.stringify({ name: "fz", rules: "t", properties: props, bounds, machines: ms });
}

const [seed, count, dir] = [Number(Deno.args[0]), Number(Deno.args[1]), Deno.args[2]];
if (!Number.isInteger(seed) || !Number.isInteger(count) || count < 0 || !dir) {
  console.error("usage: generate.ts <seed> <count> <dir>");
  Deno.exit(2);
}
Deno.mkdirSync(dir, { recursive: true });
for (let n = 0; n < count; n++) Deno.writeTextFileSync(`${dir}/p${n}.json`, program(seed + n, n % 2 === 1) + "\n");
