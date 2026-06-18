output "distribution_id" {
  value = aws_cloudfront_distribution.this.id
}

output "distribution_domain_name" {
  description = "The *.cloudfront.net domain (the raw distribution name)"
  value       = aws_cloudfront_distribution.this.domain_name
}

output "cdn_url" {
  description = "The HTTPS URL clients should hit"
  value       = "https://${local.cdn_fqdn}"
}
