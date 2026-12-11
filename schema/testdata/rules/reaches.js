// isLate reaches for the clock of the host, which a Jessie rule may not.
return {
  isPermanent: ({event}) => event.permanent === true,
  isLate: () => Date.now() > 0,
};
