// The lowered program: every machine of the app, as data. This is the internal form the kernel reads, produced by `#Lower` (schema/flow.cue)
// from a `#Flow`, whose machines' charts are pronto machines. Every program is generated: none is written by hand.
//
// The shape of a program:
//
// A machine is XState v5's JSON configuration (`config`: states, `on`, guarded transitions tried in
// order, final states) plus a `setup` that supplies what the configuration names by string:
// the types, the guards, the actions. Everything is kept as data so a checker can read it:
//
//   - `setup.reads`: every read of another instance a guard may use. A guard sees only
//     the reads it names; nothing else is queried.
//   - `spawn` and `send` actions are the only way one machine triggers another.
//   - `meta.ignore` on a state: the events that state refuses on purpose, so every
//     (state, event) pair is either a move or an explicit refusal.
//
// A guard's `spec` is the guard: a tiny predicate language. The kernel evaluates exactly this
// spec, so there is no second implementation for anything to compare it with.
//
// Features meant for checking code that already exists are marked `// added:` with their reason: `cmp`,
// `orderBy`, `startIn`, the `env` event tier, `int?` payload fields, `stays`, `coverage`, `values` and `depth`.
package spectron

#Name: =~"^[a-z][a-z0-9_]*$"

// A guard or an action is named in camelCase.
#Ident: =~"^[a-z][A-Za-z0-9]*$"

// An integer of a program: within ±(2^53 - 1), the range both kernels hold exactly (a clock value, a domain value, a literal, a count, a window).
// A number outside it is refused here, and by each kernel when it loads a program, naming the field.
#Integer: int & >=-9007199254740991 & <=9007199254740991

// A value: "$now" (the commit's time, hours), "$event.<f>" (the event's payload),
// "<f>" (the instance's own field), "<read>.<f>" (the first row a read returned),
// or a literal.
#Expr: string | #Integer | bool

// added: cmp: compares two values as ints; an absent (`int?` not set) operand makes it false for every operator.
#CmpOp: "<" | "<=" | "==" | "!=" | ">=" | ">"

#Spec: {field: #Name} | {event: #Name} | {exists: #Name} | {not: #Spec} | {all: [...#Spec]} | {anyOf: [...#Spec]} | {cmp: [#CmpOp, #Expr, #Expr]}

// An action is a list of steps. A step writes fields (`set`, or `reduce`: the writes of a rule, below), emits an effect, spawns an instance or sends an event.
#Action: {set: [#Name]: #Expr} |
	{reduce: #Reduce} |
	{effect: #Name, payload: [#Name]: #Expr} |
	{spawn: {machine: #Name, key: #Expr, input: [#Name]: #Expr}} |
	{send: {machine: #Name, key: #Expr, event: #Name}}

// An action's field writes written as a rule: a function of the rules file the machine names (`rules`), run by pronto's runtime like a pronto machine's reducer. It is handed the
// whole context, the payload fields `event` it declares and the clock when `clock` (in milliseconds), and returns the whole new context (`({context, event}) => ({...context, x: ...})`);
// the runtime accepts only the fields in `writes` changed, each of the type of its field and within the integer range. An absent optional integer is read and written as
// -9007199254740991 (`Number.MIN_SAFE_INTEGER`); a field that is not an optional integer refuses that value.
#Reduce: close({
	name:   #Ident & !="project" & !="invariant"
	event:  [...#Name]
	clock:  bool
	writes: [#Name, ...#Name]
})

#Transition: close({
	target:  #Name
	guard?:  #Ident
	actions: [...#Ident] | *[]
})

#State: close({
	type?: "final"
	on?: [#Name]: [...#Transition]
	meta?: ignore?: [...#Name]
})

#Read: close({
	of:     #Name                // the machine read
	// added: orderBy: newest by this field (ties: key descending). Without it a read takes the highest
	// key; code often takes the newest by a timestamp, and the two disagree once keys and times
	// are not in step.
	orderBy?: #Name
	states: [...#Name]           // only rows in these states
	match: [#Name]: #Name        // their field: my field
	within?: {field: #Name, hours: #Integer & >0} // their field + hours > now
	newest: bool | *true         // newest by key first
})

// A guard written as a rule: a function of the rules file the machine names (`rules`), run by pronto's runtime. It is handed the whole context, the payload fields `event`
// it declares and, when `clock`, the step's time (`_time`, in milliseconds), as pronto hands a guard; what it does not declare of the payload refuses a read. The kernel asks it once
// per distinct (context, declared payload, time).
#Rule: close({
	name:   #Ident & !="project" & !="invariant"
	event:  [...#Name]
	clock:  bool
})

// A guard is either data (`spec`, which the kernel evaluates itself) or a rule (`rule`, which pronto's runtime evaluates); never both, never neither.
#SpecGuard: close({
	reads: [...#Name] | *[]
	spec:  #Spec
	note:  string
})
#RuleGuard: close({
	// a rule reads nothing of other instances
	reads: [] | *[]
	rule:  #Rule
	note:  string
})

#Machine: {
	// added: rules: the Jessie rules file (a pronto app's `rules`: a function body that returns the rules) holding the guards and the actions that are rules. Present exactly when some guard or action is a rule.
	rules?: string & =~"^[A-Za-z0-9_-]+(/[A-Za-z0-9_.-]+)*\\.js$"
	let ruled = [for _, g in setup.guards if g.rule != _|_ {g}]
	let reduced = [for _, steps in setup.actions for s in steps if s.reduce != _|_ {s}]
	if len(ruled)+len(reduced) > 0 {rules: string}
	if len(ruled)+len(reduced) == 0 {rules?: _|_}
	config: {
		id:      #Name
		initial: #Name
		// added: startIn: an existing row may be in any of these states when the flow first sees it
		// (an order reaches the cancel flow in any of 12 statuses). Adds a `create` with a start state.
		startIn?: [...#Name]
		states: [#Name]: #State
	}
	setup: {
		types: {
			key: #Name
			// Fields, typed: int, bool, or int? (absent until set).
			context: [#Name]: "int" | "bool" | "int?"
			// Who may create an instance: a caller outside, or another machine (spawn).
			spawnedBy: "outside" | "inside"
			input: [...#Name]
			events: [#Name]: {
				// added: tier "env": a move another writer makes (the rest of the row's life, outside the flow).
				// It is a declared arrow, so "someone else moved it" has a serial meaning, properties can
				// quantify over it and the trace check can tell "outside the flow" from "forbidden".
				tier: "outside" | "inside" | "env" // inside: only a machine's send may deliver it
				// added: "int?": the payload field may be absent (the command is enumerated with and without it).
				payload: [#Name]: "int" | "bool" | "int?"
			}
		}
		reads: [#Name]: #Read
		guards: [#Ident]: #SpecGuard | #RuleGuard
		actions: [#Ident]: [...#Action]
	}
}

// App-level properties, checked over every machine together.
#Property: {
	note: string
} & ({
	// Evidence of a `source` move (machine, event, guard) flows only along declared reads
	// (those of the guard that chose a move) and triggers (send, spawn); each item records
	// the source instance's `same` field and the time of the move.
	//
	// tracesTo: every instance of `every` in that state, matching `where`, carries an
	// evidence item whose `same` equals its own.
	every: {machine: #Name, state: #Name, where?: #Spec}
	tracesTo: {machine: #Name, event: #Name, guard: #Ident, same: #Name}
} | {
	// fresh: for every such instance, the newest matching evidence item it carries, if
	// any, is less than `withinHours` older than the commit that put it in the state.
	every: {machine: #Name, state: #Name, where?: #Spec}
	fresh: {machine: #Name, event: #Name, guard: #Ident, same: #Name, withinHours: #Integer & >0}
} | {
	// No instance of `machine` ever emits `effect` more than `max` times.
	effect:  #Name
	machine: #Name
	max:     #Integer
} | {
	// added: stays: once an instance of `machine` is in one of these states, no command (env
	// included) moves it out. A `final` state cannot move by construction; `stays` is the same fact
	// as a named property, so the replay and the trace check can report it by name.
	stays: {machine: #Name, states: [...#Name]}
})

#Program: {
	name:  #Name
	rules: string
	ir: sha256: =~"^[0-9a-f]{64}$"
	machines: [#Name]: #Machine
	properties: [#Name]: #Property
	// added: coverage: what a trace step that no declared arrow explains means for a machine:
	// a violation ("complete", the default) or "not covered" ("partial").
	coverage?: [#Name]: "partial" | "complete"
	// How far the whole-app evaluation goes: instances per machine and clock values.
	bounds: {
		instances: #Integer & >0
		contacts: [...#Integer]
		clock: [...#Integer]
		// added: the clock's unit in milliseconds: a rule is handed the step's time (`_time`) in milliseconds, as pronto hands it, and the clock above is in this unit (an hour by default)
		clockMs: #Integer & >0 | *3600000
		// added: values: domains for int inputs and payload fields by name (`contacts` is the
		// domain of the `contact` field and the default for an int without an entry).
		values?: [#Name]: [...#Integer]
		// added: depth: the most commands in a sequence; absent, exploration runs to a fixpoint.
		depth?: #Integer & >0
	}
}
