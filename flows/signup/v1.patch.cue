// The one change to v1-keyed.json: the code takes the newest check by creation time,
// where v1-keyed.json reads the highest key. (v2 has no read.)
machines: contact_check: setup: reads: recent_completed: orderBy: "created_at"
