variable "account_id" {
  description = "Cloudflare account ID"
  type        = string
}

variable "idp_id" {
  description = "Google IdP UUID from Zero Trust > Settings > Authentication > Login methods"
  type        = string
}

variable "allowed_email" {
  description = "Email address allowed to access the application"
  type        = string
  default     = "allan@beaufour.dk"
}

variable "domain" {
  description = "Domain to protect with Cloudflare Access"
  type        = string
  default     = "agent-remote.allan-beaufour.workers.dev"
}
