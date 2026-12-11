// How values are written in the reports: the forms the reference kernel's reports use, and its JSON layout, so the two reports compare byte for byte.
//
//  - a value is an integer, a boolean or null (an absent `int?`); `show` writes null as "null", as a list or map of values does;
//  - a map is `{a=1, b=2}` and a list `[1, 2]`;
//  - the pretty JSON puts a space on each side of a colon, an array on one line (`[ 1, 2 ]`, `[ ]` when empty, `[ {` ... `}, {` ... `} ]` for objects),
//    an empty object as `{ }`, and indents objects only (two spaces a level), as Jackson's default pretty printer does.

export type V = number | boolean | null;

export const show = (v: V | undefined): string => (v === null || v === undefined ? "null" : String(v));

export const showMap = (m: ReadonlyMap<string, V>): string => "{" + [...m].map(([k, v]) => `${k}=${show(v)}`).join(", ") + "}";

export const showList = (xs: readonly unknown[]): string => "[" + xs.map((x) => String(x)).join(", ") + "]";

export const showValues = (m: ReadonlyMap<string, readonly number[]>): string => "{" + [...m].map(([k, v]) => `${k}=${showList(v)}`).join(", ") + "}";

/** The order Kotlin's `String.compareTo` gives: UTF-16 code units. */
export const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const ESCAPES: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\b": "\\b", "\f": "\\f" };

/** A string as a JSON string: what is escaped is the quote, the backslash and the control characters (hex digits upper case). */
export function jsonString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const code = s.charCodeAt(i);
    if (c in ESCAPES) out += ESCAPES[c];
    else if (code < 0x20) out += "\\u" + code.toString(16).toUpperCase().padStart(4, "0");
    else out += c;
  }
  return out + '"';
}

// deno-lint-ignore no-explicit-any
type Json = any;

const entries = (v: Json): [string, Json][] => (v instanceof Map ? [...v] : Object.entries(v));
const isObject = (v: Json): boolean => v !== null && typeof v === "object" && !Array.isArray(v);

function scalar(v: Json): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return jsonString(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`the number ${v} is not an integer within ±2^53`);
    return String(v);
  }
  return String(v);
}

/** The JSON on one line, no spaces: `{"a":1,"b":[2,3]}`. */
export function jsonCompact(v: Json): string {
  if (Array.isArray(v)) return "[" + v.map(jsonCompact).join(",") + "]";
  if (isObject(v)) return "{" + entries(v).map(([k, x]) => jsonString(k) + ":" + jsonCompact(x)).join(",") + "}";
  return scalar(v);
}

/** The pretty JSON of a report (see the top of this file). */
export function jsonPretty(v: Json, level = 0): string {
  if (Array.isArray(v)) return v.length === 0 ? "[ ]" : "[ " + v.map((x) => jsonPretty(x, level)).join(", ") + " ]";
  if (isObject(v)) {
    const es = entries(v);
    if (es.length === 0) return "{ }";
    const pad = "  ".repeat(level + 1);
    return "{\n" + es.map(([k, x]) => pad + jsonString(k) + " : " + jsonPretty(x, level + 1)).join(",\n") + "\n" + "  ".repeat(level) + "}";
  }
  return scalar(v);
}
