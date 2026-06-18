variable "environment" {
  type = string
}

variable "main_table_name" {
  type = string
}

variable "ai_pending_table_name" {
  type = string
}

variable "gsi_definitions" {
  type = list(object({
    name            = string
    hash_key        = string
    range_key       = optional(string)
    projection_type = optional(string, "ALL")
  }))
  default = []
}
