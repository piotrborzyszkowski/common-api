output "taxonomy_table_name" {
  value = aws_dynamodb_table.taxonomy.name
}

output "taxonomy_table_arn" {
  value = aws_dynamodb_table.taxonomy.arn
}
