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
	"regexp"
	"strings"
	mecha "github.com/bonisoft3/pronto/clusters:mecha"
)

// A number, and a flag, as pronto's `#Shape` states them. Spectron's own domains (`bounds.values`) narrow the integers.
#Int:  mecha.#Shape & {type: "integer", min: -9007199254740991, max: 9007199254740991}
#Bool: mecha.#Shape & {type: "boolean"}

// What a chart may not hold: pronto accepts it, spectron does not read it. A field set to it fails with a conflict that names the field.
#Unread: "this field of a pronto chart is not read by spectron: leave it out"

// A guard written as data: the kernel evaluates exactly this spec.
#FlowSpecGuard: close({
	// the names of the `reads` the guard may use
	reads: [...#Name] | *[]
	spec:  #Spec
	note:  string
})

// A guard written as a rule: `rule` names a function of the machine's rules file; `uses` is everything it reads (the rest of its context, and the event's
// other payload fields, are not handed to it).
#FlowRuleGuard: close({
	rule: #Ident & !="project" & !="invariant" // those two are the rules file's whole-state functions, never a guard
	uses: close({
		// context fields (an optional field that is absent reads as -9007199254740991, `Number.MIN_SAFE_INTEGER`)
		fields: [...#Name] | *[]
		// payload fields of the events the guard is taken on (an absent optional one reads the same way)
		event: [...#Name] | *[]
		// the step's time in the program's unit, as the event's `_time`
		clock: bool | *false
	})
	note: string
})

// An action whose field writes are a rule (a machine's `reducers`): `rule` names a function of the machine's rules file, which pronto's runtime runs as it runs a pronto machine's reducer. The CUE holds what the
// rule's contract is: `uses`, everything the rule reads (the rest of the context, and the event's other payload fields, are not handed to it), and `writes`, the fields it may change.
// The rule returns the whole new context (`({context, event}) => ({...context, x: ...})`); pronto's runtime refuses one that changes a field not in `writes`.
// `also` is what pronto's single-instance reducer has no place for and the action does beside it: effects, spawns and sends, as data. It never writes fields: an action's writes are
// `set` steps or a rule, not both.
#FlowRuleAction: close({
	rule: #Ident & !="project" & !="invariant" // those two are the rules file's whole-state functions, never a reducer
	uses: close({
		// context fields (an optional field that is absent reads as -9007199254740991, `Number.MIN_SAFE_INTEGER`)
		fields: [...#Name] | *[]
		// payload fields of the events the action is taken on (an absent optional one reads the same way)
		event: [...#Name] | *[]
		// the step's time in the program's unit, as the event's `_time`
		clock: bool | *false
	})
	// the context fields the rule may change (a written absent optional is the same sentinel)
	writes: [#Name, ...#Name]
	also: [...(#Action & ({effect: _} | {spawn: _} | {send: _}))] | *[]
})

// A machine: pronto's chart, and the overlay.
//
// The subset of a pronto chart that spectron reads today: a flat set of states (`type: "final"` or not, `meta` open); every `on` entry a list of
// transitions `{target, guard?, actions?}` (tried in order) with a single camelCase guard name and a list of camelCase action names; context, input
// and payload fields that are `#Int` or `#Bool`; events of tier `omnishell` (outside) or `mecha` (inside, or env if the overlay says so).
// Not read, and refused: `after`, `always`, `invoke`, nested or parallel states, `initial` on a state, `reenter`, a transition without a target
// or written as a string, an object or a list of guard names, other shapes (string, array, object, ranges narrower than `#Int`).
#FlowMachine: {
	chart: mecha.#Machine

	chart: config: {
		on?:     #Unread
		invoke?: #Unread
		states: [string]: {
			type?:    "final"
			initial?: #Unread
			always?:  #Unread
			after?:   #Unread
			invoke?:  #Unread
			states?:  #Unread
			on?: [string]: [...{guard?: #Ident, actions?: [...#Ident], reenter?: #Unread, target: string}]
		}
	}
	chart: setup: types: {
		context: fields: [string]: #Int | #Bool
		input?: fields: [string]:  #Int | #Bool
		events: [string]: payload: fields: [string]: #Int | #Bool
	}

	// The field the instances are keyed by (one of the context's fields).
	key: #Name
	// Who may create an instance: a caller outside, or another machine (spawn).
	spawnedBy: "outside" | "inside"
	// added (see program.cue): the states an existing row may be in when the flow first sees it.
	startIn?: [...#Name]
	// added: the fields that may be absent: context fields (`int?`), and payload fields by event. Each must be an integer field of the chart.
	optional: {
		context: [...#Name] | *[]
		payload: [#Name]: [...#Name]
	}
	// added: the events another writer sends, outside the flow (tier "env"). Each is an event of the chart's `mecha` tier.
	env: [...#Name] | *[]
	reads: [#Name]: #Read
	// added: the Jessie rules file (a pronto app's `rules`), relative to the repository root, holding the guards and the actions written as rules. Named exactly when some guard or action is a rule.
	rules?: string & =~"^[A-Za-z0-9_-]+(/[A-Za-z0-9_.-]+)*\\.js$"
	// A guard is data (`spec`: the kernel evaluates exactly this spec) or a rule (`rule`: the function of that name in `rules`, run by pronto's runtime), never both.
	// A rule declares what it reads in `uses`: context fields, event payload fields and the clock; it is handed those and nothing else.
	// The guard's contract in the chart (`chart.setup.guards`) is derived: the event fields a spec reads, or the payload fields a rule declares (and `_time` for the clock).
	// The chart may add its `reason`; a `reads` written there must equal the derived one.
	guards: [#Ident]: #FlowSpecGuard | #FlowRuleGuard
	let overlayGuards = guards
	chart: setup: guards: {
		for g, gd in overlayGuards {
			(g): {
				if gd.spec != _|_ {
					// (the sentinel keeps the match from failing on a spec that reads no event field; a name never starts with `_`)
					let found = regexp.FindAllSubmatch("(?:\"\\$event\\.|\"event\":\")([A-Za-z0-9_]+)\"", json.Marshal(gd.spec)+"\"event\":\"_none\"", -1)
					let seen = {for m in found if m[1] != "_none" {(m[1]): true}}
					reads: [for r, _ in seen {r}]
				}
				if gd.rule != _|_ {
					reads: list.Concat([gd.uses.event, [if gd.uses.clock {"_time"}]])
				}
			}
		}
	}
	// An action as data: its steps. The chart's contract for it ({reads, writes}) is derived from the steps.
	actions: [#Ident]: [...#Action]
	// An action whose field writes are a rule (`#FlowRuleAction`), with its effects, spawns and sends beside it. Its contract in the chart is derived from the rule's `uses` and `writes`.
	// An action is one or the other: a name is in `actions` or in `reducers`, never both.
	reducers: [#Ident]: #FlowRuleAction
	let overlayActions = actions
	let overlayReducers = reducers
	// every action as the list of steps the program holds: the steps, or a rule's one `reduce` step, then its `also` steps
	let overlaySteps = {
		for a, steps in overlayActions {(a): steps}
		for a, v in overlayReducers {(a): [{reduce: {name: v.rule, fields: v.uses.fields, event: v.uses.event, clock: v.uses.clock, writes: v.writes}}, for s in v.also {s}]}
	}
	_steps: overlaySteps
	chart: setup: actions: {
		for a, steps in overlaySteps {
			(a): {
				let values = list.Concat([for s in steps {
					list.Concat([
						[if s.set != _|_ for _, v in s.set {v}],
						[if s.reduce != _|_ for f in s.reduce.event {"$event." + f}],
						[if s.reduce != _|_ if s.reduce.clock {"$event._time"}],
						[if s.effect != _|_ for _, v in s.payload {v}],
						[if s.spawn != _|_ {s.spawn.key}],
						[if s.spawn != _|_ for _, v in s.spawn.input {v}],
						[if s.send != _|_ {s.send.key}],
					])
				}])
				let seen = {for v in values if (v & string) != _|_ if strings.HasPrefix(v, "$event.") {(strings.TrimPrefix(v, "$event.")): true}}
				reads:  [for r, _ in seen {r}]
				writes: list.Concat([for s in steps {list.Concat([[if s.set != _|_ for k, _ in s.set {k}], [if s.reduce != _|_ for k in s.reduce.writes {k}]])}])
			}
		}
	}

	// The checks: each names what it checks, and a name that does not resolve is an error that says which check failed.
	// (`#Lower` evaluates them, so an export fails too, not only `cue vet`.)
	checks: {
		// every transition names a state, an event, a guard and actions that exist (the guards and actions of the overlay)
		transitionNamesExist: [for _, st in chart.config.states if st.on != _|_ for ev, tl in st.on for t in tl {
			[chart.config.states[t.target], chart.setup.types.events[ev], if t.guard != _|_ {guards[t.guard]}, if t.actions != _|_ for a in t.actions {overlaySteps[a]}]
		}]
		initialIsAState:              chart.config.states[chart.config.initial]
		startInAreStates:             [if startIn != _|_ for s in startIn {chart.config.states[s]}]
		ignoreAreEvents:              [for _, st in chart.config.states if st.meta != _|_ if st.meta.ignore != _|_ for e in st.meta.ignore {chart.setup.types.events[e]}]
		keyIsAContextField:           chart.setup.types.context.fields[key]
		actionWritesAreContextFields: [for _, steps in overlaySteps for s in steps if s.set != _|_ for k, _ in s.set {chart.setup.types.context.fields[k]}]
		envAreMechaEvents:            [for e in env {chart.setup.types.events[e] & {tier: "mecha"}}]
		// a rule guard or a rule action needs the machine's rules file, and a rules file needs a rule (else it would go unchecked)
		ruleGuardsNeedARulesFile:     [for _, gd in guards if gd.rule != _|_ {rules}]
		ruleActionsNeedARulesFile:    [for _, steps in overlaySteps for s in steps if s.reduce != _|_ {rules}]
		rulesFileHasARule:            [if rules != _|_ {list.Concat([[for _, gd in guards if gd.rule != _|_ {gd}], [for _, steps in overlaySteps for s in steps if s.reduce != _|_ {s}]]) & [_, ...]}]
		// what a rule reads exists: context fields, and the payload fields of every event a transition takes the guard on
		ruleFieldsAreContextFields:   [for _, gd in guards if gd.rule != _|_ for f in gd.uses.fields {chart.setup.types.context.fields[f]}]
		ruleEventReadsAreCarried:     [for _, st in chart.config.states if st.on != _|_ for ev, tl in st.on for t in tl if t.guard != _|_ if guards[t.guard].rule != _|_ for f in guards[t.guard].uses.event {chart.setup.types.events[ev].payload.fields[f]}]
		// what a rule action reads and writes exists: context fields, and the payload fields of every event a transition takes the action on
		ruleActionFieldsAreContextFields: [for _, steps in overlaySteps for s in steps if s.reduce != _|_ for f in list.Concat([s.reduce.fields, s.reduce.writes]) {chart.setup.types.context.fields[f]}]
		ruleActionEventReadsAreCarried:   [for _, st in chart.config.states if st.on != _|_ for ev, tl in st.on for t in tl if t.actions != _|_ for a in t.actions for s in overlaySteps[a] if s.reduce != _|_ for f in s.reduce.event {chart.setup.types.events[ev].payload.fields[f]}]
		// an event updates the context once (pronto's reducer): a transition that runs a rule action runs no other action that writes fields
		oneWriteAMove: [for _, st in chart.config.states if st.on != _|_ for ev, tl in st.on for t in tl if t.actions != _|_ {
			let nwriters = len([for a in t.actions if len([for s in overlaySteps[a] if s.reduce != _|_ || s.set != _|_ {s}]) > 0 {a}])
			let nrulers = len([for a in t.actions if len([for s in overlaySteps[a] if s.reduce != _|_ {s}]) > 0 {a}])
			writers: nwriters
			if nrulers > 0 {writers: <=1}
		}]
		optionalContextAreIntegers:   [for f in optional.context {chart.setup.types.context.fields[f] & {type: "integer"}}]
		optionalPayloadAreIntegers:   [for ev, fs in optional.payload for f in fs {chart.setup.types.events[ev].payload.fields[f] & {type: "integer"}}]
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

	// The checks across machines (each machine's own are in `#FlowMachine.checks`): a name that does not resolve is an error that says which check failed.
	checks: {
		// every spawn names a machine of the flow
		spawnTargetsExist: [for _, m in machines for _, steps in m._steps for s in steps if s.spawn != _|_ {machines[s.spawn.machine]}]
		// every send names a machine of the flow and an event of it that only a machine may deliver (tier `mecha`)
		sendTargetsAreInsideEvents: [for _, m in machines for _, steps in m._steps for s in steps if s.send != _|_ {machines[s.send.machine].chart.setup.types.events[s.send.event] & {tier: "mecha"}}]
		// every read names a machine of the flow, and the fields and states it uses exist: `orderBy` (an integer field) and `within` on the machine read, `match` on both
		readTargetsExist:    [for _, m in machines for _, r in m.reads {machines[r.of]}]
		readOrderByIsAField: [for _, m in machines for _, r in m.reads if r.orderBy != _|_ {machines[r.of].chart.setup.types.context.fields[r.orderBy] & {type: "integer"}}]
		readWithinIsAField:  [for _, m in machines for _, r in m.reads if r.within != _|_ {machines[r.of].chart.setup.types.context.fields[r.within.field]}]
		readMatchAreFields:  [for _, m in machines for _, r in m.reads for theirs, mine in r.match {[machines[r.of].chart.setup.types.context.fields[theirs], m.chart.setup.types.context.fields[mine]]}]
		readStatesExist:     [for _, m in machines for _, r in m.reads for st in r.states {machines[r.of].chart.config.states[st]}]
		// every property names a machine of the flow
		propertyMachinesExist: [for _, p in properties {[
			if p.every != _|_ {machines[p.every.machine]},
			if p.tracesTo != _|_ {machines[p.tracesTo.machine]},
			if p.fresh != _|_ {machines[p.fresh.machine]},
			if p.stays != _|_ {machines[p.stays.machine]},
			if p.effect != _|_ {machines[p.machine]},
		]}]
	}
}

// The program of a flow: what the kernel evaluates.
#Lower: {
	flow: #Flow
	out: {
		let loweredMachines = {
			for n, m in flow.machines {
				// The states and their `on` entries in the order the export of the chart shows (a struct iterated directly lists its literal
				// fields before its generated ones; a round trip through JSON keeps the export's order). The order is the kernel's enumeration
				// order, and it is a property of the CUE evaluator: run.sh requires the exact cue version the committed JSON was exported with.
				let chartStates = json.Unmarshal(json.Marshal(m.chart.config.states))
				(n): {
					// evaluates the checks
					if len(json.Marshal(m.checks)) > 0 {}
					if len(json.Marshal(flow.checks)) > 0 {}
					config: {
						id:      m.chart.config.id
						initial: m.chart.config.initial
						if m.startIn != _|_ {startIn: m.startIn}
						states: {
							for s, st in chartStates {
								(s): {
									if st.type != _|_ {type: st.type}

									// `on` before `meta` (added by a list: a field a comprehension over the chart's fields adds comes out in the chart's order, which puts `meta` first)
									let onOut = {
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
									for k in ["on", "meta"] if st[k] != _|_ {(k): [if k == "on" {onOut}, {for mk, mv in st.meta {(mk): mv}}][0]}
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
						// (each read's fields in the order of #Read: a read the flow's files build together would otherwise come out sorted by name)
						reads: {for r, rd in m.reads {(r): {for k in ["of", "orderBy", "states", "match", "within", "newest"] if rd[k] != _|_ {(k): rd[k]}}}}
						guards: {
							for g, gd in m.guards {
								(g): {
									if gd.rule == _|_ {reads: gd.reads, spec: gd.spec, note: gd.note}
									if gd.rule != _|_ {reads: [], rule: {name: gd.rule, fields: gd.uses.fields, event: gd.uses.event, clock: gd.uses.clock}, note: gd.note}
								}
							}
						}
						actions: m._steps
					}
					if m.rules != _|_ {rules: m.rules}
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
}
