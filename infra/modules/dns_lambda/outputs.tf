output "hosted_zone_id" {
  value = local.zone_id
}

output "dns_record_fqdn" {
  value = local.fqdn
}

output "lambda_function_name" {
  value = aws_lambda_function.dns_updater.function_name
}

output "nameservers" {
  description = "Nameservers for the hosted zone (only populated when a new zone was created)"
  value       = var.hosted_zone_id == "" ? aws_route53_zone.new[0].name_servers : null
}
