variable "environment" {
  type = string
}

variable "secret_name" {
  description = "Name of the Secrets Manager secret holding the OpenAI provider key"
  type        = string
  default     = "common-api/dev/organizer/openai"
}

variable "service" {
  description = "Service the key belongs to (used in the secret description/tags); the module is reusable across services"
  type        = string
  default     = "organizer"
}

variable "recovery_window_days" {
  description = "Days before a deleted secret is permanently removed (0 = delete immediately, useful for dev)"
  type        = number
  default     = 7
}
