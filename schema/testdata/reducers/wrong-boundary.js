// The order cancellation's rules (flows/cancel-app/rules.js) with the late cancel's reducer wrong at the boundary: it writes 0 where the cancel's instant is 1, the boundary the late cancel's trace pins.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
  recordLate: ({context, event}) => ({...context, canceled_late_at: event.canceled_at === 1 ? 0 : event.canceled_at}),
};
