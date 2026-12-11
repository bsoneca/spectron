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

// the capabilities this version names are: snapshot, points, pause, fault, fingerprint, batch, variants, decide; an adapter may declare others, which the tool ignores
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
	// "none": run it; "record": run it and report its outside calls; {fail: k}: make its k-th outside call (1-based) fail before it reaches the outside
	points: "none" | "record" | {fail: int & >=1}
	// absent: the world is observed after the command; false: it is not
	observe?: false
	// the fingerprint of the code's internal state is wanted
	fingerprint?: true
	// the state after the command is kept, and its handle returned as `snap`
	keep?: true
}
#Steps: {id: int, op: "steps", items: [...#Item], release?: [...int], ...}
#Release: {id: int, op: "release", snaps: [...int], ...}
#Bye: {id: int, op: "bye", ...}
// reserved: an adapter answers an error of kind `unsupported`, as it does to an op it does not know
#Reserved: {id: int, op: "start" | "resume" | "abort" | "decide", ...}

#Request: #Hello | #Open | #Variants | #Reset | #Observe | #Steps | #Release | #Bye | #Reserved

// ---- replies

#Observed: {
	rows: [string]: {state: string, fields: [string]: #Value}
	outbox: [...{ref: string, effect: string, payload: [string]: #Value}]
}

#Reply: {kind: "applied"} | {kind: "refused" | "aborted" | "crashed", why: string}

#Result: {
	reply:        #Reply
	calls?:       [...{label: string, ...}]
	injected?:    string
	observe?:     #Observed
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
		...
	}
	...
}
#OkReply: {id: int, ok: true, ...}
#VariantsReply: {id: int, variants: [...[...string]], ...}
#ResetReply: {id: int, snap: int, fingerprint: string, observe: #Observed, ...}
#ObserveReply: {id: int, observe: #Observed, ...}
#StepsReply: {id: int, results: [...#Result], ...}
// the kinds this version names are: bad-request (a request the adapter cannot read or that is out of range or out of order), unsupported (an op or a capability it has not),
// not-found (a name or a handle it does not know), internal (its own failure); the tool reads any other kind as an error too, and prints it
#ErrorReply: {id: int, error: {kind: string, message: string, ...}, ...}
