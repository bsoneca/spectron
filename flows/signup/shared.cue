// What the rule sets of the signup flow have in common: the request machine, the properties and the bounds.
// Each source names this file in its `// with:` line, and `flow` here is unified with the source's own.
package spectron

flow: {
	// sha256 of the text "signup" (the field is an identifier of the source text).
	ir: sha256: "7c8718bdc78be44bf7f3e5554152c20e99216dcb93ac9aefb8857fd7f9d02102"

	name: "signup"

	machines: {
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
