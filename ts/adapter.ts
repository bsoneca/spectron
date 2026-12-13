// The tool's side of the adapter protocol `spectron-adapter/1` (docs/adapter-protocol.md): the code under test is a process that speaks JSON lines on its stdin and
// stdout. Every failure of the adapter, or of what it says, is an AdapterError that names the step it happened in: never a verdict, and never a wait for ever.
import { createHash } from "node:crypto";
import { jsonCompact } from "./fmt.ts";
import type { V } from "./fmt.ts";
import { applyChanges, digestOf } from "./canon.ts";
import type { Changes, Observed } from "./canon.ts";
export type { Observed } from "./canon.ts";

export const PROTOCOL = "spectron-adapter/1";

/**
 * The least time an adapter gives a cancelled or finishing command to end before it calls it kept-running (the unwind time is the larger of this and --hang-ms). The hang wait
 * measures how long a command may make no progress, which is the wrong bound for a thread that is ending: under load a 40 ms wait would call a finishing thread kept-running.
 */
export const UNWIND_MIN_MS = 1000;

/** What a request needs beyond its waits: the adapter's last interrupts past the deadline, starting threads, the round trip and the reply. */
export const HANG_SLACK_MS = 100;

/** The unwind time for a hang wait: the time an adapter gives a cancelled or finishing command to end, max(hangMs, UNWIND_MIN_MS). */
export function unwindMs(hangMs: number): number {
  return Math.max(hangMs, UNWIND_MIN_MS);
}

/** Why a hang wait is too long for the time of a request, or null when it fits (docs/adapter-protocol.md, "Time and size"). */
export function hangTooLong(hangMs: number, timeoutMs: number): string | null {
  if (2 * hangMs + unwindMs(hangMs) + HANG_SLACK_MS < timeoutMs) return null;
  return `the time a command may make no progress (${hangMs} ms, --hang-ms) is too long for the time the adapter has for a request (${timeoutMs} ms): a resume may wait for A, ` +
    `for B and then unwind both, so 2 * hang wait + max(hang wait, ${UNWIND_MIN_MS} ms) + ${HANG_SLACK_MS} ms must be less than the time of a request`;
}
/** The environment variables that hand the adapter the two named pipes of its channel (the default for an adapter the tool starts). */
export const ENV_REQUESTS = "SPECTRON_ADAPTER_REQUESTS";
export const ENV_REPLIES = "SPECTRON_ADAPTER_REPLIES";
/** The tool's own pid, handed to every adapter it starts: an adapter killed-parent race (the tool dies before the adapter reads its parent) is then still seen. */
export const ENV_PARENT = "SPECTRON_ADAPTER_PARENT";
export const DEFAULT_TIMEOUT_MS = 10_000;
/** The longest line either side writes: 64 MiB. */
export const MAX_LINE = 64 * 1024 * 1024;
/** The most text one test may carry: 1 MiB. */
export const MAX_TEST = 1024 * 1024;
/** A test's file name: letters, digits, "_", "." and "-", 128 characters at most, never starting with a "-". */
export const TEST_FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const STDERR_LINES = 40;
const ENDED_GRACE_MS = 300;

export class AdapterError extends Error {
  /** The kind an adapter's own error reply gave, when this is one (`unsupported`, `not-found`, ...). */
  kind?: string;
}

/** What an adapter can do, as it declares it in `hello`. */
export type Capability = "snapshot" | "points" | "pause" | "fault" | "lose" | "late" | "stall" | "fingerprint" | "batch" | "variants" | "decide" | "sites" | "lines";
export const CAPABILITIES: readonly string[] = ["snapshot", "points", "pause", "fault", "lose", "late", "stall", "fingerprint", "batch", "variants", "decide", "sites", "lines"];

/** A place in the code under test, as the adapter names it: a file it declared in `code`, a line of it, and the adapter's text for the function. */
export type Site = { file: string; line: number; function: string };

/** The lines of the declared code files that ran while a command was answered: ranges (inclusive, sorted, merged) by file. */
export type CodeLines = Record<string, [number, number][]>;

/** What a path of `code` may be: relative to the adapter's working directory, `/` between its names, no `..`. */
export const goodCodePath = (p: string): boolean => p !== "" && !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.includes("\\") && p.split("/").every((x) => x !== "" && x !== "." && x !== "..");

export type AdapterInfo = {
  capabilities: Set<string>; mutants: string[];
  /** The files the adapter is made of, each with its SHA-256 (hex): what a gate pins. */
  sources: Map<string, string>;
  /** The most items the adapter takes in one `steps` (absent: the tool's own limit). */
  maxItems: number | null;
  /** The time the adapter needs for one item, in ms (absent: 10000). */
  itemTimeoutMs: number | null;
  /** The files of the code under test, each with its SHA-256 (hex), the paths relative to the adapter's working directory (protocol 1.2; empty when none are declared). */
  code: Map<string, string>;
};
export type Hello = { protocol: string; implementation: string; adapters: Map<string, AdapterInfo> };

/** What the code said about one command: applied, refused, aborted (a give-up the adapter declares legal) or crashed. */
export type Reply = { kind: "applied" } | { kind: "refused" | "aborted" | "crashed"; why: string };
export const REPLY_KINDS = ["applied", "refused", "aborted", "crashed"];


export type StepResult = {
  reply: Reply; calls?: string[];
  /** With `sites`: where in the code each call was made, in the order of `calls` (null: the adapter names no place in its `code` files for it). */
  callSites?: (Site | null)[];
  /** With `lines`: the lines of the declared code files that ran while the command was answered. */
  lines?: CodeLines;
  /** With `observeCalls`: the world the code held just before each call, in the order of `calls`. */
  callWorlds?: Observed[];
  /** Which calls a run can be held before (all, unless the adapter says a call cannot be paused at), in the order of `calls`. */
  callPausable?: boolean[];
  injected?: string; observe?: Observed; fingerprint?: string; snap?: number;
  /** For an item with `{stall:k}`: how the stalled call ended. */
  stall?: "cancelled" | "abandoned" | "hung";
  /** A thread or task of the command could not be ended within the bound after its stalled call was ended. */
  leaked?: boolean;
};

/** One command to run: from a snapshot handle (or `current`), with how its outside calls are treated, and what to bring back. */
export type StepItem = {
  /** a handle, or "current": the state the previous item left. */
  from: number | "current";
  /** The command, as the JSON text of its wire form. */
  cmd: string;
  variant: string;
  now: number;
  points: "none" | "record" | { fail: number } | { lose: number } | { late: number } | { stall: number };
  observe: boolean;
  fingerprint: boolean;
  keep: boolean;
  /** The world before each outside call is wanted, with the calls (`points` is `record`, `fail`, `lose` or `late`). */
  observeCalls?: boolean;
  /** Each call is wanted with the place in the code it was made from (capability `sites`; only a report's rerun asks). */
  sites?: boolean;
  /** The lines of the code files that ran are wanted (capability `lines`; only a report's rerun asks). */
  lines?: boolean;
  /** Set by the client: the item's observation is of changes against this world (the one the item starts from). */
  base?: Observed;
};

/** A command that made no progress while the adapter waited for it: the adapter unwound the run and says so. */
export type Hung = { who: "A" | "B"; afterMs: number; leaked: boolean };
/** B made no progress for `afterMs` while A was held: it waits for what A holds. */
export type Blocked = { afterMs: number };
/** What `start` answers: A is held before its call, or A ended first (fewer calls than asked), or A made no progress. */
export type Started =
  | { k: "parked"; label: string; call: number; observe: Observed; lines?: CodeLines }
  | { k: "finished"; reply: Reply; calls: number; lines?: CodeLines }
  | { k: "hung"; hung: Hung };
/** What `resume` answers. */
export type Resumed = { k: "finished"; result: StepResult; /** B's result, when B was blocked and ended after A. */ b?: StepResult } | { k: "hung"; hung: Hung };

/** What the tool reads of, and writes to, an adapter: lines. */
export interface Transport {
  send(line: string): Promise<void>;
  /** The next line, null when the adapter's output ended, "timeout" when none came in `ms`. */
  recv(ms: number): Promise<string | null | "timeout">;
  /** Ends the adapter by force, and everything the tool holds of it. */
  kill(): Promise<void>;
  /** The adapter was asked to end (`bye`): closes what the tool writes, and waits `ms` for it to end. Returns whether it ended, and its exit status. */
  finish(ms: number): Promise<{ ended: boolean; code: number | null }>;
  /** Gives an adapter whose output has just ended up to `ms` to show its exit status. */
  settle(ms: number): Promise<void>;
  /** What to tell about the adapter in an error: its last lines on stderr, its exit status. */
  context(): string;
  /** Removes what the tool made for the channel (named pipes), once the adapter has opened it. Needs the right to write. */
  cleanup(): void;
}

/** A command line as words: spaces separate, single and double quotes group, a backslash takes the next character. No shell is involved. */
export function splitCommand(line: string): string[] {
  const words: string[] = [];
  let cur = "";
  let has = false;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === "'" || c === '"') { quote = c; has = true; }
    else if (c === "\\" && i + 1 < line.length) { cur += line[++i]; has = true; }
    else if (c === " " || c === "\t") { if (has || cur !== "") { words.push(cur); cur = ""; has = false; } }
    else cur += c;
  }
  if (quote !== null) throw new AdapterError(`the adapter command has an unclosed ${quote}: ${line}`);
  if (has || cur !== "") words.push(cur);
  return words;
}

/** Splits bytes read from a stream into lines. */
class LineSplitter {
  /** The pieces of the line that has not ended, and their length. */
  private parts: string[] = [];
  private length = 0;
  private readonly decoder: TextDecoder;
  readonly lines: string[] = [];

  /** `strict`: bytes that are not UTF-8 are an error (the protocol channel); else they are replaced (a log). */
  constructor(strict = false) {
    this.decoder = new TextDecoder("utf-8", { fatal: strict });
  }

  push(chunk: Uint8Array) {
    let text: string;
    try {
      text = this.decoder.decode(chunk, { stream: true });
    } catch {
      throw new AdapterError("the adapter wrote bytes that are not UTF-8 (the protocol is UTF-8 text)");
    }
    let from = 0;
    for (;;) {
      const i = text.indexOf("\n", from);
      if (i < 0) break;
      this.parts.push(text.slice(from, i));
      this.lines.push(this.parts.length === 1 ? this.parts[0] : this.parts.join(""));
      this.parts = [];
      this.length = 0;
      from = i + 1;
    }
    if (from < text.length) { this.parts.push(from === 0 ? text : text.slice(from)); this.length += text.length - from; }
    if (this.length > MAX_LINE) throw new AdapterError(`the adapter wrote a line longer than ${MAX_LINE} characters (64 MiB): a line of the protocol is shorter`);
  }

  /** What is left when the stream ends: text with no end of line. */
  rest(): string {
    let tail = "";
    try { tail = this.decoder.decode(); } catch { /* not UTF-8 */ }
    return this.parts.join("") + tail;
  }
}

type Chunk = ReadableStreamReadResult<Uint8Array>;

/** Reads lines from a stream; a read that is pending is kept, so that a timeout loses nothing. */
class LineReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly split = new LineSplitter(true);
  private pending: Promise<Chunk> | null = null;
  private done = false;
  private endedAt: number | null = null;

  /** `ended`: resolves when the process that writes the stream has ended: a stream nobody can close (a named pipe the tool holds both ends of) then ends a moment later. */
  constructor(stream: ReadableStream<Uint8Array>, ended?: Promise<unknown>) {
    ended?.then(() => { this.endedAt = Date.now(); });
    this.reader = stream.getReader();
    // a read is always outstanding, so that an adapter that writes while the tool is busy is not held up by a full pipe
    this.pending = this.reader.read();
  }

  /** What the adapter wrote after its last end of line, when its output ended. */
  unterminated(): string {
    return this.split.rest();
  }

  async next(ms: number): Promise<string | null | "timeout"> {
    const deadline = Date.now() + ms;
    for (;;) {
      const line = this.split.lines.shift();
      if (line !== undefined) return line;
      if (this.done) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // a writer that has ended gets a moment for what it wrote to arrive, and then its output has ended
      if (this.endedAt !== null && Date.now() - this.endedAt > ENDED_GRACE_MS) { this.done = true; return null; }
      const left = this.endedAt !== null ? Math.max(0, Math.min(deadline - Date.now(), ENDED_GRACE_MS)) : Math.max(0, deadline - Date.now());
      const waited = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), left); });
      const got = await Promise.race([this.pending!, waited]);
      clearTimeout(timer);
      if (got === "timeout") {
        if (this.endedAt !== null && Date.now() - this.endedAt >= ENDED_GRACE_MS) { this.done = true; return null; }
        if (Date.now() >= deadline) return "timeout";
        continue;
      }
      if (got.done) { this.done = true; this.pending = null; continue; }
      this.pending = this.reader.read();
      this.split.push(got.value);
    }
  }

  async close() {
    // a read of a named pipe the tool holds both ends of cannot be told to stop by the pipe: it is not waited for
    let timer: ReturnType<typeof setTimeout> | undefined;
    const give = new Promise<void>((r) => { timer = setTimeout(r, 300); });
    try { await Promise.race([this.reader.cancel(), give]); } catch { /* the stream is gone */ }
    clearTimeout(timer);
    try { this.reader.releaseLock(); } catch { /* a read was still pending */ }
  }
}

const enc = new TextEncoder();

/** How the tool talks to an adapter it starts: over two named pipes it creates (the default), or over the adapter's own stdin and stdout. */
export type Channel = "pipes" | "stdio";

/** The adapter is a child process of the tool. */
export class ChildTransport implements Transport {
  private readonly out: LineReader;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly tail: string[] = [];
  private readonly logs: Promise<void>[] = [];
  private status: Promise<Deno.CommandStatus>;
  private code: number | null = null;
  private finished = false;
  private files: Deno.FsFile[] = [];
  private dir: string | null = null;

  private constructor(private readonly child: Deno.ChildProcess, readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array>, readonly argv: string[]) {
    this.status = child.status.then((s) => { this.code = s.code; return s; });
    this.out = new LineReader(readable, this.status);
    this.writer = writable.getWriter();
  }

  /** The adapter speaks on its stdin and stdout; its stderr is kept for the error that needs it. */
  static spawn(argv: string[]): ChildTransport {
    if (argv.length === 0) throw new AdapterError("the adapter command is empty");
    let child: Deno.ChildProcess;
    try {
      child = new Deno.Command(argv[0], { args: argv.slice(1), stdin: "piped", stdout: "piped", stderr: "piped", env: { [ENV_PARENT]: String(Deno.pid) } }).spawn();
    } catch (e) {
      throw new AdapterError(`cannot start the adapter (${argv[0]}): ${e instanceof Error ? e.message : e}`);
    }
    const t = new ChildTransport(child, child.stdout, child.stdin, argv);
    t.logs.push(t.readLog(child.stderr));
    return t;
  }

  /**
   * The adapter speaks on two named pipes the tool makes in a folder of its own and hands over in ENV_REQUESTS (the tool writes, the adapter reads) and ENV_REPLIES (the
   * adapter writes, the tool reads); its stdin is closed, and its stdout and stderr are its own: the code under test may print what it likes. The pipes are removed by `cleanup`.
   */
  static async spawnPipes(argv: string[]): Promise<ChildTransport> {
    if (argv.length === 0) throw new AdapterError("the adapter command is empty");
    const dir = Deno.makeTempDirSync({ prefix: "spectron-" });
    const requests = `${dir}/requests`, replies = `${dir}/replies`;
    const files: Deno.FsFile[] = [];
    try {
      const made = new Deno.Command("mkfifo", { args: [requests, replies], stdin: "null", stdout: "null", stderr: "piped" }).outputSync();
      if (!made.success) throw new AdapterError(`cannot make the named pipes of the channel (mkfifo: ${new TextDecoder().decode(made.stderr).trim()}); on a system without them, --adapter-channel stdio`);
      // both ends are opened here for reading and writing, so that opening never waits for the adapter
      files.push(await Deno.open(requests, { read: true, write: true }), await Deno.open(replies, { read: true, write: true }));
      let child: Deno.ChildProcess;
      try {
        child = new Deno.Command(argv[0], { args: argv.slice(1), stdin: "null", stdout: "piped", stderr: "piped", env: { [ENV_REQUESTS]: requests, [ENV_REPLIES]: replies, [ENV_PARENT]: String(Deno.pid) } }).spawn();
      } catch (e) {
        throw new AdapterError(`cannot start the adapter (${argv[0]}): ${e instanceof Error ? e.message : e}`);
      }
      const toAdapter = files[0];
      // a write goes through the file itself: the file's own stream does not hand a write to a named pipe until it is closed
      const writable = new WritableStream<Uint8Array>({
        async write(chunk) { for (let off = 0; off < chunk.length;) off += await toAdapter.write(chunk.subarray(off)); },
        close() { try { toAdapter.close(); } catch { /* closed */ } },
      });
      const t = new ChildTransport(child, files[1].readable, writable, argv);
      t.files = files;
      t.dir = dir;
      t.logs.push(t.readLog(child.stderr), t.readLog(child.stdout));
      return t;
    } catch (e) {
      for (const f of files) { try { f.close(); } catch { /* closed */ } }
      try { Deno.removeSync(dir, { recursive: true }); } catch { /* gone */ }
      throw e;
    }
  }

  get pid(): number {
    return this.child.pid;
  }

  /** Removes the named pipes, once the adapter has opened them (its reply to `hello` says it has). Needs the right to write. */
  cleanup() {
    if (this.dir === null) return;
    try { Deno.removeSync(this.dir, { recursive: true }); } catch { /* gone */ }
    this.dir = null;
  }

  private async readLog(s: ReadableStream<Uint8Array>) {
    const split = new LineSplitter();
    const reader = s.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        split.push(value);
        while (split.lines.length) { this.tail.push(split.lines.shift()!); if (this.tail.length > STDERR_LINES) this.tail.shift(); }
      }
    } catch { /* the stream was cancelled */ }
    const rest = split.rest();
    if (rest !== "") this.tail.push(rest.slice(0, 500));
  }

  async send(line: string): Promise<void> {
    try {
      await this.writer.write(enc.encode(line + "\n"));
    } catch (e) {
      throw new AdapterError(`the adapter does not take input any more (${e instanceof Error ? e.message : e})${this.context()}`);
    }
  }

  recv(ms: number) {
    return this.out.next(ms);
  }

  context(): string {
    const lines = this.tail.slice(-STDERR_LINES);
    const rest = this.out.unterminated();
    const unfinished = rest === "" ? "" : `; its unfinished line: ${rest.slice(0, 200)}`;
    return (this.code === null ? "" : `; it ended with exit status ${this.code}`) + unfinished + (lines.length ? `; its output on stderr and stdout, last ${lines.length} lines:\n  ${lines.join("\n  ")}` : "");
  }

  async settle(ms: number): Promise<void> {
    await this.waitEnded(ms);
  }

  private async waitEnded(ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const t = new Promise<false>((r) => { timer = setTimeout(() => r(false), ms); });
    const ended = await Promise.race([this.status.then(() => true as const), t]);
    clearTimeout(timer);
    return ended;
  }

  /** A read of a named pipe that this process holds both ends of waits for ever: a byte written to it sets that read free, before the tool lets the pipe go. */
  private wake() {
    // not waited for: into a pipe that is full the byte waits, and then no read waits for it
    try { this.files[1]?.write(new Uint8Array([10])).catch(() => {}); } catch { /* closed */ }
  }

  private closeFiles() {
    for (const f of this.files) { try { f.close(); } catch { /* closed */ } }
    this.cleanup();
  }

  /** Lets the child go, and everything the tool holds of it (streams, tasks). */
  private async release() {
    try { await this.writer.close(); } catch { /* it ended */ }
    this.wake();
    await this.out.close();
    this.closeFiles();
    await Promise.all(this.logs);
  }

  async kill(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    try { this.child.kill("SIGKILL"); } catch { /* it ended already */ }
    await this.status;
    await this.release();
  }

  async finish(ms: number): Promise<{ ended: boolean; code: number | null }> {
    if (this.finished) return { ended: true, code: this.code };
    this.finished = true;
    // an adapter on named pipes finds its input at an end only when the tool closes its writing end
    try { await this.writer.close(); } catch { /* it ended */ }
    const ended = await this.waitEnded(ms);
    if (!ended) {
      try { this.child.kill("SIGKILL"); } catch { /* it ended */ }
      await this.status;
    }
    this.wake();
    await this.out.close();
    this.closeFiles();
    await Promise.all(this.logs);
    return { ended, code: this.code };
  }
}

/** The roles flipped: the adapter is the process that started the tool, and speaks on the tool's own stdin and stdout. */
export class ParentTransport implements Transport {
  cleanup() {}
  private readonly out = new LineReader(Deno.stdin.readable);

  async send(line: string): Promise<void> {
    const bytes = enc.encode(line + "\n");
    try {
      for (let off = 0; off < bytes.length;) off += await Deno.stdout.write(bytes.subarray(off));
    } catch (e) {
      throw new AdapterError(`the adapter (the process that started the tool) does not take input any more (${e instanceof Error ? e.message : e})`);
    }
  }

  recv(ms: number) {
    return this.out.next(ms);
  }

  settle(): Promise<void> {
    return Promise.resolve();
  }

  context(): string {
    return "";
  }

  async kill(): Promise<void> {
    await this.out.close();
  }

  async finish(): Promise<{ ended: boolean; code: number | null }> {
    await this.out.close();
    return { ended: true, code: null };
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The tool's calls on an adapter: one request out, one reply in, checked. */
export class AdapterClient {
  private id = 0;
  private ended = false;
  /** Capabilities and mutants of the adapter opened, from `hello`. */
  info: AdapterInfo | null = null;
  /** The snapshot handles the adapter has handed out and the tool has not released. */
  private readonly live = new Set<number>();

  /** `timeoutMs`: the time an adapter has for a request, and for each item of a `steps`. */
  constructor(private readonly t: Transport, public timeoutMs = DEFAULT_TIMEOUT_MS) {}

  cleanup() {
    this.t.cleanup();
  }

  /** Whether the adapter holds this handle. */
  holds(h: number): boolean {
    return this.live.has(h);
  }

  private keep(h: number, step: string, why: string) {
    if (this.live.has(h)) this.bad(step, `${why} is the snapshot handle ${h}, which the adapter has handed out and the tool has not released: a handle is unique while it lives`);
    this.live.add(h);
  }

  /** The text of a request: `fields` is the JSON text of the members after `id` and `op`, without braces. */
  async callRaw(op: string, fields: string, step: string, items = 0, startUp = false, keepOn?: string): Promise<Record<string, unknown>> {
    if (this.ended) throw new AdapterError(`${step}: the adapter session has ended`);
    const id = ++this.id;
    const line = `{"id":${id},"op":"${op}"${fields === "" ? "" : "," + fields}}`;
    // the time a request has: the limit for one, times the items it carries
    // the handshake covers the adapter process starting, not an item: it has the start-up time, never less than the limit of an item
    const limit = startUp ? Math.max(this.timeoutMs, DEFAULT_TIMEOUT_MS) : this.timeoutMs * Math.max(1, items);
    const within = items > 0 ? `${limit} ms (${this.timeoutMs} ms an item, ${items} items)` : `${limit} ms`;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), limit); });
      const sent = await Promise.race([this.t.send(line).then(() => "sent" as const), late]);
      clearTimeout(timer);
      if (sent === "timeout") {
        const ctx = this.t.context();
        await this.abandon();
        throw new AdapterError(`the adapter did not take ${op} (request ${id}) within ${within}; it was ended${ctx}`);
      }
    } catch (e) {
      await this.abandon();
      throw e instanceof AdapterError ? new AdapterError(`${step}: ${e.message}`) : e;
    }
    let got: string | null | "timeout";
    try {
      got = await this.t.recv(limit);
    } catch (e) {
      await this.abandon();
      throw e instanceof AdapterError ? new AdapterError(`${step}: ${e.message}`) : e;
    }
    if (got === "timeout") {
      const ctx = this.t.context();
      await this.abandon();
      throw new AdapterError(`${step}: the adapter did not answer ${op} (request ${id}) within ${within}; it was ended${ctx}`);
    }
    if (got === null) {
      await this.t.settle(500);
      const ctx = this.t.context();
      await this.abandon();
      throw new AdapterError(`${step}: the adapter ended its output before it answered ${op} (request ${id})${ctx}`);
    }
    let reply: unknown;
    try {
      reply = JSON.parse(got);
    } catch {
      await this.abandon();
      throw new AdapterError(`${step}: the adapter wrote a line that is not JSON (the channel carries protocol lines only; with --adapter-channel stdio the code under test must print to stderr): ${got.slice(0, 120)}`);
    }
    if (!isObj(reply)) {
      await this.abandon();
      throw new AdapterError(`${step}: the adapter wrote a line that is not a JSON object: ${got.slice(0, 120)}`);
    }
    if (reply.id === undefined) {
      await this.abandon();
      throw new AdapterError(`${step}: the adapter wrote a JSON line that is no reply (it has no id), while the request waiting is ${id} (${op}): most likely the code under test logs on the channel the protocol runs on; on stdout, use the default channel (named pipes) or write the log to stderr: ${got.slice(0, 120)}`);
    }
    if (reply.id !== id) {
      await this.abandon();
      throw new AdapterError(`${step}: the adapter answered request ${String(reply.id)}, and the request waiting is ${id} (${op})`);
    }
    if ("error" in reply) {
      const e = reply.error;
      const kind = isObj(e) && typeof e.kind === "string" && typeof e.message === "string" ? e.kind : undefined;
      // an error the caller expects (`keepOn`) leaves the session as it is: the adapter said no to one request, and goes on
      if (kind === undefined || kind !== keepOn) await this.abandon();
      if (kind !== undefined && isObj(e)) { const err = new AdapterError(`${step}: the adapter refused ${op}: ${kind}: ${String(e.message)}`); err.kind = kind; throw err; }
      throw new AdapterError(`${step}: the adapter's error reply to ${op} is not {kind, message}: ${got.slice(0, 120)}`);
    }
    return reply;
  }

  /** The adapter is done for: end it, so that nothing is left running. */
  async abandon() {
    this.ended = true;
    await this.t.kill();
  }

  private bad(step: string, what: string): never {
    throw new AdapterError(`${step}: ${what}`);
  }

  async hello(program: string, tool: string): Promise<Hello> {
    const step = "the handshake (hello)";
    const r = await this.callRaw("hello", `"protocol":"${PROTOCOL}","tool":${JSON.stringify(tool)},"program":${JSON.stringify(program)}`, step, 0, true);
    const fail = async (what: string): Promise<never> => {
      await this.abandon();
      return this.bad(step, what);
    };
    if (typeof r.protocol !== "string") return await fail("the reply has no protocol");
    const m = /^spectron-adapter\/([0-9]+)(\.[0-9]+)?$/.exec(r.protocol);
    if (m === null) return await fail(`the adapter speaks "${r.protocol}", which is not a spectron-adapter protocol`);
    if (`spectron-adapter/${m[1]}` !== PROTOCOL) return await fail(`the adapter speaks ${r.protocol}, this tool speaks ${PROTOCOL}: the major versions differ`);
    if (r.program !== undefined && r.program !== program) return await fail(`the adapter echoes the program ${JSON.stringify(r.program)}, and the tool sent ${program}: it is not serving the program the row is run against`);
    if (!isObj(r.adapters)) return await fail("the reply has no adapters object");
    const adapters = new Map<string, AdapterInfo>();
    for (const [name, v] of Object.entries(r.adapters)) {
      if (!isObj(v) || !Array.isArray(v.capabilities) || !v.capabilities.every((c) => typeof c === "string")) return await fail(`adapter ${name}: capabilities is not a list of names`);
      const mutants = v.mutants ?? [];
      if (!Array.isArray(mutants) || !mutants.every((c) => typeof c === "string")) return await fail(`adapter ${name}: mutants is not a list of names`);
      const sources = new Map<string, string>();
      if (v.sources !== undefined) {
        if (!isObj(v.sources) || !Object.values(v.sources).every((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d))) return await fail(`adapter ${name}: sources is not {name: sha-256 in hex}`);
        for (const [k, d] of Object.entries(v.sources)) sources.set(k, d as string);
      }
      const positive = (x: unknown) => x === undefined ? null : Number.isSafeInteger(x) && (x as number) >= 1 ? (x as number) : NaN;
      const maxItems = positive(v.maxItems), itemTimeoutMs = positive(v.itemTimeoutMs);
      if (Number.isNaN(maxItems)) return await fail(`adapter ${name}: maxItems is a whole number of 1 or more`);
      if (Number.isNaN(itemTimeoutMs)) return await fail(`adapter ${name}: itemTimeoutMs is a whole number of milliseconds, 1 or more`);
      const code = new Map<string, string>();
      if (v.code !== undefined) {
        if (!isObj(v.code) || !Object.values(v.code).every((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d))) return await fail(`adapter ${name}: code is not {path: sha-256 in hex}`);
        for (const [k, d] of Object.entries(v.code)) {
          if (!goodCodePath(k)) return await fail(`adapter ${name}: the code path ${JSON.stringify(k)} is not a path relative to the adapter's working directory (names between /, no .. and no empty name)`);
          code.set(k, d as string);
        }
      }
      adapters.set(name, { capabilities: new Set(v.capabilities as string[]), mutants: mutants as string[], sources, maxItems, itemTimeoutMs, code });
    }
    return { protocol: r.protocol, implementation: typeof r.implementation === "string" ? r.implementation : "", adapters };
  }

  async open(adapter: string, mutant: string | null, step: string) {
    await this.callRaw("open", `"adapter":${JSON.stringify(adapter)}` + (mutant === null ? "" : `,"mutant":${JSON.stringify(mutant)}`), step);
  }

  /** The real inputs of each command: `cmds` are the JSON texts of the commands. */
  async variants(cmds: string[], step: string): Promise<string[][]> {
    const r = await this.callRaw("variants", `"cmds":[${cmds.join(",")}]`, step);
    const v = r.variants;
    if (!Array.isArray(v) || v.length !== cmds.length || !v.every((x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === "string") && new Set(x).size === x.length)) {
      await this.abandon();
      this.bad(step, `variants is not one non-empty list of different strings for each of the ${cmds.length} commands asked`);
    }
    return v as string[][];
  }

  /**
   * The text of a test that fails while the code differs from the specification on `scenario`'s path, in the adapter's own language and harness (capability `test`,
   * protocol 1.3). The test is the adapter's text: it is handed back as given and never run here. `{unsupported}` when this adapter exports no test of that kind.
   */
  async test(adapter: string, mutant: string | null, scenario: Record<string, unknown>, step: string): Promise<{ file: string; text: string } | { unsupported: string }> {
    let r: Record<string, unknown>;
    try {
      r = await this.callRaw("test", `"adapter":${JSON.stringify(adapter)}` + (mutant === null ? "" : `,"mutant":${JSON.stringify(mutant)}`) + `,"scenario":${jsonCompact(scenario)}`, step, 0, false, "unsupported");
    } catch (e) {
      // the adapter refuses a kind it exports no test of, and goes on; any other error is an error
      if (!(e instanceof AdapterError) || e.kind !== "unsupported") throw e;
      return { unsupported: e.message.slice(e.message.indexOf("unsupported: ") + "unsupported: ".length) };
    }
    const t = r.test;
    const file = isObj(t) && typeof t.file === "string" ? t.file : JSON.stringify(t);
    const bad = async (what: string): Promise<never> => { await this.abandon(); return this.bad(step, what); };
    const text = isObj(t) ? t.text : undefined;
    if (!TEST_FILE.test(file)) return await bad(`the adapter's test names the file ${JSON.stringify(file)}: a file name is letters, digits, "_", "." and "-", at most 128`);
    if (typeof text !== "string") return await bad(`the adapter's test ${JSON.stringify(file)} has no text`);
    if (text === "") return await bad(`the adapter's test ${JSON.stringify(file)} has an empty text`);
    if (new TextEncoder().encode(text).length > MAX_TEST) return await bad(`the adapter's test ${JSON.stringify(file)} has a text over ${MAX_TEST} bytes`);
    return { file, text };
  }

  async reset(step: string): Promise<{ snap: number; fingerprint: string; observe: Observed }> {
    if (this.held !== null) { await this.abandon(); this.bad(step, "reset while a run is held"); }
    const r = await this.callRaw("reset", "", step);
    if (!Number.isSafeInteger(r.snap) || typeof r.fingerprint !== "string") { await this.abandon(); this.bad(step, "the reply to reset has no snap and fingerprint"); }
    try { this.keep(r.snap as number, step, "the handle reset returned"); } catch (e) { await this.abandon(); throw e; }
    const observe = await this.observed(r.observe, step);
    this.worlds.set(r.snap as number, observe);
    this.cur = observe;
    return { snap: r.snap as number, fingerprint: r.fingerprint as string, observe };
  }

  async observe(step: string): Promise<Observed> {
    const r = await this.callRaw("observe", "", step);
    const o = await this.observed(r.observe, step);
    if (this.held === null) this.cur = o;
    return o;
  }

  /** The files of the code under test the adapter declared (`code` of its `hello`): a site must name one. Set by the session. */
  code: Map<string, string> = new Map();
  /** Things the tool noticed that are not errors (a `site` nobody asked for): said once, by the report's caller. */
  readonly notes: string[] = [];
  /** The adapter takes observations of changes (capability `changes`): set by the session. */
  changes = false;
  /** What a command may make no progress for, in milliseconds: sent with `start`, so that the adapter and the tool wait the same. */
  hangMs = 2000;
  /** The world each live handle showed when it was kept, and the world the code showed after the last item: what an observation of changes is relative to. */
  private worlds = new Map<number, Observed>();
  private cur: Observed | null = null;

  private async observed(v: unknown, step: string): Promise<Observed> {
    if (!isObj(v) || !isObj(v.rows) || !Array.isArray(v.outbox)) { await this.abandon(); this.bad(step, "observe is not {rows, outbox}"); }
    return v as unknown as Observed;
  }

  /** Runs the items in order, and the `release` of snapshots after them. */
  async steps(items: StepItem[], release: number[], step: string): Promise<StepResult[]> {
    if (this.held !== null) { await this.abandon(); this.bad(step, "a steps of items while a run is held: B is the one item the tool sends then (side)"); }
    // an item is asked for changes where the world it starts from is known: the one a handle showed, or the one the previous item (or request) left
    let curKnown = this.cur !== null;
    const asked = items.map((i) => {
      const yes = this.changes && i.observe && (i.from === "current" ? curKnown : this.worlds.has(i.from));
      curKnown = i.observe;
      return yes;
    });
    const parts = items.map((i, n) =>
      `{"from":${i.from === "current" ? '"current"' : i.from},"cmd":${i.cmd},"variant":${JSON.stringify(i.variant)},"now":${i.now},"points":${
        i.points === "none" ? '"none"' : i.points === "record" ? '"record"' : "fail" in i.points ? `{"fail":${i.points.fail}}` : "lose" in i.points ? `{"lose":${i.points.lose}}` : "late" in i.points ? `{"late":${i.points.late}}` : `{"stall":${i.points.stall},"hangMs":${this.hangMs}}`
      }${i.observe ? (asked[n] ? ',"observe":"changes"' : "") : ',"observe":false'}${i.fingerprint ? ',"fingerprint":true' : ""}${i.keep ? ',"keep":true' : ""}${i.observeCalls ? ',"observeCalls":true' : ""}${i.sites ? ',"sites":true' : ""}${i.lines ? ',"lines":true' : ""}}`
    );
    const r = await this.callRaw("steps", `"items":[${parts.join(",")}]` + (release.length ? `,"release":[${release.join(",")}]` : ""), step, items.length);
    for (const h of release) { this.live.delete(h); this.worlds.delete(h); }
    const res = r.results;
    if (!Array.isArray(res) || res.length !== items.length) { await this.abandon(); this.bad(step, `the reply to steps has ${Array.isArray(res) ? res.length : "no"} results for ${items.length} items`); }
    const out: StepResult[] = [];
    let known = this.cur;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const base = asked[i] ? (it.from === "current" ? known : this.worlds.get(it.from)) ?? undefined : undefined;
      if (asked[i] && base === undefined) { await this.abandon(); this.bad(`${step}, item ${i}`, "the tool has no world to apply changes to: it asked for changes without one"); }
      const r1 = await this.result(res[i], { ...it, changesOf: asked[i] ? base : undefined }, `${step}, item ${i}`);
      out.push(r1);
      known = r1.observe ?? null;
      if (r1.snap !== undefined && r1.observe !== undefined) this.worlds.set(r1.snap, r1.observe);
    }
    this.cur = known;
    return out;
  }

  /** One result of the reply to a step (or of a held run's end), checked against what its item asked for. */
  /** A `lines` of a reply, checked: files of `code`, sorted; ranges 1 or more, from <= to, sorted and merged. */
  private async codeLines(v: unknown, at: string): Promise<CodeLines> {
    const fail = async (what: string): Promise<never> => { await this.abandon(); return this.bad(at, what); };
    if (!isObj(v)) return await fail(`lines is not {file: [[from, to], ...]}: ${JSON.stringify(v)}`);
    const names = Object.keys(v);
    if (names.some((n, i) => i > 0 && names[i - 1] >= n)) return await fail("the files of lines are not sorted");
    const out: CodeLines = {};
    for (const f of names) {
      if (!this.code.has(f)) return await fail(`lines names ${JSON.stringify(f)}, which the adapter did not declare in code`);
      const rs = v[f];
      if (!Array.isArray(rs)) return await fail(`the lines of ${f} are not a list of ranges`);
      let last = 0;
      const ranges: [number, number][] = [];
      for (const r of rs) {
        if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => Number.isSafeInteger(n) && n >= 1) || r[0] > r[1]) return await fail(`${f}: a range is [from, to] with 1 <= from <= to: ${JSON.stringify(r)}`);
        if (last !== 0 && r[0] <= last + 1) return await fail(`${f}: the ranges are not sorted and merged (${last} then ${r[0]})`);
        last = r[1];
        ranges.push([r[0], r[1]]);
      }
      out[f] = ranges;
    }
    return out;
  }

  private async result(x: unknown, want: Pick<StepItem, "points" | "observe" | "fingerprint" | "keep"> & { observeCalls?: boolean; sites?: boolean; lines?: boolean; changesOf?: Observed }, at: string): Promise<StepResult> {
    const fail = async (what: string): Promise<never> => { await this.abandon(); return this.bad(at, what); };
    if (!isObj(x) || !isObj(x.reply)) return await fail("the result has no reply");
    const kind = x.reply.kind;
    if (typeof kind !== "string" || !REPLY_KINDS.includes(kind)) return await fail(`reply.kind ${JSON.stringify(kind)} is none of ${REPLY_KINDS.join(", ")}`);
    if (kind !== "applied" && typeof x.reply.why !== "string") return await fail(`a ${kind} reply carries its why`);
    const result: StepResult = { reply: kind === "applied" ? { kind } : { kind: kind as "refused" | "aborted" | "crashed", why: x.reply.why as string } };
    if (want.points !== "none") {
      if (!Array.isArray(x.calls) || !x.calls.every((c) => isObj(c) && typeof c.label === "string")) return await fail("a result of an item with points carries calls: [{label}]");
      const calls = x.calls as { label: string; observe?: unknown; pausable?: unknown }[];
      result.calls = calls.map((c) => c.label);
      if (want.observeCalls) {
        if (!calls.every((c) => isObj(c.observe) && isObj((c.observe as Record<string, unknown>).rows) && Array.isArray((c.observe as Record<string, unknown>).outbox))) return await fail("an item that asked observeCalls gets each call with the world before it: observe {rows, outbox}");
        result.callWorlds = calls.map((c) => c.observe as unknown as Observed);
      }
      if (!calls.every((c) => c.pausable === undefined || typeof c.pausable === "boolean")) return await fail("a call's pausable is a boolean");
      result.callPausable = calls.map((c) => c.pausable !== false);
      if (want.sites) {
        const sites: (Site | null)[] = [];
        for (const c of calls) {
          const st = (c as { site?: unknown }).site;
          if (st === undefined) { sites.push(null); continue; }
          if (!isObj(st) || typeof st.file !== "string" || !Number.isSafeInteger(st.line) || (st.line as number) < 1 || typeof st.function !== "string") return await fail(`a call's site is {file, line, function}, and line is 1 or more: ${JSON.stringify(st)}`);
          if (!this.code.has(st.file)) return await fail(`a call's site names the file ${JSON.stringify(st.file)}, which the adapter did not declare in code`);
          sites.push({ file: st.file, line: st.line as number, function: st.function });
        }
        result.callSites = sites;
      } else if (calls.some((c) => (c as { site?: unknown }).site !== undefined) && !this.notes.some((n) => n.startsWith("the adapter sent a site"))) {
        this.notes.push("the adapter sent a site for a call that did not ask for one (sites is not true on the item): ignored");
      }
      if (x.injected !== undefined) { if (typeof x.injected !== "string") return await fail("injected is a label"); result.injected = x.injected; }
    }
    if (want.lines && x.lines !== undefined) result.lines = await this.codeLines(x.lines, at);
    if (typeof want.points === "object" && "stall" in want.points) {
      if (x.stall !== "cancelled" && x.stall !== "abandoned" && x.stall !== "hung") return await fail("an item with points {stall:k} answers stall: cancelled, abandoned or hung");
      result.stall = x.stall;
      if (x.leaked !== undefined) { if (typeof x.leaked !== "boolean") return await fail("leaked is a boolean"); if (x.leaked) result.leaked = true; }
    }
    if (want.observe && want.changesOf !== undefined) {
      if (x.observe !== undefined) return await fail("an item that asked for changes gets changes and a digest, not observe");
      const c = x.changes;
      const entries = (v: unknown) => Array.isArray(v) && v.every((o) => isObj(o) && typeof o.ref === "string" && typeof o.effect === "string" && isObj(o.payload));
      if (!isObj(c) || !isObj(c.rows) || !Array.isArray(c.removed) || !c.removed.every((r) => typeof r === "string") || !entries(c.outboxAdded) || !entries(c.outboxRemoved)) {
        return await fail("the result has no changes {rows, removed, outboxAdded, outboxRemoved}");
      }
      if (typeof x.digest !== "string" || !/^[0-9a-f]{64}$/.test(x.digest)) return await fail("the result has no digest (SHA-256 of the world, in lower-case hex)");
      const world = applyChanges(want.changesOf, c as unknown as Changes);
      if (typeof world === "string") return await fail(`the changes do not fit the world the item started from: ${world}`);
      const mine = digestOf(world);
      if (mine !== x.digest) return await fail(`the world the changes make (digest ${mine}) is not the world the adapter holds (digest ${x.digest}): its changes are not what its code's state differs by`);
      result.observe = world;
    } else if (want.observe) {
      if (!isObj(x.observe) || !isObj(x.observe.rows) || !Array.isArray(x.observe.outbox)) return await fail("the result has no observe {rows, outbox}");
      result.observe = x.observe as unknown as Observed;
    }
    if (want.fingerprint) {
      if (typeof x.fingerprint !== "string") return await fail("the result has no fingerprint");
      result.fingerprint = x.fingerprint;
    }
    if (want.keep) {
      if (!Number.isSafeInteger(x.snap)) return await fail("the result has no snap");
      result.snap = x.snap as number;
      try { this.keep(result.snap, at, "the snap of the result"); } catch (e) { await this.abandon(); throw e; }
    }
    return result;
  }

  // ---- interleavings: a command held at an outside call while another runs

  /** The run that is held (by the id the tool gave it), if any: at most one. */
  held: number | null = null;
  private runs = 0;
  /** B made no progress while the held run was held: the resume then carries B's result too. */
  private blockedB = false;

  /** The `hung` of a reply, checked; the run is over whatever else the reply says. */
  private async hung(r: Record<string, unknown>, op: string, step: string): Promise<Hung | null> {
    if (r.hung === undefined) return null;
    const h = r.hung;
    this.held = null; this.blockedB = false; this.cur = null;
    if (!isObj(h) || (h.who !== "A" && h.who !== "B") || !Number.isSafeInteger(h.afterMs) || typeof h.leaked !== "boolean") {
      await this.abandon();
      return this.bad(step, `the reply to ${op} has a hung that is not {who: "A" or "B", afterMs, leaked}`);
    }
    return { who: h.who, afterMs: h.afterMs as number, leaked: h.leaked };
  }

  /** A is run from `from` and held before its `park`-th outside call; the world it holds there comes back. */
  async start(item: Pick<StepItem, "from" | "cmd" | "variant" | "now">, park: number, step: string, lines = false): Promise<Started> {
    if (this.held !== null) { await this.abandon(); this.bad(step, "start while a run is held: the tool resumes or aborts a run before it starts another"); }
    const run = ++this.runs;
    const r = await this.callRaw("start", `"run":${run},"from":${item.from === "current" ? '"current"' : item.from},"cmd":${item.cmd},"variant":${JSON.stringify(item.variant)},"now":${item.now},"park":${park},"hangMs":${this.hangMs}${lines ? ',"lines":true' : ""}`, step, 1);
    this.cur = null;
    const fail = async (what: string): Promise<never> => { await this.abandon(); return this.bad(step, what); };
    const h = await this.hung(r, "start", step);
    if (r.run !== run) return await fail(`the reply to start names the run ${JSON.stringify(r.run)}, and the run started is ${run}`);
    if (h !== null) return { k: "hung", hung: h };
    const given = [r.parked, r.finished].filter((x) => x !== undefined).length;
    if (given !== 1) return await fail("the reply to start is exactly one of parked, finished and hung");
    if (r.finished !== undefined) {
      const f = r.finished;
      if (!isObj(f) || !isObj(f.reply) || !Number.isSafeInteger(f.calls) || (f.calls as number) < 0) return await fail("a finished run is {reply, calls}");
      const x = await this.result({ reply: f.reply }, { points: "none", observe: false, fingerprint: false, keep: false }, step);
      return { k: "finished", reply: x.reply, calls: f.calls as number, ...(lines && f.lines !== undefined ? { lines: await this.codeLines(f.lines, step) } : {}) };
    }
    const p = r.parked;
    if (!isObj(p) || typeof p.label !== "string" || p.call !== park) return await fail(`a parked run is {label, call}, and call is the ${park} that was asked: ${JSON.stringify(p)}`);
    if (!isObj(r.observe) || !isObj(r.observe.rows) || !Array.isArray(r.observe.outbox)) return await fail("a parked run comes with the world it holds: observe {rows, outbox}");
    this.held = run;
    this.blockedB = false;
    return { k: "parked", label: p.label, call: park, observe: r.observe as unknown as Observed, ...(lines && p.lines !== undefined ? { lines: await this.codeLines(p.lines, step) } : {}) };
  }

  /** B runs to its end while A is held, from the state A's partial run left: one item, with no snapshot to restore, and no calls recorded. `blocked`: it made no progress, and ends after A. */
  async side(item: Pick<StepItem, "cmd" | "variant" | "now"> & { observe: boolean; lines?: boolean }, step: string): Promise<{ k: "done"; result: StepResult } | { k: "blocked"; blocked: Blocked }> {
    if (this.held === null) { await this.abandon(); this.bad(step, "a step beside a held run, and no run is held"); }
    const r = await this.callRaw("steps", `"items":[{"from":"current","cmd":${item.cmd},"variant":${JSON.stringify(item.variant)},"now":${item.now},"points":"none"${item.observe ? "" : ',"observe":false'}${item.lines ? ',"lines":true' : ""}}]`, step, 1);
    if (r.hung !== undefined) { await this.abandon(); this.bad(step, "the reply to B is {results} or {blocked: {afterMs}}: a run is hung when A or B makes no progress after A was resumed, and resume says so"); }
    if (r.blocked !== undefined) {
      const b = r.blocked;
      if (r.results !== undefined || !isObj(b) || !Number.isSafeInteger(b.afterMs)) { await this.abandon(); this.bad(step, "the reply to B is {results} or {blocked: {afterMs}} or {hung}"); }
      this.blockedB = true;
      return { k: "blocked", blocked: { afterMs: (b as { afterMs: number }).afterMs } };
    }
    if (!Array.isArray(r.results) || r.results.length !== 1) { await this.abandon(); this.bad(step, `the reply to steps has ${Array.isArray(r.results) ? r.results.length : "no"} results for 1 item`); }
    return { k: "done", result: await this.result((r.results as unknown[])[0], { points: "none", observe: item.observe, fingerprint: false, keep: false, lines: item.lines }, `${step}, item 0`) };
  }

  /** A goes on from the call it was held before, to its end; with `calls`, the calls it makes from that one on, each with the world just before it. */
  async resume(opts: { observe: boolean; fingerprint: boolean; keep: boolean; sites?: boolean; lines?: boolean }, step: string): Promise<Resumed & { calls?: { labels: string[]; worlds: Observed[]; sites?: (Site | null)[] } }> {
    const run = this.held;
    if (run === null) { await this.abandon(); this.bad(step, "resume, and no run is held"); }
    const blocked = this.blockedB;
    const r = await this.callRaw("resume", `"run":${run}${opts.observe ? "" : ',"observe":false'}${opts.fingerprint ? ',"fingerprint":true' : ""}${opts.keep ? ',"keep":true' : ""},"observeCalls":true${opts.sites ? ',"sites":true' : ""}${opts.lines ? ',"lines":true' : ""}`, step, 1);
    const fail = async (what: string): Promise<never> => { await this.abandon(); return this.bad(step, what); };
    const h = await this.hung(r, "resume", step);
    if (r.run !== run) return await fail(`the reply to resume names the run ${JSON.stringify(r.run)}, and the run held is ${run}`);
    if (h !== null) return { k: "hung", hung: h };
    this.held = null; this.blockedB = false;
    if (!isObj(r.finished)) return await fail("the reply to resume is {run, finished: {reply, ...}} or {run, hung}");
    const x = await this.result(r.finished, { points: "record", observeCalls: true, ...opts }, step);
    let b: StepResult | undefined;
    if (blocked) {
      if (!isObj(r.finished.b)) return await fail("B was blocked, and the reply to resume carries no b {reply}: B's result comes after A's");
      b = await this.result(r.finished.b, { points: "none", observe: false, fingerprint: false, keep: false, lines: opts.lines }, `${step}, b`);
    } else if (r.finished.b !== undefined) return await fail("the reply to resume carries a b, and B was not blocked");
    this.cur = x.observe ?? null;
    if (x.snap !== undefined && x.observe !== undefined) this.worlds.set(x.snap, x.observe);
    const calls = { labels: x.calls!, worlds: x.callWorlds!, sites: x.callSites };
    delete x.calls; delete x.callWorlds; delete x.callPausable; delete x.callSites;
    return { k: "finished", result: x, b, calls };
  }

  /** The held run is given up: A leaves its port, and the call it was held before is never made. Returns whether a thread was left running. */
  async abort(step: string): Promise<boolean> {
    const run = this.held;
    if (run === null) return false;
    const r = await this.callRaw("abort", `"run":${run}`, step, 1);
    this.held = null; this.blockedB = false; this.cur = null;
    if (r.run !== run) { await this.abandon(); this.bad(step, `the reply to abort names the run ${JSON.stringify(r.run)}, and the run given up is ${run}`); }
    return r.leaked === true;
  }

  async release(snaps: number[], step: string) {
    if (snaps.length) { await this.callRaw("release", `"snaps":[${snaps.join(",")}]`, step); for (const h of snaps) { this.live.delete(h); this.worlds.delete(h); } }
  }

  /** The end of the session: `bye`, then the adapter has `graceMs` to end. A warning (in the return) when it does not. */
  async bye(graceMs = 2000): Promise<string | null> {
    if (this.ended) return null;
    let warning: string | null = null;
    try {
      await this.callRaw("bye", "", "the end of the session (bye)");
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    this.ended = true;
    const { ended, code } = await this.t.finish(graceMs);
    if (!ended) warning = `the adapter did not end within ${graceMs} ms of bye and its input closing; it was ended`;
    else if (code !== null && code !== 0) warning = `the adapter ended with exit status ${code} after bye`;
    return warning;
  }
}

/** The hash of a program file, the one `hello` names: SHA-256 of its bytes, in hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
