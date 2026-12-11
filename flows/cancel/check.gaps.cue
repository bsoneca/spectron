// Cancel: the self-check by mutation (`gaps`). Same package and shape as check.cue; run.sh loads every check*.cue of the flow together.
package spectron

check: {
	gaps: {
		program: "flows/cancel/cancel.json"
		// the suspend rows run the same code behind another door (the same counts as their plain twins): slow, nothing more to learn
		skip: ["seq-cancel-fixed-suspend", "inter-cancel-fixed-suspend"]
		code: base: "cancel-fixed-env-cas"
		fingerprint: {adapter: "cancel-fixed", depth: 2}
		// survivors: none. Every one of the 55 mutants (10 drop-guard, 1 drop-action, 32 retarget, 10 flip-guard, 2 flip-cmp) is told from the program by some row.
		expect: []
	}
	expect: "gaps-cancel": {
		check: "gaps", program: "flows/cancel/cancel.json", exit: 0
		contains: [
			"specification mutants: 55; killed without the code (checks 1 and 3): 20; killed: 55; surviving: 0",
			"surviving mutants (no row kills them): none",
			"code mutants of cancel-fixed-env-cas: 2; surviving: 0",
			"fingerprint of cancel-fixed: no divergence (388 pairs of states compared, d=2)",
			"Verdict: survivors as pinned (0 surviving, none new, none closed)",
		]
		matches: [
			// the boundary of the comparison: canceled_at 1 is at the shipment hour, so `>=` and `>` differ there; a trace row alone (no code) tells them apart
			"flip-cmp isLate >= -> > +\\| trace-cancel-late-boundary\\n",
			"cancel-fixed-env-cas~guardTransient \\| inter-cancel-fixed-env-cas\\n",
			"cancel-fixed-env-cas~conditionalWrite \\| inter-cancel-fixed-env-cas\\n",
		]
		note: "No survivor. 20 of the 55 are killed by a spec or trace row with no code; the other 35 (every isPermanent mutant of the middle states, say) only by a replay row, first seq-cancel-v1. Both code flags are killed by the interleaved row of the base: guardTransient off is the planted defect, conditionalWrite off lets another writer overwrite a canceled order. 388 pairs of states with the same (world, fingerprint) were run 2 commands ahead: no difference."
	}
}
