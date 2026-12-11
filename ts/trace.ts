// Recorded history as data: the JSON lines a trace or a snapshot is written in (flows/README.md, the trace format), read as a stream, line by line.
//
// A line is one JSON object. The first non-blank line is the header (an object with no `machine`: `spec`, `covers`); every other one is a row of one instance
// (`machine`, `key`, `from`, `to`, `at`, and `event`, `payload`, `fields`, `tx` when the exporter has them). A row's values are integers within ±(2^53 - 1), booleans or null.
// The reader never holds the whole file: it keeps one chunk of bytes and the line it is cutting. Every error names the file, the line and the field.
import type { V } from "./fmt.ts";

export class TraceError extends Error {}
/** An error of the text of the file (not JSON, a field of the wrong kind): it wins over an error found by judging earlier lines, as the whole file is read before it is judged. */
export class TraceParseError extends TraceError {}

export type TraceRow = {
  line: number;
  machine: string;
  key: number;
  from: string | null;
  to: string;
  at: number;
  event: string | null;
  payload: Map<string, V>;
  fields: Map<string, V>;
  tx: string | null;
};

export const COVERS = ["all", "own", "creation", "snapshot"];
/** The keys a header and a row may have; any other key is an error (a misspelt key must not be a key that is ignored). */
export const HEADER_KEYS = ["spec", "covers"];
export const ROW_KEYS = ["machine", "key", "from", "to", "at", "event", "payload", "fields", "tx"];

export type Header = { spec: string | null; covers: Map<string, string>; line: number };
/** A snapshot trace: every machine of the header is `snapshot` (each instance once, no history). */
export const isSnapshot = (h: Header): boolean => h.covers.size > 0 && [...h.covers.values()].every((c) => c === "snapshot");
export const showRow = (r: TraceRow): string => `${r.machine}/${r.key} ${r.from ?? "(new)"} -> ${r.to}`;

// ---- the JSON of one line: a value keeps the order of its keys, and a number keeps the text it was written in

class JNum {
  constructor(readonly text: string, readonly isInt: boolean) {}
}
type JVal = null | boolean | string | JNum | JVal[] | Map<string, JVal>;

class JsonSyntax extends Error {}

const NUMBER = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;

function parseJson(s: string): JVal {
  const n = s.length;
  let i = 0;
  const fail = (msg: string): never => {
    throw new JsonSyntax(`${msg} at column ${i + 1}`);
  };
  const ws = () => {
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  };
  const str = (): string => {
    i++; // the opening quote
    let out = "";
    let from = i;
    for (;;) {
      if (i >= n) fail("the string is not closed");
      const c = s.charCodeAt(i);
      if (c === 34) {
        out += s.slice(from, i);
        i++;
        return out;
      }
      if (c < 0x20) fail("a control character in a string");
      if (c === 92) {
        out += s.slice(from, i);
        const e = s[i + 1];
        i += 2;
        switch (e) {
          case '"': out += '"'; break;
          case "\\": out += "\\"; break;
          case "/": out += "/"; break;
          case "b": out += "\b"; break;
          case "f": out += "\f"; break;
          case "n": out += "\n"; break;
          case "r": out += "\r"; break;
          case "t": out += "\t"; break;
          case "u": {
            const h = s.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(h)) fail("a bad \\u escape");
            out += String.fromCharCode(parseInt(h, 16));
            i += 4;
            break;
          }
          default: i -= 1; fail("a bad escape");
        }
        from = i;
      } else i++;
    }
  };
  const value = (depth: number): JVal => {
    if (depth > 1000) fail("nesting is deeper than 1000");
    ws();
    if (i >= n) fail("the value is missing");
    const c = s[i];
    if (c === "{") {
      i++;
      const o = new Map<string, JVal>();
      ws();
      if (s[i] === "}") { i++; return o; }
      for (;;) {
        ws();
        if (s[i] !== '"') fail("a key (a string) was expected");
        const k = str();
        ws();
        if (s[i] !== ":") fail("a colon was expected");
        i++;
        o.set(k, value(depth + 1));
        ws();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "}") { i++; return o; }
        fail("a comma or } was expected");
      }
    }
    if (c === "[") {
      i++;
      const a: JVal[] = [];
      ws();
      if (s[i] === "]") { i++; return a; }
      for (;;) {
        a.push(value(depth + 1));
        ws();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "]") { i++; return a; }
        fail("a comma or ] was expected");
      }
    }
    if (c === '"') return str();
    if (s.startsWith("true", i)) { i += 4; return true; }
    if (s.startsWith("false", i)) { i += 5; return false; }
    if (s.startsWith("null", i)) { i += 4; return null; }
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(s);
    if (m === null) return fail("a value was expected");
    i += m[0].length;
    return new JNum(m[0], m[1] === undefined && m[2] === undefined);
  };
  const v = value(0);
  ws();
  if (i < n) fail("there is more after the value");
  return v;
}

const MAX = 9007199254740991n;

/** What a value is, for a message: no text of the file is echoed but an integer out of range. */
function kind(v: JVal): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return `the boolean ${v}`;
  if (typeof v === "string") return "a string";
  if (v instanceof JNum) return v.isInt ? `the integer ${BigInt(v.text)}` : "a number that is not an integer";
  return Array.isArray(v) ? "an array" : "an object";
}

class Cut {
  constructor(readonly where: string) {}
  fail(field: string, what: string): never {
    throw new TraceParseError(`${this.where}: ${field} ${what}`);
  }
  str(v: JVal | undefined, field: string): string {
    if (typeof v !== "string") this.fail(field, v === undefined ? "is missing" : `must be a string, and is ${kind(v)}`);
    return v as string;
  }
  /** An integer within [lo, hi]. */
  int(v: JVal | undefined, field: string, lo: bigint, hi: bigint, what: string): number {
    if (v === undefined) this.fail(field, "is missing");
    if (!(v instanceof JNum) || !v.isInt) this.fail(field, `must be an integer ${what}, and is ${kind(v as JVal)}`);
    const b = BigInt((v as JNum).text);
    if (b < lo || b > hi) this.fail(field, `must be an integer ${what}, and is ${b}`);
    return Number(b) + 0;
  }
  /** `payload` or `fields`: absent or null is empty; else an object of integers, booleans and nulls. */
  values(v: JVal | undefined, field: string): Map<string, V> {
    const out = new Map<string, V>();
    if (v === undefined || v === null) return out;
    if (!(v instanceof Map)) this.fail(field, `must be an object, and is ${kind(v)}`);
    for (const [k, x] of v as Map<string, JVal>) {
      if (x === null || typeof x === "boolean") out.set(k, x);
      else if (x instanceof JNum && x.isInt) out.set(k, this.int(x, `${field}.${k}`, -MAX, MAX, `within ±(2^53 - 1), a boolean or null`));
      else this.fail(`${field}.${k}`, `must be an integer, a boolean or null, and is ${kind(x)}`);
    }
    return out;
  }
}

/** The rows' text of one line, as a header or a row. `snapshot`: the header said so, and `at` may be left out. */
function row(c: Cut, line: number, o: Map<string, JVal>, snapshot: boolean): TraceRow {
  for (const k of o.keys()) if (!ROW_KEYS.includes(k)) c.fail(k, `is not a key of a row (${ROW_KEYS.join(", ")})`);
  const machine = c.str(o.get("machine"), "machine");
  const key = c.int(o.get("key"), "key", -(2n ** 31n), 2n ** 31n - 1n, "within ±2^31");
  const fromV = o.get("from");
  const from = fromV === undefined || fromV === null ? null : c.str(fromV, "from");
  const to = c.str(o.get("to"), "to");
  const atV = o.get("at");
  const at = snapshot && (atV === undefined || atV === null) ? 0 : c.int(atV, "at", -MAX, MAX, "within ±(2^53 - 1)");
  const evV = o.get("event");
  const event = evV === undefined || evV === null ? null : c.str(evV, "event");
  const payload = c.values(o.get("payload"), "payload");
  const fields = c.values(o.get("fields"), "fields");
  const txV = o.get("tx");
  let tx: string | null = null;
  if (txV !== undefined && txV !== null) {
    if (typeof txV === "string") tx = txV;
    else if (txV instanceof JNum && txV.isInt) tx = String(BigInt(txV.text));
    else c.fail("tx", `must be a string or an integer, and is ${kind(txV)}`);
  }
  return { line, machine, key, from, to, at, event, payload, fields, tx };
}

// ---- lines

/** Something to read bytes from, and to read again from the start. */
export interface Source {
  readSync(p: Uint8Array): number | null;
  rewind(): void;
}

export class MemorySource implements Source {
  private at = 0;
  constructor(private readonly bytes: Uint8Array) {}
  readSync(p: Uint8Array): number | null {
    if (this.at >= this.bytes.length) return null;
    const n = Math.min(p.length, this.bytes.length - this.at);
    p.set(this.bytes.subarray(this.at, this.at + n));
    this.at += n;
    return n;
  }
  rewind() {
    this.at = 0;
  }
}

export class FileSource implements Source {
  constructor(private readonly file: Deno.FsFile) {}
  readSync(p: Uint8Array): number | null {
    return this.file.readSync(p);
  }
  rewind() {
    this.file.seekSync(0, Deno.SeekMode.Start);
  }
}

/** A line ends at \n, \r\n or \r (a last line needs no end). Text is UTF-8, strictly, and a byte order mark is not skipped (it is not JSON). */
class Lines {
  private readonly buf = new Uint8Array(1 << 16);
  private dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private carry = "";
  private lines: string[] = [];
  private at = 0;
  private done = false;
  private cr = false;
  n = 0;

  constructor(private readonly src: Source, private readonly path: string) {}

  rewind() {
    this.src.rewind();
    this.dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    this.carry = "";
    this.lines = [];
    this.at = 0;
    this.done = false;
    this.cr = false;
    this.n = 0;
  }

  private fill() {
    let got: number | null;
    try {
      got = this.src.readSync(this.buf);
    } catch (e) {
      throw new TraceError(`${this.path}: cannot read the trace: ${e instanceof Error ? e.message : e}`);
    }
    let text: string;
    try {
      text = got === null ? this.dec.decode() : this.dec.decode(this.buf.subarray(0, got), { stream: true });
    } catch (_e) {
      throw new TraceParseError(`${this.path}: is not UTF-8 text`);
    }
    if (this.cr && text.startsWith("\n")) text = text.slice(1);
    if (text.length > 0) this.cr = false;
    const t = this.carry + text;
    const out: string[] = [];
    let from = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (c === 10) { out.push(t.slice(from, i)); from = i + 1; }
      else if (c === 13) {
        out.push(t.slice(from, i));
        if (t.charCodeAt(i + 1) === 10) i++;
        else if (i + 1 === t.length) this.cr = true;
        from = i + 1;
      }
    }
    this.carry = t.slice(from);
    if (got === null) {
      this.done = true;
      if (this.carry.length > 0) { out.push(this.carry); this.carry = ""; }
    }
    this.lines = out;
    this.at = 0;
  }

  next(): string | null {
    for (;;) {
      if (this.at < this.lines.length) { this.n++; return this.lines[this.at++]; }
      if (this.done) return null;
      this.fill();
    }
  }
}

/** Java's `String.isBlank`: only white space (the no-break spaces are not). */
const BLANK = /^[\t\n\u000B\f\r\u001C-\u001F \u1680\u2000-\u2006\u2008-\u200A\u2028\u2029\u205F\u3000]*$/;

/** A trace file read as a stream: the header first, then the rows one at a time. */
export class TraceFile {
  private readonly lines: Lines;
  private head: Header | null = null;
  private pending: TraceRow | null = null;
  private snapshot = false;
  /** The rows read so far. */
  rows = 0;

  constructor(src: Source, readonly path: string) {
    this.lines = new Lines(src, path);
  }

  rewind() {
    this.lines.rewind();
    this.pending = null;
    this.rows = 0;
    this.head = null;
    this.snapshot = false;
    this.header();
  }

  /** The header: the first non-blank line when it has no `machine`, else an empty one (the first row is kept for `next`). */
  header(): Header {
    if (this.head !== null) return this.head;
    const empty: Header = { spec: null, covers: new Map(), line: 0 };
    const l = this.cutLine(true);
    if (l === null) return (this.head = empty);
    if ("header" in l) return (this.head = this.cutHeader(l.header, l.line));
    this.pending = l;
    return (this.head = empty);
  }

  private cutHeader(o: Map<string, JVal>, line: number): Header {
    const c = new Cut(`${this.path}:${line}`);
    for (const k of o.keys()) if (!HEADER_KEYS.includes(k)) throw new TraceParseError(`${this.path}:${line}: ${k} is not a key of a header (${HEADER_KEYS.join(", ")})`);
    const specV = o.get("spec");
    const spec = specV === undefined || specV === null ? null : c.str(specV, "spec");
    const coversV = o.get("covers");
    const covers = new Map<string, string>();
    if (coversV !== undefined && coversV !== null) {
      if (!(coversV instanceof Map)) c.fail("covers", `must be an object, and is ${kind(coversV)}`);
      for (const [m, v] of coversV as Map<string, JVal>) {
        if (typeof v !== "string" || !COVERS.includes(v)) throw new TraceParseError(`${this.path}:${line}: covers ${m} must be "all", "own", "creation" or "snapshot"`);
        covers.set(m, v);
      }
    }
    const h: Header = { spec, covers, line };
    if ([...covers.values()].includes("snapshot") && [...covers.values()].some((x) => x !== "snapshot")) {
      throw new TraceParseError(`${this.path}:${line}: covers "snapshot" must be the value of every machine of the header, not mixed with the others`);
    }
    this.snapshot = isSnapshot(h);
    return h;
  }

  /** The next non-blank line, cut: a header (only when `first`), a row, or null at the end. */
  private cutLine(first: boolean): { header: Map<string, JVal>; line: number } | TraceRow | null {
    for (;;) {
      const raw = this.lines.next();
      if (raw === null) return null;
      if (BLANK.test(raw)) continue;
      const line = this.lines.n;
      const where = `${this.path}:${line}`;
      let v: JVal;
      try {
        v = parseJson(raw);
      } catch (e) {
        if (e instanceof JsonSyntax) throw new TraceParseError(`${where}: not JSON: ${e.message}`);
        throw e;
      }
      if (!(v instanceof Map)) throw new TraceParseError(`${where}: not an object`);
      if (!v.has("machine")) {
        if (!first) throw new TraceParseError(`${where}: a header is only the first line`);
        // a first line that has the keys of a row but no machine is a row with the machine left out, not a header
        for (const k of ROW_KEYS) if (v.has(k)) throw new TraceParseError(`${where}: machine is missing`);
        return { header: v, line };
      }
      return row(new Cut(where), line, v, this.snapshot);
    }
  }

  /** The next row, or null at the end of the file. */
  next(): TraceRow | null {
    this.header();
    let r: TraceRow | null = this.pending;
    this.pending = null;
    if (r === null) r = this.cutLine(false) as TraceRow | null;
    if (r !== null) this.rows++;
    return r;
  }
}
