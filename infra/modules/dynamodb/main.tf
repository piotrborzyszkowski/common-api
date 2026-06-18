# Main persistent table: user data, areas, plants, subscriptions, quotas, catalog
resource "aws_dynamodb_table" "main" {
  name         = var.main_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"
  range_key    = "SK"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "SK"
    type = "S"
  }

  # Dynamic GSI definitions
  dynamic "global_secondary_index" {
    for_each = var.gsi_definitions
    content {
      name            = global_secondary_index.value.name
      hash_key        = global_secondary_index.value.hash_key
      range_key       = global_secondary_index.value.range_key
      projection_type = global_secondary_index.value.projection_type
    }
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.main_table_name}-${var.environment}"
  }
}

# Temporary table for short-lived pending AI analysis results
resource "aws_dynamodb_table" "ai_pending" {
  name         = var.ai_pending_table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"
  range_key    = "SK"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "SK"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  tags = {
    Name = "${var.ai_pending_table_name}-${var.environment}"
  }
}
