// isPermanent reads a payload field it did not declare (canceled_at): pronto's contract refuses the read.
return {
  isPermanent: ({event}) => event.canceled_at === 1,
  isLate: ({context, event}) => event.canceled_at >= context.shipped_at,
};
