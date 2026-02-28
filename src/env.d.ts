// Secrets set via `wrangler secret` or `.dev.vars` — not in wrangler.jsonc
interface Env {
  ANTHROPIC_API_KEY: string;
  GITHUB_TOKEN: string;
  AUTH_TOKEN: string;
}
