variable "environment" {
  type = string
}

variable "aws_region" {
  type = string
}

variable "domain_name" {
  type = string
}

variable "service_subdomain" {
  type = string
}

variable "hosted_zone_id" {
  description = "Existing Route 53 hosted zone ID; empty string to create a new zone"
  type        = string
  default     = ""
}

variable "ecs_cluster_arn" {
  type = string
}

variable "ecs_service_name" {
  type = string
}
