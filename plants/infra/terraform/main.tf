module "networking" {
  source = "./modules/networking"

  environment = var.environment
  aws_region  = var.aws_region
}

module "dynamodb" {
  source = "./modules/dynamodb"

  environment            = var.environment
  main_table_name        = var.dynamodb_main_table_name
  ai_pending_table_name  = var.dynamodb_ai_pending_table_name
  gsi_definitions        = var.dynamodb_gsi_definitions
}

module "cognito" {
  source = "./modules/cognito"

  environment = var.environment
}

module "ecs" {
  source = "./modules/ecs"

  environment     = var.environment
  aws_region      = var.aws_region
  vpc_id          = module.networking.vpc_id
  public_subnets  = module.networking.public_subnet_ids
  security_group  = module.networking.ecs_security_group_id
  container_image = var.container_image
  container_port  = var.container_port
  task_cpu        = var.task_cpu
  task_memory     = var.task_memory

  dynamodb_main_table_arn       = module.dynamodb.main_table_arn
  dynamodb_ai_pending_table_arn = module.dynamodb.ai_pending_table_arn

  cognito_user_pool_id = module.cognito.user_pool_id
  cognito_client_id    = module.cognito.app_client_id
  domain_name          = "${var.service_subdomain}.${var.domain_name}"

  dynamodb_main_table_name       = module.dynamodb.main_table_name
  dynamodb_ai_pending_table_name = module.dynamodb.ai_pending_table_name
}

module "dns_lambda" {
  source = "./modules/dns_lambda"

  environment       = var.environment
  aws_region        = var.aws_region
  domain_name       = var.domain_name
  service_subdomain = var.service_subdomain
  hosted_zone_id    = var.hosted_zone_id
  ecs_cluster_arn   = module.ecs.cluster_arn
  ecs_service_name  = module.ecs.service_name
}
