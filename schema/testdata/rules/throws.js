// isLate throws.
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: () => { throw new Error("the rule threw"); },
};
