# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Purpose

This repository explores different ways of running coding agents remotely. The goal is to test various cloud providers (Cloudflare, Modal, Google Cloud, etc.) as execution environments for agent workloads — comparing their developer experience, performance, cost, and suitability for running tools like Claude Code and opencode.

The related project [orca](https://github.com/beaufour/orca) runs agents primarily locally using Claude Code, with a recent addition for running opencode remotely.

## Build & Dev Commands

- `npm run dev` — local dev server (requires Docker for container)
- `npm run deploy` — deploy to Cloudflare
- `npm run typecheck` — run TypeScript type checking
- `npm run types` — regenerate `worker-configuration.d.ts` from `wrangler.jsonc`

## Architecture

Cloudflare Worker + Durable Object + Container:
- Worker routes `/project/<id>/*` to a Durable Object keyed by project ID
- DO extends `Container` from `@cloudflare/containers`, manages an OpenCode container
- Container runs `opencode serve --port 4096`
- `fetch()` on the Container class auto-starts and proxies HTTP/SSE/WebSocket

## Repository Layout

This repo uses a **bare worktree git structure** (created via `/wt-init`). The bare repo lives at `../bare/` and worktrees are sibling directories at the repo root (`../`). Use `/wt-start` or `/wt-add` to create new worktrees for feature branches.
