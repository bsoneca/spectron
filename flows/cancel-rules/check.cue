// Order cancellation with its guards written as rules (rules.js): what to compare, the replay bounds, and the rows of the verdict table. The rows are the data flow's
// (flows/cancel/check*.cue), under their own names, and run.sh requires each one's exit status and report lines to be the same as its twin's (the counts of `gaps` and
// the oracle row's, which are about the program's own shape, are pinned here).
// Only the order's status is compared: `id` is its key.
package spectron

check: #Check & {
	flow: "cancel-rules"
	spec: "cancel-rules.json"
	replay: {depth: 99, interleave: {prefix: 3, suffix: 2}}
	expect: {
		"spec-cancel-rules": {
			check: "spec", program: "flows/cancel-rules/cancel-rules.json", exit: 0
			contains: ["  cancel_final: HOLDS", "  no_dropped_triggers: HOLDS"]
		}
		"seq-cancel-rules-v1": {
			check: "seq", adapter: "cancel-v1", program: "flows/cancel-rules/cancel-rules.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 27; commands replayed: 414"]
		}
		"inter-cancel-rules-v1": {
			check: "inter", adapter: "cancel-v1", program: "flows/cancel-rules/cancel-rules.json", all: true, exit: 1
			contains: ["Difference: order/1.state: specification canceled, code canceling", "A was parked before its 2nd outside call (OrderRepository.update)"]
			matches: ["by their first difference.*x order/1.state: specification canceled, code canceling", "x reply to env order/1 to_shipped: specification refused, code applied"]
			note: "canceled -> canceling is a world no serial order explains. shipped -> canceling shows up as a reply only: an env move to shipped, reported applied, is overwritten by the transient write of a cancel that read confirmed; the final world is the one where the cancel went first."
		}
		"seq-cancel-rules-fixed": {
			check: "seq", adapter: "cancel-fixed", program: "flows/cancel-rules/cancel-rules.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 27; commands replayed: 414"]
		}
		"inter-cancel-rules-fixed": {
			check: "inter", adapter: "cancel-fixed", program: "flows/cancel-rules/cancel-rules.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 27 in the prefix search + 14 in suffixes; commands replayed: 684; pairs run: 3120, as 4980 pair x point runs (none pruned); A steps with no outside call: 206"]
		}
		"trace-cancel-rules-good": {
			check: "trace", trace: "flows/cancel/traces/good.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 0
			contains: ["Verdict: no violation (2 steps: 2 allowed"]
		}
		"trace-cancel-rules-bad": {
			check: "trace", trace: "flows/cancel/traces/bad.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 1
			contains: ["Verdict: VIOLATION at step 2 ", "order/7 canceled -> canceling", "property cancel_final"]
		}
		"trace-cancel-rules-unrecorded-write": {
			check: "trace", trace: "flows/cancel/traces/unrecorded-write.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 1
			contains: ["Verdict: VIOLATION at step 2 ", "the trace says from confirmed, but the instance was canceled: a write the trace did not record"]
		}
		"trace-cancel-rules-wrong-payload": {
			check: "trace", trace: "flows/cancel/traces/wrong-payload.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 1
			contains: ["Verdict: VIOLATION at step 1 ", "the rules give canceling, the trace says canceled"]
		}
		"trace-cancel-rules-owned-move": {
			check: "trace", trace: "flows/cancel/traces/owned-move.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 1
			contains: ["Verdict: VIOLATION at step 1 ", "canceled_after_shipment is owned by the flow", "no declared arrow of any tier moves confirmed to canceled_after_shipment"]
		}
		"trace-cancel-rules-unowned": {
			check: "trace", trace: "flows/cancel/traces/unowned.jsonl", program: "flows/cancel-rules/cancel-rules.json", exit: 0
			contains: ["Verdict: no violation (2 steps: 1 allowed, 0 outside flow, 1 not covered)", "not covered"]
			note: "error -> pending is a move into a state the flow does not own: not covered (the observed row is taken as it is); the cancel after it is allowed."
		}
		"oracle-cancel-rules": {
			check: "oracle", program: "flows/cancel-rules/cancel-rules.json", exit: 0
			contains: [
				"program cancel_rules, rules v1; pronto v1.37.1 (mecha-reducer compiler, mecha-runtime), omnishell v0.53.0 (statechart, SES)",
				"  compared: 360 single-instance commits (kernel: 150 applied, 210 refused)",
				"  questions: 360 derived from the bounds, each answered once by the table",
				"  agree: 360; differ: 0",
				"  tier: 8 of 8 events refused by pronto's runtime when sent by the other tier",
				"  pronto's refusals: illegal_event 174, isLate 12, isPermanent 24",
				"  not comparable: 0 (state, event) pairs",
				"Verdict: AGREE (360 of 360)",
			]
			note: "The same questions as oracle-cancel, with the guards written as rules: pronto's runtime is asked every cancel arrow, and every other event of the order, from each of the 12 states with the shipment known and not, on a translation of the program in which the two guards are the author's rules (rules.js) called as they are, not generated code. The kernel's answers come from the sidecar, which runs the same rules in pronto's runtime on a one-arrow machine per rule with only the context fields and payload the rule declares; the translation hands the rule the whole state. Both are pronto evaluating the author's rule, so the row does not test the rule: it checks that the kernel takes the verdict into the same move (the order of the alternatives, the refusals, the absent instant) and that what a rule declares it reads is all it reads. The same counts as the data flow's row."
		}
	}
}
