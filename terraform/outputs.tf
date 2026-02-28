output "access_aud" {
  description = "AUD tag — set as CF_ACCESS_AUD wrangler secret"
  value       = cloudflare_zero_trust_access_application.agent_remote.aud
}

output "team_domain_reminder" {
  description = "Remember to also set CF_ACCESS_TEAM_DOMAIN wrangler secret"
  value       = "Run: npx wrangler secret put CF_ACCESS_TEAM_DOMAIN — enter <team>.cloudflareaccess.com"
}
