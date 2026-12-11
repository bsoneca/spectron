// The order cancellation's rules (flows/cancel-app/rules.js) with the late cancel's reducer wrong at the boundary: it writes the shipment's hour minus one when the hour is 1, where the right value is the hour as it was.
const ABSENT = Number.MIN_SAFE_INTEGER;
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({context, event}) => event.canceled_at !== ABSENT && context.shipped_at !== ABSENT && event.canceled_at >= context.shipped_at,
  keepShipment: ({context}) => ({...context, shipped_at: context.shipped_at === 1 ? 0 : context.shipped_at}),
};
