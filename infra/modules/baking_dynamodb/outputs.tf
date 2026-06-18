output "ratings_table_name" {
  value = aws_dynamodb_table.ratings.name
}

output "ratings_table_arn" {
  value = aws_dynamodb_table.ratings.arn
}
