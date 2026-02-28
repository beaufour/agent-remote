import { Container, getContainer } from "@cloudflare/containers";

/**
 * Durable Object that manages an OpenCode container per project.
 * Each instance gets its own container running `opencode serve` on port 4096.
 * The container auto-starts on first request and sleeps after 10 minutes idle.
 */
export class OpenCodeSession extends Container<Env> {
  defaultPort = 4096;
  sleepAfter = "10m";

  override envVars = {
    ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY ?? "",
    GITHUB_TOKEN: this.env.GITHUB_TOKEN ?? "",
  };

  override onStart(): void {
    console.log("OpenCode container started");
  }

  override onStop(): void {
    console.log("OpenCode container stopped");
  }

  override onError(error: unknown): void {
    console.error("OpenCode container error:", error);
  }
}

/**
 * Durable Object that manages a Claude Code container per project.
 * Each instance runs AgentAPI wrapping Claude Code CLI on port 4096.
 * The container auto-starts on first request and sleeps after 10 minutes idle.
 */
export class ClaudeCodeSession extends Container<Env> {
  defaultPort = 4096;
  sleepAfter = "10m";

  override envVars = {
    ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY ?? "",
    GITHUB_TOKEN: this.env.GITHUB_TOKEN ?? "",
  };

  override onStart(): void {
    console.log("Claude Code container started");
  }

  override onStop(): void {
    console.log("Claude Code container stopped");
  }

  override onError(error: unknown): void {
    console.error("Claude Code container error:", error);
  }
}

/**
 * Strip a prefix from the request URL path and proxy to the given container.
 * E.g. /opencode/my-proj/sessions → /sessions
 */
function proxyToContainer(
  request: Request,
  container: { fetch(request: Request): Promise<Response> },
  prefixSegments: number,
): Promise<Response> {
  const url = new URL(request.url);
  const pathParts = url.pathname.split("/").filter(Boolean);
  url.pathname = "/" + pathParts.slice(prefixSegments).join("/");
  return container.fetch(new Request(url, request));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Verify bearer token on all requests
    const authHeader = request.headers.get("Authorization");
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
    if (!token || token !== env.AUTH_TOKEN) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const url = new URL(request.url);
    const pathParts = url.pathname.split("/").filter(Boolean);

    // GET / → health check
    if (pathParts.length === 0) {
      return Response.json({
        status: "ok",
        service: "agent-remote",
        agents: {
          opencode: "/opencode/<id>/*",
          claude: "/claude/<id>/*",
        },
      });
    }

    const route = pathParts[0];
    const projectId = pathParts[1];

    // /opencode/<id>/* → OpenCode container
    if (route === "opencode" && projectId) {
      const container = getContainer(env.OPENCODE_SESSION, projectId);
      return proxyToContainer(request, container, 2);
    }

    // /claude/<id>/* → Claude Code container
    if (route === "claude" && projectId) {
      const container = getContainer(env.CLAUDE_CODE_SESSION, projectId);
      return proxyToContainer(request, container, 2);
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
};
