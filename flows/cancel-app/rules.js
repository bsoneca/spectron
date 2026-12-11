// The order cancellation's rules, as a pronto app writes them (a function body that returns the rules): the two guards of the cancel flows and the reducer of the late cancel, each named like
// the guard or action it decides. A rule is a function of `{context, event}`: it is handed the whole context and the payload fields the chart's contract for it lets it read
// (`setup.guards.<name>.reads`, `setup.actions.<name>.reads`); a guard answers a boolean, a reducer returns the whole new context and may change only the fields its contract writes
// (`setup.actions.<name>.writes`). An optional integer that is absent is Number.MIN_SAFE_INTEGER (pronto has no absent value), and writing it back leaves the field absent.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  // the cancel is a permanent one
  isPermanent: ({event}) => event.permanent === true,
  // the cancel's instant is known and not before the shipment's (an absent instant or shipment: no)
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
  // the late cancel records its instant
  recordLate: ({context, event}) => ({...context, canceled_late_at: event.canceled_at}),
};
