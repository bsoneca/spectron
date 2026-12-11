// `spectron replay`: one row of check 2 (sequential or under faults) against the code behind an adapter. It starts the adapter (or serves the process that started
// the tool), negotiates what it can do, runs the replay and returns the exit status and the report. What the adapter cannot do is said, never passed over.
import { AdapterClient, AdapterError, ChildTransport, DEFAULT_TIMEOUT_MS, ParentTransport, splitCommand } from "./adapter.ts";
import type { Transport } from "./adapter.ts";
import type { FlowCheck } from "./flowcheck.ts";
import { Replay, ReplayError, replayText } from "./replay.ts";
import type { ReplayBounds } from "./replay.ts";
import type { Program } from "./program.ts";
import { VERSION } from "./version.ts";

export type Mode = "seq" | "inter" | "fault";
export const MODES: readonly string[] = ["seq", "inter", "fault"];

export type Connect = { cmd: string } | { parent: true } | { transport: Transport };

export type ReplayRequest = {
  program: Program;
  /** The hash of the program file `hello` names. */
  programSha: string;
  /** The path the report names for the program (as given). */
  specPath: string;
  mode: Mode;
  adapter: string;
  /** A code mutant of the adapter (`base~flag`): the flag. */
  mutant: string | null;
  check: FlowCheck | null;
  bounds: ReplayBounds;
  connect: Connect;
  timeoutMs?: number;
  /** A row the adapter cannot run is skipped (exit 0, said), not an error. */
  skipUnsupported?: boolean;
};

export type ReplayOutcome = { exit: number; text: string; warnings: string[] };

/** What a mode needs of an adapter: capability names. */
const NEEDS: Record<Mode, string[]> = { seq: ["snapshot"], fault: ["snapshot", "points", "fault"], inter: ["snapshot", "points", "pause"] };

export function adapterTransport(c: Connect): Transport {
  if ("transport" in c) return c.transport;
  if ("parent" in c) return new ParentTransport();
  return ChildTransport.spawn(splitCommand(c.cmd));
}

/** Runs the row. `started` is told once the adapter is running: the tool then gives up the right to start anything else. */
export async function replayRow(req: ReplayRequest, started: () => void = () => {}): Promise<ReplayOutcome> {
  const transport = adapterTransport(req.connect);
  started();
  const client = new AdapterClient(transport, req.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const warnings: string[] = [];
  try {
    const hello = await client.hello(req.programSha, VERSION);
    const info = hello.adapters.get(req.adapter);
    if (info === undefined) {
      await client.abandon();
      throw new AdapterError(`the adapter does not know ${JSON.stringify(req.adapter)} (it knows: ${[...hello.adapters.keys()].join(", ") || "none"})`);
    }
    if (req.mutant !== null && !info.mutants.includes(req.mutant)) {
      await client.abandon();
      throw new AdapterError(`the adapter ${req.adapter} declares no code mutant ${JSON.stringify(req.mutant)} (it declares: ${info.mutants.join(", ") || "none"})`);
    }
    const missing = NEEDS[req.mode].filter((c) => !info.capabilities.has(c));
    if (missing.length > 0) {
      const what = req.mode === "seq" && missing.includes("snapshot")
        ? `${req.mode} rows need the capability snapshot, which this adapter does not declare (this version of the tool does not replay a path to restore a state)`
        : `${req.mode} rows are not supported by this adapter (it does not declare ${missing.join(", ")})`;
      await client.bye();
      if (req.skipUnsupported) return { exit: 0, text: `skipped: ${what}\n`, warnings };
      return { exit: 2, text: `error: ${what}\n`, warnings };
    }
    if (req.mode === "inter") {
      await client.bye();
      const what = "interleaved rows are not run by this version of the tool (they run on the JVM replay: README.md says which checks run where)";
      if (req.skipUnsupported) return { exit: 0, text: `skipped: ${what}\n`, warnings };
      return { exit: 2, text: `error: ${what}\n`, warnings };
    }
    await client.open(req.adapter, req.mutant, `opening ${req.adapter}${req.mutant === null ? "" : `~${req.mutant}`}`);
    if (!info.capabilities.has("fingerprint")) warnings.push("the adapter declares no fingerprint: what it observes stands for its state, and state it hides is not checked");
    const faults = req.check?.faults ?? new Map();
    const replay = new Replay(req.program, client, req.adapter + (req.mutant === null ? "" : `~${req.mutant}`), req.check?.exclude ?? new Map(), req.bounds, faults, {
      batch: info.capabilities.has("batch"), variants: info.capabilities.has("variants"), fingerprint: info.capabilities.has("fingerprint"),
    });
    const failure = req.mode === "seq" ? await replay.sequential() : await replay.faults();
    const text = await replayText(replay, req.mode, req.specPath, failure);
    const w = await client.bye();
    if (w !== null) warnings.push(w);
    return { exit: failure === null ? 0 : 1, text, warnings };
  } catch (e) {
    await client.abandon();
    throw e;
  }
}

export { AdapterError, ReplayError };
