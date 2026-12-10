// A small valid machine, the base of the negative cases: each `bad-*.cue` extends `base` with one thing the schema must refuse.
// (run.sh loads base.cue with one case at a time, and asserts the refusal names the field.)
package spectron

base: #FlowMachine & {
	chart: {
		config: {
			id:      "m"
			initial: *"a" | string
			states: {
				a: on: go: [{target: "b", guard: "isBig", actions: ["bump"]}]
				b: meta: ignore: ["go"]
				c: {}
			}
		}
		setup: {
			version: *1 | int
			types: {
				context: {type: "object", fields: {id: #Int, n: #Int, done: #Bool}}
				view: {type: "object", fields: {}}
				events: {
					go: {tier: "omnishell", payload: {type: "object", fields: {size: #Int, flag: #Bool}}}
					tick: {tier: "mecha", payload: {type: "object", fields: {}}}
				}
			}
			guards: isBig: reason: "small"
		}
	}
	key:       "id"
	spawnedBy: "outside"
	guards: isBig: {spec: {cmp: [">", "$event.size", 1]}, note: "big"}
	actions: bump: [{set: {n: "$event.size"}}]
}
