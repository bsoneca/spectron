// Machines whose only purpose is to exercise every guard form and comparison operator, and every form an action writes a field, through the oracle: no adapter, no other rows.
// `flow` is the source; `lowered` is the program the kernel reads (exported to guards.json).
package spectron

flow: #Flow & {
	// sha256 of the text "guards" (the field is an identifier of the source text).
	ir: sha256: "74a3c8269d4f06cfda871d5c16f06d9751ef8aca282f88a0be1cd896728dd84c"

	name:  "guards"
	rules: "v1"

	machines: gate: {
		chart: {
			config: {
				initial: "start"
				states: {
					// one state per comparison operator: the probe's `x` against the field `lo`, either of which may be absent
					start: on: probe: [{target: "hit", guard: "lt"}]
					le: on: probe:    [{target: "hit", guard: "le"}]
					eq: on: probe:    [{target: "hit", guard: "eq"}]
					ne: on: probe:    [{target: "hit", guard: "ne"}]
					ge: on: probe:    [{target: "hit", guard: "ge"}]
					gt: on: probe:    [{target: "hit", guard: "gt"}]
					// a literal against the probe, and the clock against a field
					lit: on: probe: [{target: "hit", guard: "notOne"}]
					now: on: probe: [{target: "hit", guard: "since"}]
					// the boolean forms: a field, an event flag, not, all, anyOf, and what is false for a value that is not an int
					forms: on: probe: [{target: "hit", guard: "combo"}]
					odd: on: probe: [
						{target: "hit", guard: "intField"},
						{target: "hit", guard: "intEvent"},
						{target: "hit", guard: "boolCompare"},
						{target: "hit", guard: "noneOf"},
					]
					// ordered alternatives, the last one unguarded; with their actions, one setting a field from another it has just set
					order: on: probe: [
						{target: "first", guard: "pFlag", actions: ["copy"]},
						{target: "second", guard: "qFlag", actions: ["setLo"]},
						{target: "third"},
					]
					// ordered alternatives all guarded: the event is refused when none holds
					tried: on: probe: [
						{target: "first", guard: "pFlag", actions: ["copy"]},
						{target: "second", guard: "qFlag"},
					]
					hit: type:    "final"
					first: type:  "final"
					second: type: "final"
					third: type:  "final"
				}
			}
			setup: {
				version: 1
				types: {
					context: {type: "object", fields: {id: #Int, lo: #Int, hi: #Int, flag: #Bool}}
					input: {type: "object", fields: {hi: #Int}}
					view: context
					events: probe: {tier: "omnishell", payload: {type: "object", fields: {x: #Int, p: #Bool, q: #Bool}}}
				}
				guards: {
					lt: {reads: ["x"], reason: "not_lt"}
					le: {reads: ["x"], reason: "not_le"}
					eq: {reads: ["x"], reason: "not_eq"}
					ne: {reads: ["x"], reason: "not_ne"}
					ge: {reads: ["x"], reason: "not_ge"}
					gt: {reads: ["x"], reason: "not_gt"}
					notOne: {reads: ["x"], reason: "is_one"}
					since: {reason: "not_since"}
					combo: {reads: ["p", "q"], reason: "not_combo"}
					intField: {reason: "no"}
					intEvent: {reads: ["x"], reason: "no"}
					boolCompare: {reason: "no"}
					noneOf: {reads: ["p"], reason: "no"}
					pFlag: {reads: ["p"], reason: "no_p"}
					qFlag: {reads: ["q"], reason: "no_q"}
				}
			}
		}

		key:       "id"
		spawnedBy: "outside"
		optional: {context: ["lo"], payload: probe: ["x"]}
		guards: {
			lt: {spec: {cmp: ["<", "$event.x", "lo"]}, note: "x < lo"}
			le: {spec: {cmp: ["<=", "$event.x", "lo"]}, note: "x <= lo"}
			eq: {spec: {cmp: ["==", "$event.x", "lo"]}, note: "x == lo"}
			ne: {spec: {cmp: ["!=", "$event.x", "lo"]}, note: "x != lo"}
			ge: {spec: {cmp: [">=", "$event.x", "lo"]}, note: "x >= lo"}
			gt: {spec: {cmp: [">", "$event.x", "lo"]}, note: "x > lo"}
			notOne: {spec: {cmp: ["!=", "$event.x", 1]}, note: "x is not the literal 1"}
			since: {spec: {cmp: [">=", "$now", "hi"]}, note: "the clock has reached hi"}
			combo: {spec: {all: [{field: "flag"}, {anyOf: [{event: "p"}, {not: {event: "q"}}]}]}, note: "flag, and p or not q"}
			intField: {spec: {field: "hi"}, note: "a field that is not a flag"}
			intEvent: {spec: {event: "x"}, note: "a payload field that is not a flag"}
			boolCompare: {spec: {cmp: ["==", "flag", "flag"]}, note: "a comparison of flags"}
			noneOf: {spec: {all: [{anyOf: []}, {event: "p"}]}, note: "an empty anyOf"}
			pFlag: {spec: {event: "p"}, note: "p"}
			qFlag: {spec: {event: "q"}, note: "q"}
		}
		actions: {
			copy:  [{set: lo: "$event.x"}, {set: hi: "lo"}]
			setLo: [{set: lo: 2}]
		}
	}

	// Two machines that write fields the same ways: `written` with data steps and `reduced` with rules (rules.js), event for event. The oracle row asks pronto's runtime every arrow of both, and
	// `run.sh` requires the kernel's answer for each event of `reduced` to be `written`'s: the value a reducer computes is the value the data step does, for every form data can say.
	// The forms: a literal (and a flag), a payload field copied (an absent one written as absent), the clock, a field read back from the one written just before, a field copied
	// from another that may be absent. `bump` is arithmetic, which data cannot say: `reduced` only.
	machines: {
		for n in ["written", "reduced"] {
			(n): {
				chart: {
					config: {
						initial: "ready"
						states: ready: on: {
							for ev in ["lit", "copy", "stamp", "readback", "mirror"] {(ev): [{target: "ready", actions: [ev]}]}
							if n == "reduced" {bump: [{target: "ready", actions: ["bump"]}]}
						}
					}
					setup: {
						version: 1
						types: {
							context: {type: "object", fields: {id: #Int, a: #Int, c: #Int, b: #Int, flag: #Bool}}
							input: {type: "object", fields: {b: #Int}}
							view: context
							events: {
								for ev in ["lit", "stamp", "mirror"] {(ev): {tier: "omnishell", payload: {type: "object", fields: {}}}}
								for ev in ["copy", "readback"] {(ev): {tier: "omnishell", payload: {type: "object", fields: {n: #Int}}}}
								if n == "reduced" {bump: {tier: "omnishell", payload: {type: "object", fields: {}}}}
							}
						}
						if n == "reduced" {
							actions: {
								lit:      {reads: [], writes: ["a", "flag"]}
								copy:     {reads: ["n"], writes: ["a"]}
								stamp:    {reads: ["_time"], writes: ["c"]}
								readback: {reads: ["n"], writes: ["a", "c"]}
								mirror:   {reads: [], writes: ["c"]}
								bump:     {reads: [], writes: ["b"]}
							}
						}
					}
				}
				key:       "id"
				spawnedBy: "outside"
				optional: {context: ["a", "c"], payload: {copy: ["n"], readback: ["n"]}}
				if n == "written" {
					actions: {
						lit: [{set: a: 2}, {set: flag: true}]
						copy: [{set: a: "$event.n"}]
						stamp: [{set: c: "$now"}]
						readback: [{set: a: "$event.n"}, {set: c: "a"}]
						mirror: [{set: c: "a"}]
					}
				}
				if n == "reduced" {
					rules: "flows/guards/rules.js"
					reducers: {lit: {}, copy: {}, stamp: {}, readback: {}, mirror: {}, bump: {}}
				}
			}
		}
	}

	properties: {}

	bounds: {
		instances: 1
		contacts:  []
		clock:     [0, 1, 2]
		values: {x: [0, 1, 2], lo: [1, 2], hi: [1, 2], n: [1, 2], a: [1, 2], c: [1, 2], b: [1, 2]}
	}
}

lowered: #Program & (#Lower & {"flow": flow}).out
