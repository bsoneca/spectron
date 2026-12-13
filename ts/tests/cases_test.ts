// The unit tests of the kernel, as data: every case is an object of ts/tests/cases/*.json, and this file is only the reader that runs a kind of case.
// A case has a `name`, a `kind` and what that kind takes; `deno test` runs each as one test. The working directory is the repository root.
//
// A program is named (`"flows/cancel/cancel.json"`), or edited (`{"file": ..., "edit": [{"set": "a.b.c", "value": ...}, {"delete": "a.b"}], "text": [[from, to]]}`),
// or a template with its holes filled (`{"template": ..., "with": {"@op": "<"}}`), or raw text (`{"text": "..."}`).
// A command is the report's own JSON: `{"create": {machine, key, input, state}}`, `{"send": ...}`, `{"env": ...}`, `{"advance": n}`.
import assert from "node:assert/strict";
import { explore, chartChecks, specExit } from "../explorer.ts";
import { jsonCompact, jsonPretty, showList, showMap } from "../fmt.ts";
import { advance, cmdJson, create, describeCmd, env, Kernel, send, worldLine } from "../kernel.ts";
import type { Cmd, Outcome, World } from "../kernel.ts";
import { oracle } from "../oracle.ts";
import { parseProgram, ProgramError } from "../program.ts";
import type { Program } from "../program.ts";
import { specJson, specText } from "../report.ts";
import { describe, RulesError, withRules } from "../rules.ts";
import type { Rules } from "../rules.ts";
import { buildTable, toJsonLines } from "../table.ts";
import { collisionChecks } from "../collision.ts";
import { pins, versionLine } from "../version.ts";
import { FileSource, MemorySource, TraceError, TraceFile } from "../trace.ts";
import { check3 } from "../tracereport.ts";
import { defaultOptions } from "../tracecheck.ts";
import type { V } from "../fmt.ts";
import { AdapterError, splitCommand } from "../adapter.ts";
import { CheckError, parseCheck } from "../flowcheck.ts";
import { replayRow } from "../replaycmd.ts";
import { checkEvidence, evidenceOf, fileEvidence } from "../evidence.ts";
import type { Evidence } from "../evidence.ts";
import { failPage, renderHtml } from "../html.ts";
import { canonText, digestOf } from "../canon.ts";
import { ReplayError } from "../replay.ts";
import { adapterTest, BUILT_IN_PROGRAM } from "../adaptertest.ts";
import { emptyPositions, expected, loadPositions, scan, sidecarText } from "../positions.ts";
import { decisionLine, decisions, explain } from "../why.ts";

// deno-lint-ignore no-explicit-any
type Json = any;

// ---- programs and commands

function editAt(root: Json, path: string): [Json, string] {
  const parts = path.split(".");
  let o = root;
  for (const p of parts.slice(0, -1)) o = o[p];
  return [o, parts[parts.length - 1]];
}

function programText(p: Json): string {
  if (typeof p === "string") return Deno.readTextFileSync(p);
  if (p.text !== undefined && p.file === undefined) return p.text;
  let text: string;
  if (p.template !== undefined) {
    text = Deno.readTextFileSync(p.template);
    for (const [hole, v] of Object.entries<string>(p.with ?? {})) text = text.replaceAll(hole, v);
  } else text = Deno.readTextFileSync(p.file);
  for (const [from, to] of p.text ?? []) {
    assert.ok(text.includes(from), `the program text has no ${from} to replace`);
    text = text.replaceAll(from, to);
  }
  if (p.edit) {
    const root = JSON.parse(text);
    for (const e of p.edit) {
      const [o, k] = editAt(root, e.set ?? e.delete);
      if ("set" in e) o[k] = e.value;
      else delete o[k];
    }
    text = JSON.stringify(root);
  }
  return text;
}

const label = (p: Json) => (typeof p === "string" ? p : p.file ?? p.template ?? "case");
const load = (p: Json): Program => parseProgram(programText(p), label(p));
const loadWithRules = (p: Json): Promise<Program> => withRules(load(p));

const valueMap = (o: Json): Map<string, V> => new Map(Object.entries(o ?? {}) as [string, V][]);
function cmdOf(j: Json): Cmd {
  if (j.create) return create(j.create.machine, j.create.key, valueMap(j.create.input), j.create.state ?? null);
  if (j.send) return send(j.send.machine, j.send.key, j.send.event, valueMap(j.send.payload));
  if (j.env) return env(j.env.machine, j.env.key, j.env.event);
  if ("advance" in j) return advance(j.advance);
  throw new Error(`not a command: ${JSON.stringify(j)}`);
}

/** The world after the commands, each of which must apply (a refusal leaves the world and is the case's own business, so it is checked where the case says). */
function drive(k: Kernel, steps: Json[], from?: World): { world: World; outcomes: Outcome[] } {
  let world = from ?? k.initialWorld();
  const outcomes: Outcome[] = [];
  for (const s of steps) {
    const o = k.commit(world, cmdOf(s));
    outcomes.push(o);
    world = o.world;
  }
  return { world, outcomes };
}

function checkOutcomes(outcomes: Outcome[], expect: Json[] | undefined, steps: Json[]) {
  (expect ?? []).forEach((e, i) => {
    const o = outcomes[i];
    const at = `step ${i + 1} (${describeCmd(cmdOf(steps[i]))})`;
    if (e.applied !== undefined) assert.equal(o.applied, e.applied, `${at}: applied (${o.reason})`);
    if (e.reasonHas !== undefined) assert.ok(o.reason.includes(e.reasonHas), `${at}: reason "${o.reason}" lacks "${e.reasonHas}"`);
    if (e.violations !== undefined) assert.deepEqual(o.violations.map((v) => v.property), e.violations, `${at}: violations`);
    if (e.dropped !== undefined) assert.equal(o.dropped.length, e.dropped, `${at}: dropped triggers`);
  });
}

function checkFields(program: Program, world: World, fields: Record<string, Record<string, V>> | undefined) {
  for (const [name, want] of Object.entries(fields ?? {})) {
    const [m, key] = name.split("/");
    const row = world.rows.get(program.ref(m, Number(key)));
    assert.ok(row, `${name} is not in the world`);
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((f) => [f, row.fields.get(f) ?? null])), want, `${name}'s fields`);
  }
}

function checkRows(program: Program, world: World, states: Record<string, string> | undefined) {
  for (const [name, state] of Object.entries(states ?? {})) {
    const [m, key] = name.split("/");
    assert.equal(world.rows.get(program.ref(m, Number(key)))?.state, state, `${name}'s state`);
  }
}

let fakeCount = 0;
/** The program's file, for a case that names a file. */
const programFile = (p: Json): string => (typeof p === "string" ? p : p.file);

// ---- the kinds

type Run = (c: Json) => void | Promise<void>;

const kinds: Record<string, Run> = {
  /** Commands on a program, each outcome and the rows after. */
  commits(c) {
    const program = load(c.program);
    const k = new Kernel(program);
    const { world, outcomes } = drive(k, c.steps);
    checkOutcomes(outcomes, c.expect, c.steps);
    checkRows(program, world, c.states);
    checkFields(program, world, c.fields);
  },

  /** The exit status of check 1: 0 when every chart check passes and every property holds, 1 when one does not. */
  async exit(c) {
    assert.equal(specExit(explore(await loadWithRules(c.program))), c.exit);
  },

  /** The comparison guard: each operator compares as ints, and `yes` says for which `at` it holds against `lo` = 1. */
  cmp(c) {
    const moves = (op: string, lo: number | null, at: number | null): boolean => {
      const k = new Kernel(load({ template: "ts/tests/programs/cmp.json", with: { "@op": op, "@a": "$event.at", "@b": "lo" } }));
      const w = k.commit(k.initialWorld(), create("m", 1, lo === null ? new Map() : new Map([["lo", lo]]))).world;
      return k.commit(w, send("m", 1, "poke", at === null ? new Map() : new Map([["at", at]]))).applied;
    };
    for (const [op, yes] of Object.entries<number[]>(c.yes)) for (const at of [0, 1, 2]) assert.equal(moves(op, 1, at), yes.includes(at), `at ${at} ${op} lo 1`);
    for (const op of ["<", "<=", "==", "!=", ">=", ">"]) {
      assert.equal(moves(op, null, 1), false, `absent lo, ${op}`);
      assert.equal(moves(op, 1, null), false, `absent at, ${op}`);
      assert.equal(moves(op, null, null), false, `both absent, ${op}`);
    }
  },

  /** The commands enabled in the world after `steps`: the creates' inputs, or the sends' payloads. */
  enabled(c) {
    const program = load(c.program);
    const k = new Kernel(program);
    const { world } = drive(k, c.steps ?? []);
    const cmds = k.enabledCommands(world);
    if (c.creates) assert.deepEqual(cmds.filter((x) => x.k === "create").map((x) => x.k === "create" ? Object.fromEntries(x.input) : null), c.creates);
    if (c.sends) assert.deepEqual(cmds.filter((x) => x.k === "send").map((x) => x.k === "send" ? Object.fromEntries(x.payload) : null), c.sends);
    if (c.describe) assert.deepEqual(cmds.map(describeCmd), c.describe);
  },

  /** The chart checks of a program: all hold, or the failing ones name what they say. */
  chart(c) {
    const checks = chartChecks(load(c.program));
    if (c.ok) assert.ok(checks.every((x) => x.ok), checks.filter((x) => !x.ok).map((x) => x.detail).join("; "));
    const detail = checks.filter((x) => !x.ok).map((x) => x.detail).join("; ");
    for (const s of c.problems ?? []) assert.ok(detail.includes(s), `the chart checks say "${detail}", which lacks "${s}"`);
  },

  /** A program that is refused when it is loaded: the error names the file and the field. */
  "program-error"(c) {
    assert.throws(() => parseProgram(programText(c.program), c.file ?? "case.json"), (e: Error) => {
      assert.ok(e instanceof ProgramError, `${e}`);
      for (const s of c.has) assert.ok(e.message.includes(s), `"${e.message}" lacks "${s}"`);
      return true;
    });
  },

  /** Check 1 on a program: the counts, which properties hold, the shortest ledgers, the states never reached. */
  async explore(c) {
    const program = await loadWithRules(c.program);
    const r = explore(program);
    const e = c.expect;
    if (e.chartOk !== undefined) assert.equal(r.chart.every((x) => x.ok), e.chartOk, r.chart.filter((x) => !x.ok).map((x) => x.detail).join("; "));
    if (e.explored !== undefined) assert.equal(r.explored, e.explored);
    for (const f of ["worlds", "commits", "guardEvaluations", "depthLimited"] as const) if (e[f] !== undefined) assert.equal(r[f], e[f], f);
    if (e.unreached) assert.deepEqual(r.unreached, e.unreached);
    for (const [n, ok] of Object.entries<boolean>(e.holds ?? {})) assert.equal(r.properties.get(n)?.ok, ok, `property ${n}: ${r.properties.get(n)?.detail}`);
    for (const [n, len] of Object.entries<number>(e.shortest ?? {})) assert.equal(r.properties.get(n)?.ledger?.length, len, `the shortest ledger of ${n}`);
    for (const [n, cmds] of Object.entries<Json[]>(e.ledger ?? {})) assert.deepEqual(r.properties.get(n)?.ledger?.map(cmdJson), cmds.map((x) => cmdJson(cmdOf(x))), `the ledger of ${n}`);
    for (const [n, s] of Object.entries<string>(e.detailHas ?? {})) assert.ok(r.properties.get(n)?.detail?.includes(s), `the detail of ${n}: ${r.properties.get(n)?.detail}`);
    if (e.rulesAsked !== undefined) assert.equal(program.answers.stats?.asked, e.rulesAsked);
    if (e.rulesQuestions !== undefined) assert.equal(program.answers.stats?.questions, e.rulesQuestions);
    if (e.sameAs) { // the same worlds and commits as another program, and the same verdicts
      const other = explore(await loadWithRules(e.sameAs));
      assert.equal(r.worlds, other.worlds);
      assert.equal(r.commits, other.commits);
      assert.equal(r.guardEvaluations, other.guardEvaluations);
      assert.deepEqual([...r.properties].map(([n, p]) => [n, p.ok]), [...other.properties].map(([n, p]) => [n, p.ok]));
    }
  },

  /** The ledgers and counts of a program are a golden report's, command for command. */
  golden(c) {
    const r = explore(load(c.program));
    const golden = JSON.parse(Deno.readTextFileSync(c.golden));
    assert.ok(r.chart.every((x) => x.ok));
    assert.equal(r.worlds, c.worlds);
    assert.equal(r.worlds, golden.worlds, "worlds");
    assert.equal(r.commits, golden.commits, "commits");
    assert.equal(r.guardEvaluations, golden.guards.evaluations, "guard evaluations");
    for (const p of c.ledgers ?? []) assert.deepEqual(r.properties.get(p)?.ledger?.map((x) => jsonCompact(cmdJson(x))), golden.properties[p].ledger.map((x: Json) => JSON.stringify(x)), p);
  },

  /** A program's report is what a file holds, text and JSON; `lines` are the lines allowed to differ (a regular expression each, and the line it must give). */
  async report(c) {
    const program = await loadWithRules(c.program);
    const r = explore(program);
    const swap = (text: string) => c.swap ? c.swap.reduce((t: string, [re, to]: [string, string]) => t.replace(new RegExp(re, "gm"), to), text) : text;
    assert.equal(specText(r), swap(Deno.readTextFileSync(c.text)), "the text report");
    assert.equal(jsonPretty(specJson(r)) + "\n", Deno.readTextFileSync(c.json), "the JSON report");
  },

  /** Two runs of the same program give the same report. */
  async determinism(c) {
    const a = specText(explore(await loadWithRules(c.program)));
    const b = specText(explore(await loadWithRules(c.program)));
    assert.equal(a, b);
  },

  /** The table of single-instance arrows: its counts, what it skips, and some lines. */
  async table(c) {
    const t = buildTable(await loadWithRules(c.program));
    const e = c.expect;
    if (e.lines !== undefined) assert.equal(t.lines.length, e.lines);
    if (e.applied !== undefined) assert.equal(t.lines.filter((l) => l.target !== null).length, e.applied);
    if (e.refused !== undefined) assert.equal(t.lines.filter((l) => l.target === null).length, e.refused);
    if (e.skipped) assert.deepEqual(t.skipped.map((s) => [s.machine, s.state, s.event, s.why]), e.skipped);
    if (e.byEvent) {
      const by: Record<string, number> = {};
      for (const l of t.lines) by[l.event] = (by[l.event] ?? 0) + 1;
      assert.deepEqual(by, e.byEvent);
    }
    for (const q of e.answers ?? []) {
      const hit = t.lines.filter((l) => l.state === q.state && l.event === q.event && l.machine === (q.machine ?? l.machine) &&
        Object.entries<V>(q.fields ?? {}).every(([k, v]) => l.fields.get(k) === v) && Object.entries<V>(q.payload ?? {}).every(([k, v]) => l.payload.get(k) === v));
      assert.equal(hit.length, 1, `${hit.length} lines for ${JSON.stringify(q)}`);
      assert.equal(hit[0].target, q.target, `the answer for ${JSON.stringify(q)}`);
    }
    if (e.refusalsAreArrows) assert.ok(t.lines.filter((l) => l.target === null).every((l) => l.reason === `${l.state} ignores ${l.event}`));
    if (e.start) { // the arrows of an inside event that stamp the clock
      const start = t.lines.filter((l) => l.machine === e.start.machine && l.event === e.start.event && l.state === e.start.state);
      assert.equal(start.length, e.start.count);
      assert.ok(start.every((l) => l.target === e.start.target && l.after!.get(e.start.stamp) === l.now));
      assert.deepEqual([...new Set(start.map((l) => l.now))].sort((a, b) => a - b), e.start.clock);
    }
    if (e.jsonl) {
      const lines = toJsonLines(t).trim().split("\n");
      assert.equal(lines.length, e.jsonl.count);
      assert.equal(lines[0], e.jsonl.header);
      assert.equal(lines[1], e.jsonl.first);
      assert.ok(lines.slice(1).some((l) => l.endsWith(e.jsonl.refusedEnding)));
    }
  },

  /**
   * The page of `--html` (ts/html.ts, ts/evidence.ts) on evidence made here: the embedded JSON parses back to the evidence (`report` holds the strings the page must survive),
   * and the evidence checked against its files (`check`) drops the places past the end of a code file the page shows, with the note lines `notes`, the file notes
   * `fileNotes` and the steps `steps` left.
   */
  html(c) {
    const specTexts = new Map<string, string>();
    const codeTexts = new Map<string, string>();
    for (const f of c.specFiles ?? []) specTexts.set(f.path, f.text);
    for (const f of c.codeFiles ?? []) codeTexts.set(f.path, f.text);
    const ev: Evidence = evidenceOf("seq", c.title ?? "a run", "Verdict: DIFFERS", c.report ?? "", fileEvidence(specTexts, codeTexts));
    const page = renderHtml(ev);
    const tag = `<script type="application/json" id="evidence">`;
    const start = page.indexOf(tag);
    assert.ok(start >= 0, "the page has the embedded evidence");
    const json = page.slice(start + tag.length, page.indexOf("</script>", start));
    assert.ok(!json.includes("</script") && !json.includes("<!--"), `the embedded JSON holds a script end or an HTML comment: ${json.slice(0, 200)}`);
    assert.deepEqual(JSON.parse(json), JSON.parse(JSON.stringify(ev)), "the embedded JSON parses back to the evidence");
    if (c.check !== undefined) {
      const checked = checkEvidence(ev);
      assert.deepEqual(checked.text.split("\n").filter((l) => l.includes("past the end of the file")), c.check.notes ?? [], "the note lines");
      for (const f of c.check.fileNotes ?? []) assert.ok(checked.files.find((x) => x.path === f.path)?.note?.includes(f.note), `the note of ${f.path}: ${JSON.stringify(checked.files)}`);
      for (const s of c.check.steps ?? []) {
        const got = checked.steps.find((x) => x.label === s.label);
        assert.ok(got, `no step ${s.label} in the checked evidence`);
        assert.deepEqual(got.lines, s.lines, `the lines of ${s.label}`);
        assert.deepEqual(got.calls.map((x) => [x.label, x.file ?? null, x.line ?? null]), s.calls, `the calls of ${s.label}`);
      }
    }
  },

  /** The page of `--html` for a failed run: the message is escaped, the CSP is there, nothing is loaded from outside. */
  failPage(c) {
    const page = failPage(c.message ?? "");
    assert.ok(page.startsWith("<!DOCTYPE html>"), "a doctype");
    assert.ok(page.includes(`http-equiv="Content-Security-Policy"`), "the CSP");
    assert.ok(!page.includes("<script"), `a raw script element: ${page}`);
    assert.ok(!/(src|href)=/.test(page), "nothing loaded from outside");
    for (const want of c.contains ?? []) assert.ok(page.includes(want), `the page lacks ${want}: ${page}`);
  },

  /** A fake in place of the rules: what the kernel asks of it, and what it does with the answers. */
  rulesFake(c) {
    const program = load(c.program);
    const asked: string[] = [];
    const answer = c.fake;
    const fake: Rules = {
      stats: null,
      reduce() {
        throw new RulesError("the fake has no reducer");
      },
      verdict(rule, event, fields, payload, now) {
        asked.push(`${rule.machine}.${rule.rule} on ${event} ${showList([...fields.values()])} ${showList(rule.event.map((f) => payload.get(f) ?? null))}`);
        if (answer === "true") return true;
        if (answer === "false") return false;
        if (answer === "throws") throw new RulesError("order.isLate: the rule threw");
        // "late": the data flow's own isLate and isPermanent, written here
        if (rule.rule === "isLate") return ((payload.get("canceled_at") as number | null) ?? -1) >= ((fields.get("shipped_at") as number | null) ?? Number.MAX_SAFE_INTEGER);
        return payload.get("permanent") === true;
      },
    };
    const k = new Kernel(program, fake);
    for (const run of c.runs) {
      const { outcomes } = drive(k, run.steps);
      checkOutcomes(outcomes, run.expect, run.steps);
    }
    if (c.asked) assert.deepEqual(asked, c.asked);
    if (c.error) {
      const w = k.commit(k.initialWorld(), cmdOf(c.errorSteps[0])).world;
      assert.throws(() => k.commit(w, cmdOf(c.errorSteps[1])), (e: Error) => e instanceof RulesError && e.message === c.error);
    }
  },

  /** A rule is loaded as a rule, with what it declares it reads; the program's rules are none when it has none. */
  rulesLoaded(c) {
    const p = load(c.program);
    for (const [g, want] of Object.entries<Json>(c.guards ?? {})) assert.deepEqual(p.machine(c.machine).guards.get(g)?.spec, { k: "rule", machine: c.machine, ...want });
    assert.equal(p.machine(c.machine).rules, c.file ?? null);
    for (const [a, want] of Object.entries<Json>(c.actions ?? {})) assert.deepEqual(p.machine(c.machine).actions.get(a), want);
    if (c.noRules) assert.equal(p.answers.stats, null);
    if (c.describe) assert.deepEqual(JSON.parse(JSON.stringify(describe(p))), c.describe);
  },

  /** The real rules, in pronto's runtime: exploring with this rules file is an error naming the guard, or runs and counts its questions. */
  async rulesRun(c) {
    const program = await loadWithRules(c.program);
    if (c.error) {
      assert.throws(() => explore(program), (e: Error) => {
        assert.ok(e instanceof RulesError, `${e}`);
        for (const s of c.error) assert.ok(e.message.includes(s), `"${e.message}" lacks "${s}"`);
        return true;
      });
    }
    if (c.boundary) { // a wrong rule at the boundary is another verdict
      const k = new Kernel(program);
      const { outcomes } = drive(k, c.boundary.steps);
      checkOutcomes(outcomes, c.boundary.expect, c.boundary.steps);
    }
  },

  /** Commands on a program whose actions are rules, run by pronto's runtime: each outcome, the rows' fields after, and what the runtime was asked. */
  async reduced(c) {
    const program = await loadWithRules(c.program);
    const k = new Kernel(program);
    const { world, outcomes } = drive(k, c.steps);
    checkOutcomes(outcomes, c.expect, c.steps);
    checkFields(program, world, c.fields);
    if (c.reduced) assert.deepEqual(program.answers.stats?.reduced, c.reduced);
  },

  /** A reducer that fails (or whose program is refused as the runtime starts) is an error that names the action, never a no-op. */
  async reducedError(c) {
    const program = await loadWithRules(c.program);
    const k = new Kernel(program);
    const world = k.commit(k.initialWorld(), cmdOf(c.steps[0])).world;
    assert.throws(() => k.commit(world, cmdOf(c.steps[1])), (e: Error) => {
      assert.ok(e instanceof RulesError, `${e}`);
      for (const s of c.error) assert.ok(e.message.includes(s), `"${e.message}" lacks "${s}"`);
      return true;
    });
  },

  /** The sidecar's protocol: lines in, lines out (the ids are the lines' own). */
  async sidecar(c) {
    const cmd = new Deno.Command(Deno.execPath(), {
      args: ["run", "--frozen", "--config", "ts/deno.json", "--allow-import=raw.githubusercontent.com", "--allow-env=LOCKDOWN_*", "--allow-read", "ts/main.ts", "_rules-sidecar"],
      stdin: "piped", stdout: "piped", stderr: "null",
    });
    const proc = cmd.spawn();
    const w = proc.stdin.getWriter();
    await w.write(new TextEncoder().encode(c.lines.map((l: Json) => JSON.stringify(l)).join("\n") + "\n"));
    await w.close();
    const out = new TextDecoder().decode((await proc.output()).stdout).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(out.length, c.expect.length);
    c.expect.forEach((e: Json, i: number) => {
      assert.equal(out[i].id, e.id, `the reply to line ${i + 1} carries its id`);
      for (const k of ["ok", "verdict", "permissions"]) if (e[k] !== undefined) assert.equal(out[i][k], e[k]);
      if (e.pins) assert.deepEqual(out[i].pins, pins(), "the init reply names the releases the sidecar embeds");
      if (e.errorHas !== undefined) assert.ok(String(out[i].error).includes(e.errorHas), `the error "${out[i].error}" lacks "${e.errorHas}"`);
    });
  },

  /** The oracle on the program's own table, or on a table altered line by line: the verdict, or the error. */
  async oracle(c) {
    const program = await loadWithRules(c.program);
    let lines = toJsonLines(buildTable(program)).trim().split("\n").map((l) => JSON.parse(l));
    for (const t of c.tamper ?? []) {
      if (t.dropWhere) lines = lines.filter((l, i) => i === 0 || !Object.entries<Json>(t.dropWhere).every(([k, v]) => l[k] === v));
      if (t.header) Object.assign(lines[0], t.header);
      if (t.line !== undefined) { const [o, k] = editAt(lines[t.line], t.set); o[k] = t.value; }
    }
    const file = c.program as string;
    const table = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
    if (c.error) {
      await assert.rejects(() => oracle(file, table), (e: Error) => e.message.includes(c.error));
      return;
    }
    const r = await oracle(file, table);
    assert.equal(r.exit, c.exit);
    for (const s of c.has ?? []) assert.ok(r.report.includes(s), `the report lacks "${s}"`);
  },

  /** The rule names of a machine whose guards and action lists would collide under a joined name: each arrow runs its own. */
  async collision(_c) {
    for (const [what, ok] of await collisionChecks()) assert.ok(ok, what);
  },

  /** How values are written: a map, a list, the pretty and the compact JSON. */
  fmt(c) {
    const input = c.input;
    const got = c.fn === "showMap" ? showMap(valueMap(input))
      : c.fn === "showList" ? showList(input)
      : c.fn === "jsonPretty" ? jsonPretty(input)
      : c.fn === "jsonCompact" ? jsonCompact(input)
      : c.fn === "describe" ? describeCmd(cmdOf(input))
      : c.fn === "worldLine" ? (() => {
        const program = load(c.program);
        const { world } = drive(new Kernel(program), c.steps);
        return worldLine(program, world);
      })()
      : (() => { throw new Error(`no function ${c.fn}`); })();
    assert.equal(got, c.expect);
  },


  /**
   * Check 3 on trace text (`lines`, or `text`, or `bytes`): the exit status, the verdict of each step (a snapshot has none), what the text report has and lacks, and the JSON report
   * (it must parse). `error` is a trace that is refused: the message names the file and the line. `cap` is the world-set cap.
   */
  async trace(c) {
    const program = await loadWithRules(c.program);
    const eol = c.eol ?? "\n";
    const bytes: Uint8Array = c.bytes ? Uint8Array.from(c.bytes) : new TextEncoder().encode(c.text ?? c.lines.join(eol) + (c.noFinalEol ? "" : eol));
    const file = new TraceFile(new MemorySource(bytes), "t.jsonl");
    let text = "", json = "";
    let shown = "";
    const opts = { cap: c.cap ?? 1000, strict: c.strict ?? false, maxNotCovered: c.maxNotCovered ?? null, allowEmpty: c.allowEmpty ?? false };
    const run = () => check3(program, file, "spec.json", { addText: (s) => { text += s; }, addJson: (s) => { json += s; }, verdict: (l) => { shown = l; } }, opts, c.verbose ?? true);
    if (c.error) {
      assert.throws(run, (e: Error) => {
        assert.ok(e instanceof TraceError, `${e}`);
        for (const s of c.error) assert.ok(e.message.includes(s), `"${e.message}" lacks "${s}"`);
        return true;
      });
      assert.equal(text + json, "", "an error writes no report");
      return;
    }
    const exit = run();
    assert.equal(exit, c.exit, text);
    const report = JSON.parse(json);
    assert.equal(report.exit, exit, "the JSON report's exit");
    if (c.steps) assert.deepEqual(report.steps.map((s: Json) => s.verdict), c.steps, text);
    if (c.verdict) assert.equal(report.verdict, c.verdict);
    assert.ok(shown.startsWith("Verdict: "), `the verdict line: ${shown}`);
    if (c.counts) for (const [k, v] of Object.entries(c.counts)) assert.equal(report.counts[k], v, `counts.${k}: ${json}`);
    if (c.rows !== undefined) assert.ok(text.includes(`\n${c.rows} rows, `), `rows: ${text}`);
    for (const s of c.has ?? []) assert.ok(text.includes(s), `the report lacks "${s}":\n${text}`);
    for (const s of c.lacks ?? []) assert.ok(!text.includes(s), `the report has "${s}":\n${text}`);
    if (c.worlds) assert.deepEqual(report.steps.map((s: Json) => [s.worldsBefore, s.worldsAfter]), c.worlds);
  },

  /** A committed trace file read from disk through the same reader as the binary: the report is the committed one, text and JSON. */
  async traceFile(c) {
    const program = await loadWithRules(c.program);
    const f = Deno.openSync(c.trace);
    try {
      const file = new TraceFile(new FileSource(f), c.trace);
      let text = "", json = "";
      const exit = check3(program, file, c.program, { addText: (s) => { text += s; }, addJson: (s) => { json += s; }, verdict: () => {} }, defaultOptions, c.verbose ?? false);
      assert.equal(exit, c.exit);
      assert.equal(text, Deno.readTextFileSync(c.report), "the text report");
      assert.equal(json, Deno.readTextFileSync(c.report + ".json"), "the JSON report");
    } finally {
      f.close();
    }
  },
  /** A command line as the words the adapter is started with. */
  splitCommand(c) {
    if (c.error) assert.throws(() => splitCommand(c.line), AdapterError, c.error);
    else assert.deepEqual(splitCommand(c.line), c.words);
  },

  /** A flow's check.json as the replay reads it. */
  checkFile(c) {
    const check = parseCheck(c.json !== undefined ? JSON.stringify(c.json) : Deno.readTextFileSync(c.file), c.file ?? "case");
    if (c.depth !== undefined) assert.equal(check.depth, c.depth);
    if (c.prefix !== undefined) assert.equal(check.prefix, c.prefix);
    if (c.suffix !== undefined) assert.equal(check.suffix, c.suffix);
    if (c.aborts !== undefined) assert.deepEqual([...check.aborts].sort(), [...c.aborts].sort());
    if (c.faults !== undefined) assert.deepEqual(Object.fromEntries(check.faults), c.faults);
    if (c.lost !== undefined) assert.deepEqual([...check.lost].sort(), [...c.lost].sort());
    if (c.late !== undefined) assert.deepEqual([...check.late].sort(), [...c.late].sort());
    if (c.stall !== undefined) assert.deepEqual([...check.stall].sort(), [...c.stall].sort());
    if (c.exclude !== undefined) assert.deepEqual(Object.fromEntries([...check.exclude].map(([m, f]) => [m, [...f]])), c.exclude);
  },

  /** A check.json that is refused, with the words that say why. */
  checkRefused(c) {
    assert.throws(() => parseCheck(c.text ?? JSON.stringify(c.json), "case"), (e: unknown) => e instanceof CheckError && e.message.includes(c.error), c.error);
  },

  /**
   * The replay of a program against the scripted adapter (ts/tests/fake_adapter.ts, started as its own process), with the defects and misbehaviours `adapter` asks for.
   * `expect` is the outcome: an exit and what the report has and lacks, or an error (its class and words). `cwd` is the directory the row runs in (the code files the
   * page shows are read from it, as `--html` does). `"test": true` asks for the failing test, as `--test <file>` does: `expect.testFile.contains` are words the test's
   * text must hold, `expect.testFile.empty` that no test was exported (the file stays empty), and `expect.stderr` the words the line about it says. The adapter process
   * is gone afterwards: no process of this case's tag is left (pgrep on a tag that only this case's command line carries).
   */
  async replay(c) {
    const program = await loadWithRules(c.program);
    const tag = `spectron-case-${Deno.pid}-${++fakeCount}`;
    // a case that says `aborted` proves the tool sent `abort`: the adapter writes each one it receives to this file
    const abortLog = c.expect.aborted === undefined ? null : Deno.makeTempFileSync({ prefix: "spectron-abort-" });
    const cmd = [
      Deno.execPath(), "run", "--frozen", "--config", "ts/deno.json", "--allow-read", "--allow-write", "--allow-env", "--allow-import=raw.githubusercontent.com",
      "ts/tests/fake_adapter.ts", programFile(c.program), ...(c.adapter ?? []), "--tag", tag, ...(abortLog === null ? [] : ["--abort-log", abortLog]),
    ].join(" ");
    const check = c.check === undefined ? null : parseCheck(JSON.stringify(c.check), "case");
    const bounds = { depth: c.depth ?? 9, prefix: c.prefix ?? 3, suffix: 2 };
    // a case that says `test` asks for the failing test, as --test does: it goes in this file, and `expect.testFile` says what it holds
    const testFile = c.test === true ? Deno.makeTempFileSync({ prefix: "spectron-test-" }) : null;
    let outcome: { exit: number; text: string; warnings: string[]; test?: { file: string; text: string } | { none: string } } | null = null;
    let failed: unknown = null;
    const cwd = Deno.cwd();
    try {
      if (c.cwd !== undefined) Deno.chdir(c.cwd);
      outcome = await replayRow({
        program, programSha: "0".repeat(64), specPath: "spec.json", mode: c.mode ?? "seq", adapter: c.adapterName ?? "fake", mutant: c.mutant ?? null, check, bounds,
        connect: { cmd, channel: c.channel ?? "pipes" }, timeoutMs: c.timeout === 0 ? undefined : c.timeout ?? 8000, skipUnsupported: c.skip ?? false, all: c.all ?? false,
        hangMs: c.hangMs ?? 100,
        ...(c.report ? { report: { where: true, pos: emptyPositions(), sites: false, lines: false } } : {}),
        ...(testFile !== null ? { test: true } : {}),
      });
    } catch (e) {
      failed = e;
    } finally {
      if (c.cwd !== undefined) Deno.chdir(cwd);
    }
    // what the binary writes into the file --test named, as it does from the outcome (the file stays empty when no test was exported)
    if (testFile !== null) {
      if (outcome !== null && outcome.test !== undefined && "file" in outcome.test) Deno.writeFileSync(testFile, new TextEncoder().encode(outcome.test.text));
    }
    const e = c.expect;
    if (e.error !== undefined) {
      assert.ok(failed !== null, `the replay ended with exit ${outcome?.exit}, not an error:\n${outcome?.text}`);
      const cls = { AdapterError, ReplayError }[e.class as string] ?? Error;
      assert.ok(failed instanceof cls, `the error is ${(failed as Error).constructor.name}: ${(failed as Error).message}`);
      for (const w of [].concat(e.error)) assert.ok((failed as Error).message.includes(w), `the error "${(failed as Error).message}" lacks "${w}"`);
    } else {
      assert.ok(failed === null, `the replay failed: ${(failed as Error | null)?.message}`);
      const text = outcome!.text;
      assert.equal(outcome!.exit, e.exit, `exit; the report:\n${text}`);
      for (const w of e.contains ?? []) assert.ok(text.includes(w), `the report lacks "${w}":\n${text}`);
      for (const w of e.lacks ?? []) assert.ok(!text.includes(w), `the report has "${w}":\n${text}`);
      for (const w of e.warnings ?? []) assert.ok(outcome!.warnings.some((x) => x.includes(w)), `no warning has "${w}": ${outcome!.warnings}`);
    }
    // the test --test asked for: the text it holds, or that it is empty (an exported test, or the reason none was, both said on stderr)
    if (testFile !== null) {
      const got = Deno.readTextFileSync(testFile);
      Deno.removeSync(testFile);
      if (e.testFile !== undefined) {
        if (e.testFile.empty === true) assert.equal(got, "", `a test was written and the case says the file is empty:\n${got.slice(0, 400)}`);
        for (const w of e.testFile.contains ?? []) assert.ok(got.includes(w), `the test lacks "${w}":\n${got.slice(0, 800)}`);
      }
      for (const w of e.stderr ?? []) {
        const t = outcome === null ? null : outcome.test;
        // the line the binary says on stderr, made the same way it makes it
        const said = t === null || t === undefined ? null : "file" in t ? `wrote a failing test to <path> (the adapter names it ${t.file}): it fails on this code, and passes once the code does what the specification says on this path`
          : "none" in t ? `no test written to <path> (it is empty): ${t.none}` : null;
        assert.ok(said !== null && said.includes(w), `stderr said ${JSON.stringify(said)}, and the case wants "${w}"`);
      }
    }
    if (abortLog !== null) {
      const sent = Deno.readTextFileSync(abortLog);
      Deno.removeSync(abortLog);
      assert.equal(sent.split("\n").filter((l) => l !== "").length, e.aborted, `the adapter was sent ${JSON.stringify(sent)}, and ${e.aborted} abort(s) were expected`);
    }
    // the adapter is not running any more
    const left = new Deno.Command("pgrep", { args: ["-f", "--", tag], stdout: "piped", stderr: "piped" }).outputSync();
    assert.equal(left.code, 1, `a process of ${tag} is still running: ${new TextDecoder().decode(left.stdout)}`);
  },
  /**
   * The conformance kit (`spectron adapter-test`, ts/adaptertest.ts) against the scripted adapter, with the misbehaviour `adapter` asks for. `only` names the checks that run
   * (the handshake, open, reset and steps always do); `ok` and `fail` are checks that must pass and fail, `na` those not applicable; `error`, the words of the kit's refusal to
   * run (an `only` it does not know). No process of this case's tag is left.
   */
  async adapterTest(c) {
    const tag = `spectron-kit-${Deno.pid}-${++fakeCount}`;
    const cmd = [
      Deno.execPath(), "run", "--frozen", "--config", "ts/deno.json", "--allow-read", "--allow-write", "--allow-env", "--allow-import=raw.githubusercontent.com",
      "ts/tests/fake_adapter.ts", "ts/tests/programs/chain.json", ...(c.adapter ?? []), "--tag", tag,
    ].join(" ");
    const lines: string[] = [];
    const run = () => adapterTest({
      adapterCmd: cmd, adapter: null, channel: c.channel ?? "pipes", programText: BUILT_IN_PROGRAM, programName: "the built-in program", timeoutMs: c.timeout ?? 4000, hangMs: c.hangMs ?? 100,
      only: c.only ?? [],
    }, async (l) => { lines.push(l); });
    if (c.error !== undefined) {
      // the kit refuses to run: no adapter is started, and the error says why
      await assert.rejects(run, (e: unknown) => e instanceof AdapterError && [].concat(c.error).every((w: string) => e.message.includes(w)), c.error);
      assert.equal(lines.length, 0, `the kit ran:\n${lines.join("\n")}`);
      return;
    }
    const exit = await run();
    const text = lines.join("\n");
    assert.equal(exit, c.exit, `exit; the output:\n${text}`);
    for (const id of c.ok ?? []) assert.ok(lines.some((l) => l.startsWith(`ok   ${id} `)), `${id} did not pass:\n${text}`);
    for (const id of c.fail ?? []) assert.ok(lines.some((l) => l.startsWith(`FAIL ${id} `)), `${id} did not fail:\n${text}`);
    for (const id of c.na ?? []) assert.ok(lines.some((l) => l.startsWith(`n/a  ${id} `)), `${id} was not n/a:\n${text}`);
    for (const w of c.contains ?? []) assert.ok(text.includes(w), `the output lacks "${w}":\n${text}`);
    assert.ok(text.includes("what this kit cannot establish"), "the output says what the kit cannot establish");
    const left = new Deno.Command("pgrep", { args: ["-f", "--", tag], stdout: "piped", stderr: "piped" }).outputSync();
    assert.equal(left.code, 1, `a process of ${tag} is still running: ${new TextDecoder().decode(left.stdout)}`);
  },
  /** The canonical text of a world and its digest (docs/adapter-protocol.md, "The digest of a world"): the vectors the document prints. */
  canon(c) {
    assert.equal(canonText(c.world), c.text);
    assert.equal(digestOf(c.world), c.digest);
  },
  /** `--version` names the tool and the releases it embeds. */
  async version(c) {
    const line = await versionLine();
    for (const s of c.has) assert.ok(line.includes(s), `"${line}" lacks "${s}"`);
  },
};

// ---- where the specification says it (positions.ts, why.ts)

/** A source of a `positions` case: a path, or `{file, text: [[from, to]]}` (the file with each `from` replaced by `to`, as a program's text is edited). */
function sourceOf(x: Json): { path: string; text: string } {
  if (typeof x === "string") return { path: x, text: Deno.readTextFileSync(x) };
  let text = Deno.readTextFileSync(x.file);
  for (const [from, to] of x.text ?? []) {
    assert.ok(text.includes(from), `${x.file} has no ${from} to replace`);
    text = text.replaceAll(from, to);
  }
  return { path: x.file, text };
}

const kindsWhere: Record<string, Run> = {
  /** The positions the reader finds in the CUE files a program was lowered from: each named key is at the file and line given, and what is listed is not placed. */
  positions(c) {
    const program = load(c.program);
    const files = c.files.map(sourceOf);
    const rules = new Map<string, string>();
    for (const m of program.machines.values()) if (m.rules !== null && !rules.has(m.rules)) rules.set(m.rules, Deno.readTextFileSync(m.rules));
    const given = [...files, ...[...rules].map(([path, text]) => ({ path, text }))];
    const { pos, unplaced } = scan(given, program, rules);
    for (const [kind, want] of Object.entries<Record<string, string | null>>(c.expect ?? {})) {
      for (const [k, at] of Object.entries(want)) assert.equal((pos as Json)[kind][k] ?? null, at, `${kind} ${k}`);
    }
    assert.deepEqual(unplaced, c.unplaced ?? [], "what is not placed");
    // a sidecar made twice is the same bytes
    const again = scan(given, program, rules);
    assert.equal(sidecarText("x", given, pos), sidecarText("x", given, again.pos));
  },

  /** The committed sidecar of a program is what the reader makes of its files, and every name the program has is in it. */
  positionsSidecar(c) {
    const program = load(c.program);
    const files = c.files.map(sourceOf);
    const rules = new Map<string, string>();
    for (const m of program.machines.values()) if (m.rules !== null && !rules.has(m.rules)) rules.set(m.rules, Deno.readTextFileSync(m.rules));
    const given = [...files, ...[...rules].map(([path, text]) => ({ path, text }))];
    const { pos, unplaced } = scan(given, program, rules);
    assert.deepEqual(unplaced, [], "every name is placed");
    const want = expected(program);
    for (const kind of Object.keys(want) as (keyof typeof pos)[]) assert.deepEqual(Object.keys(pos[kind]).sort(), want[kind].slice().sort(), kind);
    const bytes = Deno.readFileSync(c.program);
    const committed = Deno.readTextFileSync(c.program.replace(/\.json$/, ".pos.json"));
    assert.equal(committed, sidecarText(JSON.parse(committed).program, given, pos), "the committed sidecar is what the reader makes");
    assert.equal(loadPositions(c.program, bytes).found, true);
  },

  /**
   * `spectron where` on paths it must refuse: `abs` names files given absolute or with ".." (the sidecar and the reports name their files as the command line typed them).
   * Exit 2, and the message says why.
   */
  positionsWhere(c) {
    const args = [Deno.execPath(), "run", "--frozen", "--config", "ts/deno.json", "--allow-import=raw.githubusercontent.com", "--allow-env=LOCKDOWN_*", "--allow-read", "--allow-write", "ts/main.ts", "where",
      "--program", "flows/cancel/cancel.json", "--out", `${Deno.makeTempDirSync()}/pos.json`, ...(c.abs ?? [])];
    const proc = new Deno.Command(args[0], { args: args.slice(1), stdout: "piped", stderr: "piped" }).outputSync();
    assert.equal(proc.code, 2, `exit ${proc.code}: ${new TextDecoder().decode(proc.stderr)}`);
    const err = new TextDecoder().decode(proc.stderr);
    for (const w of c.error) assert.ok(err.includes(w), `"${err}" lacks "${w}"`);
  },

  /**
   * A sidecar whose file cannot be read from the directory the tool runs in (the case runs from `cwd`, a directory without the file): the error says the file cannot be
   * read from there and says to run from the directory the sidecar was made in; it is not called stale.
   */
  positionsUnreadable(c) {
    const root = Deno.cwd();
    const bytes = Deno.readFileSync(c.program);
    // the sidecar is found beside the program, wherever the tool runs; its files are read from the working directory
    const program = `${root}/${c.program}`;
    let err = "";
    try {
      Deno.chdir(c.cwd);
      loadPositions(program, bytes, Deno.cwd());
    } catch (e) {
      assert.ok(e instanceof ProgramError, String(e));
      err = e.message;
    } finally {
      Deno.chdir(root);
    }
    assert.notEqual(err, "", "the sidecar was accepted");
    for (const w of c.error) assert.ok(err.includes(w), `"${err}" lacks "${w}"`);
    assert.ok(!err.includes("is stale"), `"${err}" calls it stale`);
  },

  /** A sidecar that no longer matches the program or a file it was made from is refused, saying which; an absent one is names only. */
  positionsStale(c) {
    const dir = Deno.makeTempDirSync();
    try {
      const prog = `${dir}/p.json`;
      const bytes = Deno.readFileSync(c.program);
      Deno.writeFileSync(prog, bytes);
      if (c.sidecar === false) {
        const l = loadPositions(prog, bytes);
        assert.equal(l.found, false);
        assert.ok(l.warning!.includes("names only"), l.warning ?? "");
        return;
      }
      Deno.copyFileSync(c.program.replace(/\.json$/, ".pos.json"), `${dir}/p.pos.json`);
      const side = JSON.parse(Deno.readTextFileSync(`${dir}/p.pos.json`));
      if (c.change === "program") {
        const l = loadPositions(prog, new TextEncoder().encode(new TextDecoder().decode(bytes) + " "));
        void l;
      } else {
        // the file the sidecar names is not what it was: copy it with a line added, and name the copy
        const name = Object.keys(side.files)[0];
        const copy = `${dir}/copy.cue`;
        Deno.writeTextFileSync(copy, Deno.readTextFileSync(name) + "// a line more\n");
        side.files = { [copy]: side.files[name] };
        Deno.writeTextFileSync(`${dir}/p.pos.json`, JSON.stringify(side));
        loadPositions(prog, bytes);
      }
    } catch (e) {
      assert.ok(c.error !== undefined, `unexpected: ${e}`);
      assert.ok(e instanceof ProgramError, String(e));
      for (const w of c.error) assert.ok(e.message.includes(w), `"${e.message}" lacks "${w}"`);
      return;
    } finally {
      Deno.removeSync(dir, { recursive: true });
    }
    assert.equal(c.error, undefined, "the sidecar was accepted");
  },

  /** The decisions of one command: which arrow, which guard with its operands, and where the specification says it (the sidecar beside the program). */
  async why(c) {
    const program = await loadWithRules(c.program);
    const k = new Kernel(program);
    const { world } = drive(k, c.steps ?? []);
    const pos = loadPositions(programFile(c.program), Deno.readFileSync(programFile(c.program))).pos;
    const lines = decisions(program, pos, explain(program, world, cmdOf(c.cmd))).map((d) => decisionLine(d));
    assert.deepEqual(lines, c.expect);
  },
};
Object.assign(kinds, kindsWhere);

// ---- the files

for (const entry of [...Deno.readDirSync("ts/tests/cases")].sort((a, b) => (a.name < b.name ? -1 : 1))) {
  if (!entry.name.endsWith(".json")) continue;
  const cases: Json[] = JSON.parse(Deno.readTextFileSync(`ts/tests/cases/${entry.name}`));
  const names = new Set<string>();
  for (const c of cases) {
    const run = kinds[c.kind];
    if (!run) throw new Error(`${entry.name}: ${c.name}: no kind ${c.kind}`);
    if (names.has(c.name)) throw new Error(`${entry.name}: two cases are named ${c.name}`);
    names.add(c.name);
    Deno.test({ name: `${entry.name.replace(".json", "")}: ${c.name}`, fn: () => run(c) });
  }
}
