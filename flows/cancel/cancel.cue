// with: shared.cue
// The order cancellation flow: one machine, a pronto chart plus spectron's overlay. The chart, the properties and the bounds are in shared.cue; the guards and the action here are data.
// `flow` is the source; `lowered` is the program the kernel reads (exported to cancel.json).
package spectron

flow: #Flow & {
	// sha256 of the text "cancel" (the field is an identifier of the source text).
	ir: sha256: "2374d91794b79f4fb4ec9587d2cf00aecc4f9953fab3ed1dd12ab147a0b721f9"

	name: "cancel"

	machines: order: {
		guards: {
			isPermanent: {spec: {event: "permanent"}, note: "the cancel is a permanent one"}
			isLate:      {spec: {cmp: [">=", "$event.canceled_at", "shipped_at"]}, note: "the cancel's instant is known and not before the shipment's (an absent instant or shipment: no)"}
		}
		// the late cancel records its instant
		actions: recordLate: [{set: canceled_late_at: "$event.canceled_at"}]
	}
}

lowered: #Program & (#Lower & {"flow": flow}).out
