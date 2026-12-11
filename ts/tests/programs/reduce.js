// The rules of ts/tests/programs/reduce.json: each is a reducer that returns the whole new context.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  // n grows by the payload's `by`
  add: ({context, event}) => ({...context, n: context.n + event.by}),
  // the flag turns over, and t is written as absent
  flip: ({context}) => ({...context, flag: !context.flag, t: ABSENT}),
  // stamp is the step's time, in milliseconds as pronto hands it
  mark: ({context, event}) => ({...context, stamp: event._time}),
  // n is t, as the rule reads it: an absent t is the sentinel
  copy: ({context}) => ({...context, n: context.t}),
  // reads a field no contract names: the whole context is handed, as pronto hands it
  leak: ({context}) => ({...context, stamp: context.n === undefined ? 7 : context.n}),
  // t as the rule reads it (absent is the sentinel), written to an optional integer: absent in, absent out
  mirror: ({context}) => ({...context, stamp: context.t}),
  // returns the context as it was, writing nothing (the contract names n, and no field is read)
  keep: ({context}) => ({...context}),
  // the key, read from the context
  peekid: ({context}) => ({...context, stamp: context.id === undefined ? 7 : 8}),
  // the step's time (milliseconds) a day on, in the program's unit (hours)
  nextday: ({context, event}) => ({...context, stamp: (event._time + 86400000) / 3600000}),
  // rules that fail, for the cases that edit an action to name them
  throws: () => { throw new Error('the reducer threw'); },
  nonObject: () => 5,
  sneak: ({context}) => ({...context, flag: true}),
  undeclared: ({context}) => ({...context, id: 5}),
  huge: ({context}) => ({...context, n: 9007199254740992}),
  wrongType: ({context}) => ({...context, n: true}),
  peek: ({context, event}) => ({...context, n: event.by}),
};
