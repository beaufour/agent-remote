# agent-remote

Remote execution environment for coding agents on Cloudflare Workers + Containers. Supports [Claude Code](https://claude.ai/code) and [OpenCode](https://opencode.ai) as agent backends.

## Architecture

```mermaid
graph TB
    Browser["Browser (Web UI)"]
    CLI["CLI / API Client"]

    subgraph CFA["Cloudflare Access"]
        Google["Google Login"]
    end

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

    Browser -->|"CF Access JWT (Google)"| CFA --> Worker
    CLI -->|"CF Access JWT or Bearer token"| Worker
    Worker -->|"/opencode/{id}/*"| OC_DO
    Worker -->|"/claude/{id}/*"| CC_DO

    OC_C -->|"GITHUB_TOKEN"| GH["GitHub"]
    CC_C -->|"GITHUB_TOKEN"| GH
    OC_C -->|"ANTHROPIC_API_KEY"| API["Anthropic API"]
    CC_C -->|"ANTHROPIC_API_KEY"| API
```

### Request Flow

1. Client authenticates via Cloudflare Access (Google login) or Bearer token
2. Worker validates credentials and routes by URL prefix
3. `getContainer(namespace, projectId)` resolves to a Durable Object keyed by the project ID
4. The DO auto-starts its container on first request
5. The Worker strips the route prefix and proxies the request to the container on port 4096

## Authentication

The worker supports two authentication methods. Cloudflare Access is the primary method; Bearer tokens are available as a fallback for local development and scripts.

### Cloudflare Access (primary)

[Cloudflare Zero Trust Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) sits in front of the worker and handles authentication via Google login. The Terraform config in `terraform/` sets this up.

**Browser**: Navigate to the worker URL, authenticate with Google, and the `CF_Authorization` cookie handles all subsequent requests automatically — including the web UI and API calls from the browser.

**CLI**: Use `cloudflared access login <worker-url>` to authenticate via browser once. After that, include the JWT in requests:

```bash
# Authenticate (opens browser, caches token locally)
cloudflared access login https://agent-remote.<account>.workers.dev

# Requests are then authenticated automatically when using cloudflared as a proxy,
# or you can pass the JWT header directly:
curl -H "Cf-Access-Jwt-Assertion: $(cloudflared access token -app=https://agent-remote.<account>.workers.dev)" \
  https://agent-remote.<account>.workers.dev/
```

The worker verifies the JWT signature against Cloudflare's JWKS endpoint and extracts the user's email. JWKS keys are cached for 10 minutes.

### Bearer Token (fallback)

For local development or simple scripts, pass a static token:

```bash
curl -H "Authorization: Bearer <AUTH_TOKEN>" http://localhost:8787/
```

## Web UI

The built-in web UI is available at `/ui` and provides:

- **Session dashboard** (`/ui`) — lists all active sessions with live status, agent type, and last-accessed time. Sessions can be removed from the registry.
- **Session detail** (`/ui/session/<agent>/<id>`) — live view of a running agent session with:
  - **Messages tab** — real-time chat view showing user and agent messages via SSE
  - **Screen tab** — raw terminal screen output from the agent
  - **Message input** — send messages to the agent or interrupt a running task

The UI authenticates via the CF Access cookie — no token configuration needed.

## API Reference

### Routes

| Route | Auth | Description |
|---|---|---|
| `GET /` | Required | Health check, lists available agents |
| `GET /ui`, `GET /ui/*` | CF Access (edge) | Web UI pages |
| `GET /api/sessions` | Required | List all active sessions with live status |
| `DELETE /api/sessions/<agent>/<id>` | Required | Remove a session from the registry |
| `/opencode/<id>/*` | Required | Proxy to OpenCode container for project `<id>` |
| `/claude/<id>/*` | Required | Proxy to Claude Code container for project `<id>` |

### Claude Code Backend — AgentAPI Protocol

The Claude Code backend uses [AgentAPI](https://github.com/coder/agentapi) to wrap the `claude` CLI and expose it as an HTTP API. All endpoints below are relative to `/claude/<id>`.

#### `GET /messages`

Returns all conversation messages as a JSON array.

```json
[
  {
    "role": "user",
    "content": "Hello",
    "timestamp": "2025-01-01T00:00:00Z"
  },
  {
    "role": "assistant",
    "content": "Hi! How can I help?",
    "timestamp": "2025-01-01T00:00:01Z"
  }
]
```

#### `POST /message`

Send a message to the agent. The `type` field is **required**.

```json
{"content": "Fix the bug in auth.ts", "type": "user"}
```

Use `"type": "raw"` to send keystrokes (e.g., `"\x1b"` to interrupt).

#### `GET /status`

Returns the agent's current status:

```json
{"status": "stable"}
```

Values: `"stable"` (waiting for input) or `"running"` (processing).

#### `GET /events`

SSE stream of real-time updates. Event types:

- `message_update` — new or updated message
- `status_change` — agent status change
- `screen_update` — terminal screen content

#### `GET /openapi.json`

Full OpenAPI schema for the AgentAPI endpoints.

### OpenCode Backend

The OpenCode backend uses the built-in `opencode serve` HTTP API. All endpoints below are relative to `/opencode/<id>`.

| Endpoint | Description |
|---|---|
| `GET /sessions` | List sessions |
| `POST /sessions` | Create a new session |
| `GET /sessions/:sid/messages` | Get messages for a session |
| `POST /sessions/:sid/messages` | Send a message |
| `POST /sessions/:sid/permissions/:pid` | Respond to a permission prompt |
| `GET /sessions/:sid/events` | SSE event stream |

### Backend Comparison

| | Claude Code | OpenCode |
|---|---|---|
| **HTTP layer** | [AgentAPI](https://github.com/coder/agentapi) wrapping `claude` CLI | Built-in `opencode serve` |
| **Sessions** | Single session per container | Multi-session support |
| **Send message** | `POST /message` | `POST /sessions/:sid/messages` |
| **Get messages** | `GET /messages` | `GET /sessions/:sid/messages` |
| **Events (SSE)** | `GET /events` | `GET /sessions/:sid/events` |
| **Status** | Explicit `GET /status` | Implicit via events |
| **Permissions** | All tools auto-allowed; hook blocks remote writes | Explicit `POST /sessions/:sid/permissions/:pid` |

## How Code Gets Into Containers

Containers start with an **empty `/workspace` directory**. There is no volume mount or pre-cloned repo. Instead:

1. The client creates a session and sends a prompt describing the task
2. The agent uses its built-in tools to:
   - `git clone` the target repo (authenticated via `GITHUB_TOKEN`)
   - Install dependencies (`npm install`, `pip install`, etc.)
   - Execute the requested work
3. All code fetching and setup is driven by the agent, not the infrastructure

This keeps containers generic and stateless — the same image works for any project.

## Session Isolation

Each unique `projectId` in the URL maps to its own Durable Object instance, which manages its own container:

- **Container-level**: separate filesystem, separate process tree — one container cannot see another's `/workspace`
- **Durable Object-level**: each DO has its own SQLite database for state
- **Network-level**: requests are routed by `projectId`, no cross-container communication

Sessions are tracked in a KV namespace (`SESSION_REGISTRY`) with a 24-hour TTL, visible through the web UI and `/api/sessions`.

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

## Environment Variables

Set as Cloudflare Worker secrets:

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Passed to containers for Claude API access |
| `GITHUB_TOKEN` | Passed to containers for git operations |
| `AUTH_TOKEN` | Bearer token fallback for local dev / scripts |
| `CF_ACCESS_TEAM_DOMAIN` | Cloudflare Access team domain (e.g. `myteam.cloudflareaccess.com`) |
| `CF_ACCESS_AUD` | Cloudflare Access audience tag (from Terraform output) |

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
   | `AUTH_TOKEN` | Any secret string — Bearer token fallback for local dev |
   | `GITHUB_TOKEN` | GitHub fine-grained PAT with **Contents** (read/write), **Pull requests** (read/write), and **Issues** (read/write) scoped to your target repos |

3. Upload secrets to Cloudflare:

   ```bash
   ./scripts/set-secrets.sh
   ```

4. Set up Cloudflare Access (for Google login):

   ```bash
   cd terraform
   cp backend.conf.example backend.conf  # fill in R2 credentials
   terraform init -backend-config=backend.conf
   terraform apply
   ```

   Then set the secrets from Terraform output:

   ```bash
   npx wrangler secret put CF_ACCESS_TEAM_DOMAIN   # enter <team>.cloudflareaccess.com
   npx wrangler secret put CF_ACCESS_AUD            # paste access_aud output value
   ```

5. Deploy:

   ```bash
   npm run deploy
   ```

## Development

```bash
npm install          # Install dependencies (required first)
npm run dev          # Local dev server (requires Docker, reads .dev.vars)
npm run typecheck    # TypeScript type checking
npm run types        # Regenerate worker-configuration.d.ts from wrangler.jsonc
npm run deploy       # Deploy to Cloudflare
```
