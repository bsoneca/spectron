// with: ../cancel/shared.cue
// The order cancellation flow with its two guards written as rules (rules.js) instead of data: the chart, the properties and the bounds are the data flow's
// (flows/cancel/shared.cue), so the two cannot differ in anything but how the guards are written (the late cancel's action stays data).
// `flow` is the source; `lowered` is the program the kernel reads (exported to cancel-rules.json).
package spectron

flow: #Flow & {
	// sha256 of the text "cancel-rules" (the field is an identifier of the source text).
	ir: sha256: "3990b5037e5aecefa791835d3795a82381bf1fcf9b19833e5c8b46d2d6a4181b"

	name: "cancel_rules"

	machines: order: {
		rules: "flows/cancel-rules/rules.js"
		guards: {
			// no `spec`: the rule of the same name in rules.js
			isPermanent: {note: "the cancel is a permanent one"}
			isLate: {note: "the cancel's instant is known and not before the shipment's (an absent instant or shipment: no)"}
		}
		// the late cancel records its instant, as data
		actions: recordLate: [{set: canceled_late_at: "$event.canceled_at"}]
	}
}

lowered: #Program & (#Lower & {"flow": flow}).out
