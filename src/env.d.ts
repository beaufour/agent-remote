// Secrets set via `wrangler secret` or `.dev.vars` — not in wrangler.jsonc
interface Env {
  ANTHROPIC_API_KEY: string;
  GITHUB_TOKEN: string;
  AUTH_TOKEN: string;
  // CF Access settings for /ui and /api/* auth
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
}
