variable "environment" {
  type = string
}

variable "domain_name" {
  type        = string
  description = "Root domain (e.g. nobssoftware.eu)"
}

variable "cdn_subdomain" {
  type        = string
  description = "Subdomain for the HTTPS CloudFront endpoint (e.g. api → api.nobssoftware.eu)"
}

variable "origin_subdomain" {
  type        = string
  description = "Subdomain of the dynamic HTTP origin record managed by the DNS Lambda (e.g. api-dev)"
}

variable "hosted_zone_id" {
  type        = string
  description = "Route 53 zone ID that owns both the origin and the CDN subdomains"
}
