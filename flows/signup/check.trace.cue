// Signup: the trace check's snapshot rows (`covers: snapshot`: each row once, no history).
// Same package and shape as check.cue; run.sh loads every check*.cue of the flow together.
package spectron

check: expect: {
	"trace-signup-snapshot-reuse": {
		check: "trace", trace: "flows/signup/traces/snapshot-reuse.jsonl", program: "flows/signup/v1.json", exit: 0
		contains: ["Verdict: reachable: a world the specification reaches shows these rows (witness: 6 commands)"]
	}
	"trace-signup-snapshot-reuse-v2": {
		check: "trace", trace: "flows/signup/traces/snapshot-reuse.jsonl", program: "flows/signup/v2.json", exit: 1
		contains: ["Verdict: VIOLATION: no world the specification reaches within the bounds shows these rows", "no reached world shows: contact_check/2 completed"]
	}
	"trace-signup-snapshot-stale": {
		check: "trace", trace: "flows/signup/traces/snapshot-stale.jsonl", program: "flows/signup/v1.json", exit: 1
		contains: ["Verdict: VIOLATION: no world the specification reaches within the bounds shows these rows", "every row is shown by some reached world, but no reached world shows them all together"]
		note: "contact_check/2 completed with created_at 40 and reused_from 1 over a check created at 0: the 40-hour reuse is outside what the specification reaches. The second line is the reason: each row is shown by some reached world, so the violation is not a row the search never reached (not a pruning artefact of one row)."
	}
	"trace-signup-denied-v2": {
		check: "trace", trace: "flows/signup/traces/denied.jsonl", program: "flows/signup/v2.json", exit: 0
		contains: ["Verdict: no violation (3 steps: 3 allowed"]
		note: "A wrong code (verify ok=false) denies the check and refuses the request. It closes a gap that `gaps` otherwise reports: no row without the code told `flip-guard contact_check.code_sent.verify#1 (rejected)` from the program, only the sequential replay did."
	}
}
