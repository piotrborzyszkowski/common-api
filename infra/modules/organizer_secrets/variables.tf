variable "environment" {
  type = string
}

variable "secret_name" {
  description = "Name of the Secrets Manager secret holding the organizer OpenAI provider key"
  type        = string
  default     = "common-api/dev/organizer/openai"
}

variable "recovery_window_days" {
  description = "Days before a deleted secret is permanently removed (0 = delete immediately, useful for dev)"
  type        = number
  default     = 7
}
