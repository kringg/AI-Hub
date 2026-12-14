#!/usr/bin/env bash
# Deploys AI Hub to the shared host.
#   app code -> ~/private/claude-hub/app   (outside the web root; data/ and config.php are kept)
#   web root -> ~/www/ai                   (static shell + api.php front controller; php.ini is kept)
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=${HUB_SSH_HOST:-kringg}
WEBROOT=${HUB_WEBROOT:-www/ai}
SSH=(ssh -o BatchMode=yes -o ControlMaster=auto -o ControlPath="${TMPDIR:-/tmp}/hub-ssh-%r@%h" -o ControlPersist=5m "$HOST")

echo "Deploying to $HOST:~/$WEBROOT"
# Package the extension for download from Settings (served to signed-in users via /api/extension.zip).
ZIP=$(mktemp -d)/ai-hub-extension.zip
(cd extension && zip -qrX "$ZIP" . -x '.*' -x '*/.*')
"${SSH[@]}" 'mkdir -p ~/private/claude-hub && cat > ~/private/claude-hub/ai-hub-extension.zip' < "$ZIP"
rm -rf "$(dirname "$ZIP")"
COPYFILE_DISABLE=1 tar czf - -C server app public | "${SSH[@]}" 'cat > ~/private/.hub-deploy.tgz'
"${SSH[@]}" "WEBROOT='$WEBROOT' bash -s" <<'REMOTE'
set -euo pipefail
STAGE=$(mktemp -d ~/private/.hub-stage.XXXXXX)
trap 'rm -rf "$STAGE" ~/private/.hub-deploy.tgz' EXIT
tar xzf ~/private/.hub-deploy.tgz -C "$STAGE"
for f in "$STAGE"/app/*.php "$STAGE"/public/api.php; do php84.cli -l "$f" >/dev/null; done

mkdir -p ~/private/claude-hub/data
chmod 700 ~/private/claude-hub ~/private/claude-hub/data
# Keep a copy of the database before new code (and any schema migration) goes live; keep the last 5.
if [ -f ~/private/claude-hub/data/hub.sqlite ]; then
  mkdir -p ~/private/claude-hub/data/backups
  sqlite3 ~/private/claude-hub/data/hub.sqlite ".backup '$HOME/private/claude-hub/data/backups/hub-$(date +%Y%m%d-%H%M%S).sqlite'"
  ls -1t ~/private/claude-hub/data/backups/hub-*.sqlite | tail -n +6 | xargs -r rm -f
fi
rm -rf ~/private/claude-hub/app.new
cp -R "$STAGE/app" ~/private/claude-hub/app.new
rm -rf ~/private/claude-hub/app.old
[ -d ~/private/claude-hub/app ] && mv ~/private/claude-hub/app ~/private/claude-hub/app.old
mv ~/private/claude-hub/app.new ~/private/claude-hub/app
rm -rf ~/private/claude-hub/app.old

W=~/"$WEBROOT"
# First deploy: keep the hosting panel's placeholder pages out of the way (not deleted).
for f in index.php missing.html; do
  if [ -f "$W/$f" ] && ! grep -qE "(AI|Claude) Hub" "$W/$f"; then
    mkdir -p ~/private/claude-hub/placeholder-backup
    mv "$W/$f" ~/private/claude-hub/placeholder-backup/
  fi
done
cp -R "$STAGE"/public/. "$W"/
echo "Deployed. Server-side status:"
php84.cli ~/private/claude-hub/app/cli.php status || true
REMOTE
