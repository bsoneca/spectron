// The messages of `spectron-adapter/1` (docs/adapter-protocol.md): JSON lines over the adapter's stdin and stdout. A request is vetted against #Request, and a reply
// against the definition of the request's op (#HelloReply, #OkReply, #VariantsReply, #ResetReply, #ObserveReply, #StepsReply) or #ErrorReply, e.g.
//   cue vet -c -d '#StepsReply' schema/adapter.cue replies.jsonl
// The definitions are closed: a key they do not name is refused here, and ignored by the tool (an adapter may add keys a later version names).
package spectron

#Int: int & >=-9007199254740991 & <=9007199254740991
#Key: int & >=-2147483648 & <=2147483647

// a value of a field, a payload entry or an input: an integer or a boolean
#Value: #Int | bool

#Capability: "snapshot" | "points" | "pause" | "fault" | "fingerprint" | "batch" | "variants" | "decide"

// ---- the commands, as the specification's kernel writes them

#Cmd: {create: {machine: string, key: #Key, input: [string]: #Value, state?: string}} |
	{send: {machine: string, key: #Key, event: string, payload: [string]: #Value}} |
	{env: {machine: string, key: #Key, event: string}} |
	{advance: #Int}

// ---- requests

#Hello: {id: int, op: "hello", protocol: =~"^spectron-adapter/[0-9]+$", tool: string, program: string}
#Open: {id: int, op: "open", adapter: string, mutant?: string}
#Variants: {id: int, op: "variants", cmds: [...#Cmd]}
#Reset: {id: int, op: "reset"}
#Observe: {id: int, op: "observe"}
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
#Steps: {id: int, op: "steps", items: [...#Item], release?: [...int]}
#Release: {id: int, op: "release", snaps: [...int]}
#Bye: {id: int, op: "bye"}
// reserved: an adapter answers an error of kind `unsupported`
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
	calls?:       [...{label: string}]
	injected?:    string
	observe?:     #Observed
	fingerprint?: string
	snap?:        int
}

#HelloReply: {
	id:              int
	protocol:        =~"^spectron-adapter/[0-9]+$"
	implementation?: string
	program?:        string
	adapters: [string]: {capabilities: [...#Capability], mutants?: [...string], sources?: [...string]}
}
#OkReply: {id: int, ok: true}
#VariantsReply: {id: int, variants: [...[...string]]}
#ResetReply: {id: int, snap: int, fingerprint: string, observe: #Observed}
#ObserveReply: {id: int, observe: #Observed}
#StepsReply: {id: int, results: [...#Result]}
#ErrorReply: {id: int, error: {kind: string, message: string}}
