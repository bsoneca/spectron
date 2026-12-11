// isLate written the natural way, with no case for an absent value: pronto has none, so an absent integer is Number.MIN_SAFE_INTEGER and this is true
// where the data flow's guard (false on an absent field) is not. The rows that replay the code against it must fail.
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({context, event}) => event.canceled_at >= context.shipped_at,
};
