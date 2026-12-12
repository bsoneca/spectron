// The page of `--html <file>`: one self-contained HTML file (inline CSS and script, no external address) that shows a report's evidence: a timeline of the steps, the specification's files with the
// lines that decided each move, and the code's files with the calls and the lines that ran. The page is a function of the evidence, so a run twice gives the same bytes: no time, no absolute path.
import type { Evidence } from "./evidence.ts";

const NEUTRAL = "Where the specification decided each move, and where the code ran. A difference is as often in the specification, the check overlay or the adapter as in the code; this page points, it does not judge which.";

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
/** JSON that is safe inside a script element: `<`, `>` and `&` are escaped (valid JSON escapes, so the text parses back; `</` and `<!--` inside a string can no longer end the element or start a comment). */
const scriptJson = (v: unknown) => JSON.stringify(v).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

/** The page's shell: the head that the evidence page (`renderHtml`) and the page of a failed run (`failPage`) share (the same CSP, the charset, no external address); `extra` is the page's own style. */
const head = (title: string, extra = "") => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${esc(title)}</title>
${extra}</head>`;


const CSS = `
body{font:14px/1.45 system-ui,sans-serif;margin:0;color:#1b1b1b;background:#fafafa}
header{padding:10px 16px;border-bottom:1px solid #ddd;background:#fff}
header h1{font-size:16px;margin:0 0 4px}
header p{margin:2px 0;color:#444}
.verdict{font-weight:600}
main{display:grid;grid-template-columns:260px 1fr 1fr;gap:0;height:calc(100vh - 110px)}
section{overflow:auto;border-right:1px solid #ddd;padding:8px 10px}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:#555;margin:0 0 6px}
.step{padding:5px 8px;margin:2px 0;border-radius:4px;cursor:pointer;border:1px solid transparent}
.step.sel{background:#e8f0fe;border-color:#9bb8f0}
.file{margin:0 0 14px}
.file h3{font:600 12px ui-monospace,Menlo,monospace;margin:4px 0;color:#333}
pre.src{margin:0;font:12px/1.45 ui-monospace,Menlo,monospace;background:#fff;border:1px solid #e2e2e2;overflow:auto}
.ln{display:block;white-space:pre;padding:0 6px 0 0}
.ln b{display:inline-block;width:3.5em;text-align:right;color:#999;font-weight:400;padding-right:8px;user-select:none}
.taken{background:#d7f5dd}.holds{background:#d7f5dd}.fails{background:#fde0d4}.refused{background:#fff1c2}
.ran{background:#e4eefc}.callsite{background:#f6e3fb}.parked{background:#ffd9a8}
.note{color:#8a3b00;font-size:12px}
.badge{font:11px ui-monospace,Menlo,monospace;color:#555;margin-left:1em}
.diff{margin:8px 0;padding:6px 8px;background:#fff;border:1px solid #e2e2e2;white-space:pre-wrap;font:12px ui-monospace,Menlo,monospace}
details{margin:8px 10px}
details pre{white-space:pre-wrap;font:12px ui-monospace,Menlo,monospace}
`;

const JS = `
const E=JSON.parse(document.getElementById('evidence').textContent);
const $=(id)=>document.getElementById(id);
const el=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=x;return e};
let sel=0;
function marks(step){
  const spec={},code={};
  for(const o of step.spec)for(const d of o.decisions){if(!d.file||!d.line)continue;
    const k=d.file+':'+d.line;const cls=d.outcome==='taken'?'taken':d.outcome==='holds'?'holds':d.outcome==='fails'?'fails':'refused';
    (spec[k]=spec[k]||[]).push({cls,text:d.text});}
  for(const c of step.calls){if(!c.file||!c.line)continue;const k=c.file+':'+c.line;(code[k]=code[k]||[]).push({cls:c.parked?'parked':'callsite',text:(c.parked?'parked before ':'call ')+c.label});}
  for(const l of step.lines)for(const[r0,r1]of l.ranges)for(let n=r0;n<=r1;n++){const k=l.file+':'+n;(code[k]=code[k]||[]);if(!code[k].some(m=>m.cls==='ran'))code[k].push({cls:'ran',text:''});}
  return{spec,code};
}
function pane(id,role,m,note){
  const box=$(id);box.textContent='';box.appendChild(el('h2',0,role==='code'?'Code':'Specification'));if(note)box.appendChild(el('div','note',note));
  let first=null;
  for(const f of E.files.filter(f=>role==='code'?f.role==='code':f.role!=='code')){
    const used=Object.keys(m).some(k=>k.startsWith(f.path+':'));
    if(role==='code'&&!stepsTouch(f.path))continue;
    const d=el('div','file');d.appendChild(el('h3',0,f.path));
    if(f.text===null){d.appendChild(el('div','note',f.note||'not shown'));box.appendChild(d);continue}
    const pre=el('pre','src');
    f.text.split('\\n').forEach((t,i)=>{const n=i+1,k=f.path+':'+n,ms=m[k]||[];
      const ln=el('span','ln'+(ms.length?' '+ms.map(x=>x.cls).filter((v,j,a)=>a.indexOf(v)===j).join(' '):''));
      ln.appendChild(el('b',0,String(n)));ln.appendChild(document.createTextNode(t));
      for(const x of ms)if(x.text)ln.appendChild(el('span','badge',x.text));
      if(ms.length&&!first)first=ln;pre.appendChild(ln)});
    d.appendChild(pre);box.appendChild(d);void used;
  }
  if(first)first.scrollIntoView({block:'center'});
}
function stepsTouch(path){return E.steps.some(s=>s.calls.some(c=>c.file===path)||s.lines.some(l=>l.file===path))}
function show(i){
  sel=i;[...document.querySelectorAll('.step')].forEach((e,j)=>e.classList.toggle('sel',j===i));
  const s=E.steps[i];if(!s){pane('spec','spec',{});pane('code','code',{});return}
  const m=marks(s);pane('spec','spec',m.spec);pane('code','code',m.code,s.note);
}
function init(){
  $('title').textContent=E.title;$('verdict').textContent=E.verdict;
  const tl=$('timeline');tl.appendChild(el('h2',0,'Steps'));
  if(!E.steps.length)tl.appendChild(el('div','note','nothing differs: no step to point at'));
  E.steps.forEach((s,i)=>{const d=el('div','step',s.label);d.onclick=()=>show(i);tl.appendChild(d)});
  $('report').textContent=E.text;
  document.addEventListener('keydown',e=>{if(e.key==='j')show(Math.min(sel+1,E.steps.length-1));if(e.key==='k')show(Math.max(sel-1,0))});
  show(0);
}
init();
`;

/** The page of an evidence. */
export function renderHtml(e: Evidence): string {
  return `${head(e.title, `<style>${CSS}</style>`)}
<body>
<header>
<h1 id="title">${esc(e.title)}</h1>
<p class="verdict" id="verdict">${esc(e.verdict)}</p>
<p>${esc(NEUTRAL)}</p>
</header>
<main>
<section id="timeline"></section>
<section id="spec"></section>
<section id="code"></section>
</main>
<details><summary>Report</summary><pre id="report"></pre></details>
<script type="application/json" id="evidence">${scriptJson(e)}</script>
<script>${JS}</script>
</body>
</html>
`;
}

/** The page of `--html` when the run failed: a minimal valid page, the same CSP, the message HTML-escaped (it can carry text an adapter supplied) and nothing loaded from outside. */
export function failPage(message: string): string {
  return `${head("Run failed")}
<body>
<pre>error: ${esc(message)}</pre>
</body>
</html>
`;
}
