// The order cancellation's rules (flows/cancel-app/rules.js) with the late cancel's reducer reading a payload field its contract does not name.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
  recordLate: ({context, event}) => ({...context, canceled_late_at: event.permanent ? 0 : event.canceled_at}),
};
