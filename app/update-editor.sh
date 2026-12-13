#!/bin/bash
# Rebuilds the Scratch-style editor (gui/) and copies it into the app.
set -e
cd "$(dirname "$0")/../gui"
NODE_OPTIONS="--openssl-legacy-provider --max-old-space-size=6144" npm run build
rm -rf ../app/editor
cp -r build ../app/editor
echo "Editor copied to app/editor"
