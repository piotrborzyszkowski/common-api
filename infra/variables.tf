variable "aws_region" {
  description = "AWS region for all resources"
  type        = string
  default     = "us-east-1"
}

variable "environment" {
  description = "Environment name (dev, staging, prod)"
  type        = string
  default     = "dev"
}

variable "domain_name" {
  description = "Root domain name (e.g. nobssoftware.eu). Leave empty to skip Route 53/DNS setup and reach the service via the task's public IP."
  type        = string
  default     = ""
}

variable "service_subdomain" {
  description = "Subdomain for the dynamic HTTP origin record (DNS-Lambda-managed). CloudFront uses this as its origin."
  type        = string
  default     = "api-dev"
}

variable "cdn_subdomain" {
  description = "Subdomain for the public HTTPS endpoint served by CloudFront (e.g. api → api.nobssoftware.eu)"
  type        = string
  default     = "api"
}

# ── Cognito email delivery (shared by every user pool) ───────────────────────
# Empty = Cognito's built-in sender (no-reply@verificationemail.com, 50
# emails/day per account). Set all three to send from your own SES-verified
# domain. See docs/DEPLOY.md ("Cognito email delivery") for the prerequisites.

variable "cognito_ses_source_arn" {
  description = "ARN of a verified SES identity Cognito may send verification emails as. Empty = use Cognito's default sender."
  type        = string
  default     = ""
}

variable "cognito_from_email_address" {
  description = "From header for Cognito emails, e.g. \"Plantera <no-reply@nobssoftware.eu>\". Required when cognito_ses_source_arn is set."
  type        = string
  default     = ""
}

variable "cognito_reply_to_email_address" {
  description = "Optional Reply-To for Cognito emails (e.g. support@nobssoftware.eu)."
  type        = string
  default     = ""
}

variable "hosted_zone_id" {
  description = "Route 53 hosted zone ID (leave empty to create a new zone)"
  type        = string
  default     = ""
}

variable "task_cpu" {
  description = "Fargate task CPU units (512 = 0.5 vCPU)"
  type        = number
  default     = 512
}

variable "task_memory" {
  description = "Fargate task memory in MB"
  type        = number
  default     = 1024
}

# Container images
variable "nginx_container_image" {
  description = "Docker image URI for the nginx routing container"
  type        = string
  default     = "common-api/nginx:latest"
}

variable "plants_container_image" {
  description = "Docker image URI for the plants-api container"
  type        = string
  default     = "common-api/plants:latest"
}

variable "chores_container_image" {
  description = "Docker image URI for the chores-api container"
  type        = string
  default     = "common-api/chores:latest"
}

variable "organizer_container_image" {
  description = "Docker image URI for the organizer-api container"
  type        = string
  default     = "common-api/organizer:latest"
}

variable "baking_container_image" {
  description = "Docker image URI for the baking-api container"
  type        = string
  default     = "common-api/baking:latest"
}

# Plants DynamoDB
variable "dynamodb_main_table_name" {
  description = "Name for the plants main DynamoDB table"
  type        = string
  default     = "plantera_main"
}

variable "dynamodb_ai_pending_table_name" {
  description = "Name for the plants AI pending results DynamoDB table"
  type        = string
  default     = "plantera_ai_pending"
}

variable "dynamodb_gsi_definitions" {
  description = "Optional GSI definitions for the plants main table"
  type = list(object({
    name            = string
    hash_key        = string
    range_key       = optional(string)
    projection_type = optional(string, "ALL")
  }))
  default = []
}

# Plants cloud backup & sync (/v2/sync)
variable "plants_sync_blob_bucket_name" {
  description = "Bucket for synced photo blobs. Empty (default) derives a name unique to this AWS account and environment — see modules/plants_blobs. Set explicitly only if a specific bucket name is required."
  type        = string
  default     = ""
}

variable "plants_sync_entitlement_product" {
  description = "Entitlement product required for cloud backup. Only enforced when ENFORCE_ENTITLEMENTS=true."
  type        = string
  default     = "plants-backup"
}

# Chores DynamoDB
variable "chores_families_table_name" {
  description = "Name for the chores families DynamoDB table"
  type        = string
  default     = "chores_families"
}

variable "chores_kids_table_name" {
  description = "Name for the chores kids DynamoDB table"
  type        = string
  default     = "chores_kids"
}

variable "chores_chores_table_name" {
  description = "Name for the chores chores DynamoDB table"
  type        = string
  default     = "chores_chores"
}

variable "chores_instances_table_name" {
  description = "Name for the chores instances DynamoDB table"
  type        = string
  default     = "chores_instances"
}

# Organizer
variable "organizer_taxonomy_table_name" {
  description = "Name for the organizer taxonomy DynamoDB table"
  type        = string
  default     = "organizer_taxonomy"
}

variable "organizer_suggestions_table_name" {
  description = "Name for the organizer accessory-suggestions cache DynamoDB table"
  type        = string
  default     = "organizer_accessory_suggestions"
}

variable "organizer_app_keys_ssm_param" {
  description = "SSM Parameter Store path holding the organizer app keys (JSON array or CSV). Provision the value out-of-band as a SecureString; never commit keys."
  type        = string
  default     = "/common-api/dev/organizer/app-keys"
}

variable "organizer_vision_model" {
  description = "Vision model id for organizer recognition (OpenAI-compatible)"
  type        = string
  default     = "gpt-5.4-nano"
}

variable "organizer_openai_secret_name" {
  description = "Secrets Manager secret name holding the organizer OpenAI provider key. Provision/populate the value out-of-band (scripts/deploy/set-openai-secret.sh); never commit it."
  type        = string
  default     = "common-api/dev/organizer/openai"
}

variable "plants_ai_model" {
  description = "Model id for the plants AI endpoints (OpenAI-compatible; needs vision + structured outputs)"
  type        = string
  default     = "gpt-5.4-mini"
}

variable "plants_openai_secret_name" {
  description = "Secrets Manager secret name holding the plants AI OpenAI provider key. Provision/populate the value out-of-band (scripts/deploy/set-plants-ai-secret.sh); never commit it."
  type        = string
  default     = "common-api/dev/plants/openai"
}

variable "organizer_flags_s3_bucket" {
  description = "S3 bucket holding the organizer API feature-flag config object. Empty disables remote flags (the app runs on safe in-code defaults). Seed/update with scripts/deploy/set-organizer-flags.sh."
  type        = string
  default     = ""
}

variable "organizer_flags_s3_key" {
  description = "S3 key for the organizer API feature-flag object. Empty lets the app derive organizer/api/<env>/feature-flags.json."
  type        = string
  default     = ""
}

variable "organizer_metrics_enabled" {
  description = "Enable Datadog (DogStatsD) metrics emission from organizer-api. Requires a reachable DogStatsD endpoint (datadog_agent_host)."
  type        = bool
  default     = false
}

variable "datadog_agent_host" {
  description = "Host/IP of the DogStatsD endpoint (e.g. a Datadog agent sidecar on localhost). Empty leaves metrics disabled."
  type        = string
  default     = ""
}

# Baking
variable "baking_ratings_table_name" {
  description = "Name for the baking template ratings DynamoDB table"
  type        = string
  default     = "baking_template_ratings"
}

variable "baking_app_keys_ssm_param" {
  description = "SSM Parameter Store path holding the baking app keys (JSON array or CSV). Provision the value out-of-band as a SecureString; never commit keys."
  type        = string
  default     = "/common-api/dev/baking/app-keys"
}
