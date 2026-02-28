#!/bin/bash
set -euo pipefail

# Reads secrets from .dev.vars and uploads them as Cloudflare Worker secrets.
# Usage: ./scripts/set-secrets.sh [path-to-dev-vars]

DEV_VARS="${1:-.dev.vars}"

if [ ! -f "$DEV_VARS" ]; then
  echo "Error: $DEV_VARS not found. Copy .dev.vars.example to .dev.vars and fill in your values."
  exit 1
fi

SECRETS=(ANTHROPIC_API_KEY AUTH_TOKEN GITHUB_TOKEN)

for secret in "${SECRETS[@]}"; do
  value=$(grep "^${secret}=" "$DEV_VARS" | cut -d= -f2-)
  if [ -z "$value" ]; then
    echo "Warning: $secret not found in $DEV_VARS, skipping"
    continue
  fi
  echo "$value" | npx wrangler secret put "$secret"
done
