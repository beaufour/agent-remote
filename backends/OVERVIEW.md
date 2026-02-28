# Alternative Backends — Overview & Comparison

This document summarizes the research into alternative execution backends for agent-remote, which currently runs on Cloudflare Workers + Containers. Each platform was evaluated for its ability to host long-running AI coding agent processes (Claude Code via AgentAPI, OpenCode) behind a unified HTTP API.

See the individual research documents for full details.

## Platform Summaries

### [Docker Sandboxes](DOCKER_SANDBOX.md)

Docker Desktop's microVM-based sandboxes provide the strongest local isolation (separate kernel per sandbox) and are free to use. Built-in support for Claude Code, OpenCode, and other agents. The main challenge is **no native inbound port forwarding** — requires a fragile socat tunnel workaround to expose AgentAPI's HTTP port to the host. Best suited as a free local development/testing backend, not production.

### [Modal](MODAL.md)

The strongest candidate for a second cloud backend. Modal's Sandbox primitive maps almost 1:1 to the agent-remote use case: isolated gVisor containers with built-in HTTP tunnels, persistent volumes, and per-second billing (~$0.38/session-hour). Modal already has first-party examples for both Claude Code and OpenCode in Sandboxes, and the TypeScript SDK (beta) can manage the full lifecycle. Main risks are the 24-hour sandbox timeout and higher cost vs Cloudflare (~2-4x).

### [OpenHands](OPENHANDS.md)

OpenHands is itself a full AI coding agent platform (formerly OpenDevin), not a hosting layer. It competes with Claude Code and OpenCode rather than hosting them. The viable integration is adding OpenHands as a **third agent type** — either via their Cloud API (app.all-hands.dev) or self-hosted in Docker — proxied through agent-remote alongside the existing backends. Interesting for offering users a choice of agent, but adds complexity (Socket.IO-based API, different interaction model).

### [Fireworks AI](FIREWORKS.md)

Fireworks is a high-performance LLM inference API, not a compute/container platform. It cannot host agent processes — there is no way to run Docker containers, shell processes, or CLI tools on Fireworks infrastructure. The only viable use is as a **cheaper LLM backend** for OpenCode (5-50x cheaper than Anthropic for open-source models), which is just a configuration change, not a new backend. Low priority.

## Comparison

| | Cloudflare (current) | Docker Sandboxes | Modal | OpenHands | Fireworks |
|---|---|---|---|---|---|
| **Type** | Cloud compute | Local microVM | Cloud compute | Agent platform | Inference API |
| **Isolation** | Container | MicroVM (strongest) | gVisor | Docker container | N/A |
| **Port exposure** | Native | socat hack | Built-in tunnels | Built-in (port 3000) | N/A |
| **Persistent state** | No (sleep/wake only) | Filesystem preserved | Volumes + snapshots | Event-sourced | N/A |
| **Cold start** | ~30s (container pull) | ~5s | ~1-5s | ~10s (Docker) | N/A |
| **Multi-tenant** | Yes | No (single user) | Yes | Yes (Cloud) | N/A |
| **GPU available** | No | No | Yes (T4 to B200) | No | Yes (inference only) |
| **Cost** | ~$5/mo + compute | Free | ~$122/mo moderate use | Free (self-hosted) or $20+/mo (Cloud) | Pay-per-token |
| **Setup effort** | `wrangler deploy` | Docker Desktop + build | Modal account + SDK | Docker or API key | Config change only |
| **Production ready** | Yes | No | Yes | Yes (Cloud) | N/A |
| **Runs Claude Code** | Yes | Yes | Yes | No (own agent) | No |
| **Runs OpenCode** | Yes | Yes | Yes | No (own agent) | No |

## Recommendation

1. **Modal** is the clear next backend to build — it's the only platform that can host agent processes in the cloud with less friction than Cloudflare (built-in tunnels, persistent volumes, no Durable Object boilerplate).
2. **Docker Sandboxes** are worth building as a free local development tool, contingent on Docker adding native port forwarding.
3. **OpenHands** is interesting as a third agent option (not a backend), worth revisiting once the core multi-backend architecture is stable.
4. **Fireworks** is not relevant as a backend — file under "possible LLM cost optimization for OpenCode" for later.
