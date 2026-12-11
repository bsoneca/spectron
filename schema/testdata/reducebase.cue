// A small valid machine whose one action is a rule that writes a field, the base of the bad-reduce-* cases: each changes one of the knobs below, and the schema must refuse it.
// (run.sh loads reducebase.cue with one case at a time, and asserts the refusal names the field.)
package spectron

reduceknobs: {
	named:     *true | bool           // whether the machine names its rules file
	file:      *"rules.js" | string   // the rules file
	action:    *"rule" | "set" | "both" | "none"
	field:     *"n" | string          // the context field the rule reads
	writes:    *["n"] | [...string]   // the context fields the rule writes
	readEvent: *"size" | string       // the payload field the rule reads
	ruleName:  *"bump" | string       // the rules file's function the action is
	also:      *[] | [...]            // what the action does beside the rule
	second:    *false | bool          // whether the transition also runs a second action that sets a field
}

dbase: #FlowMachine & {
	chart: {
		config: {
			id:      "m"
			initial: "a"
			states: {
				a: on: go: [{target: "b", guard: "isBig", actions: ["bump", if reduceknobs.second {"stamp"}]}]
				b: meta: ignore: ["go"]
			}
		}
		setup: {
			version: 1
			types: {
				context: {type: "object", fields: {id: #Int, n: #Int, m: #Int}}
				view: {type: "object", fields: {}}
				events: go: {tier: "omnishell", payload: {type: "object", fields: {size: #Int}}}
			}
			guards: isBig: reason: "small"
		}
	}
	key:       "id"
	spawnedBy: "outside"
	if reduceknobs.named {rules: reduceknobs.file}
	guards: isBig: {spec: {cmp: [">", "$event.size", 1]}, note: "big"}
	if reduceknobs.second {actions: stamp: [{set: {m: 1}}]}
	if reduceknobs.action == "rule" || reduceknobs.action == "both" {
		reducers: bump: {
			rule:   reduceknobs.ruleName
			uses:   {fields: [reduceknobs.field], event: [reduceknobs.readEvent]}
			writes: reduceknobs.writes
			also:   reduceknobs.also
		}
	}
	if reduceknobs.action == "set" || reduceknobs.action == "both" {actions: bump: [{set: {n: "$event.size"}}]}
	if reduceknobs.action == "none" {actions: bump: [{set: {n: 1}}]}
}
