#!/usr/bin/env bash
set -euo pipefail

BUCKET_NAME="agent-remote-tfstate"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
BACKEND_CONF="$PROJECT_DIR/terraform/backend.conf"
DEV_VARS="$PROJECT_DIR/.dev.vars"

# Load CLOUDFLARE_ACCOUNT_ID from .dev.vars if not already set
if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" && -f "$DEV_VARS" ]]; then
  CLOUDFLARE_ACCOUNT_ID=$(grep '^CLOUDFLARE_ACCOUNT_ID=' "$DEV_VARS" | cut -d= -f2-)
fi

if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
  echo "Error: CLOUDFLARE_ACCOUNT_ID not set. Add it to .dev.vars or export it."
  exit 1
fi

# Create R2 bucket (idempotent — wrangler errors if it already exists, which is fine)
echo "Creating R2 bucket '$BUCKET_NAME'..."
if npx wrangler r2 bucket create "$BUCKET_NAME" 2>&1; then
  echo "Bucket created."
else
  echo "Bucket may already exist (this is fine)."
fi

# Generate backend.conf
echo ""
echo "Generating $BACKEND_CONF ..."
cat > "$BACKEND_CONF" <<EOF
endpoints = { s3 = "https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com" }
access_key = "<R2_ACCESS_KEY_ID>"
secret_key = "<R2_SECRET_ACCESS_KEY>"
EOF
echo "Done."

# Print next steps
echo ""
echo "============================================"
echo "  Next steps"
echo "============================================"
echo ""
echo "1. Create an R2 API token in the Cloudflare dashboard:"
echo "   https://dash.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/r2/api-tokens"
echo ""
echo "   - Permission: Object Read & Write"
echo "   - Scope: Apply to specific bucket → $BUCKET_NAME"
echo ""
echo "2. Edit $BACKEND_CONF and fill in access_key / secret_key"
echo ""
echo "3. Initialize Terraform with the R2 backend:"
echo "   cd terraform && terraform init -backend-config=backend.conf"
echo ""
