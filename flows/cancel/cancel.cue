// The order cancellation flow: one machine, a pronto chart plus spectron's overlay.
// `flow` is the source; `lowered` is the program the kernel reads (exported to cancel.json).
package spectron

flow: #Flow & {
	// sha256 of the text "cancel" (the field is an identifier of the source text).
	ir: sha256: "2374d91794b79f4fb4ec9587d2cf00aecc4f9953fab3ed1dd12ab147a0b721f9"

	name:  "cancel"
	rules: "v1"

	// An order reaches the flow in any of its 12 statuses; the flow only ever sees the cancel.
	// canceled and canceled_after_shipment accept (and refuse) a cancel instead of being
	// `final`, so the replay can still send one to them.
	coverage: order: "partial"

	machines: order: {
		chart: {
			config: {
				initial: "pending"
				states: {
					// cancel: permanent -> canceled, else -> canceling
					for s in ["pending", "awaiting_payment", "payment_started", "payment_received", "payment_settled", "confirmed"] {
						(s): on: cancel: [{target: "canceled", guard: "isPermanent"}, {target: "canceling"}]
					}

					// cancel: permanent -> canceled, else refused
					for s in ["canceling", "error", "failed"] {
						(s): on: cancel: [{target: "canceled", guard: "isPermanent"}]
					}

					// cancel: late -> canceled_after_shipment, else refused
					shipped: on: cancel:                   [{target: "canceled_after_shipment", guard: "isLate"}]
					canceled: meta: ignore:                ["cancel"]
					canceled_after_shipment: meta: ignore: ["cancel"]

					// Env arrows: the rest of the order's life, outside the flow (assumptions about the
					// writers that are not the cancel). Each is an event of the env tier (see `env`).
					pending: on: to_awaiting_payment:         [{target: "awaiting_payment"}]
					awaiting_payment: on: to_payment_started: [{target: "payment_started"}]
					payment_started: on: to_payment_received: [{target: "payment_received"}]
					payment_received: on: to_payment_settled: [{target: "payment_settled"}]
					payment_settled: on: to_confirmed:        [{target: "confirmed"}]
					confirmed: on: to_shipped:                [{target: "shipped"}]
					for s in ["pending", "awaiting_payment", "payment_started", "payment_received", "payment_settled", "confirmed", "shipped"] {
						(s): on: to_error: [{target: "error"}]
					}
				}
			}
			setup: {
				version: 1
				types: {
					// shipped_at: the hour the order was shipped, when it was (an order reaches the flow with or without one); the code reads it from the order.
					context: {type: "object", fields: {id: #Int, shipped_at: #Int}}
					input:   {type: "object", fields: {shipped_at: #Int}}
					view:    context
					events: {
						cancel: {tier: "omnishell", payload: {type: "object", fields: {permanent: #Bool, canceled_at: #Int}}}
						for e in ["to_awaiting_payment", "to_payment_started", "to_payment_received", "to_payment_settled", "to_confirmed", "to_shipped", "to_error"] {
							(e): {tier: "mecha", payload: {type: "object", fields: {}}}
						}
					}
				}
				guards: {
					isPermanent: {reads: ["permanent"], reason: "not_permanent"}
					isLate:      {reads: ["canceled_at"], reason: "not_late"}
				}
			}
		}

		key:       "id"
		spawnedBy: "outside"
		// An order reaches the flow in any of its 12 statuses.
		startIn: ["pending", "awaiting_payment", "payment_started", "payment_received", "payment_settled", "confirmed", "shipped", "canceling", "canceled", "canceled_after_shipment", "error", "failed"]
		// shipped_at and canceled_at may be absent.
		optional: {context: ["shipped_at"], payload: cancel: ["canceled_at"]}
		env:      ["to_awaiting_payment", "to_payment_started", "to_payment_received", "to_payment_settled", "to_confirmed", "to_shipped", "to_error"]
		guards: {
			isPermanent: {spec: {event: "permanent"}, note: "the cancel is a permanent one"}
			isLate:      {spec: {cmp: [">=", "$event.canceled_at", "shipped_at"]}, note: "the cancel's instant is known and not before the shipment's (an absent instant or shipment: no)"}
		}
	}

	properties: cancel_final: {
		stays: {machine: "order", states: ["canceled", "canceled_after_shipment"]}
		note:  "A canceled order stays canceled: no command, outside or env, moves it out."
	}

	bounds: {
		instances: 1
		contacts:  []
		clock:     [0]
		// shipped_at 1 is the boundary: canceled_at 1 is at it (late), 0 before it, 2 after it. Without the 1, `>=` and `>` could not be told apart.
		values: {shipped_at: [1], canceled_at: [0, 1, 2]}
	}
}

lowered: (#Lower & {"flow": flow}).out
