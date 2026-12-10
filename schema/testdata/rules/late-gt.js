// isLate is wrong at the boundary: `>` where the data flow has `>=`. The cancel at the shipment's own hour is then not late.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at > context.shipped_at,
};
