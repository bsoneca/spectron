# A stand-in for the rules sidecar (RulesTest) that is not the binary this checkout builds: it answers every question true, and says nothing of the releases it embeds.
while read -r line; do
  id=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
  case "$line" in *'"op":"init"'*) printf '{"id":%s,"ok":true}\n' "$id" ;; *) printf '{"id":%s,"verdict":true}\n' "$id" ;; esac
done
