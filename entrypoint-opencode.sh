#!/bin/bash

# Configure git to use GITHUB_TOKEN for cloning (handles both SSH and HTTPS URLs)
if [ -n "$GITHUB_TOKEN" ]; then
  git config --global url."https://x-access-token:${GITHUB_TOKEN}@github.com/".insteadOf "https://github.com/"
  git config --global url."https://x-access-token:${GITHUB_TOKEN}@github.com/".insteadOf "git@github.com:"
fi

# Run init script if provided (e.g., git clone + branch creation)
if [ -n "$INIT_SCRIPT" ]; then
  eval "$INIT_SCRIPT"
fi

exec opencode serve --port 4096 --hostname 0.0.0.0
