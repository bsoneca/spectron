// Where the specification says each thing: `spectron where` reads the CUE files a program was lowered from (and the machines' rules files) and writes a sidecar,
// `<name>.pos.json`, that names the file and line of every arrow, guard, state, ignore, action, read and property of the program. A report with `--where` reads it.
//
// The reader parses the structure of the CUE subset the flows use (labels, structs, lists, and `for s in ["..."] { (s): ... }` comprehensions); it does not grep.
// A field it cannot place is left out, and a report then prints the name with no line. `--complete` fails when anything is left out.
//
// Which occurrence counts when a key is written in more than one place (the files are in the order `cue export` takes them: the `// with:` files, the source, a patch):
//   - an arrow, a state, an ignore, a read and a property: the first occurrence, in file order;
//   - a guard and an action: the last file that defines the key (a patch, or a source that refines a shared file, defines it).
// A guard or an action that is a rule is placed at its function in the machine's rules file: the first line that begins `name:` or `name(` or `function name`.
import { jsonPretty } from "./fmt.ts";
import { relative, resolve } from "node:path";
import type { MachineDef, Program } from "./program.ts";
import { ProgramError } from "./program.ts";
import { sha256Hex } from "./adapter.ts";

// ---- the tokens

type Tok = { t: "id" | "str" | "num" | "p"; v: string; line: number; nl: boolean };

const isIdStart = (c: string) => /[A-Za-z_$#]/.test(c);
const isIdPart = (c: string) => /[A-Za-z0-9_$]/.test(c);

/** The tokens of CUE text: identifiers (`#Def` included), strings, numbers and punctuation, each with its line and whether a line break came before it. `//` comments are dropped. */
export function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  let i = 0, line = 1, nl = true;
  const push = (t: Tok["t"], v: string, at: number) => { out.push({ t, v, line: at, nl }); nl = false; };
  while (i < text.length) {
    const c = text[i];
    if (c === "\n") { line++; nl = true; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === '"' || c === "'") {
      const start = line;
      if (text.startsWith(c.repeat(3), i)) {
        // a multi-line string: kept whole, as one string token
        const close = text.indexOf(c.repeat(3), i + 3);
        const end = close < 0 ? text.length : close + 3;
        for (const ch of text.slice(i, end)) if (ch === "\n") line++;
        push("str", text.slice(i + 3, Math.max(i + 3, end - 3)), start);
        i = end;
        continue;
      }
      let j = i + 1, v = "", dynamic = false;
      while (j < text.length && text[j] !== c && text[j] !== "\n") {
        if (text[j] === "\\") {
          if (text[j + 1] === "(") dynamic = true;
          v += text[j + 1] ?? "";
          j += 2;
        } else v += text[j++];
      }
      // an interpolated string is not a literal: it is kept as a token no label can match
      push("str", dynamic ? "\u0000dynamic" : v, start);
      i = j + 1;
      continue;
    }
    if (c === "`") {
      const close = text.indexOf("`", i + 1);
      const end = close < 0 ? text.length : close + 1;
      const start = line;
      for (const ch of text.slice(i, end)) if (ch === "\n") line++;
      push("str", "\u0000dynamic", start);
      i = end;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < text.length && isIdPart(text[j])) j++;
      push("id", text.slice(i, j), line);
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[0-9A-Za-z_.]/.test(text[j]) && !(text[j] === "." && text[j + 1] === ".")) j++;
      push("num", text.slice(i, j), line);
      i = j;
      continue;
    }
    if (text.startsWith("...", i)) { push("p", "...", line); i += 3; continue; }
    const two = text.slice(i, i + 2);
    if (["<=", ">=", "==", "!=", "=~", "!~", "&&", "||"].includes(two)) { push("p", two, line); i += 2; continue; }
    push("p", c, line);
    i++;
  }
  return out;
}

// ---- the structure

/** One field label, or a list element, or a list's strings, as the reader found it: `path` holds, for each label, the names it may have (a dynamic label names several; none when it cannot be placed). */
export type Rec = { path: string[][]; line: number; index?: number; strings?: string[] };

type Scope = Map<string, string[] | null>;

/** The records of one file: every label of every struct, in the order the text has them, and every element of every list a field holds. */
export function parseRecords(text: string): Rec[] {
  const toks = tokenize(text);
  const recs: Rec[] = [];
  let at = 0;
  const peek = (k = 0): Tok | undefined => toks[at + k];
  const isP = (v: string, k = 0) => { const t = toks[at + k]; return t !== undefined && t.t === "p" && t.v === v; };
  const isId = (v: string, k = 0) => { const t = toks[at + k]; return t !== undefined && t.t === "id" && t.v === v; };

  /** Skips to the end of a bracketed group starting at `at` (the opener is at `at`). */
  const skipGroup = () => {
    const open = toks[at].v;
    const close = open === "{" ? "}" : open === "[" ? "]" : ")";
    let depth = 0;
    for (; at < toks.length; at++) {
      const t = toks[at];
      if (t.t !== "p") continue;
      if (t.v === "{" || t.v === "[" || t.v === "(") depth++;
      else if (t.v === "}" || t.v === "]" || t.v === ")") { depth--; if (depth === 0) { at++; return; } }
    }
    void close;
  };

  /** The record of the field whose value is being read: a list it holds hands its strings to it. */
  let current: Rec | null = null;
  const BINARY = new Set(["&", "|", "+", "-", "*", "/", "<", ">", "<=", ">=", "==", "!=", "=~", "!~", "&&", "||"]);
  const PREFIX = new Set(["*", "!", "-", "+", "<", ">", "<=", ">=", "==", "!=", "=~", "!~"]);

  /** A label at `at`, when what follows is a colon: its candidate names, and the line. Moves past the label and the colon; null (and no move) when it is not a field. */
  const label = (scope: Scope): { names: string[]; line: number } | null => {
    const t = peek();
    if (t === undefined) return null;
    let names: string[] | null = null;
    let len = 0;
    if (t.t === "id" && !["for", "if", "let"].includes(t.v)) { names = [t.v]; len = 1; }
    else if (t.t === "id" && (t.v === "for" || t.v === "if" || t.v === "let")) {
      // `if:` or `let:` as a field name is possible but never used by a flow: a comprehension keyword is a comprehension
      return null;
    } else if (t.t === "str") { names = t.v === "\u0000dynamic" ? [] : [t.v]; len = 1; }
    else if (t.t === "p" && t.v === "(") {
      // a dynamic label: (ident)
      if (peek(1)?.t === "id" && isP(")", 2)) { const b = scope.get(peek(1)!.v); names = b === undefined || b === null ? [] : b; len = 3; }
      else {
        // any other expression: a label that cannot be placed
        let depth = 0, k = 0;
        for (; at + k < toks.length; k++) {
          const x = toks[at + k];
          if (x.t === "p" && x.v === "(") depth++;
          else if (x.t === "p" && x.v === ")") { depth--; if (depth === 0) { k++; break; } }
        }
        names = []; len = k;
      }
    } else if (t.t === "p" && t.v === "[") {
      // a pattern constraint `[string]: ...`: skipped
      let depth = 0, k = 0;
      for (; at + k < toks.length; k++) {
        const x = toks[at + k];
        if (x.t === "p" && x.v === "[") depth++;
        else if (x.t === "p" && x.v === "]") { depth--; if (depth === 0) { k++; break; } }
      }
      let m = k;
      if (isP("?", m) || isP("!", m)) m++;
      if (!isP(":", m)) return null;
      at += m + 1;
      return { names: [], line: t.line };
    } else return null;
    let k = len;
    if (isP("?", k) || isP("!", k)) k++;
    if (!isP(":", k)) return null;
    at += k + 1;
    return { names: names ?? [], line: t.line };
  };

  /** The elements of a struct, up to its closing brace (or the end of the file), under `path`. */
  const structBody = (path: string[][], scope: Scope, top: boolean) => {
    while (at < toks.length) {
      const t = peek()!;
      if (t.t === "p" && t.v === "}") { if (!top) return; at++; continue; }
      if (t.t === "p" && (t.v === "," || t.v === ";")) { at++; continue; }
      if (t.t === "p" && t.v === "...") { at++; continue; }
      if (t.t === "id" && t.v === "for") { comprehension(path, scope); continue; }
      if (t.t === "id" && t.v === "if") {
        // a condition: its body is parsed in place, whatever the condition is
        at++;
        while (at < toks.length && !isP("{")) at++;
        if (isP("{")) { at++; structBody(path, scope, false); if (isP("}")) at++; }
        continue;
      }
      if (t.t === "id" && t.v === "let") { at++; while (at < toks.length && !peek()!.nl) at++; continue; }
      const save = at;
      const first = label(scope);
      if (first === null) {
        at = save;
        // an embedding (`#Flow & {...}`, a reference): its structs are fields of this struct
        expr(path, scope);
        if (at === save) at++;
        continue;
      }
      // a chain `a: b: c: value`
      let p = [...path, first.names];
      let rec: Rec = { path: p, line: first.line };
      recs.push(rec);
      for (;;) {
        const s2 = at;
        const next = label(scope);
        if (next === null) { at = s2; break; }
        p = [...p, next.names];
        rec = { path: p, line: next.line };
        recs.push(rec);
      }
      current = rec;
      expr(p, scope);
    }
  };

  /** `for x in [...] { body }` (also `for k, v in ...`): the body's fields are the enclosing struct's. */
  const comprehension = (path: string[][], scope: Scope) => {
    at++; // for
    const vars: string[] = [];
    while (at < toks.length && !isId("in")) {
      if (peek()!.t === "id") vars.push(peek()!.v);
      at++;
    }
    at++; // in
    // the source: a literal list of strings binds the variable; anything else leaves it unbound
    let bound: string[] | null = null;
    if (isP("[")) {
      const strs: string[] = [];
      let literal = true;
      let k = 1;
      for (; at + k < toks.length && !isP("]", k); k++) {
        const x = toks[at + k];
        if (x.t === "str" && x.v !== "\u0000dynamic") strs.push(x.v);
        else if (!(x.t === "p" && x.v === ",")) literal = false;
      }
      if (literal) bound = strs;
    }
    // skip the source expression up to the body's brace
    while (at < toks.length && !isP("{")) {
      if (isP("[")) skipGroup(); else if (isP("(")) skipGroup(); else at++;
    }
    const inner = new Map(scope);
    // the last variable is the value variable of `for k, v in`; a single one is the element
    for (const v of vars) inner.set(v, vars.length === 1 || v === vars[vars.length - 1] ? bound : null);
    if (vars.length === 2) inner.set(vars[0], null);
    if (isP("{")) { at++; structBody(path, inner, false); if (isP("}")) at++; }
  };

  /** An expression: operands joined by operators; structs are fields of `path`, lists record their elements under it. */
  const expr = (path: string[][], scope: Scope) => {
    for (;;) {
      operand(path, scope);
      const t = peek();
      if (t !== undefined && t.t === "p" && BINARY.has(t.v)) { at++; continue; }
      return;
    }
  };

  const operand = (path: string[][], scope: Scope) => {
    while (peek() !== undefined && peek()!.t === "p" && PREFIX.has(peek()!.v)) at++;
    const t = peek();
    if (t === undefined) return;
    if (t.t === "p" && t.v === "{") { at++; structBody(path, scope, false); if (isP("}")) at++; return postfix(path, scope); }
    if (t.t === "p" && t.v === "[") { list(path, scope); return postfix(path, scope); }
    if (t.t === "p" && t.v === "(") { at++; expr(path, scope); if (isP(")")) at++; return postfix(path, scope); }
    if (t.t === "id" || t.t === "str" || t.t === "num") { at++; return postfix(path, scope); }
    // anything else (a stray closing bracket, a comma): not part of an expression
  };

  /** Selectors, calls and indexes after an operand, on the same line. */
  const postfix = (_path: string[][], _scope: Scope) => {
    for (;;) {
      const t = peek();
      if (t === undefined || t.nl) return;
      if (t.t === "p" && t.v === ".") { at += 2; continue; }
      if (t.t === "p" && t.v === "(") { skipGroup(); continue; }
      if (t.t === "p" && t.v === "[") { skipGroup(); continue; }
      return;
    }
  };

  const list = (path: string[][], scope: Scope) => {
    at++; // [
    let index = 0, exact = true;
    const strings: string[] = [];
    const found: Rec[] = [];
    while (at < toks.length && !isP("]")) {
      const t = peek()!;
      if (t.t === "p" && t.v === ",") { at++; continue; }
      if (t.t === "p" && t.v === "...") { at++; exact = false; continue; }
      if (t.t === "id" && (t.v === "for" || t.v === "if")) {
        // a comprehension in a list: the count and the places of the elements after it are not known
        exact = false;
        while (at < toks.length && !isP("{")) at++;
        if (isP("{")) skipGroup();
        continue;
      }
      if (t.t === "str" && t.v !== "\u0000dynamic") strings.push(t.v);
      if (exact) found.push({ path, line: t.line, index });
      index++;
      // an element is an expression; a struct inside it is not a field of the path (`path` of a list's element is the list's own)
      elementExpr(scope);
    }
    if (isP("]")) at++;
    for (const f of found) { f.strings = strings; recs.push(f); }
    // the field that holds the list carries its strings, so that an ignore can be placed by them
    if (current !== null && current.path === path) current.strings = strings;
  };

  /** An element of a list: parsed for its extent only. */
  const elementExpr = (scope: Scope) => {
    for (;;) {
      const t = peek();
      if (t === undefined) return;
      if (t.t === "p" && t.v === "{") { skipGroup(); }
      else if (t.t === "p" && t.v === "[") { skipGroup(); }
      else if (t.t === "p" && t.v === "(") { skipGroup(); }
      else if (t.t === "p" && PREFIX.has(t.v)) { at++; continue; }
      else if (t.t === "id" || t.t === "str" || t.t === "num") at++;
      else return;
      postfix([], scope);
      const n = peek();
      if (n !== undefined && n.t === "p" && BINARY.has(n.v)) { at++; continue; }
      return;
    }
  };

  structBody([], new Map(), true);
  return recs;
}

// ---- matching

/** What a flow's program says about where things are: `file:line`, by the keys of the sidecar. */
export type Positions = {
  arrows: Record<string, string>;
  guards: Record<string, string>;
  states: Record<string, string>;
  ignores: Record<string, string>;
  actions: Record<string, string>;
  reads: Record<string, string>;
  properties: Record<string, string>;
};

export const emptyPositions = (): Positions => ({ arrows: {}, guards: {}, states: {}, ignores: {}, actions: {}, reads: {}, properties: {} });

/** The sidecar's header, as read from its file. `order` (optional) is the files in the order they were given to `spectron where`, which placement depends on. */
export type Sidecar = { program: string; files: Record<string, string>; order?: string[] } & Positions;

type SourceFile = { path: string; text: string };

const matches = (rec: Rec, pattern: string[]): boolean => rec.path.length === pattern.length + 1 && rec.path[0].length === 1 && rec.path[0][0] === "flow" && pattern.every((p, i) => rec.path[i + 1].includes(p));

/** The line of a function of a rules file: the first line that begins with the name as a key, a method or a function. */
function ruleLine(text: string, name: string): number | null {
  const re = new RegExp(`^\\s*(async\\s+)?(function\\s+)?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[:(]`);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) return i + 1;
  return null;
}

/** Everything the program names that a position could be given for. The keys of a sidecar. */
export function expected(program: Program): { arrows: string[]; guards: string[]; states: string[]; ignores: string[]; actions: string[]; reads: string[]; properties: string[] } {
  const out = { arrows: [] as string[], guards: [] as string[], states: [] as string[], ignores: [] as string[], actions: [] as string[], reads: [] as string[], properties: [] as string[] };
  for (const m of program.machines.values()) {
    for (const s of m.states.values()) {
      out.states.push(`${m.name}.${s.name}`);
      for (const [e, ts] of s.on) ts.forEach((_t, i) => out.arrows.push(`${m.name}.${s.name}.${e}#${i}`));
      for (const e of s.ignore) out.ignores.push(`${m.name}.${s.name}.${e}`);
    }
    for (const g of m.guards.keys()) out.guards.push(`${m.name}.${g}`);
    for (const a of m.actions.keys()) out.actions.push(`${m.name}.${a}`);
    for (const r of m.reads.keys()) out.reads.push(`${m.name}.${r}`);
  }
  for (const p of program.properties) out.properties.push(p.name);
  return out;
}

/** The positions of everything a program names, in the files it was made from; `rules` holds the machines' rules files by the path the program names. */
export function scan(files: SourceFile[], program: Program, rules: Map<string, string>): { pos: Positions; unplaced: string[] } {
  const recs: { file: string; rec: Rec }[] = [];
  for (const f of files) for (const rec of parseRecords(f.text)) recs.push({ file: f.path, rec });
  const at = (x: { file: string; rec: Rec }) => `${x.file}:${x.rec.line}`;
  const first = (pattern: string[], index?: number): string | null => {
    for (const x of recs) if (matches(x.rec, pattern) && x.rec.index === index) return at(x);
    return null;
  };
  const last = (pattern: string[]): string | null => {
    let found: string | null = null;
    for (const x of recs) if (matches(x.rec, pattern) && x.rec.index === undefined) found = at(x);
    return found;
  };
  const pos = emptyPositions();
  const put = (into: Record<string, string>, key: string, where: string | null) => { if (where !== null) into[key] = where; };
  const ruleAt = (m: MachineDef, name: string): string | null => {
    if (m.rules === null) return null;
    const text = rules.get(m.rules);
    const n = text === undefined ? null : ruleLine(text, name);
    return n === null ? null : `${m.rules}:${n}`;
  };
  for (const m of program.machines.values()) {
    const base = ["machines", m.name, "chart", "config", "states"];
    for (const s of m.states.values()) {
      const key = `${m.name}.${s.name}`;
      put(pos.states, key, first([...base, s.name]));
      for (const [e, ts] of s.on) ts.forEach((_t, i) => put(pos.arrows, `${key}.${e}#${i}`, first([...base, s.name, "on", e], i)));
      for (const e of s.ignore) {
        // the ignore list's own line: the field `ignore` whose list holds the event
        let where: string | null = null;
        for (const x of recs) if (x.rec.index === undefined && matches(x.rec, [...base, s.name, "meta", "ignore"]) && x.rec.strings?.includes(e)) { where = at(x); break; }
        put(pos.ignores, `${key}.${e}`, where);
      }
    }
    for (const [g, def] of m.guards) {
      const key = `${m.name}.${g}`;
      if (def.spec.k === "rule") put(pos.guards, key, ruleAt(m, def.spec.rule));
      else put(pos.guards, key, last(["machines", m.name, "guards", g]) ?? last(["machines", m.name, "chart", "setup", "guards", g]));
    }
    for (const [a, steps] of m.actions) {
      const key = `${m.name}.${a}`;
      const reducer = steps.find((x) => x.k === "reduce");
      if (reducer !== undefined && reducer.k === "reduce") put(pos.actions, key, ruleAt(m, reducer.rule));
      else put(pos.actions, key, last(["machines", m.name, "actions", a]));
    }
    for (const r of m.reads.keys()) put(pos.reads, `${m.name}.${r}`, first(["machines", m.name, "reads", r]));
  }
  for (const p of program.properties) put(pos.properties, p.name, first(["properties", p.name]));
  const want = expected(program);
  const unplaced: string[] = [];
  for (const kind of Object.keys(want) as (keyof Positions)[]) for (const k of want[kind]) if (pos[kind][k] === undefined) unplaced.push(`${kind.replace(/s$/, "")} ${k}`);
  return { pos, unplaced };
}

// ---- the sidecar file

/** Keys sorted as strings (the committed sidecars' layout): a sidecar made twice is the same bytes. */
const sorted = <T>(o: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** The text of a sidecar: deterministic (keys sorted), ending in a newline. `files` is in the order the files were given (placement depends on that order); `files` holds them sorted, and `order` names each file once, in that order. */
export function sidecarText(programSha: string, files: SourceFile[], pos: Positions): string {
  return jsonPretty({
    program: programSha,
    files: sorted(Object.fromEntries(files.map((f) => [f.path, sha256Hex(new TextEncoder().encode(f.text))]))),
    order: files.map((f) => f.path).filter((p, i, xs) => xs.indexOf(p) === i),
    arrows: sorted(pos.arrows), guards: sorted(pos.guards), states: sorted(pos.states), ignores: sorted(pos.ignores), actions: sorted(pos.actions), reads: sorted(pos.reads),
    properties: sorted(pos.properties),
  }) + "\n";
}

/** The sidecar beside a program: `<name>.json` has `<name>.pos.json`. */
export const sidecarPath = (programPath: string): string => programPath.replace(/\.json$/, "") + ".pos.json";

export type Loaded = { pos: Positions; /** the text of every file the sidecar names, by path (the HTML shows them) */ texts: Map<string, string>; found: boolean; warning: string | null };

/**
 * The sidecar of a program, read with the files it names. An absent sidecar is no positions (names only) and a warning; a sidecar that no longer matches the program or a file it
 * was made from is an error that says which and how to make it again, never a wrong line.
 */
export function loadPositions(programPath: string, programBytes: Uint8Array, cwd?: string): Loaded {
  const path = sidecarPath(programPath);
  let text: string;
  try {
    text = Deno.readTextFileSync(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return { pos: emptyPositions(), texts: new Map(), found: false, warning: `no positions for ${programPath} (${path} not found): names only` };
    throw new ProgramError(`${path}: cannot read the positions: ${e instanceof Error ? e.message : e}`);
  }
  // deno-lint-ignore no-explicit-any
  let j: any;
  try { j = JSON.parse(text); } catch { throw new ProgramError(`${path}: not JSON`); }
  const files = j?.files;
  if (typeof j?.program !== "string" || files === null || typeof files !== "object") throw new ProgramError(`${path}: not a positions file (it has no program and files)`);
  // the hint names the files in the order they were given (placement depends on that order): the sidecar's own `order` when it has one, else the files in its own order
  const order: string[] = Array.isArray(j.order) && j.order.every((x: unknown) => typeof x === "string") && j.order.length > 0 ? j.order : Object.keys(files);
  const regenerate = `regenerate it: spectron where --program ${programPath} --out ${path} ${order.join(" ")}`;
  if (j.program !== sha256Hex(programBytes)) throw new ProgramError(`${path} is stale: ${programPath} changed since it was made; ${regenerate}`);
  const texts = new Map<string, string>();
  for (const [f, sha] of Object.entries<string>(files)) {
    let body: string;
    try { body = Deno.readTextFileSync(f); } catch (e) {
      // a file that cannot be read from here (run from another directory, or gone) is not stale: the run is wrong, and the message says where
      const shown = cwd === undefined ? f : relative(cwd, resolve(f)) || f;
      throw new ProgramError(`${path}: ${f} cannot be read from ${shown} (run from the directory the sidecar was made in): ${e instanceof Error ? e.message : e}; ${regenerate}`);
    }
    if (sha256Hex(new TextEncoder().encode(body)) !== sha) throw new ProgramError(`${path} is stale: ${f} changed since it was made; ${regenerate}`);
    texts.set(f, body);
  }
  const kinds = ["arrows", "guards", "states", "ignores", "actions", "reads", "properties"] as const;
  const pos = emptyPositions();
  for (const k of kinds) {
    const m = j[k];
    if (m === null || typeof m !== "object") throw new ProgramError(`${path}: not a positions file (${k} is missing)`);
    for (const [name, where] of Object.entries<string>(m)) pos[k][name] = where;
  }
  return { pos, texts, found: true, warning: null };
}
