// The guard forms: what to compare, and the one row, the oracle's.
package spectron

check: #Check & {
	flow: "guards"
	spec: "guards.json"
	replay: {depth: 1, interleave: {prefix: 1, suffix: 1}}
	expect: {
		"oracle-guards": {
			check: "oracle", program: "flows/guards/guards.json", exit: 0
			contains: [
				"program guards, rules v1; pronto v1.37.1 (mecha-reducer compiler, mecha-runtime), omnishell v0.53.0 (statechart, SES)",
				"  compared: 9216 single-instance commits (kernel: 2664 applied, 6552 refused)",
				"  questions: 9216 derived from the bounds, each answered once by the table",
				"  agree: 9216; differ: 0",
				"  tier: 1 of 1 events refused by pronto's runtime when sent by the other tier",
				"  pronto's refusals: combo 360, eq 480, ge 432, gt 528, illegal_event 2304, le 336, lt 432, ne 384, no_alternative 720, notOne 288, since 288",
				"  not comparable: 0 (state, event) pairs",
				"Verdict: AGREE (9216 of 9216)",
			]
			note: "Every guard form (`field`, `event`, `not`, `all`, `anyOf`, `cmp` with each of `<` `<=` `==` `!=` `>=` `>`), a literal and the clock as operands, an absent operand on either side, a guard on a value that is not the kind it reads, set steps that read back a field set just before, and ordered alternatives with and without a closing unguarded one."
		}
	}
}
