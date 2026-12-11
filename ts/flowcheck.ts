// A flow's check.json (schema/check.cue, exported): what the replay needs of it: the replay bounds, what is not compared, the faults and the declared give-ups.
import { cmpStr } from "./fmt.ts";

export class CheckError extends Error {}

export type FaultAfter = "unchanged" | "retryable";

export type FlowCheck = {
  flow: string;
  depth: number;
  prefix: number;
  suffix: number;
  /** machine -> the fields left out of the comparison. */
  exclude: Map<string, Set<string>>;
  /** outside call label -> what must hold after it failed. */
  faults: Map<string, FaultAfter>;
  /** outside call labels whose answer may also be lost after the call took effect (check.cue faults: lost). */
  lost: Set<string>;
  /** outside call labels that may also time out before they take effect, and take it after the command (check.cue faults: late). */
  late: Set<string>;
  /** outside call labels that may also never answer, until the code gives them up by its own deadline (check.cue faults: stall). */
  stall: Set<string>;
  reactions: { effect: string; event: string }[];
  /** env events whose writer may give up on a lost race. */
  aborts: Set<string>;
  /** outside-call labels a command may be unable to be held before. */
  unpausable: Set<string>;
};

// deno-lint-ignore no-explicit-any
type Json = any;

export function parseCheck(text: string, source: string): FlowCheck {
  let n: Json;
  try {
    n = JSON.parse(text);
  } catch (e) {
    const at = /position (\d+)/.exec(e instanceof Error ? e.message : "");
    throw new CheckError(`${source}: not JSON${at === null ? "" : ` at position ${at[1]}`}`);
  }
  const fail = (m: string): never => {
    throw new CheckError(`${source}: ${m}`);
  };
  if (n === null || typeof n !== "object" || Array.isArray(n)) fail("a check is a JSON object");
  const replay = n.replay;
  if (replay === undefined || replay === null || typeof replay !== "object") fail("no replay bounds");
  const int = (v: Json, what: string, dflt?: number): number => {
    if (v === undefined && dflt !== undefined) return dflt;
    if (!Number.isSafeInteger(v)) return fail(`${what} is not an integer`);
    return v;
  };
  const exclude = new Map<string, Set<string>>();
  for (const [m, v] of Object.entries<Json>(n.observe ?? {})) exclude.set(m, new Set<string>(v?.exclude ?? []));
  const faults = new Map<string, FaultAfter>();
  const lost = new Set<string>();
  const late = new Set<string>();
  const stall = new Set<string>();
  for (const [label, v] of Object.entries<Json>(n.faults ?? {})) {
    const after = v?.after ?? "unchanged";
    if (after !== "unchanged" && after !== "retryable") fail(`faults.${label}.after: ${after} is neither unchanged nor retryable`);
    faults.set(label, after);
    const l = v?.lost;
    if (l === "retryable") lost.add(label);
    else if (l !== undefined) {
      fail(`faults.${label}.lost: ${l} is not retryable (the call took effect, so the world is never the one before the command: retryable is the only rule for a lost answer)`);
    }
    const st = v?.stall;
    if (st === true) stall.add(label);
    else if (st !== undefined) {
      fail(`faults.${label}.stall: ${st} is not true (a stalled call never reached the outside: it is judged by the label's after, once the code gave it up)`);
    }
    const t = v?.late;
    if (t === "retryable") late.add(label);
    else if (t !== undefined) {
      fail(`faults.${label}.late: ${t} is not retryable (the call takes effect after the code gave up on it, so once it lands the world is never the one before the command: retryable is the only rule for a late effect)`);
    }
  }
  const reactions = (n.reactions ?? []).map((r: Json) => ({ effect: String(r.effect), event: String(r.event) }));
  return {
    flow: String(n.flow ?? ""),
    depth: int(replay.depth, "replay.depth"),
    prefix: int(replay.interleave?.prefix, "replay.interleave.prefix", 3),
    suffix: int(replay.interleave?.suffix, "replay.interleave.suffix", 2),
    exclude,
    faults,
    lost,
    late,
    stall,
    reactions,
    aborts: new Set<string>((n.aborts ?? []).map(String)),
    unpausable: new Set<string>((n.unpausable ?? []).map(String)),
  };
}

/** The faults sorted by label, for a message. */
export const faultLabels = (c: FlowCheck): string => [...c.faults.keys()].sort(cmpStr).join(", ");
