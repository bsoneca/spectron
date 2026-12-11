// The per-flow overlay: what to compare when replaying code against a program, replay bounds,
// and the verdict rows this flow expects. Same package as program.cue (load both files).
package spectron

#Check: {
	flow: string
	spec: string // program JSON, relative to this file
	// default: every context field of every machine is compared. The tool refuses an exclusion
	// that a read, guard, action or property names.
	observe?: [#Name]: {exclude: [...#Name]}
	replay: {depth: int, interleave: {prefix: int | *3, suffix: int | *2}}
	// added: outside calls that may fail, by label "<Iface>.<method>" (fault rows).
	// after: what must hold when the call fails BEFORE it reaches the outside (nothing reached the outside):
	//        unchanged = the world is as before the command, unless the code replied applied (then it is the specification's);
	//        retryable = the same command run again without the failure gives the specification's reply and world.
	// lost (adapter capability `lose`): the call may also be made, take its effect, and have its answer lost (a timeout after the effect). Its effect
	//        is in the world (the outbox shows it), so the world is never the one before the command, and the only rule is retryable: a reply of applied
	//        leaves the specification's world; otherwise the same command run again gives the specification's reply and world after ONE application
	//        (the outbox, a multiset, holds the effect once).
	// late (adapter capability `late`): the call may also time out before it takes effect, and take its effect after the command ended (the code
	//        gave up on it, and it lands anyway, before anything else happens). Judged on the world once it landed, and the only rule is retryable: a reply of
	//        applied leaves the specification's world; otherwise the same command run again gives the specification's reply and world after ONE application.
	//        A label is injected each way it declares.
	// stall (adapter capability `stall`): the call may also never answer (the outside does not reply). The code must give it up by a deadline of
	//        its own within --hang-ms, and then leave what `after` says (a stalled call never reached the outside). A code that does not give up is a
	//        difference (STALL). Stalls are tried only once every other fault conforms: each costs the code's deadline in real time.
	faults?: [string]: {after: *"unchanged" | "retryable", lost?: "retryable", late?: "retryable", stall?: true}
	// added: an event the outside world sends only in answer to an effect, to the instance that emitted it. An interleaved row also
	// pairs a command A with such an event, delivered only at the points where the code has already made the effect; only A;B is serial then.
	reactions?: [...{effect: #Name, event: #Name}]
	// added: env events whose writer may give up when it loses a race (the adapter replies `aborted`). Default none: an env command
	// that aborts is then a difference. A declared give-up counts as "did not run" and is named in the report ("declared give-up"). It says nothing
	// about what the writer's caller does after the lost race (whether it retries).
	aborts?: [...#Name]
	// added: outside-call labels ("<Iface>.<method>") the adapter may report as impossible to hold a command before (`pausable: false`; a runtime that cannot stop a thread there). An
	// interleaved row in which any other call was not held is not decided (exit 2); the declared ones are counted and named in the report.
	unpausable?: [...#Name]
	// added: `gaps`, the self-check by mutation. The program's flow-tier arrows are mutated (drop-guard, retarget, drop-action, flip-guard,
	// flip-cmp), each mutant is run through the flow's rows that name `program`, and a mutant no row tells from the program SURVIVES; `expect` pins
	// the surviving ids (a new survivor or a closed one is a difference). Replay rows run with the bounds below (a row's own `--depth` loses to them).
	gaps?: {
		program: string // as a row's `program`
		depth?:     int // replay depth of seq rows (default: replay.depth)
		prefix?:    int // interleaved prefix (default: replay.interleave.prefix)
		suffix?:    int // interleaved suffix (default: replay.interleave.suffix)
		instances?: int // cap on instances per machine, for the spec and replay rows (not the traces: a snapshot may need them all)
		skip?: [...string] // rows not used (slow, or the same code behind another door)
		// the adapter whose flags are flipped one at a time (`base~flag`); its rows (adapter == base) are run on each
		code?: {base: string}
		// the fingerprint probe: pairs of concrete states with the same (specification world, fingerprint), reached by different paths,
		// are run `depth` commands ahead, and any difference in reply or observe() is reported
		fingerprint?: {adapter: string, depth: int, pairs: int | *2000}
		// surviving mutant ids (a code mutant is `code <base>~<flag>`), pinned
		expect: [...string]
	}
	// The rows of the verdict table, one object per row, so run.sh runs and asserts every row with one loop.
	expect: [=~"^[a-z][a-z0-9-]*$"]: #Expect
}

// One row of the verdict table. The row's name is the base name of its report, out/<name>.txt.
#Expect: {
	// spec: check 1 (kernel `spec`); seq and inter: check 2 (`replay --mode`); trace: check 3 (kernel `trace`); gaps: the check's `gaps` block;
	// oracle: the kernel's table of single-instance arrows (`table`) asked of pronto's released runtime, and the answers compared (ts/oracle.ts)
	check: "spec" | "seq" | "inter" | "fault" | "trace" | "gaps" | "oracle"
	// the program the code or trace is checked against, relative to the repository root
	program: string
	adapter?: string // seq, inter, fault
	// extra command-line arguments, passed verbatim after the row's own (e.g. ["--depth", "8"]); never an option that says which program runs or where
	// the report goes (the adapter command is the user's to give on their own command line, never a file's)
	args: [...(string & !~"^--(adapter-cmd|adapter-parent|adapter-channel|adapter|spec|check|out)(=|$)")] | *[]
	trace?:   string // trace, relative to the repository root
	// inter only: do not stop at the first world difference; list every distinct one (replay --all)
	all: bool | *false
	// exit status of the command: spec 0; seq and inter 0 conforms, 1 differs; trace 0 no violation, 1 violation; oracle 0 every line agrees, 1 some differ
	exit: 0 | 1
	// lines the report must contain verbatim, and perl regular expressions it must match as a whole (/s)
	contains: [...string]
	matches: [...string]
	note:   string | *""
}
