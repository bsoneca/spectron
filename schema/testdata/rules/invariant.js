// A rule named `invariant`: the rules file's whole-state function, which the sidecar replaces, so it is refused.
return {
  invariant: ({event}) => event.permanent === true,
  isLate: () => false,
};
