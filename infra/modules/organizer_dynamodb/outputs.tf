output "taxonomy_table_name" {
  value = aws_dynamodb_table.taxonomy.name
}

output "taxonomy_table_arn" {
  value = aws_dynamodb_table.taxonomy.arn
}

output "suggestions_table_name" {
  value = aws_dynamodb_table.accessory_suggestions.name
}

output "suggestions_table_arn" {
  value = aws_dynamodb_table.accessory_suggestions.arn
}
