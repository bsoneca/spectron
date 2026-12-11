// The order cancellation's rules, as a pronto app writes them (a function body that returns the rules): the two guards of the cancel flows and the reducer of the late cancel.
// A rule is a function of `{context, event}`. A guard answers a boolean; a reducer returns the whole new context, and may change only the fields its contract names (cancel-app.cue,
// `writes`). A rule sees only what the flow declares it reads (`uses`); an optional integer that is absent is Number.MIN_SAFE_INTEGER (pronto has no absent value), and writing it
// back leaves the field absent.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  // the cancel is a permanent one
  isPermanent: ({event}) => event.permanent === true,
  // the cancel's instant is known and not before the shipment's (an absent instant or shipment: no)
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
  // the late cancel leaves the shipment's hour as it was: the field is written back as it was read (an absent hour stays absent)
  keepShipment: ({context}) => ({...context, shipped_at: context.shipped_at}),
};
