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
  description = "Root domain name (e.g. example.com)"
  type        = string
}

variable "service_subdomain" {
  description = "Subdomain for the API service"
  type        = string
  default     = "api-dev"
}

variable "hosted_zone_id" {
  description = "Route 53 hosted zone ID (leave empty to create a new zone)"
  type        = string
  default     = ""
}

variable "container_image" {
  description = "Docker image URI for the app container"
  type        = string
  default     = "plantera/api:latest"
}

variable "container_port" {
  description = "Port the container listens on"
  type        = number
  default     = 443
}

variable "task_cpu" {
  description = "Fargate task CPU units (256 = 0.25 vCPU)"
  type        = number
  default     = 256
}

variable "task_memory" {
  description = "Fargate task memory in MB"
  type        = number
  default     = 512
}

variable "dynamodb_main_table_name" {
  description = "Name for the main DynamoDB table"
  type        = string
  default     = "plantera_main"
}

variable "dynamodb_ai_pending_table_name" {
  description = "Name for the AI pending results DynamoDB table"
  type        = string
  default     = "plantera_ai_pending"
}

variable "dynamodb_gsi_definitions" {
  description = "Optional GSI definitions for the main table"
  type = list(object({
    name            = string
    hash_key        = string
    range_key       = optional(string)
    projection_type = optional(string, "ALL")
  }))
  default = []
}
