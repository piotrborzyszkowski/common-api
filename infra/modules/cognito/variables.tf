variable "environment" {
  type = string
}

variable "name_prefix" {
  description = "Prefix for all resource names (e.g. 'plantera' or 'chores')"
  type        = string
}

variable "display_name" {
  description = <<-EOT
    Product name shown to users in verification emails (e.g. "Plantera").
    Defaults to name_prefix when empty.
  EOT
  type        = string
  default     = ""
}

# ── Email delivery ───────────────────────────────────────────────────────────
# Leaving ses_source_arn empty keeps Cognito's built-in sender, which sends from
# no-reply@verificationemail.com and is capped at 50 emails/day per account.
# That is fine for dev but unusable in production — set these three to send from
# your own domain via SES instead. See docs/DEPLOY.md ("Cognito email delivery").

variable "ses_source_arn" {
  description = <<-EOT
    ARN of a *verified* SES identity (domain or email address) that Cognito may
    send as. When empty, Cognito's default sender is used instead.
    Must be in a region Cognito supports for SES email.
  EOT
  type        = string
  default     = ""
}

variable "from_email_address" {
  description = <<-EOT
    From header for verification emails, e.g. "Plantera <no-reply@example.com>".
    The address must belong to the ses_source_arn identity. Required when
    ses_source_arn is set.
  EOT
  type        = string
  default     = ""
}

variable "reply_to_email_address" {
  description = "Optional Reply-To for verification emails (e.g. support@example.com)."
  type        = string
  default     = ""
}

variable "verification_email_subject" {
  description = <<-EOT
    Subject of the verification email. Defaults to "<display_name>: your
    verification code" — a recognisable subject matters more than the sender
    domain for whether users trust the message.
  EOT
  type        = string
  default     = ""
}

variable "verification_email_message" {
  description = <<-EOT
    Body of the verification email. MUST contain the {####} placeholder, which
    Cognito replaces with the code. Defaults to a plain branded message.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.verification_email_message == "" || can(regex("\\{####\\}", var.verification_email_message))
    error_message = "verification_email_message must contain the {####} code placeholder."
  }
}
