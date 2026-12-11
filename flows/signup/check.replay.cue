// The replay's reach for the signup flow: the outside call that may fail, the event the outside world sends only in answer to an effect,
// and the rows they add. Same package and shape as check.cue; run.sh exports check*.cue together.
package spectron

check: #Check & {
	// The code is sent by VerificationPort.dispatchCode: when it fails before it reaches the provider, the same command must be
	// able to run again from where the failure left the world (nothing was sent, so the retry has to send).
	faults: "VerificationPort.dispatchCode": after: "retryable"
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
			check: "fault", adapter: "signup-v1-keytie", program: "flows/signup/v1.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 183; commands replayed: 413; faults injected: 162; retries: 162"]
			note: "The v1 code sends before it saves, so a send that fails leaves nothing behind and the retry sends: safe under a failure, though it has other defects."
		}
		"fault-signup-fixed": {
			check: "fault", adapter: "signup-fixed", program: "flows/signup/v2.json", exit: 1
			contains: ["Verdict: DIFFERS (fault)", "(VerificationPort.dispatchCode) failed before it reached the outside (injected)", "retry reply: refused (the request already has a check)", "Difference: outbox contact_check/1 send_code: specification 1, code 0 (and 1 more)"]
			note: "the claim is saved before the send and nothing takes it back, so a failed send leaves a pending check with no code, and the retry finds it and sends nothing."
		}
		"fault-signup-fixed2": {
			check: "fault", adapter: "signup-fixed2", program: "flows/signup/v2.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 187; commands replayed: 583; faults injected: 332; retries: 332"]
		}
	}
}
