// A chart with a field pronto's machine schema forbids: `startIn` is spectron's overlay (the machine's `startIn`), not part of the chart.
// `cue vet` of this file with schema/flow.cue must FAIL (run.sh asserts it): it proves pronto's closed schema is in force.
package spectron

bad: #FlowMachine & {
	chart: {
		config: {
			id:      "order"
			initial: "a"
			startIn: ["a"]
			states: a: {}
		}
		setup: {
			version: 1
			types: {
				context: {type: "object", fields: {id: #Int}}
				view: {type: "object", fields: {}}
				events: {}
			}
		}
	}
	key:       "id"
	spawnedBy: "outside"
}
