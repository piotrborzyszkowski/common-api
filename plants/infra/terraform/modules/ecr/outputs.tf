output "repository_urls" {
  description = "Map of repository short-name to URL"
  value       = { for k, v in aws_ecr_repository.this : k => v.repository_url }
}

output "nginx_repository_url" {
  value = aws_ecr_repository.this["nginx"].repository_url
}

output "plants_repository_url" {
  value = aws_ecr_repository.this["plants"].repository_url
}

output "chores_repository_url" {
  value = aws_ecr_repository.this["chores"].repository_url
}
