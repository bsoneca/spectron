// The canonical text of a world and its SHA-256 (docs/adapter-protocol.md, "The digest of a world"), and the application of an observation of changes to the world it is relative to.
import { createHash } from "node:crypto";
import { cmpStr } from "./fmt.ts";
import type { V } from "./fmt.ts";

export type OutEntry = { ref: string; effect: string; payload: Record<string, V> };
export type RowObs = { state: string; fields: Record<string, V> };
/** The observed state as the adapter wrote it: `{rows:{"order/1":{state, fields}}, outbox:[{ref, effect, payload}]}`. */
export type Observed = { rows: Record<string, RowObs>; outbox: OutEntry[] };
/** What differs from the world an item started from: rows added or changed (in full), refs removed, outbox entries added and removed (a multiset). */
export type Changes = { rows: Record<string, RowObs>; removed: string[]; outboxAdded: OutEntry[]; outboxRemoved: OutEntry[] };

const fieldsText = (f: Record<string, V>): string => {
  let s = "";
  for (const k of Object.keys(f).sort(cmpStr)) { const v = f[k]; if (v !== null && v !== undefined) s += `\t${k}=${v}`; }
  return s;
};
const rowLines = new WeakMap<RowObs, string>();
const rowLine = (ref: string, r: RowObs): string => {
  let l = rowLines.get(r);
  if (l === undefined) { l = `R${ref}\t${r.state}${fieldsText(r.fields)}\n`; rowLines.set(r, l); }
  return l;
};
const outLines = new WeakMap<OutEntry, string>();
export const outLine = (o: OutEntry): string => {
  let l = outLines.get(o);
  if (l === undefined) { l = `O${o.ref}\t${o.effect}${fieldsText(o.payload)}\n`; outLines.set(o, l); }
  return l;
};

/** What a world's text needs that does not change when only fields of existing rows change: its refs in order and its sorted outbox lines. Carried from a world to the one `applyChanges` makes of it. */
type Meta = { refs?: string[]; outText?: string };
const metas = new WeakMap<Observed, Meta>();

/** The rows by ref, each `R<ref>\t<state>` and its fields by name `\t<name>=<value>`; then the outbox entries, `O<ref>\t<effect>` and the payload the same way, sorted as text; each line ends in a newline. */
export function canonText(o: Observed): string {
  let m = metas.get(o);
  if (m === undefined) { m = {}; metas.set(o, m); }
  if (m.refs === undefined) m.refs = Object.keys(o.rows).sort(cmpStr);
  if (m.outText === undefined) m.outText = o.outbox.map(outLine).sort(cmpStr).join("");
  let s = "";
  for (const ref of m.refs) s += rowLine(ref, o.rows[ref]);
  return s + m.outText;
}

export const digestOf = (o: Observed): string => createHash("sha256").update(canonText(o)).digest("hex");

/** The world `base` becomes with `c`: the changed rows replace theirs, the removed refs go, an outbox entry removed leaves once for each time it is named. Null when `c` removes what is not there. */
export function applyChanges(base: Observed, c: Changes): Observed | string {
  const rows: Record<string, RowObs> = { ...base.rows };
  for (const ref of c.removed) { if (!(ref in rows)) return `it removes the row ${ref}, which the world has not`; delete rows[ref]; }
  for (const [ref, r] of Object.entries(c.rows)) rows[ref] = r;
  let outbox = base.outbox;
  if (c.outboxRemoved.length > 0) {
    const gone = new Map<string, number>();
    for (const o of c.outboxRemoved) gone.set(outLine(o), (gone.get(outLine(o)) ?? 0) + 1);
    outbox = [];
    for (const o of base.outbox) {
      const l = outLine(o), n = gone.get(l) ?? 0;
      if (n > 0) gone.set(l, n - 1); else outbox.push(o);
    }
    if ([...gone.values()].some((n) => n > 0)) return "it removes an outbox entry the world has not";
  }
  if (c.outboxAdded.length > 0) outbox = [...outbox, ...c.outboxAdded];
  const world = { rows, outbox };
  const bm = metas.get(base);
  if (bm !== undefined) {
    const m: Meta = {};
    if (c.removed.length === 0 && Object.keys(c.rows).every((r) => r in base.rows)) m.refs = bm.refs;
    if (c.outboxRemoved.length === 0 && c.outboxAdded.length === 0) m.outText = bm.outText;
    metas.set(world, m);
  }
  return world;
}
