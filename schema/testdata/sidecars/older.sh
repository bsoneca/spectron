# A stand-in for the rules sidecar (RulesTest) built from other releases: it says so in its initialisation, and answers every question true.
while read -r line; do
  id=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
  case "$line" in *'"op":"init"'*) printf '{"id":%s,"ok":true,"pins":{"pronto":"v0.0.1","omnishell":"vTest"}}\n' "$id" ;; *) printf '{"id":%s,"verdict":true}\n' "$id" ;; esac
done
