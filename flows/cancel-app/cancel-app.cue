// with: ../cancel/shared.cue
// The order cancellation flow written as a pronto app writes its machine: the chart (the states, the events, the arrows with the guards and the action they name: flows/cancel/shared.cue,
// and the one action this file adds to the late cancel's arrow) and the rules file (rules.js), which holds the guards AND the action that writes the field. What this file adds is the overlay,
// the part pronto has no place for: what each rule reads and writes (its contract), the states an order may arrive in, the fields that may be absent, the events another writer sends, and
// the properties and bounds. The chart, the properties and the bounds are the data flow's, so the three cancel flows cannot differ in anything but how guards and writes are written.
// `flow` is the source; `lowered` is the program the kernel reads (exported to cancel-app.json).
package spectron

flow: #Flow & {
	// sha256 of the text "cancel-app" (the field is an identifier of the source text).
	ir: sha256: "41fc724001c10b15f29fe2bc6e8f5d4d9ff62fd032f5d6ea88d29e7144838255"

	name: "cancel_app"

	machines: order: {
		// the late cancel keeps the shipment's hour: the action named on its arrow
		chart: config: states: shipped: on: cancel: [{actions: ["keepShipment"]}]

		rules: "flows/cancel-app/rules.js"
		guards: {
			isPermanent: {rule: "isPermanent", uses: event: ["permanent"], note: "the cancel is a permanent one"}
			isLate: {rule: "isLate", uses: {fields: ["shipped_at"], event: ["canceled_at"]}, note: "the cancel's instant is known and not before the shipment's (an absent instant or shipment: no)"}
		}
		reducers: keepShipment: {rule: "keepShipment", uses: fields: ["shipped_at"], writes: ["shipped_at"]}
	}
}

lowered: #Program & (#Lower & {"flow": flow}).out
