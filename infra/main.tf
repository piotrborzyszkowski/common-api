module "ecr" {
  source = "./modules/ecr"

  environment = var.environment
}

module "networking" {
  source = "./modules/networking"

  environment = var.environment
  aws_region  = var.aws_region
}

module "plants_dynamodb" {
  source = "./modules/dynamodb"

  environment           = var.environment
  main_table_name       = var.dynamodb_main_table_name
  ai_pending_table_name = var.dynamodb_ai_pending_table_name
  gsi_definitions       = var.dynamodb_gsi_definitions
}

# Photo blobs referenced by synced entities (/v2/sync/blobs). Private bucket —
# access is only ever granted through presigned URLs issued by plants-api.
module "plants_blobs" {
  source = "./modules/plants_blobs"

  environment = var.environment
  bucket_name = var.plants_sync_blob_bucket_name
}

module "chores_dynamodb" {
  source = "./modules/chores_dynamodb"

  environment          = var.environment
  families_table_name  = var.chores_families_table_name
  kids_table_name      = var.chores_kids_table_name
  chores_table_name    = var.chores_chores_table_name
  instances_table_name = var.chores_instances_table_name
}

module "organizer_dynamodb" {
  source = "./modules/organizer_dynamodb"

  environment            = var.environment
  taxonomy_table_name    = var.organizer_taxonomy_table_name
  suggestions_table_name = var.organizer_suggestions_table_name
}

module "organizer_secrets" {
  source = "./modules/organizer_secrets"

  environment = var.environment
  secret_name = var.organizer_openai_secret_name
}

# Same module, separate secret: the plants AI endpoints (/v2/ai/*) resolve
# their own OpenAI key so the two services can rotate/limit keys independently.
module "plants_secrets" {
  source = "./modules/organizer_secrets"

  environment = var.environment
  secret_name = var.plants_openai_secret_name
  service     = "plants"
}

module "baking_dynamodb" {
  source = "./modules/baking_dynamodb"

  environment        = var.environment
  ratings_table_name = var.baking_ratings_table_name
}

module "plants_cognito" {
  source = "./modules/cognito"

  environment  = var.environment
  name_prefix  = "plantera"
  display_name = "Plantera"

  ses_source_arn         = var.cognito_ses_source_arn
  from_email_address     = var.cognito_from_email_address
  reply_to_email_address = var.cognito_reply_to_email_address
}

module "chores_cognito" {
  source = "./modules/cognito"

  environment  = var.environment
  name_prefix  = "chores"
  display_name = "Chores"

  ses_source_arn         = var.cognito_ses_source_arn
  from_email_address     = var.cognito_from_email_address
  reply_to_email_address = var.cognito_reply_to_email_address
}

# Shared user directory for the common users API (users-api). New apps
# authenticate against this pool; the per-app pools above remain until their
# users are migrated. See docs/USERS_API.md.
module "common_users_cognito" {
  source = "./modules/cognito"

  environment = var.environment
  name_prefix = "common-users"

  ses_source_arn         = var.cognito_ses_source_arn
  from_email_address     = var.cognito_from_email_address
  reply_to_email_address = var.cognito_reply_to_email_address
}

module "ecs" {
  source = "./modules/ecs"

  environment    = var.environment
  aws_region     = var.aws_region
  vpc_id         = module.networking.vpc_id
  public_subnets = module.networking.public_subnet_ids
  security_group = module.networking.ecs_security_group_id
  task_cpu       = var.task_cpu
  task_memory    = var.task_memory

  nginx_container_image     = var.nginx_container_image
  plants_container_image    = var.plants_container_image
  chores_container_image    = var.chores_container_image
  organizer_container_image = var.organizer_container_image
  baking_container_image    = var.baking_container_image

  domain_name = "${var.service_subdomain}.${var.domain_name}"

  # Plants DynamoDB
  dynamodb_main_table_arn        = module.plants_dynamodb.main_table_arn
  dynamodb_ai_pending_table_arn  = module.plants_dynamodb.ai_pending_table_arn
  dynamodb_main_table_name       = module.plants_dynamodb.main_table_name
  dynamodb_ai_pending_table_name = module.plants_dynamodb.ai_pending_table_name

  # Plants Cognito
  plants_cognito_user_pool_id = module.plants_cognito.user_pool_id
  plants_cognito_client_id    = module.plants_cognito.app_client_id

  # Plants AI (OpenAI provider key in Secrets Manager, fetched at runtime by
  # the task IAM role; model id is non-secret plain env)
  plants_ai_model           = var.plants_ai_model
  plants_openai_secret_arn  = module.plants_secrets.openai_secret_arn
  plants_openai_secret_name = module.plants_secrets.openai_secret_name

  # Plants sync (/v2/sync) — blob bucket and the entitlement product name
  plants_sync_blob_bucket_name    = module.plants_blobs.bucket_name
  plants_sync_blob_bucket_arn     = module.plants_blobs.bucket_arn
  plants_sync_entitlement_product = var.plants_sync_entitlement_product

  # Chores DynamoDB
  chores_dynamodb_families_table_name  = module.chores_dynamodb.families_table_name
  chores_dynamodb_families_table_arn   = module.chores_dynamodb.families_table_arn
  chores_dynamodb_kids_table_name      = module.chores_dynamodb.kids_table_name
  chores_dynamodb_kids_table_arn       = module.chores_dynamodb.kids_table_arn
  chores_dynamodb_chores_table_name    = module.chores_dynamodb.chores_table_name
  chores_dynamodb_chores_table_arn     = module.chores_dynamodb.chores_table_arn
  chores_dynamodb_instances_table_name = module.chores_dynamodb.instances_table_name
  chores_dynamodb_instances_table_arn  = module.chores_dynamodb.instances_table_arn

  # Chores Cognito
  chores_cognito_user_pool_id = module.chores_cognito.user_pool_id
  chores_cognito_client_id    = module.chores_cognito.app_client_id

  # Organizer DynamoDB
  organizer_taxonomy_table_name    = module.organizer_dynamodb.taxonomy_table_name
  organizer_taxonomy_table_arn     = module.organizer_dynamodb.taxonomy_table_arn
  organizer_suggestions_table_name = module.organizer_dynamodb.suggestions_table_name
  organizer_suggestions_table_arn  = module.organizer_dynamodb.suggestions_table_arn

  # Organizer auth (SSM parameter holding valid mobile-app keys — kept separate
  # from the OpenAI provider secret below)
  organizer_app_keys_ssm_param = var.organizer_app_keys_ssm_param
  organizer_vision_model       = var.organizer_vision_model

  # Organizer OpenAI provider key (AWS Secrets Manager, fetched at runtime by
  # the task IAM role)
  organizer_openai_secret_arn  = module.organizer_secrets.openai_secret_arn
  organizer_openai_secret_name = module.organizer_secrets.openai_secret_name

  # Organizer API feature flags (S3-backed) + Datadog metrics. All optional —
  # empty bucket / disabled metrics leave the app on safe defaults.
  organizer_flags_s3_bucket = var.organizer_flags_s3_bucket
  organizer_flags_s3_key    = var.organizer_flags_s3_key
  organizer_metrics_enabled = var.organizer_metrics_enabled
  datadog_agent_host        = var.datadog_agent_host

  # Baking DynamoDB + auth (SSM parameter holding valid mobile-app keys)
  baking_ratings_table_name = module.baking_dynamodb.ratings_table_name
  baking_ratings_table_arn  = module.baking_dynamodb.ratings_table_arn
  baking_app_keys_ssm_param = var.baking_app_keys_ssm_param
}

module "dns_lambda" {
  source = "./modules/dns_lambda"
  count  = var.domain_name == "" ? 0 : 1

  environment       = var.environment
  aws_region        = var.aws_region
  domain_name       = var.domain_name
  service_subdomain = var.service_subdomain
  hosted_zone_id    = var.hosted_zone_id
  ecs_cluster_arn   = module.ecs.cluster_arn
  ecs_service_name  = module.ecs.service_name
}

# CloudFront in front of the dynamic-IP origin gives us HTTPS + a stable
# customer-facing domain (api.<root>) decoupled from the task's restart-time IP.
module "cloudfront" {
  source = "./modules/cloudfront"
  count  = var.domain_name == "" ? 0 : 1

  environment      = var.environment
  domain_name      = var.domain_name
  cdn_subdomain    = var.cdn_subdomain
  origin_subdomain = var.service_subdomain
  hosted_zone_id   = module.dns_lambda[0].hosted_zone_id
}
