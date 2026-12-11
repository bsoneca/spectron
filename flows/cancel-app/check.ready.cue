// Cancel written as a pronto app: the traces that tell the comparison guard's boundary (`isLate`, canceled_at against shipped_at) from its neighbours. Same package and shape as
// check.cue; run.sh loads every check*.cue of the flow together.
package spectron

check: expect: {
	"trace-cancel-app-late-boundary": {
		check: "trace", trace: "flows/cancel/traces/late-boundary.jsonl", program: "flows/cancel-app/cancel-app.json", exit: 0
		contains: ["Verdict: no violation (1 steps: 1 allowed"]
		note: "canceled_at 1 is the shipment's own hour: not before it, so the order is canceled after the shipment (cmp >=)."
	}
	"trace-cancel-app-early": {
		check: "trace", trace: "flows/cancel/traces/early.jsonl", program: "flows/cancel-app/cancel-app.json", exit: 1
		contains: ["Verdict: VIOLATION at step 1 ", "the trace says canceled_after_shipment"]
		note: "canceled_at 0 is before the shipment (hour 1): the rules refuse, so a row that says the order moved is a violation."
	}
}
