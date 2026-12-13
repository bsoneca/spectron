// spectron: one self-contained command (built with `deno compile`; pronto's released compiler and runtime are inside it).
//
//   spectron spec <program.json> [--out <file>]                 check 1; exit 0 every chart check passes and every property holds, 1 one does not
//   spectron table <program.json> --out <file>                  the table of single-instance arrows (JSON lines); exit 0
//   spectron trace <trace.jsonl> [--spec <program.json>] [--out <file>] [--strict] [--max-not-covered <n>] [--allow-empty] [--verbose] [--where] [--html <file>]
//                                                               check 3: recorded history (or a table read once) against the specification; exit 0 no violation, 1 a violation
//                                                               (or, with --strict or --max-not-covered, steps that are not covered), 2 an error, a trace of no rows, or a capped world set
//   spectron oracle <program.json> [--table <t.jsonl>] [--out <file>]
//                                                               pronto's runtime asked every question of the table; exit 0 agree, 1 differ
//   spectron replay --spec <program.json> --mode seq|inter|fault --adapter <name> (--adapter-cmd "<command>" [--adapter-channel pipes|stdio] | --adapter-parent) [--check <check.json>] [--out <file>]
//                   [--depth n] [--prefix n] [--suffix n] [--all] [--adapter-timeout <ms>] [--hang-ms <ms>] [--skip-unsupported] [--where] [--html <file>] [--test <file>] [--permissions]
//                                                               check 2, sequential, interleaved (one preemption) or under faults, against the code behind an adapter (spectron-adapter/1, docs/adapter-protocol.md);
//                                                               exit 0 conforms, 1 differs, 2 an error (a bad adapter included) or a row the adapter cannot run, 3 a row
//                                                               the adapter cannot run and --skip-unsupported said to skip
//                                                               --test <file> writes there, after the report, the failing test the adapter writes for the difference it found
//                                                               (capability test, protocol 1.3); the file is empty when none was exported
//   spectron adapter-test --adapter-cmd "<command>" [--adapter <name>] [--program <program.json>] [--adapter-channel pipes|stdio] [--adapter-timeout <ms>] [--hang-ms <ms>] [--only <check>,<check>]
//                                                               the conformance kit: a scripted session checks the adapter's protocol behaviour, one line a check; exit 0 all pass, 1 a failure, 2 not run
//                                                               (--only runs the checks named, by the ids it prints, and hello, open, reset and steps always; an id it does not have is exit 2)
//   spectron where --program <program.json> --out <program.pos.json> [--complete] <file.cue>...
//                                                               the positions of the program's arrows, guards, states, ignores, actions, reads and properties in the CUE files it was lowered from (and the
//                                                               rules files it names), written to the sidecar `--where` reads; exit 0 written, 1 --complete and something is not placed, 2 an input could
//                                                               not be read, or a path is absolute or holds ".." (the sidecar and the reports name their files as the command line typed them)
//   spectron --version
//
// `--permissions` (on spec, table, trace, oracle and replay) prints to stderr what the process may still do while the checks run: the rules of the author run with no right to read, write or start a process.
//
// With --out, a text report goes to <file> and, for `spec` and `trace`, a machine-readable <file>.json beside it: the only files this command writes.
// With --test, `replay` opens that file with its report files, before it gives up writing, and writes into it the test the adapter returns; an empty file means none was exported.
// Exit codes: 0 holds (or agrees), 1 a violation or a difference, 2 an error (a bad input, a rule that fails, a flag it does not know), 3 a replay row skipped on request.
// What it may do shrinks as it goes: a verb opens its report files, then gives up writing, and gives up reading once the program and its rules files are loaded; the
// rules of the author then run in a process that cannot write and cannot read. Only `replay` may start a process (the adapter, once); every other verb gives that up first.
// `_rules-sidecar` is the one verb that is not for a person: the JVM kernel starts it to ask a rule guard of pronto's runtime (JSON lines on stdin and stdout).
import { serve } from "./engine.ts";
import { explore, specExit } from "./explorer.ts";
import { ProgramError, loadProgram } from "./program.ts";
import { giveUp, permissionLine } from "./permissions.ts";
import { checkEvidence, evidenceOf, fileEvidence } from "./evidence.ts";
import type { FileEvidence } from "./evidence.ts";
import { failPage, renderHtml } from "./html.ts";
import { makeParent, removeStale, ReportFiles, ReportSink, specJson, specText } from "./report.ts";
import { RulesError, withRules } from "./rules.ts";
import { buildTable, toJsonLines } from "./table.ts";
import { oracle } from "./oracle.ts";
import { versionLine } from "./version.ts";
import { FileSource, TraceError, TraceFile } from "./trace.ts";
import { AdapterError, sha256Hex } from "./adapter.ts";
import { CheckError, parseCheck } from "./flowcheck.ts";
import { connectAdapter, MODES, openSession, ReplayError, runSession } from "./replaycmd.ts";
import type { Mode } from "./replaycmd.ts";
import { check3 } from "./tracereport.ts";
import { adapterTest, BUILT_IN_PROGRAM } from "./adaptertest.ts";
import { expected, loadPositions, scan, sidecarText } from "./positions.ts";
import type { Positions } from "./positions.ts";
import type { ReportOptions } from "./reportopts.ts";
import { dirname, isAbsolute, normalize, relative, resolve, sep } from "node:path";

const USAGE = `usage: spectron spec <program.json> [--out <file>] [--permissions]
       spectron table <program.json> --out <file> [--permissions]
       spectron trace <trace.jsonl> [--spec <program.json>] [--out <file>] [--strict] [--max-not-covered <n>] [--allow-empty] [--verbose] [--where] [--html <file>] [--permissions]
       spectron oracle <program.json> [--table <table.jsonl>] [--out <file>] [--permissions]
       spectron replay --spec <program.json> --mode seq|inter|fault --adapter <name> (--adapter-cmd "<command>" [--adapter-channel pipes|stdio] | --adapter-parent) [--check <check.json>] [--out <file>]
                       [--depth n] [--prefix n] [--suffix n] [--all] [--adapter-timeout <ms>] [--hang-ms <ms>] [--skip-unsupported] [--where] [--html <file>] [--test <file>] [--permissions]
       spectron adapter-test --adapter-cmd "<command>" [--adapter <name>] [--program <program.json>] [--adapter-channel pipes|stdio] [--adapter-timeout <ms>] [--hang-ms <ms>] [--only <check>,<check>]
       spectron where --program <program.json> --out <program.pos.json> [--complete] <file.cue>...
       spectron --version
(gaps and the oracle's JVM twin run on the JVM kernel today: see docs/reference.md)`;

class UsageError extends Error {}

/** The options of a verb: `--name value` pairs and the `flags` that take no value, after its one positional argument. */
function parse(args: string[], known: string[], flags: string[] = [], positionals = 1): { positional: string; all: string[]; options: Map<string, string> } {
  const options = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flags.includes(a)) { if (options.has(a)) throw new UsageError(`${a} is given twice`); options.set(a, ""); }
    else if (a.startsWith("--")) {
      if (!known.includes(a)) throw new UsageError(`unknown option ${a} (this verb takes ${[...known, ...flags].join(", ") || "none"})`);
      if (i + 1 >= args.length) throw new UsageError(`${a} needs a value`);
      if (options.has(a)) throw new UsageError(`${a} is given twice: a later one would replace the earlier, and which one counts is not for a command line to leave open`);
      options.set(a, args[++i]);
    } else positional.push(a);
  }
  // positionals -1: one or more
  if (positionals === -1 ? positional.length === 0 : positional.length !== positionals) throw new UsageError(positionals === 0 ? `this verb takes no argument besides its options, got ${positional.join(" ")}` : positionals === -1 ? "expected one or more files, got none" : `expected one program or trace file, got ${positional.length}`);
  return { positional: positional[0], all: positional, options };
}

async function say(text: string) {
  const bytes = new TextEncoder().encode(text);
  for (let off = 0; off < bytes.length;) off += await Deno.stdout.write(bytes.subarray(off));
}

/** A path as the user would type it: relative to the working directory when it is inside it. */
function shownPath(p: string): string {
  const cwd = Deno.cwd();
  const abs = resolve(p);
  return abs === cwd ? "" : abs.startsWith(cwd + sep) ? relative(cwd, abs) : abs;
}

/** A report sink that keeps the text it is given: the page is made of the report the run printed. */
class Tee {
  text = "";
  constructor(private readonly inner: ReportSink) {}
  addText(s: string) { this.text += s; this.inner.addText(s); }
  addJson(s: string) { this.inner.addJson(s); }
  verdict(line: string) { this.inner.verdict(line); }
  verdictText(): string { return this.text.split("\n").find((l) => l.startsWith("Verdict: ")) ?? ""; }
}

function writeHtml(file: Deno.FsFile, e: ReturnType<typeof evidenceOf>) {
  const bytes = new TextEncoder().encode(renderHtml(e));
  for (let off = 0; off < bytes.length;) off += file.writeSync(bytes.subarray(off));
  file.close();
}

/** The run failed: the page says so (it was opened before the process gave up writing, and cannot be removed now). */
function failHtml(file: Deno.FsFile, e: unknown) {
  try { file.writeSync(new TextEncoder().encode(failPage(e instanceof Error ? e.message : String(e)))); } catch { /* closed already */ }
  try { file.close(); } catch { /* closed already */ }
}

/** Check 3: a trace, or a snapshot (a table read once), against a program. The trace is a regular file, read once, line by line; the report lists the steps that are not plainly allowed. */
async function trace(args: string[]): Promise<number> {
  const { positional, options } = parse(args, ["--spec", "--out", "--max-not-covered", "--html"], ["--permissions", "--strict", "--verbose", "--allow-empty", "--where"]);
  const out = options.get("--out");
  if (out) { removeStale(out); makeParent(out); }
  const htmlPath = options.get("--html");
  if (htmlPath) { try { Deno.removeSync(htmlPath); } catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e; } makeParent(htmlPath); }
  const max = options.get("--max-not-covered");
  if (max !== undefined && !/^[0-9]+$/.test(max)) throw new UsageError(`--max-not-covered needs a number of steps (0 or more), not ${max}`);
  const opts = { cap: 1000, strict: options.has("--strict"), maxNotCovered: max === undefined ? null : Number(max), allowEmpty: options.has("--allow-empty") };
  let handle: Deno.FsFile;
  try {
    handle = Deno.openSync(positional);
  } catch (e) {
    throw new TraceError(`${positional}: cannot read the trace: ${e instanceof Error ? e.message : e}`);
  }
  const file = new TraceFile(new FileSource(handle), positional.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1"));
  const header = file.header();
  const given = options.get("--spec");
  if (given === undefined && header.spec === null) throw new TraceError("no specification: the trace has no header with \"spec\" and there is no --spec");
  // the specification is named by --spec, or by the header (a path relative to the trace's folder)
  const specAbs = given !== undefined ? resolve(given) : normalize(resolve(dirname(resolve(positional)), header.spec!));
  const specShown = shownPath(specAbs);
  const loaded = loadProgram(given ?? specAbs);
  // with --where the positions beside the program are read now, while the process may still read: a stale sidecar is an error, an absent one is names only
  let positions: Positions | null = null;
  let specTexts = new Map<string, string>();
  if (options.has("--where") || htmlPath !== undefined) {
    const p = loadPositions(given ?? specAbs, Deno.readFileSync(given ?? specAbs), Deno.cwd());
    if (p.warning !== null) console.error(`warning: ${p.warning}`);
    positions = p.pos;
    specTexts = p.texts;
  }
  const files = out ? ReportFiles.open(out, true) : null;
  const htmlFile = htmlPath ? Deno.openSync(htmlPath, { write: true, create: true, truncate: true }) : null;
  giveUp("write");
  try {
    const program = await withRules(loaded);
    giveUp("read");
    if (options.has("--permissions")) console.error(permissionLine());
    const sink = files ? files.stream() : new ReportSink(null, null);
    const tee = new Tee(sink);
    const code = check3(program, file, specShown, tee, opts, options.has("--verbose"), positions);
    sink.close();
    if (htmlFile !== null) writeHtml(htmlFile, checkEvidence(evidenceOf("trace", `Trace check of ${positional}`, tee.verdictText(), tee.text, fileEvidence(specTexts, new Map()))));
    return code;
  } catch (e) {
    if (htmlFile !== null) failHtml(htmlFile, e);
    // the report files are open and cannot be removed any more: they say that the run failed, so that no report of an earlier run, and no empty file, stands for this one
    files?.fail(e instanceof Error ? e.message : String(e));
    throw e;
  }
}

/** The conformance kit: a scripted session against an adapter, one line a check (docs/adapters.md). Exit 0 every check passed, 1 one failed, 2 the kit could not run. */
async function adapterTestVerb(args: string[]): Promise<number> {
  const { options } = parse(args, ["--adapter-cmd", "--adapter", "--program", "--adapter-channel", "--adapter-timeout", "--hang-ms", "--only"], [], 0);
  const cmd = options.get("--adapter-cmd");
  if (cmd === undefined) throw new UsageError("adapter-test needs --adapter-cmd \"<command>\": the adapter to test");
  const number = (name: string, dflt: number): number => {
    const v = options.get(name);
    if (v === undefined) return dflt;
    if (!/^[0-9]+$/.test(v) || Number(v) === 0) throw new UsageError(`${name} needs a number of milliseconds above 0, not ${v}`);
    return Number(v);
  };
  const channel = options.get("--adapter-channel") ?? "pipes";
  if (channel !== "pipes" && channel !== "stdio") throw new UsageError(`--adapter-channel is pipes or stdio, not ${channel}`);
  const programPath = options.get("--program");
  let programText = BUILT_IN_PROGRAM;
  if (programPath !== undefined) {
    try { programText = Deno.readTextFileSync(programPath); } catch (e) { throw new ProgramError(`${programPath}: cannot read the program: ${e instanceof Error ? e.message : e}`); }
  }
  return await adapterTest({
    adapterCmd: cmd, adapter: options.get("--adapter") ?? null, channel, programText, programName: programPath ?? "the built-in program (machine m)",
    timeoutMs: number("--adapter-timeout", 10000), hangMs: number("--hang-ms", 2000), only: (options.get("--only") ?? "").split(",").filter((x) => x !== ""),
  }, (line) => say(line + "\n"));
}

/** Check 2, one row: the code behind an adapter, run on every command sequence (or with each declared outside call failing). The adapter is the only process this one starts. */
async function replay(args: string[]): Promise<number> {
  const { options } = parse(args, ["--adapter", "--adapter-cmd", "--adapter-channel", "--spec", "--mode", "--check", "--out", "--depth", "--prefix", "--suffix", "--adapter-timeout", "--hang-ms", "--html", "--test"], ["--adapter-parent", "--all", "--skip-unsupported", "--permissions", "--where"], 0);
  const need = (name: string): string => {
    const v = options.get(name);
    if (v === undefined) throw new UsageError(`replay needs ${name}`);
    return v;
  };
  const adapter = need("--adapter");
  const specPath = need("--spec");
  const mode = need("--mode");
  if (!MODES.includes(mode)) throw new UsageError(`--mode is seq, inter or fault, not ${mode}`);
  const cmd = options.get("--adapter-cmd");
  const parent = options.has("--adapter-parent");
  if ((cmd === undefined) === !parent) throw new UsageError("replay needs the adapter: one of --adapter-cmd \"<command>\" (the tool starts it) and --adapter-parent (the process that started the tool is the adapter)");
  const number = (name: string): number | undefined => {
    const v = options.get(name);
    if (v === undefined) return undefined;
    if (!/^[0-9]+$/.test(v)) throw new UsageError(`${name} needs a number, not ${v}`);
    return Number(v);
  };
  const checkPath = options.get("--check");
  let check = null;
  if (checkPath !== undefined) {
    let text: string;
    try { text = Deno.readTextFileSync(checkPath); } catch (e) { throw new CheckError(`${checkPath}: cannot read the check: ${e instanceof Error ? e.message : e}`); }
    check = parseCheck(text, checkPath);
  }
  const depth = number("--depth") ?? check?.depth;
  if (depth === undefined) throw new ReplayError("no replay depth: pass --check or --depth");
  const bounds = { depth, prefix: number("--prefix") ?? check?.prefix ?? 3, suffix: number("--suffix") ?? check?.suffix ?? 2 };
  const timeoutMs = number("--adapter-timeout");
  if (timeoutMs !== undefined && timeoutMs === 0) throw new UsageError("--adapter-timeout needs a number of milliseconds above 0");
  const hangMs = number("--hang-ms");
  if (hangMs !== undefined && hangMs === 0) throw new UsageError("--hang-ms needs a number of milliseconds above 0");
  const out = options.get("--out");
  if (out) { removeStale(out); makeParent(out); }
  const htmlPath = options.get("--html");
  if (htmlPath) { try { Deno.removeSync(htmlPath); } catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e; } makeParent(htmlPath); }
  let bytes: Uint8Array;
  try { bytes = Deno.readFileSync(specPath); } catch (e) { throw new ProgramError(`${specPath}: cannot read the program: ${e instanceof Error ? e.message : e}`); }
  const loaded = loadProgram(specPath);
  // with --where the positions beside the program are read now, while the process may still read
  let report: ReportOptions | undefined;
  let specTexts = new Map<string, string>();
  if (options.has("--where") || htmlPath !== undefined) {
    const p = loadPositions(specPath, bytes, Deno.cwd());
    if (p.warning !== null) console.error(`warning: ${p.warning}`);
    report = { where: true, pos: p.pos, sites: false, lines: false };
    specTexts = p.texts;
  }
  const files = out ? ReportFiles.open(out, false) : null;
  const htmlFile = htmlPath ? Deno.openSync(htmlPath, { write: true, create: true, truncate: true }) : null;
  // with --test the test file is opened here too, with the reports: the process gives up writing once the adapter has started, and then writes into it what it has open
  const testPath = options.get("--test");
  if (testPath) { removeStale(testPath); makeParent(testPath); }
  const testFile = testPath ? Deno.openSync(testPath, { write: true, create: true, truncate: true }) : null;
  const programSha = sha256Hex(bytes);
  const base = adapter.split("~")[0];
  const mutant = adapter.includes("~") ? adapter.slice(adapter.indexOf("~") + 1) : null;
  const channel = options.get("--adapter-channel") ?? "pipes";
  if (channel !== "pipes" && channel !== "stdio") throw new UsageError(`--adapter-channel is pipes or stdio, not ${channel}`);
  if (parent && options.has("--adapter-channel")) throw new UsageError("--adapter-channel is for an adapter the tool starts (--adapter-cmd): with --adapter-parent the protocol runs on the tool's own stdin and stdout");
  let session: Awaited<ReturnType<typeof openSession>> | null = null;
  try {
    // the adapter is started and says what it is while the tool may still write (the named pipes of its channel are made, and removed once it holds them)
    const transport = await connectAdapter(parent ? { parent: true } : { cmd: cmd!, channel }, timeoutMs);
    session = await openSession(transport, programSha, timeoutMs);
    session.client.cleanup();
    // the code files the page shows are read now, while the process may still read: the ones the adapter declared, held to the digest it declared
    const codeTexts = new Map<string, string | { note: string }>();
    if (htmlFile !== null) {
      for (const [f, sha] of session.hello.adapters.get(base)?.code ?? []) {
        try {
          const body = Deno.readFileSync(f);
          codeTexts.set(f, sha256Hex(body) !== sha ? { note: "changed since the adapter started" } : new TextDecoder().decode(body));
        } catch { codeTexts.set(f, { note: "not readable from the directory the tool runs in" }); }
      }
    }
    giveUp("write");
    const program = await withRules(loaded);
    // the adapter is running: this process starts nothing else, and reads nothing more
    giveUp("run", "read");
    if (options.has("--permissions")) console.error(permissionLine());
    const result = await runSession(session, {
      program, programSha, specPath, mode: mode as Mode, adapter: base, mutant, check, bounds, connect: { transport }, timeoutMs, hangMs, skipUnsupported: options.has("--skip-unsupported"), all: options.has("--all"), report,
      ...(testFile !== null ? { test: true } : {}),
    });
    // the failing test: the adapter names the file it goes in; the file the user asked for is the one written
    if (testFile !== null && result.test === undefined) testFile.close(); // the run ended before any verdict: the file stays empty
    if (testFile !== null && result.test !== undefined) {
      const t = result.test;
      if ("file" in t) {
        const bytes = new TextEncoder().encode(t.text);
        for (let off = 0; off < bytes.length;) off += testFile.writeSync(bytes.subarray(off));
        testFile.close();
        console.error(`wrote a failing test to ${testPath} (the adapter names it ${t.file}): it fails on this code, and passes once the code does what the specification says on this path`);
      } else {
        testFile.close();
        console.error(`no test written to ${testPath} (it is empty): ${t.none}`);
      }
    }
    for (const w of result.warnings) console.error(`warning: ${w}`);
    if (htmlFile !== null && result.exit !== 2) {
      const first = result.text.split("\n")[0];
      writeHtml(htmlFile, checkEvidence(evidenceOf(mode as "seq" | "inter" | "fault", first, result.text.split("\n").find((l) => l.startsWith("Verdict: ")) ?? "", result.text, fileEvidence(specTexts, codeTexts))));
    } else if (htmlFile !== null) failHtml(htmlFile, new Error(result.text.trim()));
    if (files) files.write(result.text); else if (parent) console.error(result.text.trimEnd());
    if (result.exit === 2) console.error(result.text.trimEnd());
    else if (!parent) await say(result.text);
    return result.exit;
  } catch (e) {
    await session?.client.abandon();
    files?.fail(e instanceof Error ? e.message : String(e));
    if (htmlFile !== null) failHtml(htmlFile, e);
    // the test file stays empty: a failed run exported no test, and a write that failed midway leaves nothing of it (a file closed already holds a whole test)
    try { testFile?.truncateSync(0); } catch { /* closed already */ }
    try { testFile?.close(); } catch { /* closed already */ }
    throw e;
  }
}

/** The positions of a program's names in the CUE it was lowered from: the sidecar `--where` reads. It gives up starting a process first, reads its inputs, opens its one output, gives up writing, and writes. */
async function where(args: string[]): Promise<number> {
  const { all, options } = parse(args, ["--program", "--out"], ["--complete"], -1);
  const programPath = options.get("--program");
  const out = options.get("--out");
  if (programPath === undefined) throw new UsageError("where needs --program <program.json>");
  if (out === undefined) throw new UsageError("where needs --out <file>");
  let bytes: Uint8Array;
  try { bytes = Deno.readFileSync(programPath); } catch (e) { throw new ProgramError(`${programPath}: cannot read the program: ${e instanceof Error ? e.message : e}`); }
  const program = loadProgram(programPath);
  // the sidecar holds its files, and the reports name them, as the command line typed them: a machine path (absolute, or with `..`) never lands in a committed file
  const sidePath = (path: string): string => {
    const rel = path.replace(/^\.\//, "");
    if (isAbsolute(path) || rel.split("/").includes("..")) throw new UsageError(`where: ${path} is not a path relative to the working directory: the sidecar and the reports name their files as the command line typed them, so an absolute path or one with ".." is refused`);
    return rel;
  };
  const files = all.map((path) => {
    const rel = sidePath(path);
    try { return { path: rel, text: Deno.readTextFileSync(path) }; } catch (e) { throw new ProgramError(`${path}: cannot read the file: ${e instanceof Error ? e.message : e}`); }
  });
  const rules = new Map<string, string>();
  for (const m of program.machines.values()) {
    if (m.rules === null || rules.has(m.rules)) continue;
    const rel = sidePath(m.rules);
    try { rules.set(rel, Deno.readTextFileSync(m.rules)); } catch (e) { throw new ProgramError(`${m.rules}: cannot read the rules file ${programPath} names: ${e instanceof Error ? e.message : e}`); }
  }
  const { pos, unplaced } = scan([...files, ...[...rules].map(([path, text]) => ({ path, text }))], program, rules);
  removeStale(out); makeParent(out);
  const file = Deno.openSync(out, { write: true, create: true, truncate: true });
  giveUp("write");
  // the order the files were given: the positionals first, then the machines' rules files, each named once (a rules file may also be a positional)
  const given = [...files, ...[...rules].map(([path, text]) => ({ path, text }))];
  const bytesOut = new TextEncoder().encode(sidecarText(sha256Hex(bytes), given, pos));
  for (let off = 0; off < bytesOut.length;) off += file.writeSync(bytesOut.subarray(off));
  file.close();
  const total = Object.values(expected(program)).reduce((n, l) => n + l.length, 0);
  await say(`positions of ${program.name}: ${total - unplaced.length} of ${total} placed\n`);
  if (unplaced.length > 0) {
    console.error(`${unplaced.length} not placed in ${all.join(", ")}:`);
    for (const u of unplaced) console.error(`  ${u}`);
    if (options.has("--complete")) return 1;
  }
  return 0;
}

async function main(args: string[]): Promise<number> {
  const verb = args[0];
  const rest = args.slice(1);
  if (verb === undefined || verb === "--help" || verb === "-h") {
    await say(USAGE + "\n");
    return verb === undefined ? 2 : 0;
  }
  if (verb === "--version" || verb === "version") {
    await say((await versionLine()) + "\n");
    return 0;
  }
  // only `replay` starts a process, and it is the adapter: every other verb gives that right up before it does anything
  if (verb !== "replay" && verb !== "adapter-test") giveUp("run");
  if (verb === "_rules-sidecar") {
    giveUp("write");
    await serve();
    return 0;
  }
  if (verb === "spec") {
    const { positional, options } = parse(rest, ["--out"], ["--permissions"]);
    const out = options.get("--out");
    // A stale report must never survive a run that fails: remove it (and its .json) before anything can fail.
    if (out) { removeStale(out); makeParent(out); }
    const loaded = loadProgram(positional);
    // From here the process writes only through the report files it has opened, and once the rules are compiled it reads nothing more.
    const files = out ? ReportFiles.open(out, true) : null;
    giveUp("write");
    const program = await withRules(loaded);
    giveUp("read");
    if (options.has("--permissions")) console.error(permissionLine());
    const result = explore(program);
    const text = specText(result);
    await say(text);
    files?.write(text, specJson(result));
    return specExit(result);
  }
  if (verb === "table") {
    const { positional, options } = parse(rest, ["--out"], ["--permissions"]);
    const out = options.get("--out");
    if (!out) throw new UsageError("table needs --out <file>");
    removeStale(out); makeParent(out);
    const loaded = loadProgram(positional);
    const files = ReportFiles.open(out, false);
    giveUp("write");
    const program = await withRules(loaded);
    giveUp("read");
    if (options.has("--permissions")) console.error(permissionLine());
    const table = buildTable(program);
    files.write(toJsonLines(table));
    await say(`table of ${program.name}: ${table.lines.length} lines, ${table.skipped.length} (state, event) pairs skipped\n`);
    return 0;
  }
  if (verb === "oracle") {
    const { positional, options } = parse(rest, ["--table", "--out"], ["--permissions"]);
    const out = options.get("--out");
    if (out) { removeStale(out); makeParent(out); }
    const table = options.get("--table");
    let tableText = table !== undefined ? Deno.readTextFileSync(table) : "";
    const loaded = table === undefined ? loadProgram(positional) : null;
    const files = out ? ReportFiles.open(out, false) : null;
    giveUp("write");
    if (loaded !== null) tableText = toJsonLines(buildTable(await withRules(loaded)));
    const { exit, report } = await oracle(positional, tableText, () => { giveUp("read"); if (options.has("--permissions")) console.error(permissionLine()); });
    if (files) files.write(report); else await say(report);
    return exit;
  }
  if (verb === "where") return await where(rest);
  if (verb === "trace") return await trace(rest);
  if (verb === "replay") return await replay(rest);
  if (verb === "adapter-test") {
    // exit 2 is "the kit could not run": a command line it cannot use is that too
    try { return await adapterTestVerb(rest); } catch (e) {
      if (e instanceof UsageError) { console.error(`error: ${e.message}`); return 2; }
      throw e;
    }
  }
  if (verb === "gaps") {
    throw new UsageError(`${verb} is not a verb of this binary: it runs on the JVM kernel today (docs/reference.md says which checks run where)`);
  }
  if (["check", "explain", "affected", "spec-diff", "gen", "equiv", "lower"].includes(verb)) {
    throw new UsageError(`${verb} is not available in this version`);
  }
  throw new UsageError(`unknown verb ${verb}`);
}

try {
  const code = await main(Deno.args);
  Deno.exit(code);
} catch (e) {
  if (e instanceof UsageError) {
    console.error(`error: ${e.message}\n${USAGE}`);
  } else if (e instanceof ProgramError || e instanceof RulesError || e instanceof TraceError || e instanceof AdapterError || e instanceof ReplayError || e instanceof CheckError) {
    console.error(`error: ${e.message}`);
  } else {
    console.error(`error: ${e instanceof Error ? e.stack ?? e.message : e}`);
  }
  // exit 1 means "violation": anything unexpected is an error, never a verdict
  Deno.exit(2);
}

