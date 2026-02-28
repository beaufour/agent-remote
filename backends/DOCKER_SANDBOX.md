# Docker Sandbox Backend — Research & Implementation Plan

## Executive Summary

[Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) (Docker Desktop 4.50+, Nov 2025) provide microVM-based isolation for running AI coding agents. Each sandbox gets its own kernel, filesystem, and private Docker daemon — stronger isolation than containers.

This document evaluates adding Docker Sandboxes as a third execution backend alongside the existing Cloudflare-hosted OpenCode and Claude Code backends. The goal: let [Orca](https://github.com/beaufour/orca) and other clients use the same HTTP API regardless of whether agents run on Cloudflare or locally in Docker Sandboxes.

## Docker Sandboxes — Key Facts

| Property | Detail |
|----------|--------|
| **Isolation** | MicroVM per sandbox (separate kernel via `virtualization.framework` on macOS) |
| **Agents** | Built-in templates for Claude Code, OpenCode, Codex, Copilot, Gemini, Kiro, + custom `shell` |
| **Networking** | Outbound via HTTPS proxy; **no inbound port forwarding** |
| **Credentials** | Transparent proxy injection (API keys never stored in sandbox) |
| **API** | CLI only (`docker sandbox run/exec/stop/rm`); no HTTP API or SDK |
| **File sync** | Bidirectional Mutagen-based sync at identical absolute paths |
| **Lifecycle** | Create → Run → Stop (preserves state) → Start → Remove |
| **RAM** | ~4GB cap per sandbox (not configurable) |
| **Platform** | macOS (microVM), Windows/experimental, Linux (container-based fallback) |
| **Cost** | Free with Docker Desktop |

### The Port Forwarding Problem

The single biggest integration challenge: **Docker Sandboxes have no native inbound port forwarding.** You cannot expose a port from inside the sandbox to the host. This means you can't simply run AgentAPI on port 4096 inside the sandbox and hit it from outside.

**Known workaround** — socat tunnel through `docker sandbox exec`:

```bash
# Inside sandbox: install netcat
docker sandbox exec -it my-sandbox bash -c "sudo apt install -y netcat-openbsd"

# On host: bridge host:4096 → sandbox:4096
socat TCP-LISTEN:4096,fork,reuseaddr EXEC:"docker sandbox exec -i my-sandbox nc 127.0.0.1 4096"
```

This works for HTTP and SSE but adds latency (each connection spawns an exec process). Good enough for development, questionable for production.

### Undocumented sandboxd API

An [undocumented UNIX socket API](https://www.rivet.dev/blog/2026-02-04-we-reverse-engineered-docker-sandbox-undocumented-microvm-api/) exists at `~/.docker/sandboxes/sandboxd.sock`:

- `GET /vm` — list VMs
- `POST /vm` — create VM (returns per-VM Docker socket path)
- `DELETE /vm/{name}` — destroy VM

Each VM exposes a Docker socket at `~/.docker/sandboxes/vm/<name>/docker.sock`, allowing you to run containers *inside* the VM with proper port bindings. However, those ports are still only accessible within the VM — the host-to-VM networking gap remains.

## Architecture Comparison

```
CURRENT (Cloudflare):
  Orca → HTTPS → Cloudflare Worker → Durable Object → Container (port 4096)
                  (auth + routing)    (lifecycle mgmt)  (AgentAPI/OpenCode)

PROPOSED (Docker Sandbox):
  Orca → HTTP → Local Server → docker sandbox CLI → MicroVM (port 4096)
                (auth + routing)  (lifecycle mgmt)    ↑
                       ↑                              |
                       └── socat tunnel ──────────────┘
```

Both expose the same API contract to Orca:
- `/opencode/<id>/*` → OpenCode REST API
- `/claude/<id>/*` → AgentAPI (messages, status, events)

## Implementation Plan

### Phase 1: Custom Sandbox Templates

Create Docker Sandbox templates that pre-install AgentAPI and the agent tooling, so sandboxes are ready to serve HTTP immediately.

**`Dockerfile.sandbox-claude`:**
```dockerfile
FROM docker/sandbox-templates:claude-code

USER root

# AgentAPI is already needed — install it
RUN ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/') \
    && curl -fsSL "https://github.com/coder/agentapi/releases/latest/download/agentapi-linux-${ARCH}" \
        -o /usr/local/bin/agentapi \
    && chmod +x /usr/local/bin/agentapi

# socat + netcat for port tunneling
RUN apt-get update && apt-get install -y socat netcat-openbsd && rm -rf /var/lib/apt/lists/*

USER agent
```

**`Dockerfile.sandbox-opencode`:**
```dockerfile
FROM docker/sandbox-templates:opencode

USER root
RUN apt-get update && apt-get install -y socat netcat-openbsd && rm -rf /var/lib/apt/lists/*
USER agent
```

Build:
```bash
docker build -t agent-remote/sandbox-claude:latest -f Dockerfile.sandbox-claude .
docker build -t agent-remote/sandbox-opencode:latest -f Dockerfile.sandbox-opencode .
```

### Phase 2: Local Management Server

A lightweight Node.js server that wraps `docker sandbox` CLI commands and exposes the same HTTP API as the Cloudflare Worker. This is the core deliverable.

**File: `src/local-server.ts`** (~200 lines estimated)

#### Responsibilities

1. **Auth** — Bearer token validation (same as Cloudflare Worker)
2. **Routing** — `/claude/<id>/*` and `/opencode/<id>/*`
3. **Sandbox lifecycle** — create, start agent process, tunnel, stop, remove
4. **Port tunneling** — manage socat processes for each active sandbox
5. **Idle timeout** — stop sandboxes after configurable idle period

#### Sandbox Lifecycle

```
Request for project "foo" arrives
  → Is sandbox "agent-foo" running?
    YES → Forward request through socat tunnel
    NO  → docker sandbox create --name agent-foo -t agent-remote/sandbox-claude:latest shell ~/workspace/foo
        → docker sandbox exec -d agent-foo agentapi server -p 4096 --allowed-hosts '*' --allowed-origins '*' claude
        → Start socat tunnel on dynamic local port
        → Forward request
```

#### Key Design Decisions

**One sandbox per project ID** (same as Cloudflare DOs):
```
agent-claude-<id>  →  Claude Code sandbox for project <id>
agent-opencode-<id> → OpenCode sandbox for project <id>
```

**Port allocation**: Each sandbox gets a unique local port. The server maintains a map:
```typescript
interface SandboxInfo {
  name: string;           // docker sandbox name
  localPort: number;      // socat listening port
  agentType: "claude" | "opencode";
  projectId: string;
  socatPid: number;       // socat process PID
  lastActivity: number;   // timestamp for idle timeout
}
```

**Idle timeout**: A periodic check kills sandboxes idle for >10 minutes (configurable), matching Cloudflare's `sleepAfter = "10m"` behavior. Unlike Cloudflare's sleep/wake, this does a full stop — running processes don't survive, but the sandbox filesystem is preserved for restart.

#### API Implementation

```typescript
// Simplified sketch
import { execSync, spawn } from "child_process";
import http from "http";
import httpProxy from "http-proxy";

const proxy = httpProxy.createProxyServer({});
const sandboxes = new Map<string, SandboxInfo>();

function ensureSandbox(agentType: string, projectId: string): SandboxInfo {
  const key = `${agentType}-${projectId}`;
  if (sandboxes.has(key)) return sandboxes.get(key)!;

  const name = `agent-${key}`;
  const port = allocatePort();
  const template = agentType === "claude"
    ? "agent-remote/sandbox-claude:latest"
    : "agent-remote/sandbox-opencode:latest";

  // Create sandbox with workspace
  execSync(`docker sandbox create --name ${name} -t ${template} shell ~/workspace/${projectId}`);

  // Start agent inside sandbox
  const agentCmd = agentType === "claude"
    ? `agentapi server -p 4096 --allowed-hosts '*' --allowed-origins '*' claude`
    : `opencode serve --port 4096 --hostname 0.0.0.0`;
  execSync(`docker sandbox exec -d ${name} ${agentCmd}`);

  // Start socat tunnel
  const socat = spawn("socat", [
    `TCP-LISTEN:${port},fork,reuseaddr`,
    `EXEC:docker sandbox exec -i ${name} nc 127.0.0.1 4096`
  ]);

  const info: SandboxInfo = { name, localPort: port, agentType, projectId, socatPid: socat.pid, lastActivity: Date.now() };
  sandboxes.set(key, info);
  return info;
}

// Request handler — same routing as Cloudflare Worker
function handleRequest(req, res) {
  // ... auth check, route parsing ...
  const sandbox = ensureSandbox(agentType, projectId);
  sandbox.lastActivity = Date.now();
  proxy.web(req, res, { target: `http://127.0.0.1:${sandbox.localPort}` });
}
```

### Phase 3: Orca Integration

No changes needed to Orca's API client code. The Docker Sandbox backend exposes identical endpoints. Orca just needs a config option to point at `http://localhost:<port>` instead of the Cloudflare URL:

```yaml
# orca config
backends:
  claude-remote:
    url: https://agent-remote.example.workers.dev  # Cloudflare
  claude-local:
    url: http://localhost:8787  # Docker Sandbox local server
```

### Phase 4: Adopt Sandbox Patterns in Cloudflare Backend (Optional)

Ideas worth borrowing from Docker Sandboxes for the existing Cloudflare setup:

#### Credential Proxy Pattern

Currently, API keys are passed as container env vars — they're visible inside the container. Docker Sandboxes inject credentials via an HTTPS proxy, so keys never touch the container.

For Cloudflare, this could mean running a sidecar proxy inside the container that intercepts outbound HTTPS and injects the `x-api-key` header, removing `ANTHROPIC_API_KEY` from `envVars`. This is a nice-to-have but adds complexity.

#### Network Policies

Docker Sandboxes block access to private networks by default and allow configuring allow/deny lists per sandbox. The Cloudflare containers currently have unrestricted outbound access. Adding network restrictions would improve security, but Cloudflare Containers may not support custom iptables rules — this needs investigation.

## Trade-offs & Risks

| Factor | Docker Sandbox Backend | Cloudflare Backend |
|--------|----------------------|-------------------|
| **Isolation** | MicroVM (strongest) | Container (adequate) |
| **Latency** | Local (fast for user, socat adds ~5ms) | Edge network (~50-200ms) |
| **Multi-tenant** | Single user (Docker Desktop) | Multi-user by design |
| **Docker-in-Docker** | Full private daemon per sandbox | Not available |
| **Port forwarding** | Fragile socat hack | Native (Container class) |
| **Idle management** | Manual stop/start (kills processes) | Built-in sleep/wake (preserves state) |
| **Cost** | Free (uses local hardware) | $5/mo base + compute |
| **Setup** | Docker Desktop + build templates | `wrangler deploy` |
| **Reliability** | Depends on socat stability | Production-grade |
| **RAM limit** | ~4GB per sandbox (hard cap) | Cloudflare Container limits |

### Key Risks

1. **socat tunnel fragility**: The port forwarding workaround is the weakest link. Each HTTP connection spawns `docker sandbox exec -i` + `nc`, adding overhead and potential failure modes. SSE long-polling connections may be particularly problematic.

2. **No official API**: Docker could change the CLI interface or internal behavior at any time. The undocumented sandboxd socket API is even less stable.

3. **Docker Desktop dependency**: Requires Docker Desktop (commercial license for organizations >250 employees). Not available on headless Linux servers without desktop.

4. **Process persistence**: Stopping a sandbox kills AgentAPI. On restart, you lose the conversation state (AgentAPI is stateless — messages are only in memory). This is different from Cloudflare's sleep/wake which preserves the container process.

## Recommendation

**Build Phase 1 + Phase 2 as a lightweight local development tool.** The primary value is:

- **Free local testing** without deploying to Cloudflare
- **Stronger isolation** for running untrusted agent workloads
- **Docker-in-Docker** capability (agents can build and run containers)
- **Same API** as production — Orca doesn't care which backend it talks to

Don't invest in Phase 4 (adopting patterns) yet — the credential proxy and network policy ideas are interesting but add complexity without solving an immediate problem.

**Watch for**: Docker adding native port forwarding to sandboxes (actively requested by the community at [forums.docker.com](https://forums.docker.com/t/please-make-it-possible-to-expose-sandbox-ports/151197)). This would eliminate the socat workaround and make the integration much more robust.

## Alternative: Claude Agent SDK

Worth noting: the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) (`@anthropic-ai/claude-agent-sdk`) is now available and provides programmatic access to Claude Code without needing AgentAPI's PTY screen-scraping. For the Docker Sandbox backend specifically, this could mean:

- Replace AgentAPI with a thin HTTP server built on the Agent SDK
- More reliable message parsing (structured JSON vs terminal scraping)
- Access to Claude Code's full tool set, hooks, and subagent support
- The trade-off: requires writing a small server vs AgentAPI's zero-code binary

This is a future consideration — AgentAPI works today and is already proven in the Cloudflare backend.

## File Layout (Proposed)

```
docker-sandbox/
├── src/
│   ├── index.ts                    # Cloudflare Worker (existing)
│   ├── local-server.ts             # Docker Sandbox local server (new)
│   └── env.d.ts                    # Types (existing)
├── Dockerfile.opencode             # Cloudflare container (existing)
├── Dockerfile.claude               # Cloudflare container (existing)
├── Dockerfile.sandbox-claude       # Docker Sandbox template (new)
├── Dockerfile.sandbox-opencode     # Docker Sandbox template (new)
├── wrangler.jsonc                  # Cloudflare config (existing)
├── package.json                    # Add "local" script (modify)
└── DOCKER_SANDBOX.md               # This document
```

## References

- [Docker Sandboxes Overview](https://docs.docker.com/ai/sandboxes/)
- [Docker Sandbox Architecture](https://docs.docker.com/ai/sandboxes/architecture/)
- [Docker Sandbox Network Policies](https://docs.docker.com/ai/sandboxes/network-policies/)
- [Docker Sandbox Custom Templates](https://docs.docker.com/ai/sandboxes/templates/)
- [Docker Sandbox CLI Reference](https://docs.docker.com/reference/cli/docker/sandbox/)
- [Port Forwarding Workaround](https://dev.to/miyamiyaz/accessing-ports-inside-docker-ai-sandboxes-workaround-3jc0)
- [Reverse-Engineered sandboxd API](https://www.rivet.dev/blog/2026-02-04-we-reverse-engineered-docker-sandbox-undocumented-microvm-api/)
- [AgentAPI by Coder](https://github.com/coder/agentapi)
- [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview)
- [Docker Forum: Port Forwarding Request](https://forums.docker.com/t/please-make-it-possible-to-expose-sandbox-ports/151197)
