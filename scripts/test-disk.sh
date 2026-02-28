#!/usr/bin/env bash
# Test that the Claude container has enough disk for Rust projects.
# Sends a clone+check task and polls until completion.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/../.dev.vars"

BASE="https://agent-remote.allan-beaufour.workers.dev"
PROJECT_ID="${1:-disk-test-$(date +%s)}"
POLL_INTERVAL=10

echo "Using project ID: $PROJECT_ID"
echo "Base URL: $BASE/claude/$PROJECT_ID"
echo ""

# Wait for container to be ready (cold start can take a while)
echo ">>> Waiting for container to be ready..."
for i in $(seq 1 30); do
  HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' \
    "$BASE/claude/$PROJECT_ID/status" \
    -H "Authorization: Bearer $AUTH_TOKEN")
  if [ "$HTTP_CODE" = "200" ]; then
    echo "  Container ready."
    break
  fi
  echo "  Not ready yet (HTTP $HTTP_CODE), retrying in 10s... ($i/30)"
  sleep 10
done

# Send the task (retry a few times in case agent isn't in waiting state yet)
echo ">>> Sending task..."
for i in $(seq 1 5); do
  RESPONSE=$(curl -s -w '\n%{http_code}' -X POST "$BASE/claude/$PROJECT_ID/message" \
    -H "Authorization: Bearer $AUTH_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
      "content": "Clone https://github.com/beaufour/orca, then in the cloned repo run `npm install` followed by `npm run check`. Report the full output of `npm run check` and whether it succeeded or failed.",
      "type": "user"
    }')
  HTTP_CODE=$(echo "$RESPONSE" | tail -1)
  BODY=$(echo "$RESPONSE" | sed '$d')
  if [ "$HTTP_CODE" = "200" ] || [ "$HTTP_CODE" = "201" ]; then
    echo "$BODY" | jq . 2>/dev/null || echo "$BODY"
    break
  fi
  echo "  Send failed (HTTP $HTTP_CODE), retrying in 10s... ($i/5)"
  echo "  $BODY"
  sleep 10
done
echo ""

# Poll for completion
echo ">>> Polling for completion (every ${POLL_INTERVAL}s)..."
while true; do
  STATUS=$(curl -s "$BASE/claude/$PROJECT_ID/status" \
    -H "Authorization: Bearer $AUTH_TOKEN" | jq -r '.status // "unknown"')

  echo "  status: $STATUS"

  if [ "$STATUS" = "stable" ]; then
    echo ""
    echo ">>> Agent finished. Fetching last messages..."
    curl -sf "$BASE/claude/$PROJECT_ID/messages" \
      -H "Authorization: Bearer $AUTH_TOKEN" \
      | jq -r '.messages[-3:][].content' 2>/dev/null \
      || curl -sf "$BASE/claude/$PROJECT_ID/messages" \
           -H "Authorization: Bearer $AUTH_TOKEN" | jq '.messages[-3:]'
    break
  fi

  sleep "$POLL_INTERVAL"
done
