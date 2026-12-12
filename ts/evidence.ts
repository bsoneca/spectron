// The evidence behind a report with `--html`: the report's `@spec` and `@code` lines, read back as data (which file and line decided each move, which lines of the code ran), with the files
// they point into. The report text is the one source: the page shows exactly what the text says, and a line of the text that the page cannot place is left in the text.
import { cmpStr } from "./fmt.ts";

export type Decision = { who?: string; text: string; file: string | null; line: number | null; outcome: string; guard?: string; count?: number };
export type CallSite = { label: string; file?: string; line?: number; function?: string; parked?: true };
export type StepEvidence = {
  id: string; who: "step" | "A" | "B" | "A2";
  label: string;
  spec: { order?: string; decisions: Decision[] }[];
  calls: CallSite[];
  lines: { file: string; ranges: [number, number][] }[];
  /** Set when the adapter did not report this part's lines: what the report says of why. */
  note?: string;
};
export type FileEvidence = { path: string; role: "spec" | "rules" | "code"; text: string | null; note?: string };
export type Evidence = {
  version: 1; kind: "seq" | "inter" | "fault" | "trace";
  title: string; verdict: string; text: string;
  files: FileEvidence[];
  steps: StepEvidence[];
};

const MAX_FILES = 200, MAX_FILE = 512 * 1024, MAX_ALL = 4 * 1024 * 1024;

/** The files of the page: the specification's (and its rules files), and the code's, each with its text, or a note saying why not. */
export function fileEvidence(specTexts: Map<string, string>, codeTexts: Map<string, string | { note: string }>): FileEvidence[] {
  const out: FileEvidence[] = [];
  let all = 0, n = 0;
  const add = (path: string, role: FileEvidence["role"], text: string | { note: string }) => {
    n++;
    if (typeof text !== "string") { out.push({ path, role, text: null, note: text.note }); return; }
    const size = new TextEncoder().encode(text).length;
    if (n > MAX_FILES || size > MAX_FILE || all + size > MAX_ALL) { out.push({ path, role, text: null, note: "not shown: over the size limit" }); return; }
    all += size;
    out.push({ path, role, text });
  };
  for (const p of [...specTexts.keys()].sort(cmpStr)) add(p, p.endsWith(".js") ? "rules" : "spec", specTexts.get(p)!);
  for (const p of [...codeTexts.keys()].sort(cmpStr)) add(p, "code", codeTexts.get(p)!);
  return out;
}

const POS = /^(.*?)  ([^\s:]+):([0-9]+)(?:  \(([0-9]+) commands\))?$/;

/**
 * The evidence checked against the files it names, as the page shows it: a place (a decision's `file:line`, a call's site, a ran line) whose line is past the end of a
 * code file the page shows with its text is dropped, because the page cannot show it, and a note line says so:
 * `@code <file>:<n> is past the end of the file (<m> lines); not shown`. A place in a file the page does not show, in a file shown without its text, or whose line is
 * no line of the file at all is left as it is. A spec file (the program's CUE, a rules file) is never checked: the page does not bound it to its lines.
 * The notes are the evidence's own text with one line appended per dropped place, in the order the places come: the page is the same bytes each run.
 */
export function checkEvidence(e: Evidence): Evidence {
  const lines = new Map<string, number>();
  // the lines of a file: a trailing newline does not add a line (the page numbers the text's own lines)
  for (const f of e.files) if (f.role === "code" && f.text !== null) lines.set(f.path, f.text.endsWith("\n") ? f.text.split("\n").length - 1 : f.text.split("\n").length);
  const notes: string[] = [];
  const seen = new Set<string>();
  /** A place: kept when its file is not a code file the page shows, or its line is a line of it; dropped (and noted) when it is past the end of one. */
  const keep = (file: string, line: number): { file: string; line: number } | null => {
    const n = lines.get(file);
    if (n === undefined || (line >= 1 && line <= n)) return { file, line };
    const note = `@code ${file}:${line} is past the end of the file (${n} lines); not shown`;
    if (!seen.has(note)) { seen.add(note); notes.push(note); }
    return null;
  };
  const steps: StepEvidence[] = e.steps.map((s) => ({
    ...s,
    spec: s.spec.map((g) => ({ ...g, decisions: g.decisions.map((d) => {
      if (d.file === null || d.line === null) return d;
      const k = keep(d.file, d.line);
      return k === null ? { ...d, file: null, line: null } : { ...d, file: k.file, line: k.line };
    }) })),
    calls: s.calls.map((c) => {
      if (c.file === undefined || c.line === undefined) return c;
      const k = keep(c.file, c.line);
      return k === null ? { ...c, file: undefined, line: undefined } : { ...c, file: k.file, line: k.line };
    }),
    lines: s.lines.flatMap((l) => {
      const rs: [number, number][] = [];
      for (const [a, b] of l.ranges) {
        const ka = keep(l.file, a), kb = keep(l.file, b);
        if (ka !== null && kb !== null) rs.push([ka.line, kb.line]);
      }
      return rs.length > 0 ? [{ file: l.file, ranges: rs }] : [];
    }),
  }));
  return { ...e, steps, text: e.text + (notes.length === 0 ? "" : notes.join("\n") + "\n") };
}

/** One `@spec` line (without the `@spec `), as data. */
function decision(rest: string): Decision {
  const m = POS.exec(rest);
  const body = m === null ? rest : m[1];
  const who = /^([AB]) /.exec(body)?.[1];
  const guard = /\b(\w+) (holds|fails)(?::|$)/.exec(body);
  const outcome = guard !== null ? guard[2] : / taken -> /.test(body) ? "taken" : / ignored$/.test(body) ? "ignored" : /no arrow/.test(body) ? "no-arrow" : /^property /.test(body) ? "property" : "other";
  return { ...(who ? { who } : {}), text: body, file: m?.[2] ?? null, line: m ? Number(m[3]) : null, outcome, ...(guard ? { guard: guard[1] } : {}), ...(m?.[4] ? { count: Number(m[4]) } : {}) };
}

/** The ranges of a `linesText`: `file a-b, c; other d`, back. */
function ranges(text: string): { file: string; ranges: [number, number][] }[] {
  if (text.startsWith("(no line")) return [];
  return text.split("; ").flatMap((part) => {
    const sp = part.indexOf(" ");
    if (sp < 0) return [];
    const rs: [number, number][] = part.slice(sp + 1).split(", ").map((r) => { const [a, b] = r.split("-"); return [Number(a), Number(b ?? a)] as [number, number]; });
    return [{ file: part.slice(0, sp), ranges: rs }];
  });
}

/** The evidence of a report text: the steps its `@spec` and `@code` lines belong to. */
export function evidenceOf(kind: Evidence["kind"], title: string, verdict: string, text: string, files: FileEvidence[]): Evidence {
  const lines = text.split("\n");
  const steps: StepEvidence[] = [];
  const inter = kind === "inter";
  const A: StepEvidence = { id: "A", who: "A", label: "A, to the park", spec: [], calls: [], lines: [] };
  const B: StepEvidence = { id: "B", who: "B", label: "B", spec: [], calls: [], lines: [] };
  const A2: StepEvidence = { id: "A2", who: "A2", label: "A, after resuming", spec: [], calls: [], lines: [] };
  let seenParked = false, order: string | undefined, header = "", cur: StepEvidence | null = null, first = true;
  const stepFor = (h: string): StepEvidence => {
    if (cur !== null && cur.label === h) return cur;
    cur = { id: `s${steps.length + 1}`, who: "step", label: h, spec: [], calls: [], lines: [] };
    steps.push(cur);
    return cur;
  };
  const decisionsOf = (s: StepEvidence): Decision[] => {
    let e = s.spec[s.spec.length - 1];
    if (e === undefined || e.order !== order) { e = { ...(order !== undefined ? { order } : {}), decisions: [] }; s.spec.push(e); }
    return e.decisions;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (inter && line.startsWith("Also, found earlier")) first = false;
    if (!first && inter) { if (line.startsWith("@")) continue; }
    const so = /^serial order (.+?) predicts:/.exec(line);
    if (so !== null) { order = so[1]; continue; }
    if (line.startsWith("@spec ")) {
      const d = decision(line.slice(6));
      if (inter) decisionsOf(d.who === "B" ? B : A).push(d);
      else decisionsOf(stepFor(header)).push(d);
    } else if (line.startsWith("@code ")) {
      const rest = line.slice(6);
      if (inter) {
        let m: RegExpExecArray | null;
        if ((m = /^A parked before (\S+)(.*)$/.exec(rest)) !== null) {
          const tail = m[2].trim();
          const p = /^([^\s:]+):([0-9]+) (\S+)$/.exec(tail);
          A.calls.push({ label: m[1], ...(p ? { file: p[1], line: Number(p[2]), function: p[3] } : {}), parked: true });
          seenParked = true;
        } else if ((m = /^call (\S+)(.*)$/.exec(rest)) !== null) {
          const p = /^([^\s:]+):([0-9]+) (\S+)$/.exec(m[2].trim());
          (seenParked ? A2 : A).calls.push({ label: m[1], ...(p ? { file: p[1], line: Number(p[2]), function: p[3] } : {}) });
        } else if (rest.startsWith("A ran to the park: ")) A.lines = ranges(rest.slice("A ran to the park: ".length));
        else if (rest.startsWith("B ran: not reported")) B.note = rest.slice("B ran: ".length);
        else if (rest.startsWith("B ran: ")) B.lines = ranges(rest.slice("B ran: ".length));
        else if (rest.startsWith("A ran after resuming: not reported")) A2.note = rest.slice("A ran after resuming: ".length);
        else if (rest.startsWith("A ran after resuming: ")) A2.lines = ranges(rest.slice("A ran after resuming: ".length));
      } else {
        const s = stepFor(header);
        let m: RegExpExecArray | null;
        if ((m = /^call (\S+)(.*)$/.exec(rest)) !== null) {
          const p = /^([^\s:]+):([0-9]+) (\S+)$/.exec(m[2].trim());
          s.calls.push({ label: m[1], ...(p ? { file: p[1], line: Number(p[2]), function: p[3] } : {}) });
        } else if (rest.startsWith("ran: ")) s.lines = ranges(rest.slice(5));
      }
    } else if (line !== "" && !/^[!|]/.test(line) && !/^(predicted|code:|specification)/.test(line)) header = line;
  }
  if (inter) {
    for (const s of [A, B, A2]) if (s.spec.length > 0 || s.calls.length > 0 || s.lines.length > 0 || s.note !== undefined || s.who === "A") steps.push(s);
    // A's decisions belong to its part after the park too: the move is one command
    A2.spec = A.spec;
  }
  return { version: 1, kind, title, verdict, text, files, steps };
}
