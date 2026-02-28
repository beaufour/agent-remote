# OpenHands Backend — Research & Implementation Plan

## Executive Summary

[OpenHands](https://openhands.dev/) (formerly OpenDevin) is an open-source platform for AI-driven software development. Unlike a simple execution sandbox, OpenHands is itself a full AI coding agent — it competes directly with Claude Code and OpenCode rather than merely hosting them. OpenHands agents write code, run shell commands, edit files, and browse the web, powered by any supported LLM (Claude, GPT, Gemini, open-source models).

OpenHands offers three product surfaces relevant to this project:

1. **OpenHands as an agent** — Replace Claude Code/OpenCode with OpenHands' own CodeAct agent, backed by Anthropic's Claude API. OpenHands provides a REST API and WebSocket interface for programmatic control.
2. **OpenHands Cloud** — A hosted SaaS at [app.all-hands.dev](https://app.all-hands.dev/) with a REST API for creating and managing conversations. This could serve as an alternative execution backend without managing infrastructure.
3. **OpenHands self-hosted server** — Run the OpenHands agent server locally or on your own infrastructure via Docker, with the same REST/WebSocket API as the cloud version.

The most viable integration for agent-remote is **Approach A: Use OpenHands Cloud API as a backend** (lowest effort, production-ready) or **Approach B: Self-host the OpenHands server in Docker** (more control, same API surface). Both expose a REST API that agent-remote can proxy, similar to how it currently proxies AgentAPI and OpenCode.

OpenHands is **not** suitable as a pure sandbox for running Claude Code inside it — it is an opinionated agent platform with its own agent loop, tool abstractions, and event-stream architecture.

## OpenHands — Key Facts

| Property | Detail |
|----------|--------|
| **Full name** | OpenHands (f.k.a. OpenDevin) |
| **What it is** | AI coding agent platform (agent + sandbox + API) |
| **License** | MIT (core + SDK); enterprise features source-available with commercial license |
| **Organization** | All-Hands-AI (raised $18.8M Series A) |
| **Repository** | [github.com/OpenHands/OpenHands](https://github.com/OpenHands/OpenHands) |
| **Supported LLMs** | 100+ via LiteLLM — Claude, GPT, Gemini, Llama, Mistral, etc. |
| **Default agent** | CodeAct — can run bash, Python, edit files, browse web |
| **Sandbox** | Docker container per session (separate from host) |
| **API** | REST (FastAPI) + WebSocket (Socket.IO) on port 3000 |
| **Deployment** | Docker image, CLI (`openhands serve`), or Cloud SaaS |
| **Cloud URL** | [app.all-hands.dev](https://app.all-hands.dev/) |
| **Pricing (Cloud)** | Free tier, $20/mo Pro, $500/mo Growth, Enterprise custom |
| **Self-hosted Cloud** | Helm chart, Polyform Free Trial license (30 days free) |
| **Authentication** | Bearer token (API) or cookie (web UI) |
| **SWE-bench perf** | 72% on SWE-bench Verified (Claude Sonnet 4.5 + extended thinking) |
| **PyPI package** | `openhands-ai` (not `openhands` — different project) |
| **Docker image** | `docker.openhands.dev/openhands/openhands:latest` |
| **GitHub integration** | GitHub App, `@openhands` mentions, automated PR creation |
| **Headless mode** | Yes — `openhands --headless -t "task"` for scripting/CI |

## Architecture Analysis

### OpenHands Internal Architecture

OpenHands uses an event-sourcing architecture where all agent-environment interactions are immutable events appended to a log:

```
User prompt → Agent (CodeAct) → Action events → Sandbox → Observation events → Agent → ...
                  ↑                                                    |
                  └────────────────────────────────────────────────────┘
                              (perception-action loop)
```

Key components:

- **Agent** — The CodeAct agent reads event history and produces the next action (bash command, file edit, web browse, etc.). Multiple specialized agents exist (BrowsingAgent, etc.) with delegation support.
- **Sandbox runtime** — A Docker container where code executes. The OpenHands backend communicates with an ActionExecutionServer running inside the container via REST API.
- **Event stream** — All actions and observations are recorded as typed events, enabling pause/resume, replay, and streaming to clients.
- **FastAPI server** — Exposes REST endpoints for conversation management and Socket.IO WebSocket for real-time event streaming. Runs on port 3000.
- **LLM integration** — LiteLLM provides a unified interface to 100+ LLM providers. Configuration via environment variables (`LLM_MODEL`, `LLM_API_KEY`).

### Comparison with Current agent-remote Architecture

```
CURRENT (agent-remote / Cloudflare):
  Orca → HTTPS → CF Worker → Durable Object → Container → AgentAPI → claude CLI
                 (auth)       (lifecycle)       (sandbox)   (HTTP API)  (agent)

CURRENT (agent-remote / Cloudflare — OpenCode):
  Orca → HTTPS → CF Worker → Durable Object → Container → opencode serve
                 (auth)       (lifecycle)       (sandbox)   (agent + HTTP API)

OPENHANDS (self-hosted):
  Orca → HTTP → agent-remote proxy → OpenHands server → Docker sandbox → CodeAct agent
                (auth + routing)      (lifecycle + API)   (isolation)     (LLM-powered)

OPENHANDS (Cloud API):
  Orca → HTTPS → agent-remote proxy → OpenHands Cloud API → managed infra → CodeAct agent
                 (auth + routing)      (hosted by All-Hands)  (their sandbox)
```

### Key Architectural Differences

| Aspect | agent-remote (current) | OpenHands |
|--------|----------------------|-----------|
| **Agent** | Claude Code CLI or OpenCode CLI | CodeAct (OpenHands' own agent) |
| **Agent control** | AgentAPI (PTY wrapper) or `opencode serve` | Native REST + WebSocket API |
| **Sandbox** | Cloudflare Container | Docker container (or Kubernetes, Daytona) |
| **LLM** | Anthropic only (Claude Code) / configurable (OpenCode) | Any LLM via LiteLLM |
| **Session model** | One container = one session | Multiple conversations per server |
| **Event model** | AgentAPI: terminal scraping; OpenCode: structured API | Event-sourced, fully structured |
| **Lifecycle** | Durable Object manages container sleep/wake | Server manages Docker containers |
| **Auth** | Bearer token at Worker level | Bearer token or cookie |

### Can You Run Claude Code Inside OpenHands?

**No, not practically.** OpenHands' sandbox is designed to execute actions from its own agent loop — bash commands, file edits, Python code — not to host a separate agent process. You could theoretically install Claude Code inside an OpenHands sandbox container, but:

- OpenHands' agent would be running its own loop on top, creating conflicts
- The sandbox networking/ports are managed by OpenHands, not exposed for AgentAPI
- There is no documented way to replace the agent loop with an external agent

OpenHands is best understood as a **replacement** for Claude Code/OpenCode, not a hosting layer for them.

## Integration Approaches

### Approach A: OpenHands Cloud API as Backend

Use the hosted OpenHands Cloud at `app.all-hands.dev` as a managed agent execution backend, similar to how agent-remote currently uses Cloudflare.

**How it works:**

1. agent-remote receives a request for `/openhands/<id>/*`
2. agent-remote creates an OpenHands Cloud conversation via `POST /api/v1/app-conversations`
3. agent-remote proxies subsequent messages/events through the OpenHands Cloud API
4. OpenHands Cloud manages the sandbox lifecycle, LLM calls, and agent execution

**Cloud API endpoints (V1):**

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `POST` | `/api/v1/app-conversations` | Start a new conversation with initial message |
| `GET` | `/api/v1/app-conversations/stream-start` | Stream conversation startup status |
| `GET` | `/api/v1/app-conversations/{id}` | Get conversation status |
| `POST` | `/api/conversations/{id}/message` | Send a message to a conversation |

**Authentication:** Bearer token obtained from Settings > API Keys in the OpenHands Cloud dashboard.

**Request example:**
```bash
curl -X POST https://app.all-hands.dev/api/v1/app-conversations \
  -H "Authorization: Bearer $OPENHANDS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "initial_message": {
      "content": [{"type": "text", "text": "Fix the bug in auth.py"}]
    },
    "selected_repository": "owner/repo"
  }'
```

**Pros:**
- Zero infrastructure management — All-Hands-AI handles sandbox lifecycle, scaling, etc.
- Production-ready API with Swagger docs at `app.all-hands.dev/docs`
- Built-in GitHub integration (can clone repos, create PRs)
- LLM costs at-cost (zero markup) when using BYOK (Bring Your Own Key)
- Fastest path to a working integration

**Cons:**
- Adds a dependency on a third-party SaaS
- API is relatively new (V0 deprecated, V1 current — still maturing)
- WebSocket (Socket.IO) event streaming may be harder to proxy than SSE
- Less control over agent behavior, sandbox configuration, and tool permissions
- Monthly costs ($20/mo Pro minimum for runtime compute)
- Different API contract than AgentAPI/OpenCode — requires adapter layer in agent-remote or Orca

### Approach B: Self-Hosted OpenHands Server

Run the OpenHands Docker image locally or on your own infrastructure, exposing its REST/WebSocket API.

**How it works:**

1. Start OpenHands server via Docker:
   ```bash
   docker run -it --rm \
     -e SANDBOX_RUNTIME_CONTAINER_IMAGE=docker.openhands.dev/openhands/runtime:latest-nikolaik \
     -e LLM_MODEL=anthropic/claude-sonnet-4-5-20250514 \
     -e LLM_API_KEY=$ANTHROPIC_API_KEY \
     -v /var/run/docker.sock:/var/run/docker.sock \
     -v ~/.openhands-state:/.openhands-state \
     -p 3000:3000 \
     --add-host host.docker.internal:host-gateway \
     docker.openhands.dev/openhands/openhands:latest
   ```
2. agent-remote proxies `/openhands/<id>/*` to `http://localhost:3000/api/*`
3. OpenHands manages sandbox Docker containers automatically (Docker-in-Docker via socket mount)
4. Each conversation gets its own sandbox container for isolation

**Headless mode alternative** — for simpler use cases without running the full server:
```bash
openhands --headless --json -t "Clone repo X and fix the bug in auth.py"
```

**Pros:**
- Full control over configuration, LLM selection, and agent behavior
- No SaaS dependency — runs entirely on your infrastructure
- Same Docker-based isolation as current Cloudflare containers
- Free (MIT license) — only pay for LLM API calls and compute
- Can customize the sandbox Docker image (install tools, set up credentials)
- Headless mode is useful for CI/CD and batch operations

**Cons:**
- Requires Docker-in-Docker (OpenHands server runs Docker containers for sandboxes)
- More complex setup than current Cloudflare deploy
- Must manage server lifecycle, health monitoring, and scaling yourself
- Resource-intensive — server + sandbox containers need sufficient RAM/CPU
- The OpenHands server is designed for interactive use (web UI); headless/API-only mode is secondary
- WebSocket (Socket.IO) communication adds complexity vs. simple HTTP/SSE proxy

### Approach C: OpenHands SDK Integration

Use the OpenHands Python SDK (`openhands-sdk`) to build a custom agent server that fits agent-remote's API contract.

**How it works:**

1. Write a thin Python server using the OpenHands SDK
2. Expose an API matching the existing AgentAPI contract (`GET /messages`, `POST /message`, `GET /status`, `GET /events`)
3. Internally, use the SDK's `Conversation` and `Agent` classes to drive OpenHands' CodeAct agent
4. Use `DockerWorkspace` for sandboxed execution

**SDK example (conceptual):**
```python
from openhands.sdk import Agent, Conversation, LLM
from openhands.tools import BashTool, EditTool, ReadTool, WriteTool

llm = LLM(model="anthropic/claude-sonnet-4-5-20250514", api_key=os.environ["ANTHROPIC_API_KEY"])
agent = Agent(llm=llm, tools=[BashTool(), EditTool(), ReadTool(), WriteTool()])
conversation = Conversation(agent=agent)

# Send a message
conversation.send_message("Fix the bug in auth.py")

# Stream events
for event in conversation.events():
    print(event)
```

**Pros:**
- Maximum flexibility — can match the existing API contract exactly
- Can wrap OpenHands' agent in an AgentAPI-compatible HTTP server
- Orca would need zero changes if the API matches
- Can cherry-pick OpenHands capabilities (agent, sandbox) without the full server

**Cons:**
- Requires writing and maintaining a custom Python server
- SDK is relatively new (V1, released late 2025) — API stability uncertain
- Python dependency (current agent-remote is TypeScript/Node.js)
- Must handle the event-stream → HTTP/SSE translation yourself
- Most development effort of all approaches

### Approach D: Hybrid — OpenHands as a Third Agent Backend

Add OpenHands as an additional backend alongside the existing Claude Code and OpenCode backends, rather than replacing them.

**How it works:**

```
Orca → HTTPS → CF Worker → Durable Object → Container:
                                              ├── /claude/<id>/*    → AgentAPI → Claude Code
                                              ├── /opencode/<id>/*  → opencode serve
                                              └── /openhands/<id>/* → OpenHands server → sandbox
```

Or with the local server approach:

```
Orca → HTTP → Local Server:
                ├── /claude/<id>/*    → Docker Sandbox → AgentAPI
                ├── /opencode/<id>/*  → Docker Sandbox → opencode serve
                └── /openhands/<id>/* → OpenHands server (port 3000)
```

**Pros:**
- Additive — does not replace or break existing backends
- Allows A/B testing of OpenHands agent vs. Claude Code on the same tasks
- Orca can choose the best agent per task
- Incremental adoption path

**Cons:**
- More infrastructure to manage (another server/container type)
- Different API contract requires translation layer
- Running the OpenHands server alongside Cloudflare containers complicates deployment

## Implementation Plan

### Recommended Approach: B (Self-Hosted) + D (Hybrid)

Run a self-hosted OpenHands server as a third agent backend alongside the existing Claude Code and OpenCode backends. This preserves the current architecture while adding OpenHands as an option.

### Phase 1: Local Proof of Concept

**Goal:** Get OpenHands running locally and verify the API can be proxied.

1. Run OpenHands locally via Docker:
   ```bash
   docker run -it --rm \
     -e SANDBOX_RUNTIME_CONTAINER_IMAGE=docker.openhands.dev/openhands/runtime:latest-nikolaik \
     -e LLM_MODEL=anthropic/claude-sonnet-4-5-20250514 \
     -e LLM_API_KEY=$ANTHROPIC_API_KEY \
     -v /var/run/docker.sock:/var/run/docker.sock \
     -v ~/.openhands-state:/.openhands-state \
     -p 3000:3000 \
     --add-host host.docker.internal:host-gateway \
     --name openhands \
     docker.openhands.dev/openhands/openhands:latest
   ```

2. Explore the API surface:
   - Open Swagger UI at `http://localhost:3000/docs`
   - Create a conversation via REST
   - Send a message and observe events via WebSocket
   - Map OpenHands events to AgentAPI-compatible responses

3. Document the API mapping:
   | agent-remote route | AgentAPI equivalent | OpenHands equivalent |
   |---|---|---|
   | `POST /message` | `POST /message` (type: user) | `POST /api/conversations/{id}/message` |
   | `GET /messages` | `GET /messages` | `GET /api/conversations/{id}/events` (filtered) |
   | `GET /status` | `GET /status` | `GET /api/conversations/{id}` (status field) |
   | `GET /events` (SSE) | `GET /events` | WebSocket `/socket.io/?conversation_id={id}` |

### Phase 2: API Adapter

**Goal:** Build a translation layer that makes OpenHands look like the existing backends.

Two options for the adapter:

**Option 1: Proxy in the Cloudflare Worker (TypeScript)**
- Add `/openhands/<id>/*` route to the existing Worker
- Translate requests to OpenHands Cloud API or self-hosted server
- Convert WebSocket events to SSE for the `/events` endpoint
- Requires WebSocket client in the Worker (Cloudflare supports this)

**Option 2: Standalone adapter server (Python)**
- Use the OpenHands SDK to create an AgentAPI-compatible HTTP server
- Expose `GET /messages`, `POST /message`, `GET /status`, `GET /events` (SSE)
- Internally use `Conversation` and `Agent` SDK classes
- Run alongside the OpenHands server or embed it

**Recommended: Option 1** — keeps everything in TypeScript, consistent with the existing codebase.

```typescript
// Sketch: OpenHands adapter in the Cloudflare Worker
async function handleOpenHands(request: Request, projectId: string, env: Env): Promise<Response> {
  const openhandsUrl = env.OPENHANDS_URL; // e.g., "http://localhost:3000" or "https://app.all-hands.dev"
  const apiKey = env.OPENHANDS_API_KEY;

  // Map agent-remote paths to OpenHands API
  const path = new URL(request.url).pathname.replace(`/openhands/${projectId}/`, "");

  if (request.method === "POST" && path === "message") {
    // Translate AgentAPI message format → OpenHands conversation message
    const body = await request.json();
    const ohResponse = await fetch(`${openhandsUrl}/api/conversations/${projectId}/message`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ content: body.content }),
    });
    return ohResponse;
  }

  if (request.method === "GET" && path === "status") {
    // Map OpenHands conversation status → AgentAPI status
    const ohResponse = await fetch(`${openhandsUrl}/api/conversations/${projectId}`, {
      headers: { "Authorization": `Bearer ${apiKey}` },
    });
    const data = await ohResponse.json();
    return Response.json({
      status: data.status === "WORKING" ? "running" : "stable",
    });
  }

  // ... etc
}
```

### Phase 3: Orca Integration

Orca already supports multiple backends via configuration. Add OpenHands as a new backend type:

```yaml
# orca config
backends:
  claude-remote:
    url: https://agent-remote.example.workers.dev
    type: claude
  opencode-remote:
    url: https://agent-remote.example.workers.dev
    type: opencode
  openhands-local:
    url: http://localhost:8787  # agent-remote local server
    type: openhands
  openhands-cloud:
    url: https://app.all-hands.dev
    type: openhands-cloud
```

### Phase 4: Production Deployment (Optional)

If the self-hosted approach works well locally, consider production deployment options:

- **Fly.io / Railway** — Run the OpenHands Docker image on a managed platform
- **Kubernetes** — Use the OpenHands Helm chart for self-hosted Cloud
- **Cloudflare Container** — Run OpenHands server inside a Cloudflare Container (requires Docker socket access — may not be feasible)

## Trade-offs & Risks

| Factor | OpenHands (Self-Hosted) | OpenHands (Cloud) | Cloudflare (Current) |
|--------|------------------------|-------------------|---------------------|
| **Agent quality** | Depends on LLM; 72% SWE-bench (Sonnet 4.5) | Same | Claude Code-specific optimizations |
| **API maturity** | V1 (new, evolving) | V1 (new, evolving) | AgentAPI (stable, simple) |
| **Setup effort** | Medium (Docker + config) | Low (API key only) | Low (`wrangler deploy`) |
| **Infrastructure** | Self-managed Docker | Managed by All-Hands | Managed by Cloudflare |
| **Isolation** | Docker container | Managed sandbox | Cloudflare Container |
| **LLM flexibility** | Any LLM (100+ providers) | Any LLM (BYOK) | Anthropic only (Claude Code) |
| **Cost (compute)** | Your hardware/cloud | $20/mo+ | $5/mo base + usage |
| **Cost (LLM)** | Direct API costs | At-cost (zero markup) | Direct API costs |
| **Multi-tenant** | Single server, multiple conversations | Yes, by design | Yes, via Durable Objects |
| **Event streaming** | WebSocket (Socket.IO) | WebSocket (Socket.IO) | SSE (simpler) |
| **Agent customization** | Full (custom tools, agents, hooks) | Limited (model + prompt) | Hooks + settings.json |
| **GitHub integration** | Built-in (App, PR creation) | Built-in | Manual (agent uses git CLI) |
| **Idle management** | Must implement yourself | Managed | Built-in sleep/wake |

### Key Risks

1. **API instability** — OpenHands V1 API was released in late 2025. The V0 API is being deprecated (removal scheduled April 2026). The API surface may continue evolving rapidly, requiring adapter updates.

2. **WebSocket complexity** — OpenHands uses Socket.IO (not raw WebSocket or SSE) for event streaming. Proxying Socket.IO through a Cloudflare Worker or translating it to SSE adds significant complexity compared to the current SSE-based approach.

3. **Different agent model** — OpenHands' CodeAct agent behaves differently from Claude Code. Tool usage patterns, error handling, and output formatting will differ. Orca may need adjustments to handle these differences.

4. **Docker-in-Docker requirement** — Self-hosted OpenHands needs access to the Docker socket to spawn sandbox containers. This is a security concern and may not work in all deployment environments (e.g., Cloudflare Containers).

5. **Resource overhead** — Running the OpenHands server + sandbox containers is heavier than just running AgentAPI inside a single container. Each conversation spawns a separate Docker container for the sandbox.

6. **Vendor risk** — All-Hands-AI is a VC-funded startup. If the company pivots or fails, the open-source project may lose momentum. However, the MIT license means the code remains available.

7. **Agent quality parity** — Claude Code has Claude-specific optimizations (system prompts, tool definitions, permission model) that are not replicated by OpenHands' generic CodeAct agent. Task completion quality may differ even when using the same underlying LLM.

## Pricing

### OpenHands Cloud (Hosted)

| Plan | Price | Includes |
|------|-------|----------|
| **Free** | $0/mo | Hosted cloud, API access, BYOK or at-cost LLM, Jira/Slack integrations |
| **Pro** | $20/mo | Runtime compute included, BYOK from OpenAI/Anthropic/Mistral/etc. |
| **Growth** | $500/mo | Unlimited users, shared projects, multi-user RBAC, centralized billing, ticket support |
| **Enterprise** | Custom | Private VPC, SAML/SSO, unlimited conversations, priority support |

**LLM costs** (when using OpenHands LLM provider): At-cost, zero markup, based on provider API prices.

### Self-Hosted

| Component | Cost |
|-----------|------|
| **OpenHands core** | Free (MIT license) |
| **OpenHands SDK** | Free (MIT license) |
| **OpenHands Cloud self-hosted** | 30-day free trial (Polyform Free Trial license), then commercial license required |
| **LLM API calls** | Direct from provider (e.g., Anthropic API pricing) |
| **Compute** | Your infrastructure costs (server/VM running Docker) |

### Cost Comparison for Typical Usage

Assuming ~100 agent conversations/month, each ~10 minutes active:

| Backend | Monthly cost estimate |
|---------|---------------------|
| **Cloudflare (current)** | $5 base + ~$2-5 compute + LLM costs |
| **OpenHands Cloud (Pro)** | $20 + LLM costs |
| **OpenHands self-hosted** | Server costs (~$20-50/mo VPS) + LLM costs |
| **Docker Sandbox (local)** | Free (local hardware) + LLM costs |

## Recommendation

**Start with Approach A (OpenHands Cloud API) as a quick experiment**, then evaluate whether to move to self-hosted.

1. **Week 1**: Sign up for OpenHands Cloud free tier, get an API key, manually test the API with curl to understand the conversation lifecycle and event model.

2. **Week 2**: Build a minimal adapter that translates one or two key endpoints (create conversation, send message) and verify end-to-end flow with Orca.

3. **Week 3**: Evaluate agent quality — run the same tasks through Claude Code and OpenHands (with Claude as the LLM) and compare results. This is the critical decision point: if OpenHands + Claude produces comparable results to Claude Code, the integration is worth pursuing. If not, the different agent framework may not justify the added complexity.

4. **If positive**: Move to self-hosted (Approach B) for cost savings and control, build the full adapter (Phase 2), and add as a third backend (Approach D).

5. **If negative**: Document findings and revisit when OpenHands agent quality improves or when specific use cases favor OpenHands' strengths (multi-LLM, GitHub App integration, etc.).

**Key insight**: OpenHands is most valuable when you want LLM flexibility (use GPT, Claude, or open-source models interchangeably) or when you want the built-in GitHub integration (automated issue resolution, PR creation). If Claude Code with the Anthropic API is the primary use case, the current architecture may be simpler and more effective.

## References

- [OpenHands website](https://openhands.dev/)
- [OpenHands GitHub repository](https://github.com/OpenHands/OpenHands)
- [OpenHands documentation](https://docs.openhands.dev/overview/introduction)
- [OpenHands SDK documentation](https://docs.openhands.dev/sdk)
- [OpenHands SDK GitHub](https://github.com/OpenHands/software-agent-sdk)
- [OpenHands Cloud API docs](https://docs.openhands.dev/openhands/usage/cloud/cloud-api)
- [OpenHands Cloud Swagger UI](https://app.all-hands.dev/docs)
- [OpenHands Cloud pricing](https://openhands.dev/pricing)
- [OpenHands Cloud self-hosted blog post](https://openhands.dev/blog/openhands-cloud-self-hosted-secure-convenient-deployment-of-ai-software-development-agents)
- [OpenHands Cloud self-hosted repo (Helm chart)](https://github.com/All-Hands-AI/OpenHands-Cloud)
- [OpenHands runtime architecture docs](https://docs.openhands.dev/openhands/usage/architecture/runtime)
- [OpenHands headless mode docs](https://docs.openhands.dev/openhands/usage/cli/headless)
- [OpenHands Docker sandbox docs](https://docs.openhands.dev/sdk/guides/agent-server/docker-sandbox)
- [OpenHands ICLR 2025 paper](https://arxiv.org/abs/2407.16741)
- [OpenHands SDK paper](https://arxiv.org/abs/2511.03690)
- [OpenHands SWE-bench evaluation blog](https://openhands.dev/blog/evaluation-of-llms-as-coding-agents-on-swe-bench-at-30x-speed)
- [OpenHands Cloud API blog post](https://openhands.dev/blog/programmatically-access-coding-agents-with-the-openhands-cloud-api)
- [OpenHands PyPI package (openhands-ai)](https://pypi.org/project/openhands-ai/)
- [AgentAPI by Coder](https://github.com/coder/agentapi) (current Claude Code HTTP wrapper)
