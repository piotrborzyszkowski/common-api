output "families_table_name" {
  value = aws_dynamodb_table.families.name
}

output "families_table_arn" {
  value = aws_dynamodb_table.families.arn
}

output "kids_table_name" {
  value = aws_dynamodb_table.kids.name
}

output "kids_table_arn" {
  value = aws_dynamodb_table.kids.arn
}

output "chores_table_name" {
  value = aws_dynamodb_table.chores.name
}

output "chores_table_arn" {
  value = aws_dynamodb_table.chores.arn
}

output "instances_table_name" {
  value = aws_dynamodb_table.instances.name
}

output "instances_table_arn" {
  value = aws_dynamodb_table.instances.arn
}
