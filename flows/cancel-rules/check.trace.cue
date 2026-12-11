// Cancel with rules: the trace check's rows for leaving an owned state (`covers: all`) and for a trace of the flow's own writes (`covers: own`).
// Same package and shape as check.cue; run.sh loads every check*.cue of the flow together.
package spectron

check: expect: {
	"trace-cancel-rules-overwrite": {
		check: "trace", trace: "flows/cancel/traces/overwrite.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 1
		contains: ["Verdict: VIOLATION at step 2 ", "order/7 left canceling, which the flow owns, for shipped"]
		note: "another writer overwrote canceling with shipped: no arrow of any tier leaves canceling for shipped (rule 3b)."
	}
	"trace-cancel-rules-env-declared": {
		check: "trace", trace: "flows/cancel/traces/env-declared.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 0
		contains: ["Verdict: no violation (2 steps: 1 allowed, 1 outside flow, 0 not covered)"]
		note: "confirmed -> shipped is a declared env arrow, so the step is explained before rule 3b is reached."
	}
	"trace-cancel-rules-own-overwrite": {
		check: "trace", trace: "flows/cancel/traces/own-overwrite.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 1
		contains: ["Verdict: VIOLATION at step 2 ", "an unrecorded write moved order/7 from canceling, which the flow owns, to error"]
	}
	"trace-cancel-rules-own-stays": {
		check: "trace", trace: "flows/cancel/traces/own-stays.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 1
		contains: ["Verdict: VIOLATION at step 2 ", "property cancel_final"]
	}
}
