// What this binary may do shrinks as it goes. It is built with permission to read and write files and nothing else (no network, no subprocess, no other
// environment than SES's own settings); each verb gives up what it no longer needs, so the author's rules run in a process that cannot write, and, once the
// rules are compiled, cannot read either. A permission given up is not asked for again: the binary is built with no prompt.

/** Gives up permissions for the rest of the process: what this binary does not need to do next, it is not able to do. */
export function giveUp(...names: ("read" | "write")[]) {
  for (const name of names) Deno.permissions.revokeSync({ name });
}

/** What the process may still do, as one line: `--permissions` of a verb prints it (to stderr) while the checks run, so that a test can see what the rules are run with. */
export function permissionLine(): string {
  const may = (name: "read" | "write") => (Deno.permissions.querySync({ name }).state === "granted" ? "yes" : "no");
  return `may read: ${may("read")}, may write: ${may("write")}`;
}
