// A rule that reads the clock (declared by the guard: `clock`): `_time` is the step's time, in the program's hours.
return {
  isPermanent: ({event}) => event._time >= 2,
  isLate: () => false,
};
