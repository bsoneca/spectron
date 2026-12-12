// The messages of `spectron-adapter/1` (docs/adapter-protocol.md): JSON lines over the channel the tool and the adapter share. A request is vetted against #Request, and
// a reply against the definition of the request's op (#HelloReply, #OkReply, #VariantsReply, #ResetReply, #ObserveReply, #StepsReply) or #ErrorReply, e.g.
//   cue vet -c -d '#StepsReply' schema/adapter.cue replies.jsonl
// The message definitions are open: a field they do not name is ignored by whoever reads it (a later minor version may add one), and what they do name is exact.
// The value definitions (#Cmd, #Value, #Observed, #Reply) are closed: they are what the comparison is made of.
package spectron

#Int: int & >=-9007199254740991 & <=9007199254740991
#Key: int & >=-2147483648 & <=2147483647

// a value of a field, a payload entry or an input: an integer or a boolean
#Value: #Int | bool

// the capabilities this version names are: snapshot, points, pause, fault, lose, late, stall, fingerprint, batch, variants, changes, sites, lines, decide; an adapter may declare others, which the tool ignores
#Capability: string & !=""
#Version: =~"^spectron-adapter/1(\\.[0-9]+)?$"
#Sha256: =~"^[0-9a-f]{64}$"

// ---- the commands, as the specification's kernel writes them

#Cmd: {create: {machine: string, key: #Key, input: [string]: #Value, state?: string}} |
	{send: {machine: string, key: #Key, event: string, payload: [string]: #Value}} |
	{env: {machine: string, key: #Key, event: string}} |
	{advance: #Int}

// ---- requests

#Hello: {id: int, op: "hello", protocol: "spectron-adapter/1", tool: string, program: #Sha256, ...}
#Open: {id: int, op: "open", adapter: string, mutant?: string, ...}
#Variants: {id: int, op: "variants", cmds: [...#Cmd], ...}
#Reset: {id: int, op: "reset", ...}
#Observe: {id: int, op: "observe", ...}
#Item: {
	// a snapshot handle, or "current": the state the previous item of this request left
	from:   int | "current"
	cmd:    #Cmd
	variant: string
	// the instant of the specification's clock when the command is given
	now: #Int
	// "none": run it; "record": run it and report its outside calls; {fail: k}: make its k-th outside call (1-based) fail before it reaches the outside;
	// {lose: k} (capability `lose`, protocol 1.1): make its k-th outside call, let it take its effect, and lose its answer: the code sees the call fail
	// {late: k} (capability `late`, protocol 1.1): its k-th outside call times out before it takes effect; make the call after the command, so its effect lands late
	// {stall: k, hangMs: t} (capability `stall`, protocol 1.1): its k-th outside call never answers: hold it until the code cancels it, the command returns, or hangMs passes
	points: "none" | "record" | {fail: int & >=1} | {lose: int & >=1} | {late: int & >=1} | {stall: int & >=1, hangMs: int & >=1}
	// absent: the whole world is observed after the command; false: it is not; "changes" (capability `changes`): what differs from the world the item started from, with the digest of the whole world
	observe?: false | "changes"
	// the fingerprint of the code's internal state is wanted
	fingerprint?: true
	// the state after the command is kept, and its handle returned as `snap`
	keep?: true
	// with `points: "record"`: each call comes with the world the code holds just before it (`observe`), for the checks of the interleavings
	observeCalls?: true
	// capability `sites` (protocol 1.2), with `points` other than "none": each call comes with the place in the code it was made from (`site`)
	sites?: true
	// capability `lines` (protocol 1.2): the result carries the lines of the declared code files that ran while the command was answered
	lines?: true
}
#Steps: {id: int, op: "steps", items: [...#Item], release?: [...int], ...}
#Release: {id: int, op: "release", snaps: [...int], ...}
#Bye: {id: int, op: "bye", ...}
// capability `pause`: a command is started and held before its k-th outside call, another runs (a #Steps of one item, from "current"), and the first is resumed or aborted
#Start: {
	id: int, op: "start"
	// the tool's number of the run, the same in the `resume` or `abort` that ends it
	run: int
	from: int | "current"
	cmd: #Cmd
	variant: string
	now: #Int
	// the number of the outside call (counting from 1) the command is held before
	park: int & >=1
	// the time in milliseconds the adapter waits for a command to make progress (twice it is less than the time a request has)
	hangMs?: int & >=1
	// capability `lines` (protocol 1.2): the reply carries the lines A ran up to the call it is held before
	lines?: true
	...
}
// `observeCalls`: the result carries the calls A makes from the one it was held before on, each with the world just before it; `reply` is reserved for `decide` and not sent by this version
#Resume: {id: int, op: "resume", run: int, observe?: false, fingerprint?: true, keep?: true, observeCalls?: true, sites?: true, lines?: true, reply?: #Reply, ...}
#Abort: {id: int, op: "abort", run: int, ...}
// reserved: an adapter answers an error of kind `unsupported`, as it does to an op it does not know
#Reserved: {id: int, op: "decide", ...}

#Request: #Hello | #Open | #Variants | #Reset | #Observe | #Steps | #Release | #Bye | #Start | #Resume | #Abort | #Reserved

// ---- replies

#Observed: {
	rows: [string]: {state: string, fields: [string]: #Value}
	outbox: [...{ref: string, effect: string, payload: [string]: #Value}]
}

#Reply: {kind: "applied"} | {kind: "refused" | "aborted" | "crashed", why: string}

#OutEntry: {ref: string, effect: string, payload: [string]: #Value}
// what differs from the world the item started from: rows added or changed (in full), refs removed, outbox entries added and removed (a multiset)
#Changes: {rows: [string]: {state: string, fields: [string]: #Value}, removed: [...string], outboxAdded: [...#OutEntry], outboxRemoved: [...#OutEntry]}

// where in the code under test (a file `code` declared, relative to the adapter's working directory) a call was made from
#Site: {file: string & !="", line: int & >=1, function: string}
// the lines of the declared code files that ran: ranges (inclusive, sorted, merged) by file
#Lines: [string]: [...[int & >=1, int & >=1]]

#Result: {
	reply: #Reply
	// with `observeCalls`: `observe` is the world just before the call (the call has not been made); `pausable: false`: the code cannot be held before this call;
	// with `sites`: `site` is where the call was made from
	calls?:       [...{label: string, observe?: #Observed, pausable?: bool, site?: #Site, ...}]
	// with `lines`: the lines that ran while the command was answered
	lines?:       #Lines
	// the label of the call made to fail, whose answer was lost, or which timed out and took effect late, or which never answered
	injected?:    string
	// with a `{stall:k,hangMs:t}` item: how the held call ended (the code cancelled it, stopped waiting and left it, or was still waiting after hangMs), and whether something of the command could not be ended
	stall?:       "cancelled" | "abandoned" | "hung"
	leaked?:      true
	observe?:     #Observed
	// with `"observe":"changes"`: instead of `observe`; `digest` is the SHA-256 of the canonical text of the whole world after the command (docs/adapter-protocol.md, The digest of a world)
	changes?:     #Changes
	digest?:      #Sha256
	fingerprint?: string
	snap?:        int
	...
}

#HelloReply: {
	id:              int
	protocol:        #Version
	implementation?: string
	// the program as the adapter was given it: the tool refuses a reply that echoes another
	program?: #Sha256
	adapters: [string]: {
		capabilities: [...#Capability]
		mutants?: [...string]
		// the files the adapter is made of, by name, with the SHA-256 of each: the report prints a digest of them (docs/adapter-protocol.md, Trust)
		sources?: [string]: #Sha256
		// the most items the adapter takes in one `steps` (the tool sends no more), and the time in milliseconds it needs for one item
		maxItems?:      int & >=1
		itemTimeoutMs?: int & >=1
		// the files of the code under test (protocol 1.2), by path relative to the adapter's working directory, with the SHA-256 of each: what `sites` and `lines` name
		code?: [string]: #Sha256
		...
	}
	...
}
#OkReply: {id: int, ok: true, ...}
#VariantsReply: {id: int, variants: [...[...string]], ...}
#ResetReply: {id: int, snap: int, fingerprint: string, observe: #Observed, ...}
#ObserveReply: {id: int, observe: #Observed, ...}
#StepsReply: {id: int, results: [...#Result], ...}
// the reply to B's step while a run is held, when B made no progress for the time the adapter waits: it waits for what A holds, and ends after A (the resume carries its reply)
#BlockedReply: {id: int, blocked: {afterMs: int & >=0, ...}, ...}
// a command made no progress for the time the adapter waited: the run is over and the adapter holds no thread of it (`leaked`: one it could not end)
#Hung: {who: "A" | "B", afterMs: int & >=0, leaked: bool}
// `run` is the number of the request's run, in every reply to `start` and `resume`
#HungReply: {id: int, run: int, hung: #Hung, ...}
// `start` is answered by one of these: the command is held before the call (`observe`: the world the code holds there), or it made fewer calls than park and ended, or #HungReply
#StartParkedReply: {id: int, run: int, parked: {label: string, call: int & >=1, lines?: #Lines, ...}, observe: #Observed, ...}
#StartFinishedReply: {id: int, run: int, finished: {reply: #Reply, calls: int & >=0, lines?: #Lines, ...}, ...}
// `resume` is answered by this or #HungReply; `b` is B's result when B was blocked and ended after A; `calls` are A's calls from the one it was held before on
#ResumeReply: {id: int, run: int, finished: #Result & {b?: {reply: #Reply, lines?: #Lines, ...}}, ...}
#AbortReply: {id: int, run: int, ok: true, leaked?: bool, ...}
// the kinds this version names are: bad-request (a request the adapter cannot read or that is out of range or out of order), unsupported (an op or a capability it has not),
// not-found (a name or a handle it does not know), internal (its own failure); the tool reads any other kind as an error too, and prints it
#ErrorReply: {id: int | null, error: {kind: string, message: string, ...}, ...}
