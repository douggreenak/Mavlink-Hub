#!/usr/bin/env bash
# Show the cloud planner's password, including one changed in the browser. Run on the computer that deploys the site
# (it needs cloud/.deploy.env and the reveal key that cloud/deploy.sh made). Also keeps ~/credentials.md up to date.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
source ./.deploy.env
KEYFILE=${REVEAL_KEY:-$HOME/.config/mavlink-cloud/reveal.pem}
CREDS=${CREDS:-$HOME/credentials.md}
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
# One connection for both (hosts block computers that connect over and over). The listing tells "never changed" apart from
# "could not connect".
files=$(printf 'ls -1 %s\n-get %s/password.json %s/password.json\n' "$APP_DIR" "$APP_DIR" "$d" |
  sftp -q -b - -o ConnectTimeout=20 -o ServerAliveInterval=10 -i "$DEPLOY_KEY" -o IdentitiesOnly=yes "$DEPLOY_TARGET" 2>"$d/err") ||
  { echo 'Could not connect to the web host. If you have just connected several times, wait a few minutes.' >&2; exit 1; }
if ! grep -q '/password\.json$' <<<"$files"; then
  pass=$(awk '/^## /{s=$0} s=="## MAVLink Hub cloud" && /^password:/{print $2}' "$CREDS" 2>/dev/null || true)
  [ -n "$pass" ] || { echo 'The password has not been changed since setup, and it is not recorded here.' >&2; exit 1; }
  echo "$pass"; exit 0
fi
python3 -I -c 'import json,sys,base64; s=json.load(open(sys.argv[1])).get("sealed"); s or sys.exit("The site could not keep a readable copy of this password."); open(sys.argv[2],"wb").write(base64.b64decode(s))' "$d/password.json" "$d/sealed"
pass=$(openssl pkeyutl -decrypt -inkey "$KEYFILE" -pkeyopt rsa_padding_mode:oaep -in "$d/sealed")
# record it where the other shared logins are
[ -f "$CREDS" ] && PASS="$pass" python3 -I - "$CREDS" <<'PY'
import os, re, sys
p = sys.argv[1]; text = open(p).read(); new = os.environ['PASS']
out = re.sub(r'(^## MAVLink Hub cloud\n(?:(?!^## ).*\n)*?password: ).*$', lambda m: m.group(1) + new, text, count=1, flags=re.M)
if out != text: open(p, 'w').write(out)
PY
printf '%s\n' "$pass"
