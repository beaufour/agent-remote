terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }
}

provider "cloudflare" {
  # Authenticates via CLOUDFLARE_API_TOKEN env var
}

resource "cloudflare_zero_trust_access_application" "agent_remote" {
  account_id       = var.account_id
  name             = "Agent Remote UI"
  domain           = "${var.domain}/ui"
  type             = "self_hosted"
  session_duration = "24h"

  # Inline policy: allow users who authenticate via the configured IdP (Google)
  policies = [{
    name       = "Allow Google login"
    decision   = "allow"
    precedence = 1
    include = [{
      login_method = {
        id = var.idp_id
      }
    }]
  }]
}
