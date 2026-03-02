#!/usr/bin/env bash
#
# Symlinks untracked config files from a source worktree (e.g. main) into
# the current worktree. Run from the new worktree directory.
#
# Usage: ./scripts/setup-worktree.sh <path-to-main>

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <path-to-main-worktree>"
  exit 1
fi

main="$(cd "$1" && pwd)"

if [[ ! -d "$main" ]]; then
  echo "Error: $main does not exist"
  exit 1
fi

symlink() {
  local src="$main/$1"
  local dst="$1"

  if [[ ! -e "$src" ]]; then
    echo "SKIP $1 (not found in main)"
    return
  fi

  mkdir -p "$(dirname "$dst")"

  if [[ -L "$dst" ]]; then
    echo "OK   $1 (already symlinked)"
  elif [[ -e "$dst" ]]; then
    echo "SKIP $1 (regular file already exists)"
  else
    ln -s "$src" "$dst"
    echo "LINK $1"
  fi
}

symlink .dev.vars
symlink terraform/terraform.tfvars
symlink terraform/.envrc
symlink terraform/backend.conf
