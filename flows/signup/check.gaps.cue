// Signup: the self-check by mutation (`gaps`). Same package and shape as check.cue; run.sh loads every check*.cue of the flow together.
package spectron

check: {
	gaps: {
		program: "flows/signup/v2.json"
		// two requests and six commands: the gap bounds (the rows' own bounds are three requests and the fixpoint, minutes of work for 13 mutants)
		instances: 2
		depth:     6
		code: base: "signup-fixed2"
		fingerprint: {adapter: "signup-fixed2", depth: 2, pairs: 200}
		// survivors, each with its reason:
		//  - drop-guard contact_check.code_sent.verify#1 (rejected): EQUIVALENT. The two arrows of `verify` are `approved` (the typed code is right) then
		//    `rejected` (not right), tried in order: dropping the second's guard changes nothing, because whatever `approved` refuses `rejected` accepts.
		expect: ["drop-guard contact_check.code_sent.verify#1 (rejected)"]
	}
	expect: "gaps-signup": {
		check: "gaps", program: "flows/signup/v2.json", exit: 0
		contains: [
			"specification mutants: 13; killed without the code (checks 1 and 3): 12; killed: 12; surviving: 1",
			"surviving mutants (no row kills them):\n  drop-guard contact_check.code_sent.verify#1 (rejected)\n",
			"code mutants of signup-fixed2: 5; surviving: 0",
			"fingerprint of signup-fixed2: no divergence (200 pairs of states compared, d=2)",
			"Verdict: survivors as pinned (1 surviving, none new, none closed)",
		]
		matches: [
			"flip-guard contact_check.code_sent.verify#1 \\(rejected\\) +\\| trace-signup-denied-v2\n",
			"signup-fixed2~skipTrusted \\| seq-signup-fixed2\\n",
			"signup-fixed2~reuse \\| seq-signup-fixed2\\n",
			"signup-fixed2~claimBeforeSend \\| inter-signup-fixed2\\n",
			"signup-fixed2~verdictByReference \\| inter-signup-fixed2\\n",
			"signup-fixed2~compensateFailedSend \\| fault-signup-fixed2\\n",
		]
		note: "A change in `(N worlds searched)` does not count as a kill, so no snapshot row kills `flip-guard verify#1 (rejected)`; the sequential replay and `trace-signup-denied-v2` (a wrong code denies the check) do. 12 of the 13 mutants are killed by spec and trace rows with no code; one survives, equivalent: `approved` and `rejected` are complements tried in order, so the second needs no guard. All five flags of the code are killed, one per row kind: skipTrusted and reuse by the sequential row, claimBeforeSend and verdictByReference by the interleaved row, compensateFailedSend by the fault row."
	}
}
