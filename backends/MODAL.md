# Modal Backend — Research & Implementation Plan

## Executive Summary

[Modal](https://modal.com/) is a serverless cloud platform designed for AI/ML workloads that offers per-second billing, custom container images, and — critically for this project — a **Sandbox** primitive purpose-built for running isolated, long-lived agent sessions with HTTP/WebSocket access.

Modal is a strong candidate for a second cloud backend alongside Cloudflare. Its Sandbox feature maps almost 1:1 to the agent-remote use case: create an isolated container, run AgentAPI or OpenCode inside it, expose port 4096 via an authenticated tunnel, and proxy requests through a lightweight orchestrator. Unlike Cloudflare's Durable Object + Container model (which is tightly coupled to Cloudflare's platform), Modal Sandboxes can be managed from any server — including a Node.js/TypeScript backend — via Modal's official TypeScript SDK.

Modal already has first-party examples for running both [Claude Code](https://modal.com/docs/examples/sandbox_agent) and [OpenCode](https://modal.com/docs/examples/opencode_server) in Sandboxes, validating the fundamental approach.

## Modal — Key Facts

| Property | Detail |
|----------|--------|
| **What it is** | Serverless cloud platform for AI/ML workloads |
| **Compute** | CPU (0.125–64 cores) and GPU (T4, L4, A10G, L40S, A100 40/80GB, H100, B200) |
| **Container images** | `modal.Image` with `from_dockerfile()`, `from_registry()`, `debian_slim()`, `pip_install()`, etc. |
| **Networking** | Sandboxes: encrypted/unencrypted port tunnels + Connect Tokens (authenticated HTTP/WS to port 8080). Functions: `@modal.web_endpoint`, `@modal.asgi_app`, `@modal.web_server` |
| **Port exposure** | Sandbox tunnels: `encrypted_ports=[4096]` creates a public HTTPS URL. Connect Tokens: built-in auth proxy to port 8080 |
| **Pricing** | Per-second. CPU: ~$0.048/core/hr (non-preemptible). Memory: ~$0.024/GiB/hr. Sandbox rates ~3x base. $30/mo free credit on Starter plan |
| **SDK/API** | Python (primary), TypeScript/Go (beta, v0.5). TS SDK supports Sandbox create, tunnels, connect tokens, exec |
| **Cold start** | Container boot ~1s. Image pull + init varies. Memory snapshots available for sub-second restarts |
| **Sandbox timeout** | Default 5 min, configurable up to 24 hours. `idle_timeout` parameter for auto-termination on inactivity |
| **Persistent storage** | `modal.Volume` — distributed, multi-region. Up to 2.5 GB/s bandwidth. Also filesystem/directory/memory snapshots |
| **Ephemeral disk** | Default ~100s of GBs SSD. Configurable up to 3 TiB via `ephemeral_disk` |
| **Regions** | Multi-region: US (east/west), EU (central/west), Asia-Pacific. Control plane in us-east-1 |
| **Isolation** | gVisor (Google's container runtime) with custom syscall filtering. Stronger than standard runc containers |
| **Platform** | Cloud-hosted (no local installation). Manage via CLI or SDK |
| **WebSocket** | Full RFC 6455 support. Messages up to 2 MiB. No HTTP/2 WebSocket (RFC 8441) yet |
| **SSE streaming** | Supported via `StreamingResponse` on web endpoints and via tunnels/connect tokens on Sandboxes |

## Architecture

### Current Cloudflare Setup

```
Orca → HTTPS → Cloudflare Worker → Durable Object → Container (port 4096)
                (auth + routing)    (lifecycle mgmt)   (AgentAPI/OpenCode)
```

- Cloudflare Worker handles auth and routing
- Durable Object manages container lifecycle (auto-start, sleep after 10m)
- Container class provides built-in HTTP proxy to container port

### Proposed Modal Setup — Option A: Standalone Orchestrator

```
Orca → HTTPS → Orchestrator Server → Modal SDK → Modal Sandbox (port 4096)
                (auth + routing)      (lifecycle)    (AgentAPI/OpenCode)
                                                        ↑
                                          tunnel URL or connect token
```

- A standalone server (Node.js/TypeScript or Python) handles auth and routing
- Uses Modal's TypeScript or Python SDK to create/manage Sandboxes
- Requests proxied to Sandbox via tunnel URL or connect token URL
- Could run on any host: local machine, VPS, Cloudflare Worker, etc.

### Proposed Modal Setup — Option B: Hybrid Cloudflare + Modal

```
Orca → HTTPS → Cloudflare Worker → Modal TS SDK → Modal Sandbox (port 4096)
                (auth + routing)     (lifecycle)    (AgentAPI/OpenCode)
```

- Reuse the existing Cloudflare Worker for auth/routing (already deployed)
- Replace Durable Object + Container with Modal SDK calls
- Worker creates Sandboxes on demand, caches tunnel URLs
- Best of both: Cloudflare edge for auth, Modal for compute

### Proposed Modal Setup — Option C: Pure Modal (Python)

```
Orca → HTTPS → Modal Web Endpoint → Modal Sandbox (port 4096)
                (auth + routing)      (AgentAPI/OpenCode)
                (Python/FastAPI)
```

- Everything runs on Modal: a web endpoint function for routing + Sandboxes for agents
- Simplest deployment (single `modal deploy`)
- Limitation: web endpoint HTTP request timeout is 150s (SSE events would be cut off)
- Could use connect tokens to let Orca talk directly to Sandbox after initial setup

## The Integration Approach

### Primary Recommendation: Sandbox + Connect Tokens (Option A or B)

Modal's **Sandbox** feature is the natural fit. Here is how each component maps:

| agent-remote concept | Modal equivalent |
|---------------------|-----------------|
| Durable Object (lifecycle) | `modal.Sandbox.create()` / `sandbox.terminate()` |
| Container image | `modal.Image.from_dockerfile("Dockerfile.claude")` |
| Container auto-start | Create Sandbox on first request |
| Container sleep/wake | `idle_timeout` parameter + filesystem snapshots for resume |
| Port 4096 exposure | `encrypted_ports=[4096]` or Connect Token (port 8080) |
| Env vars (API keys) | `modal.Secret` or `secrets=[...]` parameter |
| Persistent workspace | `modal.Volume` mounted at `/workspace` |

### Connect Tokens vs. Tunnel Ports

Modal offers two mechanisms for HTTP access to Sandboxes:

**Connect Tokens** (recommended by Modal):
- Server inside container must listen on **port 8080**
- Token sent via `Authorization` header, query param, or cookie
- Built-in auth: unspoofable `X-Verified-User-Data` header added to proxied requests
- Supports HTTP and WebSocket (RFC 6455)
- No need to specify `encrypted_ports`

**Tunnel Ports** (more flexible):
- Any port can be exposed via `encrypted_ports=[4096]`
- Returns a public HTTPS URL via `sandbox.tunnels()[4096].url`
- No built-in auth (must implement your own)
- Also supports `unencrypted_ports` for raw TCP
- `h2_ports` option for HTTP/2

For agent-remote, **tunnels with `encrypted_ports`** are likely the better fit because:
1. AgentAPI and OpenCode already listen on port 4096, not 8080
2. We have our own auth layer (Bearer token at the orchestrator level)
3. Tunnel URLs are opaque and unguessable (security through obscurity as a bonus)

Alternatively, we could configure AgentAPI/OpenCode to listen on port 8080 to use Connect Tokens, gaining Modal's built-in auth layer as defense-in-depth.

### Handling Long-Running Sessions

Modal Sandboxes can run for up to **24 hours** (`timeout=86400`). With `idle_timeout`, they auto-terminate after a period of no activity — analogous to Cloudflare's `sleepAfter = "10m"`.

For sessions exceeding 24 hours, Modal provides **filesystem snapshots**:
1. Before timeout, snapshot the Sandbox filesystem
2. Store the snapshot ID (keyed by project ID)
3. On next request, restore from snapshot — exact filesystem state preserved
4. Running processes are NOT preserved (AgentAPI must restart), but workspace files are

This is comparable to Cloudflare's container sleep/wake, with the caveat that process state is lost on snapshot restore (same limitation as the Docker Sandbox backend).

### SSE Streaming

AgentAPI exposes `GET /events` as an SSE endpoint. This works through Modal tunnels because:
- Tunnel connections are standard HTTPS — SSE works over any HTTP connection
- Modal's tunnel proxy does not buffer responses (critical for SSE)
- WebSocket connections are also supported via tunnels

The orchestrator must handle SSE pass-through correctly (no response buffering, keep connection alive). This is the same requirement as the current Cloudflare Worker, which already handles it via the Container class's `fetch()`.

### Session State / Persistence

| State type | Storage mechanism |
|-----------|-------------------|
| Workspace files (code, repos) | `modal.Volume` persisted across Sandbox restarts |
| Agent conversation history | AgentAPI is stateless (in-memory only) — lost on restart |
| Sandbox metadata (tunnel URLs, status) | Orchestrator in-memory map or lightweight DB |
| Filesystem snapshots | Modal-managed, persisted indefinitely |

For workspace persistence, a `modal.Volume` mounted at `/workspace` ensures that cloned repos and modified files survive Sandbox restarts. This is an improvement over Cloudflare, where container storage is ephemeral.

## Implementation Plan

### Phase 0: Prerequisites

1. Create a Modal account and install the CLI: `pip install modal && modal setup`
2. Create Modal Secrets for `ANTHROPIC_API_KEY` and `GITHUB_TOKEN`
3. Verify the existing `Dockerfile.claude` and `Dockerfile.opencode` build as Modal Images

### Phase 1: Proof of Concept — Single Agent in Modal Sandbox (Python)

Goal: Run AgentAPI + Claude Code in a Modal Sandbox, accessible via tunnel URL.

**`modal_poc.py`:**

```python
import modal
import time

app = modal.App("agent-remote-poc")

# Build the Claude Code image from existing Dockerfile
claude_image = modal.Image.from_dockerfile(
    "Dockerfile.claude",
    add_python="3.12",
)

@app.local_entrypoint()
def main(project_id: str = "test-project"):
    """Spin up a Claude Code sandbox and print the tunnel URL."""
    # Create a volume for persistent workspace
    vol = modal.Volume.from_name(
        f"workspace-{project_id}", create_if_missing=True
    )

    # Create sandbox with tunnel on port 4096
    sb = modal.Sandbox.create(
        "bash", "-c", "/entrypoint.sh",
        image=claude_image,
        encrypted_ports=[4096],
        timeout=3600,          # 1 hour max lifetime
        idle_timeout=600,      # 10 min idle → auto-terminate
        volumes={"/workspace": vol},
        secrets=[
            modal.Secret.from_name("anthropic-api-key"),
            modal.Secret.from_name("github-token"),
        ],
        cpu=2.0,
        memory=4096,           # 4 GiB
    )

    # Wait for AgentAPI to start
    time.sleep(5)

    # Get the tunnel URL
    tunnel = sb.tunnels()[4096]
    print(f"AgentAPI available at: {tunnel.url}")
    print(f"Sandbox ID: {sb.object_id}")

    # Keep alive until user exits
    try:
        input("Press Enter to terminate sandbox...")
    finally:
        sb.terminate()
```

**Test it:**
```bash
modal run modal_poc.py --project-id my-project
# Output: AgentAPI available at: https://xyz123.modal.run
# Test:   curl https://xyz123.modal.run/status
```

### Phase 2: Orchestrator Server with Modal TypeScript SDK

Goal: Replace the Cloudflare Worker routing with a standalone server using Modal's TypeScript SDK to manage Sandboxes.

**Install:**
```bash
npm install modal
```

**`src/modal-server.ts`:**

```typescript
import { Client, Sandbox, Image, Secret, Volume } from "modal";
import http from "http";

interface SessionInfo {
  sandboxId: string;
  tunnelUrl: string;
  agentType: "claude" | "opencode";
  projectId: string;
  lastActivity: number;
}

const sessions = new Map<string, SessionInfo>();

// Initialize Modal client
const client = await Client.from_credentials();

// Pre-build images (or reference deployed ones)
const claudeImage = await Image.from_dockerfile("Dockerfile.claude", {
  addPython: "3.12",
});

async function ensureSession(
  agentType: "claude" | "opencode",
  projectId: string,
): Promise<SessionInfo> {
  const key = `${agentType}-${projectId}`;
  const existing = sessions.get(key);
  if (existing) {
    existing.lastActivity = Date.now();
    return existing;
  }

  // Create persistent volume for workspace
  const vol = await Volume.from_name(
    `workspace-${projectId}`,
    { createIfMissing: true },
  );

  // Determine image and start command
  const image = agentType === "claude" ? claudeImage : openCodeImage;
  const cmd = agentType === "claude"
    ? ["bash", "-c", "/entrypoint.sh"]
    : ["opencode", "serve", "--port", "4096", "--hostname", "0.0.0.0"];

  // Create sandbox
  const sb = await Sandbox.create(client, {
    entrypointArgs: cmd,
    image,
    encryptedPorts: [4096],
    timeout: 3600,
    idleTimeout: 600,
    volumes: { "/workspace": vol },
    secrets: [
      await Secret.from_name("anthropic-api-key"),
      await Secret.from_name("github-token"),
    ],
    cpu: 2.0,
    memory: 4096,
  });

  // Wait for agent to be ready
  await waitForReady(sb);

  const tunnel = (await sb.tunnels())[4096];
  const info: SessionInfo = {
    sandboxId: sb.objectId,
    tunnelUrl: tunnel.url,
    agentType,
    projectId,
    lastActivity: Date.now(),
  };
  sessions.set(key, info);
  return info;
}

// HTTP server with same API contract as Cloudflare Worker
const server = http.createServer(async (req, res) => {
  // Auth check
  const auth = req.headers.authorization;
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token || token !== process.env.AUTH_TOKEN) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }

  const url = new URL(req.url!, `http://${req.headers.host}`);
  const parts = url.pathname.split("/").filter(Boolean);

  // GET / → health check
  if (parts.length === 0) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      status: "ok",
      service: "agent-remote-modal",
      agents: { opencode: "/opencode/<id>/*", claude: "/claude/<id>/*" },
    }));
    return;
  }

  const [route, projectId, ...rest] = parts;
  if (!projectId || !["claude", "opencode"].includes(route)) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
    return;
  }

  // Ensure sandbox is running, get tunnel URL
  const session = await ensureSession(
    route as "claude" | "opencode",
    projectId,
  );

  // Proxy request to sandbox tunnel
  const targetPath = "/" + rest.join("/") + url.search;
  const targetUrl = session.tunnelUrl + targetPath;

  // Forward request (simplified — production would use a proper proxy)
  const proxyRes = await fetch(targetUrl, {
    method: req.method,
    headers: { "Content-Type": req.headers["content-type"] ?? "" },
    body: ["GET", "HEAD"].includes(req.method!) ? undefined : req,
  });

  res.writeHead(proxyRes.status, Object.fromEntries(proxyRes.headers));
  const body = await proxyRes.arrayBuffer();
  res.end(Buffer.from(body));
});

server.listen(8787, () => {
  console.log("Modal orchestrator listening on :8787");
});
```

> **Note:** The TypeScript SDK API shown above is illustrative. The actual `modal` npm package API may differ slightly — consult the [libmodal docs](https://github.com/modal-labs/libmodal) for exact method signatures. The Python SDK is more mature and may be preferred for the initial implementation.

### Phase 3: Python Orchestrator (Alternative to Phase 2)

If the TypeScript SDK proves too immature, a Python orchestrator using FastAPI is a solid alternative:

**`orchestrator.py`:**

```python
import modal
from fastapi import FastAPI, Request, HTTPException
from fastapi.responses import StreamingResponse
import httpx
import os

web_app = FastAPI()
app = modal.App("agent-remote")

# Session registry
sessions: dict[str, dict] = {}

claude_image = modal.Image.from_dockerfile("Dockerfile.claude", add_python="3.12")
opencode_image = modal.Image.from_dockerfile("Dockerfile.opencode", add_python="3.12")

def get_or_create_sandbox(agent_type: str, project_id: str) -> str:
    """Returns the tunnel URL for the sandbox, creating it if needed."""
    key = f"{agent_type}-{project_id}"
    if key in sessions:
        return sessions[key]["tunnel_url"]

    image = claude_image if agent_type == "claude" else opencode_image
    cmd = (
        ["bash", "-c", "/entrypoint.sh"]
        if agent_type == "claude"
        else ["opencode", "serve", "--port", "4096", "--hostname", "0.0.0.0"]
    )

    sb = modal.Sandbox.create(
        *cmd,
        image=image,
        encrypted_ports=[4096],
        timeout=3600,
        idle_timeout=600,
        secrets=[modal.Secret.from_name("agent-remote-secrets")],
        volumes={"/workspace": modal.Volume.from_name(
            f"workspace-{project_id}", create_if_missing=True
        )},
        cpu=2.0,
        memory=4096,
    )

    tunnel = sb.tunnels()[4096]
    sessions[key] = {
        "sandbox": sb,
        "tunnel_url": tunnel.url,
        "sandbox_id": sb.object_id,
    }
    return tunnel.url


@web_app.api_route("/{agent_type}/{project_id}/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
async def proxy(agent_type: str, project_id: str, path: str, request: Request):
    # Auth
    auth = request.headers.get("authorization", "")
    token = auth.removeprefix("Bearer ")
    if token != os.environ.get("AUTH_TOKEN"):
        raise HTTPException(401, "Unauthorized")

    if agent_type not in ("claude", "opencode"):
        raise HTTPException(404, "Not found")

    tunnel_url = get_or_create_sandbox(agent_type, project_id)
    target = f"{tunnel_url}/{path}"

    # Proxy with streaming support (critical for SSE)
    async with httpx.AsyncClient() as client:
        body = await request.body()
        resp = await client.request(
            method=request.method,
            url=target,
            headers=dict(request.headers),
            content=body,
            timeout=None,  # SSE connections are long-lived
        )

        # For SSE, stream the response
        if "text/event-stream" in resp.headers.get("content-type", ""):
            async def stream():
                async for chunk in resp.aiter_bytes():
                    yield chunk

            return StreamingResponse(
                stream(),
                status_code=resp.status_code,
                headers=dict(resp.headers),
            )

        return Response(
            content=resp.content,
            status_code=resp.status_code,
            headers=dict(resp.headers),
        )


@app.function(image=modal.Image.debian_slim().pip_install("fastapi", "httpx"))
@modal.asgi_app()
def orchestrator():
    return web_app
```

**Deploy:**
```bash
modal deploy orchestrator.py
# → https://your-org--agent-remote-orchestrator.modal.run
```

### Phase 4: Production Hardening

1. **Sandbox recovery** — periodically check if Sandboxes are still alive; recreate from Volume state if terminated
2. **Filesystem snapshots** — before Sandbox timeout, take a snapshot for quick restore
3. **Session persistence** — store session map in a `modal.Dict` or external DB instead of in-memory
4. **Health checks** — poll `/status` on AgentAPI to verify readiness before proxying
5. **Graceful shutdown** — on orchestrator restart, enumerate existing Sandboxes and reconnect
6. **Logging/metrics** — Modal provides built-in logging; add request tracing

### Phase 5: Orca Integration

No changes needed to Orca's API client. The Modal backend exposes identical endpoints:

```yaml
# orca config
backends:
  claude-cloudflare:
    url: https://agent-remote.example.workers.dev   # Current
  claude-modal:
    url: https://your-org--agent-remote.modal.run    # New
  claude-modal-local:
    url: http://localhost:8787                         # Local orchestrator
```

## Trade-offs & Risks

| Factor | Modal Backend | Cloudflare Backend |
|--------|--------------|-------------------|
| **Isolation** | gVisor (strong, Google-backed) | Standard container (adequate) |
| **Cold start** | ~5-10s (image pull + agent init) | ~5-10s (similar) |
| **Port exposure** | Native tunnels + Connect Tokens | Native (Container class proxy) |
| **Max session** | 24 hours (extendable via snapshots) | Indefinite (sleep/wake) |
| **Idle management** | Built-in `idle_timeout` | Built-in `sleepAfter` |
| **Process persistence** | Lost on Sandbox termination | Preserved on sleep/wake |
| **Workspace persistence** | `modal.Volume` (explicit, survives restarts) | Ephemeral (lost on container death) |
| **Multi-region** | US, EU, Asia-Pacific | Cloudflare edge (200+ cities) |
| **SDK maturity** | Python (stable), TS (beta v0.5) | TypeScript (Wrangler, mature) |
| **SSE streaming** | Via tunnel (no buffering) | Via Container fetch (native) |
| **GPU available** | Yes (T4 through H100/B200) | No |
| **Pricing model** | Per-second compute | $5/mo base + sleep/wake compute |
| **Free tier** | $30/mo credit | Limited free Workers |
| **Vendor coupling** | Moderate (standard containers) | High (Cloudflare DO + Containers) |
| **First-party examples** | Claude Code + OpenCode sandbox examples exist | N/A (we built it ourselves) |

### Key Risks

1. **TypeScript SDK immaturity** — The `modal` npm package is in beta (v0.5). It supports Sandboxes and tunnels but may have rough edges. Mitigation: use the mature Python SDK for the orchestrator, or contribute fixes upstream.

2. **24-hour Sandbox limit** — Modal Sandboxes max out at 24 hours. For coding sessions spanning days, we need snapshot-and-restore logic. This adds complexity compared to Cloudflare's indefinite sleep/wake. Mitigation: filesystem snapshots preserve workspace state; only conversation history is lost (AgentAPI is stateless regardless).

3. **SSE through tunnels** — While tunnel connections support streaming, there may be intermediate proxy timeouts we have not encountered yet. Mitigation: test with long-lived SSE connections; fall back to polling `/messages` if SSE is unreliable.

4. **Connect Token port constraint** — Connect Tokens require the service to listen on port 8080. AgentAPI and OpenCode default to 4096. We would need to reconfigure them or use tunnel ports instead. Mitigation: use `encrypted_ports` (tunnel approach) rather than Connect Tokens.

5. **Cost at scale** — Modal Sandbox rates are ~3x the base function rates. For many concurrent sessions, costs could exceed Cloudflare. Mitigation: use `idle_timeout` aggressively; monitor costs in Modal dashboard.

6. **Orchestrator is a single point of failure** — Unlike Cloudflare's globally distributed Workers, a standalone orchestrator has no built-in redundancy. Mitigation: run orchestrator on Modal itself (Option C) or behind a load balancer; keep session state in persistent storage.

## Pricing Analysis

### Modal Costs (Estimated)

Sandbox pricing (non-preemptible, ~3x base rates):

| Resource | Rate | Per hour |
|----------|------|----------|
| CPU (per core) | $0.00003942/sec | ~$0.142/hr |
| Memory (per GiB) | $0.00000672/sec | ~$0.024/hr |
| Ephemeral disk | Billed as memory at 20:1 ratio | Included in memory |

**Typical agent session** (2 CPU cores, 4 GiB RAM, 1 hour active):

| Component | Calculation | Cost |
|-----------|------------|------|
| CPU | 2 cores x $0.142/hr x 1 hr | $0.284 |
| Memory | 4 GiB x $0.024/hr x 1 hr | $0.096 |
| **Total per session-hour** | | **$0.380** |

**Monthly estimate** (10 active sessions, avg 2 hours/day, 20 working days):

| Metric | Value |
|--------|-------|
| Total session-hours | 10 x 2 x 20 = 400 hrs |
| Compute cost | 400 x $0.38 = $152.00 |
| Free credit (Starter plan) | -$30.00 |
| **Net cost** | **~$122/mo** |

### Cloudflare Costs (Current, for Comparison)

| Component | Cost |
|-----------|------|
| Workers Paid plan | $5/mo |
| Container compute (sleep/wake) | Variable, based on active time |
| Container storage | Included |
| **Estimated total** | **~$20-50/mo** (similar usage pattern) |

### Verdict

Modal is **2-4x more expensive** than Cloudflare for pure compute. The premium buys:
- gVisor isolation (stronger security)
- GPU access (if needed for future agent workloads)
- Persistent Volumes (workspace survives restarts)
- Filesystem snapshots (resumable sessions)
- Multi-language SDK access
- A platform actively investing in the "agent sandbox" use case

For light usage, the $30/mo free credit on Modal's Starter plan covers a reasonable amount of experimentation.

## References

### Modal Documentation
- [Introduction](https://modal.com/docs/guide)
- [Sandboxes Guide](https://modal.com/docs/guide/sandboxes)
- [Sandbox Networking & Security](https://modal.com/docs/guide/sandbox-networking)
- [Running Commands in Sandboxes](https://modal.com/docs/guide/sandbox-spawn)
- [Sandbox Filesystem Access](https://modal.com/docs/guide/sandbox-files)
- [Sandbox Snapshots](https://modal.com/docs/guide/sandbox-snapshots)
- [Timeouts](https://modal.com/docs/guide/timeouts)
- [Tunnels](https://modal.com/docs/guide/tunnels)
- [Web Endpoints](https://modal.com/docs/guide/webhooks)
- [Streaming Endpoints](https://modal.com/docs/guide/streaming-endpoints)
- [Request Timeouts](https://modal.com/docs/guide/webhook-timeouts)
- [Images (Container Images)](https://modal.com/docs/guide/images)
- [Using Existing Docker Images](https://modal.com/docs/guide/existing-images)
- [Volumes](https://modal.com/docs/guide/volumes)
- [Reserving CPU and Memory](https://modal.com/docs/guide/resources)
- [Cold Start Performance](https://modal.com/docs/guide/cold-start)
- [Region Selection](https://modal.com/docs/guide/region-selection)
- [Proxy Auth Tokens](https://modal.com/docs/guide/webhook-proxy-auth)
- [JavaScript and Go SDKs](https://modal.com/docs/guide/sdk-javascript-go)
- [Pricing](https://modal.com/pricing)

### Modal API Reference
- [modal.Sandbox](https://modal.com/docs/reference/modal.Sandbox)
- [modal.SandboxSnapshot](https://modal.com/docs/reference/modal.SandboxSnapshot)
- [modal.Image](https://modal.com/docs/reference/modal.Image)
- [modal.Volume](https://modal.com/docs/reference/modal.Volume)
- [modal.Tunnel](https://modal.com/docs/reference/modal.Tunnel)
- [modal.web_endpoint](https://modal.com/docs/reference/modal.web_endpoint)
- [modal.web_server](https://modal.com/docs/reference/modal.web_server)
- [modal.asgi_app](https://modal.com/docs/reference/modal.asgi_app)
- [modal.Function](https://modal.com/docs/reference/modal.Function)

### Modal Examples & Blog Posts
- [Run Claude Code in a Modal Sandbox](https://modal.com/docs/examples/sandbox_agent)
- [Run OpenCode in a Modal Sandbox](https://modal.com/docs/examples/opencode_server)
- [Build a Coding Agent with Modal + LangGraph](https://modal.com/docs/examples/agent)
- [Jupyter Notebook in a Sandbox](https://modal.com/docs/examples/jupyter_sandbox)
- [Modal Sandboxes GA Announcement](https://modal.com/blog/sandbox-launch)
- [Top AI Code Sandbox Products](https://modal.com/blog/top-code-agent-sandbox-products)
- [Directory Snapshots for Resumable State](https://modal.com/blog/directory-snapshots-resumable-project-state-for-sandboxes)
- [Coding Agents Solutions Page](https://modal.com/solutions/coding-agents)
- [JavaScript and Go SDKs Announcement](https://modal.com/blog/sdk-javascript-go)
- [Lambda on Hard Mode: Inside Modal's Web Infrastructure](https://modal.com/blog/serverless-http)

### Third-Party References
- [A Durable Coding Agent with Modal and Restate](https://www.restate.dev/blog/durable-coding-agent-with-restate-and-modal) — Pattern for extending Sandbox lifetime beyond 24h using durable execution
- [libmodal GitHub (TS/Go SDKs)](https://github.com/modal-labs/libmodal)
- [modal-examples GitHub](https://github.com/modal-labs/modal-examples)
- [Sandbox Agent (Rivet)](https://github.com/rivet-dev/sandbox-agent) — Universal HTTP/SSE wrapper for coding agents in sandboxes
- [AgentAPI by Coder](https://github.com/coder/agentapi)
