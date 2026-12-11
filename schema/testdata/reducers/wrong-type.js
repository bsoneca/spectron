// The order cancellation's rules (flows/cancel-app/rules.js) with the late cancel's reducer writing a boolean to an integer field.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
  recordLate: ({context}) => ({...context, canceled_late_at: true}),
};
