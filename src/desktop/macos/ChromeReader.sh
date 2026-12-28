#!/bin/sh
set -eu

SCRIPT_PATH="$0"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$SCRIPT_PATH")" && pwd)"
CONTENTS_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
APP_DIR="$RESOURCES_DIR/app"
MACOS_JXA="$RESOURCES_DIR/macos/app.jxa"

if [ ! -f "$MACOS_JXA" ]; then
  echo "Chrome Reader macOS host script missing: $MACOS_JXA" >&2
  exit 1
fi

export CHROME_READER_RESOURCES="$RESOURCES_DIR"
export CHROME_READER_APP_DIR="$APP_DIR"

exec /usr/bin/osascript -l JavaScript "$MACOS_JXA" "$@"
