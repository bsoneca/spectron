// An export must fail too, not only a vet: this flow's machine names a start state that does not exist, and lowering it is refused.
package spectron

badFlow: #Flow & {
	ir: sha256: "0000000000000000000000000000000000000000000000000000000000000000"
	name:  "bad"
	rules: "v1"
	machines: m: base & {startIn: ["nosuch"]}
	properties: {}
	bounds: {instances: 1, contacts: [], clock: [0]}
}

lowered: #Program & (#Lower & {flow: badFlow}).out
