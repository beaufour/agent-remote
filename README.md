# agent-remote

Remote execution environment for coding agents on Cloudflare Workers + Containers. Supports [Claude Code](https://claude.ai/code) and [OpenCode](https://opencode.ai) as agent backends.

Used by [orca](https://github.com/beaufour/orca) as a remote backend for running coding agents in the cloud instead of locally.

## Architecture

```mermaid
graph TB
    Client["Client (orca)"]

    subgraph CF["Cloudflare Workers"]
        Worker["Worker<br/>Auth + Routing"]
    end

    subgraph DO_OC["Durable Object: OpenCodeSession"]
        OC_DO["Container Manager"]
        OC_C["Container<br/>opencode serve :4096"]
        OC_WS["/workspace"]
        OC_DO --> OC_C
        OC_C --> OC_WS
    end

    subgraph DO_CC["Durable Object: ClaudeCodeSession"]
        CC_DO["Container Manager"]
        CC_C["Container<br/>agentapi → claude :4096"]
        CC_WS["/workspace"]
        CC_DO --> CC_C
        CC_C --> CC_WS
    end

    Client -->|"Bearer token"| Worker
    Worker -->|"/opencode/{id}/*"| OC_DO
    Worker -->|"/claude/{id}/*"| CC_DO

    OC_C -->|"GITHUB_TOKEN"| GH["GitHub"]
    CC_C -->|"GITHUB_TOKEN"| GH
    OC_C -->|"ANTHROPIC_API_KEY"| API["Anthropic API"]
    CC_C -->|"ANTHROPIC_API_KEY"| API
```

### Request Flow

1. Client sends request with `Authorization: Bearer <token>`
2. Worker validates the token and routes by URL prefix
3. `getContainer(env.OPENCODE_SESSION, projectId)` or `getContainer(env.CLAUDE_CODE_SESSION, projectId)` resolves to a Durable Object keyed by the project ID
4. The DO auto-starts its container on first request
5. The Worker strips the route prefix and proxies the request to the container on port 4096

### Agent Backends

| | Claude Code | OpenCode |
|---|---|---|
| **Base image** | Debian Bookworm slim | Debian Bookworm slim |
| **Runtime** | Node.js 22 + `@anthropic-ai/claude-code` | opencode CLI |
| **HTTP layer** | [AgentAPI](https://github.com/coder/agentapi) wrapping `claude` CLI | Built-in `opencode serve` |
| **API style** | `GET /messages`, `POST /message`, `GET /status`, `GET /events` (SSE) | REST: sessions, messages, permissions, SSE events |
| **Sessions** | Single session per container | Multi-session support |
| **Permissions** | All tools auto-allowed; `PreToolUse` hook blocks remote writes (`git push`, `gh pr/issue`) | `POST /sessions/:id/permissions/:id` |

## How Code Gets Into Containers

Containers start with an **empty `/workspace` directory**. There is no volume mount or pre-cloned repo. Instead:

1. The client (orca) creates a session and sends a prompt describing the task
2. The agent interprets the prompt and uses its built-in tools to:
   - `git clone` the target repo (authenticated via `GITHUB_TOKEN`)
   - Install dependencies (`npm install`, `pip install`, etc.)
   - Execute the requested work
3. All code fetching and setup is driven by the agent, not the infrastructure

This keeps the containers generic and stateless — the same image works for any project.

## Session Isolation

Each unique `projectId` in the URL maps to its own Durable Object instance, which manages its own container:

- **Container-level**: separate filesystem, separate process tree — one container cannot see another's `/workspace`
- **Durable Object-level**: each DO has its own SQLite database for state
- **Network-level**: requests are routed by `projectId`, no cross-container communication

**Shared across all sessions**: `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, and the single `AUTH_TOKEN`. Anyone with the bearer token can create or access any project ID.

## Container Lifecycle and Billing

Containers follow a sleep/wake cycle:

```
First request → Container starts → Active (billed per 10ms)
                                        │
                                  10 min idle
                                        │
                                        ▼
                                  Sleeping (not billed)
                                        │
                                  Next request
                                        │
                                        ▼
                                  Wakes up (workspace preserved)
```

- **`sleepAfter = "10m"`**: containers sleep after 10 minutes of inactivity
- **Billing stops** when a container is sleeping — you only pay for active runtime
- **Workspace is preserved** across sleep/wake cycles (cloned repos, installed deps survive)
- **Base cost**: $5/month Cloudflare Workers Paid plan, then usage-based for compute
- **Eviction**: Cloudflare does not document a maximum sleep duration, so containers may eventually be evicted after extended inactivity

## API Routes

All requests require `Authorization: Bearer <AUTH_TOKEN>`.

| Route | Description |
|---|---|
| `GET /` | Health check, lists available agents |
| `/opencode/<id>/*` | Proxy to OpenCode container for project `<id>` |
| `/claude/<id>/*` | Proxy to Claude Code container for project `<id>` |

## Environment Variables

Set as Cloudflare Worker secrets:

| Variable | Purpose |
|---|---|
| `AUTH_TOKEN` | Bearer token for authenticating client requests |
| `ANTHROPIC_API_KEY` | Passed to containers for Claude API access |
| `GITHUB_TOKEN` | Passed to containers for git operations |

## Claude Code Container Setup

Running Claude Code non-interactively in a container requires solving two problems: skipping interactive prompts and controlling permissions.

### Skipping Interactive Prompts

Claude Code has three first-run prompts that block non-interactive use:

| Prompt | Solution | Config location |
|---|---|---|
| Onboarding wizard (theme + login) | `hasCompletedOnboarding: true` | `~/.claude.json` |
| Folder trust dialog | `projects["/workspace"].hasTrustDialogAccepted: true` | `~/.claude.json` |
| API key confirmation | `customApiKeyResponses.approved: ["<last-20-chars>"]` | `~/.claude.json` |

The API key suffix must be extracted at runtime since it's an environment variable. `entrypoint.sh` handles this — it generates `~/.claude.json` from `ANTHROPIC_API_KEY` before starting AgentAPI.

**Important**: `~/.claude.json` (home directory) is a different file from `~/.claude/settings.json` (inside `.claude/` subdirectory). The former stores account/onboarding state, the latter stores preferences and permissions.

### Permission Control

**`settings.json` permission rules have surprising precedence**: `allow` rules override `ask` rules. If you set `Bash(*)` in `allow` and `Bash(git push*)` in `ask`, the allow rule wins and git push runs without prompting. `deny` rules were also unreliable in testing.

**Use `PreToolUse` hooks instead.** Hooks run before every tool call and can reliably block execution by returning a JSON response with `permissionDecision: "deny"`. See `guard-remote-writes.sh` for the implementation.

The hook receives the full tool call as JSON on stdin (including `tool_input.command` for Bash) and can use regex to match patterns like `git push` in standalone or chained commands (`&&`, `;`, `|`).

### AgentAPI Behavior

[AgentAPI](https://github.com/coder/agentapi) wraps the Claude Code CLI in an in-memory terminal emulator and exposes it as an HTTP API. Key facts:

- AgentAPI does **not** auto-accept permission prompts — it passes them through as terminal output
- `POST /message` requires a `type` field: `"user"` for normal messages, `"raw"` for keystrokes
- Agent status is `"stable"` (waiting for input) or `"running"` (processing)
- OpenAPI schema available at `GET /openapi.json`

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy the example env file and fill in your values:

   ```bash
   cp .dev.vars.example .dev.vars
   ```

   | Variable | How to get it |
   |---|---|
   | `ANTHROPIC_API_KEY` | [Anthropic Console](https://console.anthropic.com/) API key |
   | `AUTH_TOKEN` | Any secret string — used as the Bearer token for client requests |
   | `GITHUB_TOKEN` | GitHub fine-grained PAT with **Contents** (read/write), **Pull requests** (read/write), and **Issues** (read/write) scoped to your target repos |

3. Upload secrets to Cloudflare:

   ```bash
   ./scripts/set-secrets.sh
   ```

4. Deploy:

   ```bash
   npm run deploy
   ```

## Development

```bash
npm install          # Install dependencies (required first)
npm run dev          # Local dev server (requires Docker, reads .dev.vars)
npm run typecheck    # TypeScript type checking
npm run deploy       # Deploy to Cloudflare
```
