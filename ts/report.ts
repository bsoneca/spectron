// The text and JSON reports of check 1, and how a report is written to its file.
import { cmdJson, describeCmd, Kernel, NO_DROPPED_TRIGGERS, worldLine } from "./kernel.ts";
import type { SpecResult } from "./explorer.ts";
import { jsonPretty, showList, showValues } from "./fmt.ts";

export function specText(r: SpecResult): string {
  const p = r.program;
  const b = p.bounds;
  const out: string[] = [];
  const line = (s = "") => out.push(s);
  line(`Whole-app evaluation of ${p.name}, rules ${p.rules}`);
  line(`bounds: ${b.instances} instances, contacts ${showList(b.contacts)}, clock ${showList(b.clock)}` + (b.values.size === 0 ? "" : `, values ${showValues(b.values)}`) + (b.depth !== null ? `, depth ${b.depth}` : ", to a fixpoint"));
  if (r.explored) line(`explored ${r.worlds} worlds, ${r.commits} commits` + (r.depthLimited ? ` (stopped by depth ${b.depth}, not a fixpoint)` : ""));
  else line("exploration skipped: the chart checks failed");
  line();
  line("Chart checks");
  for (const c of r.chart) line(`  ${c.ok ? "ok  " : "FAIL"} ${c.check}${c.ok ? "" : ": " + c.detail}`);
  line();
  if (!r.explored) return out.join("\n") + "\n";
  const stats = p.answers.stats;
  if (stats === null) line(`Guards: ${r.guardEvaluations} evaluations (each guard is its spec: one source)`);
  else line(`Guards: ${r.guardEvaluations} evaluations (a guard that is a rule is pronto's runtime's answer: ${stats.asked} asked of it, ${stats.questions} of them put to the runtime, ${stats.asked - stats.questions} answered from the cache)`);
  if ([...p.machines.values()].some((m) => [...m.actions.values()].some((steps) => steps.some((x) => x.k === "reduce")))) {
    const red = stats?.reduced ?? { asked: 0, questions: 0 };
    line(`Actions: the writes of an action that is a rule are pronto's runtime's answer: ${red.asked} asked of it, ${red.questions} of them put to the runtime, ${red.asked - red.questions} answered from the cache`);
  }
  line(`Unreached states: ${r.unreached.length === 0 ? "none" : r.unreached.join(", ")}`);
  line();
  line("Properties");
  const notes = new Map(p.properties.map((x) => [x.name, x.note] as const));
  notes.set(NO_DROPPED_TRIGGERS, "No inside delivery is ignored.");
  const kernel = new Kernel(p);
  for (const [name, res] of r.properties) {
    line(`  ${name}: ${res.ok ? "HOLDS" : "VIOLATED"}`);
    line(`    ${notes.get(name) ?? "null"}`);
    const ledger = res.ledger;
    if (!ledger) continue;
    line(`    shortest ledger: ${ledger.length} commands, ${ledger.filter((c) => c.k === "create").length} creates`);
    line(`    violation: ${res.detail}`);
    kernel.replay(ledger).forEach(([o, w], i) => {
      line(`    ${i + 1}. ${describeCmd(ledger[i])}`);
      if (!o.applied) line(`         refused: ${o.reason}`);
      for (const d of o.dropped) line(`         ${d}`);
      line(`         ${worldLine(p, w)}`);
    });
    line();
  }
  return out.join("\n") + "\n";
}

export function specJson(r: SpecResult): Record<string, unknown> {
  const p = r.program;
  const properties: Record<string, unknown> = {};
  for (const [name, res] of r.properties) {
    if (!r.explored) { properties[name] = { holds: null, ran: false }; continue; }
    const o: Record<string, unknown> = { ran: true, holds: res.ok, violated: !res.ok, shortest: res.ledger ? res.ledger.length : null };
    if (res.ledger) o.ledger = res.ledger.map(cmdJson);
    if (res.detail !== null) o.detail = res.detail;
    properties[name] = o;
  }
  return {
    program: p.name,
    rules: p.rules,
    explored: r.explored,
    depthLimited: r.depthLimited,
    worlds: r.worlds,
    commits: r.commits,
    guardEvaluations: r.guardEvaluations,
    chart: r.chart.map((c) => ({ check: c.check, ok: c.ok, detail: c.detail })),
    unreached: r.unreached,
    properties,
  };
}

/**
 * The files of a report, opened while the process may still write: the text at `path` and, when `json` is set, the JSON beside it (`<path>.json`), the only files
 * the binary writes. The process then gives up its permission to write (`giveUp`), and `write` goes through the files it holds.
 */
export class ReportFiles {
  private constructor(private readonly text: Deno.FsFile, private readonly json: Deno.FsFile | null) {}

  static open(path: string, json: boolean): ReportFiles {
    const open = (p: string) => Deno.openSync(p, { write: true, create: true, truncate: true });
    return new ReportFiles(open(path), json ? open(`${path}.json`) : null);
  }

  write(text: string, json?: Record<string, unknown>) {
    this.writeRaw(text, json === undefined ? undefined : jsonPretty(json) + "\n");
  }

  /** The text, and the JSON as the text of its file. */
  writeRaw(text: string, json?: string) {
    put(this.text, text);
    if (this.json !== null && json !== undefined) put(this.json, json);
    this.text.close();
    this.json?.close();
  }

  /** The run failed: the files say so (they were opened before the process gave up writing, and cannot be removed now). */
  fail(message: string) {
    try {
      put(this.text, `error: ${message}\n`);
      if (this.json !== null) put(this.json, jsonPretty({ error: message, exit: 2 }) + "\n");
    } finally {
      this.text.close();
      this.json?.close();
    }
  }

  /** The report in pieces: the text goes to stdout and to the text file, the JSON to the JSON file; a piece is written when enough is held. */
  stream(): ReportSink {
    return new ReportSink(this.text, this.json);
  }
}

/** A report written in pieces: the text goes to its file, or to stdout when there is none (then the verdict line only goes to stdout); the JSON to its file. */
export class ReportSink {
  constructor(private readonly textFile: Deno.FsFile | null, private readonly jsonFile: Deno.FsFile | null) {}

  addText(s: string) {
    if (this.textFile !== null) put(this.textFile, s);
    else put(Deno.stdout, s);
  }

  addJson(s: string) {
    if (this.jsonFile !== null) put(this.jsonFile, s);
  }

  /** The verdict line, on stdout, when the text went to a file. */
  verdict(line: string) {
    if (this.textFile !== null) put(Deno.stdout, line + "\n");
  }

  close() {
    this.textFile?.close();
    this.jsonFile?.close();
  }
}

function put(file: { writeSync(p: Uint8Array): number }, text: string | Uint8Array) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  for (let off = 0; off < bytes.length;) off += file.writeSync(bytes.subarray(off));
}

export function makeParent(path: string) {
  const i = path.lastIndexOf("/");
  if (i > 0) Deno.mkdirSync(path.slice(0, i), { recursive: true });
}

/** A report that must not survive a run that fails is removed before anything can fail. */
export function removeStale(path: string) {
  for (const p of [path, `${path}.json`]) {
    try { Deno.removeSync(p); } catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e; }
  }
}
