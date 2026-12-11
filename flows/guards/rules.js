// The reducers of the `reduced` machine of flows/guards/guards.cue, each doing what the data steps of `written` do (same names), and `bump`, which data cannot say. A reducer is a function of
// `{context, event}` that returns the whole new context; `event._time` is in milliseconds, and the clock of this flow is in hours. An optional integer that is absent is Number.MIN_SAFE_INTEGER.
return {
  // a literal, and a flag
  lit: ({context}) => ({...context, a: 2, flag: true}),
  // a payload field copied (an absent one is written as absent)
  copy: ({context, event}) => ({...context, a: event.n}),
  // the clock, in the flow's unit
  stamp: ({context, event}) => ({...context, c: event._time / 3600000}),
  // a field read back from the one written just before
  readback: ({context, event}) => ({...context, a: event.n, c: event.n}),
  // a field copied from another that may be absent (absent in, absent out)
  mirror: ({context}) => ({...context, c: context.a}),
  // arithmetic
  bump: ({context}) => ({...context, b: context.b + 1}),
};
