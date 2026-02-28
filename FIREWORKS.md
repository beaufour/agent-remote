# Fireworks AI — Research & Implementation Plan

## Executive Summary

[Fireworks AI](https://fireworks.ai/) is a **high-performance LLM inference platform**, not a container hosting or general compute provider. Founded by former PyTorch engineers, Fireworks specializes in serving open-source and custom AI models with optimized inference -- delivering up to 40x faster performance and 8x cost reduction compared to other providers. They process over 10 trillion tokens per day for 10,000+ customers.

**The critical mismatch**: The agent-remote project needs to run *agent processes* (Claude Code CLI, OpenCode CLI) inside long-lived containers that expose HTTP APIs. Fireworks does not offer container hosting, sandbox environments, or general compute infrastructure. It is purely an inference API platform -- you send it prompts, it returns completions. You cannot run a Docker container, a shell process, or a CLI tool on Fireworks infrastructure.

That said, Fireworks has a clear role as an **LLM backend** for agents running elsewhere. OpenCode already supports Fireworks as a provider, and Claude Code can use it through proxy adapters. If the goal is to run agents on cheaper open-source models instead of Anthropic's API, Fireworks is one of the best options for serving those models.

## Fireworks AI -- Key Facts

| Property | Detail |
|----------|--------|
| **Core product** | LLM inference API (serverless + dedicated GPU) |
| **Secondary products** | Fine-tuning (LoRA, RLHF), embeddings, reranking, audio transcription, image generation |
| **Models** | 100s of open-source models: DeepSeek V3/R1, Llama 4, Qwen 3, Gemma, Mistral, + custom uploads |
| **Proprietary model** | f1 -- compound AI reasoning system over open models |
| **API compatibility** | OpenAI-compatible (`/v1/chat/completions`), Anthropic-compatible (`/v1/messages`), Response API with MCP |
| **Base URL** | `https://api.fireworks.ai/inference/v1` |
| **Deployment options** | Serverless (pay-per-token), On-demand (dedicated GPU, pay-per-second), BYOC |
| **GPU hardware** | NVIDIA H100, H200, B200; AMD MI300X |
| **Regions** | 18+ regions across 8 cloud providers |
| **Container hosting** | **No** -- inference only, no arbitrary container/compute hosting |
| **Code execution sandbox** | **No** |
| **Agent hosting** | **No** (but integrates with AWS AgentCore for that) |
| **Compliance** | SOC 2 Type II, HIPAA, GDPR |
| **Funding** | $250M Series C (Oct 2025), $4B valuation |

## Relevance Assessment

### Does Fireworks offer container/sandbox/compute infrastructure?

**No.** Fireworks is exclusively an inference platform. Their "Virtual Cloud Infrastructure" refers to GPU clusters for running *model inference*, not general-purpose compute. Their "deployments" are dedicated GPU allocations for serving specific models, not containers you can SSH into.

The closest Fireworks gets to "agent hosting" is their integration with [AWS AgentCore](https://docs.fireworks.ai/ecosystem/integrations/agentcore), where AWS provides the container runtime (via AgentCore Runtime) and Fireworks provides the inference backend. The agent code still runs on AWS infrastructure, not Fireworks.

### Could Fireworks be used as the LLM backend for agents running elsewhere?

**Yes -- this is the viable integration path.** Fireworks provides:

1. **OpenAI-compatible API** at `https://api.fireworks.ai/inference/v1` -- drop-in replacement for any OpenAI-compatible client
2. **Anthropic-compatible API** at the `/v1/messages` endpoint -- for tools expecting Anthropic's format
3. **Function calling / tool use** -- supported on DeepSeek V3, Qwen, FireFunction, and other models
4. **Structured output** -- JSON mode and grammar-based output formatting
5. **Response API with MCP support** (beta) -- OpenAI Response API format with Model Context Protocol tool integration

### What about the f1 model?

Fireworks f1 is a *compound AI reasoning system* that orchestrates multiple open-source models to solve complex tasks. It outperforms GPT-4o and Claude 3.5 Sonnet on coding, math, and reasoning benchmarks. However, f1 is a model you call via API -- it does not run agent loops, execute code, or manage tool calls autonomously. It is a smarter model, not an agent runtime.

### Bottom line

Fireworks is **not suitable as a compute platform** for running agent processes remotely. It **is suitable as an inference backend** for agents that run elsewhere (on Cloudflare, Docker Sandboxes, or any other compute platform).

## Integration Approaches

### Approach A: Fireworks as LLM Backend for OpenCode (Viable)

OpenCode already supports Fireworks AI as a provider. This is the most straightforward integration.

**How it works:**
```
Orca --> HTTPS --> Cloudflare Worker --> Durable Object --> Container (port 4096)
                  (auth + routing)      (lifecycle mgmt)    OpenCode CLI
                                                               |
                                                               v
                                                         Fireworks API
                                                    (DeepSeek V3, Qwen, etc.)
```

The container still runs on Cloudflare (or Docker Sandboxes). OpenCode inside the container calls Fireworks for inference instead of Anthropic or OpenAI.

**Configuration** (in the container's OpenCode config):
```bash
# Environment variables
export FIREWORKS_API_KEY="fw_..."

# OpenCode model selection
opencode -m fireworks/accounts/fireworks/models/deepseek-v3p2
```

Or in `opencode.json`:
```json
{
  "provider": {
    "fireworks": {
      "apiKey": "${FIREWORKS_API_KEY}"
    }
  },
  "agent": {
    "default": {
      "model": "fireworks/accounts/fireworks/models/deepseek-v3p2"
    }
  }
}
```

**Effort**: Low -- change environment variables and config in the OpenCode container. No code changes to the Worker or Durable Object.

### Approach B: Fireworks as LLM Backend for Claude Code (Not Directly Viable)

Claude Code is tightly coupled to Anthropic's API. It uses `ANTHROPIC_API_KEY` and speaks Anthropic's Messages API natively. You cannot simply point it at Fireworks.

**Workarounds exist but are fragile:**

1. **claude-code-proxy** ([github.com/fuergaosi233/claude-code-proxy](https://github.com/fuergaosi233/claude-code-proxy)) -- translates Claude API calls to OpenAI-compatible format. You could chain this with Fireworks, but Claude Code relies on Anthropic-specific features (extended thinking, computer use, prompt caching) that open-source models may not support.

2. **OpenRouter** or **LiteLLM** as intermediary -- set `ANTHROPIC_BASE_URL` to a proxy that routes to Fireworks. Same feature-gap problem.

3. **Fireworks Anthropic-compatible endpoint** -- Fireworks offers a `/v1/messages` endpoint, but it serves open-source models, not Claude. The models would need to handle Claude Code's specific prompting patterns, tool schemas, and multi-turn conversation format.

**The fundamental issue**: Claude Code is designed around Claude models. Swapping in DeepSeek or Llama would degrade the agent's coding capabilities significantly -- Claude Code's prompts, tool definitions, and workflows are tuned for Claude's behavior.

**Verdict**: Not recommended. If you want to use open-source models, use OpenCode (which is designed for multi-provider support) rather than trying to make Claude Code work with non-Claude models.

### Approach C: Fireworks as Compute Platform (Not Possible)

Fireworks does not offer:
- Container hosting
- VM instances
- Serverless functions (for arbitrary code)
- Code execution sandboxes
- Shell access

You cannot run AgentAPI, Claude CLI, or OpenCode CLI on Fireworks infrastructure. This approach is not viable.

### Approach D: Fireworks + AWS AgentCore (Possible but Out of Scope)

Fireworks integrates with [AWS AgentCore](https://aws.amazon.com/bedrock/agentcore/), which *does* provide container hosting for agents. In this model:
- AWS AgentCore Runtime hosts the agent container (Docker-based)
- Fireworks provides the inference backend
- AgentCore handles scaling, security, and lifecycle management

This is architecturally similar to agent-remote's Cloudflare setup, but on AWS. It would require:
- Rewriting the Worker/DO layer as an AgentCore deployment
- Building Docker images compatible with AgentCore's runtime
- Using AWS for routing and auth instead of Cloudflare

This is essentially "build a different project on AWS" rather than "add Fireworks to agent-remote." Mentioning it for completeness, but it is a separate initiative.

## Implementation Plan

Given the assessment above, the only viable integration is **Approach A: Fireworks as LLM backend for OpenCode containers**.

### Phase 1: Add Fireworks Provider Support to OpenCode Container

**Modify `Dockerfile.opencode`** to accept Fireworks configuration:

```dockerfile
# Add to existing Dockerfile.opencode
ENV FIREWORKS_API_KEY=""
```

**Modify `wrangler.jsonc`** to pass the Fireworks API key as an environment variable to the container (same pattern as existing `ANTHROPIC_API_KEY`):

```jsonc
// In the OpenCodeSession durable object config
"envVars": {
  "FIREWORKS_API_KEY": { "secret": "FIREWORKS_API_KEY" }
}
```

**Modify `src/index.ts`** to accept a model parameter in the OpenCode session creation, allowing the client to specify which Fireworks model to use.

### Phase 2: Orca Configuration

Add a backend configuration that specifies Fireworks-powered OpenCode:

```yaml
backends:
  opencode-fireworks:
    url: https://agent-remote.example.workers.dev
    path_prefix: /opencode
    model: fireworks/accounts/fireworks/models/deepseek-v3p2
```

### Phase 3: Model Selection (Optional)

Support multiple Fireworks models based on task complexity:
- **deepseek-v3p2** -- best coding model on Fireworks, strong at code generation and reasoning
- **qwen3-30b** -- good balance of speed and capability
- **f1** -- for complex multi-step reasoning tasks (if API access is available)

## Trade-offs & Risks

| Factor | Fireworks as LLM Backend | Current Anthropic Backend |
|--------|--------------------------|--------------------------|
| **Model quality (coding)** | Good (DeepSeek V3 is strong) but not Claude-tier | Best-in-class for coding agents |
| **Cost per token** | ~$0.27-0.90/M tokens (model dependent) | $3-15/M tokens (Claude Sonnet/Opus) |
| **Latency** | Fast (optimized inference engine) | Moderate |
| **Tool use / function calling** | Supported on select models | Native, well-tested |
| **Agent compatibility** | OpenCode only | Claude Code + OpenCode |
| **Extended thinking** | Not available | Available on Claude |
| **Reliability** | 99.99% uptime claimed | High reliability |
| **Vendor lock-in** | Low (OpenAI-compatible, easy to switch) | Moderate (Claude-specific features) |

### Key Risks

1. **Model capability gap**: Open-source models, even DeepSeek V3, are not as capable as Claude Opus/Sonnet for complex coding agent tasks. The agent may produce lower-quality code, make more errors, and require more iterations.

2. **Tool use reliability**: Function calling on open-source models is less battle-tested than on Claude or GPT-4. Edge cases in tool schemas, multi-turn tool loops, and error recovery may surface.

3. **Maintenance burden**: Supporting multiple LLM backends means testing against multiple providers, handling provider-specific quirks, and dealing with model deprecations.

4. **f1 access**: The f1 compound model is in preview/limited access. It is not clear whether it supports function calling or agent-style tool loops.

5. **Does not solve the core problem**: Fireworks does not help with the actual challenge of running agent processes remotely. It only changes which LLM the agent talks to, not where the agent runs.

## Pricing

### Serverless Inference (Pay-per-Token)

| Model | Input (per 1M tokens) | Output (per 1M tokens) | Context Window |
|-------|----------------------|------------------------|---------------|
| DeepSeek V3 | ~$0.90 | ~$0.90 | 128K |
| DeepSeek R1 | ~$0.90 | ~$0.90 | 128K |
| Llama 4 Maverick | ~$0.27 | ~$0.85 | 1M |
| Qwen3 8B | ~$0.20 | ~$0.20 | 128K |
| Qwen3 30B | ~$0.90 | ~$0.90 | 128K |
| Gemma 3 27B | ~$0.90 | ~$0.90 | 128K |

*Prices are approximate and subject to change. Check [fireworks.ai/pricing](https://fireworks.ai/pricing) for current rates.*

### Cost Optimizations

- **Batch API**: 50% discount for non-real-time workloads (not useful for interactive agents)
- **Cached input tokens**: 50% discount on repeated prefixes (useful for agents with long system prompts)
- **Dedicated GPUs**: Pay-per-second for reserved capacity (~$2.90/hr for A100, ~$5.80/hr for H100)

### Cost Comparison

For a typical coding agent session processing ~100K tokens:

| Provider | Approx. Cost |
|----------|-------------|
| Claude Sonnet 4 (Anthropic) | ~$0.80-1.50 |
| Claude Opus 4 (Anthropic) | ~$2.00-4.50 |
| DeepSeek V3 (Fireworks) | ~$0.09 |
| Qwen3 8B (Fireworks) | ~$0.02 |

Fireworks is **5-50x cheaper** for inference, but the quality difference means you may need more tokens (more iterations, more errors to fix) to achieve the same result.

## Recommendation

**Fireworks AI is not a fit for the core agent-remote use case** (hosting agent processes remotely). It is purely an inference provider.

**However, it is worth adding as an optional LLM backend for the OpenCode container**, because:

1. **Cost savings**: 5-50x cheaper inference for tasks where Claude-tier quality is not required
2. **Low effort**: OpenCode already supports Fireworks as a provider; this is a configuration change
3. **Flexibility**: Gives users the option to trade quality for cost
4. **No lock-in**: OpenAI-compatible API means easy switching between providers

**Do not attempt** to use Fireworks with Claude Code or as a compute platform. These paths are either impractical or impossible.

**Priority**: Low. This is a nice-to-have optimization, not a new backend. The real value of agent-remote is in the compute/container layer (Cloudflare, Docker Sandboxes), not in which LLM provider the agents call.

## References

- [Fireworks AI Homepage](https://fireworks.ai/)
- [Fireworks AI Documentation](https://docs.fireworks.ai/getting-started/introduction)
- [Fireworks AI Pricing](https://fireworks.ai/pricing)
- [Fireworks AI Models Catalog](https://fireworks.ai/models)
- [OpenAI Compatibility](https://docs.fireworks.ai/tools-sdks/openai-compatibility)
- [Fireworks f1 Compound AI System](https://fireworks.ai/blog/fireworks-compound-ai-system-f1)
- [Fireworks Response API with MCP Support](https://fireworks.ai/blog/response-api)
- [Fireworks Virtual Cloud Infrastructure](https://fireworks.ai/platform/virtual-cloud-infrastructure)
- [Fireworks + AWS AgentCore Integration](https://docs.fireworks.ai/ecosystem/integrations/agentcore)
- [Fireworks AI Agentic Systems Blog](https://fireworks.ai/blog/agentic-ai-systems)
- [OpenCode Providers Documentation](https://opencode.ai/docs/providers/)
- [Fireworks on OpenRouter](https://openrouter.ai/provider/fireworks)
- [Fireworks Dedicated Deployments](https://docs.fireworks.ai/guides/ondemand-deployments)
- [Fireworks Series C Announcement](https://fireworks.ai/blog/series-c)
