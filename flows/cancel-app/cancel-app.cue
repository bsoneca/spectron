// with: ../cancel/shared.cue
// The order cancellation flow written as a pronto app writes its machine: the chart (the states, the events, the arrows with the guards and the action they name, and the contract of
// each guard and action: flows/cancel/shared.cue, and below the contract of the one action this flow writes as a rule) and the rules file (rules.js), which holds the guards AND the action that
// writes the field, each named like the guard or action it decides. What this file adds is the overlay, the part pronto has no place for: which guards and actions are rules, the states an
// order may arrive in, the fields that may be absent, the events another writer sends, and the properties and bounds. The chart, the properties and the bounds are the data flow's, so the
// three cancel flows cannot differ in anything but how guards and writes are written.
// `flow` is the source; `lowered` is the program the kernel reads (exported to cancel-app.json).
package spectron

flow: #Flow & {
	// sha256 of the text "cancel-app" (the field is an identifier of the source text).
	ir: sha256: "41fc724001c10b15f29fe2bc6e8f5d4d9ff62fd032f5d6ea88d29e7144838255"

	name: "cancel_app"

	machines: order: {
		// the contract of the late cancel's action, as a pronto chart states it: the payload field it reads and the context field it writes
		chart: setup: actions: recordLate: {reads: ["canceled_at"], writes: ["canceled_late_at"]}

		rules: "flows/cancel-app/rules.js"
		// no `spec`: the rules of the same name in rules.js (their contract is `chart.setup.guards`)
		guards: {
			isPermanent: {note: "the cancel is a permanent one"}
			isLate: {note: "the cancel's instant is known and not before the shipment's (an absent instant or shipment: no)"}
		}
		// the action named recordLate is the rule of that name in rules.js
		reducers: recordLate: {}
	}
}

lowered: #Program & (#Lower & {"flow": flow}).out
