// The replay's reach for the signup flow: the outside call that may fail, the event the outside world sends only in answer to an effect,
// and the rows they add. Same package and shape as check.cue; run.sh exports check*.cue together.
package spectron

check: #Check & {
	// The code is sent by VerificationPort.dispatchCode: when it fails before it reaches the provider, the same command must be
	// able to run again from where the failure left the world (nothing was sent, so the retry has to send); and when its answer is
	// lost after the provider sent the code, the retry must not send a second one; and when it times out and the provider sends the code after the
	// code gave up, the retry must not send a second one either.
	faults: "VerificationPort.dispatchCode": {after: "retryable", lost: "retryable", late: "retryable"}
	// The provider sends a verdict only for a code it sent: `verify` answers `send_code`.
	reactions: [{effect: "send_code", event: "verify"}]
	// check_contact gives up when its claim of the request collides with another's (the adapter maps the duplicate key to aborted): a lost race, not a crash; the command did not run.
	aborts: ["check_contact"]
	expect: {
		"inter-signup-fixed2": {
			check: "inter", adapter: "signup-fixed2", program: "flows/signup/v2.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 187 in the prefix search + 23064 in suffixes; commands replayed: 74759; pairs run: 2824, as 10052 pair x point runs (none pruned); A steps with no outside call: 492; reaction pairs: 664, as 664 runs"]
			note: "signup-fixed2 looks the check up by its request (the verdict between the send and the attach is kept) and takes back a claim whose send failed."
		}
		"seq-signup-fixed2": {
			check: "seq", adapter: "signup-fixed2", program: "flows/signup/v2.json", args: ["--depth", "8"], exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 68295; commands replayed: 237039"]
			note: "depth 8, not the fixpoint: the full run is as slow as seq-signup-fixed (16 s); the code differs from signup-fixed only in the verdict lookup and the compensation, which a shorter bound reaches as well as a longer one."
		}
		"fault-signup-v1-keytie": {
			check: "fault", adapter: "signup-v1-keytie", program: "flows/signup/v1.json", exit: 1
			contains: ["Verdict: DIFFERS (fault)", "(VerificationPort.dispatchCode) took effect, and its answer was lost (injected)", "Difference: outbox contact_check/1 send_code: specification 1, code 2"]
			note: "The v1 code sends before it saves, so a send that fails leaves nothing behind and the retry sends: safe when the send fails, not when its answer is lost (the code was sent, nothing was saved, and the retry sends a second)."
		}
		"fault-signup-fixed": {
			check: "fault", adapter: "signup-fixed", program: "flows/signup/v2.json", exit: 1
			contains: ["Verdict: DIFFERS (fault)", "(VerificationPort.dispatchCode) failed before it reached the outside (injected)", "retry reply: refused (the request already has a check)", "Difference: outbox contact_check/1 send_code: specification 1, code 0 (and 1 more)"]
			note: "the claim is saved before the send and nothing takes it back, so a failed send leaves a pending check with no code, and the retry finds it and sends nothing."
		}
		"fault-signup-fixed2": {
			check: "fault", adapter: "signup-fixed2", program: "flows/signup/v2.json", exit: 1
			contains: ["Verdict: DIFFERS (fault)", "(VerificationPort.dispatchCode) took effect, and its answer was lost (injected)", "must hold after (check.cue faults): lost: retryable", "retry reply: applied", "Difference: outbox contact_check/1 send_code: specification 1, code 2"]
			note: "signup-fixed2 takes back the claim of a send that failed, so after a lost answer (the provider sent the code) the retry claims again and sends a second one; a failure before the call alone passes it."
		}
		"fault-signup-lookup": {
			check: "fault", adapter: "signup-lookup", program: "flows/signup/v2.json", exit: 1
			contains: ["Verdict: DIFFERS (fault)", "(VerificationPort.dispatchCode) timed out before it took effect, and took effect after the command (injected)", "must hold after (check.cue faults): late: retryable", "retry reply: applied", "Difference: outbox contact_check/1 send_code: specification 1, code 2"]
			note: "signup-lookup asks the provider after a failed send and keeps a code already sent (a lost answer passes), but a send still in flight is not found: the claim is taken back, the code lands after, and the retry sends a second one."
		}
		"fault-signup-fixed3": {
			check: "fault", adapter: "signup-fixed3", program: "flows/signup/v2.json", exit: 0
			contains: ["Verdict: CONFORMS", "COUNTS3"]
			note: "signup-fixed3 sends with the request as an idempotency key: the provider does not send twice for one key, so the retry after a lost answer, or after a send that lands late, leaves the code sent once."
		}
	}
}
