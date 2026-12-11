// Guards and field writes written as pronto rules. The kernel does not evaluate a rule: it asks `Rules`, whose implementation (`EngineRules`) puts the question to the engine
// (engine.ts) in this process, which runs the author's rule in pronto's released runtime. An error of any kind (a rule throws, answers a non-boolean, or is
// missing from the file; a reducer that returns what its contract does not allow) is a `RulesError` naming the guard or the action: never a verdict, never a no-op.
import type { V } from "./fmt.ts";
import type { MachineDef, Program, ReduceS, RuleS, Spec } from "./program.ts";
import { RulesEngine } from "./engine.ts";

export class RulesError extends Error {}

/** What the kernel asked and what it cost: `asked` answers, `questions` of them put to the engine (the rest came from the cache). */
export type RulesStats = { asked: number; questions: number; reduced: { asked: number; questions: number } };

export interface Rules {
  /** Whether the rule holds when `event` reaches an instance with these fields, carrying this payload, at this time (hours); the rule reads only what `rule` declares. */
  verdict(rule: RuleS, event: string, fields: ReadonlyMap<string, V>, payload: ReadonlyMap<string, V>, now: number): boolean;
  /**
   * The new value of each field the reducer `step` writes (null for an `int?` it wrote as absent), when `event` reaches an instance with these fields, carrying this payload,
   * at this time (hours); the rule reads only what `step` declares. An absent optional integer is handed as Number.MIN_SAFE_INTEGER, and written back as absent.
   */
  reduce(step: ReduceS, event: string, fields: ReadonlyMap<string, V>, payload: ReadonlyMap<string, V>, now: number): Map<string, V>;
  /** What was asked and what it cost; null for a program with no rule. */
  readonly stats: RulesStats | null;
}

/** The rules of a program with no rule: nothing asks. */
export const NoRules: Rules = {
  verdict: (rule) => {
    throw new RulesError(`${rule.machine}.${rule.rule}: the program has no rules file`);
  },
  reduce: (step) => {
    throw new RulesError(`${step.machine}.${step.action}: the program has no rules file`);
  },
  stats: null,
};

/** The rule a spec is (a guard that is a rule is a `RuleS`, or its negation: the flipped guard of a mutant). */
export function ruleOf(s: Spec): RuleS | null {
  return s.k === "rule" ? s : s.k === "not" ? ruleOf(s.spec) : null;
}

const typeName = (t: string) => t;

/** The events an action is taken on. */
const takenOn = (m: MachineDef, action: string): string[] => {
  const on: string[] = [];
  for (const st of m.states.values()) for (const [ev, ts] of st.on) if (ts.some((t) => t.actions.includes(action)) && !on.includes(ev)) on.push(ev);
  return on;
};

/** What the engine needs of each machine that has a rules file: the file, the types, and each rule and reducer with the events it is taken on. */
export function describe(p: Program): Record<string, unknown> {
  const machines: Record<string, unknown> = {};
  for (const m of p.machines.values()) {
    if (m.rules === null) continue;
    const rules: Record<string, { name: string; fields: string[]; event: string[]; clock: boolean; on: string[] }> = {};
    for (const g of m.guards.values()) {
      const r = ruleOf(g.spec);
      if (!r) continue;
      const on: string[] = [];
      for (const st of m.states.values()) for (const [ev, ts] of st.on) if (ts.some((t) => t.guard === g.name) && !on.includes(ev)) on.push(ev);
      const merged = [...(rules[r.rule]?.on ?? []), ...on].filter((e, i, all) => all.indexOf(e) === i);
      rules[r.rule] = { name: r.rule, fields: r.fields, event: r.event, clock: r.clock, on: merged };
    }
    const reducers: Record<string, { name: string; fields: string[]; event: string[]; clock: boolean; writes: string[]; on: string[] }> = {};
    for (const [a, steps] of m.actions) {
      for (const x of steps) if (x.k === "reduce") reducers[a] = { name: x.rule, fields: x.fields, event: x.event, clock: x.clock, writes: x.writes, on: takenOn(m, a) };
    }
    machines[m.name] = {
      file: m.rules,
      context: Object.fromEntries([...m.context].map(([n, t]) => [n, typeName(t)])),
      events: Object.fromEntries([...m.events].map(([n, e]) => [n, { tier: e.tier, payload: Object.fromEntries([...e.payload].map(([f, t]) => [f, typeName(t)])) }])),
      rules,
      ...(Object.keys(reducers).length ? { reducers } : {}),
    };
  }
  return machines;
}

/**
 * The rules of a program that has a rules file: the engine in this process, every answer cached by (rule, the declared fields, the declared payload fields,
 * the time when the rule reads it). The engine is started by `start`, before the kernel runs; a failure to start is kept and raised at the first question,
 * so a program whose rules are never asked (its chart checks failed) is not an error of its rules.
 */
export class EngineRules implements Rules {
  private readonly engine = new RulesEngine();
  private failed: string | null = null;
  private readonly cache = new Map<string, Map<string, boolean>>();
  private asked = 0;
  private questions = 0;
  private readonly reduces = new Map<string, Map<string, Map<string, V>>>();
  private reduceAsked = 0;
  private reduceQuestions = 0;

  constructor(private readonly program: Program) {}

  get stats(): RulesStats {
    return { asked: this.asked, questions: this.questions, reduced: { asked: this.reduceAsked, questions: this.reduceQuestions } };
  }

  async start(): Promise<void> {
    try {
      await this.engine.init(describe(this.program));
    } catch (e) {
      this.failed = e instanceof Error ? e.message : String(e);
    }
  }

  verdict(rule: RuleS, event: string, fields: ReadonlyMap<string, V>, payload: ReadonlyMap<string, V>, now: number): boolean {
    this.asked++;
    if (this.failed !== null) throw new RulesError(this.failed);
    let key = event;
    for (const f of rule.fields) key += "\u0001" + String(fields.get(f) ?? null);
    for (const f of rule.event) key += "\u0001" + String(payload.get(f) ?? null);
    if (rule.clock) key += "\u0001" + now;
    const id = `${rule.machine}.${rule.rule}`;
    let byRule = this.cache.get(id);
    if (!byRule) this.cache.set(id, (byRule = new Map()));
    const cached = byRule.get(key);
    if (cached !== undefined) return cached;
    this.questions++;
    const q = {
      machine: rule.machine,
      rule: rule.rule,
      on: event,
      fields: Object.fromEntries(rule.fields.map((f) => [f, fields.get(f) ?? null])),
      event: Object.fromEntries(rule.event.map((f) => [f, payload.get(f) ?? null])),
      now,
    };
    let answer: boolean;
    try {
      answer = this.engine.ask(q);
    } catch (e) {
      throw new RulesError(e instanceof Error ? e.message : String(e));
    }
    byRule.set(key, answer);
    return answer;
  }

  reduce(step: ReduceS, event: string, fields: ReadonlyMap<string, V>, payload: ReadonlyMap<string, V>, now: number): Map<string, V> {
    this.reduceAsked++;
    const id = `${step.machine}.${step.action}`;
    if (this.failed !== null) throw new RulesError(this.failed);
    let key = event;
    for (const f of step.fields) key += "\u0001" + String(fields.get(f) ?? null);
    for (const f of step.event) key += "\u0001" + String(payload.get(f) ?? null);
    if (step.clock) key += "\u0001" + now;
    let byAction = this.reduces.get(id);
    if (!byAction) this.reduces.set(id, (byAction = new Map()));
    const cached = byAction.get(key);
    if (cached !== undefined) return new Map(cached);
    this.reduceQuestions++;
    const q = {
      machine: step.machine,
      action: step.action,
      on: event,
      fields: Object.fromEntries(step.fields.map((f) => [f, fields.get(f) ?? null])),
      event: Object.fromEntries(step.event.map((f) => [f, payload.get(f) ?? null])),
      now,
    };
    let answer: Record<string, V>;
    try {
      answer = this.engine.reduce(q);
    } catch (e) {
      throw new RulesError(e instanceof Error ? e.message : String(e));
    }
    const written = new Map<string, V>(step.writes.map((f) => [f, answer[f]]));
    byAction.set(key, written);
    return new Map(written);
  }
}

/** A program with its rules answered: by the engine when some machine has a rules file, else by nobody. Call it before the kernel runs. */
export async function withRules(p: Program): Promise<Program> {
  if ([...p.machines.values()].some((m) => m.rules !== null)) {
    const rules = new EngineRules(p);
    await rules.start();
    p.answers = rules;
  }
  return p;
}
