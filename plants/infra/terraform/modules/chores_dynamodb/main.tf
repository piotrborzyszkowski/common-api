# families table — PK: id, GSI: OwnerIndex (ownerId)
resource "aws_dynamodb_table" "families" {
  name         = var.families_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"

  attribute {
    name = "id"
    type = "S"
  }

  attribute {
    name = "ownerId"
    type = "S"
  }

  global_secondary_index {
    name            = "OwnerIndex"
    hash_key        = "ownerId"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.families_table_name}-${var.environment}"
  }
}

# kids table — PK: familyId, SK: id
resource "aws_dynamodb_table" "kids" {
  name         = var.kids_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "familyId"
  range_key    = "id"

  attribute {
    name = "familyId"
    type = "S"
  }

  attribute {
    name = "id"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.kids_table_name}-${var.environment}"
  }
}

# chores table — PK: familyId, SK: id
resource "aws_dynamodb_table" "chores" {
  name         = var.chores_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "familyId"
  range_key    = "id"

  attribute {
    name = "familyId"
    type = "S"
  }

  attribute {
    name = "id"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.chores_table_name}-${var.environment}"
  }
}

# chore_instances table — PK: familyId, SK: id, GSIs: KidDateIndex, ChoreDateIndex
resource "aws_dynamodb_table" "instances" {
  name         = var.instances_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "familyId"
  range_key    = "id"

  attribute {
    name = "familyId"
    type = "S"
  }

  attribute {
    name = "id"
    type = "S"
  }

  attribute {
    name = "kidId"
    type = "S"
  }

  attribute {
    name = "choreId"
    type = "S"
  }

  attribute {
    name = "date"
    type = "S"
  }

  global_secondary_index {
    name            = "KidDateIndex"
    hash_key        = "kidId"
    range_key       = "date"
    projection_type = "ALL"
  }

  global_secondary_index {
    name            = "ChoreDateIndex"
    hash_key        = "choreId"
    range_key       = "date"
    projection_type = "ALL"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.instances_table_name}-${var.environment}"
  }
}
