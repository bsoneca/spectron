// Which arrow and which guard decided: one command is committed again on a kernel of its own with an observer set, and the arrows it tried, each guard's verdict and the
// values the guard was evaluated on are recorded. This is what `--where` prints as `@spec` lines. The kernel is the one the checks use; the observer is free when it is not set.
import type { V } from "./fmt.ts";
import { Kernel } from "./kernel.ts";
import type { Cmd, Delivery, Tried, World } from "./kernel.ts";
import type { Expr, MachineDef, Program, Spec } from "./program.ts";
import type { Positions } from "./positions.ts";

export type Decision = {
  ref: string;
  /** The arrow (`machine.state.event#index`), or for the outcomes that name no arrow, `machine.state.event`. */
  id: string;
  outcome: "holds" | "fails" | "taken" | "ignored" | "final" | "no-arrow" | "none-held" | "spawned";
  machine: string;
  state: string;
  event?: string;
  guard?: string;
  operands?: string;
  target?: string;
  /** `file:line` in the specification, when the positions place it. */
  at: string | null;
};

/** The deliveries one command makes, in order (a create and an advance make none that a report points at). */
export function explain(program: Program, world: World, cmd: Cmd): Delivery[] {
  if (cmd.k === "create" || cmd.k === "advance") return [];
  const kernel = new Kernel(program);
  const out: Delivery[] = [];
  kernel.observer = (d) => out.push(d);
  try {
    kernel.commit(world, cmd);
  } finally {
    kernel.observer = null;
  }
  return out;
}

const val = (v: V | undefined): string => (v === null || v === undefined ? "absent" : String(v));

function exprText(kernel: Kernel, e: Expr, t: Tried): string {
  const v = kernel.operand(e, t.fields, t.payload, t.reads, t.now);
  switch (e.k) {
    case "now": return `$now=${val(v)}`;
    case "event": return `$event.${e.name}=${val(v)}`;
    case "own": return `${e.name}=${val(v)}`;
    case "read": return `${e.read}.${e.field}=${val(v)}`;
    case "lit": return val(v);
  }
}

/** The operands a guard was evaluated on, as text: `$event.canceled_at=0 >= shipped_at=1`. An absent value is written `absent`. */
export function operandsText(kernel: Kernel, spec: Spec, t: Tried, m: MachineDef): string {
  switch (spec.k) {
    case "cmp": return `${exprText(kernel, spec.a, t)} ${spec.op} ${exprText(kernel, spec.b, t)}`;
    case "event": return `$event.${spec.event}=${val(t.payload.get(spec.event))}`;
    case "field": return `${spec.field}=${val(t.fields.get(spec.field))}`;
    case "exists": return `exists ${spec.read} (${(t.reads.get(spec.read) ?? []).length} found)`;
    case "not": return `not (${operandsText(kernel, spec.spec, t, m)})`;
    case "all": return `(${spec.specs.map((x) => operandsText(kernel, x, t, m)).join(" and ")})`;
    case "any": return `(${spec.specs.map((x) => operandsText(kernel, x, t, m)).join(" or ")})`;
    case "rule": {
      // a rule sees the declared event fields, and the whole context
      const parts: string[] = [];
      if (spec.event.length > 0) parts.push(`event.${spec.event.map((f) => `${f}=${val(t.payload.get(f))}`).join(", event.")}`);
      parts.push(`context ${[...m.context.keys()].map((f) => `${f}=${val(t.fields.get(f))}`).join(", ")}`);
      if (spec.clock) parts.push(`$now=${t.now}`);
      return `rule(${parts.join("; ")})`;
    }
  }
}

/** What the deliveries decided, one entry per guard tried and one for how each delivery ended, with the specification's line for each. */
export function decisions(program: Program, pos: Positions, ds: Delivery[]): Decision[] {
  const kernel = new Kernel(program);
  const out: Decision[] = [];
  for (const d of ds) {
    const m = program.machine(d.ref.machine);
    if (d.k === "spawn") { out.push({ ref: d.ref.name, id: m.name, outcome: "spawned", machine: m.name, state: d.state, at: null }); continue; }
    const at = `${m.name}.${d.state}`;
    for (const t of d.tried) {
      const spec = m.guards.get(t.guard)!.spec;
      out.push({
        ref: d.ref.name, id: `${at}.${d.event}#${t.arrow}`, outcome: t.holds ? "holds" : "fails", machine: m.name, state: d.state, event: d.event, guard: t.guard,
        operands: operandsText(kernel, spec, t, m), at: pos.guards[`${m.name}.${t.guard}`] ?? null,
      });
    }
    const base = { ref: d.ref.name, machine: m.name, state: d.state, event: d.event };
    switch (d.outcome) {
      case "taken": out.push({ ...base, id: `${at}.${d.event}#${d.arrow}`, outcome: "taken", target: d.target!, at: pos.arrows[`${at}.${d.event}#${d.arrow}`] ?? null }); break;
      case "ignored": out.push({ ...base, id: `${at}.${d.event}`, outcome: "ignored", at: pos.ignores[`${at}.${d.event}`] ?? null }); break;
      case "final": out.push({ ...base, id: at, outcome: "final", at: pos.states[at] ?? null }); break;
      case "no-arrow": out.push({ ...base, id: `${at}.${d.event}`, outcome: "no-arrow", at: pos.states[at] ?? null }); break;
      case "none-held": out.push({ ...base, id: `${at}.${d.event}`, outcome: "none-held", at: pos.states[at] ?? null }); break;
    }
  }
  return out;
}

/** The decision as a `--where` line, without its `@spec ` mark: what was decided, and, when the positions place it, where. `who` is A or B in an interleaving. */
export function decisionText(d: Decision, who?: string): string {
  const head = who === undefined ? d.ref : `${who} ${d.ref}`;
  let body: string;
  switch (d.outcome) {
    case "holds": case "fails": body = `${head} ${d.id} ${d.guard} ${d.outcome}: ${d.operands}`; break;
    case "taken": body = `${head} ${d.id} taken -> ${d.target}`; break;
    case "ignored": body = `${head} ${d.machine}.${d.state}.${d.event} ignored`; break;
    case "no-arrow": body = `${head} ${d.machine}.${d.state}: no arrow of ${d.event}`; break;
    case "none-held": body = `${head} ${d.machine}.${d.state}: no arrow of ${d.event} holds`; break;
    case "final": body = `${head} ${d.machine}.${d.state} is final`; break;
    case "spawned": body = `${head} spawned in ${d.state}`; break;
  }
  return d.at === null ? body : `${body}  ${d.at}`;
}

/** The `@spec` line of a decision. */
export const decisionLine = (d: Decision, who?: string): string => `@spec ${decisionText(d, who)}`;

/** The `@spec` lines of one command run from a world. `who` is A or B in an interleaving. */
export function specLines(program: Program, pos: Positions, world: World, cmd: Cmd, who?: string): string[] {
  return decisions(program, pos, explain(program, world, cmd)).map((d) => decisionLine(d, who));
}
