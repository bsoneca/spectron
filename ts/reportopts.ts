// What a report is asked to add to its text: `--where` adds lines that point a decision at the specification (`@spec`), and, from the adapter, at the code (`@code`).
import type { CodeLines, Site } from "./adapter.ts";
import type { Positions } from "./positions.ts";
import { emptyPositions } from "./positions.ts";

export type ReportOptions = {
  /** `--where`: the text carries `@spec` and `@code` lines. */
  where: boolean;
  /** The positions of the specification's names (the sidecar beside the program), empty when there is none. */
  pos: Positions;
  /** The adapter declares call sites (and `code`) and a report asked: the report's rerun asks for the site of each call. */
  sites: boolean;
  /** The adapter declares the lines of its code that ran, and a report asked. */
  lines: boolean;
};

export const NO_REPORT: ReportOptions = { where: false, pos: emptyPositions(), sites: false, lines: false };

/** The place in the code, as a report prints it: `file:line function`. */
export const siteText = (s: Site): string => `${s.file}:${s.line} ${s.function}`;

/** The lines of the code files that ran, as a report prints them: `file a-b, c; other-file d`. */
export function linesText(l: CodeLines): string {
  const files = Object.keys(l).sort();
  if (files.length === 0) return "(no line of the code files)";
  return files.map((f) => `${f} ${l[f].map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ")}`).join("; ");
}

/** What the code did in one command, as far as the adapter says: its calls, each with its site when the adapter names one, and the lines that ran. */
export type StepCode = { calls: { label: string; site: Site | null }[]; lines?: CodeLines };
