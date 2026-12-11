// Rules are named by what they are, not by joining their parts' names: a machine whose guards and action lists would collide under a joined name
// gets a rule each, and each arrow runs its own. `collisionChecks` says, for each, whether an arrow ran its own rule (a unit case, ts/tests/cases/oracle.json).
import { compileMechaReducer } from "pronto/mecha-reducer.ts";
import { instrument } from "omnishell/instrument.ts";
import { mechaExecutor } from "omnishell/test/mecha-local.ts";
import { build } from "./reducer.ts";

const ev = { tier: "outside", payload: { v: "int" } };
const machine = {
  config: {
    id: "clash", initial: "s1",
    states: {
      s1: { on: { e: [{ target: "t", actions: ["a_b"] }] } },
      s2: { on: { e: [{ target: "t", actions: ["a", "b"] }] } },
      s3: { on: { y_z: [{ target: "t", guard: "x" }] } },
      s4: { on: { z: [{ target: "t", guard: "x_y" }] } },
      t: { type: "final" },
    },
  },
  setup: {
    types: { key: "id", context: { id: "int", x: "int", y: "int" }, events: { e: ev, y_z: ev, z: ev } },
    guards: { x: { spec: { cmp: ["==", "$event.v", 1] } }, x_y: { spec: { cmp: ["==", "$event.v", 2] } } },
    actions: { a_b: [{ set: { x: 1 } }], a: [{ set: { y: 3 } }], b: [{ set: { y: 3 } }] },
    reads: {},
  },
};
export async function collisionChecks(): Promise<[string, boolean][]> {
  const built = build(machine, new Set());
  const compiled = await compileMechaReducer(built.spec, built.source, { instrument, ses: "" });
  const step = await mechaExecutor(compiled.source, built.spec.fuel);
  // deno-lint-ignore no-explicit-any
  const run = (phase: string, event: string, v: number): any =>
    step({ state: { phase, id: 1, x: 0, y: 0 }, event: { kind: event, payload: { v } }, context: { actor: "a", tier: "omnishell", now: 0 }, viewers: [] });
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const checks: [string, boolean][] = [
    ["an action list of one name sets x", same(run("s1", "e", 0).state, { phase: "t", id: 1, x: 1, y: 0 })],
    ["an action list of two names sets y", same(run("s2", "e", 0).state, { phase: "t", id: 1, x: 0, y: 3 })],
    ["guard x on y_z holds for 1", run("s3", "y_z", 1).kind === "accepted" && run("s3", "y_z", 2).kind === "rejected"],
    ["guard x_y on z holds for 2", run("s4", "z", 2).kind === "accepted" && run("s4", "z", 1).kind === "rejected"],
  ];
  return checks;
}
