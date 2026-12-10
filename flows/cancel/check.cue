// Order cancellation: what to compare, the replay bounds, and the rows of the verdict table.
// Only the order's status is compared: `id` is its key.
package spectron

check: #Check & {
	flow: "cancel"
	spec: "cancel.json"
	replay: {depth: 99, interleave: {prefix: 3, suffix: 2}}
	expect: {
		"spec-cancel": {
			check: "spec", program: "flows/cancel/cancel.json", exit: 0
			contains: ["  cancel_final: HOLDS", "  no_dropped_triggers: HOLDS"]
		}
		"seq-cancel-v1": {
			check: "seq", adapter: "cancel-v1", program: "flows/cancel/cancel.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 25; commands replayed: 384"]
		}
		"inter-cancel-v1": {
			check: "inter", adapter: "cancel-v1", program: "flows/cancel/cancel.json", all: true, exit: 1
			contains: ["Difference: order/1.state: specification canceled, code canceling", "A was parked before its 2nd outside call (OrderRepository.update)"]
			matches: ["by their first difference.*x order/1.state: specification canceled, code canceling", "x reply to env order/1 to_shipped: specification refused, code applied"]
			note: "canceled -> canceling is a world no serial order explains. shipped -> canceling shows up as a reply only: an env move to shipped, reported applied, is overwritten by the transient write of a cancel that read confirmed; the final world is the one where the cancel went first."
		}
		"seq-cancel-fixed": {
			check: "seq", adapter: "cancel-fixed", program: "flows/cancel/cancel.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 25; commands replayed: 384"]
		}
		"inter-cancel-fixed": {
			check: "inter", adapter: "cancel-fixed", program: "flows/cancel/cancel.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 25 in the prefix search + 12 in suffixes; commands replayed: 609; pairs run: 2880, as 4740 pair x point runs (none pruned); A steps with no outside call: 192"]
		}
		"trace-cancel-good": {
			check: "trace", trace: "flows/cancel/traces/good.jsonl", program: "flows/cancel/cancel.json", exit: 0
			contains: ["Verdict: no violation (2 steps: 2 allowed"]
		}
		"trace-cancel-bad": {
			check: "trace", trace: "flows/cancel/traces/bad.jsonl", program: "flows/cancel/cancel.json", exit: 1
			contains: ["Verdict: VIOLATION at step 2 ", "order/7 canceled -> canceling", "property cancel_final"]
		}
		"trace-cancel-unrecorded-write": {
			check: "trace", trace: "flows/cancel/traces/unrecorded-write.jsonl", program: "flows/cancel/cancel.json", exit: 1
			contains: ["Verdict: VIOLATION at step 2 ", "the trace says from confirmed, but the instance was canceled: a write the trace did not record"]
		}
		"trace-cancel-wrong-payload": {
			check: "trace", trace: "flows/cancel/traces/wrong-payload.jsonl", program: "flows/cancel/cancel.json", exit: 1
			contains: ["Verdict: VIOLATION at step 1 ", "the rules give canceling, the trace says canceled"]
		}
		"trace-cancel-owned-move": {
			check: "trace", trace: "flows/cancel/traces/owned-move.jsonl", program: "flows/cancel/cancel.json", exit: 1
			contains: ["Verdict: VIOLATION at step 1 ", "canceled_after_shipment is owned by the flow", "no declared arrow of any tier moves confirmed to canceled_after_shipment"]
		}
		"trace-cancel-unowned": {
			check: "trace", trace: "flows/cancel/traces/unowned.jsonl", program: "flows/cancel/cancel.json", exit: 0
			contains: ["Verdict: no violation (2 steps: 1 allowed, 0 outside flow, 1 not covered)", "not covered"]
			note: "error -> pending is a move into a state the flow does not own: not covered (the observed row is taken as it is); the cancel after it is allowed."
		}
		"oracle-cancel": {
			check: "oracle", program: "flows/cancel/cancel.json", exit: 0
			contains: [
				"program cancel, rules v1; pronto v1.37.1 (mecha-reducer compiler, mecha-runtime), omnishell v0.53.0 (statechart, SES)",
				"  compared: 360 single-instance commits (kernel: 150 applied, 210 refused)",
				"  questions: 360 derived from the bounds, each answered once by the table",
				"  agree: 360; differ: 0",
				"  tier: 8 of 8 events refused by pronto's runtime when sent by the other tier",
				"  pronto's refusals: illegal_event 174, isLate 12, isPermanent 24",
				"  not comparable: 0 (state, event) pairs",
				"Verdict: AGREE (360 of 360)",
			]
			note: "Every cancel arrow, and every other event of the order, from each of the 12 states with the shipment known and not, asked of pronto's runtime on a second translation of the program that spectron generates (derived questions, not the table's word for them). The kernel's evaluator takes the same move, including the cancel's two ordered alternatives (carried as one arrow into a transit state whose `always` list holds them) and the comparison with an absent instant. Pronto decides the refusal mechanics, the final states, the order of the `always` alternatives and the tier; the guards, the `set` values, the absent-value rule, `ignore` and the encoding are the generated code's."
		}
	}
}
