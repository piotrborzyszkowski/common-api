variable "environment" {
  type = string
}

variable "taxonomy_table_name" {
  description = "Name for the organizer taxonomy DynamoDB table"
  type        = string
  default     = "organizer_taxonomy"
}

variable "suggestions_table_name" {
  description = "Name for the organizer accessory-suggestions cache DynamoDB table"
  type        = string
  default     = "organizer_accessory_suggestions"
}
