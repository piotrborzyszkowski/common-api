output "hosted_zone_id" {
  value = local.zone_id
}

output "dns_record_fqdn" {
  value = local.fqdn
}

output "lambda_function_name" {
  value = aws_lambda_function.dns_updater.function_name
}
