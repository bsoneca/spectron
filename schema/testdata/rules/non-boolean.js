// isLate answers a number, not a boolean.
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: ({event}) => event.canceled_at,
};
