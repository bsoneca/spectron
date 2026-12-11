# A stand-in for the rules sidecar (RulesTest): it answers the `permanent` of each question and echoes its id.
n=0
while read -r line; do
  n=$((n + 1))
  id=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
  case "$line" in *'"permanent":true'*) v=true ;; *) v=false ;; esac
  case "$line" in *'"op":"init"'*) printf '{"id":%s,"ok":true,"pins":{"pronto":"vTest","omnishell":"vTest"}}\n' "$id"; continue ;; esac
  # the first question is answered with the id of another one, as a late answer would be
  if [ "$n" = 2 ]; then printf '{"id":%s,"verdict":true}\n' "$((id + 7))"; else printf '{"id":%s,"verdict":%s}\n' "$id" "$v"; fi
done
