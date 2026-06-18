variable "environment" {
  type = string
}

variable "ratings_table_name" {
  description = "Name for the baking template ratings DynamoDB table"
  type        = string
  default     = "baking_template_ratings"
}
