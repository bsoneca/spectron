// The source format of a flow: a pronto machine plus spectron's overlay, and the lowering of both to the program the kernel reads.
//
// A machine's chart (`chart`) is pronto's own `mecha.#Machine`, imported from the pinned pronto release (cue.mod/module.cue):
// pronto's closed schema is in force, so a field it does not know is refused (schema/testdata/bad-chart.cue proves it).
// Everything a chart cannot say lives in the machine's overlay, beside it: the key field, how an instance
// is created, optional fields, which events are another writer's (env), the reads of other instances, the guards as data
// and the actions as step lists. The flow adds properties, coverage and bounds.
//
// `#Lower` turns a `#Flow` into a `#Program` (schema/program.cue), the form the kernel evaluates.
// The chart's guards and actions are the contract pronto's schema asks for; the overlay holds what the kernel evaluates.
package spectron

import (
	"encoding/json"
	"list"
	"strings"
	mecha "github.com/bonisoft3/pronto/clusters:mecha"
)

// A number, and a flag, as pronto's `#Shape` states them. Spectron's own domains (`bounds.values`) narrow the integers.
#Int:  mecha.#Shape & {type: "integer", min: -9007199254740991, max: 9007199254740991}
#Bool: mecha.#Shape & {type: "boolean"}

// A machine: pronto's chart, and the overlay.
#FlowMachine: {
	chart: mecha.#Machine

	// The chart in the form `#Lower` reads: a flat set of states, every `on` entry a list of transitions (tried in order),
	// guards and actions named in camelCase. (pronto accepts more, e.g. `after`, `invoke`, nested states: spectron does not read them.)
	chart: config: {
		on?:     _|_
		invoke?: _|_
		states: [string]: {
			type?:    "final"
			initial?: _|_
			always?:  _|_
			after?:   _|_
			invoke?:  _|_
			states?:  _|_
			on?: [string]: [...{guard?: #Ident, actions?: [...#Ident], reenter?: _|_, target: string}]
		}
	}

	// Checks (a missing name is an error): every transition names a state, an event and a guard the chart declares; every guard of the overlay is in the chart; the key is a context field.
	declared: [for _, st in chart.config.states if st.on != _|_ for ev, tl in st.on for t in tl {
		[chart.config.states[t.target], chart.setup.types.events[ev], if t.guard != _|_ {chart.setup.guards[t.guard]}]
	}]

	// The field the instances are keyed by (one of the context's fields).
	key:      #Name
	keyField: chart.setup.types.context.fields[key]
	// Who may create an instance: a caller outside, or another machine (spawn).
	spawnedBy: "outside" | "inside"
	// added (see program.cue): the states an existing row may be in when the flow first sees it.
	startIn?: [...#Name]
	// added: the fields that may be absent: context fields (`int?`), and payload fields by event.
	optional: {
		context: [...#Name] | *[]
		payload: [#Name]: [...#Name]
	}
	// added: the events another writer sends, outside the flow (tier "env"). The chart declares them like any other event of the `mecha` side.
	env: [...#Name] | *[]
	reads: [#Name]: #Read
	// A guard as data (the kernel evaluates exactly this spec). Its name is the chart's guard, whose contract is in `chart.setup.guards`.
	guards: [#Ident]~(G,_): {
		// the names of the `reads` the guard may use
		reads:      [...#Name] | *[]
		spec:       #Spec
		note:       string
		chartGuard: chart.setup.guards[G]
	}
	// An action as data: its steps. The chart's contract for it ({reads, writes}) is derived from the steps.
	actions: [#Ident]: [...#Action]
	let overlayActions = actions
	chart: setup: actions: {
		for a, steps in overlayActions {
			(a): {
				let values = list.Concat([for s in steps {
					list.Concat([
						[if s.set != _|_ for _, v in s.set {v}],
						[if s.effect != _|_ for _, v in s.payload {v}],
						[if s.spawn != _|_ for _, v in s.spawn.input {v}],
					])
				}])
				let seen = {for v in values if (v & string) != _|_ if strings.HasPrefix(v, "$event.") {(strings.TrimPrefix(v, "$event.")): true}}
				reads:  [for r, _ in seen {r}]
				writes: list.Concat([for s in steps {[if s.set != _|_ for k, _ in s.set {k}]}])
			}
		}
	}
}

#Flow: {
	// sha256 of the flow's source text (an identifier of it)
	ir: sha256: =~"^[0-9a-f]{64}$"
	name:  #Name
	rules: string
	coverage?: [#Name]:      "partial" | "complete"
	machines: [#Name]~(N,_): #FlowMachine & {chart: config: id: N}
	properties: [#Name]:     #Property
	bounds: #Program.bounds
}

// The program of a flow: what the kernel evaluates.
#Lower: {
	flow: #Flow
	out: {
		let loweredMachines = {
			for n, m in flow.machines {
				// The states and their `on` entries in the order the chart's author wrote them (CUE iterates literal fields before
				// generated ones; a round trip through JSON keeps the order the export shows). The order is the kernel's enumeration order.
				let chartStates = json.Unmarshal(json.Marshal(m.chart.config.states))
				(n): {
					config: {
						id:      m.chart.config.id
						initial: m.chart.config.initial
						if m.startIn != _|_ {startIn: m.startIn}
						states: {
							for s, st in chartStates {
								(s): {
									if st.type != _|_ {type: st.type}
									if st.on != _|_ {
										on: {
											for ev, tl in st.on {
												(ev): [for t in tl {
													// (two branches, so the fields come out in this order)
													if t.guard != _|_ {
														target:  t.target
														guard:   t.guard
														actions: [...#Ident] & [if t.actions != _|_ for a in t.actions {a}]
													}
													if t.guard == _|_ {
														target:  t.target
														actions: [...#Ident] & [if t.actions != _|_ for a in t.actions {a}]
													}
												}]
											}
										}
									}
									if st.meta != _|_ {meta: st.meta}
								}
							}
						}
					}
					setup: {
						types: {
							key: m.key
							context: {
								for f, sh in m.chart.setup.types.context.fields {
									(f): [if sh.type == "boolean" {"bool"}, if list.Contains(m.optional.context, f) {"int?"}, "int"][0]
								}
							}
							spawnedBy: m.spawnedBy
							input:     [if m.chart.setup.types.input != _|_ for f, _ in m.chart.setup.types.input.fields {f}]
							events: {
								for ev, e in m.chart.setup.types.events {
									(ev): {
										tier: [if e.tier == "omnishell" {"outside"}, if list.Contains(m.env, ev) {"env"}, "inside"][0]
										payload: {
											for f, sh in e.payload.fields {
												(f): [if sh.type == "boolean" {"bool"}, if m.optional.payload[ev] != _|_ if list.Contains(m.optional.payload[ev], f) {"int?"}, "int"][0]
											}
										}
									}
								}
							}
						}
						reads: m.reads
						guards: {
							for g, gd in m.guards {
								(g): {reads: gd.reads, spec: gd.spec, note: gd.note}
							}
						}
						actions: m.actions
					}
				}
			}
		}
		if flow.coverage != _|_ {
			ir:         flow.ir
			name:       flow.name
			rules:      flow.rules
			coverage:   flow.coverage
			machines:   loweredMachines
			properties: flow.properties
			bounds:     flow.bounds
		}
		if flow.coverage == _|_ {
			ir:         flow.ir
			name:       flow.name
			rules:      flow.rules
			machines:   loweredMachines
			properties: flow.properties
			bounds:     flow.bounds
		}
	}
	// the lowered program is a program
	_valid: out & #Program
}
