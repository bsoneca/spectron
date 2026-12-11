// The tool's side of the adapter protocol `spectron-adapter/1` (docs/adapter-protocol.md): the code under test is a process that speaks JSON lines on its stdin and
// stdout. Every failure of the adapter, or of what it says, is an AdapterError that names the step it happened in: never a verdict, and never a wait for ever.
import { createHash } from "node:crypto";
import type { V } from "./fmt.ts";

export const PROTOCOL = "spectron-adapter/1";
export const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_LINE = 256 * 1024 * 1024;
const STDERR_LINES = 40;

export class AdapterError extends Error {}

/** What an adapter can do, as it declares it in `hello`. */
export type Capability = "snapshot" | "points" | "pause" | "fault" | "fingerprint" | "batch" | "variants" | "decide";
export const CAPABILITIES: readonly string[] = ["snapshot", "points", "pause", "fault", "fingerprint", "batch", "variants", "decide"];

export type AdapterInfo = { capabilities: Set<string>; mutants: string[]; sources: string[] };
export type Hello = { protocol: string; implementation: string; adapters: Map<string, AdapterInfo> };

/** What the code said about one command: applied, refused, aborted (a give-up the adapter declares legal) or crashed. */
export type Reply = { kind: "applied" } | { kind: "refused" | "aborted" | "crashed"; why: string };
export const REPLY_KINDS = ["applied", "refused", "aborted", "crashed"];

/** The observed state as the adapter wrote it: `{rows:{"order/1":{state, fields}}, outbox:[{ref, effect, payload}]}` (checked to be that shape, not yet projected). */
export type Observed = { rows: Record<string, { state: string; fields: Record<string, V> }>; outbox: { ref: string; effect: string; payload: Record<string, V> }[] };

export type StepResult = { reply: Reply; calls?: string[]; injected?: string; observe?: Observed; fingerprint?: string; snap?: number };

/** One command to run: from a snapshot handle (or `current`), with how its outside calls are treated, and what to bring back. */
export type StepItem = {
  /** a handle, or "current": the state the previous item left. */
  from: number | "current";
  /** The command, as the JSON text of its wire form. */
  cmd: string;
  variant: string;
  now: number;
  points: "none" | "record" | { fail: number };
  observe: boolean;
  fingerprint: boolean;
  keep: boolean;
};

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
  private carry = "";
  private readonly decoder = new TextDecoder("utf-8");
  readonly lines: string[] = [];

  push(chunk: Uint8Array) {
    this.carry += this.decoder.decode(chunk, { stream: true });
    let from = 0;
    for (;;) {
      const i = this.carry.indexOf("\n", from);
      if (i < 0) break;
      this.lines.push(this.carry.slice(from, i));
      from = i + 1;
    }
    if (from > 0) this.carry = this.carry.slice(from);
    if (this.carry.length > MAX_LINE) throw new AdapterError(`the adapter wrote a line longer than ${MAX_LINE} bytes`);
  }

  /** What is left when the stream ends: text with no end of line. */
  rest(): string {
    return this.carry + this.decoder.decode();
  }
}

type Chunk = ReadableStreamReadResult<Uint8Array>;

/** Reads lines from a stream; a read that is pending is kept, so that a timeout loses nothing. */
class LineReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly split = new LineSplitter();
  private pending: Promise<Chunk> | null = null;
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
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
      const left = Math.max(0, deadline - Date.now());
      const waited = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), left); });
      const got = await Promise.race([this.pending!, waited]);
      clearTimeout(timer);
      if (got === "timeout") return "timeout";
      if (got.done) { this.done = true; this.pending = null; continue; }
      this.pending = this.reader.read();
      this.split.push(got.value);
    }
  }

  async close() {
    try { await this.reader.cancel(); } catch { /* the stream is gone */ }
    try { this.reader.releaseLock(); } catch { /* a read was still pending */ }
  }
}

const enc = new TextEncoder();

/** The adapter is a child process of the tool. */
export class ChildTransport implements Transport {
  private readonly out: LineReader;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly tail: string[] = [];
  private readonly errLoop: Promise<void>;
  private status: Promise<Deno.CommandStatus>;
  private code: number | null = null;
  private finished = false;

  private constructor(private readonly child: Deno.ChildProcess, readonly argv: string[]) {
    this.out = new LineReader(child.stdout);
    this.writer = child.stdin.getWriter();
    this.status = child.status.then((s) => { this.code = s.code; return s; });
    this.errLoop = this.readStderr(child.stderr);
  }

  static spawn(argv: string[]): ChildTransport {
    if (argv.length === 0) throw new AdapterError("the adapter command is empty");
    let child: Deno.ChildProcess;
    try {
      child = new Deno.Command(argv[0], { args: argv.slice(1), stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
    } catch (e) {
      throw new AdapterError(`cannot start the adapter (${argv[0]}): ${e instanceof Error ? e.message : e}`);
    }
    return new ChildTransport(child, argv);
  }

  get pid(): number {
    return this.child.pid;
  }

  private async readStderr(s: ReadableStream<Uint8Array>) {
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
    if (rest !== "") this.tail.push(rest);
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
    const stdout = rest === "" ? "" : `; its unfinished line on stdout: ${rest.slice(0, 200)}`;
    return (this.code === null ? "" : `; it ended with exit status ${this.code}`) + stdout + (lines.length ? `; its stderr, last ${lines.length} lines:\n  ${lines.join("\n  ")}` : "");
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

  /** Lets the child go, and everything the tool holds of it (streams, tasks). */
  private async release() {
    try { await this.writer.close(); } catch { /* it ended */ }
    await this.out.close();
    await this.errLoop;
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
    try { await this.writer.close(); } catch { /* it ended */ }
    const ended = await this.waitEnded(ms);
    if (!ended) {
      try { this.child.kill("SIGKILL"); } catch { /* it ended */ }
      await this.status;
    }
    await this.out.close();
    await this.errLoop;
    return { ended, code: this.code };
  }
}

/** The roles flipped: the adapter is the process that started the tool, and speaks on the tool's own stdin and stdout. */
export class ParentTransport implements Transport {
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

  constructor(private readonly t: Transport, readonly timeoutMs = DEFAULT_TIMEOUT_MS) {}

  /** The text of a request: `fields` is the JSON text of the members after `id` and `op`, without braces. */
  async callRaw(op: string, fields: string, step: string): Promise<Record<string, unknown>> {
    if (this.ended) throw new AdapterError(`${step}: the adapter session has ended`);
    const id = ++this.id;
    const line = `{"id":${id},"op":"${op}"${fields === "" ? "" : "," + fields}}`;
    try {
      await this.t.send(line);
    } catch (e) {
      await this.abandon();
      throw e instanceof AdapterError ? new AdapterError(`${step}: ${e.message}`) : e;
    }
    const got = await this.t.recv(this.timeoutMs);
    if (got === "timeout") {
      const ctx = this.t.context();
      await this.abandon();
      throw new AdapterError(`${step}: the adapter did not answer ${op} (request ${id}) within ${this.timeoutMs} ms; it was ended${ctx}`);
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
      throw new AdapterError(`${step}: the adapter wrote a line that is not JSON (stdout carries protocol lines only; a program that prints must write to stderr): ${got.slice(0, 120)}`);
    }
    if (!isObj(reply)) {
      await this.abandon();
      throw new AdapterError(`${step}: the adapter wrote a line that is not a JSON object: ${got.slice(0, 120)}`);
    }
    if (reply.id !== id) {
      await this.abandon();
      throw new AdapterError(`${step}: the adapter answered request ${String(reply.id)}, and the request waiting is ${id} (${op})`);
    }
    if ("error" in reply) {
      const e = reply.error;
      await this.abandon();
      if (isObj(e) && typeof e.kind === "string" && typeof e.message === "string") throw new AdapterError(`${step}: the adapter refused ${op}: ${e.kind}: ${e.message}`);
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
    const r = await this.callRaw("hello", `"protocol":"${PROTOCOL}","tool":${JSON.stringify(tool)},"program":${JSON.stringify(program)}`, step);
    const fail = async (what: string): Promise<never> => {
      await this.abandon();
      return this.bad(step, what);
    };
    if (typeof r.protocol !== "string") return await fail("the reply has no protocol");
    const m = /^spectron-adapter\/([0-9]+)$/.exec(r.protocol);
    if (m === null) return await fail(`the adapter speaks "${r.protocol}", which is not a spectron-adapter protocol`);
    if (`spectron-adapter/${m[1]}` !== PROTOCOL) return await fail(`the adapter speaks ${r.protocol}, this tool speaks ${PROTOCOL}: the major versions differ`);
    if (!isObj(r.adapters)) return await fail("the reply has no adapters object");
    const adapters = new Map<string, AdapterInfo>();
    for (const [name, v] of Object.entries(r.adapters)) {
      if (!isObj(v) || !Array.isArray(v.capabilities) || !v.capabilities.every((c) => typeof c === "string")) return await fail(`adapter ${name}: capabilities is not a list of names`);
      const mutants = v.mutants ?? [];
      if (!Array.isArray(mutants) || !mutants.every((c) => typeof c === "string")) return await fail(`adapter ${name}: mutants is not a list of names`);
      const sources = v.sources ?? [];
      if (!Array.isArray(sources) || !sources.every((c) => typeof c === "string")) return await fail(`adapter ${name}: sources is not a list of names`);
      adapters.set(name, { capabilities: new Set(v.capabilities as string[]), mutants: mutants as string[], sources: sources as string[] });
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
    if (!Array.isArray(v) || v.length !== cmds.length || !v.every((x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === "string"))) {
      await this.abandon();
      this.bad(step, `variants is not one non-empty list of strings for each of the ${cmds.length} commands asked`);
    }
    return v as string[][];
  }

  async reset(step: string): Promise<{ snap: number; fingerprint: string; observe: Observed }> {
    const r = await this.callRaw("reset", "", step);
    if (!Number.isSafeInteger(r.snap) || typeof r.fingerprint !== "string") { await this.abandon(); this.bad(step, "the reply to reset has no snap and fingerprint"); }
    return { snap: r.snap as number, fingerprint: r.fingerprint as string, observe: await this.observed(r.observe, step) };
  }

  async observe(step: string): Promise<Observed> {
    const r = await this.callRaw("observe", "", step);
    return await this.observed(r.observe, step);
  }

  private async observed(v: unknown, step: string): Promise<Observed> {
    if (!isObj(v) || !isObj(v.rows) || !Array.isArray(v.outbox)) { await this.abandon(); this.bad(step, "observe is not {rows, outbox}"); }
    return v as unknown as Observed;
  }

  /** Runs the items in order, and the `release` of snapshots after them. */
  async steps(items: StepItem[], release: number[], step: string): Promise<StepResult[]> {
    const parts = items.map((i) =>
      `{"from":${i.from === "current" ? '"current"' : i.from},"cmd":${i.cmd},"variant":${JSON.stringify(i.variant)},"now":${i.now},"points":${
        i.points === "none" ? '"none"' : i.points === "record" ? '"record"' : `{"fail":${i.points.fail}}`
      }${i.observe ? "" : ',"observe":false'}${i.fingerprint ? ',"fingerprint":true' : ""}${i.keep ? ',"keep":true' : ""}}`
    );
    const r = await this.callRaw("steps", `"items":[${parts.join(",")}]` + (release.length ? `,"release":[${release.join(",")}]` : ""), step);
    const res = r.results;
    if (!Array.isArray(res) || res.length !== items.length) { await this.abandon(); this.bad(step, `the reply to steps has ${Array.isArray(res) ? res.length : "no"} results for ${items.length} items`); }
    const out: StepResult[] = [];
    for (let i = 0; i < items.length; i++) {
      const x = res[i];
      const at = `${step}, item ${i}`;
      const fail = async (what: string): Promise<never> => { await this.abandon(); return this.bad(at, what); };
      if (!isObj(x) || !isObj(x.reply)) return await fail("the result has no reply");
      const kind = x.reply.kind;
      if (typeof kind !== "string" || !REPLY_KINDS.includes(kind)) return await fail(`reply.kind ${JSON.stringify(kind)} is none of ${REPLY_KINDS.join(", ")}`);
      if (kind !== "applied" && typeof x.reply.why !== "string") return await fail(`a ${kind} reply carries its why`);
      const want = items[i];
      const result: StepResult = { reply: kind === "applied" ? { kind } : { kind: kind as "refused" | "aborted" | "crashed", why: x.reply.why as string } };
      if (want.points !== "none") {
        if (!Array.isArray(x.calls) || !x.calls.every((c) => isObj(c) && typeof c.label === "string")) return await fail("a result of an item with points carries calls: [{label}]");
        result.calls = (x.calls as { label: string }[]).map((c) => c.label);
        if (x.injected !== undefined) { if (typeof x.injected !== "string") return await fail("injected is a label"); result.injected = x.injected; }
      }
      if (want.observe) {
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
      }
      out.push(result);
    }
    return out;
  }

  async release(snaps: number[], step: string) {
    if (snaps.length) await this.callRaw("release", `"snaps":[${snaps.join(",")}]`, step);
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
