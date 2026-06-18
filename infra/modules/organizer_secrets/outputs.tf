output "openai_secret_arn" {
  value = aws_secretsmanager_secret.openai.arn
}

output "openai_secret_name" {
  value = aws_secretsmanager_secret.openai.name
}
