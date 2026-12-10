// with: shared.cue
// The signup flow, rules v2 (the corrected ones): a trusted channel no longer skips the check and a completed check is never reused, so there is no read.
// The request machine, the properties and the bounds are in shared.cue. `flow` is the source; `lowered` is the program the kernel reads (exported to v2.json).
package spectron

flow: #Flow & {
	rules: "v2"

	machines: {
		contact_check: {
			chart: {
				config: {
					initial: "new"
					states: {
						new: {
							on: start:    [{target: "code_sent", actions: ["stamp", "sendCode"]}]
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
						approved: {reason: "wrong_code"}
						rejected: {reason: "right_code"}
					}
				}
			}
			key:       "request"
			spawnedBy: "inside"
			optional: context: ["created_at", "reused_from"]
			guards: {
				approved: {spec: {event: "ok"}, note: "the code typed is right"}
				rejected: {spec: {not: {event: "ok"}}, note: "the code typed is wrong"}
			}
			actions: {
				stamp:         [{set: created_at: "$now"}]
				sendCode:      [{effect: "send_code", payload: {request: "request", contact: "contact"}}]
				tellConfirmed: [{send: {machine: "signup", key: "request", event: "contact_ok"}}]
				tellDenied:    [{send: {machine: "signup", key: "request", event: "contact_bad"}}]
			}
		}
	}
}

lowered: #Program & (#Lower & {"flow": flow}).out
