output "service_url" {
  description = "Public HTTPS URL for the API (CloudFront alias). Empty when no domain is configured."
  value       = var.domain_name == "" ? "" : "https://${var.cdn_subdomain}.${var.domain_name}"
}

output "origin_url" {
  description = "Internal HTTP origin URL (dynamic IP, used by CloudFront — not for clients)."
  value = var.domain_name == "" ? (
    "(no domain configured) Fetch task public IP: aws ecs list-tasks --cluster ${module.ecs.cluster_name} --service-name ${module.ecs.service_name}"
  ) : "http://${var.service_subdomain}.${var.domain_name}"
}

output "ecr_repository_urls" {
  description = "ECR repository URLs (push images here, then pass back as *_container_image vars)"
  value       = module.ecr.repository_urls
}

output "route53_nameservers" {
  description = "Nameservers to set at your domain registrar (only populated when Terraform creates a new hosted zone)"
  value       = var.domain_name != "" && var.hosted_zone_id == "" ? module.dns_lambda[0].nameservers : null
}

output "ecs_cluster_name" {
  description = "ECS cluster name"
  value       = module.ecs.cluster_name
}

output "ecs_service_name" {
  description = "ECS service name"
  value       = module.ecs.service_name
}

# Plants outputs
output "plants_dynamodb_main_table_name" {
  value = module.plants_dynamodb.main_table_name
}

output "plants_dynamodb_ai_pending_table_name" {
  value = module.plants_dynamodb.ai_pending_table_name
}

output "plants_cognito_user_pool_id" {
  value = module.plants_cognito.user_pool_id
}

output "plants_cognito_app_client_id" {
  value = module.plants_cognito.app_client_id
}

# Chores outputs
output "chores_dynamodb_families_table_name" {
  value = module.chores_dynamodb.families_table_name
}

output "chores_dynamodb_kids_table_name" {
  value = module.chores_dynamodb.kids_table_name
}

output "chores_dynamodb_chores_table_name" {
  value = module.chores_dynamodb.chores_table_name
}

output "chores_dynamodb_instances_table_name" {
  value = module.chores_dynamodb.instances_table_name
}

output "chores_cognito_user_pool_id" {
  value = module.chores_cognito.user_pool_id
}

output "chores_cognito_app_client_id" {
  value = module.chores_cognito.app_client_id
}

# Common users outputs
output "common_users_cognito_user_pool_id" {
  value = module.common_users_cognito.user_pool_id
}

output "common_users_cognito_app_client_id" {
  value = module.common_users_cognito.app_client_id
}

# Organizer outputs
output "organizer_taxonomy_table_name" {
  value = module.organizer_dynamodb.taxonomy_table_name
}

output "plants_openai_secret_name" {
  description = "Secrets Manager secret name for the plants AI OpenAI key. Populate its value with scripts/deploy/set-plants-ai-secret.sh."
  value       = module.plants_secrets.openai_secret_name
}

output "organizer_openai_secret_name" {
  description = "Secrets Manager secret name for the organizer OpenAI key. Populate its value with scripts/deploy/set-openai-secret.sh."
  value       = module.organizer_secrets.openai_secret_name
}

output "vpc_id" {
  description = "VPC ID"
  value       = module.networking.vpc_id
}
