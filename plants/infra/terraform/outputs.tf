output "service_url" {
  description = "Public URL for the API service"
  value       = "https://${var.service_subdomain}.${var.domain_name}"
}

output "dynamodb_main_table_name" {
  description = "Main DynamoDB table name"
  value       = module.dynamodb.main_table_name
}

output "dynamodb_main_table_arn" {
  description = "Main DynamoDB table ARN"
  value       = module.dynamodb.main_table_arn
}

output "dynamodb_ai_pending_table_name" {
  description = "AI pending DynamoDB table name"
  value       = module.dynamodb.ai_pending_table_name
}

output "dynamodb_ai_pending_table_arn" {
  description = "AI pending DynamoDB table ARN"
  value       = module.dynamodb.ai_pending_table_arn
}

output "ecs_cluster_name" {
  description = "ECS cluster name"
  value       = module.ecs.cluster_name
}

output "ecs_service_name" {
  description = "ECS service name"
  value       = module.ecs.service_name
}

output "cognito_user_pool_id" {
  description = "Cognito User Pool ID"
  value       = module.cognito.user_pool_id
}

output "cognito_app_client_id" {
  description = "Cognito App Client ID"
  value       = module.cognito.app_client_id
}

output "vpc_id" {
  description = "VPC ID"
  value       = module.networking.vpc_id
}
