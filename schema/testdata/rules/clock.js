// A rule that reads the clock (declared by the guard: `clock`): `_time` is the step's time in milliseconds (the program's clock is in hours).
return {
  isPermanent: ({event}) => event._time >= 2 * 3600000,
  isLate: () => false,
};
