#!/usr/bin/env bash
# Upload the cloud planner to a cPanel host over SFTP. Settings live in cloud/.deploy.env (not committed):
#   DEPLOY_TARGET=user@host  DEPLOY_KEY=~/.ssh/key  WEB_DIR=mavlink-app  APP_DIR=mavlink-private  CONFIG=/path/to/config.php (first time only)
set -euo pipefail
cd "$(dirname "$0")/.."
source cloud/.deploy.env
{
  echo "-mkdir $APP_DIR"; echo "chmod 700 $APP_DIR"
  [ -n "${CONFIG:-}" ] && { echo "put $CONFIG $APP_DIR/config.php"; echo "chmod 600 $APP_DIR/config.php"; }
  for d in "$WEB_DIR" "$WEB_DIR/assets" "$WEB_DIR/vendor" "$WEB_DIR/vendor/images"; do echo "-mkdir $d"; done
  for f in cloud/web/index.php cloud/web/.htaccess cloud/web/cloud-page.js plan.js plan-core.js airspace.js; do echo "put $f $WEB_DIR/$(basename "$f")"; done
  echo "put index.html $WEB_DIR/app.html"
  echo "put assets/icon.png $WEB_DIR/assets/icon.png"
  for f in vendor/*.js vendor/*.css vendor/images/*; do echo "put $f $WEB_DIR/$f"; done
} | sftp -q -b - -i "$DEPLOY_KEY" -o IdentitiesOnly=yes "$DEPLOY_TARGET"
echo 'Uploaded.'
