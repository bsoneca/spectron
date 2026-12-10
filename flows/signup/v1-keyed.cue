// with: shared.cue
// The signup flow, rules v1, with the read that takes the highest key. The request machine, the properties and the bounds are in shared.cue.
// `flow` is the source; `lowered` is the program the kernel reads (exported to v1-keyed.json).
// v1.patch.cue changes the one read to the newest by creation time (v1.json); v2.cue is the corrected rules (v2.json).
package spectron

flow: #Flow & {
	rules: "v1"

	machines: {
		contact_check: {
			chart: {
				config: {
					initial: "new"
					states: {
						new: {
							on: start: [
								{target: "completed", guard: "skippedTrusted", actions: ["stamp", "tellConfirmed"]},
								{target: "completed", guard: "reusable", actions: ["stamp", "noteReuse", "tellConfirmed"]},
								{target: "code_sent", actions: ["stamp", "sendCode"]},
							]
							meta: ignore: ["verify"]
						}
						code_sent: {
							on: verify: [
								{target: "completed", guard: "approved", actions: ["tellConfirmed"]},
								{target: "denied", guard: "rejected", actions: ["tellDenied"]},
							]
							meta: ignore: ["start"]
						}
						completed: type: "final"
						denied: type:    "final"
					}
				}
				setup: {
					version: 1
					types: {
						// created_at: the hour the check was started; reused_from: the request whose check this one reused. Both are absent until set.
						context: {type: "object", fields: {request: #Int, contact: #Int, trusted: #Bool, created_at: #Int, reused_from: #Int}}
						input:   {type: "object", fields: {contact: #Int, trusted: #Bool}}
						view:    context
						events: {
							start:  {tier: "mecha", payload: {type: "object", fields: {}}}
							verify: {tier: "omnishell", payload: {type: "object", fields: {ok: #Bool}}}
						}
					}
					guards: {
						skippedTrusted: {reason: "not_trusted"}
						reusable:       {reason: "no_recent_check"}
						approved:       {reason: "wrong_code"}
						rejected:       {reason: "right_code"}
					}
				}
			}
			key:       "request"
			spawnedBy: "inside"
			optional: context: ["created_at", "reused_from"]
			reads: recent_completed: {
				of:     "contact_check"
				states: ["completed"]
				match: contact: "contact"
				within: {field: "created_at", hours: 24}
				newest: true
			}
			guards: {
				skippedTrusted: {spec: {field: "trusted"}, note: "the channel is trusted and skips the step"}
				reusable:       {reads: ["recent_completed"], spec: {exists: "recent_completed"}, note: "a recent completed check of the same contact exists"}
				approved:       {spec: {event: "ok"}, note: "the code typed is right"}
				rejected:       {spec: {not: {event: "ok"}}, note: "the code typed is wrong"}
			}
			actions: {
				noteReuse:     [{set: reused_from: "recent_completed.request"}]
				stamp:         [{set: created_at: "$now"}]
				sendCode:      [{effect: "send_code", payload: {request: "request", contact: "contact"}}]
				tellConfirmed: [{send: {machine: "signup", key: "request", event: "contact_ok"}}]
				tellDenied:    [{send: {machine: "signup", key: "request", event: "contact_bad"}}]
			}
		}
	}
}

lowered: #Program & (#Lower & {"flow": flow}).out
