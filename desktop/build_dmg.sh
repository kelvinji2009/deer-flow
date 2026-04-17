#!/bin/bash
export PATH="/Users/kelvinji/.nvm/versions/node/v22.20.0/bin:/opt/homebrew/bin:$PATH"
export CSC_IDENTITY_AUTO_DISCOVERY=false

echo "🚀 Starting DeerFlow DMG Build..."
cd "$(dirname "$0")"
pnpm build
