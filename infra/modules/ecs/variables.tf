variable "environment" {
  type = string
}

variable "aws_region" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "public_subnets" {
  type = list(string)
}

variable "security_group" {
  type = string
}

variable "task_cpu" {
  type    = number
  default = 512
}

variable "task_memory" {
  type    = number
  default = 1024
}

# nginx container
variable "nginx_container_image" {
  type = string
}

# plants-api container
variable "plants_container_image" {
  type = string
}

variable "dynamodb_main_table_arn" {
  type = string
}

variable "dynamodb_ai_pending_table_arn" {
  type = string
}

variable "dynamodb_main_table_name" {
  type = string
}

variable "dynamodb_ai_pending_table_name" {
  type = string
}

variable "plants_cognito_user_pool_id" {
  type = string
}

variable "plants_cognito_client_id" {
  type = string
}

variable "domain_name" {
  type = string
}

# chores-api container
variable "chores_container_image" {
  type = string
}

variable "chores_cognito_user_pool_id" {
  type = string
}

variable "chores_cognito_client_id" {
  type = string
}

variable "chores_dynamodb_families_table_name" {
  type = string
}

variable "chores_dynamodb_families_table_arn" {
  type = string
}

variable "chores_dynamodb_kids_table_name" {
  type = string
}

variable "chores_dynamodb_kids_table_arn" {
  type = string
}

variable "chores_dynamodb_chores_table_name" {
  type = string
}

variable "chores_dynamodb_chores_table_arn" {
  type = string
}

variable "chores_dynamodb_instances_table_name" {
  type = string
}

variable "chores_dynamodb_instances_table_arn" {
  type = string
}

# organizer-api container
variable "organizer_container_image" {
  type = string
}

variable "organizer_taxonomy_table_name" {
  type = string
}

variable "organizer_taxonomy_table_arn" {
  type = string
}

variable "organizer_suggestions_table_name" {
  type = string
}

variable "organizer_suggestions_table_arn" {
  type = string
}

variable "organizer_app_keys_ssm_param" {
  type = string
}

variable "organizer_vision_model" {
  type = string
}

variable "plants_ai_model" {
  type = string
}

variable "plants_openai_secret_arn" {
  type = string
}

variable "plants_openai_secret_name" {
  type = string
}

variable "plants_sync_blob_bucket_name" {
  type = string
}

variable "plants_sync_blob_bucket_arn" {
  type = string
}

variable "plants_sync_entitlement_product" {
  type = string
}

variable "organizer_openai_secret_arn" {
  type = string
}

variable "organizer_openai_secret_name" {
  type = string
}

variable "organizer_flags_s3_bucket" {
  type    = string
  default = ""
}

variable "organizer_flags_s3_key" {
  type    = string
  default = ""
}

variable "organizer_metrics_enabled" {
  type    = bool
  default = false
}

variable "datadog_agent_host" {
  type    = string
  default = ""
}

# baking-api container
variable "baking_container_image" {
  type = string
}

variable "baking_ratings_table_name" {
  type = string
}

variable "baking_ratings_table_arn" {
  type = string
}

variable "baking_app_keys_ssm_param" {
  type = string
}
