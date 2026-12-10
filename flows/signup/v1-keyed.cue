// The signup flow, rules v1, with the read that takes the highest key: two machines, a pronto chart each plus spectron's overlay.
// `flow` is the source; `lowered` is the program the kernel reads (exported to v1-keyed.json).
// v1.patch.cue changes the one read to the newest by creation time (v1.json); v2.cue is the corrected rules (v2.json).
package spectron

flow: #Flow & {
	// sha256 of the text "signup" (the field is an identifier of the source text).
	ir: sha256: "7c8718bdc78be44bf7f3e5554152c20e99216dcb93ac9aefb8857fd7f9d02102"

	name:  "signup"
	rules: "v1"

	machines: {
		// A signup request: it opens a contact check and waits for its verdict.
		signup: {
			chart: {
				config: {
					initial: "opened"
					states: {
						opened: {
							on: check_contact: [{target: "checking", actions: ["startCheck"]}]
							meta: ignore:      ["contact_ok", "contact_bad"]
						}
						checking: {
							on: {
								contact_ok:  [{target: "confirmed"}]
								contact_bad: [{target: "refused"}]
							}
							meta: ignore: ["check_contact"]
						}
						confirmed: type: "final"
						refused: type:   "final"
					}
				}
				setup: {
					version: 1
					types: {
						context: {type: "object", fields: {id: #Int, contact: #Int, trusted: #Bool}}
						input:   {type: "object", fields: {contact: #Int, trusted: #Bool}}
						view:    context
						events: {
							check_contact: {tier: "omnishell", payload: {type: "object", fields: {}}}
							contact_ok:    {tier: "mecha", payload: {type: "object", fields: {}}}
							contact_bad:   {tier: "mecha", payload: {type: "object", fields: {}}}
						}
					}
				}
			}
			key:       "id"
			spawnedBy: "outside"
			actions: startCheck: [
				{spawn: {machine: "contact_check", key: "id", input: {contact: "contact", trusted: "trusted"}}},
				{send: {machine: "contact_check", key: "id", event: "start"}},
			]
		}

		// The check of one contact: a code is sent, a verdict comes back, and the request is told.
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

	properties: {
		contact_proven: {
			every:    {machine: "signup", state: "confirmed", where: {not: {field: "trusted"}}}
			note:     "A signup from a channel that is not trusted is confirmed only on a code typed and accepted for that contact."
			tracesTo: {machine: "contact_check", event: "verify", guard: "approved", same: "contact"}
		}
		proof_fresh: {
			every: {machine: "signup", state: "confirmed", where: {not: {field: "trusted"}}}
			fresh: {machine: "contact_check", event: "verify", guard: "approved", same: "contact", withinHours: 24}
			note:  "That code was typed less than 24 hours before the request was confirmed."
		}
		one_code: {
			effect:  "send_code"
			machine: "contact_check"
			max:     1
			note:    "One request sends at most one code."
		}
	}

	bounds: {
		instances: 3
		contacts:  [7, 8]
		clock:     [0, 20, 40]
	}
}

lowered: #Program & (#Lower & {"flow": flow}).out
