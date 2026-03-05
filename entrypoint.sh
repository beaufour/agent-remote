#!/bin/bash
# Pre-populate .claude.json to skip all interactive prompts, then start AgentAPI.
#
# Claude Code's first-run flow has three interactive prompts:
#   1. Onboarding wizard (theme + login) — skipped via hasCompletedOnboarding
#   2. Folder trust dialog — skipped via projects["/workspace"].hasTrustDialogAccepted
#   3. API key confirmation — skipped via customApiKeyResponses.approved
#
# The API key suffix must be extracted at runtime since it's an env var.

KEY_SUFFIX=""
if [ -n "$ANTHROPIC_API_KEY" ]; then
  KEY_SUFFIX=$(echo -n "$ANTHROPIC_API_KEY" | tail -c 20)
fi

cat > /root/.claude.json << EOF
{
  "hasCompletedOnboarding": true,
  "customApiKeyResponses": {
    "approved": ["${KEY_SUFFIX}"],
    "rejected": []
  },
  "projects": {
    "/workspace": {
      "allowedTools": [],
      "hasTrustDialogAccepted": true
    }
  }
}
EOF

# Start exec-proxy in background (reverse proxies to AgentAPI on 4097)
node /exec-proxy.js &

# Wait for proxy to be ready
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:4096/ >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

# Resume previous conversation if one exists, otherwise start fresh.
# Claude Code stores conversations as JSONL files under ~/.claude/projects/.
CLAUDE_ARGS=""
if find /root/.claude/projects -name "*.jsonl" -print -quit 2>/dev/null | grep -q .; then
  CLAUDE_ARGS="--continue"
fi

exec agentapi server -p 4097 --allowed-hosts "*" --allowed-origins "*" -- claude $CLAUDE_ARGS
