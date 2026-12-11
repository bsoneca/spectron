// The order cancellation's rules (flows/cancel-app/rules.js) with the late cancel's reducer reading a payload field it did not declare.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
  keepShipment: ({context, event}) => ({...context, shipped_at: event.canceled_at !== ABSENT ? context.shipped_at : context.shipped_at}),
};
