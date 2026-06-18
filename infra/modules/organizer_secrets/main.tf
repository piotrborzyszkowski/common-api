# Secrets Manager secret for the organizer OpenAI provider key.
#
# Terraform provisions the secret *container* and its access policy, but NOT the
# secret value — the actual key is populated out-of-band (see
# scripts/deploy/set-openai-secret.sh) so credentials never live in Terraform
# state, the repo, or CI logs. A harmless placeholder version is seeded on
# create so the secret is resolvable before the real value is set; the
# lifecycle block then ignores value drift.
#
# This secret is the PROVIDER credential only. It is deliberately separate from
# the mobile-app authentication keys (organizer app-keys live in SSM Parameter
# Store) — provider secret storage and client auth are distinct concerns.
resource "aws_secretsmanager_secret" "openai" {
  name                    = var.secret_name
  description             = "OpenAI provider API key for organizer recognition (${var.environment})"
  recovery_window_in_days = var.recovery_window_days

  tags = {
    Name = "organizer-openai-${var.environment}"
  }
}

# Seed an empty placeholder so the secret exists and is fetchable immediately.
# The real key is written later by the deploy helper / operator; we ignore
# changes so Terraform never overwrites a populated value or reads it into state.
resource "aws_secretsmanager_secret_version" "openai_placeholder" {
  secret_id     = aws_secretsmanager_secret.openai.id
  secret_string = jsonencode({ OPENAI_API_KEY = "" })

  lifecycle {
    ignore_changes = [secret_string]
  }
}
