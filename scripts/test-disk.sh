#!/usr/bin/env bash
# Test that the Claude container has enough disk for Rust projects.
# Sends a clone+check task and polls until completion.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/../.dev.vars"

BASE="https://agent-remote.allan-beaufour.workers.dev"
PROJECT_ID="${1:-disk-test-$(date +%s)}"

echo "Using project ID: $PROJECT_ID"
echo "Base URL: $BASE/claude/$PROJECT_ID"
echo ""

# Send the task — container.fetch() blocks until the container is ready,
# so no need to poll /status first. Retry in case AgentAPI hasn't started yet.
echo ">>> Sending task (container will auto-start on first request)..."
for i in $(seq 1 10); do
  RESPONSE=$(curl -s --max-time 120 -w '\n%{http_code}' -X POST "$BASE/claude/$PROJECT_ID/message" \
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
  echo "  Send failed (HTTP $HTTP_CODE), retrying in 10s... ($i/10)"
  echo "  $BODY"
  sleep 10
done
echo ""

# Wait for completion via SSE events instead of polling
echo ">>> Waiting for completion via SSE..."
EVENT_TYPE=""
while IFS= read -r line; do
  if [[ "$line" == event:* ]]; then
    EVENT_TYPE="${line#event: }"
  elif [[ "$line" == data:* ]] && [ "$EVENT_TYPE" = "status_change" ]; then
    STATUS=$(echo "${line#data: }" | jq -r '.status // ""')
    echo "  status: $STATUS"
    if [ "$STATUS" = "stable" ]; then
      break
    fi
  elif [ -z "$line" ]; then
    EVENT_TYPE=""
  fi
done < <(curl -sfN --max-time 600 "$BASE/claude/$PROJECT_ID/events" \
  -H "Authorization: Bearer $AUTH_TOKEN")

echo ""
echo ">>> Agent finished. Fetching last messages..."
curl -sf "$BASE/claude/$PROJECT_ID/messages" \
  -H "Authorization: Bearer $AUTH_TOKEN" \
  | jq -r '.messages[-3:][].content' 2>/dev/null \
  || curl -sf "$BASE/claude/$PROJECT_ID/messages" \
       -H "Authorization: Bearer $AUTH_TOKEN" | jq '.messages[-3:]'
