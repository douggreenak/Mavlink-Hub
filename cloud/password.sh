#!/usr/bin/env bash
# Show the cloud planner's password, including one changed in the browser. Run on the computer that deploys the site
# (it needs the site's url and hub_key in ~/credentials.md and the reveal key that cloud/deploy.sh made). Also keeps ~/credentials.md up to date.
set -euo pipefail
KEYFILE=${REVEAL_KEY:-$HOME/.config/mavlink-cloud/reveal.pem}
CREDS=${CREDS:-$HOME/credentials.md}
# the value of one line in the "## MAVLink Hub cloud" section
field() { awk -v k="$1:" '/^## /{s=$0} s=="## MAVLink Hub cloud" && $1==k{sub(/^[^ ]* /, ""); print; exit}' "$CREDS"; }
url=$(field url); key=$(field hub_key)
[ -n "$url" ] && [ -n "$key" ] || { echo "No url and hub_key under '## MAVLink Hub cloud' in $CREDS" >&2; exit 1; }
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
# the key goes in through stdin, so it does not show in the list of running programs
printf 'header = "X-Hub-Key: %s"\n' "$key" | curl -sS --fail -m 20 -K - "$url/hub/sealed" >"$d/reply" || { echo "Could not reach $url" >&2; exit 1; }
state=$(python3 -I -c 'import json,sys,base64
r = json.load(open(sys.argv[1]))
if r.get("sealed"): open(sys.argv[2], "wb").write(base64.b64decode(r["sealed"]))
print("sealed" if r.get("sealed") else "lost" if r["changed"] else "setup")' "$d/reply" "$d/sealed")
case $state in
  setup) pass=$(field password); [ -n "$pass" ] || { echo 'The password has not been changed since setup, and it is not recorded here.' >&2; exit 1; }
         echo "$pass"; exit 0 ;;
  lost) echo 'The site could not keep a readable copy of this password.' >&2; exit 1 ;;
esac
pass=$(openssl pkeyutl -decrypt -inkey "$KEYFILE" -pkeyopt rsa_padding_mode:oaep -in "$d/sealed")
# record it where the other shared logins are
[ -f "$CREDS" ] && PASS="$pass" python3 -I - "$CREDS" <<'PY'
import os, re, sys
p = sys.argv[1]; text = open(p).read(); new = os.environ['PASS']
out = re.sub(r'(^## MAVLink Hub cloud\n(?:(?!^## ).*\n)*?password: ).*$', lambda m: m.group(1) + new, text, count=1, flags=re.M)
if out != text: open(p, 'w').write(out)
PY
printf '%s\n' "$pass"
