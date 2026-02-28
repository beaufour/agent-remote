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
      return Response.json({ status: "ok", service: "opencode-cloudflare" });
    }

    // /project/<id>/* → proxy to OpenCode container keyed by project ID
    if (pathParts[0] === "project" && pathParts[1]) {
      const projectId = pathParts[1];
      const container = getContainer(env.OPENCODE_SESSION, projectId);

      // Strip /project/<id> prefix before forwarding to the container
      const forwardUrl = new URL(request.url);
      forwardUrl.pathname = "/" + pathParts.slice(2).join("/");
      const forwardRequest = new Request(forwardUrl, request);

      return container.fetch(forwardRequest);
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
};
