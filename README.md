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

## Development

```bash
npm install
npm run dev          # Local dev server (requires Docker)
npm run typecheck    # TypeScript type checking
npm run deploy       # Deploy to Cloudflare
```
