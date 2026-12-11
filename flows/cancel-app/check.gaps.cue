// Cancel written as a pronto app: the self-check by mutation (`gaps`). Same package and shape as check.cue; run.sh loads every check*.cue of the flow together.
package spectron

check: {
	gaps: {
		program: "flows/cancel-app/cancel-app.json"
		code: base: "cancel-fixed-env-cas"
		fingerprint: {adapter: "cancel-fixed", depth: 2}
		// survivors, with the reason: drop-action order.shipped.cancel#0 keepShipment is EQUIVALENT. The late cancel's action writes shipped_at back as it was read, so with
		// the action dropped every world is the same: no row can tell it, and none could. It is the only mutant the data flow does not have (it has no action to drop). The other
		// 52 mutants (10 drop-guard, 32 retarget, 10 flip-guard) are told from the program by some row. The data flow has 2 more, the flip-cmp of its isLate, which a rule has no
		// comparison for (not applicable, neither a kill nor a survivor).
		expect: ["drop-action order.shipped.cancel#0 keepShipment"]
	}
	expect: "gaps-cancel-app": {
		check: "gaps", program: "flows/cancel-app/cancel-app.json", exit: 0
		contains: [
			"specification mutants: 53; killed without the code (checks 1 and 3): 17; killed: 52; surviving: 1",
			"mutations that do not apply: comparison mutants (flip-cmp) cannot be made for rule guards; mutants inside a rule that writes fields cannot be made for rule actions (neither a kill nor a survivor)",
			"surviving mutants (no row kills them):\n  drop-action order.shipped.cancel#0 keepShipment\n",
			"code mutants of cancel-fixed-env-cas: 2; surviving: 0",
			"fingerprint of cancel-fixed: no divergence (360 pairs of states compared, d=2)",
			"Verdict: survivors as pinned (1 surviving, none new, none closed)",
		]
		matches: [
			// the boundary of the rule: canceled_at 1 is at the shipment hour; the rule's negation differs there, and a trace row alone (no code) tells it
			"flip-guard order.shipped.cancel#0 \\(isLate\\) +\\| trace-cancel-app-late-boundary\\n",
			"cancel-fixed-env-cas~guardTransient \\| inter-cancel-app-fixed-env-cas\\n",
			"cancel-fixed-env-cas~conditionalWrite \\| inter-cancel-app-fixed-env-cas\\n",
		]
		note: "One survivor, an equivalent mutant (above). 17 of the 52 others are killed by a spec or trace row with no code; the other 35 (every isPermanent mutant of the middle states, say) only by a replay row, first seq-cancel-app-v1. Both code flags are killed by the interleaved row of the base: guardTransient off is the planted defect, conditionalWrite off lets another writer overwrite a canceled order. 360 pairs of states with the same (world, fingerprint) were run 2 commands ahead: no difference. The data flow's gaps row has 54 mutants and 19 killed without the code: it has the 2 flip-cmp mutants of its isLate comparison, which a rule does not have, and not the drop-action of keepShipment, which it has no action for; every other mutant has the same id, the same first killing row (under its own name) and the same count."
	}
}
