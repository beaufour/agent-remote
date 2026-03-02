terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }

  backend "s3" {
    bucket                      = "agent-remote-tfstate"
    key                         = "terraform.tfstate"
    region                      = "auto"
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
    use_path_style              = true
  }
}

provider "cloudflare" {
  # Authenticates via CLOUDFLARE_API_TOKEN env var
}

resource "cloudflare_zero_trust_access_policy" "allow_owner" {
  account_id = var.account_id
  name       = "Allow owner only"
  decision   = "allow"

  include = [{
    email = {
      email = var.allowed_email
    }
  }]
}

resource "cloudflare_zero_trust_access_application" "agent_remote" {
  account_id       = var.account_id
  name             = "Agent Remote UI"
  domain           = "${var.domain}/ui"
  type             = "self_hosted"
  session_duration = "24h"

  policies = [{
    id         = cloudflare_zero_trust_access_policy.allow_owner.id
    precedence = 0
  }]
}
