// spectron: one self-contained command (built with `deno compile`; pronto's released compiler and runtime are inside it).
//
//   spectron spec <program.json> [--out <file>]                 check 1; exit 0 whenever it ran (the verdicts are in the report)
//   spectron table <program.json> --out <file>                  the table of single-instance arrows (JSON lines); exit 0
//   spectron oracle <program.json> [--table <t.jsonl>] [--out <file>]
//                                                               pronto's runtime asked every question of the table; exit 0 agree, 1 differ
//   spectron --version
//
// With --out, a text report goes to <file> and, for `spec`, a machine-readable <file>.json beside it: the only files this command writes.
// Exit codes: 0 holds (or agrees), 1 a violation or a difference, 2 an error (a bad input, a rule that fails, a flag it does not know).
// `_rules-sidecar` is the one verb that is not for a person: the JVM kernel starts it to ask a rule guard of pronto's runtime (JSON lines on stdin and stdout).
import { serve } from "./engine.ts";
import { explore } from "./explorer.ts";
import { ProgramError, loadProgram } from "./program.ts";
import { makeParent, removeStale, specJson, specText, writeReport } from "./report.ts";
import { RulesError, withRules } from "./rules.ts";
import { buildTable, toJsonLines } from "./table.ts";
import { oracle } from "./oracle.ts";
import { versionLine } from "./version.ts";

const USAGE = `usage: spectron spec <program.json> [--out <file>]
       spectron table <program.json> --out <file>
       spectron oracle <program.json> [--table <table.jsonl>] [--out <file>]
       spectron --version
(the other checks of the specification, trace, replay and gaps, still run on the JVM kernel: see README.md)`;

class UsageError extends Error {}

/** The options of a verb: `--name value` pairs after its one positional argument. */
function parse(args: string[], known: string[]): { positional: string; options: Map<string, string> } {
  const options = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (!known.includes(a)) throw new UsageError(`unknown option ${a} (this verb takes ${known.join(", ") || "none"})`);
      if (i + 1 >= args.length) throw new UsageError(`${a} needs a value`);
      options.set(a, args[++i]);
    } else positional.push(a);
  }
  if (positional.length !== 1) throw new UsageError(`expected one program or trace file, got ${positional.length}`);
  return { positional: positional[0], options };
}

async function say(text: string) {
  const bytes = new TextEncoder().encode(text);
  for (let off = 0; off < bytes.length;) off += await Deno.stdout.write(bytes.subarray(off));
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
  if (verb === "_rules-sidecar") {
    await serve();
    return 0;
  }
  if (verb === "spec") {
    const { positional, options } = parse(rest, ["--out"]);
    const out = options.get("--out");
    // A stale report must never survive a run that fails: remove it (and its .json) before anything can fail.
    if (out) removeStale(out);
    const program = await withRules(loadProgram(positional));
    const result = explore(program);
    const text = specText(result);
    await say(text);
    if (out) writeReport(out, text, specJson(result));
    return 0;
  }
  if (verb === "table") {
    const { positional, options } = parse(rest, ["--out"]);
    const out = options.get("--out");
    if (!out) throw new UsageError("table needs --out <file>");
    const program = await withRules(loadProgram(positional));
    const table = buildTable(program);
    makeParent(out);
    Deno.writeTextFileSync(out, toJsonLines(table));
    await say(`table of ${program.name}: ${table.lines.length} lines, ${table.skipped.length} (state, event) pairs skipped\n`);
    return 0;
  }
  if (verb === "oracle") {
    const { positional, options } = parse(rest, ["--table", "--out"]);
    const out = options.get("--out");
    if (out) try { Deno.removeSync(out); } catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e; }
    const table = options.get("--table");
    let tableText: string;
    if (table !== undefined) tableText = Deno.readTextFileSync(table);
    else tableText = toJsonLines(buildTable(await withRules(loadProgram(positional))));
    const { exit, report } = await oracle(positional, tableText);
    if (out) { makeParent(out); Deno.writeTextFileSync(out, report); } else await say(report);
    return exit;
  }
  if (["trace", "replay", "gaps", "check", "explain", "affected", "spec-diff", "gen", "equiv", "adapter-test", "lower"].includes(verb)) {
    throw new UsageError(`${verb} is not a verb of this binary yet: it still runs on the JVM kernel (README.md says which checks run where)`);
  }
  throw new UsageError(`unknown verb ${verb}`);
}

try {
  const code = await main(Deno.args);
  Deno.exit(code);
} catch (e) {
  if (e instanceof UsageError) {
    console.error(`error: ${e.message}\n${USAGE}`);
  } else if (e instanceof ProgramError || e instanceof RulesError) {
    console.error(`error: ${e.message}`);
  } else {
    console.error(`error: ${e instanceof Error ? e.stack ?? e.message : e}`);
  }
  // exit 1 means "violation": anything unexpected is an error, never a verdict
  Deno.exit(2);
}

