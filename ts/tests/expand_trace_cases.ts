// The trace cases of ts/tests/cases/trace.json as files, for run.sh to run through both kernels: <dir>/<n>/t.jsonl (a case's lines, or bytes, as the case says), <dir>/<n>/program.json,
// and <dir>/list.txt (`trace|program|name`, the form trace_compare.sh reads) and <dir>/expect.jsonl (one `{name, exit, error, steps}` per case). A case that sets a world-set `cap` is
// left out: the command line has no cap. The working directory is the repository root.
//
//   deno run --allow-read --allow-write=<dir> ts/tests/expand_trace_cases.ts <dir>

// deno-lint-ignore no-explicit-any
type Json = any;

const dir = Deno.args[0];
if (!dir) {
  console.error("usage: expand_trace_cases.ts <dir>");
  Deno.exit(2);
}
const cases: Json[] = JSON.parse(Deno.readTextFileSync("ts/tests/cases/trace.json"));

function programText(p: Json): string {
  if (typeof p === "string") return Deno.readTextFileSync(p);
  const root = JSON.parse(Deno.readTextFileSync(p.file));
  for (const e of p.edit ?? []) {
    const parts = (e.set ?? e.delete).split(".");
    let o = root;
    for (const k of parts.slice(0, -1)) o = o[k];
    if ("set" in e) o[parts[parts.length - 1]] = e.value;
    else delete o[parts[parts.length - 1]];
  }
  return JSON.stringify(root);
}

const list: string[] = [];
const expect: string[] = [];
let n = 0;
for (const c of cases) {
  if (c.kind !== "trace" || c.cap !== undefined) continue;
  const name = `c${++n}`;
  Deno.mkdirSync(`${dir}/${name}`, { recursive: true });
  const eol = c.eol ?? "\n";
  const bytes: Uint8Array = c.bytes ? Uint8Array.from(c.bytes) : new TextEncoder().encode(c.text ?? c.lines.join(eol) + (c.noFinalEol ? "" : eol));
  Deno.writeFileSync(`${dir}/${name}/t.jsonl`, bytes);
  Deno.writeTextFileSync(`${dir}/${name}/program.json`, programText(c.program) + "\n");
  // every case is run twice: as the unit case does (every step listed), and as a person would (the steps that are not plainly allowed)
  const flags = [c.strict ? "--strict" : "", c.maxNotCovered !== undefined ? `--max-not-covered ${c.maxNotCovered}` : "", c.allowEmpty ? "--allow-empty" : ""].filter((x) => x).join(" ");
  list.push(`${dir}/${name}/t.jsonl|${dir}/${name}/program.json|${name}|${flags} --verbose`);
  list.push(`${dir}/${name}/t.jsonl|${dir}/${name}/program.json|${name}.brief|${flags}`);
  expect.push(JSON.stringify({ name, case: c.name, exit: c.error ? 2 : c.exit, error: c.error ?? [], steps: c.steps ?? null }));
}
Deno.writeTextFileSync(`${dir}/list.txt`, list.join("\n") + "\n");
Deno.writeTextFileSync(`${dir}/expect.jsonl`, expect.join("\n") + "\n");
console.log(`${list.length} cases`);
