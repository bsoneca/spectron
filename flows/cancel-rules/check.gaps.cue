// Cancel with rules: the self-check by mutation (`gaps`). Same package and shape as check.cue; run.sh loads every check*.cue of the flow together.
package spectron

check: {
	gaps: {
		program: "flows/cancel-rules/cancel-rules.json"
		code: base: "cancel-fixed-env-cas"
		fingerprint: {adapter: "cancel-fixed", depth: 2}
		// survivors: none. Every one of the 52 mutants (10 drop-guard, 32 retarget, 10 flip-guard) is told from the program by some row. The data flow has 2 more, the flip-cmp
		// of its isLate, which a rule has no comparison for (not applicable, neither a kill nor a survivor).
		expect: []
	}
	expect: "gaps-cancel-rules": {
		check: "gaps", program: "flows/cancel-rules/cancel-rules.json", exit: 0
		contains: [
			"specification mutants: 52; killed without the code (checks 1 and 3): 17; killed: 52; surviving: 0",
			"mutations that do not apply (no mutant, so neither a kill nor a survivor): flip-cmp isPermanent: not applicable: rules guard; flip-cmp isLate: not applicable: rules guard",
			"surviving mutants (no row kills them): none",
			"code mutants of cancel-fixed-env-cas: 2; surviving: 0",
			"fingerprint of cancel-fixed: no divergence (360 pairs of states compared, d=2)",
			"Verdict: survivors as pinned (0 surviving, none new, none closed)",
		]
		matches: [
			// the boundary of the rule: canceled_at 1 is at the shipment hour; the rule's negation differs there, and a trace row alone (no code) tells it
			"flip-guard order.shipped.cancel#0 \\(isLate\\) +\\| trace-cancel-rules-late-boundary\\n",
			"cancel-fixed-env-cas~guardTransient \\| inter-cancel-rules-fixed-env-cas\\n",
			"cancel-fixed-env-cas~conditionalWrite \\| inter-cancel-rules-fixed-env-cas\\n",
		]
		note: "No survivor. 17 of the 52 are killed by a spec or trace row with no code; the other 35 (every isPermanent mutant of the middle states, say) only by a replay row, first seq-cancel-rules-v1. Both code flags are killed by the interleaved row of the base: guardTransient off is the planted defect, conditionalWrite off lets another writer overwrite a canceled order. 360 pairs of states with the same (world, fingerprint) were run 2 commands ahead: no difference. The data flow's gaps row has 54 mutants and 19 killed without the code: the two more are the flip-cmp of its isLate comparison, which a rule does not have; every other mutant has the same id, the same first killing row (under its own name) and the same count."
	}
}
