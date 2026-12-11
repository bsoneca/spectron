// Cancel: the rows for a service's shape: the suspend use case over a repository that really suspends, and the comparison guard
// (`late` is computed from canceled_at and shipped_at). Same package and shape as check.cue; run.sh loads every check*.cue of the flow together.
package spectron

check: expect: {
	"seq-cancel-fixed-suspend": {
		check: "seq", adapter: "cancel-fixed-suspend", program: "flows/cancel/cancel.json", exit: 0
		contains: ["Verdict: CONFORMS", "product states visited: 27; commands replayed: 414"]
		note: "The corrected cancel as a suspend use case, every repository call resuming on a new thread: the same calls in the same order, so the same counts as seq-cancel-fixed."
	}
	"inter-cancel-fixed-suspend": {
		check: "inter", adapter: "cancel-fixed-suspend", program: "flows/cancel/cancel.json", exit: 0
		contains: ["Verdict: CONFORMS", "product states visited: 27 in the prefix search + 14 in suffixes; commands replayed: 684; pairs run: 3120, as 4980 pair x point runs (none pruned); A steps with no outside call: 206"]
		note: "The scheduler parks a suspend use case at its repository calls (through Wrap.port and Blocking.run) as it parks the plain one: the same counts as inter-cancel-fixed."
	}
	"trace-cancel-late-boundary": {
		check: "trace", trace: "flows/cancel/traces/late-boundary.jsonl", program: "flows/cancel/cancel.json", exit: 0
		contains: ["Verdict: no violation (1 steps: 1 allowed"]
		note: "canceled_at 1 is the shipment's own hour: not before it, so the order is canceled after the shipment (cmp >=)."
	}
	"trace-cancel-early": {
		check: "trace", trace: "flows/cancel/traces/early.jsonl", program: "flows/cancel/cancel.json", exit: 1
		contains: ["Verdict: VIOLATION at step 1 ", "the trace says canceled_after_shipment"]
		note: "canceled_at 0 is before the shipment (hour 1): the rules refuse, so a row that says the order moved is a violation."
	}
}
