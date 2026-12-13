// `spectron replay`: one row of check 2 (sequential or under faults) against the code behind an adapter. It starts the adapter (or serves the process that started
// the tool), negotiates what it can do, runs the replay and returns the exit status and the report. What the adapter cannot do is said, never passed over.
import { createHash } from "node:crypto";
import { AdapterClient, AdapterError, ChildTransport, DEFAULT_TIMEOUT_MS, hangTooLong, ParentTransport, splitCommand } from "./adapter.ts";
import type { AdapterInfo, Channel, Hello, Transport } from "./adapter.ts";
import type { FlowCheck } from "./flowcheck.ts";
import { Replay, ReplayError, replayText } from "./replay.ts";
import { InterReplay, interOptions, interText } from "./interleave.ts";
import { scenarioOf } from "./testexport.ts";
import type { ReplayBounds } from "./replay.ts";
import type { Program } from "./program.ts";
import type { ReportOptions } from "./reportopts.ts";
import { VERSION } from "./version.ts";

export type Mode = "seq" | "inter" | "fault";
export const MODES: readonly string[] = ["seq", "inter", "fault"];

/** The exit status of a row the adapter cannot run and the user said to skip: not a pass (0), not an error (2). */
export const EXIT_SKIPPED = 3;

export type Connect = { cmd: string; channel?: Channel } | { parent: true } | { transport: Transport };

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
  /** The time the adapter has for a request, and for each item of one (default: what it declares, else 10 s). */
  timeoutMs?: number;
  /** What a command may make no progress for, in milliseconds, in an interleaved row (default 2000): sent to the adapter with `start`, so both wait the same. */
  hangMs?: number;
  /** A row the adapter cannot run is skipped (exit 3, said), not an error. */
  skipUnsupported?: boolean;
  /** Interleaved rows: do not stop at the first world difference; list every distinct one with its count. */
  all?: boolean;
  /** What the report is asked to add (`--where`). */
  report?: ReportOptions;
  /** `--test`: the failing test of the difference found, as the adapter writes it (capability `test`, protocol 1.3). */
  test?: boolean;
};

export type ReplayOutcome = {
  exit: number; text: string; warnings: string[];
  /** With `--test`: the failing test of the difference found (the name of the file the adapter gives it and its text), or `{none}` why none was exported. */
  test?: { file: string; text: string } | { none: string };
};

/** What a mode needs of an adapter: capability names. */
/** What a stalled call's item may take besides the time it is held (twice: held, then waited for to leave): the command's own work. */
const STALL_COMMAND_MS = 500;

const NEEDS: Record<Mode, string[]> = { seq: ["snapshot"], fault: ["snapshot", "points", "fault"], inter: ["snapshot", "points", "pause"] };

/** Starts the adapter, or takes the process that started the tool for it. Needs the right to write (the named pipes of the channel) and to run. */
export async function connectAdapter(c: Connect, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Transport> {
  void timeoutMs;
  if ("transport" in c) return c.transport;
  if ("parent" in c) return new ParentTransport();
  return (c.channel ?? "pipes") === "stdio" ? ChildTransport.spawn(splitCommand(c.cmd)) : await ChildTransport.spawnPipes(splitCommand(c.cmd));
}

/** The digest of the adapter's sources: SHA-256 over `name<TAB>sha-256` lines in the order of the names. */
export function sourcesDigest(sources: Map<string, string>): string | null {
  if (sources.size === 0) return null;
  const h = createHash("sha256");
  for (const name of [...sources.keys()].sort()) h.update(`${name}\t${sources.get(name)}\n`);
  return h.digest("hex");
}

/** An adapter that is running and has said what it is. */
export type Session = { client: AdapterClient; hello: Hello };

/** The first half: the adapter is told which program the row is run against and says what it can do. */
export async function openSession(transport: Transport, programSha: string, timeoutMs?: number): Promise<Session> {
  const client = new AdapterClient(transport, timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    return { client, hello: await client.hello(programSha, VERSION) };
  } catch (e) {
    await client.abandon();
    throw e;
  }
}

/** Runs the row on a session. */
export async function runSession(session: Session, req: ReplayRequest): Promise<ReplayOutcome> {
  const { client, hello } = session;
  const warnings: string[] = [];
  try {
    const info = hello.adapters.get(req.adapter);
    if (info === undefined) {
      await client.abandon();
      throw new AdapterError(`the adapter does not know ${JSON.stringify(req.adapter)} (it knows: ${[...hello.adapters.keys()].join(", ") || "none"})`);
    }
    if (req.mutant !== null && !info.mutants.includes(req.mutant)) {
      await client.abandon();
      throw new AdapterError(`the adapter ${req.adapter} declares no code mutant ${JSON.stringify(req.mutant)} (it declares: ${info.mutants.join(", ") || "none"})`);
    }
    // the time an item has: what the user said, else what the adapter says it needs, else the default
    client.timeoutMs = req.timeoutMs ?? info.itemTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const skipped = async (what: string): Promise<ReplayOutcome> => {
      const w = await client.bye();
      if (w !== null) warnings.push(w);
      return req.skipUnsupported ? { exit: EXIT_SKIPPED, text: `skipped: ${what}\n`, warnings } : { exit: 2, text: `error: ${what}\n`, warnings };
    };
    const losing = req.mode === "fault" && (req.check?.lost.size ?? 0) > 0;
    const lating = req.mode === "fault" && (req.check?.late.size ?? 0) > 0;
    const stalling = req.mode === "fault" && (req.check?.stall.size ?? 0) > 0;
    // [declared in the check, capability, what the row has, the faults key]
    const kinds: [boolean, string, string, string][] = [[losing, "lose", "lost responses", "lost"], [lating, "late", "late effects", "late"], [stalling, "stall", "stalled calls", "stall"]];
    const missing = [...NEEDS[req.mode], ...kinds.filter(([on]) => on).map(([, c]) => c)].filter((c) => !info.capabilities.has(c));
    if (missing.length > 0) {
      const extra = kinds.filter(([on, c]) => on && missing.includes(c));
      const what = extra.length > 0 && extra.length === missing.length
        ? `fault rows with ${extra.map((k) => k[2]).join(" and ")} (check.cue faults: ${extra.map((k) => k[3]).join(", ")}) are not supported by this adapter (it does not declare ${extra.map((k) => k[1]).join(", ")})`
        : req.mode === "seq" && missing.includes("snapshot")
        ? `${req.mode} rows need the capability snapshot, which this adapter does not declare (this version of the tool does not replay a path to restore a state)`
        : `${req.mode} rows are not supported by this adapter (it does not declare ${missing.join(", ")})`;
      return await skipped(what);
    }
    // a test is the adapter's to write, and only an adapter that says it can is asked
    if (req.test === true && !info.capabilities.has("test")) {
      await client.abandon();
      throw new ReplayError(`replay --test needs an adapter that declares the capability test (spectron-adapter/1.3); ${req.adapter} does not`);
    }
    client.changes = info.capabilities.has("changes");
    client.code = info.code;
    // what a report with --where can ask of the adapter: sites and lines are the adapter's word, and are asked for only when it declares them and the files they name (code)
    let report = req.report;
    if (report !== undefined && report.where) {
      for (const c of ["sites", "lines"]) if (info.capabilities.has(c) && info.code.size === 0) warnings.push(`the adapter declares ${c} and no code (the files of the code under test): ${c} is not asked for`);
      report = { ...report, sites: info.capabilities.has("sites") && info.capabilities.has("points") && info.code.size > 0, lines: info.capabilities.has("lines") && info.code.size > 0 };
    }
    if (req.hangMs !== undefined) client.hangMs = req.hangMs;
    if (stalling && client.hangMs * 2 + STALL_COMMAND_MS >= client.timeoutMs) {
      await client.abandon();
      throw new ReplayError(`the time a stalled call is held (${client.hangMs} ms, --hang-ms) is too long for the time the adapter has for a request (${client.timeoutMs} ms): a stalled call waits that long and is then unwound, and the adapter may wait that long again for the code's thread to leave, so twice the first and ${STALL_COMMAND_MS} ms for the command itself must be less than the second`);
    }
    const tooLong = req.mode === "inter" ? hangTooLong(client.hangMs, client.timeoutMs) : null;
    if (tooLong !== null) {
      await client.abandon();
      throw new ReplayError(tooLong);
    }
    await client.open(req.adapter, req.mutant, `opening ${req.adapter}${req.mutant === null ? "" : `~${req.mutant}`}`);
    if (!info.capabilities.has("fingerprint")) warnings.push("the adapter declares no fingerprint: what it observes stands for its state, and state it hides is not checked");
    const faults = req.check?.faults ?? new Map();
    const identity = { implementation: hello.implementation, sources: sourcesDigest(info.sources) };
    let failure, text;
    /** The replay that found the difference, whatever its mode: the scenario of a test is made of its paths and its worlds. */
    let row: Replay | InterReplay;
    if (req.mode === "inter") {
      const inter = new InterReplay(req.program, client, req.adapter + (req.mutant === null ? "" : `~${req.mutant}`), req.check?.exclude ?? new Map(), req.bounds, {
        batch: info.capabilities.has("batch"), variants: info.capabilities.has("variants"), fingerprint: info.capabilities.has("fingerprint"), maxItems: info.maxItems,
      }, interOptions(req.check, req.all ?? false));
      if (report !== undefined) inter.report = report;
      row = inter;
      failure = await inter.interleaved();
      text = await interText(inter, req.specPath, failure, identity);
    } else {
      const replay = new Replay(req.program, client, req.adapter + (req.mutant === null ? "" : `~${req.mutant}`), req.check?.exclude ?? new Map(), req.bounds, faults, {
        batch: info.capabilities.has("batch"), variants: info.capabilities.has("variants"), fingerprint: info.capabilities.has("fingerprint"), maxItems: info.maxItems,
        lost: req.mode === "fault" ? req.check?.lost : undefined,
        late: req.mode === "fault" ? req.check?.late : undefined,
        stall: req.mode === "fault" ? req.check?.stall : undefined,
      });
      if (report !== undefined) replay.report = report;
      row = replay;
      failure = req.mode === "seq" ? await replay.sequential() : await replay.faults();
      text = await replayText(replay, req.mode, req.specPath, failure, identity);
    }
    warnings.push(...client.notes);
    // the test is asked for while the adapter is still there, once the report of the difference says what it found
    let test: ReplayOutcome["test"];
    if (req.test === true) {
      if (failure === null) test = { none: "the code conforms" };
      else {
        const scenario = scenarioOf(failure, row, req.specPath, req.programSha, text, client.hangMs);
        if ("unsupported" in scenario) test = { none: scenario.unsupported };
        else {
          const t = await client.test(req.adapter, req.mutant, scenario as unknown as Record<string, unknown>, "the failing test");
          test = "unsupported" in t ? { none: `the adapter exports no test of this kind: ${t.unsupported}` } : t;
        }
      }
    }
    const w = await client.bye();
    if (w !== null) warnings.push(w);
    return { exit: failure === null ? 0 : 1, text, warnings, ...(test === undefined ? {} : { test }) };
  } catch (e) {
    await client.abandon();
    throw e;
  }
}

/** Both halves: the adapter is started, and the row is run on it. */
export async function replayRow(req: ReplayRequest): Promise<ReplayOutcome> {
  const transport = await connectAdapter(req.connect, req.timeoutMs);
  const session = await openSession(transport, req.programSha, req.timeoutMs);
  // the adapter has answered, so it holds the channel: what the tool made for it can go
  session.client.cleanup();
  return await runSession(session, req);
}

export type { AdapterInfo };
export { AdapterError, ReplayError };
