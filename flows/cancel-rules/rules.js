// The order cancellation guards, written as pronto rules: the same two guards as flows/cancel/shared.cue's data specs, in the form a pronto app's
// rules file takes (a function body that returns the rules). A rule is a function of `{context, event}` that answers a boolean: it is handed the whole context and the payload fields the chart's contract for the guard
// lets it read (`reads` of `setup.guards`, in flows/cancel/shared.cue). An optional integer that is absent is Number.MIN_SAFE_INTEGER (pronto has no absent value).
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  // the cancel is a permanent one
  isPermanent: ({event}) => event.permanent === true,
  // the cancel's instant is known and not before the shipment's (an absent instant or shipment: no)
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
};
