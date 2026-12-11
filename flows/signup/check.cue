// Signup contact check: what to compare, the replay bounds, and the rows of the verdict table.
// Every field of both machines is compared (each is named by a read, guard, action or property, so the tool would refuse an exclusion), as the
// adapter shows it: `created_at` is the logical hour of the save as the adapter's repository records it, `trusted` of a check comes from its request,
// `contact` from the row itself, and `signup` is derived from its check (the service never writes it).
package spectron

check: #Check & {
	flow: "signup"
	spec: "v1.json"
	// The program's bounds (3 instances, contacts [7, 8], clock [0, 20, 40]) are the program's, run to a fixpoint (depth 99 is never reached).
	replay: {depth: 99, interleave: {prefix: 3, suffix: 2}}
	expect: {
		"spec-signup-v1": {
			check: "spec", program: "flows/signup/v1.json", exit: 1
			contains: ["  one_code: HOLDS", "  no_dropped_triggers: HOLDS"]
			matches: ["contact_proven: VIOLATED\\n[^\\n]*\\n +shortest ledger: 4 commands", "proof_fresh: VIOLATED\\n[^\\n]*\\n +shortest ledger: 9 commands", "one_code: HOLDS"]
		}
		"spec-signup-v2": {
			check: "spec", program: "flows/signup/v2.json", exit: 0
			contains: ["  contact_proven: HOLDS", "  proof_fresh: HOLDS", "  one_code: HOLDS", "  no_dropped_triggers: HOLDS"]
		}
		"seq-signup-v1-keyed": {
			check: "seq", adapter: "signup-v1", program: "flows/signup/v1-keyed.json", exit: 1
			contains: ["shortest sequence: 6 commands", "Difference: contact_check/2.reused_from: specification 3, code 1", "  3. create signup/3 {contact=7, trusted=true}"]
			note:   "The difference is reused_from and 3 requests but the shortest sequence is a tie at one hour (code: the later saved, spec: the higher key), not a difference of read order; see seq-signup-v1."
		}
		"seq-signup-v1": {
			check: "seq", adapter: "signup-v1", program: "flows/signup/v1.json", exit: 1
			contains: ["shortest sequence: 6 commands", "Difference: contact_check/2.reused_from: specification 3, code 1", "contact=7, created_at=0, request=1, reused_from=3"]
			note:   "orderBy created_at settles ties by key descending; the stand-in settles them by the later save. Two checks of one contact completed at the same logical hour (the skipped one, then a reuse of it) make the third request reuse a different check. The order among equal creation times is the database's, so the adapter signup-v1-keytie (same code, equal times ordered by key) is checked by seq-signup-v1-keytie: it conforms."
		}
		"seq-signup-v1-keytie-keyed": {
			check: "seq", adapter: "signup-v1-keytie", program: "flows/signup/v1-keyed.json", exit: 1
			contains: ["shortest sequence: 7 commands", "Difference: contact_check/2.reused_from: specification 3, code 1", "  5. advance the clock to 20"]
			note: "The same code on a database that orders equal created_at by request key: the keyed program's read (highest key, not newest) differs by read order at 7 commands."
		}
		"seq-signup-v1-keytie": {
			check: "seq", adapter: "signup-v1-keytie", program: "flows/signup/v1.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 61685; commands replayed: 542515"]
			note: "The tie among equal creation times is the database's (unspecified in SQL): with it ordered by request key, as the program's orderBy says, the v1 code conforms at full bounds."
		}
		"inter-signup-v1": {
			check: "inter", adapter: "signup-v1", program: "flows/signup/v1.json", exit: 1
			contains: ["Difference: outbox contact_check/1 send_code: specification 1, code 2", "outbox contact_check/1 send_code {contact=7, request=1} x2", "A was parked before its 3rd outside call (ContactCheckRepository.findLatestByContactAndStatusSince)", "code replies: A aborted (DuplicateKeyException"]
		}
		"seq-signup-v1-v2": {
			check: "seq", adapter: "signup-v1", program: "flows/signup/v2.json", exit: 1
			contains: ["shortest sequence: 2 commands", "  1. create signup/1 {contact=7, trusted=true}", "Difference: contact_check/1.state: specification code_sent, code completed"]
		}
		"seq-signup-fixed": {
			check: "seq", adapter: "signup-fixed", program: "flows/signup/v2.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 197319; commands replayed: 1777647"]
		}
		"inter-signup-fixed": {
			check: "inter", adapter: "signup-fixed", program: "flows/signup/v2.json", exit: 1
			contains: ["Verdict: DIFFERS (interleaved)", "B: send contact_check/1 verify {ok=false}", "B answers A's effect send_code", "A was parked before its 5th outside call (ContactCheckRepository.linkCodeReference)", "serial order A;B predicts: A applied, B applied", "Difference: B: specification applied, code refused (no pending verification) (and 2 more)"]
			matches: ["! contact_check/1 denied [^\\n]*\\| contact_check/1 code_sent"]
			note:   "the corrected stand-in saves the claim, sends the code, then attaches the verification id. A verdict that arrives between the send and the attach finds no check (it is looked up by verification id), so the check stays pending for ever. The regular pairs cannot show it (the verify is not enabled before the check exists); the reaction pair does (flows/signup/check.replay.cue declares that verify answers send_code). signup-fixed2 conforms."
		}
		"trace-signup-good": {
			check: "trace", trace: "flows/signup/traces/good.jsonl", program: "flows/signup/v1.json", exit: 0
			contains: ["Verdict: no violation (4 steps: 4 allowed"]
		}
		"trace-signup-reuse-chain": {
			check: "trace", trace: "flows/signup/traces/reuse-chain.jsonl", program: "flows/signup/v1.json", exit: 1
			contains: ["Verdict: PROPERTY BROKEN at step 7 (proof_fresh)", "40h old, limit 24h"]
			note: "Every step is allowed by the v1 rules, but the last one (request 3 confirmed at hour 40 on a code typed at hour 0, through the reuse chain) breaks proof_fresh in every consistent world."
		}
		"trace-signup-reuse-chain-v2": {
			check: "trace", trace: "flows/signup/traces/reuse-chain.jsonl", program: "flows/signup/v2.json", exit: 1
			contains: ["Verdict: VIOLATION at step 6 "]
		}
		"oracle-signup-v2": {
			check: "oracle", program: "flows/signup/v2.json", exit: 0
			contains: [
				"program signup, rules v2; pronto v1.37.1 (mecha-reducer compiler, mecha-runtime), omnishell v0.53.0 (statechart, SES)",
				"  compared: 44 single-instance commits (kernel: 8 applied, 36 refused)",
				"  questions: 44 derived from the bounds, each answered once by the table",
				"  tier: 3 of 3 events refused by pronto's runtime when sent by the other tier",
				"    signup.opened on check_contact: spawn+send",
				"  compared: 1080 single-instance commits (kernel: 108 applied, 972 refused)",
				"  questions: 1080 derived from the bounds, each answered once by the table",
				"  tier: 2 of 2 events refused by pronto's runtime when sent by the other tier",
				"    contact_check.code_sent on verify: send",
				"Totals: 1124 single-instance commits compared, 1124 agree, 0 differ; 2 (state, event) pairs not comparable",
				"Verdict: AGREE (1124 of 1124)",
			]
			note: "On a second translation of the program that spectron generates, run in pronto's runtime. The arrows that are one instance's alone: the request's contact_ok and contact_bad, and the check's start (it stamps the hour, and sends the code out, which is not compared). check_contact (spawn and send) and verify (it tells the request) are not comparable: pronto's runtime steps one instance."
		}
	}
}
