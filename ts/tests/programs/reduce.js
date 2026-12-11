// The rules of ts/tests/programs/reduce.json: each is a reducer that returns the whole new context.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  // n grows by the payload's `by`
  add: ({context, event}) => ({...context, n: context.n + event.by}),
  // the flag turns over, and t is written as absent
  flip: ({context}) => ({...context, flag: !context.flag, t: ABSENT}),
  // stamp is the step's time
  mark: ({context, event}) => ({...context, stamp: event._time}),
  // n is t, as the rule reads it: an absent t is the sentinel
  copy: ({context}) => ({...context, n: context.t}),
  // reads a field it did not declare: the kernel hands it nothing, and the translation of the oracle hands it the whole state
  leak: ({context}) => ({...context, stamp: context.n === undefined ? 7 : context.n}),
  // rules that fail, for the cases that edit an action to name them
  throws: () => { throw new Error('the reducer threw'); },
  nonObject: () => 5,
  sneak: ({context}) => ({...context, flag: true}),
  undeclared: ({context}) => ({...context, id: 5}),
  huge: ({context}) => ({...context, n: 9007199254740992}),
  wrongType: ({context}) => ({...context, n: true}),
  peek: ({context, event}) => ({...context, n: event.by}),
};
