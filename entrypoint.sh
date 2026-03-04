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

exec agentapi server -p 4096 --allowed-hosts "*" --allowed-origins "*" -- claude --continue
