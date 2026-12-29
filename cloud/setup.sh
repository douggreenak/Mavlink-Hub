#!/usr/bin/env bash
# First-time settings for the cloud site: makes a password and a hub key, and writes config.php with only their hashes.
#   cloud/setup.sh <private folder>      (prints the password and key once: keep them somewhere safe)
# Needs php, or docker.
set -euo pipefail
out=${1:?usage: setup.sh <private folder>}
mkdir -p "$out"
[ -e "$out/config.php" ] && { echo "$out/config.php already exists; delete it first to make new ones." >&2; exit 1; }
rand() { LC_ALL=C tr -dc 'abcdefghjkmnpqrstuvwxyz23456789' </dev/urandom | head -c "$1" || true; }
pass=$(rand 16); key=$(rand 40)
if command -v php >/dev/null; then run=(php); else run=(docker run --rm -i php:8.3-cli php); fi
printf '<?php [$p, $k] = explode("\\n", trim(stream_get_contents(STDIN))); echo "<?php\\nreturn " . var_export(["password_hash" => password_hash($p, PASSWORD_DEFAULT), "hub_key_hash" => password_hash($k, PASSWORD_DEFAULT)], true) . ";\\n";' > "$out/.hash.php"
if [ "${run[0]}" = php ]; then printf '%s\n%s\n' "$pass" "$key" | php "$out/.hash.php" > "$out/config.php"
else printf '%s\n%s\n' "$pass" "$key" | docker run --rm -i -v "$(cd "$out" && pwd):/w:ro" php:8.3-cli php /w/.hash.php > "$out/config.php"; fi
rm "$out/.hash.php"; chmod 600 "$out/config.php"
echo "password: $pass"
echo "hub_key: $key"
