// A small valid machine whose one guard is a rule, the base of the bad-rule-* cases: each changes one of the knobs below, and the schema must refuse it.
// (run.sh loads rulesbase.cue with one case at a time, and asserts the refusal names the field.)
// A guard with no `spec` is the rule of the rules file named like it.
package spectron

rulesknobs: {
	named:     *true | bool           // whether the machine names its rules file
	file:      *"rules.js" | string   // the rules file
	guard:     *"rule" | "spec" | "both"
	readEvent: *"size" | string       // the payload field the chart's contract for the guard lets the rule read
	ruleName:  *"isBig" | string     // the rules file's function the guard is (the guard's own name by default)
}

rbase: #FlowMachine & {
	chart: {
		config: {
			id:      "m"
			initial: "a"
			states: {
				a: on: go: [{target: "b", guard: "isBig"}]
				b: meta: ignore: ["go"]
			}
		}
		setup: {
			version: 1
			types: {
				context: {type: "object", fields: {id: #Int, n: #Int}}
				view: {type: "object", fields: {}}
				events: go: {tier: "omnishell", payload: {type: "object", fields: {size: #Int}}}
			}
			guards: isBig: {reads: [rulesknobs.readEvent], reason: "small"}
		}
	}
	key:       "id"
	spawnedBy: "outside"
	if rulesknobs.named {rules: rulesknobs.file}
	guards: isBig: {
		note: "big"
		if rulesknobs.ruleName != "isBig" || rulesknobs.guard == "both" {rule: rulesknobs.ruleName}
		if rulesknobs.guard == "spec" || rulesknobs.guard == "both" {spec: {cmp: [">", "$event.size", 1]}}
	}
}
