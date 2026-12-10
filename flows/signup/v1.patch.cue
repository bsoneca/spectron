// patches: v1-keyed.cue
// The one change to v1-keyed: the code takes the newest check by creation time, where v1-keyed reads the highest key. (v2 has no read.)
// `rules` stays v1: it is the same rules, read two ways.
package spectron

flow: machines: contact_check: reads: recent_completed: orderBy: "created_at"
