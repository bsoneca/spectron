// The replay's reach for the cancel flow with rules: other writers (env) that read, then write, so they can be parked and can preempt. Same package
// and shape as check.cue; run.sh exports check*.cue together.
package spectron

check: #Check & {
	// The conditional writer of cancel-fixed-env-cas gives up when the row changed after it read it (a lost race): declared for every env arrow it writes.
	// What this does NOT check: whether that writer retries or reports the loss; here a lost write counts as "did not run".
	aborts: ["to_awaiting_payment", "to_payment_started", "to_payment_received", "to_payment_settled", "to_confirmed", "to_shipped", "to_error"]
	expect: {
		"inter-cancel-rules-fixed-env-rw": {
			check: "inter", adapter: "cancel-fixed-env-rw", program: "flows/cancel-rules/cancel-rules.json", all: true, exit: 1
			contains: ["Verdict: DIFFERS (interleaved)"]
			matches: ["x cancel_final: order/1 left canceled for shipped", "x order/1.state: specification canceled_after_shipment, code shipped"]
			note: "the cancel itself is the corrected one, but another writer that reads confirmed, is preempted by a cancel, then writes shipped over the canceled order breaks cancel_final. Whether the other writers write conditionally decides it: inter-cancel-rules-fixed-env-cas is the same writer with a conditional write."
		}
		"inter-cancel-rules-fixed-env-cas": {
			check: "inter", adapter: "cancel-fixed-env-cas", program: "flows/cancel-rules/cancel-rules.json", exit: 0
			contains: ["Verdict: CONFORMS", "product states visited: 27 in the prefix search + 26 in suffixes; commands replayed: 1014; pairs run: 5850, as 8100 pair x point runs (none pruned); A steps with no outside call: 24"]
			note: "The same writer with a conditional write. A write that finds the row changed is the writer's give-up (the adapter maps it to aborted, as the cancel's LOST_RACE), declared in `aborts` above (without the declaration an aborted env command is a difference), so it counts as 'did not run'. It does not check whether that writer retries or reports the loss. Mapped to refused instead, it did not conform (the specification would have applied the arrow after the other writer): a lost race is not a specified outcome."
		}
	}
}
