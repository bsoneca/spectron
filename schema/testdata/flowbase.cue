// A small valid flow of two machines, the base of the cross-machine negative cases: `a` spawns `b`, sends it an event and reads it,
// and a property names `b`. Each `bad-flow-*.cue` extends `flowbase` with one thing the schema must refuse.
package spectron

// What a case may change: each is a name the flow's machines refer to across each other.
flowknobs: {
	spawn:       *"b" | string    // the machine `a` spawns
	sendTo:      *"b" | string    // the machine `a` sends to
	sendEvent:   *"ping" | string // and the event
	readOf:      *"b" | string    // the machine `a` reads
	orderBy:     *"at" | string   // the field of it the read is ordered by
	within:      *"at" | string   // the field of it the window is on
	matchTheirs: *"tag" | string  // the field of it the read matches
	matchMine:   *"tag" | string  // to this field of `a`
	state:       *"done" | string // the state of it the read wants
	property:    *"b" | string    // the machine a property is about
	clock:       *0 | int         // the one instant of the bounds
	contact:     *1 | int         // the one contact of the bounds
}

flowbase: #Flow & {
	ir: sha256: "0000000000000000000000000000000000000000000000000000000000000000"
	name:  "pair"
	rules: "v1"
	machines: {
		a: {
			chart: {
				config: {
					initial: "open"
					states: {
						open: on: go: [{target: "done", actions: ["start"]}]
						done: type: "final"
					}
				}
				setup: {
					version: 1
					types: {
						context: {type: "object", fields: {id: #Int, tag: #Int}}
						view:    {type: "object", fields: {}}
						events: go: {tier: "omnishell", payload: {type: "object", fields: {}}}
					}
				}
			}
			key:       "id"
			spawnedBy: "outside"
			reads: seen: {of: flowknobs.readOf, orderBy: flowknobs.orderBy, states: [flowknobs.state], match: (flowknobs.matchTheirs): flowknobs.matchMine, within: {field: flowknobs.within, hours: 1}}
			actions: start: [
				{spawn: {machine: flowknobs.spawn, key: "id", input: {tag: "tag"}}},
				{send: {machine: flowknobs.sendTo, key: "id", event: flowknobs.sendEvent}},
			]
		}
		b: {
			chart: {
				config: {
					initial: "new"
					states: {
						new: on: ping: [{target: "done"}]
						done: type: "final"
					}
				}
				setup: {
					version: 1
					types: {
						context: {type: "object", fields: {request: #Int, tag: #Int, at: #Int, flag: #Bool}}
						input:   {type: "object", fields: {tag: #Int}}
						view:    {type: "object", fields: {}}
						events: {
							ping: {tier: "mecha", payload: {type: "object", fields: {}}}
							poke: {tier: "omnishell", payload: {type: "object", fields: {}}}
						}
					}
				}
			}
			key:       "request"
			spawnedBy: "inside"
			optional: context: ["at"]
		}
	}
	properties: reaches: {every: {machine: flowknobs.property, state: "done"}, tracesTo: {machine: "a", event: "go", guard: "g", same: "tag"}, note: "x"}
	bounds: {instances: 1, contacts: [flowknobs.contact], clock: [flowknobs.clock]}
}
