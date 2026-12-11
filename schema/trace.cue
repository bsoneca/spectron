// The lines of a trace file (JSON lines, UTF-8, no byte order mark): an optional header as the first line, then one row per write. `spectron trace` reads them as the
// definitions below say; a line is checked by vetting it as JSON against #TraceHeader (the first line) or #TraceRow (the others), e.g.
//   cue vet -c -d '#TraceRow' schema/trace.cue row.json
// A key the definitions do not name is ignored by the tool, and is allowed here (the definitions are open).
package spectron

// The range of an integer in a trace: keys are 32-bit, every other integer is exact in a double.
#TraceKey: int & >=-2147483648 & <=2147483647
#TraceInt: int & >=-9007199254740991 & <=9007199254740991

#TraceHeader: {
	// the program JSON, relative to the trace file; `--spec` on the command line wins
	spec?: string
	// what the trace holds, per machine (a machine not named is `all`): see flows/README.md
	covers?: [string]: "all" | "own" | "creation" | "snapshot"
	...
}

#TraceRow: {
	machine: string
	key:     #TraceKey
	// the state the instance was in before the write; absent or null when the write created it
	from?: null | string
	to:    string
	// the instant of the write; may be left out only in a snapshot (where it is not read)
	at?: #TraceInt
	// the event that caused the write, and its payload; only on the instance the event was sent to
	event?:   null | string
	payload?: null | {[string]: null | bool | #TraceInt}
	// the fields the row shows after the write (a field left out is unconstrained, null is absent)
	fields?: null | {[string]: null | bool | #TraceInt}
	// rows with the same tx are one transaction; they share `at`
	tx?: null | string | int
	...
}
