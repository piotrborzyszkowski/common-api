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

variable "container_image" {
  type = string
}

variable "container_port" {
  type    = number
  default = 443
}

variable "task_cpu" {
  type    = number
  default = 256
}

variable "task_memory" {
  type    = number
  default = 512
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

variable "cognito_user_pool_id" {
  type = string
}

variable "cognito_client_id" {
  type = string
}

variable "domain_name" {
  type = string
}
