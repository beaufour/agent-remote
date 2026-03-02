# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Purpose

This repository explores different ways of running coding agents remotely. The goal is to test various cloud providers (Cloudflare, Modal, Google Cloud, etc.) as execution environments for agent workloads — comparing their developer experience, performance, cost, and suitability for running tools like Claude Code and opencode.

The related project [orca](https://github.com/beaufour/orca) runs agents primarily locally using Claude Code, with a recent addition for running opencode remotely.

## Build & Dev Commands

**Always run `npm install` first** — wrangler and other tools are devDependencies and won't work without it.

- `npm install` — install dependencies (required before any other command)
- `npm run dev` — local dev server (requires Docker for container)
- `npm run deploy` — deploy to Cloudflare
- `npm run typecheck` — run TypeScript type checking
- `npm run types` — regenerate `worker-configuration.d.ts` from `wrangler.jsonc`
- `./scripts/set-secrets.sh` — upload secrets from `.dev.vars` to Cloudflare

## Architecture

Cloudflare Worker + Durable Object + Container supporting two agent backends:

### Routing

All requests require a `Bearer` token in the `Authorization` header.

- `GET /` — health check listing available agents
- `/opencode/<id>/*` — proxy to OpenCode container (keyed by project ID)
- `/claude/<id>/*` — proxy to Claude Code container (keyed by project ID)

### OpenCode Backend

- `OpenCodeSession` DO extends `Container`, manages an OpenCode container
- Container runs `opencode serve --port 4096`
- Exposes OpenCode's REST API (sessions, messages, permissions, SSE events)

### Claude Code Backend

- `ClaudeCodeSession` DO extends `Container`, manages a Claude Code container
- Container runs [AgentAPI](https://github.com/coder/agentapi) wrapping `claude` CLI on port 4096
- AgentAPI exposes: `GET /messages`, `POST /message`, `GET /status`, `GET /events` (SSE)
- Each container is a single session (no multi-session support)
- `entrypoint.sh` pre-populates `~/.claude.json` to skip onboarding, folder trust, and API key prompts
- Permissions configured via `settings.json` baked into the container image:
  - All tools auto-allowed (Bash, Read, Edit, Write, etc.) — no prompts
  - A `PreToolUse` hook (`guard-remote-writes.sh`) blocks `git push` and `gh pr/issue` commands, telling Claude to ask the user for approval first

### Common

- Both DOs auto-start containers on first request, sleep after 10 minutes idle
- `fetch()` on the Container class handles proxying HTTP/SSE/WebSocket

## Infrastructure

Infrastructure (Cloudflare Access, etc.) is managed via Terraform in `terraform/`. Always configure through Terraform if possible rather than making manual changes in dashboards.

- Credentials are in `.dev.vars` (loaded via `terraform/.envrc` with direnv)
- To run terraform without direnv: `set -a && source ../.dev.vars && set +a && terraform <command>`
- State is stored in Cloudflare R2 — requires `terraform init -backend-config=backend.conf`

## Repository Layout

This repo uses a **bare worktree git structure** (created via `/wt-init`). The bare repo lives at `../bare/` and worktrees are sibling directories at the repo root (`../`). Use `/wt-start` or `/wt-add` to create new worktrees for feature branches.
