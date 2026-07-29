locals {
  use_ses      = var.ses_source_arn != ""
  display_name = var.display_name != "" ? var.display_name : var.name_prefix

  verification_email_subject = (
    var.verification_email_subject != ""
    ? var.verification_email_subject
    : "${local.display_name}: your verification code"
  )

  # {####} is substituted by Cognito with the one-time code.
  verification_email_message = (
    var.verification_email_message != ""
    ? var.verification_email_message
    : "Welcome to ${local.display_name}. Your verification code is {####}\n\nIf you did not create a ${local.display_name} account, you can ignore this email."
  )
}

resource "aws_cognito_user_pool" "main" {
  name = "${var.name_prefix}-${var.environment}"

  # Username configuration — use email as the primary sign-in
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  username_configuration {
    case_sensitive = false
  }

  password_policy {
    minimum_length                   = 8
    require_lowercase                = true
    require_numbers                  = true
    require_symbols                  = false
    require_uppercase                = true
    temporary_password_validity_days = 7
  }

  schema {
    name                     = "email"
    attribute_data_type      = "String"
    required                 = true
    mutable                  = true
    developer_only_attribute = false

    string_attribute_constraints {
      min_length = 1
      max_length = 256
    }
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  # COGNITO_DEFAULT (no ses_source_arn) sends from no-reply@verificationemail.com
  # and is hard-capped at 50 emails/day per AWS account — fine for dev, a
  # production blocker. Setting ses_source_arn switches to SES so mail comes from
  # your own verified domain with no such cap.
  email_configuration {
    email_sending_account  = local.use_ses ? "DEVELOPER" : "COGNITO_DEFAULT"
    source_arn             = local.use_ses ? var.ses_source_arn : null
    from_email_address     = local.use_ses && var.from_email_address != "" ? var.from_email_address : null
    reply_to_email_address = var.reply_to_email_address != "" ? var.reply_to_email_address : null
  }

  # Brand the message itself. Even on the default AWS sender this is what makes
  # the email recognisable rather than looking like a phishing attempt.
  verification_message_template {
    default_email_option = "CONFIRM_WITH_CODE"
    email_subject        = local.verification_email_subject
    email_message        = local.verification_email_message
  }

  tags = {
    Name = "${var.name_prefix}-${var.environment}-user-pool"
  }
}

resource "aws_cognito_user_pool_client" "api" {
  name         = "${var.name_prefix}-${var.environment}-api-client"
  user_pool_id = aws_cognito_user_pool.main.id

  explicit_auth_flows = [
    "ALLOW_USER_PASSWORD_AUTH",
    "ALLOW_USER_SRP_AUTH",
    "ALLOW_REFRESH_TOKEN_AUTH",
  ]

  # No client secret for public mobile/SPA clients
  generate_secret = false

  # Token validity
  access_token_validity  = 1  # hours
  id_token_validity      = 1  # hours
  refresh_token_validity = 30 # days

  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }

  prevent_user_existence_errors = "ENABLED"
}
